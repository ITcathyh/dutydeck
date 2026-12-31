import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import type { RuntimeError } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';
import { buildApp } from '../app.js';
import { createCliProgram } from '../cli-program.js';
import { registerCollaborationRoutes } from '../collaboration/routes.js';
import { CollaborationService } from '../collaboration/service.js';
import { mountLarkRoutes } from '../lark/listener/routes.js';
import { larkBotsConfigKey, readLarkConfig } from '../bots/config.js';
import { LarkGroupManager } from '../lark/groups/management.js';
import { LarkGroupParticipation } from '../lark/participation/group-participation.js';
import { PluginHost } from '../plugins/host.js';
import { FollowupPatrols } from '../followup/patrol.js';
import { registerFollowupRoutes } from '../followup/routes.js';
import type { FollowupSource } from '../followup/sources.js';
import { FollowupStore } from '../followup/store.js';
import { botFields, fieldsHelp, followupFields, groupFields, runSettingsCli, SettingsCliError, type SettingsAction, type SettingsCliInput } from './settings-cli.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); vi.unstubAllEnvs(); });

const target = { url: 'http://127.0.0.1:4310', database: '/tmp/runtime.db' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const readToken = () => undefined;

describe('settings CLI foundation channel bots', () => {
  async function foundationRuntime() {
    const repos = createRepositories(':memory:');
    cleanups.push(() => repos.close());
    await repos.channelBots.create({ id: 'draft/bot', channel: 'lark', externalAppId: 'cli_draft', displayName: 'Draft', brand: 'feishu', state: 'staged' });
    await repos.secretRefs.create({ id: 'ref_cli', kind: 'lark_app_secret', provider: 'local-file-v1', referenceKey: 'opaque.reference', status: 'configured' });
    let allowed = true;
    const manager = new LarkGroupManager(repos);
    const app = await buildApp({ listAgents: async () => [] } as any, { foundation: {
      repositories: repos, authorize: async () => allowed, isLiveManagedBot: id => manager.isLiveManagedBot(id), inspectSecretRef: async () => 'available'
    } });
    cleanups.push(() => app.close());
    const fetcher = bridge(app);
    return { repos, fetcher, deny: () => { allowed = false; }, run: (action: SettingsAction, input: SettingsCliInput = {}) => runSettingsCli(action, { ...target, channelBotId: 'draft/bot', ...input }, { fetcher, readToken }) };
  }

  it('creates, addresses and updates the Dashboard offline group bindings with CAS', async () => {
    const { repos, run, fetcher } = await foundationRuntime();
    const add = { groupBindingId: 'draft/binding', chatId: 'oc_draft', pairs: ['oncall=true'] };
    expect(await run('group-binding-add', add)).toMatchObject({ binding: { id: 'draft/binding', revision: 1, state: 'staged', oncall: true } });
    expect(await run('group-binding-list')).toMatchObject({ bindings: [{ id: 'draft/binding' }] });
    expect(await run('group-binding-list', { channelBotId: 'absent' })).toEqual({ bindings: [] });
    expect(await run('group-binding-show', { groupBindingId: 'draft/binding' })).toMatchObject({ binding: { channelBotId: 'draft/bot', externalChatId: 'oc_draft' } });
    const patch = { groupBindingId: 'draft/binding', pairs: ['oncall=false', 'routingOverride={"groupReplyMode":{"mode":"set","value":"chat-topic"},"mentionPolicy":{"mode":"set","value":"topic"}}', 'groupToolsOverride={"read":"deny","discover":"deny","send":"deny"}', 'modelOverride=clear'] };
    expect(await run('group-binding-set', patch)).toMatchObject({ binding: { revision: 2, oncall: false, modelOverride: { mode: 'clear' }, routingOverride: { mentionPolicy: { value: 'topic' } }, groupToolsOverride: { read: 'deny' } } });
    await expect(run('group-binding-set', { ...patch, expectedRevision: '1' })).rejects.toMatchObject({ code: 'FOUNDATION_REVISION_CONFLICT' });
    expect((await repos.groupBindings.get('draft/binding'))?.revision).toBe(2);
    await expect(run('group-binding-add', add)).rejects.toMatchObject({ code: 'FOUNDATION_NATURAL_KEY_CONFLICT' });
    expect((await repos.groupBindings.get('draft/binding'))?.revision).toBe(2);
    expect(fetcher.mock.calls.every(([url]) => new URL(String(url)).pathname.startsWith('/api/foundation/'))).toBe(true);
  });

  it('retains foundation authorization, live management guard and disabled-state validation', async () => {
    const { repos, run, deny } = await foundationRuntime();
    const add = { groupBindingId: 'guarded', chatId: 'oc_draft' };
    await run('group-binding-add', add);
    await expect(run('group-binding-set', { groupBindingId: 'guarded', pairs: ['state=active'] })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    await expect(run('group-binding-set', { groupBindingId: 'guarded', pairs: ['oncall=true'], expectedRevision: '0' })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    await expect(run('group-binding-add', { ...add, groupBindingId: 'active', pairs: ['state=disabled'] })).rejects.toMatchObject({ code: 'SETTINGS_KEY_UNKNOWN' });
    await repos.config.set(larkBotsConfigKey, JSON.stringify([{ appId: 'cli_draft', appSecret: 'fixture', foundationChannelBotId: 'draft/bot' }]));
    await repos.config.set('lark.live-owner.cli_draft', JSON.stringify({ channelBotId: 'draft/bot' }));
    await expect(run('group-binding-set', { groupBindingId: 'guarded', pairs: ['oncall=true'] })).rejects.toMatchObject({ code: 'LARK_LIVE_MANAGEMENT_REQUIRED' });
    await expect(run('group-binding-add', { ...add, groupBindingId: 'live-new' })).rejects.toMatchObject({ code: 'LARK_LIVE_MANAGEMENT_REQUIRED' });
    deny();
    await expect(run('group-binding-set', { groupBindingId: 'guarded', pairs: ['oncall=true'] })).rejects.toMatchObject({ code: 'FOUNDATION_PERMISSION_DENIED' });
    expect((await repos.groupBindings.get('guarded'))?.revision).toBe(1);
  });

  it('selects and clears a SecretRef through the same revision-checked metadata API as the dashboard', async () => {
    const { repos, run } = await foundationRuntime();
    expect(await run('channel-bot-list')).toMatchObject({ bots: [{ id: 'draft/bot', revision: 1 }] });
    expect(await run('channel-bot-set', { pairs: ['credentialRef=ref_cli'] })).toMatchObject({ bot: { selectedSecretRefId: 'ref_cli', revision: 2 } });
    expect(await run('channel-bot-set', { pairs: ['displayName=Renamed'] })).toMatchObject({ bot: { selectedSecretRefId: 'ref_cli', displayName: 'Renamed', revision: 3 } });
    await expect(run('channel-bot-set', { pairs: ['credentialRef=null'], expectedRevision: '2' })).rejects.toMatchObject({ code: 'FOUNDATION_REVISION_CONFLICT' });
    expect(await run('channel-bot-set', { pairs: ['credentialRef=null'], expectedRevision: '3' })).toMatchObject({ bot: { credentialStatus: 'missing', revision: 4 } });
    expect((await repos.channelBots.get('draft/bot'))?.credentialRef).toBeUndefined();
    const shown = await run('channel-bot-show');
    expect(JSON.stringify(shown)).not.toMatch(/"appSecret"|"value"|opaque.reference/);
  });

  it('preserves permission, disabled-state restrictions and SecretRef readiness checks', async () => {
    const { repos, deny, fetcher, run } = await foundationRuntime();
    await repos.secretRefs.create({ id: 'invalid_ref', kind: 'lark_app_secret', provider: 'local-file-v1', referenceKey: 'opaque.other', status: 'invalid' });
    expect(await run('channel-bot-set', { pairs: ['credentialRef=invalid_ref'] })).toMatchObject({ bot: { credentialStatus: 'invalid', blockerCodes: expect.arrayContaining(['channel_bot_credential_invalid']) } });
    await expect(run('channel-bot-set', { pairs: ['state=active'] })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    await expect(run('channel-bot-set', { pairs: ['credentialRef=ref_cli'], expectedRevision: '0' })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    await expect(run('channel-bot-set', { pairs: ['appSecret=raw_secret'] })).rejects.toMatchObject({ code: 'SETTINGS_KEY_UNKNOWN' });
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1);
    deny();
    await expect(run('channel-bot-set', { pairs: ['credentialRef=ref_cli'] })).rejects.toMatchObject({ code: 'FOUNDATION_PERMISSION_DENIED' });
    expect((await repos.channelBots.get('draft/bot'))?.revision).toBe(2);
  });
});

/** CLI 发出的请求直接交给内存里的服务端路由处理，校验和保存都走真实代码。 */
function bridge(app: FastifyInstance) {
  return vi.fn(async (url: URL | string | Request, init?: RequestInit) => {
    const { pathname, search } = new URL(String(url));
    const response = await app.inject({ method: init?.method as 'GET', url: `${pathname}${search}`, headers: init?.headers as Record<string, string>, payload: init?.body as string | undefined });
    return new Response(response.body, { status: response.statusCode, headers: { 'content-type': 'application/json' } });
  });
}

describe('settings bot admin', () => {
  async function adminRuntime() {
    vi.stubEnv('dutydeck_group_tools_token', ''); vi.stubEnv('dutydeck_session_id', '');
    const { createPluginManagementAuthorizer } = await import('../plugins/management-auth.js');
    const repos = createRepositories(':memory:'); cleanups.push(() => repos.close());
    await repos.config.set(larkBotsConfigKey, JSON.stringify([{ appId: 'cli_a', appSecret: 'fixture', listening: false, permissionMode: 'ask', defaultAgentId: 'codex' }]));
    await repos.channelBots.create({ id: 'live/bot', channel: 'lark', externalAppId: 'cli_a', displayName: 'Bot', brand: 'feishu', state: 'staged' });
    await repos.config.set('lark.live-owner.cli_a', JSON.stringify({ channelBotId: 'live/bot', activeGroups: [] }));
    const manager = new LarkGroupManager(repos, { client: () => ({ getContactUser: async (openId: string) => openId === 'ou_bob' ? { openId, name: 'Bob' } : undefined, batchGetIdByEmail: async (email: string) => email === 'bob@example.test' ? 'ou_bob' : undefined }) as any });
    const app = await buildApp({} as any, { lark: { env: { DUTYDECK_DISABLE_LARK_LISTENER: 'true' }, config: repos.config, groupManager: manager,
      authorizeOwner: createPluginManagementAuthorizer({ authEnabled: true, mode: 'token', getToken: async () => 'owner-token', getPasswordHash: async () => null }) } });
    cleanups.push(() => app.close());
    const run = (action: SettingsAction, user?: string, token = 'owner-token', highRisk = false) => runSettingsCli(action, { ...target, appId: 'cli_a', highRisk, ...(user ? { user } : {}) }, { fetcher: bridge(app), readToken: () => token });
    return { manager, run };
  }

  it('lists, adds by open_id or email, and removes with the saved revision', async () => {
    const { manager, run } = await adminRuntime();
    expect(await run('bot-admin-list')).toEqual({ managed: true, admins: [] });
    expect(await run('bot-admin-add', 'bob@example.test')).toMatchObject({ added: true, admin: { openId: 'ou_bob', name: 'Bob' } });
    expect(await run('bot-admin-add', 'ou_bob')).toMatchObject({ added: false });
    expect(await run('bot-admin-add', 'ou_bob', 'owner-token', true)).toMatchObject({ added: false, admin: { highRisk: true } });
    expect(await manager.botAdmin('cli_a', 'ou_bob')).toBe(true);
    await expect(run('bot-admin-add', 'ou_foreign')).rejects.toMatchObject({ code: 'LARK_USER_NOT_FOUND' });
    await expect(run('bot-admin-add')).rejects.toMatchObject({ code: 'SETTINGS_ARGUMENT_REQUIRED' });
    await expect(run('bot-admin-remove', 'ou_foreign')).rejects.toMatchObject({ code: 'SETTINGS_BOT_ADMIN_NOT_FOUND' });
    expect(await run('bot-admin-remove', 'ou_bob')).toEqual({ removed: 'ou_bob', managed: true, admins: [] });
    expect(await manager.botAdmin('cli_a', 'ou_bob')).toBe(false);
  });

  it('refuses changes from Agent sessions and requests without installation administrator credentials', async () => {
    const { manager, run } = await adminRuntime();
    await run('bot-admin-add', 'ou_bob');
    for (const token of ['v1.session', 'group-admin']) for (const action of ['bot-admin-list', 'bot-admin-add', 'bot-admin-remove'] as const) await expect(run(action, 'ou_bob', token)).rejects.toMatchObject({ code: 'LARK_BOT_ADMINS_OWNER_REQUIRED' });
    for (const name of ['dutydeck_group_tools_token', 'dutydeck_session_id']) {
      vi.stubEnv(name, 'session');
      for (const action of ['bot-admin-add', 'bot-admin-remove'] as const) await expect(run(action, 'ou_bob')).rejects.toMatchObject({ code: 'SETTINGS_OWNER_REQUIRED' });
      expect(await run('bot-admin-list')).toMatchObject({ admins: [{ openId: 'ou_bob' }] });
      vi.stubEnv(name, '');
    }
    expect(await manager.botAdmin('cli_a', 'ou_bob')).toBe(true);
  });

  it('maps the documented commands to the settings actions', async () => {
    const settings = vi.fn(async () => {});
    for (const [args, action, input] of [
      [['list', 'cli_a'], 'bot-admin-list', { appId: 'cli_a' }],
      [['add', 'cli_a', 'bob@example.test'], 'bot-admin-add', { appId: 'cli_a', user: 'bob@example.test', highRisk: false }],
      [['add', 'cli_a', 'ou_bob', '--high-risk'], 'bot-admin-add', { appId: 'cli_a', user: 'ou_bob', highRisk: true }],
      [['remove', 'cli_a', 'ou_bob'], 'bot-admin-remove', { appId: 'cli_a', user: 'ou_bob' }]
    ] as const) {
      await createCliProgram('0.0.7', { settings }).parseAsync(['node', 'dutydeck', 'settings', 'bot', 'admin', ...args]);
      expect(settings).toHaveBeenLastCalledWith(action, expect.objectContaining(input));
    }
  });
});

async function botRuntime() {
  const repos = createRepositories(':memory:');
  cleanups.push(() => repos.close());
  await repos.config.set(larkBotsConfigKey, JSON.stringify([{ appId: 'cli_a', appSecret: 'secret-a', listening: false, permissionMode: 'ask', defaultAgentId: 'codex' }]));
  const app = await buildApp({} as any, { lark: { env: { DUTYDECK_DISABLE_LARK_LISTENER: 'true' }, config: repos.config, fetcher: vi.fn(async () => { throw new Error('Unexpected network'); }) } });
  cleanups.push(() => app.close());
  const fetcher = bridge(app);
  return { repos, fetcher, run: (action: SettingsAction, input: SettingsCliInput = {}) => runSettingsCli(action, { ...target, ...input }, { fetcher, readToken }) };
}

describe('settings CLI Lark credential stage', () => {
  it('binds an international Lark app on its own domain and keeps stage restrictions and CAS', async () => {
    const values = new Map<string, string>();
    const config = { get: async (key: string) => values.get(key), set: async (key: string, value: string) => { values.set(key, value); } };
    const upstream = vi.fn(async (input: URL | string | Request) => {
      const url = String(input);
      expect(url).toMatch(/^https:\/\/open\.larksuite\.com\//);
      if (url.includes('/auth/v3/tenant_access_token/internal')) return json({ code: 0, tenant_access_token: 'fixture-token', expire: 7200 });
      if (url.includes('/bot/v3/info')) return json({ code: 0, bot: { app_name: 'Lark bot', open_id: 'ou_bot', activate_status: 2 } });
      throw new Error(`Unexpected endpoint: ${url}`);
    });
    const app = Fastify();
    cleanups.push(() => app.close());
    await mountLarkRoutes(app, { config, env: {}, listeningDisabled: true, fetcher: upstream });
    const request = bridge(app);
    let race = false;
    const fetcher = vi.fn(async (url: URL | string | Request, init?: RequestInit) => {
      if (race && init?.method === 'PUT') {
        race = false;
        const bots = JSON.parse(values.get(larkBotsConfigKey)!);
        bots[0].revision++;
        values.set(larkBotsConfigKey, JSON.stringify(bots));
      }
      return request(url, init);
    });
    const run = (action: SettingsAction, input: SettingsCliInput) => runSettingsCli(action, { ...target, ...input }, { fetcher, readToken });
    const input = { appId: 'cli_lark', appSecret: 'synthetic', pairs: ['brand=lark'] };
    expect(await run('bot-add', input)).toMatchObject({ bot: { appId: 'cli_lark', brand: 'lark', revision: 1 } });
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(await readLarkConfig(config, 'cli_lark')).toMatchObject({ appSecret: 'synthetic', brand: 'lark', revision: 1 });
    expect(JSON.parse(String(fetcher.mock.calls[0]![1]!.body))).toMatchObject({ stage: 'lark', expectedRevision: 0, brand: 'lark' });
    await expect(run('bot-add', input)).rejects.toMatchObject({ code: 'LARK_BOT_ALREADY_CONFIGURED' });
    race = true;
    await expect(run('bot-set', { appId: 'cli_lark', pairs: ['brand=lark'] })).rejects.toMatchObject({ code: 'LARK_CONFIG_REVISION_CONFLICT' });
    expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]!.body))).toMatchObject({ stage: 'lark', expectedRevision: 1, brand: 'lark' });
    const before = values.get(larkBotsConfigKey);
    for (const pairs of [['brand=lark', 'defaultAgentId=codex'], ['brand=lark', 'permissionMode=full-trust'], ['brand=lark', 'listening=true']]) {
      await expect(run('bot-add', { ...input, appId: 'cli_other', pairs })).rejects.toMatchObject({ code: 'SETTINGS_KEYS_CONFLICT' });
      await expect(run('bot-set', { appId: 'cli_lark', pairs })).rejects.toMatchObject({ code: 'SETTINGS_KEYS_CONFLICT' });
    }
    expect(values.get(larkBotsConfigKey)).toBe(before);
  });
});

describe('settings CLI default Agent approval', () => {
  it.each(['ask', 'approve-reads'] as const)('preserves %s bot settings when switching to an incompatible terminal Agent', async permissionMode => {
    const values = new Map([[larkBotsConfigKey, JSON.stringify([{ appId: 'cli_a', appSecret: 'synthetic', defaultAgentId: 'claude', permissionMode, revision: 1 }])]]);
    const config = { get: async (key: string) => values.get(key), set: async (key: string, value: string) => { values.set(key, value); } };
    const agents = { get: async (id: string) => ({ id, protocol: 'pty-cli', adapterId: id === 'claude' ? 'claude-code' : 'codex' }) } as any;
    const app = Fastify();
    cleanups.push(() => app.close());
    await mountLarkRoutes(app, { config, agents, env: {}, listeningDisabled: true });
    const fetcher = bridge(app);
    const run = (pairs: string[]) => runSettingsCli('bot-set', { ...target, appId: 'cli_a', pairs }, { fetcher, readToken });
    await expect(run(['defaultAgentId=codex'])).rejects.toMatchObject({ code: 'LARK_APPROVAL_UNSUPPORTED' });
    expect(await readLarkConfig(config, 'cli_a')).toMatchObject({ defaultAgentId: 'claude', permissionMode, revision: 1 });
    await expect(run(['defaultAgentId=codex', 'permissionMode=full-trust'])).rejects.toMatchObject({ code: 'LARK_FULL_TRUST_CONFIRMATION_REQUIRED' });
    expect(await readLarkConfig(config, 'cli_a')).toMatchObject({ defaultAgentId: 'claude', permissionMode, revision: 1 });
    expect(await run(['defaultAgentId=codex', 'permissionMode=full-trust', 'fullTrustConfirmed=true']))
      .toMatchObject({ bot: { defaultAgentId: 'codex', permissionMode: 'full-trust', fullTrustConfirmed: true, revision: 2 } });
  });
});

describe('settings CLI against the real bot routes', () => {
  it('sets, reads and clears the trigger emoji and refuses bot receipt emoji', async () => {
    const { repos, run } = await botRuntime();
    const bot = { appId: 'cli_a' };
    const set = (emoji: string) => run('bot-set', { ...bot, pairs: [`reactionTriggerEmoji=${emoji}`] });
    expect((await run('bot-show', bot) as { bot: object }).bot).not.toHaveProperty('reactionTriggerEmoji');
    await expect(set(' THUMBSUP ')).resolves.toMatchObject({ bot: { reactionTriggerEmoji: 'THUMBSUP' } });
    await expect(run('bot-show', bot)).resolves.toMatchObject({ bot: { reactionTriggerEmoji: 'THUMBSUP' } });
    for (const emoji of ['OK', 'CheckMark', 'CrossMark', 'Typing']) {
      await expect(set(emoji)).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG', message: expect.stringContaining('回执') });
    }
    expect(await readLarkConfig(repos.config, bot.appId)).toMatchObject({ reactionTriggerEmoji: 'THUMBSUP' });
    await set('');
    expect((await run('bot-show', bot) as { bot: object }).bot).not.toHaveProperty('reactionTriggerEmoji');
  });

  it('labels unknown prompt usages in prompt-history without confusing them with empty prompts', async () => {
    const { repos, run } = await botRuntime();
    await repos.config.set('bot_prompt_version/usage/unrecorded', JSON.stringify({ schemaVersion: 1, appId: 'cli_a', taskId: 'unrecorded' }));
    await repos.config.set('bot_prompt_version/usage/empty', JSON.stringify({ schemaVersion: 1, appId: 'cli_a', taskId: 'empty', botPromptVersion: 0 }));
    await repos.config.set('bot_prompt_version/usage/other', JSON.stringify({ schemaVersion: 1, appId: 'cli_other', taskId: 'other' }));
    expect(await run('bot-prompt-history', { appId: 'cli_a' })).toMatchObject({
      unrecordedUsages: [{ taskId: 'unrecorded', label: '未记录版本' }]
    });
  });

  it('lists, shows, compares and rolls back immutable prompt versions through the real API', async () => {
    const { repos, run, fetcher } = await botRuntime();
    await run('bot-set', { appId: 'cli_a', pairs: ['preInjectPrompt=第一版'] });
    await run('bot-set', { appId: 'cli_a', pairs: ['preInjectPrompt=第二版'] });
    const history = await run('bot-prompt-history', { appId: 'cli_a' });
    expect(history.versions).toMatchObject([{ version: 1, source: 'cli', characters: 3, current: false }, { version: 2, source: 'cli', characters: 3, current: true }]);
    expect(history.versions[0].sha256).toHaveLength(8);
    expect(await run('bot-prompt-show', { appId: 'cli_a', version: '1' })).toMatchObject({ version: 1, text: '第一版' });
    expect(await run('bot-prompt-diff', { appId: 'cli_a', version: '1', compareVersion: '2' })).toMatchObject({ diff: expect.stringContaining('-第一版') });
    await run('bot-prompt-rollback', { appId: 'cli_a', version: '1' });
    expect((await readLarkConfig(repos.config, 'cli_a'))?.preInjectPrompt).toBe('第一版');
    expect((await run('bot-prompt-history', { appId: 'cli_a' })).versions.at(-1)).toMatchObject({ version: 3, source: 'rollback', rollbackFrom: 1, current: true });
    await expect(run('bot-prompt-show', { appId: 'cli_a', version: '999' })).rejects.toMatchObject({ code: 'PROMPT_VERSION_NOT_FOUND' });
    await expect(run('bot-prompt-diff', { appId: 'cli_a', version: '0', compareVersion: '2' })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    const response = await fetcher(new URL(target.url + '/api/lark/bots/cli_a/prompt-versions/1/rollback'), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expectedRevision: 1 })
    });
    expect(response.status).toBe(409);
    expect((await run('bot-prompt-history', { appId: 'cli_a' })).versions).toHaveLength(3);
  });

  it('validates high-risk user IDs submitted through the Agent stage before saving', async () => {
    const { repos, run } = await botRuntime();
    const before = await readLarkConfig(repos.config, 'cli_a');
    // A target-app definitive miss must reach the CLI as the route's identity error.
    const app = Fastify(); cleanups.push(() => app.close());
    await mountLarkRoutes(app, { config: repos.config, env: {}, listeningDisabled: true, fetcher: async url => String(url).includes('tenant_access_token')
      ? json({ code: 0, tenant_access_token: 'fixture-token', expire: 7200 })
      : json({ code: 99992361, msg: 'foreign app open_id' }) });
    await expect(runSettingsCli('bot-set', { ...target, appId: 'cli_a', pairs: ['highRiskAllowedUsers=[{"openId":"ou_foreign","name":"Other"}]'] }, { fetcher: bridge(app), readToken }))
      .rejects.toMatchObject({ code: 'LARK_OWNER_OPENID_CROSS_APP' });
    expect(await readLarkConfig(repos.config, 'cli_a')).toEqual(before);
    expect((await run('bot-set', { appId: 'cli_a', pairs: ['highRiskAllowedUsers=[]'] })).bot.highRiskAllowedUsers).toEqual([]);
  });

  it('prepares draft fallback hooks without saving or downgrading an enforced bot, then saves normally', async () => {
    const { repos, run } = await botRuntime();
    const workspace = await mkdtemp(join(tmpdir(), 'dutydeck-draft-hook-'));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));
    vi.stubEnv('CODEX_PATH', resolve('tests/fixtures/mock-codex-hooks.mjs'));
    vi.stubEnv('CODEX_HOME', workspace);
    await writeFile(join(workspace, 'hooks-probe-state.json'), JSON.stringify({ projectTrusted: true, hookTrustStatus: 'trusted' }));
    await repos.config.set(larkBotsConfigKey, JSON.stringify([{ appId: 'cli_a', appSecret: 'secret-a', listening: false, permissionMode: 'ask', defaultAgentId: 'claude', riskControlMode: 'enforced', revision: 7, workspace: '/saved-workspace' }]));
    const before = await readLarkConfig(repos.config, 'cli_a');
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['fallbackAgentId=codex', `workspace=${workspace}`] })).rejects.toMatchObject({ code: 'RISK_CONTROL_HOOK_NOT_READY' });
    await run('bot-install-hook', { appId: 'cli_a', prepare: true, pairs: ['fallbackAgentId=codex', `workspace=${workspace}`] });
    expect(await readLarkConfig(repos.config, 'cli_a')).toEqual(before);
    expect(await readFile(join(workspace, '.codex/hooks.json'), 'utf8')).toContain('dutydeck-lark-high-risk-guard-codex.mjs');
    expect(await readFile(join(workspace, '.claude/settings.json'), 'utf8')).toContain('dutydeck-lark-high-risk-guard-claude.mjs');
    expect((await run('bot-set', { appId: 'cli_a', pairs: ['fallbackAgentId=codex', `workspace=${workspace}`] })).bot).toMatchObject({ revision: 8, fallbackAgentId: 'codex', workspace, riskControlMode: 'enforced' });
    await run('bot-install-hook', { appId: 'cli_a' });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ revision: 9, riskControlMode: 'enforced' });
    await expect(run('bot-install-hook', { appId: 'cli_a', prepare: true, pairs: ['preInjectPrompt=unrelated'] })).rejects.toMatchObject({ code: 'SETTINGS_KEY_UNKNOWN' });
  });

  it('rejects invalid reply and memory enums before writing, while retaining explicit automatic replies', async () => {
    const { repos, run } = await botRuntime();
    const before = await readLarkConfig(repos.config, 'cli_a');
    for (const field of ['p2pMode', 'groupReplyMode', 'groupMemoryScope', 'brand']) await expect(run('bot-set', { appId: 'cli_a', pairs: [`${field}=invalid`] })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    expect(await readLarkConfig(repos.config, 'cli_a')).toEqual(before);
    expect((await run('bot-set', { appId: 'cli_a', pairs: ['p2pMode=thread', 'groupReplyMode=auto'] })).bot).toMatchObject({ p2pMode: 'thread' });
    expect(await readLarkConfig(repos.config, 'cli_a')).not.toHaveProperty('groupReplyMode');
  });

  it('saves, reads, rejects the primary and clears a fallback Agent', async () => {
    const { run } = await botRuntime();
    expect((await run('bot-set', { appId: 'cli_a', pairs: ['fallbackAgentId=ccflash'] })).bot).toMatchObject({ fallbackAgentId: 'ccflash' });
    expect((await run('bot-show', { appId: 'cli_a' })).bot).toMatchObject({ fallbackAgentId: 'ccflash' });
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['fallbackAgentId=codex'] })).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG' });
    expect((await run('bot-set', { appId: 'cli_a', pairs: ['fallbackAgentId='] })).bot).not.toHaveProperty('fallbackAgentId');
  });

  it('roundtrips and clears the per-bot fallback model without changing the primary model', async () => {
    const { run } = await botRuntime();
    expect((await run('bot-set', { appId: 'cli_a', pairs: ['fallbackAgentId=ccflash', 'fallbackModel=gpt-6.1-sol', 'defaultModel=primary-model'] })).bot)
      .toMatchObject({ fallbackAgentId: 'ccflash', fallbackModel: 'gpt-6.1-sol', defaultModel: 'primary-model' });
    expect((await run('bot-show', { appId: 'cli_a' })).bot).toMatchObject({ fallbackModel: 'gpt-6.1-sol' });
    expect((await run('bot-set', { appId: 'cli_a', pairs: ['fallbackModel='] })).bot).not.toHaveProperty('fallbackModel');
    await run('bot-set', { appId: 'cli_a', pairs: ['fallbackModel=gpt-6.1-sol'] });
    expect((await run('bot-set', { appId: 'cli_a', pairs: ['fallbackAgentId='] })).bot).not.toHaveProperty('fallbackModel');
  });

  it('rejects malformed routing weights before enforced hook checks', async () => {
    const { run } = await botRuntime();
    for (const weights of ['{}', '[null]', 'null']) await expect(run('bot-set', { appId: 'cli_a', pairs: [`defaultAgentWeights=${weights}`, 'riskControlMode=enforced'] }), weights).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG' });
  });

  it('saves, reads and clears Agent routing weights', async () => {
    const { run } = await botRuntime();
    const weights = [{ agentId: 'codex', weight: 30 }, { agentId: 'ccflash', weight: 70 }];
    expect((await run('bot-set', { appId: 'cli_a', pairs: [`defaultAgentWeights=${JSON.stringify(weights)}`] })).bot).toMatchObject({ defaultAgentWeights: weights });
    expect((await run('bot-show', { appId: 'cli_a' })).bot).toMatchObject({ defaultAgentWeights: weights });
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['defaultAgentWeights=[{"agentId":"codex","weight":0}]'] })).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG' });
    expect((await run('bot-set', { appId: 'cli_a', pairs: ['defaultAgentWeights=[]'] })).bot).not.toHaveProperty('defaultAgentWeights');
  });

  it('clears each explicit reply mode with auto without changing omitted-field semantics', async () => {
    const { repos, run, fetcher } = await botRuntime();
    for (const mode of ['chat', 'shared', 'new-topic', 'chat-topic']) {
      await run('bot-set', { appId: 'cli_a', pairs: [`groupReplyMode=${mode}`] });
      await run('bot-set', { appId: 'cli_a', pairs: [`preInjectPrompt=retain ${mode}`] });
      expect((await readLarkConfig(repos.config, 'cli_a'))?.groupReplyMode, mode).toBe(mode);
      const result = await run('bot-set', { appId: 'cli_a', pairs: ['groupReplyMode=auto'] });
      expect(result.bot, mode).not.toHaveProperty('groupReplyMode');
      expect(await readLarkConfig(repos.config, 'cli_a'), mode).not.toHaveProperty('groupReplyMode');
      const last = fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT').at(-1)!;
      expect(JSON.parse(String(last[1]!.body)), mode).toMatchObject({ groupReplyMode: null });
    }
  });

  it('sets, preserves and clears cardLinks and rejects unsafe URLs atomically', async () => {
    const { repos, run } = await botRuntime();
    const links = [{ label: 'Open task', url: 'https://client.example.test/tasks/{sessionId}', android_url: 'client://tasks/{sessionId}' }];
    expect((await run('bot-set', { appId: 'cli_a', pairs: [`cardLinks=${JSON.stringify(links)}`] })).bot).toMatchObject({ cardLinks: links });
    await run('bot-set', { appId: 'cli_a', pairs: ['preInjectPrompt=preserve links'] });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ cardLinks: links });
    const before = await repos.config.get('lark.bots');
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['cardLinks=[{"label":"Bad","url":"https://client.example.test","ios_url":"javascript:alert(1)"}]'] })).rejects.toThrow();
    expect(await repos.config.get('lark.bots')).toBe(before);
    for (const key of ['url', 'android_url', 'ios_url', 'pc_url']) {
      const oversized = [{ ...links[0], [key]: 'https://client.example.test/' + 'x'.repeat(2048) }];
      await expect(run('bot-set', { appId: 'cli_a', pairs: [`cardLinks=${JSON.stringify(oversized)}`] })).rejects.toThrow();
      expect(await repos.config.get('lark.bots')).toBe(before);
    }
    expect((await run('bot-set', { appId: 'cli_a', pairs: ['cardLinks='] })).bot).toMatchObject({ cardLinks: [] });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ cardLinks: [] });
  });

  it('changes bot settings with typed values and the current revision, like the dashboard', async () => {
    const { repos, run } = await botRuntime();
    const before = (await run('bot-show', { appId: 'cli_a' })).bot as { revision: number };
    const result = await run('bot-set', { appId: 'cli_a', pairs: ['adhdMode=true', 'quotaAutoResume=true', 'voiceTranscription=true', 'mentionPolicy=never', 'pinAfterMs=null', 'idleCompactHours=48', 'workerAgentIds=codex, claude-code', 'preInjectPrompt=先读 AGENTS.md'] });
    expect(result.bot).toMatchObject({ appId: 'cli_a', revision: before.revision + 1, adhdMode: true, quotaAutoResume: true, voiceTranscription: true, mentionPolicy: 'never', idleCompactHours: 48, workerAgentIds: ['codex', 'claude-code'], preInjectPrompt: '先读 AGENTS.md' });
    expect(result.bot).not.toHaveProperty('appSecret');
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ appSecret: 'secret-a', adhdMode: true, mentionPolicy: 'never' });
    expect((await run('bot-list')).bots).toEqual([expect.objectContaining({ appId: 'cli_a', defaultAgentId: 'codex', listening: false })]);
  });

  it('round-trips default-off reply polishing settings and clears independent selection', async () => {
    const { run } = await botRuntime();
    expect((await run('bot-show', { appId: 'cli_a' })).bot).toMatchObject({ replyPolishEnabled: false });
    const saved = await run('bot-set', { appId: 'cli_a', pairs: ['replyPolishAgentId=codex', 'replyPolishModel=editor-model', 'replyPolishEnabled=true', 'replyPolishTimeoutMs=120000'] });
    expect(saved.bot).toMatchObject({ replyPolishEnabled: true, replyPolishAgentId: 'codex', replyPolishModel: 'editor-model', replyPolishTimeoutMs: 120000 });
    const cleared = await run('bot-set', { appId: 'cli_a', pairs: ['replyPolishEnabled=false', 'replyPolishAgentId=', 'replyPolishModel='] });
    expect(cleared.bot).toMatchObject({ replyPolishEnabled: false });
    expect(cleared.bot).not.toHaveProperty('replyPolishAgentId');
    expect(cleared.bot).not.toHaveProperty('replyPolishModel');
    expect(cleared.bot).toMatchObject({ replyPolishTimeoutMs: 120000 });
    const defaults = await run('bot-set', { appId: 'cli_a', pairs: ['replyPolishTimeoutMs=null'] });
    expect(defaults.bot).toMatchObject({ replyPolishTimeoutMs: 60000 });
  });

  it('defaults busy triage off and saves typed on/off values through the bot route', async () => {
    const { repos, run } = await botRuntime();
    expect((await run('bot-show', { appId: 'cli_a' })).bot).toMatchObject({ busyTriage: false });
    expect((await run('bot-set', { appId: 'cli_a', pairs: ['busyTriage=true'] })).bot).toMatchObject({ busyTriage: true });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ busyTriage: true });
    await run('bot-set', { appId: 'cli_a', pairs: ['preInjectPrompt=keep busy setting'] });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ busyTriage: true });
    expect((await run('bot-set', { appId: 'cli_a', pairs: ['busyTriage=false'] })).bot).toMatchObject({ busyTriage: false });
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['busyTriage=maybe'] })).rejects.toThrow();
  });

  it('defaults steering own messages off and saves typed on/off values through the bot route', async () => {
    const { repos, run } = await botRuntime();
    expect((await run('bot-show', { appId: 'cli_a' })).bot).toMatchObject({ steerOwnMessages: false });
    expect((await run('bot-set', { appId: 'cli_a', pairs: ['steerOwnMessages=true'] })).bot).toMatchObject({ steerOwnMessages: true });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ steerOwnMessages: true });
    await run('bot-set', { appId: 'cli_a', pairs: ['preInjectPrompt=keep steering setting'] });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ steerOwnMessages: true });
    expect((await run('bot-set', { appId: 'cli_a', pairs: ['steerOwnMessages=false'] })).bot).toMatchObject({ steerOwnMessages: false });
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['steerOwnMessages=maybe'] })).rejects.toThrow();
  });

  it('defaults bot loop guard off and saves typed values through the bot route', async () => {
    const { repos, run } = await botRuntime();
    expect((await run('bot-show', { appId: 'cli_a' })).bot).toMatchObject({ botLoopGuard: false });
    expect((await run('bot-set', { appId: 'cli_a', pairs: ['botLoopGuard=true'] })).bot).toMatchObject({ botLoopGuard: true });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ botLoopGuard: true });
    expect((await run('bot-set', { appId: 'cli_a', pairs: ['botLoopGuard=false'] })).bot).toMatchObject({ botLoopGuard: false });
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['botLoopGuard=maybe'] })).rejects.toThrow();
  });

  it('persists card forwarding through CLI/API updates and redacts its token from all public results', async () => {
    const { repos, run } = await botRuntime();
    const forwarding = { owner: 'sample-service', url: 'http://127.0.0.1:14432/cards', token: 'private-forward-token', legacyActions: ['ack'] };
    const result = await run('bot-set', { appId: 'cli_a', pairs: [`cardActionForwarding=${JSON.stringify(forwarding)}`] });
    expect(result.bot).toMatchObject({ cardActionForwarding: { owner: forwarding.owner, url: forwarding.url, legacyActions: ['ack'] } });
    expect(JSON.stringify(result)).not.toContain(forwarding.token);
    expect((result.bot as any).cardActionForwarding).not.toHaveProperty('token');
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ cardActionForwarding: forwarding });
    await run('bot-set', { appId: 'cli_a', pairs: ['preInjectPrompt=keep forwarding'] });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ cardActionForwarding: forwarding });
    expect(JSON.stringify(await run('bot-show', { appId: 'cli_a' }))).not.toContain(forwarding.token);
    expect(JSON.stringify(await run('bot-list'))).not.toContain(forwarding.token);
    await expect(run('bot-set', { appId: 'cli_a', pairs: [`cardActionForwarding=${JSON.stringify({ ...forwarding, legacyActions: ['cancel'] })}`] })).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG' });
    await expect(run('bot-set', { appId: 'cli_a', pairs: [`cardActionForwarding=${JSON.stringify({ ...forwarding, url: 'http://remote.example/cards' })}`] })).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG' });
    await run('bot-set', { appId: 'cli_a', pairs: ['cardActionForwarding=null'] });
    expect(await readLarkConfig(repos.config, 'cli_a')).not.toHaveProperty('cardActionForwarding');
    expect((await run('bot-show', { appId: 'cli_a' })).bot).not.toHaveProperty('cardActionForwarding');
    expect(fieldsHelp(botFields)).toContain('cardActionForwarding=<JSON>');
  });

  it('saves ordered event handlers, hides tokens, preserves them by ID, and requires credentials when changing URL', async () => {
    const { repos, run } = await botRuntime();
    const first = { id: 'first', eventTypes: ['card.action.trigger'], url: 'http://127.0.0.1:14432/events', token: 'private-first-token', owner: 'sample-service' };
    const second = { id: 'second', eventTypes: ['im.message.receive_v1'], url: 'https://receiver.example/events', token: 'private-second-token' };
    const saved = await run('bot-set', { appId: 'cli_a', pairs: [`eventHandlers=${JSON.stringify([first, second])}`] });
    expect((saved.bot as any).eventHandlers.map((handler: any) => handler.id)).toEqual(['first', 'second']);
    for (const output of [saved, await run('bot-show', { appId: 'cli_a' }), await run('bot-list')]) {
      expect(JSON.stringify(output)).not.toContain(first.token); expect(JSON.stringify(output)).not.toContain(second.token);
    }
    const { token: _firstToken, ...publicFirst } = first;
    const { token: _secondToken, ...publicSecond } = second;
    await run('bot-set', { appId: 'cli_a', pairs: [`eventHandlers=${JSON.stringify([publicSecond, publicFirst])}`] });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ eventHandlers: [second, first] });
    await run('bot-set', { appId: 'cli_a', pairs: ['preInjectPrompt=keep handlers'] });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ eventHandlers: [second, first] });
    await expect(run('bot-set', { appId: 'cli_a', pairs: [`eventHandlers=${JSON.stringify([{ ...publicFirst, url: 'https://new.example/events' }])}`] })).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG' });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ eventHandlers: [second, first] });
    await expect(run('bot-set', { appId: 'cli_a', pairs: [`eventHandlers=${JSON.stringify([{ ...publicFirst, id: 'new' }])}`] })).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG' });
    await run('bot-set', { appId: 'cli_a', pairs: [`eventHandlers=${JSON.stringify([{ ...publicFirst, url: 'https://new.example/events', token: 'rotated-token' }])}`] });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ eventHandlers: [{ id: 'first', token: 'rotated-token', url: 'https://new.example/events' }] });
    await run('bot-set', { appId: 'cli_a', pairs: ['eventHandlers=[]'] });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ eventHandlers: [] });
    await run('bot-set', { appId: 'cli_a', pairs: ['eventHandlers=null'] });
    expect(await readLarkConfig(repos.config, 'cli_a')).not.toHaveProperty('eventHandlers');
    expect(fieldsHelp(botFields)).toContain('eventHandlers=<JSON>');
  });

  it('preserves corrupt handlers on migrations and writes to other bots, requires explicit repair, and exposes safe diagnostics', async () => {
    const { repos, run } = await botRuntime();
    const broken = [{ id: 'broken', eventTypes: ['card.action.trigger'], url: 'http://remote.example', token: 'invalid-handler-secret' }];
    await repos.config.set(larkBotsConfigKey, JSON.stringify([
      { appId: 'cli_a', appSecret: 'secret-a', listening: false, permissionMode: 'ask', defaultAgentId: 'codex', eventHandlers: broken },
      { appId: 'cli_b', appSecret: 'secret-b', listening: false, permissionMode: 'ask', defaultAgentId: 'codex' }
    ]));
    const shown = await run('bot-show', { appId: 'cli_a' });
    expect(shown.bot).toHaveProperty('eventHandlersError'); expect(shown.bot).not.toHaveProperty('eventHandlers');
    expect(JSON.stringify(shown)).not.toContain('invalid-handler-secret');
    expect(JSON.parse((await repos.config.get(larkBotsConfigKey))!)[0].eventHandlers).toEqual(broken);
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['welcomeEnabled=false'] })).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG' });
    await run('bot-set', { appId: 'cli_b', pairs: ['welcomeEnabled=false'] });
    expect(JSON.parse((await repos.config.get(larkBotsConfigKey))!)[0].eventHandlers).toEqual(broken);
    await run('bot-set', { appId: 'cli_a', pairs: ['eventHandlers=null'] });
    expect((await run('bot-show', { appId: 'cli_a' })).bot).not.toHaveProperty('eventHandlersError');
  });

  it('shows, changes, and preserves the Agent badge switch through the settings API', async () => {
    const { repos, run, fetcher } = await botRuntime();
    expect((await run('bot-show', { appId: 'cli_a' })).bot.showAgentName).toBe(false);
    for (const showAgentName of [true, false]) {
      await run('bot-set', { appId: 'cli_a', pairs: [`showAgentName=${showAgentName}`] });
      await run('bot-set', { appId: 'cli_a', pairs: ['preInjectPrompt=keep badge preference'] });
      expect((await run('bot-show', { appId: 'cli_a' })).bot.showAgentName).toBe(showAgentName);
      expect((await readLarkConfig(repos.config, 'cli_a'))?.showAgentName).toBe(showAgentName);
    }
    const invalid = await fetcher(`${target.url}/api/lark/config`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ originalAppId: 'cli_a', showAgentName: 'true' }) });
    expect(invalid.status).toBe(400);
    expect(fieldsHelp(botFields)).toContain('showAgentName=<true|false>');
  });

  it('defaults welcomes on, saves and preserves the boolean setting, and rejects invalid API values', async () => {
    const { repos, run, fetcher } = await botRuntime();
    expect((await run('bot-show', { appId: 'cli_a' })).bot).toMatchObject({ welcomeEnabled: true });
    expect((await run('bot-set', { appId: 'cli_a', pairs: ['welcomeEnabled=false'] })).bot).toMatchObject({ welcomeEnabled: false });
    await run('bot-set', { appId: 'cli_a', pairs: ['preInjectPrompt=retain welcome preference'] });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ welcomeEnabled: false });
    const invalid = await fetcher(`${target.url}/api/lark/config`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ originalAppId: 'cli_a', welcomeEnabled: 'false' }) });
    expect(invalid.status).toBe(400);
    expect((await run('bot-set', { appId: 'cli_a', pairs: ['welcomeEnabled=true'] })).bot).toMatchObject({ welcomeEnabled: true });
    expect(fieldsHelp(botFields)).toContain('welcomeEnabled=<true|false>');
  });

  it('shows safe diagnostics for corrupt forwarding, preserves it on unrelated writes, and permits explicit repair', async () => {
    const { repos, run } = await botRuntime();
    const broken = { owner: 'sample-service', url: 'http://remote.example/cards', token: 'invalid-forward-secret' };
    await repos.config.set(larkBotsConfigKey, JSON.stringify([
      { appId: 'cli_a', appSecret: 'secret-a', listening: false, permissionMode: 'ask', defaultAgentId: 'codex', cardActionForwarding: broken },
      { appId: 'cli_b', appSecret: 'secret-b', listening: false, permissionMode: 'ask', defaultAgentId: 'codex' }
    ]));
    const shown = await run('bot-show', { appId: 'cli_a' });
    expect(shown.bot).toHaveProperty('cardActionForwardingError');
    expect(shown.bot).not.toHaveProperty('cardActionForwarding');
    expect(JSON.stringify(shown)).not.toContain(broken.token);
    const afterMigration = JSON.parse((await repos.config.get(larkBotsConfigKey))!);
    expect(afterMigration[0].cardActionForwarding).toEqual(broken);
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['welcomeEnabled=false'] })).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG' });
    await run('bot-set', { appId: 'cli_b', pairs: ['welcomeEnabled=false'] });
    expect(JSON.parse((await repos.config.get(larkBotsConfigKey))!)[0].cardActionForwarding).toEqual(broken);
    expect(JSON.parse((await repos.config.get(larkBotsConfigKey))!)[0]).not.toHaveProperty('cardActionForwardingError');
    await run('bot-set', { appId: 'cli_a', pairs: ['cardActionForwarding=null'] });
    expect((await run('bot-show', { appId: 'cli_a' })).bot).not.toHaveProperty('cardActionForwardingError');
    expect(await readLarkConfig(repos.config, 'cli_a')).not.toHaveProperty('cardActionForwarding');
  });

  it('reads and writes groupMemoryScope, defaulting to shared and rejecting unknown values', async () => {
    const { repos, run } = await botRuntime();
    expect((await run('bot-show', { appId: 'cli_a' })).bot).toMatchObject({ groupMemoryScope: 'shared' });
    const set = await run('bot-set', { appId: 'cli_a', pairs: ['groupMemoryScope=per-group'] });
    expect(set.bot).toMatchObject({ appId: 'cli_a', groupMemoryScope: 'per-group' });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ groupMemoryScope: 'per-group' });
    await run('bot-set', { appId: 'cli_a', pairs: ['preInjectPrompt=别的设置'] });
    expect((await run('bot-show', { appId: 'cli_a' })).bot).toMatchObject({ groupMemoryScope: 'per-group' });
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['groupMemoryScope=everyone'] })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    expect(await run('bot-set', { appId: 'cli_a', pairs: ['groupMemoryScope=shared'] })).toMatchObject({ bot: { groupMemoryScope: 'shared' } });
    expect(fieldsHelp(botFields)).toContain('groupMemoryScope=<shared|per-group>');
  });

  it('reads and writes claudeAutoMemory, defaulting to inherit and rejecting unknown values', async () => {
    const { repos, run } = await botRuntime();
    expect((await run('bot-show', { appId: 'cli_a' })).bot).toMatchObject({ claudeAutoMemory: 'inherit' });
    // inherit 是默认值：保存别的设置后，存储里仍然没有这个键。
    await run('bot-set', { appId: 'cli_a', pairs: ['preInjectPrompt=别的设置'] });
    expect(JSON.parse((await repos.config.get(larkBotsConfigKey))!)[0]).not.toHaveProperty('claudeAutoMemory');
    const set = await run('bot-set', { appId: 'cli_a', pairs: ['claudeAutoMemory=off'] });
    expect(set.bot).toMatchObject({ appId: 'cli_a', claudeAutoMemory: 'off' });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ claudeAutoMemory: 'off' });
    await run('bot-set', { appId: 'cli_a', pairs: ['groupMemoryScope=per-group'] });
    expect((await run('bot-show', { appId: 'cli_a' })).bot).toMatchObject({ claudeAutoMemory: 'off' });
    for (const value of ['on', 'OFF', 'true', 'null']) await expect(run('bot-set', { appId: 'cli_a', pairs: [`claudeAutoMemory=${value}`] })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ claudeAutoMemory: 'off' });
    expect(await run('bot-set', { appId: 'cli_a', pairs: ['claudeAutoMemory=inherit'] })).toMatchObject({ bot: { claudeAutoMemory: 'inherit' } });
    expect(await readLarkConfig(repos.config, 'cli_a')).not.toHaveProperty('claudeAutoMemory');
    expect(fieldsHelp(botFields)).toContain('claudeAutoMemory=<inherit|off>');
  });

  it('团队记忆：开关只认布尔值；单独指定的 Agent 和模型能清除，清除后存储里没有这两个键', async () => {
    const { repos, run } = await botRuntime(), set = (...pairs: string[]) => run('bot-set', { appId: 'cli_a', pairs });
    expect((await run('bot-show', { appId: 'cli_a' })).bot).toMatchObject({ teamMemoryEnabled: false });
    const agentId = JSON.parse((await repos.config.get(larkBotsConfigKey))!)[0].defaultAgentId as string;
    await set('teamMemoryEnabled=true', `teamMemoryAgentId=${agentId}`, 'teamMemoryModel=small'); await set('preInjectPrompt=别的设置');
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ teamMemoryEnabled: true, teamMemoryAgentId: agentId, teamMemoryModel: 'small' });
    await expect(set('teamMemoryEnabled=maybe')).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    await set('teamMemoryAgentId=', 'teamMemoryModel=');
    const [stored] = JSON.parse((await repos.config.get(larkBotsConfigKey))!), { bot } = await run('bot-show', { appId: 'cli_a' });
    for (const value of [stored, bot]) for (const key of ['teamMemoryAgentId', 'teamMemoryModel']) expect(value).not.toHaveProperty(key);
    expect(stored).toMatchObject({ teamMemoryEnabled: true });
  });

  it('reads, writes, partially preserves, and clears roleTitle and roleScope', async () => {
    const { repos, run } = await botRuntime();
    // 写入 roleTitle 和 roleScope
    const setRes = await run('bot-set', {
      appId: 'cli_a',
      pairs: ['roleTitle=告警值班', 'roleScope=负责全部告警与线上排查']
    });
    expect(setRes.bot).toMatchObject({
      appId: 'cli_a',
      roleTitle: '告警值班',
      roleScope: '负责全部告警与线上排查'
    });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({
      roleTitle: '告警值班',
      roleScope: '负责全部告警与线上排查'
    });
    const showRes = await run('bot-show', { appId: 'cli_a' });
    expect(showRes.bot).toMatchObject({
      roleTitle: '告警值班',
      roleScope: '负责全部告警与线上排查'
    });

    // 局部更新其他字段，roleTitle 和 roleScope 保持不变
    await run('bot-set', { appId: 'cli_a', pairs: ['preInjectPrompt=新做法'] });
    const showPreserved = await run('bot-show', { appId: 'cli_a' });
    expect(showPreserved.bot).toMatchObject({
      roleTitle: '告警值班',
      roleScope: '负责全部告警与线上排查',
      preInjectPrompt: '新做法'
    });

    // 传入空值清空
    await run('bot-set', { appId: 'cli_a', pairs: ['roleTitle=', 'roleScope='] });
    const showCleared = await run('bot-show', { appId: 'cli_a' });
    expect((showCleared.bot as any).roleTitle).toBeUndefined();
    expect((showCleared.bot as any).roleScope).toBeUndefined();
    expect(showCleared.bot).not.toHaveProperty('roleTitle');
    expect(showCleared.bot).not.toHaveProperty('roleScope');
  });

  it('sets, keeps across other edits, rejects overlong values and clears leaderSkill', async () => {
    const { repos, run } = await botRuntime();
    expect((await run('bot-set', { appId: 'cli_a', pairs: ['leaderSkill= team/leader '] })).bot).toMatchObject({ leaderSkill: 'team/leader' });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ leaderSkill: 'team/leader' });
    await run('bot-set', { appId: 'cli_a', pairs: ['preInjectPrompt=别的设置'] });
    expect((await run('bot-show', { appId: 'cli_a' })).bot).toMatchObject({ leaderSkill: 'team/leader' });
    await expect(run('bot-set', { appId: 'cli_a', pairs: [`leaderSkill=${'x'.repeat(301)}`] })).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG', message: expect.stringContaining('Leader 指引') });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ leaderSkill: 'team/leader' });
    await run('bot-set', { appId: 'cli_a', pairs: ['leaderSkill='] });
    expect((await run('bot-show', { appId: 'cli_a' })).bot).not.toHaveProperty('leaderSkill');
    expect(await readLarkConfig(repos.config, 'cli_a')).not.toHaveProperty('leaderSkill');
    expect(fieldsHelp(botFields)).toContain('leaderSkill=<text>');
  });

  it('sets notification tiers and quiet hours, keeps them across other edits, and rejects bad values', async () => {
    const { repos, run } = await botRuntime();
    expect((await run('bot-show', { appId: 'cli_a' })).bot).toMatchObject({ notifyMentionAction: true, notifyMentionDone: true });
    expect((await run('bot-show', { appId: 'cli_a' })).bot).not.toHaveProperty('notifyQuietHours');
    const set = await run('bot-set', { appId: 'cli_a', pairs: ['notifyMentionDone=false', 'notifyQuietHours=22:00-08:00'] });
    expect(set.bot).toMatchObject({ notifyMentionAction: true, notifyMentionDone: false, notifyQuietHours: '22:00-08:00' });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ notifyMentionAction: true, notifyMentionDone: false, notifyQuietHours: '22:00-08:00' });

    await run('bot-set', { appId: 'cli_a', pairs: ['preInjectPrompt=别的设置'] });
    expect((await run('bot-show', { appId: 'cli_a' })).bot).toMatchObject({ notifyMentionDone: false, notifyQuietHours: '22:00-08:00' });

    for (const bad of ['25:00-08:00', '22:00', '22:00-22:00', '8:00-9:00', 'always']) {
      await expect(run('bot-set', { appId: 'cli_a', pairs: [`notifyQuietHours=${bad}`] })).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG' });
    }
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['notifyMentionAction=maybe'] })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    expect(await readLarkConfig(repos.config, 'cli_a')).toMatchObject({ notifyQuietHours: '22:00-08:00' });

    await run('bot-set', { appId: 'cli_a', pairs: ['notifyQuietHours=', 'notifyMentionAction=false'] });
    const cleared = (await run('bot-show', { appId: 'cli_a' })).bot;
    expect(cleared).not.toHaveProperty('notifyQuietHours');
    expect(cleared).toMatchObject({ notifyMentionAction: false });
    expect(fieldsHelp(botFields)).toContain('notifyQuietHours=<text>');
  });

  it('rejects unknown keys and bad values before sending anything', async () => {
    const { fetcher, run } = await botRuntime();
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['adhdmode=true'] })).rejects.toMatchObject({ code: 'SETTINGS_KEY_UNKNOWN' });
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['adhdMode=yes'] })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID', message: 'adhdMode expects true|false' });
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['mentionPolicy=sometimes'] })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['adhdMode=true', 'adhdMode=false'] })).rejects.toMatchObject({ code: 'SETTINGS_KEY_DUPLICATE' });
    // 服务端会静默丢掉这些条目，名单变空就等于不限制访问。
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['allowedUsers=["ou_owner"]'] })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['allowedUsers=[{"openId":"on_union"}]'] })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['allowedEmails=[1]'] })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    // 换凭据或改成员名单时不经过完全信任确认，其余键要分开提交。
    await expect(run('bot-set', { appId: 'cli_a', appSecret: 'new-secret', pairs: ['permissionMode=full-trust'] })).rejects.toMatchObject({ code: 'SETTINGS_KEYS_CONFLICT' });
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['allowedUserNames=张三', 'listening=true'] })).rejects.toMatchObject({ code: 'SETTINGS_KEYS_CONFLICT' });
    await expect(run('bot-add', { appId: 'cli_new', appSecret: 's', pairs: ['defaultAgentId=codex'] })).rejects.toMatchObject({ code: 'SETTINGS_KEYS_CONFLICT' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('passes the server reason through when the server refuses a change', async () => {
    const { repos, run } = await botRuntime();
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['executionMode=layered'] })).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG', message: 'Leader 模式需要开启群工具。' });
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['permissionMode=full-trust'] })).rejects.toMatchObject({ code: 'LARK_FULL_TRUST_CONFIRMATION_REQUIRED' });
    expect((await run('bot-set', { appId: 'cli_a', pairs: ['permissionMode=full-trust', 'fullTrustConfirmed=true'] })).bot).toMatchObject({ permissionMode: 'full-trust' });
    await expect(run('bot-show', { appId: 'cli_missing' })).rejects.toMatchObject({ code: 'SETTINGS_BOT_NOT_FOUND' });
    expect((await readLarkConfig(repos.config, 'cli_a'))?.executionMode).not.toBe('layered');
  });

  it('removes a bot only with --yes', async () => {
    const { repos, run } = await botRuntime();
    await expect(run('bot-remove', { appId: 'cli_a' })).rejects.toMatchObject({ code: 'SETTINGS_CONFIRMATION_REQUIRED' });
    expect(await run('bot-remove', { appId: 'cli_a', yes: true })).toEqual({ removed: 'cli_a', bots: [] });
    expect(await readLarkConfig(repos.config, 'cli_a')).toBeUndefined();
  });
});

