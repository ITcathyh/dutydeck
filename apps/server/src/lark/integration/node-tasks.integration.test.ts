// 从飞书把任务派给其他机器：真实的协调器、群管理、派活队列、隧道和远端放行，只有飞书客户端和远端机器本机的服务是桩。
import { leakedRaw, rawFailure } from '../../platform/group-reason.test-helpers.js';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import { executionTaskId } from '@dutydeck/storage/helpers';
import { agentConfigSchema, permissionOperation, RuntimeError, type NodeCapability, type PolicyAction, type StoredLarkConfig, type TaskStatus } from '@dutydeck/shared';
import { larkBotsConfigKey } from '../../bots/config.js';
import { NodeChatTasks, type NodeChatTask } from '../../nodes/chat-tasks.js';
import { NodeDispatchQueue } from '../../nodes/dispatches.js';
import { NodeGate } from '../../nodes/gate.js';
import { NodeHub } from '../../nodes/hub.js';
import { NodeLink } from '../../nodes/link.js';
import { nodeLinkFile, readNodeLink, writeNodeLink } from '../../nodes/link-file.js';
import { createKeyPair, dispatchRequestSchema, nodeProtocol, parseJoinCode } from '../../nodes/protocol.js';
import { NodeRegistry } from '../../nodes/registry.js';
import { LarkServiceError } from '../api/client.js';
import { buildLarkCard } from '../cards/layout.js';
import { TestLarkCoordinator } from '../coordinator/test-fixture.js';
import { LarkGroupManager } from '../groups/management.js';
import { setTopicMute } from '../session/topic-mute.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { personalCapNotice, UsageLedger } from '../../usage/ledger.js';
import { createNodeChatChannel } from './node-tasks.js';

const appId = 'cli_node', log = { info: () => {}, warn: () => {}, error: () => {} };
const cleanups: Array<() => unknown> = [];
let root: string, code: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'dd-node-chat-')));
  code = join(root, 'home', 'code');
  for (const name of ['app', 'site']) mkdirSync(join(code, name), { recursive: true });
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  rmSync(root, { recursive: true, force: true });
});
const wait = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 8_000, interval: 20 });

/** 远端机器本机的服务：按 Dutydeck 接口的形状回答，内容由用例控制。 */
async function remoteService(token: string) {
  const state = { sessions: [] as any[], tasks: [] as Array<{ id: string; sessionId: string; key: string; prompt: string; status: TaskStatus }>, events: [] as any[], asks: [] as any[], calls: [] as Array<{ method: string; url: string; body: any }>,
    fail: undefined as undefined | ((method: string, url: string) => 'drop' | undefined) };
  const server: Server = createServer(async (request, response) => {
    // 端口可能刚被别的测试释放。只有本节点发出的请求才属于这次协议检查。
    if (request.headers.authorization !== `Bearer ${token}`) { response.writeHead(401).end(); return; }
    let body = '';
    for await (const chunk of request) body += chunk;
    const url = request.url!, method = request.method!, input = body ? JSON.parse(body) : undefined;
    state.calls.push({ method, url, body: input });
    const send = (value: unknown, status = 200) => {
      if (state.fail?.(method, url) === 'drop') { response.destroy(); return; }
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    };
    const refuse = (errorCode: string, message: string, status = 409) => send({ error: { code: errorCode, message } }, status);
    if (url === '/api/agents') return send([{ id: 'codex', name: 'Codex', protocol: 'acp', permissionMode: 'ask' }]);
    if (url === '/api/sessions' && method === 'POST') { const session = { id: `ses_${state.sessions.length + 1}`, agentId: input.agentId, state: 'idle', cwd: input.cwd, permissionMode: 'ask' }; state.sessions.push(session); return send(session); }
    const [, sessionId, rest = ''] = /^\/api\/(?:relay\/)?sessions\/([^/?]+)([^?]*)/.exec(url) ?? [];
    const session = state.sessions.find(item => item.id === sessionId);
    if (!session) return refuse('SESSION_NOT_FOUND', 'missing', 404);
    const running = state.tasks.find(task => task.sessionId === sessionId && task.status === 'running');
    if (rest === '/send') {
      let task = state.tasks.find(item => item.sessionId === sessionId && item.key === input.idempotencyKey);
      if (!task) state.tasks.push(task = { id: `task_${state.tasks.length + 1}`, sessionId: sessionId!, key: input.idempotencyKey, prompt: input.prompt, status: running ? 'queued' : 'running' });
      return send({ accepted: true, task }, 202);
    }
    if (rest === '/tasks') return send(state.tasks.filter(task => task.sessionId === sessionId));
    if (rest === '/events') return send(state.events.filter(event => event.sessionId === sessionId));
    if (rest === '/asks') return send({ asks: state.asks });
    if (rest === '/interrupt') { if (!running || input.taskId && input.taskId !== running.id) return refuse('TASK_NOT_ACTIVE', 'not active'); running.status = 'interrupted'; return send({ interrupted: true, state: 'interrupted' }); }
    if (rest.startsWith('/queue/')) { state.tasks.find(task => task.id === rest.slice(7))!.status = 'cancelled'; return send({ ok: true }); }
    if (rest.startsWith('/permissions/')) {
      const pending = state.events.filter(event => event.type === 'permission_request' && event.data.id === rest.slice(13)).at(-1);
      if (pending?.data.status !== 'pending') return refuse('PERMISSION_NOT_FOUND', 'gone', 404);
      event(sessionId!, 'permission_request', { ...pending.data, status: input.approved ? 'approved' : 'rejected' }, pending.taskId);
      session.state = 'thinking';
      return send({ ok: true });
    }
    const ask = /^\/asks\/([^/]+)\/answer$/.exec(rest)?.[1];
    if (ask) { if (!state.asks.some(item => item.id === ask)) return refuse('RELAY_ASK_SETTLED', 'gone'); state.asks = []; return send({ ok: true }); }
    return send(session);
  });
  const event = (sessionId: string, type: string, data: unknown, taskId?: string) => { state.events.push({ id: `e${state.events.length}`, sequence: state.events.length + 1, sessionId, type, data, timestamp: new Date().toISOString(), ...(taskId ? { taskId } : {}) }); };
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  return Object.assign(state, {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, event,
    finish(answer: string, status: TaskStatus = 'completed') {
      const task = state.tasks.find(item => item.status === 'running')!;
      event(task.sessionId, 'text', { role: 'user', taskId: task.id, text: task.prompt });
      event(task.sessionId, status === 'failed' ? 'error' : 'text', status === 'failed' ? { message: answer } : { role: 'assistant', text: answer });
      event(task.sessionId, 'completed', { stopReason: 'end_turn' });
      event(task.sessionId, 'task', { task: { id: task.id, status } }, task.id);
      task.status = status;
    },
    askPermission({ kind = 'execute', ...input }: Record<string, unknown>, id = 'perm_1') {
      const task = state.tasks.find(item => item.status === 'running')!;
      state.sessions.find(item => item.id === task.sessionId).state = 'waiting_for_permission';
      event(task.sessionId, 'permission_request', { id, title: '运行命令', status: 'pending', operation: permissionOperation('acp_tool_call', kind, input, []) }, task.id);
    }
  });
}

