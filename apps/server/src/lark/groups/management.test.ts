import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../../../tests/support/wait-for-defaults.js';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { liveLarkSecretKey } from '@dutydeck/secret-provider';
import Database from 'better-sqlite3';
import { agentConfigSchema, type RepositoryBundle, type Session } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';
import { RelayAskBroker, RelayCapabilityRegistry } from '@dutydeck/relay';
import { migrateLarkSecrets } from '../../cli/migrate-lark-secrets.js';
import { buildApp } from '../../app.js';
import { LarkGroupManager, type ManagedGroupBot } from './management.js';
import { LarkAgentToolCapabilityRegistry, LarkAgentToolsService } from '../agent-tools/tools.js';
import { LarkLongConnectionListenerPool } from '../listener/listener.js';
import { deleteLarkConfig, readLarkConfigs, readLarkConfig, saveLarkConfig } from '../../bots/config.js';
import { resolveLarkSession } from '../session/resolver.js';
import { createLarkCardService, LarkServiceError } from '../api/client.js';
import { chatFactsKey, confirmedInternal } from '../../bots/group-facts.js';
import { externalGroupDenied } from './external-withhold.js';
import { __testOnly_resetLarkGate } from '../api/gate.js';
import type { LarkMessageEvent } from '../listener/listener.js';

