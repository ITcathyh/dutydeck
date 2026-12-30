import { afterEach, expect, it, vi } from 'vitest';
import '../../../../../tests/support/wait-for-defaults.js';
import { RelayCapabilityRegistry } from '@dutydeck/relay';
import { approvalRuleSchema, pluginManifestSchema, type ApprovalRule } from '@dutydeck/shared';
import { TurnAuthority } from '../../agent-host/turn-authority.js';
import { chatFactsKey, foreignUserKey, groupFactTtlMs } from '../../bots/group-facts.js';
import { PluginBindings } from '../../plugins/bindings.js';
import { PluginBusinessToolRegistry } from '../../plugins/business-tools.js';
import { PluginToolGrants } from '../../plugins/tool-grants.js';
import { TaskPluginToolIdentity } from '../../plugins/tool-identity.js';
import { PluginToolLedger } from '../../plugins/tool-ledger.js';
import { PluginBusinessToolService } from '../../plugins/tool-service.js';
import { RoleBoundaries } from '../../policy/role-boundary.js';
import { sessionBoundary } from '../../policy/host-boundary.js';
import { readRiskApproval, riskApprovalKey } from '../coordinator/risk-approvals.js';
import { atBot, colleagueHarness, message } from '../coordinator/colleague-input.test-helpers.js';
import { isGroupToolMember } from './group-tool-grant.js';

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function start(senderType = 'user', chatType = 'group', approvalRules: ApprovalRule[] = [], allowedBots = [{ openId: 'ou_peer', name: 'Peer' }]) {
  const h = await colleagueHarness({ config: { allowedBots, externalGroupAccess: 'allow', approvalRules } });
  cleanup.push(h.close);
  const { repos, runtime, config: { appId } } = h;
  const event = message('om_request', 'read ticket', senderType === 'user' ? 'ou_alice' : 'ou_peer', { ...atBot, senderType, chatType });
  const facts = (external?: boolean, age = 0) => repos.config.set(chatFactsKey(appId, event.chatId), JSON.stringify({ external, observedAt: new Date(Date.now() - age).toISOString() }));
  await facts(false);
  await h.coordinator().receive(event, h.config);
  await h.running('read ticket');
  const task = (await h.task('read ticket'))!;
  await vi.waitFor(async () => expect((await h.inbox(event.messageId))?.taskId).toBe(task.id));
  const relay = new RelayCapabilityRegistry(repos.sessions, 'http://localhost', 'test-relay');
  const turns = new TurnAuthority(repos.sessions, 'http://localhost', 'test-turn');
  cleanup.push(() => turns.close());
  const auth = new TaskPluginToolIdentity(repos, relay, turns, runtime);
  const credentialsFor = (t: typeof task) => [relay.tokenFor(t.sessionId), turns.workbenchTurnToken(t.sessionId, t.id, t.currentAttemptId!)] as const;
  const credentials = credentialsFor(task);
  const identity = (await auth.resolve(...credentials)).identity;
  const bindings = new PluginBindings(h.config.workspace!, () => undefined);
  const manifest = pluginManifestSchema.parse({ name: 'tickets', apiVersion: 1, skills: 'skills' });
  const bind = (chatId?: string, enabled = true, expectedRevision = 0) => bindings.save({ plugin: 'tickets', botAppId: appId, chatId, enabled, config: {}, secrets: {}, skills: [], expectedRevision }, manifest);
  const binding = bind();
  const registry = new PluginBusinessToolRegistry();
  const execute = vi.fn(async () => ({ found: true }));
  registry.register('tickets', 'global', '1', 'query', { name: 'get', description: 'Get', version: '1', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, resource: () => 'T1', execute });
  const groups = { authorize: async () => undefined, isMember: vi.fn(async () => true) };
  const grants = new PluginToolGrants(repos.config, (actor, use) => isGroupToolMember(repos, groups, actor, use));
  const grant = { id: 'members', toolId: 'tickets/get', bindingId: binding.id, actor: { kind: 'lark_group_members', appId }, effects: ['read'], operations: ['invoke'], resources: ['T1'] };
  await grants.set(grant);
  /** 把群成员授权换成用户授权。 */
  const grantUsers = async () => { await grants.revoke(grant.id); await grants.set({ ...grant, id: 'users', actor: { kind: 'lark_users', appId } }); };
  const check = vi.fn(async (): Promise<string | undefined> => undefined);
  const roleBoundaries = new RoleBoundaries({ store: repos.config, sessions: repos.sessions } as never);
  const service = new PluginBusinessToolService({ businessTools: registry, resolveBinding: async (plugin, scope) => bindings.resolve(plugin, scope, manifest) }, grants, new PluginToolLedger(repos.config), auth, 1000, undefined, approvalRules.length ? {
    check: async (current, call, turn) => {
      const boundary = await sessionBoundary({ ...repos, roleBoundaries, riskRequest: async (_, request) => {
        const result = await h.coordinator().requestRiskApproval(request);
        return 'decision' in result ? result : {};
      } }, { ...current, turn });
      const op = { kind: 'tool' as const, name: call.tool, text: call.input, cwd: '', target: call.target };
      return boundary && (boundary.denied(op) ?? await boundary.approve(op, call.callId, call.description));
    }
  } : { check });
  return { h, facts, identity, bind, grants, grant, grantUsers, execute, check, registry, groups, credentialsFor, credentials, service, list: async () => (await service.list(...credentials)).tools.map(tool => tool.id), call: () => service.call(grant.toolId, {}, 'call', ...credentials) };
}