interface Options { chatType?: 'group' | 'p2p'; external?: boolean; managed?: { role?: boolean; highRisk?: boolean }; bot?: Partial<StoredLarkConfig>; noticeDelayMs?: number; offlineGraceMs?: number }
async function world(options: Options = {}) {
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  cleanups.push(() => repos.close());
  const config = { appId, appSecret: 'synthetic', name: 'Bot', workspace: code, defaultAgentId: 'local', permissionMode: 'ask', listening: true, fullTrustConfirmed: true, preInjectPrompt: '', groupToolsEnabled: false, groupToolsAllowSend: false,
    webBaseUrl: 'https://dutydeck.example.com', allowedUsers: [{ openId: 'ou_admin', name: 'Admin' }], allowedEmails: [], allowedBots: [], peerBotsAllowed: false, highRiskAllowedUsers: [], highRiskAllowedEmails: [], riskControlMode: 'off', groupCardMention: true, ...options.bot } as unknown as StoredLarkConfig;
  await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));
  await repos.agents.save(agentConfigSchema.parse({ id: 'local', name: 'Local', command: process.execPath, cwd: code, protocol: 'pipe' }));

  let next = 0;
  const cards = new Map<string, any>();
  const post = async (input: any) => { const messageId = `om_card_${++next}`; cards.set(messageId, input); return { messageId }; };
  const service = {
    send: vi.fn(post), reply: vi.fn(post), update: vi.fn(async (input: any) => { cards.set(input.messageId, input); return { messageId: input.messageId }; }), sendText: vi.fn(post), replyText: vi.fn(post),
    addReaction: vi.fn(async (messageId: string) => ({ messageId, reactionId: 'r' })), deleteReaction: vi.fn(async () => {}), getUserEmails: vi.fn(async () => [] as string[]),
    getChatPreflightInfo: vi.fn(async () => ({ chatMode: 'topic', name: '值班群', ...(options.external === undefined ? { external: false } : { external: options.external }) })),
    listChatMembers: vi.fn(async () => ({ items: ['ou_admin', 'ou_member'].map(openId => ({ memberId: openId, openId, name: openId, memberType: 'user' })), hasMore: false, securityLimited: false })),
    getBotInfo: vi.fn(async () => ({ appName: 'Bot', openId: 'ou_bot' })), checkApplicationIdentity: vi.fn(async () => ({ verified: true, reportedAppId: appId, tenantKey: 'tenant' })),
    listChats: vi.fn(async () => ({ items: [{ chatId: 'oc_team', name: '值班群', chatMode: 'topic', external: false }], hasMore: false }))
  };
  const groups = new LarkGroupManager(repos, { client: () => service as any });
  if (options.managed) {
    await groups.sync(appId);
    await groups.save(appId, 'oc_team', { expectedRevision: 0, patch: { accessOverride: { mode: 'all_chat_members', principalIds: [] } } });
    if (options.managed.role) {
      const principalId = (await groups.resolveGroupPrincipal(appId, 'oc_team', 'ou_admin'))!;
      const [bot] = await repos.channelBots.list();
      await repos.roleAssignments.create({ id: 'admin', channelBotId: bot!.id, principalId, role: 'admin', operateScope: 'none', actionGates: { terminalWrite: false, highRisk: options.managed.highRisk === true, groupToolsSend: false } });
    }
  }
  const usage = { refusal: vi.fn(async (): Promise<string | undefined> => undefined) };

  const registry = await NodeRegistry.load(repos.config);
  const main = { hub: undefined as unknown as NodeHub, dispatches: undefined as unknown as NodeDispatchQueue, chat: undefined as unknown as NodeChatTasks, coordinator: undefined as unknown as TestLarkCoordinator };
  const runtime = { listSessions: vi.fn(async () => []), getSession: vi.fn(async () => undefined), getTasks: vi.fn(async () => []), listAgents: vi.fn(async () => []), start: vi.fn(async () => { throw new Error('local start'); }), send: vi.fn(async () => {}), interrupt: vi.fn(), subscribe: () => () => {}, getEvents: async () => [], onTaskRetry: () => () => {} };
  /** 启动（或重启）主服务一侧；数据都从同一个库里读。 */
  const boot = async () => {
    main.hub = new NodeHub(registry, log, { syncIntervalMs: 40, syncTimeoutMs: 1_500, dispatchTimeoutMs: 3_000 });
    main.dispatches = await NodeDispatchQueue.load(repos.config, registry, main.hub, log);
    main.chat = await NodeChatTasks.load({ config: repos.config, registry, hub: main.hub, dispatches: main.dispatches, log,
      channel: createNodeChatChannel({ repositories: repos, groups, client: () => service as any, usage }), timing: { tickMs: 30, offlineGraceMs: options.offlineGraceMs ?? 60, replyWithinMs: 1_000, retryMinMs: 20, retryMaxMs: 100, noticeDelayMs: options.noticeDelayMs ?? 60 } });
    main.coordinator = new TestLarkCoordinator(runtime as any, service as any, log as any, Math.random, 'ou_bot', undefined, repos.channelMappings, async () => 'topic', undefined, groups, { store: repos.config, nodeTasks: main.chat } as any);
    await main.coordinator.initializeWorkflows(config);
  };
  await boot();
  main.chat.start();
  const halt = async () => { main.coordinator.stop(); main.hub.close(); await main.chat.close(); };
  cleanups.push(() => halt());
  const upgrades = createServer().on('upgrade', (request, socket, head) => main.hub.handleUpgrade(request, socket as Socket, head));
  await new Promise<void>(resolve => upgrades.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => { upgrades.closeAllConnections(); upgrades.close(); });
  const url = `http://127.0.0.1:${(upgrades.address() as AddressInfo).port}`;

  const join_ = async (name: string, allow: NodeCapability[] = ['tasks', 'approvals'], version = '1.0.0') => {
    const token = randomUUID();
    const service_ = await remoteService(token), keys = createKeyPair(), directory = mkdtempSync(join(root, 'node-'));
    const node = await registry.redeem({ secret: parseJoinCode((await registry.createJoinCode(name)).code)!.secret, publicKey: keys.publicKey, name }, () => false);
    const file = nodeLinkFile(join(directory, 'dutydeck.db')), values = new Map<string, string>();
    writeNodeLink(file, { version: 1, url, nodeId: node.id, name, privateKey: keys.privateKey, mainPublicKey: registry.identity.publicKey, allowInsecure: false, directories: [code], allow });
    const link: NodeLink = new NodeLink({ file, installationId: `installation-${name}-00000000`, log, timing: { fileCheckMs: 30, retryMinMs: 20, retryMaxMs: 60, silenceMs: 3_000 } }, () => gate);
    const gate = new NodeGate({ policy: () => link.policy(), linkId: () => link.id(), version, config: { get: async key => values.get(key), set: async (key, value) => { values.set(key, value); } }, localUrl: () => service_.url, localToken: async () => token,
      sessions: { getAcceptedTaskByKey: () => undefined, getSession: async id => service_.sessions.find(item => item.id === id), listSessions: async () => service_.sessions } });
    link.start();
    cleanups.push(() => link.stop());
    const online = () => wait(() => expect(main.hub.summaries().find(item => item.id === node.id)).toMatchObject({ online: true, info: { version } }));
    await online();
    const cut = async () => { link.stop(); await wait(() => expect(main.hub.isOnline(node.id)).toBe(false)); };
    return Object.assign(service_, { id: node.id, link, file, cut, restore: async () => { link.start(); await online(); } });
  };
  const chatType = options.chatType ?? 'group', chatId = chatType === 'group' ? 'oc_team' : 'oc_direct';
  const say = async (messageId: string, text: string, patch: Partial<LarkMessageEvent> = {}) => {
    await main.coordinator.handle({ messageId, chatId, chatType, threadId: 'omt_topic', rootId: 'om_root', senderOpenId: 'ou_admin', senderType: 'user', messageType: 'text', createTime: String(Date.now()), content: JSON.stringify({ text }),
      mentions: [{ key: '@_user_1', name: 'Bot', openId: 'ou_bot' }], ...patch } as LarkMessageEvent, config);
  };
  const tasks = () => main.chat.list();
  const only = (): NodeChatTask => { expect(tasks()).toHaveLength(1); return tasks()[0]!; };
  /** 卡片真正发出去的内容。 */
  const card = (task = tasks().at(-1)!) => JSON.stringify(buildLarkCard(cards.get(task.card.messageId!)));
  const values = (task = tasks().at(-1)!) => {
    const found: any[] = [];
    const visit = (value: any) => { if (value && typeof value === 'object') { if (value.behaviors?.[0]?.value) found.push(value.behaviors[0].value); Object.values(value).forEach(visit); } };
    visit(buildLarkCard(cards.get(task.card.messageId!)));
    return found;
  };
  const click = async (action: string, extra: Record<string, unknown> = {}, openId = 'ou_admin', task = tasks().at(-1)!) => {
    const value = await wait(() => { const found = values(task).find(item => item.dutydeck_node === action); expect(found, `卡片上有「${action}」按钮`).toBeDefined(); return found; });
    return main.coordinator.handleAction({ ...value, ...extra }, openId, { messageId: task.card.messageId!, chatId });
  };
  const replies = () => [...service.reply.mock.calls, ...service.send.mock.calls].map(([input]) => input).filter(input => String(input.idempotencyKey).startsWith('cmd_'));
  const lastReply = () => JSON.stringify(replies().at(-1) ?? {});
  return { repos, config, service, groups, usage, registry, main, runtime, boot, halt, join: join_, say, tasks, only, card, values, click, replies, lastReply, cards, chatId };
}
type World = Awaited<ReturnType<typeof world>>;
/** 停下主服务，把库里的任务记录改成很久以前的样子再启动。 */
const reboot = async (w: World, change: (task: any) => void) => {
  await w.halt();
  const stored = JSON.parse((await w.repos.config.get('nodes.chat_tasks'))!);
  stored.tasks.forEach(change);
  await w.repos.config.set('nodes.chat_tasks', JSON.stringify(stored));
  await w.boot();
  w.main.chat.start();
};
const ago = (hours: number) => new Date(Date.now() - hours * 60 * 60_000).toISOString();
const taskCards = (w: World) => [...w.service.reply.mock.calls, ...w.service.send.mock.calls].filter(([input]) => String(input.idempotencyKey).startsWith('chat-'));
/** 另发的提醒，每次发送尝试算一条。 */
const notices = (w: World) => [...w.service.replyText.mock.calls, ...w.service.sendText.mock.calls].map(([input]) => input).filter(input => String(input.idempotencyKey).startsWith('chat-'));
const quiet = () => new Promise(resolve => setTimeout(resolve, 300));
const setBot = (w: World, patch: Partial<StoredLarkConfig>) => w.repos.config.set(larkBotsConfigKey, JSON.stringify([{ ...w.config, ...patch }]));
/** 覆盖此刻、一小时后才结束的免打扰时段。 */
const quietNow = () => { const at = (offset: number) => { const date = new Date(Date.now() + offset * 60_000); return [date.getHours(), date.getMinutes()].map(part => String(part).padStart(2, '0')).join(':'); }; return `${at(-60)}-${at(60)}`; };
const running = (w: World, task?: NodeChatTask) => wait(() => expect(w.tasks().find(item => item.id === (task ?? w.tasks().at(-1)!).id)).toMatchObject({ state: 'accepted', taskStatus: 'running' }));
const start = async (options?: Options, allow?: NodeCapability[]) => {
  const w = await world(options), laptop = await w.join('laptop', allow);
  await w.say('om_1', '/node laptop --cwd app -- 修复失败的测试');
  await running(w);
  return { w, laptop };
};

