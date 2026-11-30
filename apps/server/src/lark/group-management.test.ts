import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../../tests/support/fast-wait-for.js';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { liveLarkSecretKey } from '@dutydeck/secret-provider';
import Database from 'better-sqlite3';
import { agentConfigSchema, type RepositoryBundle, type Session } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';
import { RelayAskBroker, RelayCapabilityRegistry } from '@dutydeck/relay';
import { migrateLarkSecrets } from '../migrate-lark-secrets.js';
import { buildApp } from '../app.js';
import { LarkGroupManager, type ManagedGroupBot } from './group-management.js';
import { LarkAgentToolCapabilityRegistry, LarkAgentToolsService } from './agent-tools.js';
import { LarkLongConnectionListenerPool } from './listener.js';
import { deleteLarkConfig, readLarkConfigs, readLarkConfig, saveLarkConfig } from './config.js';
import { resolveLarkSession } from './session-resolver.js';
import type { LarkMessageEvent } from './listener.js';

describe('live group configuration', () => {
  let dir: string;
  let repos: RepositoryBundle;
  let manager: LarkGroupManager;
  let time: Date;
  let members: string[];
  let listChats: ReturnType<typeof vi.fn>;
  const event: LarkMessageEvent = { messageId: 'om_start', chatId: 'oc_one', chatType: 'group', threadId: 'omt_one', rootId: 'om_root', messageType: 'text', content: '{"text":"hi"}', mentions: [], senderOpenId: 'ou_alice' };
  const save = (appId = 'cli_one', chatId = 'oc_one', patch = {}) => manager.save(appId, chatId, { expectedRevision: 0, patch });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dutydeck-group-management-'));
    await mkdir(join(dir, 'one')); await mkdir(join(dir, 'two'));
    repos = createRepositories(join(dir, 'state.sqlite'));
    time = new Date('2026-09-07T00:00:00.000Z'); members = ['ou_alice', 'ou_bob'];
    for (const id of ['agent_one', 'agent_two']) await repos.agents.save(agentConfigSchema.parse({ id, name: id, command: process.execPath, cwd: dir, protocol: 'pipe' }));
    for (const appId of ['cli_one', 'cli_two']) await saveLarkConfig(repos.config, repos.agents, { appId, appSecret: `synthetic_${appId}`, defaultAgentId: 'agent_one', workspace: dir, fullTrustConfirmed: true, groupToolsEnabled: true, groupToolsAllowSend: true });
    listChats = vi.fn(async () => ({ items: [{ chatId: 'oc_one', name: '项目群', external: false }, { chatId: 'oc_two', name: '值班群', external: false }], hasMore: false }));
    manager = new LarkGroupManager(repos, { now: () => time, client: config => ({
      getBotInfo: async () => ({ appName: config.appId, openId: `ou_bot_${config.appId}` }),
      checkApplicationIdentity: async () => ({ verified: true, reportedAppId: config.appId, tenantKey: 'synthetic-tenant' }),
      listChats,
      listChatMembers: async () => ({ items: members.map(openId => ({ memberId: openId, openId, name: openId, memberType: 'user' })), hasMore: false, securityLimited: false }),
      getUserEmails: async () => []
    }) as any });
    await manager.sync('cli_one'); await manager.sync('cli_two');
  });
  afterEach(async () => { repos?.close(); await rm(dir, { recursive: true, force: true }); });

  // 本文件仅有的两处 vi.waitFor 分别等待群发现 mock 被调用与 RelayAskBroker 登记，都跨真实 manager/app 管线。
  // vi.waitFor 默认 1000ms 上限在共享高负载下会误判，统一默认 10s：条件成立即返回，显式 timeout 优先。
  // 共享 harness 的 state.sqlite 被 3 处独立 new Database 连接、第二个 createRepositories 实例与
  // migrateLarkSecrets 按同一路径打开（只读计数/建触发器/裸改键序/跨实例 CAS），必须保留文件库，不能改 :memory:。
  const originalWaitFor = vi.waitFor.bind(vi);
  vi.waitFor = ((callback: Parameters<typeof vi.waitFor>[0], options?: Parameters<typeof vi.waitFor>[1]) =>
    originalWaitFor(callback, { timeout: 10_000, ...(typeof options === 'number' ? { timeout: options } : options) })) as typeof vi.waitFor;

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
        expect(bot).toEqual(expected.get(`${bot.appId}:${group.chatId}`));
        expect(bot.roles).toHaveLength(1);
        expect(bot.applied).toBe(true);
      }
    }
    expect(identity).toHaveBeenCalledTimes(2);
    expect(roles).toHaveBeenCalledTimes(2);
    expect(bots).toHaveBeenCalledTimes(2);
    expect(facts).toHaveBeenCalledTimes(4);
    expect(bindings).toHaveBeenCalledTimes(4);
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
    expect(facts).toHaveBeenCalledTimes(1002); expect(bindings).toHaveBeenCalledTimes(1002);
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
    listChats.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return { items: [{ chatId: 'oc_new', name: '新群', external: false }], hasMore: false };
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
    listChats.mockRejectedValueOnce(new Error('identity refresh unavailable'));
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create'))?.allowed).toBe(false);
    listChats.mockRejectedValueOnce(new Error('strict identity refresh unavailable'));
    await expect(manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create', undefined, { propagateRefreshErrors: true })).rejects.toThrow('strict identity refresh unavailable');
    const expired = (await readLarkConfig(repos.config, 'cli_one'))!;
    listChats.mockRejectedValueOnce(new Error('strict resolved refresh unavailable'));
    await expect(manager.resolved(expired, 'oc_one', false, true)).rejects.toThrow('strict resolved refresh unavailable');
    await manager.sync('cli_one');
    members = ['ou_bob'];
    expect((await manager.authorize('cli_one', 'oc_one', 'ou_alice', 'task.create', undefined, { propagateRefreshErrors: true }))?.allowed).toBe(false);
    members = ['ou_alice'];
    await saveLarkConfig(repos.config, repos.agents, { originalAppId: 'cli_one', appSecret: 'rotated-synthetic' });
    listChats.mockRejectedValueOnce(new Error('credential refresh unavailable'));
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