async function approved(mode: 'group' | 'person' | 'query' | 'session' | 'auto' | 'users' | 'users_p2p') {
  const toolId = mode === 'query' ? 'tickets/get' : 'tickets/close';
  const rule = approvalRuleSchema.parse({ id: 'ticket', category: { id: 'ticket', name: '处理工单' }, tools: [toolId], approvers: { users: [{ openId: 'ou_carol', name: 'Carol' }] },
    ...(mode === 'auto' ? { onTimeout: 'approve', timeoutMinutes: 1 } : {}) });
  const fixture = await start('user', mode === 'users_p2p' ? 'p2p' : 'group', [rule]);
  const { h, grant, grants, service, identity, registry, credentials, credentialsFor } = fixture;
  const write = vi.fn(async () => ({ receipt: 'closed' }));
  const reconcile = vi.fn(async () => ({ status: 'succeeded' as const, receipt: 'confirmed' }));
  registry.register('tickets', 'global', '1', 'action', { name: 'close', description: 'Close', version: '1',
    inputSchema: { type: 'object', properties: { note: { type: 'string' } }, additionalProperties: false }, resource: () => 'T1', execute: write, reconcile });
  await grants.set({ ...grant, id: 'write', toolId: 'tickets/close', effects: ['write'], actor: mode === 'person' ? identity.actor : mode.startsWith('users') ? { kind: 'lark_users', appId: h.config.appId } : grant.actor });
  await expect(service.call(toolId, {}, 'first', ...credentials)).rejects.toMatchObject({ code: 'PLUGIN_TOOL_BOUNDARY_DENIED' });
  expect(write).not.toHaveBeenCalled();
  expect(fixture.execute).not.toHaveBeenCalled();
  if (mode !== 'auto') {
    const click = await h.coordinator().handleAction({ risk_request: identity.taskId, decision: mode === 'session' ? 'approve_session' : 'approve' }, 'ou_carol', { messageId: 'om_dm_ou_carol', chatId: 'oc_dm' });
    expect(click).toMatchObject({ type: 'info', content: expect.stringContaining('已批准') });
  }
  await h.finish(0);
  await vi.waitFor(() => expect(h.runtime.getAcceptedTask(identity.taskId)?.task.status).toBe('completed'));
  if (mode === 'auto') {
    const read = () => readRiskApproval(h.repos.config, h.config.appId, identity.taskId);
    vi.useFakeTimers({ toFake: ['Date'] }); cleanup.push(() => vi.useRealTimers());
    vi.setSystemTime((await read())!.expiresAt + 1);
    await h.coordinator().reconcile(h.config);
    expect((await read())?.decision).toMatchObject({ approved: true, actor: '' });
  }
  await h.coordinator().reconcile(h.config);
  const prompt = mode === 'auto' ? '按规则自动放行了这一次「处理工单」操作' : '批准了这一次「处理工单」操作';
  await h.running(prompt);
  const next = (await h.task(prompt))!;
  await vi.waitFor(async () => expect((await h.inbox('risk_approval_' + identity.taskId))?.taskId).toEqual(next.id));
  const resumed = credentialsFor(next);
  return { ...fixture, write, reconcile, resumed, invoke: (id = 'approved', input = {}) => service.call(toolId, input, id, ...resumed) };
}