describe('选机器派活', () => {
  it('不写参数时在卡片上选机器、目录和 Agent，填好任务后只派一次，完成后附上回答和会话链接', async () => {
    const w = await world(), laptop = await w.join('laptop'), viewer = await w.join('viewer', []);
    await w.say('om_1', '/node');
    expect(w.card()).toContain('在线');
    expect(w.card()).toContain('没有开放新建任务');
    expect(w.values().filter(value => value.dutydeck_node === 'pick').map(value => value.node)).toEqual([laptop.id]);
    expect(await w.click('pick', { node: viewer.id })).toMatchObject({ type: 'warning', content: expect.stringContaining('没有开放') });
    expect(await w.click('pick')).toMatchObject({ type: 'success' });
    await wait(() => expect(w.values().some(value => value.dutydeck_node === 'submit')).toBe(true));
    // 目录列到开放目录的下一层；群里不出现完整路径。
    expect(w.only().options!.directories).toEqual([code, join(code, 'app'), join(code, 'site')]);
    expect(w.card()).not.toContain(code);
    expect(await w.click('submit', { form_value: { directory: '1', agent: '0' } })).toMatchObject({ type: 'warning', content: expect.stringContaining('填写') });
    const form = { form_value: { directory: '1', agent: '0', prompt: '修复失败的测试' } };
    const results = await Promise.all([w.click('submit', form), w.click('submit', form), w.click('submit', form)]);
    expect(results.map(result => result.type).sort()).toEqual(['info', 'info', 'success']);
    await running(w);
    expect(laptop.tasks).toMatchObject([{ prompt: '修复失败的测试' }]);
    expect(laptop.sessions).toMatchObject([{ cwd: join(code, 'app') }]);
    await wait(() => expect(w.card()).toContain('执行中'));
    laptop.finish('测试已修复，全部通过。');
    await wait(() => expect(w.card()).toContain('测试已修复，全部通过。'));
    expect(w.card()).toContain(`https://dutydeck.example.com/instances/${laptop.id}/sessions/ses_1`);
    expect(taskCards(w)).toHaveLength(1);
    expect(w.card()).not.toContain(code);
    expect(w.runtime.start).not.toHaveBeenCalled();
  });

  it('同一条消息重复送达、并发送达都只派一次，卡片也只有一张', async () => {
    const w = await world(), laptop = await w.join('laptop');
    const text = '/node laptop --cwd app -- 修复失败的测试';
    await Promise.all([w.say('om_1', text), w.say('om_1', text)]);
    await running(w);
    // 绕过入站去重直接再来一次，靠派活编号挡住。
    const { place, requesterId } = w.only();
    await w.main.chat.open({ place, requesterId, nodeId: laptop.id, cwd: 'app', prompt: '修复失败的测试' });
    expect(w.tasks()).toHaveLength(1);
    expect(laptop.tasks).toHaveLength(1);
    expect(taskCards(w)).toHaveLength(1);
  });

  it('机器名写错、参数不认识时说明原因，不把整句当成任务派出去', async () => {
    const w = await world(), laptop = await w.join('laptop');
    await w.say('om_1', '/node labtop -- 修复失败的测试');
    expect(w.lastReply()).toContain('没有找到机器「labtop」');
    await w.say('om_2', '/node laptop --force -- 修复');
    expect(w.lastReply()).toContain('不认识');
    expect(w.tasks()).toEqual([]);
    expect(laptop.tasks).toEqual([]);
  });

  it('离线时默认不派；选择等它上线后排队，上线后自动开始，期间能取消', async () => {
    const w = await world(), laptop = await w.join('laptop');
    await laptop.cut();
    await w.say('om_1', `/node laptop --cwd ${code}/app -- 第一项`);
    expect(w.lastReply()).toContain('现在离线，没有派活');
    expect(w.tasks()).toEqual([]);
    await w.say('om_2', `/node laptop --cwd ${code}/app --wait -- 第二项`);
    await w.say('om_3', `/node laptop --cwd ${code}/app --wait -- 第三项`);
    const [second, third] = w.tasks();
    await wait(() => expect(w.card(second)).toContain('上线后自动开始，不会改派'));
    expect(await w.click('cancel', {}, 'ou_admin', third)).toMatchObject({ type: 'success' });
    await laptop.restore();
    await running(w, second);
    expect(laptop.tasks.map(task => task.prompt)).toEqual(['第二项']);
    await wait(() => expect(w.card(third)).toContain('已取消'));
  });

  it('卡片没有送达就不派活；明确被拒收时说明没有派', async () => {
    const w = await world(), laptop = await w.join('laptop');
    const send = w.service.reply.getMockImplementation()!;
    w.service.reply.mockImplementation(async input => { if (String(input.idempotencyKey).startsWith('chat-')) throw new LarkServiceError('LARK_OPENAPI_ERROR', 'rejected', 502, { upstreamCode: 200570, upstreamHttpStatus: 400 }); return send(input); });
    await w.say('om_1', '/node laptop --cwd app -- 第一项');
    expect(w.lastReply()).toContain('没有派活');
    // 结果不明时用同一个编号重发，确认送达后才派。
    let attempts = 0;
    w.service.reply.mockImplementation(async input => { if (String(input.idempotencyKey).startsWith('chat-') && ++attempts < 3) { expect(laptop.tasks).toEqual([]); throw new Error('timeout'); } return send(input); });
    await w.say('om_2', '/node laptop --cwd app -- 第二项');
    await running(w);
    expect(laptop.tasks.map(task => task.prompt)).toEqual(['第二项']);
    expect(new Set(w.service.reply.mock.calls.filter(([input]) => input.idempotencyKey === w.tasks().at(-1)!.id).map(([input]) => input.idempotencyKey)).size).toBe(1);
  });
});

describe('卡片上的表单', () => {
  it('还停在上一台机器的表单不能把任务派给后来选的机器；提交后卡片补上最新选项', async () => {
    const w = await world(), laptop = await w.join('laptop'), desktop = await w.join('desktop');
    await w.say('om_1', '/node -- 修复失败的测试');
    await w.click('pick', { node: laptop.id });
    const old = await wait(() => { const value = w.values().find(item => item.dutydeck_node === 'submit'); expect(value).toBeDefined(); return value; });
    const task = w.only(), source = { messageId: task.card.messageId!, chatId: w.chatId }, update = w.service.update.getMockImplementation()!;
    // 另一位管理员改选了 desktop，但卡片没更新成功，大家看到的还是 laptop 的表单。
    w.service.update.mockImplementation(async () => { throw new Error('timeout'); });
    await w.main.coordinator.handleAction({ dutydeck_node: 'pick', task: task.id, node: desktop.id }, 'ou_admin', source);
    const submit = () => w.main.coordinator.handleAction({ ...old, form_value: { directory: '1', agent: '0' } }, 'ou_admin', source);
    expect(await submit()).toMatchObject({ type: 'warning', content: expect.stringContaining('没有派活') });
    w.service.update.mockImplementation(update);
    await wait(() => expect(w.card()).toContain('desktop'));
    // 又选回同一台机器：选项可能已经变了，旧表单同样不算数。
    await w.main.coordinator.handleAction({ dutydeck_node: 'pick', task: task.id, node: laptop.id }, 'ou_admin', source);
    expect(await submit()).toMatchObject({ type: 'warning' });
    expect(w.only().state).toBe('choosing');
    await wait(() => expect(w.values().find(item => item.dutydeck_node === 'submit')?.node).toBe(laptop.id));
    expect(await w.click('submit', { form_value: { directory: '1', agent: '0' } })).toMatchObject({ type: 'success' });
    await running(w);
    expect(desktop.tasks).toEqual([]);
    expect(laptop.tasks).toHaveLength(1);
  });

  it('更新失败的表单会自己补上，不用等人再点一次', async () => {
    const w = await world(), laptop = await w.join('laptop'), update = w.service.update.getMockImplementation()!;
    await w.say('om_1', '/node -- 任务');
    let failures = 0;
    w.service.update.mockImplementation(async input => { if (++failures < 3) throw new Error('timeout'); return update(input); });
    await w.click('pick', { node: laptop.id });
    await wait(() => expect(w.values().some(value => value.dutydeck_node === 'submit')).toBe(true));
  });

  it('选了离线的机器就能直接排队；它上线后表单跟着更新', async () => {
    const w = await world({ offlineGraceMs: 60_000 }), laptop = await w.join('laptop');
    await laptop.cut();
    await w.say('om_1', '/node -- 任务');
    await w.click('pick', { node: laptop.id });
    await wait(() => expect(w.card()).toContain('等它上线后开始'));
    await laptop.restore();
    await wait(() => expect(w.card()).toContain('派过去'));
    await laptop.cut();
    // 刚断开时先不动表单，免得清掉正在填的内容；这时提交会说明原因，并换成能排队的表单。
    expect(await w.click('submit', { form_value: { directory: '0', agent: '0' } })).toMatchObject({ type: 'warning', content: expect.stringContaining('刚刚断开') });
    await wait(() => expect(w.card()).toContain('等它上线后开始'));
    expect(await w.click('submit', { form_value: { directory: '0', agent: '0' } })).toMatchObject({ type: 'success' });
    await laptop.restore();
    await running(w);
    expect(laptop.tasks).toHaveLength(1);
  });

  it('没人填的卡片到期就清理，不用等别的任务写入；卡片被撤回后不再尝试更新', async () => {
    const w = await world(), laptop = await w.join('laptop');
    await w.say('om_1', '/node -- 任务');
    w.service.update.mockImplementation(async () => { throw new LarkServiceError('LARK_OPENAPI_ERROR', 'withdrawn', 502, { upstreamCode: 230011, upstreamHttpStatus: 400 }); });
    await w.click('pick', { node: laptop.id });
    await quiet();
    expect(w.service.update).toHaveBeenCalledTimes(1);
    await reboot(w, () => {});
    await quiet();
    expect(w.service.update).toHaveBeenCalledTimes(1);
    await reboot(w, task => { task.updatedAt = ago(25); });
    await wait(() => expect(w.tasks()).toEqual([]));
  });

  it('目录太长时说明没有派活，不会一直重试', async () => {
    const w = await world(), laptop = await w.join('laptop');
    await w.say('om_1', `/node laptop --cwd /${'a'.repeat(4096)} -- 任务`);
    await wait(() => expect(w.card()).toContain('没有派成'));
    expect(w.card()).toContain('工作目录');
    expect(w.main.dispatches.list()).toEqual([]);
    expect(laptop.tasks).toEqual([]);
  });
});