describe('live group configuration', () => {
  let dir: string;
  let repos: RepositoryBundle;
  let manager: LarkGroupManager;
  let time: Date;
  let members: string[];
  let listChats: ReturnType<typeof vi.fn>;
  let checkBotInChat: ReturnType<typeof vi.fn>;
  let chatInfo: ReturnType<typeof vi.fn>;
  let chatStatus: string;
  let chatMode: string | undefined;
  const chatNames: Record<string, string> = { oc_one: '项目群', oc_two: '值班群', oc_new: '新群' };
  const event: LarkMessageEvent = { messageId: 'om_start', chatId: 'oc_one', chatType: 'group', threadId: 'omt_one', rootId: 'om_root', messageType: 'text', content: '{"text":"hi"}', mentions: [], senderOpenId: 'ou_alice' };
  const save = (appId = 'cli_one', chatId = 'oc_one', patch = {}) => manager.save(appId, chatId, { expectedRevision: 0, patch });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dutydeck-group-management-'));
    await mkdir(join(dir, 'one')); await mkdir(join(dir, 'two'));
    // state.sqlite 被 3 处独立 new Database 连接、第二个 createRepositories 实例与 migrateLarkSecrets
    // 按同一路径打开（只读计数/建触发器/裸改键序/跨实例 CAS），必须保留文件库，不能改 :memory:。
    repos = createRepositories(join(dir, 'state.sqlite'));
    time = new Date('2026-09-07T00:00:00.000Z'); members = ['ou_alice', 'ou_bob']; chatNames.oc_one = '项目群';
    for (const id of ['agent_one', 'agent_two']) await repos.agents.save(agentConfigSchema.parse({ id, name: id, command: process.execPath, cwd: dir, protocol: 'pipe' }));
    for (const appId of ['cli_one', 'cli_two']) await saveLarkConfig(repos.config, repos.agents, { appId, appSecret: `synthetic_${appId}`, defaultAgentId: 'agent_one', workspace: dir, fullTrustConfirmed: true, groupToolsEnabled: true, groupToolsAllowSend: true });
    listChats = vi.fn(async () => ({ items: [{ chatId: 'oc_one', name: '项目群', external: false }, { chatId: 'oc_two', name: '值班群', external: false }], hasMore: false }));
    chatStatus = 'normal'; chatMode = undefined;
    checkBotInChat = vi.fn(async (chatId: string) => ['oc_one', 'oc_two'].includes(chatId));
    chatInfo = vi.fn(async (chatId: string) => ({ name: chatNames[chatId], chatStatus, chatMode }));
    manager = new LarkGroupManager(repos, { now: () => time, client: config => ({
      checkBotInChat,
      getChatPreflightInfo: chatInfo,
      getBotInfo: async () => ({ appName: config.appId, openId: `ou_bot_${config.appId}` }),
      checkApplicationIdentity: async () => ({ verified: true, reportedAppId: config.appId, tenantKey: 'synthetic-tenant' }),
      listChats,
      listChatMembers: async () => ({ items: members.map(openId => ({ memberId: openId, openId, name: openId, memberType: 'user' })), hasMore: false, securityLimited: false }),
      getUserEmails: async () => []
    }) as any });
    await manager.sync('cli_one'); await manager.sync('cli_two');
  });
  afterEach(async () => { repos?.close(); await rm(dir, { recursive: true, force: true }); });

  it.each([{}, { appId: ' cli_one ', brand: 'legacy' }])('syncs and saves group settings for an unmigrated revision-zero bot %j', async legacyFields => {
    const bots = JSON.parse((await repos.config.get('lark.bots'))!);
    Object.assign(bots[0], { revision: 0, riskControlMode: 'off', ...legacyFields });
    await repos.config.set('lark.bots', JSON.stringify(bots));
    await manager.sync('cli_one');
    expect((await save()).binding?.revision).toBe(1);
  });

  it('guards a managed group binding while its credential file is unavailable', async () => {
    const binding = (await save()).binding!;
    migrateLarkSecrets(join(dir, 'state.sqlite'), {});
    const [bot] = JSON.parse((await repos.config.get('lark.bots'))!);
    await rm(join(dir, 'secrets', liveLarkSecretKey(bot.appId, bot.appSecretRef) + '.secret'));
    const app = await buildApp({ listAgents: async () => [] } as any, { foundation: { repositories: repos, authorize: async () => true, isLiveManagedBot: id => manager.isLiveManagedBot(id) } });
    try {
      const response = await app.inject({ method: 'PATCH', url: '/api/foundation/group-bindings/' + binding.id,
        payload: { expectedRevision: binding.revision + 1, oncall: true } });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe('LARK_LIVE_MANAGEMENT_REQUIRED');
      expect(await repos.groupBindings.get(binding.id)).toEqual(binding);
      await deleteLarkConfig(repos.config, bot.appId);
      expect(await manager.isLiveManagedBot(binding.channelBotId)).toBe(false);
    } finally { await app.close(); }
  });

  it('inherits routing weights and disables them for a fixed group Agent', async () => {
    const weights = [{ agentId: 'agent_one', weight: 30 }, { agentId: 'agent_two', weight: 70 }];
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', defaultAgentWeights: weights });
    const detail = await save();
    const config = (await readLarkConfig(repos.config, 'cli_one'))!;
    expect((await manager.resolved(config, 'oc_one')).defaultAgentWeights).toEqual(weights);
    await manager.save('cli_one', 'oc_one', { expectedRevision: detail.binding!.revision, patch: { agentOverride: { mode: 'set', value: 'agent_two' } } });
    const fixed = await manager.resolved(config, 'oc_one');
    expect(fixed.defaultAgentId).toBe('agent_two');
    expect(fixed.defaultAgentWeights).toBeUndefined();
  });

  it('names the invalid field when a group patch has the wrong shape', async () => {
    await expect(manager.save('cli_one', 'oc_one', { expectedRevision: 0, patch: { modelOverride: 'gpt-5.5' } }))
      .rejects.toMatchObject({ code: 'INVALID_GROUP_CONFIG', message: expect.stringContaining('patch.modelOverride') });
  });

  it.each([
    { read: 'inherit', discover: 'inherit', send: 'inherit' },
    { read: 'inherit', discover: 'inherit', send: 'deny' },
    { read: 'deny', discover: 'inherit', send: 'inherit' },
    { read: 'inherit', discover: 'deny', send: 'inherit' },
    { read: 'deny', discover: 'deny', send: 'deny' }
  ] as const)('previews effective tools without external reads or writes: %j', async overrides => {
    await save('cli_one', 'oc_one', { groupToolsOverride: overrides });
    const session: Session = { id: 'prompt', agentId: 'agent_one', cwd: dir, source: 'lark', sourceId: 'cli_one:oc_one:group', state: 'idle', runId: 'run', createdAt: time.toISOString(), updatedAt: time.toISOString() };
    await repos.sessions.save(session);
    const config = await manager.resolved((await readLarkConfig(repos.config, 'cli_one'))!, 'oc_one');
    await manager.recordRun(session, config, event, 'chat:oc_one');
    await manager.beginTurn(session.id, 'ou_alice');
    const capabilities = new LarkAgentToolCapabilityRegistry(repos.sessions, 'http://unused');
    const client = { getBotInfo: vi.fn(async () => ({ appName: 'Bot', openId: 'ou_bot' })), listChatMembers: vi.fn(async () => ({ items: [], hasMore: false })), sendText: vi.fn(async () => ({ messageId: 'om_sent' })) };
    const tools = new LarkAgentToolsService(capabilities, repos.config, { groupManager: manager, clientFactory: () => client as any, workbenchTask: () => ({ taskId: 'task', attemptId: 'attempt', actorId: 'ou_alice' }) });
    const remote = vi.spyOn(manager as any, 'client');
    const write = vi.spyOn(repos.config, 'set');
    const prompt = await tools.promptForSession(session, 'question');
    expect(remote).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(client.getBotInfo).not.toHaveBeenCalled();
    expect(prompt.includes('读取消息/任务历史')).toBe(overrides.read !== 'deny');
    expect(prompt.includes('发现成员/机器人')).toBe(overrides.discover !== 'deny');
    expect(prompt.includes('发送独立消息/文件')).toBe(overrides.send !== 'deny');
    const token = capabilities.environmentFor(session).dutydeck_group_tools_token!;
    for (const [gate, invoke] of [
      ['read', () => tools.self(token)], ['discover', () => tools.peers(token)], ['send', () => tools.send(token, { content: 'independent' })]
    ] as const) {
      if (overrides[gate] === 'deny') await expect(invoke()).rejects.toMatchObject({ statusCode: 403 });
      else await expect(invoke()).resolves.toBeDefined();
    }
    capabilities.close();
  });

  it('uses current actors and stale local evidence without refreshing or granting tool access', async () => {
    await save('cli_one', 'oc_one', { accessOverride: { mode: 'owner_only', principalIds: [] } });
    const session: Session = { id: 'prompt-actor', agentId: 'agent_one', cwd: dir, source: 'lark', sourceId: 'cli_one:oc_one:group', state: 'idle', runId: 'run', createdAt: time.toISOString(), updatedAt: time.toISOString() };
    await repos.sessions.save(session);
    const capabilities = new LarkAgentToolCapabilityRegistry(repos.sessions, 'http://unused');
    let actorId: string | undefined;
    const tools = new LarkAgentToolsService(capabilities, repos.config, { groupManager: manager, workbenchTask: () => ({ taskId: 'task', actorId }) });
    const remote = vi.spyOn(manager as any, 'client');
    const write = vi.spyOn(repos.config, 'set');
    for (actorId of [undefined, 'ou_alice']) expect(await tools.promptForSession(session, 'q')).not.toContain('[Dutydeck 飞书会话工具]');
    actorId = 'installation_owner';
    expect(await tools.promptForSession(session, 'q')).toContain('发送独立消息/文件');
    time = new Date(time.getTime() + 3_600_001);
    expect(await tools.promptForSession(session, 'q')).not.toContain('[Dutydeck 飞书会话工具]');
    expect(remote).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
    capabilities.close();
  });

  it('recognizes only active, unexpired admin roles that are not scoped to a group as bot-level admins', async () => {
    const owner = (await manager.owner('cli_one'))!;
    const [alice, bob] = (await manager.members('cli_one', 'oc_one')).members;
    const gates = { terminalWrite: false, highRisk: false, groupToolsSend: false };
    // bob 只是本群管理员。
    const binding = (await save()).binding!;
    await repos.roleAssignments.create({ id: 'group_admin', channelBotId: owner.channelBotId, groupBindingId: binding.id, principalId: bob!.principalId, role: 'admin', operateScope: 'none', actionGates: gates });
    expect(await manager.botAdmin('cli_one', 'ou_alice')).toBe(false);
    expect(await manager.botAdmin('cli_one', 'ou_bob')).toBe(false);
    await repos.roleAssignments.create({ id: 'bot_admin', channelBotId: owner.channelBotId, principalId: alice!.principalId, role: 'admin', operateScope: 'none', actionGates: gates, expiresAt: '2026-09-08T00:00:00.000Z' });
    expect(await manager.botAdmin('cli_one', 'ou_alice')).toBe(true);
    expect(await manager.botAdmin('cli_two', 'ou_alice')).toBe(false);
    time = new Date('2026-09-09T00:00:00.000Z');
    expect(await manager.botAdmin('cli_one', 'ou_alice')).toBe(false);
    expect(await manager.botAdmin('cli_unknown', 'ou_alice')).toBeUndefined();
  });

  it('resolves category approvers by role, skipping expired, revoked and other-group assignments', async () => {
    const owner = (await manager.owner('cli_one'))!;
    const [alice, bob] = (await manager.members('cli_one', 'oc_one')).members;
    const gates = { terminalWrite: false, highRisk: false, groupToolsSend: false };
    const binding = (await save()).binding!;
    await repos.roleAssignments.create({ id: 'bot_admin', channelBotId: owner.channelBotId, principalId: alice!.principalId, role: 'admin', operateScope: 'none', actionGates: gates, expiresAt: '2026-09-08T00:00:00.000Z' });
    await repos.roleAssignments.create({ id: 'operator', channelBotId: owner.channelBotId, groupBindingId: binding.id, principalId: bob!.principalId, role: 'can_operate', operateScope: 'group_runs', actionGates: { ...gates, highRisk: true } });
    const resolve = (role: 'bot_admin' | 'group_operator' | 'group_high_risk', chatId: string | undefined = 'oc_one') => manager.approverOpenIds('cli_one', chatId, role);
    expect(await resolve('bot_admin')).toEqual(['ou_alice']);
    expect(await manager.approverOpenIds('cli_one', undefined, 'bot_admin')).toEqual(['ou_alice']);
    expect(await resolve('group_operator')).toEqual(['ou_bob']);
    expect(await resolve('group_high_risk')).toEqual(['ou_bob']);
    expect(await resolve('group_operator', 'oc_two')).toEqual([]);
    expect(await manager.approverOpenIds('cli_one', undefined, 'group_operator')).toEqual([]);
    expect(await manager.approverOpenIds('cli_unknown', 'oc_one', 'bot_admin')).toEqual([]);
    const role = (await repos.roleAssignments.get('operator'))!;
    await repos.roleAssignments.update(role.id, { expectedRevision: role.revision, state: 'revoked' });
    expect(await resolve('group_operator')).toEqual([]);
    time = new Date('2026-09-09T00:00:00.000Z');
    expect(await resolve('bot_admin')).toEqual([]);
  });

  it('recognizes a bot-level admin granted after more than 500 other role records', async () => {
    const owner = (await manager.owner('cli_one'))!;
    const alice = (await manager.members('cli_one', 'oc_one')).members[0]!;
    await repos.groupPolicy.transact(tx => {
      for (let index = 0; index < 600; index++) {
        const suffix = index.toString().padStart(4, '0');
        tx.roleAssignments.create({ id: `a_filler_${suffix}`, channelBotId: owner.channelBotId, principalId: `principal_filler_${suffix}`, role: 'can_talk', operateScope: 'none' });
      }
    });
    await repos.roleAssignments.create({ id: 'bot_admin_late', channelBotId: owner.channelBotId, principalId: alice.principalId, role: 'admin', operateScope: 'none' });
    expect(await manager.botAdmin('cli_one', 'ou_alice')).toBe(true);
    expect(await manager.botAdmin('cli_one', 'ou_bob')).toBe(false);
  });

  it('discovers two Bots in two groups with valid evidence, without activating configuration', async () => {
    const { groups } = await manager.groups();
    expect(groups).toHaveLength(2);
    expect(groups.every(group => group.bots.length === 2)).toBe(true);
    expect(groups.flatMap(group => group.bots).every(bot => bot.validity === 'valid' && !bot.applied && !bot.binding)).toBe(true);
    expect(JSON.stringify(groups)).not.toContain('synthetic_cli');
  });

  it('shares Bot reads only within each group listing and preserves group roles and current disablement', async () => {
    const expected = new Map<string, ManagedGroupBot>();
    for (const appId of ['cli_one', 'cli_two']) {
      const member = (await manager.members(appId, 'oc_one')).members[0]!;
      for (const chatId of ['oc_one', 'oc_two']) {
        const detail = await manager.save(appId, chatId, { expectedRevision: 0, patch: {}, roleChanges: [{
          kind: 'create', principalId: member.principalId, role: 'can_talk', operateScope: 'none',
          actionGates: { terminalWrite: false, highRisk: false, groupToolsSend: false }
        }] });
        expected.set(`${appId}:${chatId}`, detail);
      }
      const owner = (await manager.owner(appId))!;
      await repos.roleAssignments.create({ id: `bot_role_${appId}`, channelBotId: owner.channelBotId,
        principalId: member.principalId, role: 'can_operate', operateScope: 'own_runs',
        actionGates: { terminalWrite: false, highRisk: false, groupToolsSend: false } });
    }
    const identity = vi.spyOn(repos.remoteIdentityFacts, 'getByChannelBot');
    const roles = vi.spyOn(repos.roleAssignments, 'listByChannelBot');
    const bots = vi.spyOn(repos.channelBots, 'get');
    const facts = vi.spyOn(repos.remoteChatFacts, 'getByNaturalKey');
    const bindings = vi.spyOn(repos.groupBindings, 'getByNaturalKey');
    const { groups } = await manager.groups();
    expect(groups.map(group => group.name)).toEqual(['值班群', '项目群']);
    for (const group of groups) {
      expect(group.bots.map(bot => bot.appId)).toEqual(['cli_one', 'cli_two']);
      for (const bot of group.bots) {
        expect(bot).toEqual({ ...expected.get(`${bot.appId}:${group.chatId}`), external: { state: 'internal', denied: false }, colleagueInput: { effective: 'direct' }, conclusions: { shared: false, messages: false, source: 'bot' }, teamMemory: { on: false, source: 'bot' } });
        expect(bot.roles).toHaveLength(1);
        expect(bot.applied).toBe(true);
      }
    }
    expect(identity).toHaveBeenCalledTimes(2);
    expect(roles).toHaveBeenCalledTimes(2);
    expect(bots).toHaveBeenCalledTimes(2);
    // 列表已整批读出事实和绑定，不再逐群回查。
    expect(facts).not.toHaveBeenCalled();
    expect(bindings).not.toHaveBeenCalled();
    for (const detail of expected.values()) expect(roles).toHaveBeenCalledWith(detail.channelBotId);

    const owner = (await manager.owner('cli_one'))!;
    const bot = (await repos.channelBots.get(owner.channelBotId))!;
    await repos.channelBots.update(bot.id, { expectedRevision: bot.revision, state: 'disabled' });
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_two', appSecret: 'rotated-synthetic' });
    identity.mockClear(); roles.mockClear(); bots.mockClear();
    const refreshed = (await manager.groups()).groups.flatMap(group => group.bots);
    expect(identity).toHaveBeenCalledTimes(2);
    expect(roles).toHaveBeenCalledTimes(2);
    expect(bots).toHaveBeenCalledTimes(2);
    expect(refreshed.filter(item => item.appId === 'cli_one')).toEqual([
      expect.objectContaining({ validity: 'valid', applied: false, error: '群配置已停用或 Bot 尚未确认运行权限。' }),
      expect.objectContaining({ validity: 'valid', applied: false, error: '群配置已停用或 Bot 尚未确认运行权限。' })
    ]);
    expect(refreshed.filter(item => item.appId === 'cli_two')).toEqual([
      expect.objectContaining({ validity: 'credential_mismatch', applied: false, error: '群身份或凭据校验已失效，请重新同步群聊。' }),
      expect.objectContaining({ validity: 'credential_mismatch', applied: false, error: '群身份或凭据校验已失效，请重新同步群聊。' })
    ]);
  });

  it('lists every group of a Bot past the old 500-row window', async () => {
    await deleteLarkConfig(repos.config, 'cli_two');
    const owner = (await manager.owner('cli_one'))!;
    const identity = (await repos.remoteIdentityFacts.getByChannelBot(owner.channelBotId))!;
    await repos.groupPolicy.transact(tx => {
      for (let index = 0; index < 1000; index++) {
        const chatId = `oc_window_${index.toString().padStart(4, '0')}`;
        tx.groupBindings.create({ id: `binding_window_${index.toString().padStart(4, '0')}`, channelBotId: owner.channelBotId, externalChatId: chatId });
        tx.remoteChatFacts.upsert({ id: `fact_window_${index}`, expectedRevision: 0, channelBotId: owner.channelBotId, externalChatId: chatId,
          displayName: `Group ${index}`, membershipState: 'member', chatType: 'group', observedAt: new Date(time.getTime() + index + 1).toISOString(),
          credentialRefId: identity.credentialRefId, credentialRevision: identity.credentialRevision, credentialFingerprint: identity.credentialFingerprint,
          identityFactId: identity.id, identityRevision: identity.revision, expiresAt: identity.expiresAt });
      }
    });
    const facts = vi.spyOn(repos.remoteChatFacts, 'getByNaturalKey');
    const bindings = vi.spyOn(repos.groupBindings, 'getByNaturalKey');
    const factList = vi.spyOn(repos.remoteChatFacts, 'listByChannelBot');
    const bindingList = vi.spyOn(repos.groupBindings, 'listByChannelBot');
    const roles = vi.spyOn(repos.roleAssignments, 'listByChannelBot');
    const { groups } = await manager.groups();
    // 同步来的 oc_one / oc_two 只有事实没有绑定，也要列出来。
    expect(groups).toHaveLength(1002);
    expect(groups.filter(group => !group.bots[0]!.binding).map(group => group.chatId).sort()).toEqual(['oc_one', 'oc_two']);
    const windowGroups = groups.filter(group => group.chatId.startsWith('oc_window_'));
    expect(windowGroups).toHaveLength(1000);
    expect(windowGroups.every(group => group.bots.length === 1 && group.bots[0]!.binding?.externalChatId === group.chatId
      && group.bots[0]!.validity === 'valid' && group.bots[0]!.membership === 'member')).toBe(true);
    expect(groups.find(group => group.chatId === 'oc_window_0000')!.name).toBe('Group 0');
    expect(groups.find(group => group.chatId === 'oc_window_0999')!.name).toBe('Group 999');
    expect(facts).not.toHaveBeenCalled(); expect(bindings).not.toHaveBeenCalled();
    expect(factList).toHaveBeenCalledExactlyOnceWith(owner.channelBotId);
    expect(bindingList).toHaveBeenCalledExactlyOnceWith(owner.channelBotId);
    expect(roles).toHaveBeenCalledExactlyOnceWith(owner.channelBotId);
  });

  it('re-syncing unchanged group names writes no fact versions; a rename writes one', async () => {
    const versions = () => {
      const db = new Database(join(dir, 'state.sqlite'), { readonly: true });
      try { return (db.prepare("SELECT COUNT(*) AS count FROM wp1a_entity_versions WHERE entity_kind = 'remote_chat_fact'").get() as { count: number }).count; }
      finally { db.close(); }
    };
    const before = versions();
    time = new Date(time.getTime() + 60_000);
    await manager.sync('cli_one');
    expect(versions()).toBe(before);
    const owner = (await manager.owner('cli_one'))!;
    expect((await repos.remoteChatFacts.getByNaturalKey(owner.channelBotId, 'oc_one'))!.observedAt).toBe(time.toISOString());
    listChats.mockResolvedValueOnce({ items: [{ chatId: 'oc_one', name: '项目群（新）', external: false }, { chatId: 'oc_two', name: '值班群', external: false }], hasMore: false });
    await manager.sync('cli_one');
    expect(versions()).toBe(before + 1);
    expect((await repos.remoteChatFacts.getByNaturalKey(owner.channelBotId, 'oc_one'))!.displayName).toBe('项目群（新）');
  });

  it('re-verifies only the group in use after expiry, then refreshes the full list in the background', async () => {
    listChats.mockResolvedValueOnce({ items: ['oc_one', 'oc_two', 'oc_gone'].map(chatId => ({ chatId, name: chatId, external: false })), hasMore: false });
    await manager.sync('cli_one');
    await save(); await save('cli_one', 'oc_two');
    const config = (await readLarkConfig(repos.config, 'cli_one'))!;
    const owner = (await manager.owner('cli_one'))!;
    time = new Date(time.getTime() + 3_600_001);
    // 全量列表一直不返回：群配置仍要能立刻用上。
    let release!: () => void;
    listChats.mockClear();
    listChats.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ items: [{ chatId: 'oc_one', name: '项目群', external: false }], hasMore: false }); }));
    checkBotInChat.mockClear();
    expect((await manager.resolved(config, 'oc_one')).managedGroup).toBeDefined();
    expect(checkBotInChat.mock.calls).toEqual([['oc_one']]);
    // 身份仍有效时沿用，不让刚核验过的群作废。
    const identity = (await repos.remoteIdentityFacts.getByChannelBot(owner.channelBotId))!;
    expect((await manager.resolved(config, 'oc_two')).managedGroup).toBeDefined();
    expect((await repos.remoteIdentityFacts.getByChannelBot(owner.channelBotId))!.revision).toBe(identity.revision);
    expect(checkBotInChat.mock.calls).toEqual([['oc_one'], ['oc_two']]);
    // 后台全量补齐后，已退出的群照样标为不在群里；一小时内不再重复全量。
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    release();
    const fact = async (chatId: string) => (await repos.remoteChatFacts.getByNaturalKey(owner.channelBotId, chatId))!;
    await vi.waitFor(async () => expect((await fact('oc_gone')).membershipState).toBe('not_member'));
    // 列表里没有、但读取期间刚单独核验为在群的群：不直接采信任何一边，下次用到时再查。
    expect((await manager.explain('cli_one', 'oc_two'))?.applied).toBe(false);
    checkBotInChat.mockResolvedValue(false);
    await expect(manager.resolved(config, 'oc_two')).rejects.toMatchObject({ code: 'LARK_GROUP_NOT_APPLIED' });
    expect((await fact('oc_two')).membershipState).toBe('not_member');
    expect(listChats).toHaveBeenCalledTimes(1);
  });

  it('keeps a departure confirmed while an older full listing is still loading', async () => {
    await save();
    const config = (await readLarkConfig(repos.config, 'cli_one'))!;
    const owner = (await manager.owner('cli_one'))!;
    const chat = { chatId: 'oc_one', name: '项目群', external: false };
    let release!: () => void;
    // 第一页读到机器人还在群里，第二页迟迟不返回。
    listChats.mockResolvedValueOnce({ items: [chat], hasMore: true, pageToken: 'next' })
      .mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ items: [], hasMore: false }); }));
    time = new Date(time.getTime() + 3_600_001);
    const syncing = manager.sync('cli_one');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    time = new Date(time.getTime() + 1_000);
    checkBotInChat.mockResolvedValue(false);
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create'))?.allowed).toBe(false);
    time = new Date(time.getTime() + 1_000);
    release();
    await syncing;
    expect((await repos.remoteChatFacts.getByNaturalKey(owner.channelBotId, 'oc_one'))!.membershipState).toBe('not_member');
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create'))?.allowed).toBe(false);
    await expect(manager.resolved(config, 'oc_one')).rejects.toMatchObject({ code: 'LARK_GROUP_NOT_APPLIED' });
  });

  it.each([false, true])('asks again when a slow single-group check contradicts a full listing recorded meanwhile, still in the group: %s', async present => {
    await save();
    const owner = (await manager.owner('cli_one'))!;
    let release!: () => void;
    checkBotInChat.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(true); })).mockResolvedValue(present);
    time = new Date(time.getTime() + 3_600_001);
    const deciding = manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    time = new Date(time.getTime() + 1_000);
    listChats.mockResolvedValue({ items: [], hasMore: false });
    await manager.sync('cli_one');
    time = new Date(time.getTime() + 1_000);
    release();
    expect((await deciding)?.allowed).toBe(present);
    expect((await repos.remoteChatFacts.getByNaturalKey(owner.channelBotId, 'oc_one'))!.membershipState).toBe(present ? 'member' : 'not_member');
  });

  it('does not let a check that began before a departure outlive the full listing that began after it', async () => {
    await save();
    let releaseCheck!: () => void; let releaseList!: () => void;
    checkBotInChat.mockImplementationOnce(() => new Promise(resolve => { releaseCheck = () => resolve(true); })).mockResolvedValue(false);
    listChats.mockImplementationOnce(() => new Promise(resolve => { releaseList = () => resolve({ items: [], hasMore: false }); }));
    time = new Date(time.getTime() + 3_600_001);
    const deciding = manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create');
    await vi.waitFor(() => expect(releaseCheck).toBeTypeOf('function'));
    // 机器人在这之后退群，全量列表才开始读；较早的单群核验先返回。
    time = new Date(time.getTime() + 1_000);
    const syncing = manager.sync('cli_one');
    await vi.waitFor(() => expect(releaseList).toBeTypeOf('function'));
    time = new Date(time.getTime() + 1_000);
    releaseCheck();
    await deciding;
    time = new Date(time.getTime() + 1_000);
    releaseList();
    await syncing;
    expect((await manager.explain('cli_one', 'oc_one'))?.applied).toBe(false);
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create'))?.allowed).toBe(false);
  });

  it('does not reactivate a departed group from a listing that began before the latest denial', async () => {
    await save();
    checkBotInChat.mockResolvedValue(false);
    listChats.mockResolvedValue({ items: [], hasMore: false });
    time = new Date(time.getTime() + 3_600_001);
    await manager.sync('cli_one');
    // 退群记录过期后再次核验，仍然不在群；这时有一份更早开始的列表还没读完。
    time = new Date(time.getTime() + 3_600_001);
    let releaseList!: () => void;
    listChats.mockImplementationOnce(() => new Promise(resolve => { releaseList = () => resolve({ items: [{ chatId: 'oc_one', name: '项目群', external: false }], hasMore: false }); }));
    const syncing = manager.sync('cli_one');
    await vi.waitFor(() => expect(releaseList).toBeTypeOf('function'));
    time = new Date(time.getTime() + 1_000);
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create'))?.allowed).toBe(false);
    time = new Date(time.getTime() + 1_000);
    releaseList();
    await syncing;
    expect((await manager.explain('cli_one', 'oc_one'))?.applied).toBe(false);
    // 机器人重新进群后，下一次使用就能恢复，不用等记录过期。
    checkBotInChat.mockResolvedValue(true);
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create'))?.allowed).toBe(true);
  });

  it('does not bind a group from an older listing after it was found to be left, even without an earlier record', async () => {
    const config = (await readLarkConfig(repos.config, 'cli_one'))!;
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', listening: true, defaultGroupParticipation: 'selective', expectedRevision: config.revision });
    checkBotInChat.mockResolvedValue(false);
    let releaseList!: () => void;
    listChats.mockImplementationOnce(() => new Promise(resolve => { releaseList = () => resolve({ items: [{ chatId: 'oc_new', name: '新群', external: false }], hasMore: false }); }));
    const syncing = manager.sync('cli_one');
    await vi.waitFor(() => expect(releaseList).toBeTypeOf('function'));
    await expect(manager.ensureParticipationGroup('cli_one', 'oc_new')).rejects.toThrow();
    releaseList();
    await syncing;
    await expect(manager.ensureParticipationGroup('cli_one', 'oc_new')).rejects.toThrow();
    expect((await manager.explain('cli_one', 'oc_new'))?.binding).toBeUndefined();
  });

  it('asks again when a full listing confirms a long departed group is still absent during a slow check', async () => {
    await save();
    listChats.mockResolvedValue({ items: [], hasMore: false });
    time = new Date(time.getTime() + 3_600_001);
    await manager.sync('cli_one');
    time = new Date(time.getTime() + 3_600_001);
    let releaseCheck!: () => void;
    checkBotInChat.mockImplementationOnce(() => new Promise(resolve => { releaseCheck = () => resolve(true); })).mockResolvedValue(false);
    const deciding = manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create');
    await vi.waitFor(() => expect(releaseCheck).toBeTypeOf('function'));
    await manager.sync('cli_one');
    releaseCheck();
    expect((await deciding)?.allowed).toBe(false);
  });

  it('does not list every group twice when a check renews the identity during a full listing', async () => {
    await save(); await save('cli_one', 'oc_two');
    time = new Date(time.getTime() + 3_600_001);
    listChats.mockClear();
    let releaseList!: () => void;
    const items = [{ chatId: 'oc_one', name: '项目群', external: false }, { chatId: 'oc_two', name: '值班群', external: false }];
    listChats.mockImplementationOnce(() => new Promise(resolve => { releaseList = () => resolve({ items, hasMore: false }); }));
    const syncing = manager.sync('cli_one');
    await vi.waitFor(() => expect(releaseList).toBeTypeOf('function'));
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create'))?.allowed).toBe(true);
    releaseList();
    await syncing;
    // 刚进的新群需要单独核验，不应因此再翻一遍完整列表。
    const refresh = (manager as unknown as { refreshChat(appId: string, chatId: string): Promise<void> }).refreshChat.bind(manager);
    await refresh('cli_one', 'oc_new');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(listChats).toHaveBeenCalledTimes(1);
  });

  it('keeps a newer group name when an older full listing commits', async () => {
    await save();
    let releaseList!: () => void;
    listChats.mockImplementationOnce(() => new Promise(resolve => { releaseList = () => resolve({ items: [{ chatId: 'oc_one', name: '旧名字', external: false }], hasMore: false }); }));
    time = new Date(time.getTime() + 3_600_001);
    const syncing = manager.sync('cli_one');
    await vi.waitFor(() => expect(releaseList).toBeTypeOf('function'));
    time = new Date(time.getTime() + 1_000);
    chatNames.oc_one = '新名字';
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create'))?.allowed).toBe(true);
    time = new Date(time.getTime() + 1_000);
    releaseList();
    expect((await syncing).groups.find(group => group.chatId === 'oc_one')?.name).toBe('新名字');
    expect((await manager.explain('cli_one', 'oc_one'))?.applied).toBe(true);
  });

  it.each(['列表同步', '单群核验'] as const)('%s读取期间别的租户的人发言，不会被读到的旧「内部群」盖掉；之后的同步再读到内部群才改回来', async kind => {
    await save();
    const facts = async () => JSON.parse((await repos.config.get(chatFactsKey('cli_one', 'oc_one')))!);
    const config = (await readLarkConfig(repos.config, 'cli_one'))!;
    const tick = () => { time = new Date(time.getTime() + 1_000); };
    let release!: () => void;
    const stale = () => new Promise<any>(resolve => { release = () => resolve(kind === '列表同步' ? { items: [{ chatId: 'oc_one', name: '项目群', external: false }], hasMore: false } : { name: '项目群', chatStatus: 'normal', external: false }); });
    time = new Date(time.getTime() + 3_600_001);
    if (kind === '列表同步') listChats.mockImplementationOnce(stale);
    // 单群核验之后会在后台补一次列表，让它停住，免得更新的读取结果混进来。
    else { chatInfo.mockImplementationOnce(stale); listChats.mockImplementationOnce(() => new Promise(() => {})); }
    const reading = kind === '列表同步' ? manager.sync('cli_one') : manager.externalStatus(config, 'oc_one');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    tick();
    const foreign = { senderTenantKey: 'tenant_other', tenantKey: 'tenant_home' };
    const spoke = manager.externalStatus(config, 'oc_one', { actor: foreign, readOnly: true });
    expect((await spoke).denied).toBe(true);
    tick(); release(); await reading;
    expect(await facts()).toMatchObject({ external: true, name: '项目群' });
    expect((await manager.externalStatus(config, 'oc_one', { readOnly: true })).denied).toBe(true);
    if (kind === '单群核验') return;

    tick();
    listChats.mockResolvedValueOnce({ items: [{ chatId: 'oc_one', name: '改过的名字', external: false }], hasMore: false });
    await manager.sync('cli_one');
    expect(await facts()).toMatchObject({ external: false, name: '改过的名字' });
  });

  it.each([['明确是外部群', { external: true }], ['没给外部标记', {}]] as const)('单群核验读到内部群后，后台列表同步途中别的租户的人发言，列表%s：仍是外部群', async (_name, listed) => {
    await save();
    const config = (await readLarkConfig(repos.config, 'cli_one'))!, client = (manager as any).client.bind(manager);
    const facts = async () => JSON.parse((await repos.config.get(chatFactsKey('cli_one', 'oc_one')))!);
    time = new Date(time.getTime() + 3_600_001);
    chatInfo.mockResolvedValue({ name: '项目群', chatStatus: 'normal', external: false });
    // 第一次读身份是单群核验，第二次是它带起的后台列表同步：停在读列表之前。
    let identities = 0, release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(manager as any, 'client').mockImplementation((bot: any) => ({ ...client(bot), getBotInfo: async () => { if (++identities > 1) await held; return { appName: bot.appId, openId: `ou_bot_${bot.appId}` }; } }));
    listChats.mockResolvedValue({ items: [{ chatId: 'oc_one', name: '项目群', ...listed }, { chatId: 'oc_two', name: '值班群', external: false }], hasMore: false });
    expect((await manager.externalStatus(config, 'oc_one')).state).toBe('internal');
    await vi.waitFor(() => expect(identities).toBe(2));
    time = new Date(time.getTime() + 1_000);
    expect((await manager.externalStatus(config, 'oc_one', { actor: { senderTenantKey: 'tenant_other', tenantKey: 'tenant_home' }, readOnly: true })).denied).toBe(true);
    time = new Date(time.getTime() + 1_000);
    release(); await manager.sync('cli_one');
    expect(await facts()).toMatchObject({ external: true });
    expect((await manager.externalStatus(config, 'oc_one', { readOnly: true })).denied).toBe(true);
  });

  it('平台这次没给外部标记时沿用原来的结论，但不算重新核实过', async () => {
    const config = (await readLarkConfig(repos.config, 'cli_one'))!, first = time;
    const facts = async () => JSON.parse((await repos.config.get(chatFactsKey('cli_one', 'oc_one')))!);
    expect(confirmedInternal(await facts(), time)).toBe(true);
    time = new Date(time.getTime() + 3_600_001);
    expect((await manager.externalStatus(config, 'oc_one')).state).toBe('internal');
    expect(await facts()).toEqual({ name: '项目群', external: false, externalAt: first.toISOString(), observedAt: time.toISOString() });
    expect(confirmedInternal(await facts(), time)).toBe(false);
    chatInfo.mockResolvedValue({ name: '项目群', external: false });
    time = new Date(time.getTime() + 3_600_001);
    await manager.externalStatus(config, 'oc_one');
    expect(confirmedInternal(await facts(), time)).toBe(true);
  });

  it('多个群的身份查询连续失败后，另一个内部群的消息仍然发得出去', async () => {
    __testOnly_resetLarkGate();
    const env = { LARK_API_RETRY_BASE_MS: '1', LARK_API_RETRY_MAX_MS: '1', LARK_API_QPS: '1000', LARK_API_BURST: '1000' };
    const hits: string[] = [];
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const { pathname } = new URL(String(url));
      if (pathname.includes('tenant_access_token')) return Response.json({ code: 0, tenant_access_token: 'synthetic', expire: 7200 });
      hits.push(pathname);
      return pathname === '/open-apis/im/v1/messages' ? Response.json({ code: 0, data: { message_id: 'om_sent' } }) : Response.json({ msg: 'unavailable' }, { status: 503 });
    }) as unknown as typeof globalThis.fetch;
    const config = (await readLarkConfig(repos.config, 'cli_one'))!;
    const groups = new LarkGroupManager(repos, { env, fetcher });
    try {
      // 五个没绑定的群查群详情，再加上全量列表和绑定过的群要用的身份查询，全部失败。
      const chats = ['oc_a', 'oc_b', 'oc_c', 'oc_d', 'oc_e'];
      expect(await Promise.all(chats.map(chatId => externalGroupDenied({ store: repos.config, groups }, { appId: 'cli_one', chatId })))).toEqual(chats.map(() => false));
      for (let round = 0; round < 5; round++) await expect(groups.sync('cli_one')).rejects.toThrow();
      expect(hits.filter(path => path.startsWith('/open-apis/im/v1/chats/'))).toHaveLength(20);
      const sender = createLarkCardService(env, fetcher, config);
      expect(await sender.sendText({ chatId: 'oc_two', text: '提问', idempotencyKey: 'ask_1' })).toMatchObject({ messageId: 'om_sent' });
      expect(hits.filter(path => path === '/open-apis/im/v1/messages')).toHaveLength(1);
      // 失败退避照旧：五分钟内不再查。
      await externalGroupDenied({ store: repos.config, groups }, { appId: 'cli_one', chatId: 'oc_a' });
      expect(hits.filter(path => path.startsWith('/open-apis/im/v1/chats/'))).toHaveLength(20);
    } finally { __testOnly_resetLarkGate(); }
  });

  it('群身份查询一直不返回时，几次检查总共只等一次；它结束后按失败退避，到点再查', async () => {
    const config = (await readLarkConfig(repos.config, 'cli_one'))!;
    let fail!: (error: Error) => void;
    chatInfo.mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const began = Date.now(), waited: number[] = [];
      const checks = (async () => {
        for (let index = 0; index < 4; index++) { expect((await manager.externalStatus(config, 'oc_slow')).denied).toBe(false); waited.push(Date.now() - began); }
      })();
      await vi.advanceTimersByTimeAsync(30_000); await checks;
      expect(waited).toEqual([5_000, 5_000, 5_000, 5_000]);
      expect(chatInfo).toHaveBeenCalledTimes(1);
      expect(await manager.identityUnavailable('cli_one', 'oc_slow')).toBe(true);
      fail(new Error('超时')); await vi.advanceTimersByTimeAsync(0);
      await manager.externalStatus(config, 'oc_slow');
      expect(chatInfo).toHaveBeenCalledTimes(1);
      time = new Date(time.getTime() + 5 * 60_000 + 1);
      chatInfo.mockResolvedValue({ name: '慢群', external: false });
      expect((await manager.externalStatus(config, 'oc_slow')).state).toBe('internal');
      expect(await manager.identityUnavailable('cli_one', 'oc_slow')).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('跨群读消息要求群列表这次明确返回内部群，本地记的内部群不算，本地记的外部群照样否决', async () => {
    const item = (external?: boolean) => ({ chatId: 'oc_one', name: '项目群', ...(external === undefined ? {} : { external }) }) as any;
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', listening: true });
    await save(); await manager.updateOptions('cli_one', 'oc_one', { shareConclusions: 'messages' });
    const allowed = async (external?: boolean) => [await manager.mayReadOtherGroups('cli_one', item(external)), await manager.messagesShared('cli_one', item(external))];
    expect(await allowed(false)).toEqual([true, true]);
    expect(await allowed()).toEqual([false, false]);
    expect(await allowed(true)).toEqual([false, false]);
    await repos.config.set(chatFactsKey('cli_one', 'oc_one'), JSON.stringify({ name: '项目群', external: true, observedAt: time.toISOString() }));
    expect(await allowed(false)).toEqual([false, false]);
  });

  it('shares one full listing when many groups need verification at once', async () => {
    const chats = Array.from({ length: 60 }, (_, index) => ({ chatId: `oc_busy_${index}`, name: `Group ${index}`, external: false }));
    listChats.mockResolvedValue({ items: chats, hasMore: false });
    await manager.sync('cli_one');
    for (const chat of chats) await manager.save('cli_one', chat.chatId, { expectedRevision: 0, patch: {} });
    const config = (await readLarkConfig(repos.config, 'cli_one'))!;
    time = new Date(time.getTime() + 3_600_001);
    listChats.mockClear(); checkBotInChat.mockClear().mockResolvedValue(true);
    const resolved = await Promise.all(chats.map(chat => manager.resolved(config, chat.chatId)));
    expect(resolved).toHaveLength(60);
    expect(checkBotInChat.mock.calls.length).toBeLessThanOrEqual(4);
    expect(listChats).toHaveBeenCalledTimes(1);
  });

  it('refreshes the other groups again when a credential rotation invalidates them within the hour', async () => {
    await save(); await save('cli_one', 'oc_two');
    listChats.mockResolvedValue({ items: [{ chatId: 'oc_one', name: '项目群', external: false }, { chatId: 'oc_two', name: '项目群', external: false }], hasMore: false });
    await manager.sync('cli_one');
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', appSecret: 'rotated-synthetic' });
    listChats.mockClear();
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create'))?.allowed).toBe(true);
    await vi.waitFor(async () => expect((await manager.explain('cli_one', 'oc_two'))?.applied).toBe(true));
    expect(listChats).toHaveBeenCalledTimes(1);
  });

  it('verifies several groups at once after a credential rotation without conflicting or invalidating each other', async () => {
    await save(); await save('cli_one', 'oc_two');
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', appSecret: 'rotated-synthetic' });
    const owner = (await manager.owner('cli_one'))!;
    const before = (await repos.secretRefs.get(owner.credentialRefId))!;
    // 两个群的核验都在旧凭据的记录上开始，返回有先后。
    let releaseTwo!: () => void;
    checkBotInChat.mockImplementation(async (chatId: string) => { if (chatId === 'oc_two') await new Promise<void>(resolve => { releaseTwo = resolve; }); return true; });
    listChats.mockImplementation(() => new Promise(() => {}));
    const decide = (chatId: string) => manager.authorize('cli_one', chatId, 'ou_alice', 'task.create');
    const two = decide('oc_two');
    await vi.waitFor(() => expect(releaseTwo).toBeTypeOf('function'));
    expect((await decide('oc_one'))?.allowed).toBe(true);
    releaseTwo();
    expect((await two)?.allowed).toBe(true);
    expect((await repos.secretRefs.get(owner.credentialRefId))!.revision).toBe(before.revision + 1);
    const calls = checkBotInChat.mock.calls.length;
    expect((await decide('oc_one'))?.allowed).toBe(true);
    expect(checkBotInChat).toHaveBeenCalledTimes(calls);
  });

  it('rebinds every bound group together with the identity, however many there are', async () => {
    const owner = (await manager.owner('cli_one'))!;
    const chats = Array.from({ length: 450 }, (_, index) => ({ chatId: `oc_bound_${index}`, name: `Group ${index}`, external: false }));
    listChats.mockResolvedValue({ items: chats, hasMore: false });
    await manager.sync('cli_one');
    await repos.groupPolicy.transact(tx => { for (const [index, chat] of chats.slice(0, 250).entries()) tx.groupBindings.create({ id: `binding_${index}`, channelBotId: owner.channelBotId, externalChatId: chat.chatId }); });
    const valid: number[] = [];
    const transact = repos.groupPolicy.transact.bind(repos.groupPolicy);
    const spy = vi.spyOn(repos.groupPolicy, 'transact').mockImplementation(async work => {
      const result = await transact(work);
      const identity = (await repos.remoteIdentityFacts.getByChannelBot(owner.channelBotId))!;
      const facts = new Map((await repos.remoteChatFacts.listByChannelBot(owner.channelBotId)).map(fact => [fact.externalChatId, fact]));
      valid.push(chats.slice(0, 250).filter(chat => { const fact = facts.get(chat.chatId)!; return !fact.invalidatedAt && fact.identityRevision === identity.revision; }).length);
      return result;
    });
    try { await manager.sync('cli_one'); } finally { spy.mockRestore(); }
    // 分了批，但任何一批提交后，已绑定的群都没有失效过。
    expect(valid.length).toBeGreaterThan(1);
    expect(valid.every(count => count === 250)).toBe(true);
  });

  it('refreshes the full list again after a failed manual sync instead of waiting out the hour', async () => {
    await save();
    time = new Date(time.getTime() + 3_600_001);
    listChats.mockRejectedValueOnce(new Error('listing unavailable'));
    await expect(manager.sync('cli_one')).rejects.toThrow('listing unavailable');
    listChats.mockClear();
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create'))?.allowed).toBe(true);
    await vi.waitFor(() => expect(listChats).toHaveBeenCalledTimes(1));
  });

  // 真实客户端把飞书返回的状态放在 details 里，自身的 statusCode 固定是 502。
  it.each([
    ['Access denied', { upstreamCode: 99991672, upstreamHttpStatus: 400 }],
    ['No access', { upstreamCode: 99991676, upstreamHttpStatus: 403 }]
  ])('falls back to the full list when the App may not query a single group: %s', async (message, details) => {
    await save();
    time = new Date(time.getTime() + 3_600_001);
    listChats.mockClear();
    checkBotInChat.mockRejectedValue(new LarkServiceError('LARK_OPENAPI_ERROR', message, 502, details));
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create'))?.allowed).toBe(true);
    expect(listChats).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the Bot left the group', async () => { checkBotInChat.mockResolvedValue(false); }],
    ['the group was dissolved', async () => { chatStatus = 'dissolved_save'; }]
  ])('stops applying a bound group when %s', async (_label, change) => {
    await save();
    time = new Date(time.getTime() + 3_600_001);
    await change();
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create'))?.allowed).toBe(false);
    const owner = (await manager.owner('cli_one'))!;
    expect((await repos.remoteChatFacts.getByNaturalKey(owner.channelBotId, 'oc_one'))!.membershipState).toBe('not_member');
  });

  it('keeps a dissolved group denied after the background listing returns it without a status', async () => {
    await save();
    time = new Date(time.getTime() + 3_600_001);
    chatStatus = 'dissolved_save';
    listChats.mockClear();
    const decide = async () => (await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create'))?.allowed;
    expect(await decide()).toBe(false);
    await vi.waitFor(async () => expect((await manager.explain('cli_one', 'oc_two'))?.validity).toBe('valid'));
    expect(listChats).toHaveBeenCalledTimes(1);
    expect(await decide()).toBe(false);
  });

  it('lists again when credentials rotate while the background listing is loading', async () => {
    await save(); await save('cli_one', 'oc_two');
    time = new Date(time.getTime() + 3_600_001);
    listChats.mockClear();
    let releaseList!: () => void;
    listChats.mockImplementationOnce(() => new Promise(resolve => { releaseList = () => resolve({ items: [], hasMore: false }); }));
    const decide = async () => (await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create'))?.allowed;
    expect(await decide()).toBe(true);
    await vi.waitFor(() => expect(releaseList).toBeTypeOf('function'));
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', appSecret: 'rotated-synthetic' });
    expect(await decide()).toBe(true);
    releaseList();
    await vi.waitFor(async () => expect((await manager.explain('cli_one', 'oc_two'))?.applied).toBe(true));
    expect(listChats).toHaveBeenCalledTimes(2);
  });

  it('marks every group the Bot left, beyond the first 500', async () => {
    const chats = Array.from({ length: 600 }, (_, index) => ({ chatId: `oc_many_${index.toString().padStart(3, '0')}`, name: `Group ${index}`, external: false }));
    listChats.mockResolvedValueOnce({ items: chats, hasMore: false });
    await manager.sync('cli_one');
    listChats.mockResolvedValueOnce({ items: [chats[0]!], hasMore: false });
    await manager.sync('cli_one');
    const owner = (await manager.owner('cli_one'))!;
    const states = await Promise.all(chats.map(async chat => (await repos.remoteChatFacts.getByNaturalKey(owner.channelBotId, chat.chatId))!.membershipState));
    expect(states[0]).toBe('member');
    expect(states.slice(1).every(state => state === 'not_member')).toBe(true);
  });

  it('rejects read context in an unbound participation-off group without activating or syncing it', async () => {
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', listening: true, defaultGroupParticipation: 'off' });
    const before = await manager.owner('cli_one');
    listChats.mockClear();
    expect(await manager.contextReadAllowed('cli_one', 'oc_one')).toBe(false);
    expect(await manager.owner('cli_one')).toEqual(before);
    expect(await repos.groupBindings.getByNaturalKey(before!.channelBotId, 'oc_one')).toBeUndefined();
    expect(listChats).not.toHaveBeenCalled();
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', groupToolsEnabled: false });
    expect(await manager.contextReadAllowed('cli_one', 'oc_one')).toBe(false);
  });

  it('enforces existing group read overrides and disablement for context reads', async () => {
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', listening: true });
    const initial = await save();
    expect(await manager.contextReadAllowed('cli_one', 'oc_one')).toBe(true);
    const denied = await manager.save('cli_one', 'oc_one', { expectedRevision: initial.binding!.revision,
      patch: { groupToolsOverride: { read: 'deny', discover: 'inherit', send: 'inherit' } } });
    expect(await manager.contextReadAllowed('cli_one', 'oc_one')).toBe(false);
    await manager.save('cli_one', 'oc_one', { expectedRevision: denied.binding!.revision,
      patch: { groupToolsOverride: { read: 'inherit', discover: 'inherit', send: 'inherit' }, accessOverride: { mode: 'disabled', principalIds: [] } } });
    expect(await manager.contextReadAllowed('cli_one', 'oc_one')).toBe(false);
  });

  it('requires listener and active group and Bot state for context reads', async () => {
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', listening: false });
    expect(await manager.contextReadAllowed('cli_one', 'oc_one')).toBe(false);
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', listening: true });
    const initial = await save();
    await manager.save('cli_one', 'oc_one', { expectedRevision: initial.binding!.revision, patch: { state: 'disabled' } });
    expect(await manager.contextReadAllowed('cli_one', 'oc_one')).toBe(false);
    const owner = (await manager.owner('cli_one'))!;
    const bot = (await repos.channelBots.get(owner.channelBotId))!;
    await repos.channelBots.update(bot.id, { expectedRevision: bot.revision, state: 'disabled' });
    expect(await manager.contextReadAllowed('cli_one', 'oc_two')).toBe(false);
    expect(await manager.contextReadAllowed('cli_deleted', 'oc_one')).toBe(false);
  });

  it('never binds a private chat as a group', async () => {
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', defaultGroupParticipation: 'selective', listening: true });
    checkBotInChat.mockResolvedValue(true);
    chatMode = 'p2p';
    await expect(manager.ensureParticipationGroup('cli_one', 'oc_private')).rejects.toMatchObject({ code: 'LARK_GROUP_VERIFY_REQUIRED' });
    expect((await manager.explain('cli_one', 'oc_private'))?.binding).toBeUndefined();
  });

  it('coalesces inherited setup and never activates an unverified group', async () => {
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', defaultGroupParticipation: 'selective', listening: true });
    await Promise.all(Array.from({ length: 5 }, () => manager.ensureParticipationGroup('cli_one', 'oc_one')));
    const owner = (await manager.owner('cli_one'))!;
    const binding = await repos.groupBindings.getByNaturalKey(owner.channelBotId, 'oc_one');
    expect(binding?.revision).toBe(1);
    expect(owner.activeGroups).toEqual([binding!.id]);
    await expect(manager.ensureParticipationGroup('cli_one', 'oc_absent')).rejects.toMatchObject({ code: 'LARK_GROUP_VERIFY_REQUIRED' });
    expect(await repos.groupBindings.getByNaturalKey(owner.channelBotId, 'oc_absent')).toBeUndefined();
  });

  it('does not activate a group when the Bot default is disabled during discovery', async () => {
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', defaultGroupParticipation: 'selective', listening: true });
    let release!: () => void;
    checkBotInChat.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return true;
    });
    const preparing = manager.ensureParticipationGroup('cli_one', 'oc_new');
    const rejected = expect(preparing).rejects.toMatchObject({ code: 'LARK_PARTICIPATION_DEFAULT_DISABLED' });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', defaultGroupParticipation: 'off' });
    release();
    await rejected;
    const owner = (await manager.owner('cli_one'))!;
    expect(await repos.groupBindings.getByNaturalKey(owner.channelBotId, 'oc_new')).toBeUndefined();
  });

  it('persists independent App/group overrides, inheritance and explicit model clearing', async () => {
    const one = await save('cli_one', 'oc_one', { workspaceOverride: { mode: 'set', value: join(dir, 'one') }, modelOverride: { mode: 'set', value: 'model_one' } });
    await save('cli_one', 'oc_two', { workspaceOverride: { mode: 'set', value: join(dir, 'two') }, agentOverride: { mode: 'set', value: 'agent_two' } });
    await save('cli_two', 'oc_one');
    expect((await manager.resolved((await readLarkConfig(repos.config, 'cli_one'))!, 'oc_one')).defaultModel).toBe('model_one');
    expect((await manager.resolved((await readLarkConfig(repos.config, 'cli_one'))!, 'oc_two')).defaultAgentId).toBe('agent_two');
    expect((await manager.resolved((await readLarkConfig(repos.config, 'cli_two'))!, 'oc_one')).workspace).toBe(dir);
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', defaultModel: 'bot_default' });
    const cleared = await manager.save('cli_one', 'oc_one', { expectedRevision: one.binding!.revision, patch: { modelOverride: { mode: 'clear' } } });
    expect(cleared.effective!.model.source).toBe('group_clear');
    expect((await manager.resolved((await readLarkConfig(repos.config, 'cli_one'))!, 'oc_one')).defaultModel).toBeUndefined();
    const inherited = await manager.save('cli_one', 'oc_one', { expectedRevision: cleared.binding!.revision, patch: { modelOverride: { mode: 'inherit' } } });
    expect(inherited.effective!.model).toEqual({ source: 'bot_default', value: 'bot_default' });
  });

  it('rolls back behavior edits when a role revision conflicts', async () => {
    const initial = await save();
    const alice = (await manager.members('cli_one', 'oc_one')).members[0]!;
    const withRole = await manager.save('cli_one', 'oc_one', { expectedRevision: initial.binding!.revision, patch: {}, roleChanges: [{ kind: 'create', principalId: alice.principalId, role: 'can_operate', operateScope: 'group_runs', actionGates: { terminalWrite: false, highRisk: false, groupToolsSend: false } }] });
    const role = withRole.roles[0]!;
    await repos.roleAssignments.update(role.id, { expectedRevision: role.revision, state: 'revoked' });
    await expect(manager.save('cli_one', 'oc_one', { expectedRevision: withRole.binding!.revision, patch: { workspaceOverride: { mode: 'set', value: join(dir, 'two') } }, roleChanges: [{ kind: 'update', id: role.id, expectedRevision: role.revision, patch: { state: 'active' } }] })).rejects.toMatchObject({ statusCode: 409 });
    expect((await repos.groupBindings.get(initial.binding!.id))!.revision).toBe(withRole.binding!.revision);
    expect((await repos.groupBindings.get(initial.binding!.id))!.workspaceOverride).toEqual({ mode: 'inherit' });
  });

  it('rejects stale group saves and returns the current public value through the real API', async () => {
    const initial = await save();
    const app = await buildApp({} as any, { lark: { groupManager: manager, config: repos.config, listeningDisabled: true } });
    try {
      const response = await app.inject({ method: 'PUT', url: '/api/lark/bots/cli_one/groups/oc_one', payload: { expectedRevision: 0, patch: { oncall: true } } });
      expect(response.statusCode).toBe(409);
      expect(response.json().current.binding.revision).toBe(initial.binding!.revision);
      expect(JSON.stringify(response.json())).not.toContain('synthetic_cli');
    } finally { await app.close(); }
  });

  it('preserves groups after partial pagination failure and rejects repeated page tokens', async () => {
    listChats.mockResolvedValue({ items: [], hasMore: true, pageToken: 'same' });
    await expect(manager.sync('cli_one')).rejects.toMatchObject({ code: 'LARK_PAGINATION_INCOMPLETE' });
    expect((await manager.groups()).groups).toHaveLength(2);
  });

  it('returns no group decision for unbound chats without reading facts, roles or identity', async () => {
    const reads = [
      vi.spyOn(repos.remoteChatFacts, 'getByNaturalKey'), vi.spyOn(repos.remoteIdentityFacts, 'getByChannelBot'),
      vi.spyOn(repos.roleAssignments, 'listByChannelBot'), vi.spyOn(repos.channelBots, 'get')
    ];
    const sync = vi.spyOn(manager, 'sync');
    time = new Date(time.getTime() + 3_600_001);
    for (const readOnly of [true, false]) expect(await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create', undefined, { readOnly })).toBeUndefined();
    for (const read of reads) expect(read).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    time = new Date(time.getTime() - 3_600_001);
    await save();
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create', undefined, { readOnly: true }))?.allowed).toBe(true);
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create'))?.allowed).toBe(true);
    expect(reads[0]).toHaveBeenCalled();
  });

  it('invalidates runtime use when credentials rotate, evidence expires or membership is revoked', async () => {
    await save();
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create'))?.allowed).toBe(true);
    members = ['ou_bob'];
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create'))?.allowed).toBe(false);
    members = ['ou_alice']; time = new Date(time.getTime() + 3_600_001);
    checkBotInChat.mockRejectedValueOnce(new Error('identity refresh unavailable'));
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create'))?.allowed).toBe(false);
    checkBotInChat.mockRejectedValueOnce(new Error('strict identity refresh unavailable'));
    await expect(manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create', undefined, { propagateRefreshErrors: true })).rejects.toThrow('strict identity refresh unavailable');
    const expired = (await readLarkConfig(repos.config, 'cli_one'))!;
    checkBotInChat.mockRejectedValueOnce(new Error('strict resolved refresh unavailable'));
    await expect(manager.resolved(expired, 'oc_one', false, true)).rejects.toThrow('strict resolved refresh unavailable');
    await manager.sync('cli_one');
    members = ['ou_bob'];
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create', undefined, { propagateRefreshErrors: true }))?.allowed).toBe(false);
    members = ['ou_alice'];
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', appSecret: 'rotated-synthetic' });
    checkBotInChat.mockRejectedValueOnce(new Error('credential refresh unavailable'));
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create'))?.allowed).toBe(false);
  });

  it('does not treat App-scoped member identifiers as interchangeable', async () => {
    const a = (await manager.members('cli_one', 'oc_one')).members[0]!;
    const b = (await manager.members('cli_two', 'oc_one')).members[0]!;
    expect(a.principalId).not.toBe(b.principalId);
    await expect(manager.save('cli_two', 'oc_one', { expectedRevision: 0, patch: { accessOverride: { mode: 'allowlist', principalIds: [a.principalId] } } })).rejects.toMatchObject({ code: 'LARK_PRINCIPAL_SCOPE_MISMATCH' });
    await expect(manager.save('cli_two', 'oc_one', { expectedRevision: 0, patch: {}, roleChanges: [{ kind: 'create', principalId: a.principalId, role: 'can_talk', operateScope: 'none', actionGates: { terminalWrite: false, highRisk: false, groupToolsSend: false } }] })).rejects.toMatchObject({ code: 'LARK_PRINCIPAL_SCOPE_MISMATCH' });
  });

  it('folds per-group presentation overrides into the resolved runtime config', async () => {
    const initial = await save();
    const inherited = await manager.resolved((await readLarkConfig(repos.config, 'cli_one'))!, 'oc_one');
    // 未覆盖时逐字段沿用 Bot 默认：群提及默认开启，两档新静默形态默认关闭。
    expect(inherited).toMatchObject({ groupCardMention: true, hideTraceOnComplete: true, traceLimit: 50, pushIntervalMs: 1000, completionReactionOnly: false, silentProgress: false });

    const overridden = await manager.save('cli_one', 'oc_one', {
      expectedRevision: initial.binding!.revision,
      patch: {
        presentationOverride: {
          structuredAskCards: { mode: 'inherit' },
          groupCardMention: { mode: 'set', value: false },
          pushIntervalMs: { mode: 'set', value: 5000 },
          traceLimit: { mode: 'set', value: 3 },
          hideTraceOnComplete: { mode: 'set', value: false },
          completionReactionOnly: { mode: 'set', value: true },
          silentProgress: { mode: 'set', value: true }
        }
      }
    });
    expect(overridden.effective!.presentation).toMatchObject({
      groupCardMention: { value: false, source: 'group_override' },
      traceLimit: { value: 3, source: 'group_override' },
      completionReactionOnly: { value: true, source: 'group_override' },
      silentProgress: { value: true, source: 'group_override' }
    });
    const resolved = await manager.resolved((await readLarkConfig(repos.config, 'cli_one'))!, 'oc_one');
    expect(resolved).toMatchObject({ groupCardMention: false, hideTraceOnComplete: false, traceLimit: 3, pushIntervalMs: 5000, completionReactionOnly: true, silentProgress: true });
    // 只对被覆盖的群生效；同 Bot 的另一个群仍是 Bot 默认。
    await save('cli_one', 'oc_two');
    expect(await manager.resolved((await readLarkConfig(repos.config, 'cli_one'))!, 'oc_two'))
      .toMatchObject({ groupCardMention: true, traceLimit: 50, completionReactionOnly: false, silentProgress: false });
  });

  it('keeps the verified identity and group activation through live credential migration', async () => {
    const binding = await save();
    const owner = await manager.owner('cli_one');
    expect(migrateLarkSecrets(join(dir, 'state.sqlite'), {}).appIds).toContain('cli_one');
    await manager.sync('cli_one');
    expect(await manager.owner('cli_one')).toEqual(owner);
    expect(await manager.explain('cli_one', 'oc_one')).toMatchObject({ binding: { id: binding.binding!.id }, validity: 'valid', applied: true });
  });

  it('projects a saved bot ceiling before the next send in an existing session', async () => {
    await save();
    const config = await manager.resolved((await readLarkConfig(repos.config, 'cli_one'))!, 'oc_one');
    const session: Session = { id: 'existing', agentId: 'agent_one', cwd: dir, state: 'idle', runId: 'run', createdAt: time.toISOString(), updatedAt: time.toISOString() };
    await manager.recordRun(session, config, event, 'thread:om_root');
    await manager.beginTurn(session.id, 'ou_alice');
    expect((await manager.authorizeSession(session.id, 'group_tools.send'))?.allowed).toBe(true);
    const id = (await manager.owner('cli_one'))!.channelBotId;
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', groupToolsAllowSend: false, name: 'Renamed' });
    expect((await manager.authorizeSession(session.id, 'group_tools.send'))?.allowed).toBe(false);
    expect(await repos.channelBots.get(id)).toMatchObject({ displayName: 'Renamed' });
    expect(await repos.channelBotPolicies.getByChannelBot(id)).toMatchObject({ groupToolsPolicy: { sendCeiling: false } });
  });

  it('rolls back a bot save when the managed projection cannot be updated', async () => {
    const before = await repos.config.get('lark.bots');
    const db = new Database(join(dir, 'state.sqlite'));
    try { db.exec("CREATE TRIGGER reject_projection BEFORE UPDATE ON channel_bots BEGIN SELECT RAISE(ABORT,'rejected'); END"); }
    finally { db.close(); }
    await expect(saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', name: 'Renamed' }).then(() => undefined)).rejects.toThrow('rejected');
    expect(await repos.config.get('lark.bots')).toBe(before);
  });

  it('guards the refreshed ChannelBot at the foundation management entry point', async () => {
    const id = (await manager.owner('cli_one'))!.channelBotId;
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', name: 'Live' });
    const app = await buildApp({ listAgents: async () => [] } as any, { foundation: { repositories: repos, authorize: async () => true, isLiveManagedBot: botId => manager.isLiveManagedBot(botId) } });
    try {
      const response = await app.inject({ method: 'PATCH', url: '/api/foundation/channel-bots/' + id, payload: { expectedRevision: 1, displayName: 'Draft' } });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe('LARK_LIVE_MANAGEMENT_REQUIRED');
      expect((await repos.channelBots.get(id))?.displayName).toBe('Live');
    } finally { await app.close(); }
  });

  it('keeps a standalone staged record outside listener synchronization', async () => {
    await repos.channelBots.create({ id: 'standalone', externalAppId: 'cli_staged', displayName: 'Draft', brand: 'feishu', channel: 'lark', state: 'staged' });
    const pool = new LarkLongConnectionListenerPool({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }, { workflowStore: repos.config });
    try {
      await pool.sync(await readLarkConfigs(repos.config));
      expect(pool.activeAppIds).toEqual([]);
      expect(await manager.owner('cli_staged')).toBeUndefined();
    } finally { pool.stop(); }
  });

  it('applies current tool ceilings and group disablement to an already recorded session', async () => {
    const initial = await save();
    const config = await manager.resolved((await readLarkConfig(repos.config, 'cli_one'))!, 'oc_one');
    const session: Session = { id: 'recorded', agentId: 'agent_one', cwd: dir, state: 'idle', runId: 'run', createdAt: time.toISOString(), updatedAt: time.toISOString() };
    await manager.recordRun(session, config, event, 'thread:om_root');
    await manager.beginTurn(session.id, 'ou_alice');
    expect((await manager.authorizeSession(session.id, 'group_tools.send'))?.allowed).toBe(true);
    const changed = await manager.save('cli_one', 'oc_one', { expectedRevision: initial.binding!.revision, patch: { groupToolsOverride: { read: 'inherit', discover: 'inherit', send: 'deny' } } });
    expect((await manager.authorizeSession(session.id, 'group_tools.send'))?.allowed).toBe(false);
    await manager.save('cli_one', 'oc_one', { expectedRevision: changed.binding!.revision, patch: { state: 'disabled' } });
    expect((await manager.authorizeSession(session.id, 'run.interrupt'))?.allowed).toBe(false);
  });

  it('only switches the active permission identity when the queued task starts', async () => {
    const first = await save();
    const bob = (await manager.members('cli_one', 'oc_one')).members[1]!;
    await manager.save('cli_one', 'oc_one', { expectedRevision: first.binding!.revision, patch: {}, roleChanges: [{ kind: 'create', principalId: bob.principalId, role: 'can_operate', operateScope: 'group_runs', actionGates: { terminalWrite: false, highRisk: true, groupToolsSend: false } }] });
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', riskControlMode: 'enforced', highRiskPattern: 'rm' });
    const config = await manager.resolved((await readLarkConfig(repos.config, 'cli_one'))!, 'oc_one');
    const session: Session = { id: 'active-identity', agentId: 'agent_one', cwd: dir, state: 'thinking', runId: 'run', createdAt: time.toISOString(), updatedAt: time.toISOString() };
    await manager.recordRun(session, config, event, 'thread:om_root');
    await manager.beginTurn(session.id, 'ou_alice');
    expect((await manager.riskPolicy(session.id))?.authorized).toBe(false);
    await manager.recordRun(session, config, { ...event, senderOpenId: 'ou_bob' }, 'thread:om_root');
    expect((await manager.riskPolicy(session.id))?.authorized).toBe(false);
    await expect(manager.beginTurn(session.id)).rejects.toMatchObject({ code: 'LARK_TASK_ACTOR_REQUIRED' });
    await manager.beginTurn(session.id, 'ou_bob');
    expect((await manager.riskPolicy(session.id))?.authorized).toBe(true);
  });

  it('judges a scheduled run by the person it runs as, without touching the topic identity', async () => {
    const first = await save();
    const bob = (await manager.members('cli_one', 'oc_one')).members[1]!;
    await manager.save('cli_one', 'oc_one', { expectedRevision: first.binding!.revision, patch: { accessOverride: { mode: 'all_chat_members', principalIds: [] } }, roleChanges: [{ kind: 'create', principalId: bob.principalId, role: 'can_operate', operateScope: 'group_runs', actionGates: { terminalWrite: false, highRisk: true, groupToolsSend: false } }] });
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', riskControlMode: 'enforced', highRiskPattern: 'rm' });
    const config = await manager.resolved((await readLarkConfig(repos.config, 'cli_one'))!, 'oc_one');
    const session: Session = { id: 'schedule-origin', agentId: 'agent_one', cwd: dir, state: 'idle', runId: 'run', createdAt: time.toISOString(), updatedAt: time.toISOString() };
    await manager.recordRun(session, config, event, 'thread:om_root');
    await manager.beginTurn(session.id, 'ou_bob');
    expect(await manager.riskPolicy(session.id, undefined, undefined, 'ou_alice')).toMatchObject({ enabled: true, authorized: false, pattern: 'rm' });
    expect(await manager.riskPolicy(session.id, undefined, undefined, 'ou_bob')).toMatchObject({ enabled: true, authorized: true });
    // 原话题最后操作的人离群，不影响仍有权限的执行人；执行人自己离群才全部拦下。
    await manager.beginTurn(session.id, 'ou_alice');
    members = ['ou_bob'];
    expect(await manager.riskPolicy(session.id, undefined, undefined, 'ou_bob')).toMatchObject({ authorized: true, pattern: 'rm' });
    expect(await manager.riskPolicy(session.id, undefined, undefined, 'ou_alice')).toMatchObject({ authorized: false, pattern: '.*' });
    expect(JSON.parse((await repos.config.get(`lark.run-context.${session.id}`))!).activeOpenId).toBe('ou_alice');
  });

  it.each(['group', 'p2p'])('judges a scheduled run in an unmanaged %s chat by the person it runs as, and changes nothing while risk control is off', async chatType => {
    const origin: Session = { id: `unmanaged-${chatType}`, agentId: 'agent_one', cwd: dir, source: 'lark', sourceId: `cli_one:oc_unmanaged:${chatType}`, state: 'idle', runId: 'run', createdAt: time.toISOString(), updatedAt: time.toISOString() };
    await repos.sessions.save(origin);
    const fallback = { enabled: true, authorized: true, pattern: 'kept' };
    expect(await manager.riskPolicy(origin.id, undefined, undefined, 'ou_alice')).toBeUndefined();
    expect(await manager.riskPolicy(origin.id, fallback, undefined, 'ou_alice')).toEqual(fallback);
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', riskControlMode: 'enforced', highRiskPattern: 'rm', highRiskAllowedUsers: [{ openId: 'ou_bob', name: 'Bob' }] });
    expect(await manager.riskPolicy(origin.id, undefined, undefined, 'ou_alice')).toMatchObject({ enabled: true, authorized: false, pattern: 'rm' });
    expect(await manager.riskPolicy(origin.id, undefined, undefined, 'ou_bob')).toMatchObject({ enabled: true, authorized: true, pattern: 'rm' });
    expect(await manager.riskPolicy(origin.id, undefined, undefined, 'installation_owner')).toMatchObject({ authorized: true });
    // 没有指明执行人的旧路径不变。
    expect(await manager.riskPolicy(origin.id)).toBeUndefined();
  });

  it('never grants a running legacy Agent the identity of a newly recorded queued sender', async () => {
    const session: Session = { id: 'activation-tools', agentId: 'agent_one', cwd: dir, source: 'lark', sourceId: 'cli_one:oc_one:group:chat:oc_one', state: 'thinking', runId: 'run', createdAt: time.toISOString(), updatedAt: time.toISOString() };
    await repos.sessions.save(session);
    const bob = (await manager.members('cli_one', 'oc_one')).members[1]!;
    await save('cli_one', 'oc_one', { accessOverride: { mode: 'allowlist', principalIds: [bob.principalId] } });
    const config = await manager.resolved((await readLarkConfig(repos.config, 'cli_one'))!, 'oc_one');
    const capabilities = new LarkAgentToolCapabilityRegistry(repos.sessions, 'http://127.0.0.1:1');
    const token = capabilities.environmentFor(session).dutydeck_group_tools_token;
    const sendText = vi.fn(async () => ({ messageId: 'om_test', chatId: 'oc_one' }));
    const tools = new LarkAgentToolsService(capabilities, repos.config, { groupManager: manager, clientFactory: () => ({ sendText }) as any });
    try {
      await expect(tools.send(token, { content: 'before activation' })).rejects.toMatchObject({ statusCode: 403 });
      await manager.recordRun(session, config, { ...event, senderOpenId: 'ou_bob' }, 'chat:oc_one');
      await expect(tools.send(token, { content: 'Bob is still queued' })).rejects.toMatchObject({ statusCode: 403 });
      expect(sendText).not.toHaveBeenCalled();
      await manager.beginTurn(session.id, 'ou_bob');
      await tools.send(token, { content: 'Bob is now executing' });
      expect(sendText).toHaveBeenCalledTimes(1);
    } finally { capabilities.close(); }
  });

  it('rechecks disabled live group policy when an owner answers a relay question', async () => {
    const initial = await save('cli_one', 'oc_one', { accessOverride: { mode: 'all_chat_members', principalIds: [] } });
    const session: Session = { id: 'relay-group', agentId: 'agent_one', cwd: dir, source: 'lark', sourceId: 'cli_one:oc_one:group:thread:om_root', state: 'thinking', runId: 'run', createdAt: time.toISOString(), updatedAt: time.toISOString() };
    await repos.sessions.save(session);
    const publish = vi.fn(async () => {});
    const runtime = { getSession: (id: string) => repos.sessions.get(id), subscribe: () => () => {}, publishSessionEvent: publish,
      captureSessionContinuation(id: string) {
        const initial = repos.execution.getSessionScope(id);
        return (owner?: { taskId?: string }) => {
          const current = repos.execution.getSessionScope(id);
          if (!initial || !current || current.runId !== initial.runId || current.archivedAt || ['stopped', 'failed'].includes(current.state)) return 'ended';
          return owner?.taskId ? 'unknown' : 'available';
        };
      }
    };
    const broker = new RelayAskBroker({ publish });
    const capabilities = new RelayCapabilityRegistry(repos.sessions, 'http://127.0.0.1', 'synthetic-secret');
    const app = await buildApp(runtime as any, {
      auth: { mode: 'token', localOnly: false, getToken: async () => 'owner' },
      relay: { runtime: runtime as any, broker, capabilities },
      executionPolicy: { authorize: async (_request, id, _boundary, action) => (await manager.authorizeSession(id, action, true))! },
    });
    const pending = broker.register({ sessionId: session.id, question: 'Proceed?' });
    await vi.waitFor(() => expect(broker.listPending()).toHaveLength(1));
    const id = broker.listPending()[0]!.id, headers = { authorization: 'Bearer owner' };
    const answer = () => app.inject({ method: 'POST', url: `/api/relay/sessions/${session.id}/asks/${id}/answer`, headers, payload: { answer: 'continue' } });
    try {
      expect((await app.inject({ method: 'GET', url: `/api/relay/sessions/${session.id}/asks`, headers })).statusCode).toBe(200);
      const disabled = await manager.save('cli_one', 'oc_one', { expectedRevision: initial.binding!.revision, patch: { accessOverride: { mode: 'disabled', principalIds: [] } } });
      expect((await answer()).statusCode).toBe(403);
      expect(broker.listPending()).toHaveLength(1);
      expect(publish.mock.calls).toHaveLength(1); // Only the question was published.
      await manager.save('cli_one', 'oc_one', { expectedRevision: disabled.binding!.revision, patch: { accessOverride: { mode: 'all_chat_members', principalIds: [] } } });
      expect((await answer()).statusCode).toBe(200);
      await expect(pending).resolves.toMatchObject({ status: 'answered', answer: 'continue' });
      expect(publish.mock.calls).toHaveLength(2);
    } finally { await app.close(); await pending; }
  });

  it('enforces new group restrictions on an existing legacy session and refreshes its policy', async () => {
    await save('cli_one', 'oc_one', { accessOverride: { mode: 'disabled', principalIds: [] } });
    const session: Session = { id: 'legacy', agentId: 'agent_one', cwd: dir, source: 'lark', sourceId: 'cli_one:oc_one:group:thread:om_root', state: 'thinking', runId: 'run', createdAt: time.toISOString(), updatedAt: time.toISOString() };
    await repos.sessions.save(session);
    expect((await manager.authorizeSession(session.id, 'turn.append', true))?.allowed).toBe(false);
    expect(await manager.riskPolicy(session.id, { enabled: true, authorized: true, pattern: 'rm' })).toMatchObject({ enabled: true, authorized: false, pattern: '.*' });
    const setRiskPolicy = vi.fn();
    const unmanaged = { ...session, id: 'unmanaged', sourceId: 'cli_two:oc_one:group:thread:om_legacy' };
    await repos.sessions.save(unmanaged);
    await manager.refreshPolicies({ listSessions: async () => [session, unmanaged], setRiskPolicy });
    expect(setRiskPolicy).toHaveBeenCalledTimes(1);
    expect(setRiskPolicy).toHaveBeenCalledWith(session.id, expect.objectContaining({ authorized: false }));
  });

  it('allows revocation with a deleted workspace and restores a revoked role with a new revision', async () => {
    const first = await save('cli_one', 'oc_one', { workspaceOverride: { mode: 'set', value: join(dir, 'one') } });
    const alice = (await manager.members('cli_one', 'oc_one')).members[0]!;
    const change = { kind: 'create', principalId: alice.principalId, role: 'can_operate', operateScope: 'group_runs', actionGates: { terminalWrite: false, highRisk: false, groupToolsSend: false } };
    const granted = await manager.save('cli_one', 'oc_one', { expectedRevision: first.binding!.revision, patch: {}, roleChanges: [change] });
    await rm(join(dir, 'one'), { recursive: true });
    time = new Date(time.getTime() + 2 * 60 * 60_000);
    const revoked = await manager.save('cli_one', 'oc_one', { expectedRevision: granted.binding!.revision, patch: {}, roleChanges: [{ kind: 'update', id: granted.roles[0]!.id, expectedRevision: granted.roles[0]!.revision, patch: { state: 'revoked' } }] });
    await manager.sync('cli_one');
    const restored = await manager.save('cli_one', 'oc_one', { expectedRevision: revoked.binding!.revision, patch: {}, roleChanges: [change] });
    expect(restored.roles[0]!.state).toBe('active');
    expect(restored.roles[0]!.revision).toBeGreaterThan(revoked.roles[0]!.revision);
    await repos.agents.delete('agent_one');
    time = new Date(time.getTime() + 2 * 60 * 60_000);
    const disabled = await manager.save('cli_one', 'oc_one', { expectedRevision: restored.binding!.revision, patch: { accessOverride: { mode: 'disabled', principalIds: [] } } });
    expect(disabled.binding!.accessOverride.mode).toBe('disabled');
  });

  it('revokes a role while the group evidence is stale even when the stored binding json uses a different key order', async () => {
    const first = await save('cli_one', 'oc_one');
    const alice = (await manager.members('cli_one', 'oc_one')).members[0]!;
    const granted = await manager.save('cli_one', 'oc_one', { expectedRevision: first.binding!.revision, patch: {},
      roleChanges: [{ kind: 'create', principalId: alice.principalId, role: 'can_operate', operateScope: 'group_runs', actionGates: { terminalWrite: false, highRisk: false, groupToolsSend: false } }] });
    // 库里那一行的键序由写它的那段代码决定（migration 是手写字面量），不跟着 schema 声明序走。
    // 这里把同一份取值按相反键序写回列里，锁住「逐字段等于现状」的判定不看键序。
    const reordered = Object.fromEntries(Object.entries(granted.binding!.presentationOverride).reverse());
    expect(JSON.stringify(reordered)).not.toBe(JSON.stringify(granted.binding!.presentationOverride));
    const rawDb = new Database(join(dir, 'state.sqlite'));
    try { rawDb.prepare('UPDATE group_bindings SET presentation_override_json = ? WHERE id = ?').run(JSON.stringify(reordered), granted.binding!.id); }
    finally { rawDb.close(); }
    // 证据过期 → 群身份不再 valid，撤销角色只能靠 revokingOnly 这个逃生口放行。
    time = new Date(time.getTime() + 2 * 60 * 60_000);
    // Web 保存时无条件带上 presentationOverride：取值与现状一致，仍必须走得进逃生口。
    const revoked = await manager.save('cli_one', 'oc_one', { expectedRevision: granted.binding!.revision, patch: { presentationOverride: granted.binding!.presentationOverride },
      roleChanges: [{ kind: 'update', id: granted.roles[0]!.id, expectedRevision: granted.roles[0]!.revision, patch: { state: 'revoked' } }] });
    expect(revoked.roles[0]!.state).toBe('revoked');
    // 取值真的不同时，逃生口必须关上：群身份已失效，这次保存不是纯撤销。
    time = new Date(time.getTime() + 2 * 60 * 60_000);
    await expect(manager.save('cli_one', 'oc_one', { expectedRevision: revoked.binding!.revision, patch: { presentationOverride: { ...granted.binding!.presentationOverride, silentProgress: { mode: 'set', value: true } } },
      roleChanges: [{ kind: 'update', id: revoked.roles[0]!.id, expectedRevision: revoked.roles[0]!.revision, patch: { state: 'revoked' } }] })).rejects.toMatchObject({ code: 'LARK_GROUP_VERIFY_REQUIRED' });
  });

  it('does not treat a quoted group message as continuation of a Bot-owned topic', async () => {
    await save();
    const config = (await readLarkConfig(repos.config, 'cli_one'))!;
    await repos.sessions.save({ id: 'chat', agentId: 'agent_one', cwd: dir, source: 'lark', sourceId: 'cli_one:oc_one:group:chat:oc_one', state: 'idle', runId: 'run', createdAt: time.toISOString(), updatedAt: time.toISOString() });
    expect(await manager.ownsTopic(config, { ...event, threadId: undefined, rootId: 'om_quote' }, 'chat:oc_one')).toBe(false);
  });

  it('retains old execution context while new topics use new defaults and explicit clear', async () => {
    await save();
    const config = await manager.resolved((await readLarkConfig(repos.config, 'cli_one'))!, 'oc_one');
    const existing: Session = { id: 'old', agentId: 'agent_two', cwd: join(dir, 'one'), model: 'old_model', state: 'idle', source: 'lark', sourceId: 'cli_one:oc_one:group:thread:om_root', permissionMode: 'full-trust', runId: 'run', createdAt: time.toISOString(), updatedAt: time.toISOString() };
    const start = vi.fn(async input => ({ ...existing, ...input, id: 'new' }));
    const runtime: any = { getSession: async () => existing, listSessions: async () => [existing], start, stop: vi.fn() };
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    expect((await resolveLarkSession(runtime, log, { tail: Promise.resolve() }, config, 'oc_one', 'group', 'thread:om_root', repos.channelMappings)).id).toBe('old');
    expect((await resolveLarkSession(runtime, log, { tail: Promise.resolve() }, config, 'oc_one', 'group', 'thread:other', repos.channelMappings)).id).toBe('new');
    expect(start.mock.calls[0]![0]).not.toHaveProperty('model');
    expect(runtime.stop).not.toHaveBeenCalled();
  });

  it('does not activate imported same-App configuration', async () => {
    await saveLarkConfig(repos.config, repos.agents, { appId: 'cli_import', appSecret: 'synthetic' });
    await repos.channelBots.create({ id: 'imported', externalAppId: 'cli_import', displayName: '导入', brand: 'feishu', channel: 'lark', state: 'staged' });
    await expect(manager.sync('cli_import')).rejects.toMatchObject({ code: 'LARK_IMPORTED_BOT_CONFLICT' });
    expect(await manager.owner('cli_import')).toBeUndefined();
  });

  it('authorizes high-risk approval against the current task requester rather than the session creator', async () => {
    const initial = await save();
    members.push('ou_charlie'); await manager.sync('cli_one');
    const groupMembers = (await manager.members('cli_one', 'oc_one')).members;
    const alice = groupMembers.find(member => member.openId === 'ou_alice')!;
    const bob = groupMembers.find(member => member.openId === 'ou_bob')!;
    const charlie = groupMembers.find(member => member.openId === 'ou_charlie')!;
    const configured = await manager.save('cli_one', 'oc_one', {
      expectedRevision: initial.binding!.revision, patch: {}, roleChanges: [
        { kind: 'create', principalId: alice.principalId, role: 'can_operate', operateScope: 'own_runs', actionGates: { terminalWrite: false, highRisk: true, groupToolsSend: false } },
        { kind: 'create', principalId: bob.principalId, role: 'can_operate', operateScope: 'own_runs', actionGates: { terminalWrite: false, highRisk: true, groupToolsSend: false } },
        { kind: 'create', principalId: charlie.principalId, role: 'can_talk', operateScope: 'none', actionGates: { terminalWrite: false, highRisk: false, groupToolsSend: false } }
      ]
    });
    const config = await manager.resolved((await readLarkConfig(repos.config, 'cli_one'))!, 'oc_one');
    const session: Session = { id: 'task-requester-owner', agentId: 'agent_one', cwd: dir, state: 'thinking', runId: 'run', createdAt: time.toISOString(), updatedAt: time.toISOString() };
    await manager.recordRun(session, config, event, 'thread:om_root');
    await manager.beginTurn(session.id, 'ou_alice');
    expect((await manager.authorizeSession(session.id, 'high_risk.execute'))?.allowed).toBe(true);
    await manager.beginTurn(session.id, 'ou_bob');
    expect((await manager.authorizeSession(session.id, 'high_risk.execute'))?.allowed).toBe(true);
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'high_risk.execute', session.id, { taskRequesterOpenId: 'ou_bob' }))?.allowed).toBe(false);
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_bob', 'task.view_result', session.id, { taskRequesterOpenId: 'ou_bob' }))?.allowed).toBe(true);
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_charlie', 'high_risk.execute', session.id, { taskRequesterOpenId: 'ou_charlie' }))?.allowed).toBe(false);
    members = members.filter(openId => openId !== 'ou_bob');
    expect((await manager.authorizeSession(session.id, 'high_risk.execute'))?.allowed).toBe(false);
    expect(configured.roles).toHaveLength(3);
  });

  it('atomically protects different App edits and rejects same-App stale edits across repository instances', async () => {
    const other = createRepositories(join(dir, 'state.sqlite'));
    try {
      await Promise.all([
        saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', expectedRevision: 1, workspace: join(dir, 'one') }),
        saveLarkConfig(other.config, other.agents, { originalAppId: 'cli_two', expectedRevision: 1, workspace: join(dir, 'two') })
      ]);
      expect((await readLarkConfig(repos.config, 'cli_one'))!.workspace).toBe(join(dir, 'one'));
      expect((await readLarkConfig(repos.config, 'cli_two'))!.workspace).toBe(join(dir, 'two'));
      await expect(saveLarkConfig(other.config, other.agents, { originalAppId: 'cli_one', expectedRevision: 1, workspace: dir })).rejects.toMatchObject({ statusCode: 409 });
      await Promise.all([deleteLarkConfig(other.config, 'cli_two'), saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', expectedRevision: 2, name: 'updated' })]);
      expect(await readLarkConfig(repos.config, 'cli_two')).toBeUndefined();
      expect((await readLarkConfig(repos.config, 'cli_one'))!.name).toBe('updated');
    } finally { other.close(); }
  });

  it('marks absent groups as not_member when full pagination succeeds and restores them to member when they reappear', async () => {
    const owner = (await manager.owner('cli_one'))!;
    const beforeTwo = await repos.remoteChatFacts.getByNaturalKey(owner.channelBotId, 'oc_two');
    expect(beforeTwo?.membershipState).toBe('member');

    // 本次同步完整拉取，但 oc_two 缺席（只有 oc_one）
    listChats.mockResolvedValueOnce({ items: [{ chatId: 'oc_one', name: '项目群', external: false }], hasMore: false });
    await manager.sync('cli_one');

    const markedAbsent = await repos.remoteChatFacts.getByNaturalKey(owner.channelBotId, 'oc_two');
    expect(markedAbsent?.membershipState).toBe('not_member');
    expect(markedAbsent?.revision).toBeGreaterThan(beforeTwo!.revision);
    const retainedOne = await repos.remoteChatFacts.getByNaturalKey(owner.channelBotId, 'oc_one');
    expect(retainedOne?.membershipState).toBe('member');

    const { groups } = await manager.groups();
    const groupTwo = groups.find(g => g.chatId === 'oc_two')!;
    const botEntryTwo = groupTwo.bots.find(b => b.appId === 'cli_one')!;
    expect(botEntryTwo.membership).toBe('not_member');
    expect(botEntryTwo.applied).toBe(false);

    // oc_two 重新出现后，恢复为 member
    listChats.mockResolvedValueOnce({
      items: [
        { chatId: 'oc_one', name: '项目群', external: false },
        { chatId: 'oc_two', name: '值班群', external: false }
      ],
      hasMore: false
    });
    await manager.sync('cli_one');

    const restoredTwo = await repos.remoteChatFacts.getByNaturalKey(owner.channelBotId, 'oc_two');
    expect(restoredTwo?.membershipState).toBe('member');
    expect(restoredTwo?.revision).toBeGreaterThan(markedAbsent!.revision);
  });

  it('does not alter membership states when pagination is incomplete or throws an error', async () => {
    const owner = (await manager.owner('cli_one'))!;
    const factOneBefore = await repos.remoteChatFacts.getByNaturalKey(owner.channelBotId, 'oc_one');
    const factTwoBefore = await repos.remoteChatFacts.getByNaturalKey(owner.channelBotId, 'oc_two');
    expect(factOneBefore?.membershipState).toBe('member');
    expect(factTwoBefore?.membershipState).toBe('member');

    // 1. 出错时：抛错，成员状态与 revision 保持不变
    listChats.mockRejectedValueOnce(new Error('Lark API timeout'));
    await expect(manager.sync('cli_one')).rejects.toThrow('Lark API timeout');

    expect(await repos.remoteChatFacts.getByNaturalKey(owner.channelBotId, 'oc_one')).toEqual(factOneBefore);
    expect(await repos.remoteChatFacts.getByNaturalKey(owner.channelBotId, 'oc_two')).toEqual(factTwoBefore);

    // 2. 分页不完整时：即使缺席 oc_two，也不改变任何成员状态
    listChats.mockResolvedValueOnce({ items: [{ chatId: 'oc_one', name: '项目群', external: false }], hasMore: true });
    await expect(manager.sync('cli_one')).rejects.toMatchObject({ code: 'LARK_PAGINATION_INCOMPLETE' });

    expect(await repos.remoteChatFacts.getByNaturalKey(owner.channelBotId, 'oc_one')).toEqual(factOneBefore);
    expect(await repos.remoteChatFacts.getByNaturalKey(owner.channelBotId, 'oc_two')).toEqual(factTwoBefore);

    // 3. 触发上限时：超过最大页数上限，也不改变任何成员状态
    let pageCount = 0;
    listChats.mockImplementation(async () => ({
      items: [{ chatId: 'oc_one', name: '项目群', external: false }],
      hasMore: true,
      pageToken: 'token_' + (++pageCount)
    }));
    await expect(manager.sync('cli_one')).rejects.toMatchObject({ code: 'LARK_PAGINATION_LIMIT' });

    expect(await repos.remoteChatFacts.getByNaturalKey(owner.channelBotId, 'oc_one')).toEqual(factOneBefore);
    expect(await repos.remoteChatFacts.getByNaturalKey(owner.channelBotId, 'oc_two')).toEqual(factTwoBefore);
  });

  it('uses ByCreateTimeAsc during sync so an active chat promoted between pages is not misidentified as not_member', async () => {
    const owner = (await manager.owner('cli_one'))!;
    const initialChats = Array.from({ length: 150 }, (_, i) => ({
      chatId: `oc_g${String(i + 1).padStart(3, '0')}`,
      name: `群 ${i + 1}`,
      external: false
    }));
    listChats.mockResolvedValueOnce({ items: initialChats, hasMore: false });
    await manager.sync('cli_one');

    const before = await repos.remoteChatFacts.getByNaturalKey(owner.channelBotId, 'oc_g101');
    expect(before?.membershipState).toBe('member');

    let order = initialChats.map(c => c.chatId);
    let requestedSortType: string | undefined;

    listChats.mockImplementation(async (pageToken?: string, sortType?: string) => {
      requestedSortType = sortType;
      const start = pageToken ? Number(pageToken) : 0;
      if (sortType === 'ByCreateTimeAsc') {
        const items = initialChats.slice(start, start + 100);
        const next = start + 100;
        return { items, hasMore: next < 150, ...(next < 150 ? { pageToken: String(next) } : {}) };
      }

      // 默认/旧的 ByActiveTimeDesc 排序：第 1 页拉取后，oc_g101 活跃时间前移到第 1 位
      const page = order.slice(start, start + 100).map(id => ({ chatId: id, name: id, external: false }));
      if (!pageToken) {
        order = ['oc_g101', ...order.filter(id => id !== 'oc_g101')];
      }
      const next = start + 100;
      return { items: page, hasMore: next < 150, ...(next < 150 ? { pageToken: String(next) } : {}) };
    });

    await manager.sync('cli_one');

    expect(requestedSortType).toBe('ByCreateTimeAsc');
    const after = await repos.remoteChatFacts.getByNaturalKey(owner.channelBotId, 'oc_g101');
    expect(after?.membershipState).toBe('member');
  });
});