it.each(['group', 'session', 'person', 'auto'] as const)('%s 授权经确认或到期自动放行后续跑，只执行获批的一次写入', async mode => {
  const { service, resumed, invoke, write, h, identity } = await approved(mode);
  expect((await service.list(...resumed)).tools.map(t => t.id)).toEqual(['tickets/close']);
  if (mode !== 'person') {
    await expect(service.call('tickets/get', {}, 'other', ...resumed)).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
    await expect(invoke('changed', { note: 'different' })).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
  }
  const result = await invoke();
  expect(result).toMatchObject({ status: 'succeeded' });
  expect(identity.rootMessageId).toBe('om_root');
  expect(write).toHaveBeenCalledWith({}, expect.objectContaining({ identity: expect.objectContaining({ rootMessageId: identity.rootMessageId }) }));
  expect(await invoke()).toEqual(result);
  if (mode !== 'person') {
    await expect(invoke('another')).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
    expect(h.service.callOpenApi.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1);
  }
  expect(write).toHaveBeenCalledOnce();
});

it('群成员在新一轮核对丢失的回执，必须仍有两项授权且原审批确实用于这一笔写入', async () => {
  const { h, identity, service, credentialsFor, grant, grants, groups, invoke, write, reconcile } = await approved('group');
  write.mockRejectedValueOnce(new Error('response lost'));
  const lost = await invoke();
  expect(lost).toMatchObject({ status: 'unknown' });
  if (!('actionId' in lost)) throw new Error('Missing action ID');
  const action = (await service.ledger.get(lost.actionId))!;
  await expect(invoke('another')).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
  await h.finish(1);
  await vi.waitFor(() => expect(h.runtime.getAcceptedTask(action.original.taskId)?.task.status).toBe('completed'));
  await h.coordinator().receive(message('om_follow', 'check ticket', 'ou_alice', atBot), h.config);
  await h.running('check ticket');
  const next = (await h.task('check ticket'))!;
  await vi.waitFor(async () => expect((await h.inbox('om_follow'))?.taskId).toBe(next.id));
  const check = () => service.reconcile(lost.actionId, ...credentialsFor(next));
  const denied = () => expect(check()).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
  const writeGrant = { ...grant, id: 'write', toolId: 'tickets/close', effects: ['write'] };
  await denied();
  await grants.set({ ...writeGrant, id: 'check', operations: ['reconcile'] });
  await grants.revoke('write');
  await denied();
  await grants.set(writeGrant);
  groups.isMember.mockResolvedValueOnce(false);
  await denied();
  const key = riskApprovalKey(h.config.appId, identity.taskId);
  const approval = (await readRiskApproval(h.repos.config, h.config.appId, identity.taskId))!;
  for (const patch of [{ startedAttempt: 'other' }, { category: { ...approval.category, consumed: undefined } },
    { category: { ...approval.category, consumed: { ...approval.category!.consumed, useId: 'another' } } }]) {
    await h.repos.config.set(key, JSON.stringify({ ...approval, ...patch }));
    await denied();
  }
  await h.repos.config.set(key, JSON.stringify(approval));
  vi.spyOn(service.ledger, 'get').mockResolvedValueOnce({ ...action, input: { note: 'different' } });
  await denied();
  expect(reconcile).not.toHaveBeenCalled();
  const result = await check();
  expect(result).toMatchObject({ status: 'succeeded', receipt: 'confirmed' });
  expect(await check()).toEqual(result);
  expect(reconcile).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledOnce();
});

it('群授权到期自动拒绝，不启动续跑或执行查询', async () => {
  const rule = approvalRuleSchema.parse({ id: 'ticket', category: { id: 'ticket', name: '查看工单' }, tools: ['tickets/get'],
    approvers: { users: [{ openId: 'ou_carol', name: 'Carol' }] }, onTimeout: 'reject', timeoutMinutes: 1 });
  const { h, identity, call, execute } = await start('user', 'group', [rule]);
  await expect(call()).rejects.toMatchObject({ code: 'PLUGIN_TOOL_BOUNDARY_DENIED' });
  const read = () => readRiskApproval(h.repos.config, h.config.appId, identity.taskId);
  vi.useFakeTimers({ toFake: ['Date'] }); cleanup.push(() => vi.useRealTimers());
  vi.setSystemTime((await read())!.expiresAt + 1);
  await h.coordinator().reconcile(h.config);
  expect((await read())?.status).toBe('expired');
  expect(await h.inbox('risk_approval_' + identity.taskId)).toBeUndefined();
  expect(execute).not.toHaveBeenCalled();
});