describe('谁能用、在哪里能用', () => {
  it('群成员发命令被拒绝并说明原因；点管理员的卡片同样被拒绝', async () => {
    const w = await world({ managed: { role: true } }), laptop = await w.join('laptop');
    await w.say('om_1', '/node laptop --cwd app -- 清理目录', { senderOpenId: 'ou_member' });
    expect(w.lastReply()).toContain('只有机器人管理员');
    expect(w.lastReply()).toContain('高危操作名单');
    expect(w.tasks()).toEqual([]);
    await w.say('om_2', '/node laptop --cwd app -- 清理目录');
    await running(w);
    expect(await w.click('stop', {}, 'ou_member')).toMatchObject({ type: 'warning', content: expect.stringContaining('只有机器人管理员') });
    expect(laptop.tasks).toMatchObject([{ status: 'running' }]);
  });

  it('点按钮时重新核对：管理员角色被收回后，原来的卡片不能再操作', async () => {
    const w = await world({ managed: { role: true, highRisk: true } }), laptop = await w.join('laptop');
    await w.say('om_1', '/node laptop --cwd app -- 任务');
    await running(w);
    laptop.askPermission({ command: 'pnpm test' });
    await wait(() => expect(w.card()).toContain('pnpm test'));
    const role = (await w.repos.roleAssignments.get('admin'))!;
    await w.repos.roleAssignments.update(role.id, { expectedRevision: role.revision, state: 'revoked' });
    for (const action of ['approve', 'reject', 'stop']) expect(await w.click(action)).toMatchObject({ type: 'warning', content: expect.stringContaining('只有机器人管理员') });
    expect(laptop.calls.filter(call => /permissions|interrupt/.test(call.url))).toEqual([]);
  });

  it('管理员没有本群高危操作权限时不能批准，仍能拒绝', async () => {
    const w = await world({ managed: { role: true } }), laptop = await w.join('laptop');
    await w.say('om_1', '/node laptop --cwd app -- 任务');
    await running(w);
    laptop.askPermission({ command: 'pnpm test' });
    await wait(() => expect(w.card()).toContain('pnpm test'));
    expect(await w.click('approve')).toMatchObject({ type: 'warning', content: expect.stringContaining('高危操作权限') });
    expect(await w.click('reject')).toMatchObject({ type: 'success' });
    expect(laptop.calls.filter(call => call.url.includes('/permissions/')).map(call => call.body.approved)).toEqual([false]);
  });

  it('没有接入群管理、白名单为空的机器人没有管理员，谁都不能用', async () => {
    const w = await world({ bot: { allowedUsers: [] } });
    await w.join('laptop');
    await w.say('om_1', '/node');
    expect(w.lastReply()).toContain('只有机器人管理员');
  });

  it.each([['默认不服务外部群', {}, '外部群'], ['机器人开放了外部群', { externalGroupAccess: 'allow' as const }, '外部群里不能把任务派给其他机器']])('外部群里不提供：%s', async (_name, bot, reason) => {
    const w = await world({ external: true, bot }), laptop = await w.join('laptop');
    await w.say('om_1', '/node laptop --cwd app -- 任务');
    expect(w.tasks()).toEqual([]);
    expect(laptop.tasks).toEqual([]);
    if (bot.externalGroupAccess) expect(w.lastReply()).toContain(reason);
    const place = { appId, chatId: w.chatId, chatType: 'group', scopeId: 's', messageId: 'om_x' };
    expect(await w.main.chat.refusal(place, 'ou_admin')).toContain('外部群');
  });

  it('群变成外部群后，旧卡片上的按钮也不能用', async () => {
    const { w, laptop } = await start({ bot: { externalGroupAccess: 'allow' } });
    await w.repos.config.set(`lark.chat-facts.${appId}.${w.chatId}`, JSON.stringify({ external: true, observedAt: new Date().toISOString() }));
    expect(await w.click('stop')).toMatchObject({ type: 'warning', content: expect.stringContaining('外部群') });
    expect(laptop.tasks).toMatchObject([{ status: 'running' }]);
  });

  it('本月用量已满时不派活', async () => {
    const w = await world(), laptop = await w.join('laptop');
    w.usage.refusal.mockResolvedValue('本月用量已满。');
    await w.say('om_1', '/node laptop --cwd app -- 任务');
    expect(w.lastReply()).toContain('本月用量已满');
    expect(laptop.tasks).toEqual([]);
  });

  it.each([['p2p', '你在本机器人本月任务次数已达上限 1 次'], ['group', personalCapNotice]] as const)('个人次数用满后在 %s 里派活：私聊直接说明用量，群里只说达到个人上限', async (chatType, expected) => {
    const w = await world({ chatType }), laptop = await w.join('laptop');
    const ledger = new UsageLedger({ repositories: w.repos, notify: async () => {} });
    await ledger.setCap({ scope: 'user', appId, actorId: 'ou_admin', monthlyTasks: 1 });
    await ledger.admitWorkItem({ id: 'ses_1', source: 'lark', sourceId: `${appId}:oc_any:p2p` } as any, 'used', { kind: 'channel', appId, id: 'ou_admin' });
    w.usage.refusal.mockImplementation((...args: any[]) => (ledger.refusal as any)(...args));
    await w.say('om_1', '/node laptop --cwd app -- 任务');
    expect(w.lastReply()).toContain(expected);
    expect(laptop.tasks).toEqual([]);
  });

  it('只认原来那张卡：换了消息、群或机器人的点击都无效', async () => {
    const { w, laptop } = await start(), task = w.only();
    const stop = await wait(() => { const value = w.values().find(item => item.dutydeck_node === 'stop'); expect(value).toBeDefined(); return value; });
    for (const source of [{ messageId: 'om_other', chatId: w.chatId }, { messageId: task.card.messageId!, chatId: 'oc_other' }, {}]) expect(await w.main.coordinator.handleAction(stop, 'ou_admin', source)).toMatchObject({ type: 'warning', content: expect.stringContaining('已失效') });
    expect(laptop.tasks).toMatchObject([{ status: 'running' }]);
    expect(await w.main.chat.act('cli_other', { action: 'stop', taskId: task.id }, 'ou_admin', { messageId: task.card.messageId })).toMatchObject({ content: expect.stringContaining('已失效') });
  });

  it('私聊里显示完整目录，群里只显示最后一级', async () => {
    const direct = await start({ chatType: 'p2p' });
    expect(direct.w.card()).toContain(join(code, 'app'));
    const group = await start();
    expect(group.w.card()).toContain('**目录**：app');
    expect(group.w.card()).not.toContain(code);
  });
});