/** 群分工的请求交给真实的协作路由、群参与和场景包注册表（内置 alarm 包）；群列表用固定数据。 */
async function dutyRuntime() {
  const directory = await mkdtemp(join(tmpdir(), 'dutydeck-settings-duty-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const repos = createRepositories(':memory:');
  cleanups.push(() => repos.close());
  const host = await PluginHost.load({ dataDir: directory });
  const participation = new LarkGroupParticipation({ repository: repos.collaboration, decider: {} as any, authorize: async () => true, serviceFor: () => ({ listChatMessages: async () => ({ items: [], hasMore: false }) }) as any,
    readConfig: async appId => appId === 'cli_a' ? { appId, appSecret: 'secret-a' } as any : undefined, scenarios: host.scenarios });
  cleanups.push(() => participation.close());
  const service = new CollaborationService({ repositories: repos, authorize: async () => true, resolveScheduleScope: async () => ({ channelBotId: 'bot', identityRef: 'identity', secretRef: 'secret' }) });
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => reply.code((error as RuntimeError).statusCode ?? 500).send({ error: { code: (error as RuntimeError).code, message: error.message } }));
  app.get('/api/lark/management/groups', async () => ({ groups: [{ key: 'k', chatId: 'oc_duty', name: '测试群', bots: [{ appId: 'cli_a', membership: 'member', validity: 'valid', roles: [], applied: true, binding: { revision: 1, state: 'staged', oncall: false } }] }] }));
  await registerCollaborationRoutes(app, { service, runtime: {} as any, tools: {} as any, evaluation: {} as any, extensions: {} as any, bootstrap: async () => {}, authorizeManagement: async () => 'ou_owner',
    updateDuty: (scope, patch, actorId) => participation.updateDuty(scope, patch, actorId), scenarios: scope => participation.scenarioOverview(scope),
    previewScenario: (scope, id, input) => participation.previewScenario(scope, id, input) });
  cleanups.push(() => app.close());
  const fetcher = bridge(app);
  const dutyBodies = () => fetcher.mock.calls.filter(([url, init]) => new URL(String(url)).pathname.endsWith('/collaboration/duty') && init?.method === 'PATCH').map(([, init]) => JSON.parse(String(init!.body)));
  const scope = { appId: 'cli_a', chatId: 'oc_duty' };
  return { repos, scope, fetcher, dutyBodies, run: (action: SettingsAction, input: SettingsCliInput = {}) => runSettingsCli(action, { ...target, chatId: 'oc_duty', ...input }, { fetcher, readToken }) };
}

describe('settings CLI 外部群与群名规则', () => {
  async function ruleRuntime(bound = true) {
    const groupBot: Record<string, unknown> = { appId: 'cli_a', membership: 'member', validity: 'valid', roles: [], applied: bound, external: { state: 'external', denied: true }, ...(bound ? { binding: { revision: 1, state: 'staged' } } : {}) };
    const groupStatus = { external: { state: 'internal', denied: false }, rule: { rule: { id: 'duty', name: '值班群' }, fields: [{ field: 'instructions', source: 'rule', inRule: true }] } };
    const requests: Array<{ method: string; url: string; body: unknown }> = [];
    const app = Fastify();
    app.addHook('preHandler', async request => { requests.push({ method: request.method, url: request.url, body: request.body }); });
    app.get('/api/lark/management/groups', async () => ({ groups: [{ key: 'k', chatId: 'oc_a', name: '群', bots: [groupBot] }] }));
    app.get('/api/lark/groups/:appId/:chatId/collaboration', async (_request, reply) => bound
      ? { snapshot: { settings: { revision: 0 } }, groupStatus } : reply.code(403).send({ error: { code: 'COLLABORATION_FORBIDDEN', message: 'no binding' } }));
    app.patch('/api/lark/bots/:appId/groups/:chatId/options', async () => ({ options: {} }));
    app.get('/api/lark/config', async () => ({ bots: [{ appId: 'cli_a', externalGroupAccess: 'deny', groupRules: [{ id: 'duty', name: '值班群', match: '值班-*', enabled: true }] }] }));
    app.get('/api/lark/bots/:appId/group-rules', async () => ({ rules: [{ id: 'duty', confirmation: { state: 'not_required', message: '' }, matched: { count: 1, names: ['值班-支付'] } }], scenarios: [] }));
    app.post('/api/lark/bots/:appId/group-rules/preview', async () => ({ count: 1, names: ['值班-支付'], total: 2, external: 0, unknown: 0 }));
    app.post('/api/lark/bots/:appId/group-rules/:ruleId/confirmation', async () => ({ confirmation: { state: 'waiting', message: '' } }));
    cleanups.push(() => app.close());
    const fetcher = bridge(app);
    return { requests, run: (action: SettingsAction, input: SettingsCliInput = {}) => runSettingsCli(action, { ...target, chatId: 'oc_a', ...input }, { fetcher, readToken }) };
  }

  it('群详情带上外部群状态、命中的规则和每一项的来源', async () => {
    const { run } = await ruleRuntime();
    expect(await run('group-show')).toMatchObject({ groupStatus: { external: { state: 'internal' }, rule: { rule: { name: '值班群' }, fields: [{ field: 'instructions', source: 'rule' }] } } });
  });

  it('没有绑定的外部群也能看状态、单独放开，不顺带建绑定', async () => {
    const { run, requests } = await ruleRuntime(false);
    expect(await run('group-show')).toMatchObject({ groupStatus: { external: { state: 'external', denied: true } } });
    requests.length = 0;
    expect(await run('group-set', { pairs: ['externalAccess=allow', 'ruleChoices={"participation":"own"}'] })).toMatchObject({ applied: ['options'] });
    expect(requests.filter(item => item.method !== 'GET')).toEqual([{ method: 'PATCH', url: '/api/lark/bots/cli_a/groups/oc_a/options', body: { externalAccess: 'allow', ruleChoices: { participation: 'own' } } }]);
    requests.length = 0;
    await run('group-set', { pairs: ['shareConclusions=allow'] }); await run('group-set', { pairs: ['shareConclusions=messages'] }); await run('group-set', { pairs: ['shareConclusions=inherit'] });
    expect(requests.filter(item => item.method !== 'GET').map(item => item.body)).toEqual([{ shareConclusions: 'allow' }, { shareConclusions: 'messages' }, { shareConclusions: 'inherit' }]);
    await expect(run('group-set', { pairs: ['shareConclusions=yes'] })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    requests.length = 0;
    for (const value of ['on', 'off', 'inherit']) await run('group-set', { pairs: [`teamMemory=${value}`] });
    expect(requests.filter(item => item.method !== 'GET').map(item => item.body)).toEqual([{ teamMemory: 'on' }, { teamMemory: 'off' }, { teamMemory: 'inherit' }]);
    for (const value of ['yes', 'true', 'ON', '']) await expect(run('group-set', { pairs: [`teamMemory=${value}`] }), value).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    await expect(run('group-set', { pairs: ['externalAccess=ask'] })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    for (const value of ['adopt', 'inherit']) {
      await run('group-set', { pairs: [`colleagueInput=${value}`] });
      expect(requests.filter(item => item.method !== 'GET').at(-1)).toMatchObject({ url: '/api/lark/bots/cli_a/groups/oc_a/options', body: { colleagueInput: value } });
    }
    await expect(run('group-set', { pairs: ['colleagueInput=ask'] })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
  });

  it('列出规则与命中的群、预览匹配、重发确认卡', async () => {
    const { run, requests } = await ruleRuntime();
    expect(await run('group-rules', { appId: 'cli_a' })).toMatchObject({ externalGroupAccess: 'deny', rules: [{ id: 'duty', match: '值班-*', matched: { count: 1 } }] });
    expect(await run('group-rule-preview', { appId: 'cli_a', pattern: '值班-*' })).toMatchObject({ count: 1 });
    expect(requests.at(-1)).toMatchObject({ url: '/api/lark/bots/cli_a/group-rules/preview', body: { match: '值班-*' } });
    expect(await run('group-rule-confirm', { appId: 'cli_a', ruleId: 'duty' })).toMatchObject({ confirmation: { state: 'waiting' } });
    const settings = vi.fn();
    for (const [argv, action, input] of [
      [['rules', 'cli_a'], 'group-rules', { appId: 'cli_a' }], [['rule-preview', 'cli_a', '值班-*'], 'group-rule-preview', { appId: 'cli_a', pattern: '值班-*' }], [['rule-confirm', 'cli_a', 'duty'], 'group-rule-confirm', { appId: 'cli_a', ruleId: 'duty' }]
    ] as const) {
      await createCliProgram('0.0.7', { settings }).parseAsync(['node', 'dutydeck', 'settings', 'group', ...argv]);
      expect(settings).toHaveBeenLastCalledWith(action, expect.objectContaining(input));
    }
  });

  it('机器人设置经真实保存接口读写，拒绝规则里夹带权限字段和未知取值', async () => {
    const { repos, run } = await botRuntime();
    const rules = [{ id: 'duty', name: '值班群', match: '值班-*', participation: 'selective' }];
    expect((await run('bot-show', { appId: 'cli_a' })).bot).toMatchObject({ externalGroupAccess: 'deny' });
    expect(await run('bot-set', { appId: 'cli_a', pairs: ['externalGroupAccess=allow', `groupRules=${JSON.stringify(rules)}`] })).toMatchObject({ bot: { externalGroupAccess: 'allow', groupRules: [{ ...rules[0], enabled: true }] } });
    expect((await run('bot-show', { appId: 'cli_a' })).bot).toMatchObject({ colleagueInput: 'direct' });
    expect(await run('bot-set', { appId: 'cli_a', pairs: ['colleagueInput=adopt'] })).toMatchObject({ bot: { colleagueInput: 'adopt' } });
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['colleagueInput=ask'] })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    await expect(run('bot-set', { appId: 'cli_a', pairs: ['externalGroupAccess=ask'] })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    await expect(run('bot-set', { appId: 'cli_a', pairs: [`groupRules=${JSON.stringify([{ ...rules[0], highRiskAllowedUsers: [] }])}`] })).rejects.toMatchObject({ code: 'INVALID_LARK_CONFIG' });
    expect((await readLarkConfig(repos.config, 'cli_a'))?.groupRules).toHaveLength(1);
    await run('bot-set', { appId: 'cli_a', pairs: ['groupRules=null'] });
    expect(await readLarkConfig(repos.config, 'cli_a')).not.toHaveProperty('groupRules');
  });
});

describe('settings CLI 待办巡检', () => {
  async function patrolRuntime() {
    const repos = createRepositories(':memory:'); cleanups.push(() => repos.close());
    const source: FollowupSource = { option: { id: 'local', name: '本群的跟进事项', writable: true, signals: false }, recordsRequester: false, read: async () => ({ items: [], complete: true, signals: [] }), get: async () => undefined, write: async () => ({}) };
    const service = new FollowupPatrols({ store: new FollowupStore(repos.config), sources: { list: () => [source.option], resolve: () => source }, log: { warn: () => undefined },
      channel: { apps: async () => ['cli_a'], gate: async () => ({ state: 'ok' }), quietUntil: async () => undefined, authorized: async (_scope, openId) => openId !== 'ou_outsider', chatName: async () => '群', personName: async () => undefined, send: async () => ({ messageId: 'om_1' }), update: async () => undefined, text: async () => undefined } });
    cleanups.push(() => service.idle());
    const app = Fastify(); cleanups.push(() => app.close());
    app.setErrorHandler((error, _request, reply) => reply.code((error as RuntimeError).statusCode ?? 500).send({ error: { code: (error as RuntimeError).code, message: (error as Error).message } }));
    app.get('/api/lark/management/groups', async () => ({ groups: [{ key: 'k', chatId: 'oc_a', name: '群', bots: [{ appId: 'cli_a' }, { appId: 'cli_b' }] }] }));
    registerFollowupRoutes(app, { service, authorize: async () => true });
    return (action: SettingsAction, input: SettingsCliInput = {}) => runSettingsCli(action, { ...target, chatId: 'oc_a', appId: 'cli_a', ...input }, { fetcher: bridge(app), readToken });
  }
  it('新建要写负责人；之后只改给出的键，其余保留；每个键都能写', async () => {
    const run = await patrolRuntime();
    expect(await run('followup-show')).toMatchObject({ patrol: { state: 'none', sources: [{ id: 'local' }] } });
    await expect(run('followup-set', { pairs: ['time=09:30'] })).rejects.toMatchObject({ code: 'SETTINGS_ARGUMENT_REQUIRED' });
    await expect(run('followup-set', { pairs: [] })).rejects.toMatchObject({ code: 'SETTINGS_ARGUMENT_REQUIRED' });
    const values = { enabled: 'true', source: 'local', responsible: 'ou_admin', weekday: '5', time: '09:30', checks: 'stale,closing', staleDays: '20', signalWindowDays: '30', signalCount: '4', signalDays: '3', ignoreLimit: '2', owners: '{"alice":"ou_alice"}' } satisfies Record<keyof typeof followupFields, string>;
    expect(await run('followup-set', { pairs: Object.entries(values).map(([key, value]) => `${key}=${value}`) })).toMatchObject({ patrol: { state: 'preview', revision: 1, settings: { responsible: { openId: 'ou_admin' }, weekday: 5, time: '09:30', checks: ['stale', 'closing'], staleDays: 20, signalWindowDays: 30, signalCount: 4, signalDays: 3, ignoreLimit: 2, owners: { alice: 'ou_alice' } } } });
    expect(await run('followup-set', { pairs: ['staleDays=7'] })).toMatchObject({ patrol: { revision: 2, settings: { staleDays: 7, time: '09:30', owners: { alice: 'ou_alice' }, responsible: { openId: 'ou_admin' } } } });
    expect(await run('followup-preview')).toMatchObject({ patrol: { state: 'preview' } });
    expect(await run('followup-set', { pairs: ['enabled=false'] })).toMatchObject({ patrol: { state: 'off' } });
    await expect(run('followup-preview')).rejects.toMatchObject({ code: 'FOLLOWUP_NOT_ENABLED' });
  });
  it('错误的键、取值、负责人和过期版本由同一套校验拒绝；命令行参数接对', async () => {
    const run = await patrolRuntime(); await run('followup-set', { pairs: ['responsible=ou_admin'] });
    await expect(run('followup-set', { pairs: ['stage=live'] })).rejects.toMatchObject({ code: 'SETTINGS_KEY_UNKNOWN' });
    await expect(run('followup-set', { pairs: ['weekday=9'] })).rejects.toMatchObject({ code: 'FOLLOWUP_INVALID' });
    await expect(run('followup-set', { pairs: ['responsible=ou_outsider'] })).rejects.toMatchObject({ code: 'FOLLOWUP_RESPONSIBLE_INVALID' });
    await run('followup-set', { pairs: ['staleDays=7'] }); await expect(run('followup-set', { pairs: ['staleDays=8'], expectedRevision: '1' })).rejects.toMatchObject({ code: 'FOLLOWUP_REVISION_CONFLICT' });
    await expect(run('followup-show', { appId: undefined })).rejects.toMatchObject({ code: 'SETTINGS_APP_REQUIRED' });
    const settings = vi.fn();
    for (const [argv, action, input] of [[['show', 'oc_a', '--app', 'cli_a'], 'followup-show', { chatId: 'oc_a', appId: 'cli_a' }], [['set', 'oc_a', 'time=09:30', '--expected-revision', '3'], 'followup-set', { chatId: 'oc_a', pairs: ['time=09:30'], expectedRevision: '3' }], [['preview', 'oc_a'], 'followup-preview', { chatId: 'oc_a' }]] as const) {
      await createCliProgram('0.0.7', { settings }).parseAsync(['node', 'dutydeck', 'settings', 'followup', ...argv]); expect(settings).toHaveBeenLastCalledWith(action, expect.objectContaining(input));
    }
  });
});

describe('settings CLI group duty against the real collaboration routes', () => {
  const sources = [{ appId: 'cli_source_a', name: '来源 A' }];
  const alarmOf = (result: Record<string, unknown>) => (result.collaboration as { scenarios: Array<{ id: string }> }).scenarios.find(item => item.id === 'alarm');

  it('runs a scenario preview without creating or changing a binding', async () => {
    const { repos, scope, run, fetcher } = await dutyRuntime();
    await expect(run('group-preview', { scenarioId: 'alarm', scenarioParams: '{"levels":["P0"]}', limit: '80' }))
      .resolves.toMatchObject({ status: 'ok', mode: 'direct', limit: 80, matched: 0, skipped: 0 });
    expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST']);
    expect(await repos.collaboration.getDuty(scope)).toMatchObject({ revision: 0 });
  });

  it('writes scenario bindings, merges partial params, and shows each pack with its params, binding and staleness', async () => {
    const { repos, scope, run } = await dutyRuntime();
    const before = alarmOf(await run('group-show'));
    expect(before).toMatchObject({ title: '告警初筛', version: '1.1.0', mode: 'direct', requiresRequester: true, versionStale: false,
      params: { sources: { type: 'bot_list', label: '来源机器人 app_id' }, dedupeHours: { type: 'integer', min: 1, max: 168, default: 6 } } });
    expect(before).not.toHaveProperty('binding');
    const saved = await run('group-set', { pairs: [`scenarios=${JSON.stringify({ alarm: { enabled: false, params: { sources, levels: ['P0'] } } })}`] });
    expect(saved.applied).toEqual(['duty']);
    expect(saved).not.toHaveProperty('warnings');
    const off = { enabled: false, params: { sources, levels: ['P0'], dedupeHours: 6, maxPerHour: 3 }, packVersion: '1.1.0' };
    expect(alarmOf(saved)).toMatchObject({ binding: off });
    // 群里确认后（确认卡写入确认人），CLI 只改一个参数，其余沿用。
    await repos.collaboration.updateDuty(scope, { expectedRevision: 1, scenarios: { alarm: { ...off, enabled: true, requesterId: 'ou_tester' } } }, 'ou_tester');
    const changed = await run('group-set', { pairs: ['scenarios={"alarm":{"enabled":true,"params":{"maxPerHour":5}}}'] });
    expect((changed.collaboration as any).duty.scenarios.alarm).toEqual({ enabled: true, params: { ...off.params, maxPerHour: 5 }, requesterId: 'ou_tester', packVersion: '1.1.0' });
    // 绑定的大版本落后于包：show 标出过期，开启被服务端拒绝。
    await repos.collaboration.updateDuty(scope, { expectedRevision: 3, scenarios: { alarm: { ...off, enabled: true, requesterId: 'ou_tester', packVersion: '0.9.0' } } }, 'ou_tester');
    expect(alarmOf(await run('group-show'))).toMatchObject({ versionStale: true, binding: { packVersion: '0.9.0' } });
    await expect(run('group-set', { pairs: ['scenarios={"alarm":{"enabled":true}}'] })).rejects.toMatchObject({ code: 'COLLABORATION_SCENARIO_VERSION_STALE' });
    expect(fieldsHelp(groupFields)).toContain('scenarios=<JSON>');
    expect(fieldsHelp(groupFields)).not.toContain('alarm=');
  });

  it('refuses confirmer and pack version from the CLI, and enabling a direct pack nobody confirmed in the group', async () => {
    const { run } = await dutyRuntime();
    await expect(run('group-set', { pairs: [`scenarios=${JSON.stringify({ alarm: { enabled: false, params: { sources }, requesterId: 'ou_tester' } })}`] })).rejects.toMatchObject({ code: 'COLLABORATION_INVALID_INPUT' });
    await expect(run('group-set', { pairs: [`scenarios=${JSON.stringify({ alarm: { enabled: false, params: { sources }, packVersion: '1.0.0' } })}`] })).rejects.toMatchObject({ code: 'COLLABORATION_INVALID_INPUT' });
    await expect(run('group-set', { pairs: [`alarm=${JSON.stringify({ enabled: false, sources, requesterId: 'ou_tester' })}`] })).rejects.toMatchObject({ code: 'COLLABORATION_INVALID_INPUT' });
    await expect(run('group-set', { pairs: [`scenarios=${JSON.stringify({ alarm: { enabled: true, params: { sources } } })}`] })).rejects.toMatchObject({ code: 'COLLABORATION_SCENARIO_REQUESTER_REQUIRED' });
    await expect(run('group-set', { pairs: ['scenarios={"alarm":{"enabled":false,"params":{"dedupeHours":0}}}'] })).rejects.toMatchObject({ code: 'COLLABORATION_SCENARIO_INVALID' });
    expect((await run('group-show')).collaboration).toMatchObject({ duty: { revision: 0 } });
  });

  it('keeps alarm=<flat subscription> as an alias of scenarios.alarm for one release, with a warning; alarm=null removes the binding', async () => {
    const { run, dutyBodies } = await dutyRuntime();
    const saved = await run('group-set', { pairs: [`alarm=${JSON.stringify({ enabled: false, sources, levels: ['P1'], dedupeHours: 12 })}`] });
    expect(dutyBodies()).toEqual([{ expectedRevision: 0, scenarios: { alarm: { enabled: false, params: { sources, levels: ['P1'], dedupeHours: 12 } } } }]);
    expect(saved.warnings).toEqual([expect.stringContaining('scenarios={"alarm"')]);
    expect(alarmOf(saved)).toMatchObject({ binding: { enabled: false, params: { sources, levels: ['P1'], dedupeHours: 12, maxPerHour: 3 } } });
    const removed = await run('group-set', { pairs: ['alarm=null'] });
    expect(dutyBodies().at(-1)).toEqual({ expectedRevision: 1, scenarios: { alarm: null } });
    expect((removed.collaboration as any).duty.scenarios?.alarm).toBeUndefined();
    expect(alarmOf(removed)).not.toHaveProperty('binding');
  });
});

describe('settings CLI requests', () => {
  const run = (fetcher: ReturnType<typeof vi.fn>, action: SettingsAction, input: SettingsCliInput = {}) => runSettingsCli(action, { ...target, ...input }, { fetcher, readToken });
  const bodyOf = (fetcher: ReturnType<typeof vi.fn>, method: string, path: string) => {
    const call = fetcher.mock.calls.find(([url, init]) => (url as URL).pathname === path && init.method === method);
    return call && JSON.parse(call[1].body);
  };
  const groupBot = (appId: string, revision?: number) => ({ appId, membership: 'member', validity: 'valid', roles: [], applied: true, ...(revision ? { binding: { revision, state: 'staged', oncall: false } } : {}) });
  const groupApi = (bots: unknown[], failOn?: string, groups = [{ key: 'k', chatId: 'oc_1', name: '值班群', bots }]) => vi.fn(async (url: URL, init: RequestInit) => {
    const key = `${init.method} ${url.pathname}`;
    if (key === failOn) return json({ error: { code: 'COLLABORATION_REVISION_CONFLICT', message: '群协作设置已变化' } }, 409);
    if (key === 'GET /api/lark/management/groups') return json({ groups });
    if (key.startsWith('GET /api/lark/groups/')) return json({ snapshot: { settings: { revision: 7 } }, duty: { revision: 3 } });
    return json({});
  });

  it('routes each group key to the binding, collaboration or duty endpoint with its own revision', async () => {
    const fetcher = groupApi([groupBot('cli_a', 5)]);
    const result = await run(fetcher, 'group-set', { chatId: 'oc_1', pairs: ['oncall=true', 'modelOverride=gpt-5.5', 'agentOverride=inherit', 'participation=selective', 'responder=self'] });
    expect(result.applied).toEqual(['binding', 'collaboration', 'duty']);
    expect(bodyOf(fetcher, 'PUT', '/api/lark/bots/cli_a/groups/oc_1')).toEqual({ expectedRevision: 5, patch: { oncall: true, modelOverride: { mode: 'set', value: 'gpt-5.5' }, agentOverride: { mode: 'inherit' } } });
    expect(bodyOf(fetcher, 'PATCH', '/api/lark/groups/cli_a/oc_1/collaboration/settings')).toEqual({ expectedRevision: 7, participation: 'selective' });
    expect(bodyOf(fetcher, 'PATCH', '/api/lark/groups/cli_a/oc_1/collaboration/duty')).toEqual({ expectedRevision: 3, responder: 'self' });
  });

  it('creates a missing binding at revision 0 and only calls the endpoints it needs', async () => {
    const fetcher = groupApi([groupBot('cli_a')]);
    await run(fetcher, 'group-set', { chatId: 'oc_1', pairs: ['reasoningOverride=clear'] });
    expect(bodyOf(fetcher, 'PUT', '/api/lark/bots/cli_a/groups/oc_1')).toEqual({ expectedRevision: 0, patch: { reasoningOverride: { mode: 'clear' } } });
    expect(fetcher.mock.calls.filter(([, init]) => init.method === 'PATCH')).toHaveLength(0);
  });

  it('sends raw owner open_ids through the Lark step that checks they belong to this app', async () => {
    const fetcher = vi.fn(async () => json({ configured: true, bots: [{ appId: 'cli_a', revision: 4 }] }));
    await run(fetcher, 'bot-set', { appId: 'cli_a', pairs: ['allowedUsers=[{"openId":"ou_owner","name":"Owner"}]'] });
    expect(bodyOf(fetcher, 'PUT', '/api/lark/config')).toEqual({ stage: 'lark', originalAppId: 'cli_a', expectedRevision: 4, allowedUsers: [{ openId: 'ou_owner', name: 'Owner' }] });
  });

  it('creates the binding first when only collaboration settings are given for a new group', async () => {
    const fetcher = groupApi([groupBot('cli_a')]);
    expect((await run(fetcher, 'group-set', { chatId: 'oc_1', pairs: ['participation=selective'] })).applied).toEqual(['binding', 'collaboration']);
    expect(bodyOf(fetcher, 'PUT', '/api/lark/bots/cli_a/groups/oc_1')).toEqual({ expectedRevision: 0, patch: {} });
  });

  it('finds every bot of a group even when the group is listed once per bot', async () => {
    const fetcher = groupApi([], undefined, [{ key: 'a', chatId: 'oc_1', name: '值班群', bots: [groupBot('cli_a', 1)] }, { key: 'b', chatId: 'oc_1', name: '值班群', bots: [groupBot('cli_b', 2)] }]);
    await expect(run(fetcher, 'group-set', { chatId: 'oc_1', pairs: ['oncall=true'] })).rejects.toMatchObject({ code: 'SETTINGS_APP_REQUIRED' });
    await run(fetcher, 'group-set', { chatId: 'oc_1', appId: 'cli_b', pairs: ['oncall=true'] });
    expect(bodyOf(fetcher, 'PUT', '/api/lark/bots/cli_b/groups/oc_1')).toEqual({ expectedRevision: 2, patch: { oncall: true } });
  });

  it('asks for --app when several bots share a group', async () => {
    const fetcher = groupApi([groupBot('cli_a', 1), groupBot('cli_b', 1)]);
    await expect(run(fetcher, 'group-set', { chatId: 'oc_1', pairs: ['oncall=true'] })).rejects.toMatchObject({ code: 'SETTINGS_APP_REQUIRED', message: expect.stringContaining('cli_a|cli_b') });
    await run(fetcher, 'group-set', { chatId: 'oc_1', appId: 'cli_b', pairs: ['oncall=true'] });
    expect(bodyOf(fetcher, 'PUT', '/api/lark/bots/cli_b/groups/oc_1')).toMatchObject({ patch: { oncall: true } });
  });

  it('merges alarm= into the other packs of scenarios=, and refuses it together with scenarios.alarm before sending anything', async () => {
    const fetcher = groupApi([groupBot('cli_a', 2)]);
    await run(fetcher, 'group-set', { chatId: 'oc_1', pairs: ['scenarios={"team-faq":{"enabled":true}}', 'alarm=null'] });
    expect(bodyOf(fetcher, 'PATCH', '/api/lark/groups/cli_a/oc_1/collaboration/duty')).toEqual({ expectedRevision: 3, scenarios: { 'team-faq': { enabled: true }, alarm: null } });
    const untouched = groupApi([groupBot('cli_a', 2)]);
    await expect(run(untouched, 'group-set', { chatId: 'oc_1', pairs: ['alarm={"enabled":false}', 'scenarios={"alarm":{"enabled":false}}'] })).rejects.toMatchObject({ code: 'SETTINGS_KEYS_CONFLICT' });
    await expect(run(untouched, 'group-set', { chatId: 'oc_1', pairs: ['alarm=true'] })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    await expect(run(untouched, 'group-set', { chatId: 'oc_1', pairs: ['alarm=null', 'scenarios=[]'] })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    expect(untouched).not.toHaveBeenCalled();
  });

  it('says which part was already saved when a later part fails', async () => {
    const fetcher = groupApi([groupBot('cli_a', 2)], 'PATCH /api/lark/groups/cli_a/oc_1/collaboration/settings');
    await expect(run(fetcher, 'group-set', { chatId: 'oc_1', pairs: ['oncall=true', 'notificationsPaused=true'] })).rejects.toMatchObject({ code: 'COLLABORATION_REVISION_CONFLICT', message: '群协作设置已变化 (already saved: binding)' });
  });

  it('reaches a peer instance through the target runtime like the dashboard', async () => {
    const fetcher = vi.fn(async () => json({ configured: true, bots: [{ appId: 'cli_t', revision: 2 }] }));
    await run(fetcher, 'bot-show', { appId: 'cli_t', instance: 'tag' });
    expect(fetcher).toHaveBeenCalledWith(new URL('http://127.0.0.1:4310/api/instances/tag/lark/config'), expect.objectContaining({ method: 'GET' }));
    await expect(run(fetcher, 'bot-list', { instance: '../x' })).rejects.toBeInstanceOf(SettingsCliError);
  });

  it('sets and removes monthly caps for a bot or one group', async () => {
    const fetcher = vi.fn(async () => json({ deleted: true }));
    await run(fetcher, 'usage-set-cap', { appId: 'cli_a', amount: '25.5' });
    expect(bodyOf(fetcher, 'PUT', '/api/usage/caps')).toEqual({ scope: 'bot', appId: 'cli_a', monthlyCostUsd: 25.5 });
    await run(fetcher, 'usage-remove-cap', { appId: 'cli_a', chatId: 'oc_1' });
    expect(fetcher).toHaveBeenLastCalledWith(new URL('http://127.0.0.1:4310/api/usage/caps?scope=group&appId=cli_a&chatId=oc_1'), expect.objectContaining({ method: 'DELETE' }));
    await expect(run(fetcher, 'usage-set-cap', { appId: 'cli_a', amount: 'ten' })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    fetcher.mockClear();
    await run(fetcher, 'usage-set-cap', { appId: 'cli_a', userId: 'ou_1', tokens: '100000', tasks: 'none' });
    expect(bodyOf(fetcher, 'PUT', '/api/usage/caps')).toEqual({ scope: 'user', appId: 'cli_a', actorId: 'ou_1', monthlyTokens: 100000, monthlyTasks: null });
    await run(fetcher, 'usage-remove-cap', { appId: 'cli_a', userId: 'ou_1' });
    expect(fetcher).toHaveBeenLastCalledWith(new URL('http://127.0.0.1:4310/api/usage/caps?scope=user&appId=cli_a&actorId=ou_1'), expect.objectContaining({ method: 'DELETE' }));
    await expect(run(fetcher, 'usage-set-cap', { appId: 'cli_a' })).rejects.toMatchObject({ code: 'SETTINGS_ARGUMENT_REQUIRED' });
    await expect(run(fetcher, 'usage-set-cap', { appId: 'cli_a', tasks: '1.5' })).rejects.toMatchObject({ code: 'SETTINGS_VALUE_INVALID' });
    await expect(run(fetcher, 'usage-set-cap', { appId: 'cli_a', chatId: 'oc_1', userId: 'ou_1', tasks: '1' })).rejects.toMatchObject({ code: 'SETTINGS_ARGUMENT_CONFLICT' });
    // 脚本没取到 ID 时传来的是空串：拒绝，不能退回去改整个机器人的上限。
    const sent = fetcher.mock.calls.length;
    for (const target of [{ userId: '' }, { userId: '  ' }, { chatId: '' }]) {
      await expect(run(fetcher, 'usage-remove-cap', { appId: 'cli_a', ...target })).rejects.toMatchObject({ code: 'SETTINGS_ARGUMENT_REQUIRED' });
      await expect(run(fetcher, 'usage-set-cap', { appId: 'cli_a', tasks: '1', ...target })).rejects.toMatchObject({ code: 'SETTINGS_ARGUMENT_REQUIRED' });
    }
    await expect(run(fetcher, 'usage-remove-cap', { appId: 'cli_a', chatId: 'oc_1', userId: '' })).rejects.toMatchObject({ code: 'SETTINGS_ARGUMENT_CONFLICT' });
    expect(fetcher.mock.calls).toHaveLength(sent);
  });

  it('lists workspace approval rules, optionally for one workspace, and revokes one by id', async () => {
    const fetcher = vi.fn(async () => json({ rules: [] }));
    await run(fetcher, 'approval-rule-list');
    expect(fetcher).toHaveBeenLastCalledWith(new URL('http://127.0.0.1:4310/api/workspace-approval-rules'), expect.objectContaining({ method: 'GET' }));
    await run(fetcher, 'approval-rule-list', { workspace: 'relative/dir' });
    expect(fetcher).toHaveBeenLastCalledWith(new URL(`http://127.0.0.1:4310/api/workspace-approval-rules?${new URLSearchParams({ workspace: resolve('relative/dir') })}`), expect.objectContaining({ method: 'GET' }));
    await run(fetcher, 'approval-rule-list', { appId: 'cli_a', workspace: '/repo' });
    expect(fetcher).toHaveBeenLastCalledWith(new URL('http://127.0.0.1:4310/api/workspace-approval-rules?app=cli_a&workspace=%2Frepo'), expect.objectContaining({ method: 'GET' }));
    await run(fetcher, 'approval-rule-remove', { ruleId: 'war_1/x' });
    expect(fetcher).toHaveBeenLastCalledWith(new URL('http://127.0.0.1:4310/api/workspace-approval-rules/war_1%2Fx'), expect.objectContaining({ method: 'DELETE' }));
    await expect(run(fetcher, 'approval-rule-remove')).rejects.toBeInstanceOf(SettingsCliError);
  });

  it('refuses to loosen the boundary from inside an Agent session, and leaves other bot settings alone', async () => {
    const bot = { appId: 'cli_a', revision: 1 };
    const fetcher = vi.fn(async (_url: URL | RequestInfo, _init?: RequestInit) => json({ profiles: [{ id: 'reader', revision: 1 }], groups: [], bots: [bot] }));
    const writes = () => fetcher.mock.calls.filter(([, init]) => init?.method !== 'GET');
    for (const name of ['dutydeck_session_id', 'dutydeck_group_tools_token']) {
      vi.stubEnv(name, 'session');
      for (const [action, input] of [
        ['role-profile-set', { profileId: 'reader', pairs: ['tools=read,execute'] }], ['role-profile-remove', { profileId: 'reader' }],
        ['role-profile-bind-group', { appId: 'cli_a', chatId: 'oc_1', profileId: 'none' }],
        ...['approvalRules=', 'roleProfileId=', 'roleProfileEnforcement=prompt'].map(pair => ['bot-set', { appId: 'cli_a', pairs: ['permissionMode=ask', pair] }])
      ] as Array<[SettingsAction, SettingsCliInput]>) await expect(run(fetcher, action, input), JSON.stringify(input)).rejects.toMatchObject({ code: 'SETTINGS_OWNER_REQUIRED' });
      expect(writes()).toEqual([]);
      await run(fetcher, 'role-profile-list'); await run(fetcher, 'role-profile-agents');
      await run(fetcher, 'bot-set', { appId: 'cli_a', pairs: ['permissionMode=ask'] });
      expect(writes()).toHaveLength(1); fetcher.mockClear(); vi.stubEnv(name, '');
    }
  });

  it('creates and changes role profiles without dropping what was not mentioned', async () => {
    const stored = { id: 'reader', name: 'Reader', tools: { read: true, edit: false, execute: false, network: false, subagent: false }, namedTools: ['mcp__records__get'], commands: [], writableDirs: [], revision: 3, updatedAt: '2026-01-01T00:00:00.000Z', usage: { bots: [], groups: [] } };
    const fetcher = vi.fn(async (_url: URL | RequestInfo, _init?: RequestInit) => json({ profiles: [stored], groups: [] }));
    const sent = () => JSON.parse(String(fetcher.mock.calls.at(-1)![1]!.body));
    await run(fetcher, 'role-profile-set', { profileId: 'reader', pairs: ['tools=read,execute', 'commands=git log,git status'] });
    expect(sent()).toEqual({ expectedRevision: 3, profile: { id: 'reader', name: 'Reader', tools: { read: true, edit: false, execute: true, network: false, subagent: false }, namedTools: ['mcp__records__get'], commands: ['git log', 'git status'], writableDirs: [] } });
    await run(fetcher, 'role-profile-set', { profileId: 'fresh', pairs: ['writableDirs=out'] });
    expect(sent()).toEqual({ expectedRevision: 0, profile: { id: 'fresh', name: 'fresh', writableDirs: ['out'] } });
    await expect(run(fetcher, 'role-profile-set', { profileId: 'reader', pairs: ['tools=everything'] })).rejects.toThrow('Unknown tool category everything');
    await expect(run(fetcher, 'role-profile-set', { profileId: 'reader', pairs: ['id=other'] })).rejects.toBeInstanceOf(SettingsCliError);
    await run(fetcher, 'role-profile-bind-group', { appId: 'cli_a', chatId: 'oc_1', profileId: 'none' });
    expect(fetcher).toHaveBeenLastCalledWith(new URL('http://127.0.0.1:4310/api/role-profiles/groups/cli_a/oc_1'), expect.objectContaining({ method: 'PUT', body: '{"profileId":null}' }));
    await run(fetcher, 'role-profile-remove', { profileId: 'reader' });
    expect(fetcher).toHaveBeenLastCalledWith(new URL('http://127.0.0.1:4310/api/role-profiles/reader?expectedRevision=3'), expect.objectContaining({ method: 'DELETE' }));
    await expect(run(fetcher, 'role-profile-remove', { profileId: 'gone' })).rejects.toMatchObject({ code: 'ROLE_PROFILE_NOT_FOUND' });
    await run(fetcher, 'role-profile-agents', { workspace: '/repo' });
    expect(fetcher).toHaveBeenLastCalledWith(new URL('http://127.0.0.1:4310/api/role-profiles/agents?workspace=%2Frepo'), expect.objectContaining({ method: 'GET' }));
  });
});

describe('settings commands', () => {
  it('registers offline group binding commands with explicit IDs and revision', async () => {
    const settings = vi.fn();
    const invoke = (args: string[]) => createCliProgram('0.0.7', { settings }).parseAsync(['node', 'dutydeck', 'settings', 'group-binding', ...args]);
    await invoke(['add', 'binding/id', '--bot', 'draft/bot', '--chat', 'oc_draft', 'oncall=true', '--instance', 'tag']);
    expect(settings).toHaveBeenLastCalledWith('group-binding-add', expect.objectContaining({ groupBindingId: 'binding/id', channelBotId: 'draft/bot', chatId: 'oc_draft', pairs: ['oncall=true'], instance: 'tag' }));
    await invoke(['set', 'binding/id', 'oncall=false', '--expected-revision', '3']);
    expect(settings).toHaveBeenLastCalledWith('group-binding-set', expect.objectContaining({ groupBindingId: 'binding/id', pairs: ['oncall=false'], expectedRevision: '3' }));
    await invoke(['list', '--bot', 'draft/bot']);
    expect(settings).toHaveBeenLastCalledWith('group-binding-list', expect.objectContaining({ channelBotId: 'draft/bot' }));
    await invoke(['show', 'binding/id']);
    expect(settings).toHaveBeenLastCalledWith('group-binding-show', expect.objectContaining({ groupBindingId: 'binding/id' }));
  });

  it('passes a foundation ID, reference selection and revision to the handler', async () => {
    const settings = vi.fn();
    await createCliProgram('0.0.7', { settings }).parseAsync(['node', 'dutydeck', 'settings', 'channel-bot', 'set', 'draft/bot', 'credentialRef=ref_cli', '--expected-revision', '4', '--instance', 'tag']);
    expect(settings).toHaveBeenCalledWith('channel-bot-set', expect.objectContaining({ channelBotId: 'draft/bot', pairs: ['credentialRef=ref_cli'], expectedRevision: '4', instance: 'tag' }));
  });

  it('passes target, ids and key=value pairs to the handler', async () => {
    const settings = vi.fn();
    await createCliProgram('0.0.7', { settings }).parseAsync(['node', 'dutydeck', 'settings', 'agent', 'set', 'claude', 'authMode=bearer', '--api-key-fd', '0', '--instance', 'tag']);
    expect(settings).toHaveBeenLastCalledWith('agent-set', expect.objectContaining({ agentId: 'claude', pairs: ['authMode=bearer'], apiKeyFd: '0', instance: 'tag' }));
    await createCliProgram('0.0.7', { settings }).parseAsync(['node', 'dutydeck', 'settings', 'agent', 'show', 'claude']);
    expect(settings).toHaveBeenLastCalledWith('agent-show', expect.objectContaining({ agentId: 'claude' }));
    await createCliProgram('0.0.7', { settings }).parseAsync(['node', 'dutydeck', 'settings', 'group', 'set', 'oc_1', 'oncall=true', 'participation=eager', '--app', 'cli_a', '--instance', 'tag']);
    expect(settings).toHaveBeenLastCalledWith('group-set', expect.objectContaining({ chatId: 'oc_1', appId: 'cli_a', instance: 'tag', pairs: ['oncall=true', 'participation=eager'] }));
    await createCliProgram('0.0.7', { settings }).parseAsync(['node', 'dutydeck', 'settings', 'bot', 'set', 'cli_a', '--app-secret-fd', '0', '--url', 'http://127.0.0.1:4401', '--database', '/tmp/bot.db']);
    expect(settings).toHaveBeenLastCalledWith('bot-set', expect.objectContaining({ appId: 'cli_a', pairs: [], appSecretFd: '0', url: 'http://127.0.0.1:4401', database: '/tmp/bot.db' }));
    await createCliProgram('0.0.7', { settings }).parseAsync(['node', 'dutydeck', 'settings', 'usage', 'set-cap', '30', '--app', 'cli_a', '--chat', 'oc_1']);
    expect(settings).toHaveBeenLastCalledWith('usage-set-cap', expect.objectContaining({ amount: '30', appId: 'cli_a', chatId: 'oc_1' }));
    await createCliProgram('0.0.7', { settings }).parseAsync(['node', 'dutydeck', 'settings', 'usage', 'set-cap', '--app', 'cli_a', '--user', 'ou_1', '--tokens', '5000', '--tasks', 'none']);
    expect(settings).toHaveBeenLastCalledWith('usage-set-cap', expect.objectContaining({ amount: undefined, userId: 'ou_1', tokens: '5000', tasks: 'none' }));
    await createCliProgram('0.0.7', { settings }).parseAsync(['node', 'dutydeck', 'settings', 'approval-rules', 'list', '--app', 'cli_a', '--workspace', '/repo', '--instance', 'tag']);
    expect(settings).toHaveBeenLastCalledWith('approval-rule-list', expect.objectContaining({ appId: 'cli_a', workspace: '/repo', instance: 'tag' }));
    await createCliProgram('0.0.7', { settings }).parseAsync(['node', 'dutydeck', 'settings', 'approval-rules', 'remove', 'war_1']);
    expect(settings).toHaveBeenLastCalledWith('approval-rule-remove', expect.objectContaining({ ruleId: 'war_1' }));
    const profiles = (...args: string[]) => createCliProgram('0.0.7', { settings }).parseAsync(['node', 'dutydeck', 'settings', 'role-profiles', ...args]);
    await profiles('set', 'reader', 'tools=read', '--instance', 'tag');
    expect(settings).toHaveBeenLastCalledWith('role-profile-set', expect.objectContaining({ profileId: 'reader', pairs: ['tools=read'], instance: 'tag' }));
    await profiles('bind-group', 'oc_1', 'reader', '--app', 'cli_a');
    expect(settings).toHaveBeenLastCalledWith('role-profile-bind-group', expect.objectContaining({ chatId: 'oc_1', profileId: 'reader', appId: 'cli_a' }));
  });

  it('registers group preview with draft parameters and the bot and runtime selectors', async () => {
    const settings = vi.fn();
    await createCliProgram('0.0.7', { settings }).parseAsync(['node', 'dutydeck', 'settings', 'group', 'preview', 'oc_1', 'alarm',
      '--params', '{"levels":["P0"]}', '--limit', '100', '--app', 'cli_a', '--instance', 'tag']);
    expect(settings).toHaveBeenCalledWith('group-preview', expect.objectContaining({ chatId: 'oc_1', scenarioId: 'alarm', scenarioParams: '{"levels":["P0"]}',
      limit: '100', appId: 'cli_a', instance: 'tag' }));
  });

  it('documents every bot key in the Chinese and English CLI references', async () => {
    for (const language of ['zh', 'en']) {
      const doc = await readFile(resolve(__dirname, '../../../../docs', language, 'cli.md'), 'utf8');
      const missing = Object.keys(botFields).filter(key => !doc.includes(`| \`${key}\` |`));
      expect(missing, `docs/${language}/cli.md`).toEqual([]);
    }
  });
});

it('rejects explicit empty bot IDs before clearing any shared settings', async () => {
  const fetcher = vi.fn();
  await expect(runSettingsCli('agent-set', { ...target, agentId: 'claude', appId: '', pairs: ['clearApiKey=true'] }, { fetcher, readToken }))
    .rejects.toMatchObject({ code: 'SETTINGS_ARGUMENT_REQUIRED' });
  expect(fetcher).not.toHaveBeenCalled();
});

it('passes a bot scope and a secret descriptor for Claude service settings without accepting an API key in argv', async () => {
  const settings = vi.fn();
  await createCliProgram('0.0.7', { settings }).parseAsync(['node', 'dutydeck', 'settings', 'agent', 'set', 'claude', 'baseUrl=https://gateway.example', '--app', 'cli_a', '--api-key-fd', '0']);
  expect(settings).toHaveBeenLastCalledWith('agent-set', expect.objectContaining({ agentId: 'claude', appId: 'cli_a', apiKeyFd: '0', pairs: ['baseUrl=https://gateway.example'] }));
  await createCliProgram('0.0.7', { settings }).parseAsync(['node', 'dutydeck', 'settings', 'agent', 'show', 'claude', '--app', 'cli_a']);
  expect(settings).toHaveBeenLastCalledWith('agent-show', expect.objectContaining({ agentId: 'claude', appId: 'cli_a' }));
  await expect(runSettingsCli('agent-set', { ...target, agentId: 'claude', appId: 'cli_a', pairs: ['apiKey=ARGV_SECRET'] }, { fetcher: vi.fn(), readToken })).rejects.toMatchObject({ code: 'SETTINGS_KEY_UNKNOWN' });
  await expect(runSettingsCli('agent-set', { ...target, agentId: 'codex', appId: 'cli_a', pairs: ['codexProfile=review.safe'] }, { fetcher: vi.fn(), readToken })).rejects.toMatchObject({ code: 'SETTINGS_KEYS_CONFLICT' });
});

describe('plugin bindings management parity', () => {
  it('uses real admin routes for typed config, revision conflicts, secret references, scope errors and explanations', async () => {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const { PluginStore } = await import('../plugins/store.js');
    const { setPluginSkillRoots } = await import('../prompt/skill-catalog.js');
    const directory = await mkdtemp(join(tmpdir(), 'dutydeck-binding-cli-')); cleanups.push(() => rm(directory, { recursive: true, force: true }));
    // 技能解析会扫描 HOME 下的用户技能目录；指向临时目录，避免读取宿主技能。
    vi.stubEnv('HOME', directory);
    const source = join(directory, 'package'); await mkdir(join(source, '.dutydeck-plugin'), { recursive: true });
    await mkdir(join(source, 'skills', 'answer'), { recursive: true }); await writeFile(join(source, 'skills/answer/SKILL.md'), '---\nname: answer\ndescription: SOP\n---\nREQUIRED');
    await writeFile(join(source, '.dutydeck-plugin/plugin.json'), JSON.stringify({ name: 'sample', apiVersion: 1, skills: 'skills', requiredSkills: ['sample/answer'], bindingConfig: { count: { type: 'integer', default: 2, min: 1, max: 5, description: 'Count' }, token: { type: 'secret', description: 'Credential', required: true } } }));
    const store = new PluginStore(join(directory, 'data')); await store.install(source, { yes: true });
    store.secretProvider(true)!.writeExclusive('plugin.sample.one', Buffer.from('synthetic-value'));
    const host = await PluginHost.load({ dataDir: store.dataDir }); cleanups.push(setPluginSkillRoots(scope => host.skillEntries(scope)));
    host.businessTools.register('sample', 'global', '1', 'query', { name: 'get', description: 'Get', version: '1', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, resource: () => 'T1', execute: async () => null });
    let allowed = true;
    const { createPluginManagementAuthorizer } = await import('../plugins/management-auth.js');
    let authMode: 'local' | 'token' = 'local';
    const authorizers = { local: createPluginManagementAuthorizer({ authEnabled: false, mode: 'local', getToken: async () => 'owner-token', getPasswordHash: async () => null }), token: createPluginManagementAuthorizer({ authEnabled: true, mode: 'token', getToken: async () => 'owner-token', getPasswordHash: async () => null }) };
    const authorize = (request: Parameters<typeof authorizers.local>[0]) => authorizers[authMode](request);
    const app = await buildApp({} as any, { pluginBindings: { host, authorize: async request => allowed && authorize(request) } }); cleanups.push(() => app.close());
    const run = (action: SettingsAction, input: SettingsCliInput = {}) => runSettingsCli(action, { ...target, pluginName: 'sample', appId: 'bot', chatId: 'group', ...input }, { fetcher: bridge(app), readToken });
    expect(await run('plugin-binding-set', { pairs: ['config={"count":3}', 'secrets={"token":"plugin.sample.one"}'] })).toMatchObject({ binding: { revision: 1, config: { count: 3 } } });
    expect(await run('plugin-binding-explain')).toMatchObject({ binding: { revision: 1, config: { count: 3 }, secretKeys: ['token'] }, skills: [{ ref: 'sample/answer' }] });
    expect(JSON.stringify(await run('plugin-binding-list'))).not.toContain('synthetic-value');
    expect(await run('plugin-binding-list')).toMatchObject({ packages: expect.arrayContaining([expect.objectContaining({ name: 'sample', tools: [{ id: 'sample/get', effect: 'read' }] })]) });
    await expect(run('plugin-binding-set', { pairs: ['config={"count":null}'] })).rejects.toMatchObject({ code: 'PLUGIN_BINDING_INVALID' });
    await expect(run('plugin-binding-set', { pairs: ['skills=["sample/missing"]'] })).rejects.toMatchObject({ code: 'SKILL_NOT_FOUND' });
    await run('plugin-binding-set', { pairs: ['enabled=false'] });
    await expect(run('plugin-binding-set', { pairs: ['enabled=true'], expectedRevision: '1' })).rejects.toMatchObject({ code: 'PLUGIN_BINDING_CONFLICT' });
    expect(await run('plugin-binding-set', { pairs: ['enabled=true'] })).toMatchObject({ binding: { enabled: true, revision: 3 } });
    for (const mode of ['local', 'token'] as const) {
      authMode = mode;
      for (const headers of [{ authorization: 'Bearer v1.task-token' }, { authorization: 'Bearer raw-task-token' }, { 'x-dutydeck-tool-turn': 'turn' }, { 'x-dutydeck-work-turn': 'turn' }, { 'x-dutydeck-result-turn': 'turn' }, {authorization:'Bearer owner-token','x-dutydeck-tool-turn':'turn'}]) {
        for (const [method, url, payload] of [['GET', '/api/plugin-bindings', undefined], ['PUT', '/api/plugin-bindings', { plugin:'sample',botAppId:'bot',expectedRevision:0 }], ['POST', '/api/plugin-bindings/explain', {plugin:'sample',botAppId:'bot'}]] as const) expect((await app.inject({method,url,headers,payload})).statusCode).toBe(403);
      }
      const headers = {authorization:'Bearer owner-token'};
      expect((await app.inject({method:'GET',url:'/api/plugin-bindings',headers})).statusCode).toBe(200);
      const current = host.bindings.list()[0]!; const {id,revision,...values}=current;
      expect((await app.inject({method:'PUT',url:'/api/plugin-bindings',headers,payload:{...values,expectedRevision:revision}})).statusCode).toBe(200);
      expect((await app.inject({method:'POST',url:'/api/plugin-bindings/explain',headers,payload:{plugin:'sample',botAppId:'bot',chatId:'group'}})).statusCode).toBe(200);
      expect((await app.inject({method:'GET',url:'/api/plugin-bindings'})).statusCode).toBe(mode==='local'?200:403);
    }
    authMode = 'local';
    allowed = false; for (const action of ['plugin-binding-list', 'plugin-binding-set', 'plugin-binding-explain'] as const) await expect(run(action)).rejects.toMatchObject({ code: 'PLUGIN_BINDING_FORBIDDEN' });
  });
  it('lets only the installation administrator preset or widen whose identity writes to an external system', async () => {
    const { PluginStore } = await import('../plugins/store.js');
    const { createPluginManagementAuthorizer } = await import('../plugins/management-auth.js');
    const directory = await mkdtemp(join(tmpdir(), 'dutydeck-credential-cli-')); cleanups.push(() => rm(directory, { recursive: true, force: true }));
    vi.stubEnv('HOME', directory); vi.stubEnv('dutydeck_group_tools_token', ''); vi.stubEnv('dutydeck_session_id', '');
    const store = new PluginStore(join(directory, 'data')); await store.install(join(import.meta.dirname, '../../../../examples/plugins/requester-docs'), { yes: true });
    store.secretProvider(true)!.writeExclusive('plugin.requester-docs.one', Buffer.from('synthetic-value'));
    const host = await PluginHost.load({ dataDir: store.dataDir }); cleanups.push(() => host.dispose());
    const app = await buildApp({} as any, { pluginBindings: { host, authorize: createPluginManagementAuthorizer({ authEnabled: true, mode: 'token', getToken: async () => 'synthetic-secret', getPasswordHash: async () => null }) } }); cleanups.push(() => app.close());
    const run = (pairs: string[]) => runSettingsCli('plugin-binding-set', { ...target, pluginName: 'requester-docs', appId: 'bot', pairs }, { fetcher: bridge(app), readToken: () => 'synthetic-secret' });
    const policy = (resources: string[], operations = { create: 'owner' } as Record<string, string>) => `credentials=${JSON.stringify({ docs: { operations, owner: { openId: 'ou_owner', resources } } })}`;
    await run(['config={"endpoint":"https://docs.example","client_id":"a"}', 'secrets={"client_secret":"plugin.requester-docs.one"}', policy(['tbl_a'])]);
    const saved = () => host.bindings.list()[0]!;
    expect(saved().credentials!.docs!.owner!.resources).toEqual(['tbl_a']);
    // 改别的设置时保留原范围。
    await run(['skills=']); expect(saved().credentials!.docs!.owner!.resources).toEqual(['tbl_a']);
    // Agent 会话里的 shell、会话凭证，以及没有安装管理员凭据的人（包括群管理员）都改不了。
    for (const [name, value] of [['dutydeck_group_tools_token', 'v1.session'], ['dutydeck_session_id', 'ses_1']] as const) {
      vi.stubEnv(name, value);
      for (const pairs of [[policy(['tbl_a', 'tbl_b'])], ['credentials=null'], ['enabled=false']]) await expect(run(pairs)).rejects.toMatchObject({ code: 'SETTINGS_OWNER_REQUIRED' });
      const program = createCliProgram('test').exitOverride();
      for (const args of [['list'], ['revoke', 'id']]) await expect(program.parseAsync(['node', 'dutydeck', 'credential-grant', ...args])).rejects.toThrow('CREDENTIAL_MANAGEMENT_DENIED');
      vi.stubEnv(name, '');
    }
    const { id: _id, revision, ...input } = saved();
    const widened = { ...input, credentials: { docs: { operations: { create: 'owner', delete: 'owner' }, owner: { openId: 'ou_owner', resources: ['tbl_a', 'tbl_b'] } } }, expectedRevision: revision };
    for (const headers of [{}, { authorization: 'Bearer v1.session' }, { authorization: 'Bearer group-admin' }, { authorization: 'Bearer synthetic-secret', 'x-dutydeck-work-turn': 'turn' }] as Array<Record<string, string>>) expect((await app.inject({ method: 'PUT', url: '/api/plugin-bindings', headers, payload: widened })).statusCode).toBe(403);
    expect(saved().revision).toBe(revision);
    await run(['credentials=null']); expect(saved().credentials).toBeUndefined();
  });
  it('parses the local secret input descriptor without accepting plaintext value arguments', async () => {
    const handler = vi.fn(); const program = createCliProgram('test', { pluginBindingSecretSet: handler });
    await program.parseAsync(['node', 'dutydeck', 'settings', 'plugin-binding', 'secret-set', 'sample', 'group-a', '--value-fd', '3', '--database', '/tmp/test.db']);
    expect(handler).toHaveBeenCalledWith('sample', 'group-a', expect.objectContaining({ valueFd: '3', database: '/tmp/test.db' }));
  });
});

it.each([
  ['prompt-history', [], 'bot-prompt-history', {}],
  ['prompt-show', ['1'], 'bot-prompt-show', { version: '1' }],
  ['prompt-diff', ['1', '2'], 'bot-prompt-diff', { version: '1', compareVersion: '2' }],
  ['prompt-rollback', ['1'], 'bot-prompt-rollback', { version: '1' }]
] as const)('parses settings bot %s with the runtime target', async (name, args, action, extra) => {
  const settings = vi.fn();
  await createCliProgram('test', { settings }).parseAsync(['node', 'dutydeck', 'settings', 'bot', name, 'cli_a', ...args, '--instance', 'tag']);
  expect(settings).toHaveBeenCalledWith(action, expect.objectContaining({ appId: 'cli_a', instance: 'tag', ...extra }));
});