it('一次查询批准不可用相同调用编号再次读取', async () => {
  const { invoke, execute } = await approved('query');
  expect(await invoke()).toEqual({ output: { found: true } });
  await expect(invoke()).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
  expect(execute).toHaveBeenCalledOnce();
});

it.each(['group', 'auto'] as const)('%s 申请人离群后，已批准的续跑也不能执行', async mode => {
  const { invoke, groups, write } = await approved(mode);
  groups.isMember.mockResolvedValue(false);
  await expect(invoke()).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
  expect(write).not.toHaveBeenCalled();
});

it.each([['group', 'grant'], ['group', 'binding'], ['auto', 'grant']] as const)('%s 续跑核实成员时撤销 %s，写入不会发出', async (mode, changed) => {
  const { invoke, groups, grants, bind, write } = await approved(mode);
  groups.isMember.mockImplementationOnce(async () => {
    if (changed === 'grant') await grants.revoke('write');
    else bind(undefined, false, 1);
    return true;
  });
  await expect(invoke()).rejects.toMatchObject({ code: changed === 'grant' ? 'PLUGIN_TOOL_FORBIDDEN' : 'PLUGIN_BINDING_DISABLED' });
  expect(write).not.toHaveBeenCalled();
});

it('续跑核对原申请、任务和当前群，撤权、群变为外部或插件绑定停用后不执行', async () => {
  const { h, identity, facts, bind, grants, grant, invoke, write } = await approved('group');
  const key = riskApprovalKey(h.config.appId, identity.taskId);
  const original = (await readRiskApproval(h.repos.config, h.config.appId, identity.taskId))!;
  const denied = () => expect(invoke()).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
  for (const patch of [{ actorId: 'ou_other' }, { taskId: 'other' }, { continuationTaskId: 'other' }, { sessionId: 'other' },
    { event: { ...original.event, chatId: 'oc_other' } }, { decision: { approved: false } }, { status: 'expired' }]) {
    await h.repos.config.set(key, JSON.stringify({ ...original, ...patch }));
    await denied();
  }
  await h.repos.config.set(key, JSON.stringify(original));
  await facts(true);
  await denied();
  await facts(false);
  await grants.revoke('write');
  await denied();
  await grants.set({ ...grant, id: 'write', toolId: 'tickets/close', effects: ['write'] });
  bind(undefined, true, 1);
  await denied();
  bind(undefined, false, 2);
  await expect(invoke()).rejects.toMatchObject({ code: 'PLUGIN_BINDING_DISABLED' });
  expect(write).not.toHaveBeenCalled();
});

it('群成员可发现并执行默认绑定的工具，单群绑定遮住默认授权，单群停用不回退', async () => {
  const { list, call, identity, bind, grant, grants, check, execute } = await start();
  expect(await list()).toEqual([grant.toolId]);
  expect(await call()).toEqual({ output: { found: true } });
  expect(execute).toHaveBeenCalledWith({}, expect.objectContaining({
    identity: expect.objectContaining({ actor: expect.objectContaining({ id: 'ou_alice' }), chatId: 'oc_group', rootMessageId: 'om_root' })
  }));
  check.mockResolvedValueOnce('approval required');
  await expect(call()).rejects.toMatchObject({ code: 'PLUGIN_TOOL_BOUNDARY_DENIED' });
  const specific = bind(identity.chatId);
  expect(await list()).toEqual([]);
  await grants.set({ ...grant, id: 'specific', bindingId: specific.id });
  expect(await list()).toEqual([grant.toolId]);
  bind(identity.chatId, false, specific.revision);
  expect(await list()).toEqual([]);
  await expect(call()).rejects.toMatchObject({ code: 'PLUGIN_BINDING_DISABLED' });
  expect(execute).toHaveBeenCalledOnce();
});

it.each(['app', 'bot'])('白名单内的 %s 明确 @ 后可列出并调用，移出名单后同一轮立即失效', async sender => {
  const { h, grant, list, call, execute } = await start(sender);
  expect(await list()).toEqual([grant.toolId]);
  expect(await call()).toEqual({ output: { found: true } });
  await h.saveConfig({ allowedBots: [] });
  await expect(call()).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
  expect(await list()).toEqual([]);
  expect(execute).toHaveBeenCalledOnce();
});