describe('等待处理和停止', () => {
  it('写明在等什么；批准经隧道生效，并发点击只提交一次', async () => {
    const { w, laptop } = await start();
    laptop.askPermission({ command: 'pnpm test', cwd: join(code, 'app') });
    await wait(() => expect(w.card()).toContain('等待审批'));
    expect(w.card()).toContain('命令（已脱敏）：pnpm test');
    expect(w.card()).toContain('目录：…/app');
    const results = await Promise.all([w.click('approve'), w.click('approve'), w.click('reject')]);
    // 谁先到不固定；只有一次生效，而且提交的就是提示成功的那一个。
    const won = results.flatMap((result, index) => result.type === 'success' ? [index] : []);
    expect(won).toHaveLength(1);
    expect(laptop.calls.filter(call => call.url.includes('/permissions/')).map(call => call.body)).toEqual([{ approved: won[0] !== 2, client: 'lark' }]);
    await wait(() => expect(w.card()).toContain('执行中'));
  });

  it('批准和拒绝都按点的那个提交', async () => {
    const { w, laptop } = await start();
    laptop.askPermission({ command: 'pnpm test' });
    expect(await w.click('approve')).toMatchObject({ type: 'success' });
    laptop.askPermission({ command: 'pnpm lint' }, 'perm_2');
    await wait(() => expect(w.card()).toContain('pnpm lint'));
    expect(await w.click('reject')).toMatchObject({ type: 'success' });
    expect(laptop.calls.filter(call => call.url.includes('/permissions/')).map(call => [call.url.split('/').at(-1), call.body.approved])).toEqual([['perm_1', true], ['perm_2', false]]);
  });

  it('那台机器没有开放 approvals 时只给链接并说明原因，伪造的点击也不会放行', async () => {
    const { w, laptop } = await start({}, ['tasks']);
    laptop.askPermission({ command: 'pnpm test' });
    await wait(() => expect(w.card()).toContain('没有允许主服务处理审批'));
    expect(w.values().map(value => value.dutydeck_node)).not.toContain('approve');
    expect(w.card()).toContain('打开会话');
    const task = w.only();
    expect(await w.main.coordinator.handleAction({ dutydeck_node: 'approve', task: task.id, wait_id: 'perm_1' }, 'ou_admin', { messageId: task.card.messageId!, chatId: w.chatId })).toMatchObject({ type: 'warning' });
    expect(laptop.events.at(-1).data.status).toBe('pending');
  });

  it('没有完整展示的操作不能批准：涉及已知目录之外的文件，或执行端没给全内容', async () => {
    const { w, laptop } = await start();
    laptop.askPermission({ kind: 'edit', path: '/etc/private/settings.conf' });
    await wait(() => expect(w.card()).toContain('群里不显示完整路径'));
    expect(w.card()).not.toContain('/etc/private');
    expect(w.values().map(value => value.dutydeck_node)).toEqual(expect.not.arrayContaining(['approve']));
    const task = w.only(), source = { messageId: task.card.messageId!, chatId: w.chatId };
    expect(await w.main.coordinator.handleAction({ dutydeck_node: 'approve', task: task.id, wait_id: 'perm_1' }, 'ou_admin', source)).toMatchObject({ type: 'warning', content: expect.stringContaining('没有完整展示') });
    expect(laptop.calls.some(call => call.url.includes('/permissions/'))).toBe(false);
  });

  it('单选提问给按钮；文字回答、多选只给链接', async () => {
    const { w, laptop } = await start();
    laptop.asks = [{ id: 'ask_1', question: '用哪个方案？', questionBody: '两种都能通过测试。', choices: [{ label: '方案 A', value: 'a', description: '改动最少' }, { label: '方案 B', value: 'b' }] }];
    await wait(() => expect(w.card()).toContain('用哪个方案？'));
    expect(w.card()).toContain('两种都能通过测试。');
    expect(w.card()).toContain('方案 A：改动最少');
    expect(w.card()).toContain('等待回答');
    expect(await w.click('answer', { choice: '7' })).toMatchObject({ type: 'error' });
    expect(await w.click('answer', { choice: '1' })).toMatchObject({ type: 'success' });
    expect(laptop.calls.filter(call => call.url.endsWith('/answer')).map(call => call.body.answer)).toEqual(['b']);
    for (const ask of [{ id: 'ask_2', question: '叫什么名字？' }, { id: 'ask_3', question: '选几个？', multiple: true, choices: [{ label: 'A' }, { label: 'B' }] }]) {
      laptop.asks = [ask];
      await wait(() => expect(w.card()).toContain(ask.question));
      expect(w.values().map(value => value.dutydeck_node)).not.toContain('answer');
      expect(w.card()).toContain('请打开会话处理');
    }
  });

  it('停止只针对这一轮，以那台机器的记录为准', async () => {
    const { w, laptop } = await start();
    expect(await w.click('stop')).toMatchObject({ type: 'success', content: expect.stringContaining('以那台机器的回执为准') });
    expect(laptop.calls.filter(call => call.url.endsWith('/interrupt')).map(call => call.body.taskId)).toEqual(['task_1']);
    await wait(() => expect(w.card()).toContain('那台机器确认任务已经停止'));
  });

  it('停止请求没有得到回应时明说不确定，不自动重试', async () => {
    const { w, laptop } = await start();
    laptop.fail = (_method, url) => url.endsWith('/interrupt') ? 'drop' : undefined;
    expect(await w.click('stop')).toMatchObject({ type: 'warning', content: expect.stringContaining('不确定有没有生效') });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(laptop.calls.filter(call => call.url.endsWith('/interrupt'))).toHaveLength(1);
    await wait(() => expect(w.card()).toContain('那台机器确认任务已经停止'));
  });
});

describe('断线、重启和移除', () => {
  it('执行中断线显示状态未知，不改派、不重发；重连后取回结果', async () => {
    const { w, laptop } = await start();
    const other = await w.join('desktop');
    await laptop.cut();
    await wait(() => expect(w.card()).toContain('机器离线，状态未知'));
    expect(w.card()).toContain('状态未知');
    expect(w.values().map(value => value.dutydeck_node)).not.toContain('stop');
    laptop.finish('断线期间完成了。');
    await laptop.restore();
    await wait(() => expect(w.card()).toContain('断线期间完成了。'));
    expect(laptop.tasks).toHaveLength(1);
    expect(other.tasks).toEqual([]);
    expect(taskCards(w)).toHaveLength(1);
  });

  it('主服务重启后继续更新原卡片，不重发、不重派', async () => {
    const { w, laptop } = await start();
    await w.halt();
    laptop.finish('重启期间完成了。');
    await w.boot();
    w.main.chat.start();
    await wait(() => expect(w.card()).toContain('重启期间完成了。'));
    expect(taskCards(w)).toHaveLength(1);
    expect(laptop.tasks).toHaveLength(1);
    const updates = w.service.update.mock.calls.length;
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(w.service.update.mock.calls).toHaveLength(updates);
  });

  it('派活前后任何一步中断，重启后都接着走完，只执行一次，也不提示用户重发命令', async () => {
    const w = await world(), laptop = await w.join('laptop');
    // 卡片已经发出，还没交给派活队列时进程没了。
    vi.spyOn(w.main.dispatches, 'create').mockImplementation(() => new Promise(() => {}));
    void w.say('om_1', '/node laptop --cwd app -- 任务');
    await wait(() => expect(w.only().card.messageId).toBeDefined());
    w.main.coordinator.stop(); w.main.hub.close();
    const inbox = JSON.parse((await w.repos.config.get(`lark.inbox.${appId}.om_1`))!);
    expect(inbox.state).toBe('command');
    await w.repos.config.set(`lark.inbox.${appId}.om_1`, JSON.stringify({ ...inbox, boot: 'previous' }));
    const old = w.main.chat;
    (old as any).stopped = true; clearInterval((old as any).timer);
    await w.boot();
    w.main.chat.start();
    await running(w);
    expect(laptop.tasks).toHaveLength(1);
    expect(taskCards(w)).toHaveLength(1);
    expect(JSON.stringify([...w.service.replyText.mock.calls, ...w.replies()])).not.toContain('请重新发送');
  });

  it('没有监听飞书期间任务已经完成并归档，恢复后卡片直接显示结果，不停在排队', async () => {
    const w = await world(), laptop = await w.join('laptop');
    await laptop.cut();
    await w.say('om_1', `/node laptop --cwd ${code}/app --wait -- 任务`);
    await wait(() => expect(w.card()).toContain('上线后自动开始'));
    const { id } = w.only();
    await wait(() => expect(w.main.dispatches.get(id)).toMatchObject({ state: 'queued' }));
    // 只跑派活队列，不启动飞书一侧。
    await w.halt(); await w.boot();
    await laptop.restore();
    await wait(() => expect(w.main.dispatches.get(id)).toMatchObject({ taskStatus: 'running' }));
    laptop.finish('早就完成了。');
    await wait(() => expect(w.main.dispatches.get(id)).toMatchObject({ taskStatus: 'completed' }));
    await w.halt();
    const stored = JSON.parse((await w.repos.config.get('nodes.dispatches'))!);
    stored.dispatches[0].updatedAt = ago(31 * 24);
    await w.repos.config.set('nodes.dispatches', JSON.stringify(stored));
    await w.boot();
    await w.main.dispatches.create(laptop.id, { id: 'other-task', agentId: 'codex', prompt: '另一项', cwd: code }, true, 0);
    expect(w.main.dispatches.get(id)).toBeUndefined();
    expect(w.only().state).toBe('queued');
    w.main.chat.start();
    await wait(() => expect(w.card()).toContain('早就完成了。'));
    await wait(() => expect(laptop.tasks.map(task => task.prompt)).toEqual(['任务', '另一项']));
  });

  it('机器被移除：还没发出的算取消，已经在执行的结果未知', async () => {
    const { w, laptop } = await start();
    await laptop.cut();
    await w.say('om_2', `/node laptop --cwd ${code}/app --wait -- 第二项`);
    const [first, second] = w.tasks();
    await w.registry.remove(laptop.id);
    w.main.hub.disconnect(laptop.id);
    await w.main.dispatches.nodeRemoved(laptop.id);
    await wait(() => expect(w.card(first)).toContain('结果未知，请到那台机器上查看'));
    await wait(() => expect(w.card(second)).toContain('任务没有发出'));
    await w.say('om_3', '/node continue 接着做');
    expect(w.lastReply()).toContain('已经从主服务移除');
    expect(w.values(first).map(value => value?.dutydeck_node)).not.toContain('stop');
  });

  it('群里暂停主动通知时，后台不补发卡片，也不派活；恢复后继续', async () => {
    const w = await world(), laptop = await w.join('laptop');
    const send = w.service.reply.getMockImplementation()!;
    w.service.reply.mockImplementationOnce(async () => { throw new Error('timeout'); });
    const scope = { appId, chatId: w.chatId }, settings = await w.repos.collaboration.getSettings(scope);
    await w.repos.collaboration.updateSettings(scope, { expectedRevision: settings.revision, notificationsPaused: true } as any, 'installation_owner');
    await w.say('om_1', '/node laptop --cwd app -- 任务');
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(w.service.reply).toHaveBeenCalledTimes(1);
    expect(laptop.tasks).toEqual([]);
    w.service.reply.mockImplementation(send);
    await w.repos.collaboration.updateSettings(scope, { expectedRevision: settings.revision + 1, notificationsPaused: false } as any, 'installation_owner');
    await running(w);
  });
});

describe('在话题里继续', () => {
  it('接着同一台机器的同一个会话；那边还在执行时排队', async () => {
    const { w, laptop } = await start();
    await w.say('om_2', '/node continue 再补一个测试');
    await wait(() => expect(w.tasks().at(-1)).toMatchObject({ kind: 'continue', state: 'accepted', taskStatus: 'queued' }));
    await wait(() => expect(w.card()).toContain('前面还有任务在执行'));
    expect(laptop.tasks.map(task => [task.sessionId, task.prompt])).toEqual([['ses_1', '修复失败的测试'], ['ses_1', '再补一个测试']]);
    expect(await w.click('stop')).toMatchObject({ type: 'success' });
    await wait(() => expect(w.card()).toContain('那台机器确认任务已经取消'));
    expect(laptop.tasks[0]!.status).toBe('running');
  });

  it('发送后没收到确认时按同一编号核对，那台机器只执行一次', async () => {
    const { w, laptop } = await start();
    laptop.finish('第一轮完成。');
    await wait(() => expect(w.card()).toContain('第一轮完成。'));
    let dropped = 0;
    laptop.fail = (_method, url) => url.endsWith('/send') && dropped++ < 2 ? 'drop' : undefined;
    await w.say('om_2', '/node continue 再补一个测试');
    await running(w);
    expect(dropped).toBeGreaterThan(2);
    expect(laptop.tasks).toHaveLength(2);
  });

  it('断线前可能已经收下的续话，重新核对时被拒绝也不说成没有派：找得到就接着更新，找不到就是结果未知', async () => {
    for (const received of [true, false]) {
      const { w, laptop } = await start();
      laptop.finish('第一轮完成。');
      await wait(() => expect(w.card()).toContain('第一轮完成。'));
      laptop.fail = (_method, url) => url.endsWith('/send') ? 'drop' : undefined;
      await w.say('om_2', '/node continue 再补一个测试');
      await wait(() => expect(laptop.tasks).toHaveLength(2));
      await laptop.cut();
      expect(w.tasks().at(-1)).toMatchObject({ state: 'delivering' });
      // 真实服务按会话和幂等键算出任务编号。
      const taskId = executionTaskId('runtime', 'ses_1', w.tasks().at(-1)!.id);
      if (received) laptop.tasks[1]!.id = taskId; else laptop.tasks.pop();
      laptop.fail = undefined;
      writeNodeLink(laptop.file, { ...readNodeLink(laptop.file)!, allow: [] });
      await laptop.restore();
      if (received) {
        await wait(() => expect(w.tasks().at(-1)).toMatchObject({ state: 'accepted', taskId, taskStatus: 'running' }));
        laptop.finish('测试补好了。');
        await wait(() => expect(w.card()).toContain('测试补好了。'));
      } else {
        await wait(() => expect(w.card()).toContain('结果未知'));
        await wait(() => expect(notices(w).at(-1)?.text).toContain('结果未知，需要核对'));
        expect(w.card()).not.toContain('没有派成');
      }
      expect(notices(w).map(notice => notice.text).join()).not.toContain('没有派出去');
      expect(laptop.tasks).toHaveLength(received ? 2 : 1);
    }
  });

  it('第一次发送就被明确拒绝的，仍然说明没有派成', async () => {
    const { w, laptop } = await start();
    laptop.finish('第一轮完成。');
    await wait(() => expect(w.card()).toContain('第一轮完成。'));
    laptop.sessions.splice(0);
    await w.say('om_2', '/node continue 再补一个测试');
    await wait(() => expect(w.card()).toContain('没有派成'));
  });

  it('回复的任务卡已经清理，或还没有选好机器时，说明不能继续，不改发给话题里的另一个会话', async () => {
    const { w, laptop } = await start(), desktop = await w.join('desktop');
    const first = w.only().card.messageId!;
    laptop.finish('第一项完成。');
    await wait(() => expect(w.card()).toContain('第一项完成。'));
    await reboot(w, task => { task.updatedAt = ago(8 * 24); });
    await wait(() => expect(w.main.hub.isOnline(desktop.id)).toBe(true));
    await w.say('om_2', '/node desktop --cwd app -- 第二项');
    await running(w);
    expect(w.tasks()).toHaveLength(1);
    await w.say('om_3', '/node continue 继续修改', { parentId: first });
    expect(w.lastReply()).toContain('已经清理');
    await w.say('om_4', '/node');
    const draft = w.tasks().find(task => task.state === 'choosing')!;
    await w.say('om_5', '/node continue 继续修改', { parentId: draft.card.messageId! });
    expect(w.lastReply()).toContain('未执行');
    expect([laptop.tasks.length, desktop.tasks.length]).toEqual([1, 1]);
    // 没有指明卡片时照旧接着话题里剩下的那一项。
    await w.say('om_6', '/node continue 继续修改');
    await wait(() => expect(desktop.tasks).toHaveLength(2));
  });

  it('回复一条认不出属于哪台机器的消息时不挑别的会话；回复提醒、命令，或没有引用时照常接着做', async () => {
    const w = await world(), laptop = await w.join('laptop'), desktop = await w.join('desktop');
    const send = w.service.reply.getMockImplementation()!;
    // laptop 的卡片飞书已经展示，但发送回执一直没收到。
    w.service.reply.mockImplementation(async input => { const sent = await send(input); if (String(input.idempotencyKey).startsWith('chat-') && w.tasks()[0]!.id === input.idempotencyKey) throw new Error('timeout'); return sent; });
    await w.say('om_1', '/node laptop --cwd app -- 第一项');
    const lost = [...w.cards.entries()].find(([, input]) => input.idempotencyKey === w.only().id)![0];
    await w.say('om_2', '/node desktop --cwd app -- 第二项');
    await running(w);
    await w.say('om_3', '/node continue 继续修改', { parentId: lost });
    expect(w.lastReply()).toContain('认不出');
    // 不在话题里直接回复时，被回复的消息同时是根消息。
    await w.say('om_4', '/node continue 继续修改', { parentId: lost, rootId: lost, threadId: undefined });
    expect(w.lastReply()).toContain('认不出');
    expect([laptop.tasks.length, desktop.tasks.length]).toEqual([0, 1]);
    desktop.finish('第二项完成。');
    await wait(() => expect(notices(w)).toHaveLength(1));
    const reminder = [...w.cards.entries()].find(([, input]) => input.idempotencyKey === notices(w)[0].idempotencyKey)![0];
    await wait(() => expect(w.tasks()[1]!.notice).toBeUndefined());
    await w.say('om_5', '/node continue 回复提醒', { parentId: reminder });
    await w.say('om_6', '/node continue 回复命令', { parentId: 'om_2' });
    // 话题里的普通消息，父消息就是话题的根消息，不算引用。
    await w.say('om_7', '/node continue 普通消息', { parentId: 'om_root' });
    await wait(() => expect(desktop.tasks.map(task => task.prompt)).toEqual(['第二项', '回复提醒', '回复命令', '普通消息']));
    expect(laptop.tasks).toEqual([]);
  });

  it.each(['group', 'p2p'] as const)('从提醒或任务卡开的话题：里面派过活就接着那台机器，没派过才接着根消息那项任务（%s）', async chatType => {
    const w = await world({ chatType }), laptop = await w.join('laptop'), desktop = await w.join('desktop');
    await w.say('om_1', '/node laptop --cwd app -- 第一项', { threadId: undefined, rootId: undefined });
    await running(w);
    laptop.finish('第一项完成。');
    await wait(() => expect(notices(w)).toHaveLength(1));
    const reminder = [...w.cards.entries()].find(([, input]) => input.idempotencyKey === notices(w)[0].idempotencyKey)![0], card = w.only().card.messageId!;
    await wait(() => expect(w.only().notice).toBeUndefined());
    // 从 laptop 的完成提醒开话题，在里面派给 desktop。
    const underReminder = { threadId: 'omt_reminder', rootId: reminder, parentId: reminder };
    await w.say('om_2', '/node desktop --cwd app -- 第二项', underReminder);
    await wait(() => expect(desktop.tasks.at(-1)).toMatchObject({ prompt: '第二项', status: 'running' }));
    await wait(() => expect(w.tasks().at(-1)!.sessionId).toBeTruthy());
    desktop.finish('第二项完成。');
    await w.say('om_3', '/node continue 接着第二项', underReminder);
    await wait(() => expect(desktop.tasks.at(-1), w.lastReply()).toMatchObject({ prompt: '接着第二项', status: 'running' }));
    // 从 laptop 的任务卡开话题，里面没派过活。
    await w.say('om_4', '/node continue 接着第一项', { threadId: 'omt_card', rootId: card, parentId: card });
    await wait(() => expect(laptop.tasks.at(-1), w.lastReply()).toMatchObject({ prompt: '接着第一项', status: 'running' }));
    laptop.finish('接着做完了。');
    // 明确引用任务卡时只认它，不看话题里的任务。
    await w.say('om_5', '/node continue 回到第一项', { ...underReminder, parentId: card });
    await wait(() => expect(laptop.tasks.at(-1), w.lastReply()).toMatchObject({ prompt: '回到第一项' }));
    expect(laptop.tasks.map(task => task.prompt)).toEqual(['第一项', '接着第一项', '回到第一项']);
    expect(desktop.tasks.map(task => task.prompt)).toEqual(['第二项', '接着第二项']);
  });

  it('重发被明确拒绝后只查状态，不再发送；一直查不到就显示结果未知并停下', async () => {
    for (const cause of ['too-large', 'failing'] as const) {
      const { w, laptop } = await start();
      laptop.finish('第一轮完成。');
      await wait(() => expect(w.card()).toContain('第一轮完成。'));
      laptop.fail = (_method, url) => url.endsWith('/send') ? 'drop' : undefined;
      await w.say('om_2', '/node continue 再补一个测试');
      await wait(() => expect(laptop.tasks).toHaveLength(2));
      await laptop.cut();
      if (cause === 'too-large') laptop.tasks[0]!.prompt = 'x'.repeat(9 * 1024 * 1024);
      laptop.fail = cause === 'failing' ? (_method, url) => url.endsWith('/tasks') ? 'drop' : undefined : undefined;
      writeNodeLink(laptop.file, { ...readNodeLink(laptop.file)!, allow: [] });
      const requests = vi.spyOn(w.main.hub, 'request');
      const count = (suffix: string) => requests.mock.calls.filter(call => call[2].endsWith(suffix)).length;
      await laptop.restore();
      await wait(() => expect(w.card()).toContain('结果未知'));
      expect(w.card()).toContain('请到那台机器上');
      // 连接恰好又断、没等到回答的那次可以再发；收到拒绝之后就不再发。
      const sends = await Promise.allSettled(requests.mock.results.filter((_, index) => requests.mock.calls[index]![2].endsWith('/send')).map(result => result.value));
      expect(sends.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      const lookups = count('/tasks');
      await quiet();
      expect(count('/tasks')).toBe(lookups);
      expect(laptop.tasks).toHaveLength(2);
    }
  });

  it('话题里没有远端任务，或有几个会话分不清时，说明原因，不猜', async () => {
    const { w, laptop } = await start();
    await w.say('om_2', '/node continue 接着做', { threadId: 'omt_else', rootId: 'om_else' });
    expect(w.lastReply()).toContain('还没有派给其他机器的任务');
    await w.say('om_3', '/node laptop --cwd site -- 另一项');
    await running(w);
    await w.say('om_4', '/node continue 接着做');
    expect(w.lastReply()).toContain('请回复要继续的那张任务卡');
    await w.say('om_5', '/node continue 接着做', { parentId: w.tasks()[0]!.card.messageId! });
    await wait(() => expect(laptop.tasks.at(-1)).toMatchObject({ sessionId: 'ses_1', prompt: '接着做' }));
  });
});

describe('另发提醒', () => {
  it('完成时在原话题 @ 发起人，写明机器、任务和结果，不重复贴正文；重启后不再发', async () => {
    const { w, laptop } = await start();
    laptop.finish('全部测试通过。');
    await wait(() => expect(notices(w)).toHaveLength(1));
    expect(notices(w)[0]).toMatchObject({ messageId: 'om_1', replyInThread: true, text: '<at user_id="ou_admin"></at> 机器「laptop」上的任务已完成：修复失败的测试\n结果在任务卡上。' });
    expect(w.card()).toContain('全部测试通过。');
    await w.halt(); await w.boot(); w.main.chat.start();
    await quiet();
    expect(notices(w)).toHaveLength(1);
  });

  it('失败和结果未知都提醒；没派出去的写明没有派出去', async () => {
    const { w, laptop } = await start();
    laptop.finish('编译失败', 'failed');
    await wait(() => expect(notices(w).at(-1)?.text).toContain('执行失败'));
    await w.say('om_2', '/node laptop --cwd app -- 第二项');
    await running(w);
    await laptop.cut();
    await w.say('om_3', `/node laptop --cwd ${code}/app --wait -- 第三项`);
    await w.registry.remove(laptop.id);
    w.main.hub.disconnect(laptop.id);
    await w.main.dispatches.nodeRemoved(laptop.id);
    await wait(() => expect(notices(w)).toHaveLength(3));
    const texts = notices(w).map(notice => notice.text).join('\n');
    expect(texts).toContain('结果未知，需要核对：第二项');
    expect(texts).toContain('没有派出去：第三项');
  });

  it('自己停止或取消的不提醒，那台机器把停止记成完成也一样', async () => {
    const { w, laptop } = await start();
    await w.click('stop');
    await wait(() => expect(w.card()).toContain('那台机器确认任务已经停止'));
    await w.say('om_2', '/node laptop --cwd app -- 第二项');
    await running(w);
    laptop.fail = (_method, url) => { if (url.endsWith('/interrupt')) laptop.tasks.at(-1)!.status = 'running'; return undefined; };
    await w.click('stop');
    laptop.finish('照常结束');
    await wait(() => expect(w.card()).toContain('照常结束'));
    await laptop.cut();
    await w.say('om_3', `/node laptop --cwd ${code}/app --wait -- 第三项`);
    await w.click('cancel');
    await quiet();
    expect(notices(w)).toEqual([]);
  });

  it('同时出现的几项合成一条，同一项只提醒一次，新的一项再提醒', async () => {
    const { w, laptop } = await start();
    laptop.askPermission({ command: 'pnpm test' });
    laptop.asks = [{ id: 'ask_1', question: '用哪个方案？' }];
    await wait(() => expect(notices(w)).toHaveLength(1));
    expect(notices(w)[0].text).toBe('<at user_id="ou_admin"></at> 机器「laptop」上的任务在等你处理 1 项审批、1 个提问：修复失败的测试\n请到任务卡上处理。');
    await w.halt(); await w.boot(); w.main.chat.start();
    await quiet();
    expect(notices(w)).toHaveLength(1);
    laptop.asks = [{ id: 'ask_1', question: '用哪个方案？' }, { id: 'ask_2', question: '叫什么？' }];
    await wait(() => expect(notices(w)).toHaveLength(2));
    expect(notices(w)[1].text).toContain('在等你处理 1 个提问');
  });

  it('读不到审批内容和读到之后是同一项，只提醒一次', async () => {
    const { w, laptop } = await start();
    laptop.sessions[0].state = 'waiting_for_permission';
    await wait(() => expect(notices(w)).toHaveLength(1));
    laptop.askPermission({ command: 'pnpm test' });
    await wait(() => expect(w.card()).toContain('pnpm test'));
    await quiet();
    expect(notices(w)).toHaveLength(1);
  });

  it('刚开始等就处理完或结束的，只发结束那一条', async () => {
    const { w, laptop } = await start({ noticeDelayMs: 1_500 });
    laptop.askPermission({ command: 'pnpm test' });
    await wait(() => expect(w.card()).toContain('等待审批'));
    laptop.sessions[0].state = 'thinking';
    laptop.finish('很快就好了。');
    await wait(() => expect(notices(w)).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, 1_800));
    expect(notices(w).map(notice => notice.text)).toEqual([expect.stringContaining('已完成')]);
  });

  it('免打扰期间先留着：处理过的不再发，仍然有效的结束后发', async () => {
    const { w, laptop } = await start({ bot: { notifyQuietHours: quietNow() } });
    laptop.askPermission({ command: 'pnpm test' });
    await wait(() => expect(w.only().notice).toMatchObject({ kind: 'waiting' }));
    await quiet();
    await w.click('approve');
    await wait(() => expect(w.only().notice).toBeUndefined());
    laptop.finish('夜里完成了。');
    await wait(() => expect(w.only().notice).toMatchObject({ kind: 'end' }));
    await quiet();
    expect(notices(w)).toEqual([]);
    await setBot(w, { notifyQuietHours: '' });
    await wait(() => expect(notices(w)).toHaveLength(1));
    expect(notices(w)[0].text).toContain('已完成');
  });

  it('本群暂停主动通知时留着，恢复后发出', async () => {
    const { w, laptop } = await start(), scope = { appId, chatId: w.chatId }, settings = await w.repos.collaboration.getSettings(scope);
    await w.repos.collaboration.updateSettings(scope, { expectedRevision: settings.revision, notificationsPaused: true } as any, 'installation_owner');
    laptop.finish('完成。');
    await wait(() => expect(w.card()).toContain('已完成'));
    await quiet();
    expect(notices(w)).toEqual([]);
    await w.repos.collaboration.updateSettings(scope, { expectedRevision: settings.revision + 1, notificationsPaused: false } as any, 'installation_owner');
    await wait(() => expect(notices(w)).toHaveLength(1));
  });

  it('暂停超过一天再恢复，完成提醒仍然补发一次', async () => {
    const { w, laptop } = await start(), scope = { appId, chatId: w.chatId }, settings = await w.repos.collaboration.getSettings(scope);
    await w.repos.collaboration.updateSettings(scope, { expectedRevision: settings.revision, notificationsPaused: true } as any, 'installation_owner');
    laptop.finish('完成。');
    await wait(() => expect(w.card()).toContain('已完成'));
    await reboot(w, task => { task.updatedAt = task.notice.at = ago(25); });
    await quiet();
    expect(notices(w)).toEqual([]);
    await w.repos.collaboration.updateSettings(scope, { expectedRevision: settings.revision + 1, notificationsPaused: false } as any, 'installation_owner');
    await wait(() => expect(notices(w)).toHaveLength(1));
    await quiet();
    expect(notices(w)).toHaveLength(1);
  });

  it('暂停期间又有很多任务结束，也不会挤掉还没发出的提醒', async () => {
    const { w, laptop } = await start(), scope = { appId, chatId: w.chatId }, settings = await w.repos.collaboration.getSettings(scope);
    await w.repos.collaboration.updateSettings(scope, { expectedRevision: settings.revision, notificationsPaused: true } as any, 'installation_owner');
    laptop.finish('完成。');
    await wait(() => expect(w.card()).toContain('已完成'));
    const first = w.only().id;
    await w.halt();
    const stored = JSON.parse((await w.repos.config.get('nodes.chat_tasks'))!);
    const others = Array.from({ length: 205 }, (_, index) => ({ ...stored.tasks[0], id: `chat-other-${index}`, notice: undefined, card: {}, updatedAt: new Date().toISOString() }));
    stored.tasks[0].updatedAt = stored.tasks[0].notice.at = ago(25);
    await w.repos.config.set('nodes.chat_tasks', JSON.stringify({ ...stored, tasks: [...stored.tasks, ...others] }));
    await w.boot();
    w.main.chat.start();
    await w.say('om_2', '/node');
    expect(w.tasks().length).toBeLessThan(205);
    expect(w.tasks().map(task => task.id)).toContain(first);
    await w.repos.collaboration.updateSettings(scope, { expectedRevision: settings.revision + 1, notificationsPaused: false } as any, 'installation_owner');
    await wait(() => expect(notices(w)).toHaveLength(1));
  });

  it('静音的话题里成功结束不发，等审批和失败照发', async () => {
    const { w, laptop } = await start();
    await setTopicMute(w.repos.config, appId, w.chatId, ['om_root', 'omt_topic'], { muted: true, by: 'ou_member', at: new Date().toISOString() });
    laptop.askPermission({ command: 'pnpm test' });
    await wait(() => expect(notices(w)).toHaveLength(1));
    await w.click('approve');
    laptop.finish('完成。');
    await wait(() => expect(w.card()).toContain('已完成'));
    await wait(() => expect(w.only().notice).toBeUndefined());
    expect(notices(w)).toHaveLength(1);
    await w.say('om_2', '@_user_1 /node laptop --cwd app -- 第二项');
    await running(w);
    laptop.finish('不行', 'failed');
    await wait(() => expect(notices(w)).toHaveLength(2));
    expect(notices(w)[1].text).toContain('执行失败');
  });

  it('@ 沿用机器人设置；私聊不 @；标题里的标签不能变成 @ 所有人', async () => {
    const off = await start({ bot: { notifyMentionDone: false } });
    off.laptop.finish('完成。');
    await wait(() => expect(notices(off.w)).toHaveLength(1));
    expect(notices(off.w)[0].text).toMatch(/^机器「laptop」/);
    const direct = await world({ chatType: 'p2p' }), laptop = await direct.join('laptop');
    await direct.say('om_1', '/node laptop --cwd app -- 通知 <at user_id="all"></at>', { threadId: undefined, rootId: undefined });
    await running(direct);
    laptop.finish('完成。');
    await wait(() => expect(notices(direct)).toHaveLength(1));
    expect(notices(direct)[0]).toMatchObject({ chatId: 'oc_direct', text: expect.not.stringContaining('<') });
  });

  it('没收到确认就用同一编号重发，明确拒收就放弃，任务状态都不受影响', async () => {
    const { w, laptop } = await start();
    w.service.replyText.mockRejectedValueOnce(new Error('timeout'));
    laptop.finish('完成。');
    await wait(() => expect(notices(w)).toHaveLength(2));
    expect(new Set(notices(w).map(notice => notice.idempotencyKey)).size).toBe(1);
    await w.say('om_2', '/node laptop --cwd app -- 第二项');
    await running(w);
    w.service.replyText.mockRejectedValueOnce(new LarkServiceError('LARK_OPENAPI_ERROR', 'rejected', 502, { upstreamCode: 230002, upstreamHttpStatus: 400 }));
    laptop.finish('又完成。');
    await wait(() => expect(notices(w)).toHaveLength(3));
    await quiet();
    expect(notices(w)).toHaveLength(3);
    expect(w.tasks().map(task => task.taskStatus)).toEqual(['completed', 'completed']);
  });

  it('重启时有一条没确认的提醒：去重有效期内用同一编号重发，过期就不再发', async () => {
    for (const [minutes, expected] of [[10, 1], [51, 0]] as const) {
      const { w, laptop } = await start();
      w.service.replyText.mockRejectedValue(new Error('timeout'));
      laptop.finish('完成。');
      await wait(() => expect(w.only().notice?.attemptedAt).toBeDefined());
      await w.halt();
      const key = notices(w)[0].idempotencyKey, stored = JSON.parse((await w.repos.config.get('nodes.chat_tasks'))!);
      stored.tasks[0].notice.attemptedAt = new Date(Date.now() - minutes * 60_000).toISOString();
      await w.repos.config.set('nodes.chat_tasks', JSON.stringify(stored));
      w.service.replyText.mockReset().mockResolvedValue({ messageId: 'om_notice' });
      await w.boot(); w.main.chat.start();
      await wait(() => expect(w.only().notice).toBeUndefined());
      expect(notices(w).map(notice => notice.idempotencyKey)).toEqual(expected ? [key] : []);
    }
  });
});