it('名单为空时，普通机器人和仅凭同伴关系受信的机器人均不能使用群授权', async () => {
  const { h, list, call, execute } = await start('app', 'group', [], []);
  expect(await list()).toEqual([]);
  await expect(call()).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
  await h.saveConfig({ groupToolsEnabled: true, peerBotsAllowed: true });
  Object.assign(h.coordinator().parts.state, { peerBotAuthorized: async () => true });
  expect(await h.coordinator().trustsBotSender(h.config, 'oc_group', 'ou_peer')).toBe(true);
  expect(await list()).toEqual([]);
  await expect(call()).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
  expect(execute).not.toHaveBeenCalled();
});

it('查询期间移出机器人白名单，返回结果前复核', async () => {
  const { h, call, execute } = await start('app');
  execute.mockImplementationOnce(async () => { await h.saveConfig({ allowedBots: [] }); return { found: true }; });
  await expect(call()).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
  expect(execute).toHaveBeenCalledOnce();
});

it('审批续跑的原请求和续跑记录都必须来自真人，白名单机器人不能借用批准', async () => {
  const { h, identity, invoke, write } = await approved('group');
  await h.saveConfig({ allowedBots: [{ openId: 'ou_alice', name: 'Peer' }] });
  for (const id of ['om_request', 'risk_approval_' + identity.taskId]) {
    const record = (await h.inbox(id))!;
    const key = 'lark.inbox.' + h.config.appId + '.' + id;
    await h.repos.config.set(key, JSON.stringify({ ...record, event: { ...record.event, senderType: 'app', authorization: { strength: 'explicit', via: 'mention' } } }));
    await expect(invoke()).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
    await h.repos.config.set(key, JSON.stringify(record));
  }
  expect(write).not.toHaveBeenCalled();
});

it.each([['app', 'group'], ['bot', 'group'], ['user', 'p2p'], ['app', 'p2p']])('名单外或私聊的 %s 发起的 %s 轮次不获群授权，原按人授权照旧', async (sender, chat) => {
  const { grants, grant, identity, list, call, execute } = await start(sender, chat, [], chat === 'group' ? [{ openId: 'ou_other', name: 'Peer' }] : undefined);
  expect(await list()).toEqual([]);
  await expect(call()).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
  expect(execute).not.toHaveBeenCalled();
  await grants.set({ ...grant, actor: identity.actor });
  expect(await call()).toEqual({ output: { found: true } });
});

it.each(['user', 'app'])('%s 即使允许外部群响应，外部群、身份未知或过期的群也不匹配，执行后复核', async sender => {
  const { list, call, facts, execute } = await start(sender);
  for (const [external, age] of [[true, 0], [undefined, 0], [false, groupFactTtlMs + 1]] as const) {
    await facts(external, age);
    expect(await list()).toEqual([]);
    await expect(call()).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
  }
  await facts(false);
  execute.mockImplementationOnce(async () => { await facts(true); return { found: true }; });
  await expect(call()).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
  expect(execute).toHaveBeenCalledOnce();
});

it('在审批期间或执行中撤销，分别拦住执行和结果', async () => {
  const { grants, grant, check, execute, call, list } = await start();
  check.mockImplementationOnce(async () => { await grants.revoke(grant.id); return undefined; });
  await expect(call()).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
  expect(execute).not.toHaveBeenCalled();
  await grants.set(grant);
  execute.mockImplementationOnce(async () => { await grants.revoke(grant.id); return { found: true }; });
  await expect(call()).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
  expect(execute).toHaveBeenCalledOnce();
  expect(await list()).toEqual([]);
});

it.each(['user', 'app'])('%s 只认本轮、同群、同一发送者的原始入站，不采信代发、其他来源或不完整的记录', async sender => {
  const { h, list, grant } = await start(sender);
  const record = (await h.inbox('om_request'))!;
  const put = (patch: object) => h.repos.config.set('lark.inbox.' + h.config.appId + '.om_request', JSON.stringify({ ...record, ...patch }));
  expect(await list()).toEqual([grant.toolId]);
  for (const patch of [{ taskId: 'other' }, { sessionId: 'other' }, { appId: 'other' }, { receiptOrder: undefined }, { turn: record.turn! + 1 },
    { originalEvent: { ...record.event, senderType: sender === 'app' ? 'user' : 'app' } }, { originalEvent: { ...record.event, chatId: 'oc_other' } },
    ...(sender === 'app' ? [{ event: { ...record.event, authorization: { strength: 'explicit', via: 'topic_followup' } } }] : []),
    ...[{ authorization: { strength: 'inferred', via: 'group_rule' } }, { authorization: undefined },
      { chatType: 'p2p' }, { chatId: 'oc_other' }, { messageId: 'om_other' },
      { senderType: undefined }, { senderOpenId: 'ou_other' }, { scenario: {} }].map(change => ({ event: { ...record.event, ...change } }))]) {
    await put(patch);
    expect(await list(), JSON.stringify(patch)).toEqual([]);
  }
});