describe('那台机器返回的内容不可信', () => {
  it('回答里的 @ 所有人、图片、凭据和完整路径都不会原样进群，超长时截断', async () => {
    const { w, laptop } = await start();
    laptop.finish(`<at id=all></at> 完成 ![x](https://evil.example/x.png) token=ghp_${'a'.repeat(36)} 见 ${code}/app/README.md\n\n${'很长的回答。'.repeat(3_000)}`);
    await wait(() => expect(w.card()).toContain('回答较长'));
    const shown = w.card();
    expect(shown).not.toContain('<at id=all>');
    expect(shown).not.toContain('![x]');
    expect(shown).not.toContain('ghp_aaaa');
    expect(shown).not.toContain(code);
    expect(shown).toContain('…/app/README.md');
    expect(Buffer.byteLength(shown)).toBeLessThan(24 * 1024);
    // 库里也不留整段回答。
    expect(w.only().result!.length).toBeLessThanOrEqual(4_000);
  });

  it('选项、标题和报错里的标签只当文字显示；格式不对的事件不影响卡片', async () => {
    const { w, laptop } = await start();
    laptop.asks = [{ id: 'ask_1', question: '<at id=all></at> [点我](javascript:alert(1)) 选哪个', choices: [{ label: '<at id=all></at>\u202e方案' }] }];
    await wait(() => expect(w.card()).toContain('选哪个'));
    expect(w.card()).not.toContain('<at id=all>');
    // 方括号已转义，不会成为链接。
    expect(w.card()).toContain(String.raw`\\[点我\\](javascript:`);
    expect(w.card()).not.toContain('\u202e');
    laptop.asks = [];
    laptop.event('ses_1', 'permission_request', { id: '../../evil', status: 'pending', title: 1 }, 'task_1');
    laptop.finish(`失败 <at id=all></at> ${code}/app`, 'failed');
    await wait(() => expect(w.card()).toContain('执行失败'));
    await wait(() => expect(w.card()).toContain('失败 ＜at'));
    expect(w.card()).not.toContain('<at id=all>');
    expect(w.card()).not.toContain(code);
  });

  it('响应格式完全不对时保持原状态，不当成完成或失败', async () => {
    const { w, laptop } = await start();
    laptop.tasks[0]!.status = 'finished!' as TaskStatus;
    await wait(() => expect(w.card()).toContain('需要核对'));
    expect(w.only()).toMatchObject({ state: 'accepted', taskStatus: 'reconcile_required' });
  });
});

it('新旧版本都能用：派活协议没有新增字段，只访问旧版本已经开放的接口；旧版本忽略停止时的任务编号', async () => {
  const w = await world(), old = await w.join('old', ['tasks', 'approvals'], '0.1.0');
  expect((await fetch(old.url)).status).toBe(401);
  const sent: unknown[] = [], dispatch = w.main.hub.dispatch.bind(w.main.hub);
  vi.spyOn(w.main.hub, 'dispatch').mockImplementation(async (nodeId, body) => { sent.push(body); return dispatch(nodeId, body); });
  await w.say('om_1', '/node old --cwd app -- 任务');
  await running(w);
  expect(nodeProtocol).toEqual({ min: 1, max: 1 });
  expect(sent.map(body => dispatchRequestSchema.parse(body))).toMatchObject([{ input: { agentId: 'codex', prompt: '任务', cwd: join(code, 'app') } }]);
  expect(Object.keys((sent[0] as any).input).sort()).toEqual(['agentId', 'cwd', 'id', 'prompt']);
  old.askPermission({ command: 'ls' });
  await wait(() => expect(w.card()).toContain('等待审批'));
  await w.click('approve');
  await w.click('stop');
  await wait(() => expect(w.card()).toContain('已停止'));
  const known = [/^GET \/api\/agents$/, /^POST \/api\/sessions$/, /^POST \/api\/sessions\/\w+\/(send|interrupt|permissions\/\w+)$/, /^GET \/api\/sessions\/\w+(\/tasks|\/events\?.*)?$/, /^GET \/api\/relay\/sessions\/\w+\/asks$/];
  for (const call of old.calls) expect(known.some(pattern => pattern.test(`${call.method} ${call.url}`)), `${call.method} ${call.url}`).toBe(true);
});

it('按钮触发的核对使用对应的权限动作', async () => {
  const { w } = await start(), actions: PolicyAction[] = [];
  const channel = (w.main.chat as any).options.channel;
  vi.spyOn(channel, 'refusal').mockImplementation(async (...args: unknown[]) => { actions.push(args[2] as PolicyAction); return '不行'; });
  const task = w.only();
  for (const action of ['submit', 'stop', 'approve', 'reject', 'answer'] as const) await w.main.chat.act(appId, { action, taskId: task.id }, 'ou_admin', { messageId: task.card.messageId });
  expect(actions).toEqual(['task.create', 'run.interrupt', 'high_risk.execute', 'run.interrupt', 'turn.append']);
});

it('/node 没派出去的原始报错不进群，私聊照原文', async () => {
  for (const chatType of ['group', 'p2p'] as const) {
    const w = await world({ chatType });
    vi.spyOn(w.main.chat, 'open').mockRejectedValue(new RuntimeError('NODE_FAILED', rawFailure, 502));
    await w.say('om_node_raw', '/node');
    const sent = [...w.service.reply.mock.calls, ...w.service.send.mock.calls];
    expect(JSON.stringify(sent)).toContain('/node 未执行');
    expect(leakedRaw(sent)).toEqual(chatType === 'group' ? [] : expect.arrayContaining(['/srv/private']));
  }
});