it.each(['p2p', 'group'])('用户授权在 %s 放行真人自己的请求，撤销立即失效', async chat => {
  const { grants, grant, grantUsers, list, call, execute } = await start('user', chat);
  await grantUsers();
  expect(await list()).toEqual([grant.toolId]);
  expect(await call()).toEqual({ output: { found: true } });
  await grants.revoke('users');
  expect(await list()).toEqual([]);
  await expect(call()).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
  expect(execute).toHaveBeenCalledOnce();
});

it.each([['app', 'group'], ['bot', 'group'], ['app', 'p2p']])('用户授权不接受机器人：%s 在 %s 发起，即使在白名单内', async (sender, chat) => {
  const { grantUsers, list, call } = await start(sender, chat);
  await grantUsers();
  expect(await list()).toEqual([]);
  await expect(call()).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
});

it('用户授权不接受外部群、身份未知或过期的群、其他应用，以及私聊中其他租户的人', async () => {
  const { grantUsers, grants, grant, facts, list, call } = await start();
  await grantUsers();
  for (const [external, age] of [[true, 0], [undefined, 0], [false, groupFactTtlMs + 1]] as const) {
    await facts(external, age);
    expect(await list()).toEqual([]);
    await expect(call()).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
  }
  await facts(false);
  expect(await list()).toEqual([grant.toolId]);
  await grants.set({ ...grant, id: 'users', actor: { kind: 'lark_users', appId: 'cli_other' } });
  expect(await list()).toEqual([]);

  const dm = await start('user', 'p2p');
  await dm.grantUsers();
  expect(await dm.list()).toEqual([grant.toolId]);
  await dm.h.repos.config.set(foreignUserKey(dm.h.config.appId, 'ou_alice'), new Date().toISOString());
  expect(await dm.list()).toEqual([]);
});

it.each(['p2p', 'group'])('用户授权在 %s 只认本人的原始请求，不接受定时任务、群规则触发、代发或对不上的记录', async chat => {
  const { h, identity, grantUsers, grants, grant, list } = await start('user', chat);
  await grantUsers();
  const permits = () => grants.permits(identity, grant.toolId, grant.bindingId, 'read', 'invoke', 'T1');
  const accepted = h.repos.execution.getAcceptedTask(identity.taskId)!;
  const read = vi.spyOn(h.repos.execution, 'getAcceptedTask');
  for (const patch of [{ namespace: 'schedule' }, { namespace: 'automation' }, { key: 'ci-webhook:1' }]) {
    read.mockReturnValue({ ...accepted, request: { ...accepted.request!, ...patch } });
    expect(await permits(), JSON.stringify(patch)).toBe(false);
  }
  read.mockRestore();
  const record = (await h.inbox('om_request'))!;
  const put = (value: object) => h.repos.config.set('lark.inbox.' + h.config.appId + '.om_request', JSON.stringify(value));
  const otherChat = chat === 'p2p' ? 'group' : 'p2p';
  for (const patch of [{ taskId: 'other' }, { sessionId: 'other' }, { receiptOrder: undefined }, { recalledAt: new Date().toISOString() },
    { originalEvent: { ...record.event, senderOpenId: 'ou_other' } }, { originalEvent: { ...record.event, chatType: otherChat } },
    ...[{ authorization: { strength: 'inferred', via: 'group_rule' } }, { chatType: otherChat }, { chatId: 'oc_other' },
      { senderOpenId: 'ou_other' }, { scenario: {} }].map(change => ({ event: { ...record.event, ...change } }))]) {
    await put({ ...record, ...patch });
    expect(await permits(), JSON.stringify(patch)).toBe(false);
  }
  await put(record);
  expect(await list()).toEqual([grant.toolId]);
});

it.each(['users', 'users_p2p'] as const)('%s 授权在审批续跑中只放行获批的那一次写入，撤销后不执行', async mode => {
  const { grants, invoke, write } = await approved(mode);
  await expect(invoke('changed', { note: 'different' })).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
  expect(await invoke()).toMatchObject({ status: 'succeeded' });
  await expect(invoke('another')).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
  await grants.revoke('write');
  await expect(invoke()).rejects.toMatchObject({ code: 'PLUGIN_TOOL_FORBIDDEN' });
  expect(write).toHaveBeenCalledOnce();
});
