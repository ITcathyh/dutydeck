import { TestLarkCoordinator } from './test-fixture.js';
// 原消息被撤回或修改后的协调器级回归：接真实 DutydeckRuntime + SQLite，只把飞书网络层换成内存桩。
// 要证明的是「没开始的真的不执行 / 真的执行新内容」，只 mock runtime 证明不了。
import { defaultDriverProviders } from '../../driver-providers.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../../tests/support/wait-for-defaults.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime, type AgentDriver } from '@dutydeck/runtime';
import type { AgentConfig } from '@dutydeck/shared';
import { larkBotsConfigKey, type StoredLarkConfig } from '../../bots/config.js';
import type { LarkInboxRecord } from '../inbox/task-inbox.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { replaceUserRequest } from './message-changes.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.useRealTimers(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const mention = [{ key: '@_user_1', name: 'Dock', openId: 'ou_bot' }];
const event = (id: string, text: string, patch: Partial<LarkMessageEvent> = {}): LarkMessageEvent => ({
  messageId: id, chatId: 'oc_group', chatType: 'group', threadId: 'omt_topic', rootId: 'om_root', createTime: String(Date.now()),
  senderOpenId: 'ou_alice', senderType: 'user', messageType: 'text', content: JSON.stringify({ text: `@_user_1 ${text}` }), mentions: mention, ...patch
});
const bob = { senderOpenId: 'ou_bob' };

async function harness(options: { configPatch?: Partial<StoredLarkConfig>; steer?: AgentDriver['steer']; groupManager?: unknown } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-lark-changes-'));
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  /** 每一轮挂在自己的闸门上，finish() 放行当前这一轮。 */
  const gates: Array<() => void> = [];
  let open = false;
  const prompts: string[] = [];
  const createRuntime = () => new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(),
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
    driverFactory: (_config, _protocol, emit) => ({
      start: async () => {}, resume: async () => {}, stop: async () => {}, isStopped: async () => true, interrupt: async () => {},
      send: async prompt => {
        prompts.push(prompt);
        if (!open) await new Promise<void>(done => gates.push(done));
        emit({ type: 'text', data: { text: '已处理。' } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      },
      resolvePermission: async () => true, ...(options.steer ? { steer: options.steer } : {})
    } satisfies AgentDriver)
  });
  let runtime = createRuntime();
  const agent: AgentConfig = { id: 'mock', name: 'Mock Agent', command: process.execPath, args: [], protocol: 'acp', cwd, env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
  await runtime.initialize([agent]);
  const config: StoredLarkConfig = { appId: 'cli_changes', appSecret: 'fake-secret', workspace: cwd, defaultAgentId: 'mock', permissionMode: 'ask', listening: true,
    fullTrustConfirmed: true, preInjectPrompt: '', structuredAskCards: false, groupCardMention: false, groupToolsEnabled: false, groupToolsAllowSend: false,
    pushIntervalMs: 1_000, hideTraceOnComplete: false, allowedUsers: [], allowedEmails: [], allowedBots: [], peerBotsAllowed: false,
    highRiskAllowedUsers: [], highRiskAllowedEmails: [], highRiskPattern: 'dangerous', riskControlMode: 'off', ...options.configPatch };
  await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));

  let nextCard = 0, editVersion = Date.now();
  const sent: any[] = [], updates: any[] = [];
  const createCard = async (input: any) => { const messageId = `om_card_${++nextCard}`; sent.push({ ...input, cardId: messageId }); return { messageId }; };
  const service = {
    send: vi.fn(createCard), reply: vi.fn(createCard), replyText: vi.fn(async (_input: any) => ({ messageId: 'om_text' })),
    uploadFile: vi.fn(async () => 'file_x'), replyFile: vi.fn(createCard), sendFile: vi.fn(createCard),
    update: vi.fn(async (input: any) => { await input.beforeSend?.(); updates.push(input); return { messageId: input.messageId }; }),
    addReaction: vi.fn(async (messageId: string) => ({ messageId, reactionId: `reaction_${messageId}` })),
    deleteReaction: vi.fn(async (_messageId: string, _reactionId: string) => {}), getUserEmails: vi.fn(async () => [] as string[]),
    listChatMembers: vi.fn(async () => ({ items: [{ memberId: 'ou_alice' }, { memberId: 'ou_bob' }], hasMore: false })),
    getMessageLink: vi.fn(async (id: string) => `https://example.test/message/${id}`),
    listChatMessages: vi.fn(async () => ({ items: [] as any[], hasMore: false })),
    getMessage: vi.fn(async (id: string): Promise<any> => ({ messageId: id, chatId: 'oc_group', messageType: 'text', rawContent: '{"text":""}', deleted: false, sender: { type: 'user' }, mentions: [] })),
    getMessageItems: vi.fn(async () => [] as any[]),
    downloadMessageResource: vi.fn(async () => ({ data: new Uint8Array([1]), contentType: 'image/png' })),
    readDocument: vi.fn(async (url: string) => ({ url, title: '', text: '' }))
  };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const create = () => new TestLarkCoordinator(runtime, service as any, log, Math.random, 'ou_bot', undefined, repos.channelMappings, async () => 'group', undefined, options.groupManager as any,
    { store: repos.config, resourceRoot: join(cwd, 'resources') });
  let coordinator = create();
  const all = [coordinator];
  await coordinator.initializeWorkflows(config);
  cleanups.push(async () => {
    for (const item of all) item.stop();
    open = true; for (const done of gates.splice(0)) done();
    await runtime.shutdown(); repos.close(); await rm(cwd, { recursive: true, force: true });
  });
  const h = {
    repos, config, service, log, sent, updates, prompts,
    get runtime() { return runtime; },
    get coordinator() { return coordinator; },
    finish: () => gates.shift()?.(),
    finishAll: () => { open = true; for (const done of gates.splice(0)) done(); },
    textOf: (card: any) => `${card?.markdown ?? ''}${JSON.stringify(card?.elements ?? [])}`,
    cardsOf: (id: string) => [...sent, ...updates].filter(card => card.taskId === id),
    /** 这条消息此刻的卡：最后一次更新，没更新过就是首卡。 */
    latest: (id: string) => updates.filter(card => card.taskId === id).at(-1) ?? sent.filter(card => card.taskId === id).at(-1),
    tasks: async () => { const sessions = await runtime.listSessions(); return sessions.length ? runtime.getTasks(sessions[0]!.id) : []; },
    queue: async () => (await h.tasks()).filter(task => task.status === 'queued').map(task => task.prompt),
    statusOf: async (text: string) => (await h.tasks()).filter(task => task.prompt.includes(text)).map(task => task.status),
    record: async (id: string) => { const raw = await repos.config.get(`lark.inbox.${config.appId}.${id}`); return raw ? JSON.parse(raw) as LarkInboxRecord : undefined; },
    live: (id: string) => coordinator.parts.state.tasks.get(id),
    receive: (input: LarkMessageEvent) => coordinator.receive(input, config),
    /** 收下一条消息，等到它在 runtime 里排队或开跑、并且派发收尾完成。 */
    accepted: async (id: string, text: string, patch: Partial<LarkMessageEvent> = {}) => {
      await coordinator.receive(event(id, text, patch), config);
      await vi.waitFor(async () => expect((await h.record(id))?.state).toBe('accepted'));
      await vi.waitFor(() => expect(coordinator.parts.state.tasks.get(id)?.runtimeTaskId).toBeTruthy());
      await coordinator.parts.state.tasks.get(id)!.group.tail;
    },
    recall: (id: string) => coordinator.recalled({ messageId: id, chatId: 'oc_group' }, config),
    /** 不给 version 时按调用顺序递增，等同于飞书按修改先后给出的更新时间。 */
    edit: (id: string, text: string, patch: Partial<LarkMessageEvent> = {}, version = ++editVersion) => {
      const edited = event(id, text, patch);
      return coordinator.handleEdited(edited, config, { version: String(version), mentioned: edited.mentions.some(item => item.openId === 'ou_bot') });
    },
    /** 占住这个群的接收队列，直到返回的函数被调用。 */
    holdChat: () => { let release!: () => void; void (coordinator.parts.intake as any).enqueueInbound('oc_group', () => new Promise<void>(done => { release = done; })); return async () => { await vi.waitFor(() => expect(release).toBeTruthy()); release(); }; },
    /** 整个服务退出再启动：运行时先恢复并开始调度，between 之后才轮到飞书。 */
    reboot: async (between?: () => Promise<void>) => {
      coordinator.stop(); await runtime.shutdown();
      runtime = createRuntime(); await runtime.initialize([agent]);
      await between?.();
      coordinator = create(); all.push(coordinator); await coordinator.initializeWorkflows(config);
    },
    restart: async () => { coordinator.stop(); coordinator = create(); all.push(coordinator); await coordinator.initializeWorkflows(config); },
    /** 让已经入队的后台收尾跑完。 */
    settle: () => new Promise(resolve => setTimeout(resolve, 80))
  };
  return h;
}

const recalledText = '原消息已撤回，这条没有执行';
const appliedText = '按修改后的内容执行';

describe('撤回还没开始执行的消息', () => {
  it('排队中的不再执行，原卡改成说明，不另发结果卡；重复的撤回事件没有第二次动作', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await h.accepted('om_2', '第二件事', bob);
    const before = h.sent.length;
    await h.recall('om_2');
    await vi.waitFor(() => expect(h.textOf(h.latest('om_2'))).toContain(recalledText));
    expect(await h.statusOf('第二件事')).toEqual(['cancelled']);
    expect(await h.record('om_2')).toMatchObject({ recalledAt: expect.any(String) });
    const updated = h.cardsOf('om_2').length;
    await h.recall('om_2');
    h.finishAll();
    await vi.waitFor(async () => expect(await h.statusOf('第一件事')).toEqual(['completed']));
    await h.settle();
    expect(h.prompts).toHaveLength(1);
    expect(h.cardsOf('om_2')).toHaveLength(updated);
    // 只有第一条的结果卡是新发的。
    expect(h.sent.slice(before).every(card => card.taskId === 'om_1')).toBe(true);
    await h.coordinator.reconcile(h.config);
    expect(h.sent.filter(card => card.taskId === 'om_2')).toHaveLength(1);
  });

  it('下载附件期间撤回：不派发、不发卡，收到表情撤掉', async () => {
    const h = await harness();
    let download!: () => void;
    h.service.downloadMessageResource.mockImplementationOnce(() => new Promise(done => { download = () => done({ data: new Uint8Array([1]), contentType: 'image/png' }); }));
    await h.receive(event('om_1', '', { messageType: 'image', content: '{"image_key":"img_1"}', chatType: 'p2p', threadId: undefined, rootId: undefined, mentions: [] }));
    await vi.waitFor(() => expect(h.service.downloadMessageResource).toHaveBeenCalled());
    await h.recall('om_1');
    download();
    await vi.waitFor(async () => expect(await h.record('om_1')).toMatchObject({ state: 'failed', reason: 'message_recalled' }));
    await vi.waitFor(() => expect(h.service.deleteReaction).toHaveBeenCalledWith('om_1', 'reaction_om_1'));
    await h.settle();
    expect(h.sent).toEqual([]);
    expect(await h.tasks()).toEqual([]);
  });

  it('首卡没送达、等待重试期间撤回：不再重试，也不发纯文本提示', async () => {
    const h = await harness();
    h.service.reply.mockRejectedValue(new Error('network down'));
    await h.receive(event('om_1', '第一件事'));
    await vi.waitFor(() => expect(h.log.warn).toHaveBeenCalledWith(expect.anything(), '首张进度卡没送达，稍后重试这条请求'));
    await h.recall('om_1');
    await vi.waitFor(async () => expect(await h.record('om_1')).toMatchObject({ state: 'failed', reason: 'message_recalled' }));
    expect(await h.tasks()).toEqual([]);
    expect(h.service.replyText).not.toHaveBeenCalled();
  });

  it('撤回事件比消息先到：消息到了也不执行、不回复', async () => {
    const h = await harness();
    await h.recall('om_1');
    await h.receive(event('om_1', '第一件事'));
    await h.settle();
    expect(await h.record('om_1')).toMatchObject({ state: 'ignored', reason: 'message_recalled' });
    expect(h.sent).toEqual([]);
    expect(h.service.addReaction).not.toHaveBeenCalled();
    expect(await h.tasks()).toEqual([]);
  });

  it('查不到入站记录的编号直接忽略，不影响别的消息', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await h.recall('om_unknown');
    await h.settle();
    expect(await h.statusOf('第一件事')).toEqual(['running']);
    expect(await h.record('om_unknown')).toBeUndefined();
  });

  it('静默进展没有过程卡：排队的撤回后不执行，也不发任何卡', async () => {
    const h = await harness({ configPatch: { silentProgress: true } });
    await h.accepted('om_1', '第一件事');
    await h.accepted('om_2', '第二件事', bob);
    await h.recall('om_2');
    await vi.waitFor(async () => expect(await h.statusOf('第二件事')).toEqual(['cancelled']));
    h.finishAll();
    await vi.waitFor(() => expect(h.sent.some(card => card.taskId === 'om_1')).toBe(true));
    await h.coordinator.reconcile(h.config);
    expect(h.cardsOf('om_2')).toEqual([]);
  });

  it('群已变成不许响应的外部群：不执行，也不改群里的卡', async () => {
    let denied = false;
    const h = await harness({ groupManager: {
      resolved: async (config: unknown) => config, authorize: async () => ({ allowed: true }), externalStatus: async () => ({ denied }), recordRun: async () => {}, ownsTopic: async () => false, isMemberAllowed: async () => true,
    } });
    await h.accepted('om_1', '第一件事');
    await h.accepted('om_2', '第二件事', bob);
    const shown = h.cardsOf('om_2').length;
    denied = true;
    await h.recall('om_2');
    await vi.waitFor(async () => expect(await h.statusOf('第二件事')).toEqual(['cancelled']));
    await h.settle();
    expect(h.cardsOf('om_2')).toHaveLength(shown);
  });
});

describe('撤回已经开始执行的消息', () => {
  it('不中断，过程卡注明原消息已撤回；结束后只有一张结果卡', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await vi.waitFor(() => expect(h.live('om_1')?.state).toBe('running'));
    await h.recall('om_1');
    await vi.waitFor(() => expect(h.textOf(h.latest('om_1'))).toContain('原消息已撤回。任务已经开始，仍在执行'));
    expect(await h.statusOf('第一件事')).toEqual(['running']);
    h.finishAll();
    await vi.waitFor(() => expect(h.sent.filter(card => card.taskId === 'om_1')).toHaveLength(2));
    await h.coordinator.reconcile(h.config);
    expect(h.sent.filter(card => card.taskId === 'om_1')).toHaveLength(2);
    expect(await h.statusOf('第一件事')).toEqual(['completed']);
  });

  it('已经结束的不受影响', async () => {
    const h = await harness();
    h.finishAll();
    await h.accepted('om_1', '第一件事');
    await vi.waitFor(() => expect(h.live('om_1')?.finalDeliveryState).toBe('delivered'));
    const cards = h.cardsOf('om_1').length;
    await h.recall('om_1');
    await h.settle();
    expect(h.cardsOf('om_1')).toHaveLength(cards);
  });

  it('命令已经处理完，撤回没有动作；进行中的任务不受影响', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await h.receive(event('om_2', '/status'));
    await vi.waitFor(async () => expect(await h.record('om_2')).toMatchObject({ state: 'accepted', reason: 'command_handled' }));
    const sent = h.sent.length;
    await h.recall('om_2');
    await h.settle();
    expect(h.sent).toHaveLength(sent);
    // 第一件事的过程卡照常有心跳，只看内容里没有撤回说明。
    expect(h.updates.some(card => h.textOf(card).includes('撤回'))).toBe(false);
    expect(await h.statusOf('第一件事')).toEqual(['running']);
  });

  it('重启后仍在执行的那一轮，过程卡继续带着撤回说明', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await vi.waitFor(() => expect(h.live('om_1')?.state).toBe('running'));
    await h.recall('om_1');
    await vi.waitFor(() => expect(h.live('om_1')?.recallNote).toBeTruthy());
    await h.restart();
    const from = h.updates.length;
    await vi.waitFor(() => expect(h.updates.slice(from).some(card => card.taskId === 'om_1' && h.textOf(card).includes('原消息已撤回。任务已经开始'))).toBe(true));
    expect(await h.statusOf('第一件事')).toEqual(['running']);
  });

  it('已送进正在执行那一轮的插话收不回，在那一轮的过程卡上说明', async () => {
    const h = await harness({ steer: async () => 'injected' });
    await h.accepted('om_1', '第一件事');
    await vi.waitFor(() => expect(h.live('om_1')?.state).toBe('running'));
    await h.accepted('om_2', '/steer 补充一点');
    await vi.waitFor(() => expect(h.live('om_2')?.steered).toBe('injected'));
    await h.recall('om_2');
    await vi.waitFor(() => expect(h.textOf(h.latest('om_1'))).toContain('插话的原消息已撤回'));
    expect(await h.statusOf('第一件事')).toEqual(['running']);
  });
});

describe('撤回已并入下一条的消息', () => {
  const merged = async () => {
    const h = await harness();
    await h.accepted('om_0', '前面的事', bob);
    await h.accepted('om_1', '先说一半');
    await h.accepted('om_2', '再补一半');
    expect((await h.tasks()).filter(task => task.status === 'queued').map(task => task.prompt)).toEqual(['先说一半\n\n再补一半']);
    return h;
  };
  it('撤回前一条：合并的那条去掉它的内容再执行', async () => {
    const h = await merged();
    await h.recall('om_1');
    await vi.waitFor(async () => expect((await h.tasks()).filter(task => task.status === 'queued').map(task => task.prompt)).toEqual(['再补一半']));
    await vi.waitFor(() => expect(h.textOf(h.latest('om_1'))).toContain(recalledText));
    h.finishAll();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2));
    expect(h.prompts[1]).toContain('再补一半');
    expect(h.prompts[1]).not.toContain('先说一半');
  });
  it('撤回后一条：前一条恢复排队，照自己的原文执行', async () => {
    const h = await merged();
    await h.recall('om_2');
    await vi.waitFor(async () => expect((await h.tasks()).filter(task => task.status === 'queued').map(task => task.prompt)).toEqual(['先说一半']));
    await vi.waitFor(() => expect(h.textOf(h.latest('om_2'))).toContain(recalledText));
    h.finishAll();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2));
    expect(h.prompts[1]).not.toContain('再补一半');
    await vi.waitFor(() => expect(h.live('om_1')?.finalDeliveryState).toBe('delivered'));
  });
  it('两条都撤回：都不执行', async () => {
    const h = await merged();
    await h.recall('om_1');
    await h.recall('om_2');
    await vi.waitFor(async () => expect((await h.tasks()).filter(task => task.status === 'queued')).toEqual([]));
    h.finishAll();
    await h.settle();
    expect(h.prompts).toHaveLength(1);
  });
  it('合并的那条已经开始执行：不中断，在它的过程卡上说明', async () => {
    const h = await merged();
    h.finish();
    await vi.waitFor(() => expect(h.live('om_2')?.state).toBe('running'));
    await h.recall('om_1');
    await vi.waitFor(() => expect(h.textOf(h.latest('om_2'))).toContain('并入这一轮的一条原消息已撤回'));
    expect(h.textOf(h.latest('om_1'))).not.toContain(recalledText);
  });
});

describe('服务重启前后的撤回', () => {
  it('停机期间撤回、没收到事件：恢复排队的那条时核对原消息，撤回了就不执行', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await h.accepted('om_2', '第二件事', bob);
    h.service.getMessage.mockImplementation(async id => ({ messageId: id, chatId: 'oc_group', messageType: 'text', rawContent: '', deleted: id === 'om_2', sender: { type: 'user' }, mentions: [] }));
    await h.restart();
    await vi.waitFor(async () => expect(await h.statusOf('第二件事')).toEqual(['cancelled']));
    expect(await h.statusOf('第一件事')).toEqual(['running']);
  });
  it('重启时读不到原消息：照常执行', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await h.accepted('om_2', '第二件事', bob);
    h.service.getMessage.mockRejectedValue(new Error('message unavailable'));
    await h.restart();
    h.finishAll();
    await vi.waitFor(async () => expect(await h.statusOf('第二件事')).toEqual(['completed']));
  });
  it('记下撤回后、取消之前退出：重启后接着取消，不执行', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await h.accepted('om_2', '第二件事', bob);
    const key = `lark.inbox.${h.config.appId}.om_2`;
    await h.repos.config.set(key, JSON.stringify({ ...JSON.parse((await h.repos.config.get(key))!), recalledAt: new Date().toISOString() }));
    await h.restart();
    await vi.waitFor(async () => expect(await h.statusOf('第二件事')).toEqual(['cancelled']));
  });
  it('还没提交就退出的请求：重启时原消息已撤回就不执行', async () => {
    const h = await harness();
    h.service.getMessage.mockImplementation(async id => ({ messageId: id, chatId: 'oc_group', messageType: 'text', rawContent: '', deleted: true, sender: { type: 'user' }, mentions: [] }));
    await h.repos.config.set(`lark.inbox.${h.config.appId}.om_9`, JSON.stringify({ appId: h.config.appId, event: { ...event('om_9', '停机前的事'), authorization: { strength: 'explicit', via: 'mention' } }, boot: 'previous', state: 'received',
      receivedAt: new Date().toISOString(), request: { prompt: '停机前的事', scopeId: 'thread:omt_topic', resources: [] } } satisfies LarkInboxRecord));
    await h.restart();
    await vi.waitFor(async () => expect(await h.record('om_9')).toMatchObject({ state: 'failed', reason: 'message_recalled' }));
    expect(await h.tasks()).toEqual([]);
  });
});

describe('撤回不影响别人发起的任务', () => {
  const ignored = async (h: Awaited<ReturnType<typeof harness>>) => {
    const original = event('om_2', '帮忙看下这个', { content: JSON.stringify({ text: '帮忙看下这个' }), mentions: [] });
    await h.repos.config.set(`lark.inbox.${h.config.appId}.om_2`, JSON.stringify({ appId: h.config.appId, event: original, boot: 'previous', state: 'ignored', receivedAt: new Date().toISOString() }));
    return { ...original, ...bob, authorization: { strength: 'explicit' as const, via: 'participation_confirmed' as const } };
  };
  it('别人确认后以自己身份发起的，原作者撤回不取消它', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事', bob);
    await h.coordinator.adopt(await ignored(h), h.config);
    await vi.waitFor(async () => expect((await h.record('om_2'))?.state).toBe('accepted'));
    await h.recall('om_2');
    await h.settle();
    expect(await h.statusOf('帮忙看下这个')).toEqual(['queued']);
    h.finishAll();
    await vi.waitFor(async () => expect(await h.statusOf('帮忙看下这个')).toEqual(['completed']));
  });
  it('确认之前就撤回：点确认不再执行', async () => {
    const h = await harness();
    const confirmed = await ignored(h);
    await h.recall('om_2');
    await expect(h.coordinator.adopt(confirmed, h.config)).rejects.toMatchObject({ code: 'LARK_CONFIRMATION_INPUT_CHANGED' });
    expect(await h.tasks()).toEqual([]);
  });
  it('别人点「重新执行」发起的那一轮，原作者撤回不取消它', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await h.accepted('om_2', '第二件事');
    const task = h.live('om_2')!;
    await h.runtime.cancelQueued(task.sessionId!, task.runtimeTaskId!, 'ou_alice');
    await vi.waitFor(() => expect(task.state).toBe('cancelled'));
    await vi.waitFor(() => expect(task.finalDeliveryState).toBe('delivered'));
    // 重新执行别人的任务要点两次。
    const retry = () => h.coordinator.handleAction({ action: 'retry', task_id: 'om_2', turn: String(task.turn) }, 'ou_bob', { messageId: task.finalMessageId!, chatId: 'oc_group' });
    expect(await retry()).toMatchObject({ type: 'warning' });
    expect(await retry()).toMatchObject({ type: 'success' });
    await vi.waitFor(async () => expect(await h.statusOf('第二件事')).toEqual(['cancelled', 'queued']));
    await vi.waitFor(() => expect(h.live('om_2')?.runtimeTaskId).toBeTruthy());
    await h.recall('om_2');
    await h.settle();
    expect(await h.statusOf('第二件事')).toEqual(['cancelled', 'queued']);
  });
});

describe('撤回登记之后就不能再开始', () => {
  it('自动插话没送进去、退回排队的：照样取消', async () => {
    const h = await harness({ steer: async () => 'promptRequired', configPatch: { steerOwnMessages: true } });
    await h.accepted('om_1', '第一件事');
    await vi.waitFor(() => expect(h.live('om_1')?.state).toBe('running'));
    await h.accepted('om_2', '补充一句');
    expect(await h.queue()).toEqual(['补充一句']);
    await h.recall('om_2');
    await vi.waitFor(async () => expect(await h.statusOf('补充一句')).toEqual(['cancelled']));
    await vi.waitFor(() => expect(h.textOf(h.latest('om_2'))).toContain(recalledText));
    h.finishAll(); await h.settle();
    expect(h.prompts).toHaveLength(1);
  });
  it('同群前面的消息还没处理完，前一轮就结束了：撤回的不开始', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await h.accepted('om_2', '第二件事', bob);
    const release = h.holdChat();
    await h.recall('om_2');
    h.finishAll();
    await vi.waitFor(async () => expect(await h.statusOf('第一件事')).toEqual(['completed']));
    await vi.waitFor(async () => expect(await h.statusOf('第二件事')).toEqual(['cancelled']));
    expect(h.prompts).toHaveLength(1);
    await release();
    await vi.waitFor(() => expect(h.textOf(h.latest('om_2'))).toContain(recalledText));
    await h.coordinator.reconcile(h.config);
    expect(h.sent.filter(card => card.taskId === 'om_2')).toHaveLength(1);
  });
  it('登记后整个服务重启，运行时先于飞书恢复：撤回的不开始，卡片随后改成说明', async () => {
    const h = await harness();
    h.runtime.setQueueHeld(true);
    await h.accepted('om_1', '第一件事');
    await h.accepted('om_2', '第二件事', bob);
    const release = h.holdChat();
    await h.recall('om_2');
    h.finishAll();
    await h.reboot(async () => { await vi.waitFor(async () => expect((await h.tasks()).map(task => task.status)).toEqual(['completed', 'cancelled'])); });
    void release();
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain('第一件事');
    await vi.waitFor(() => expect(h.textOf(h.latest('om_2'))).toContain(recalledText));
    await h.coordinator.reconcile(h.config);
    expect(h.sent.filter(card => card.taskId === 'om_2')).toHaveLength(1);
  });
  it('提交前登记过、重启后又读不到原消息：不执行', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    const sessionId = h.live('om_1')!.sessionId!;
    h.service.getMessage.mockRejectedValue(new Error('message unavailable'));
    await h.repos.config.set(`lark.inbox.${h.config.appId}.om_9`, JSON.stringify({ appId: h.config.appId, event: { ...event('om_9', '停机前的事', bob), authorization: { strength: 'explicit', via: 'mention' } }, boot: 'previous', state: 'received',
      receivedAt: new Date().toISOString(), sessionId, recalledAt: new Date().toISOString(), request: { prompt: '停机前的事', scopeId: 'thread:omt_topic', resources: [] } } satisfies LarkInboxRecord));
    await h.restart();
    await vi.waitFor(async () => expect(await h.record('om_9')).toMatchObject({ state: 'failed', reason: 'message_recalled' }));
    h.finishAll(); await h.settle();
    expect(await h.statusOf('停机前的事')).toEqual([]);
  });
  it('平时的全量对账不去核对原消息', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await h.accepted('om_2', '第二件事', bob);
    h.service.getMessage.mockClear();
    h.coordinator.parts.reconcile.scheduleReconcile();
    await h.coordinator.reconcile(h.config);
    await h.settle();
    expect(h.service.getMessage).not.toHaveBeenCalled();
  });
});

describe('合并过的消息，撤回一条不丢另一条', () => {
  const merged = async () => {
    const h = await harness();
    await h.accepted('om_0', '前面的事', bob);
    await h.accepted('om_1', '先说一半');
    await h.accepted('om_2', '再补一半');
    expect(await h.queue()).toEqual(['先说一半\n\n再补一半']);
    return h;
  };
  it('后一条首卡没送达、等着重试时撤回它：前一条恢复执行', async () => {
    const h = await harness();
    await h.accepted('om_0', '前面的事', bob);
    await h.accepted('om_1', '先说一半');
    const reply = h.service.reply.getMockImplementation()!;
    h.service.reply.mockImplementation(async input => { if (input.taskId === 'om_2') throw new Error('network down'); return reply(input); });
    await h.receive(event('om_2', '再补一半'));
    await vi.waitFor(() => expect(h.log.warn).toHaveBeenCalledWith(expect.anything(), '首张进度卡没送达，稍后重试这条请求'));
    expect(await h.queue()).toEqual([]);
    await h.recall('om_2');
    await vi.waitFor(async () => expect(await h.queue()).toEqual(['先说一半']));
    h.finishAll();
    await vi.waitFor(() => expect(h.live('om_1')?.finalDeliveryState).toBe('delivered'));
    expect(h.prompts).toHaveLength(2);
  });
  it('停机期间撤回了并进去的那条：重启后只执行另一条', async () => {
    const h = await merged();
    h.service.getMessage.mockImplementation(async id => ({ messageId: id, chatId: 'oc_group', messageType: 'text', rawContent: '', deleted: id === 'om_1', sender: { type: 'user' }, mentions: [] }));
    await h.restart();
    await vi.waitFor(async () => expect(await h.queue()).toEqual(['再补一半']));
    h.finishAll();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2));
    expect(h.prompts[1]).not.toContain('先说一半');
  });
  it('同一条撤回重复推送：只重算一次', async () => {
    const h = await merged();
    await h.recall('om_1');
    await vi.waitFor(async () => expect(await h.queue()).toEqual(['再补一半']));
    const total = (await h.tasks()).length, turn = (await h.record('om_2'))!.turn;
    for (let index = 0; index < 3; index++) { await h.recall('om_1'); await h.settle(); }
    expect(await h.tasks()).toHaveLength(total);
    expect((await h.record('om_2'))!.turn).toBe(turn);
    h.finishAll();
    await vi.waitFor(async () => expect(await h.statusOf('再补一半')).toContain('completed'));
    expect(h.prompts).toHaveLength(2);
  });
  it('登记后整个服务重启：不带着撤回的内容开始，飞书恢复后执行剩下的', async () => {
    const h = await harness();
    h.runtime.setQueueHeld(true);
    await h.accepted('om_1', '先说一半');
    await h.accepted('om_2', '再补一半');
    expect(await h.queue()).toEqual(['先说一半\n\n再补一半']);
    h.holdChat();
    await h.recall('om_1');
    h.finishAll();
    await h.reboot(async () => { await h.settle(); expect(h.prompts).toEqual([]); });
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    expect(h.prompts[0]).toContain('再补一半');
    expect(h.prompts[0]).not.toContain('先说一半');
  });
  it('后一条还在准备时撤回前一条：提交时就不带它', async () => {
    const h = await harness();
    await h.accepted('om_0', '前面的事', bob);
    await h.accepted('om_1', '先说一半');
    const reply = h.service.reply.getMockImplementation()!;
    let send!: () => void;
    h.service.reply.mockImplementationOnce(async input => { await new Promise<void>(done => { send = done; }); return reply(input); });
    await h.receive(event('om_2', '再补一半'));
    await vi.waitFor(() => expect(send).toBeTruthy());
    await h.recall('om_1');
    await h.settle();
    send();
    await vi.waitFor(async () => expect(await h.queue()).toEqual(['再补一半']));
    h.finishAll();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2));
    expect(h.prompts[1]).not.toContain('先说一半');
    expect((await h.record('om_2'))?.turn).toBe(1);
    await vi.waitFor(() => expect(h.textOf(h.latest('om_1'))).toContain(recalledText));
  });
});

describe('收口出错时不丢消息，也不让队列一直停着', () => {
  const merged = async () => {
    const h = await harness();
    await h.accepted('om_0', '前面的事', bob);
    await h.accepted('om_1', '先说一半');
    await h.accepted('om_2', '再补一半');
    vi.spyOn(h.runtime, 'dispatchRequest').mockRejectedValueOnce(new Error('ledger busy'));
    return h;
  };
  it('没能去掉并进去的内容：按合并后的内容执行，卡上写明撤回没有生效', async () => {
    const h = await merged();
    await h.recall('om_1');
    await vi.waitFor(() => expect(h.textOf(h.latest('om_2'))).toContain('撤回没有生效'));
    h.finishAll();
    await vi.waitFor(() => expect(h.sent.filter(card => card.taskId === 'om_2')).toHaveLength(2));
    expect(h.prompts).toHaveLength(2);
    expect(h.prompts[1]).toContain('先说一半');
  });
  it('没能把前一条接回来：在它的卡上说明没有执行，请重新发送', async () => {
    const h = await merged();
    await h.recall('om_2');
    await vi.waitFor(() => expect(h.textOf(h.latest('om_1'))).toMatch(/没有执行.*重新发送/s));
    expect(await h.queue()).toEqual([]);
  });
});

it('只换用户请求那一段：材料里重复出现同样的话不受影响，定位不到就不换', () => {
  const part = (content: string, kind: 'user_request' | 'reference' = 'user_request', prefix?: string) => ({ kind, trustScope: 'x', content, ...(prefix ? { prefix } : {}) });
  const parts = [part('好', 'reference'), part('好', 'user_request', '\n')];
  expect(replaceUserRequest({ agentPrompt: '好\n好', promptParts: parts }, '好', '不好')).toEqual({ agentPrompt: '好\n不好', promptParts: [parts[0], part('不好', 'user_request', '\n')] });
  expect(replaceUserRequest({ agentPrompt: '好，好' }, '好', '不好')).toBeUndefined();
  expect(replaceUserRequest({ agentPrompt: '背景：$& 做甲' }, '做甲', '做$&乙')).toEqual({ agentPrompt: '背景：$& 做$&乙' });
  expect(replaceUserRequest({ agentPrompt: '别的', promptParts: [part('别的')] }, '做甲', '做乙')).toBeUndefined();
});

describe('修改还在排队的消息', () => {
  const notApplied = '修改没有生效';
  const queuedBehind = async (text = '旧的第二件事') => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await h.accepted('om_2', text, bob);
    return h;
  };
  it('换成新内容，位置不变，卡上注明；旧内容不执行，不多发卡', async () => {
    const h = await queuedBehind();
    await h.accepted('om_3', '第三件事');
    const before = h.sent.length;
    await h.edit('om_2', '新的第二件事', bob);
    expect(await h.queue()).toEqual(['新的第二件事', '第三件事']);
    await vi.waitFor(() => { expect(h.textOf(h.latest('om_2'))).toContain('要等当前这一轮结束'); expect(h.textOf(h.latest('om_2'))).toContain(appliedText); });
    expect(h.textOf(h.latest('om_2'))).not.toContain('重启');
    expect(h.sent).toHaveLength(before);
    h.finishAll();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(3));
    expect(h.prompts[1]).toContain('新的第二件事');
    expect(h.prompts.join()).not.toContain('旧的第二件事');
    expect(h.prompts[2]).toContain('第三件事');
    await vi.waitFor(() => expect(h.sent.filter(card => card.taskId === 'om_2')).toHaveLength(2));
    await h.coordinator.reconcile(h.config);
    expect(h.sent.filter(card => card.taskId === 'om_2')).toHaveLength(2);
  });

  it('连改几次按更新时间取最后一版，旧的一版晚到时忽略；改完又撤回则都不执行', async () => {
    const h = await queuedBehind('版本一');
    await h.accepted('om_3', '草稿一');
    await Promise.all([h.edit('om_2', '版本三', bob, 300), h.edit('om_2', '版本二', bob, 200), h.edit('om_3', '草稿二')]);
    await h.recall('om_3');
    await vi.waitFor(async () => expect(await h.queue()).toEqual(['版本三']));
    // 最后一版没能生效时，更早的一版晚到也不能顶上来。
    await h.edit('om_2', '/new', bob, 500);
    await h.edit('om_2', '版本四', bob, 400);
    expect(await h.queue()).toEqual(['版本三']);
    h.finishAll();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2));
    await h.settle();
    expect(h.prompts).toHaveLength(2);
  });

  it('还在准备时修改：保持原样并说明；改来改去也只执行收到时的内容', async () => {
    const h = await harness();
    const reply = h.service.reply.getMockImplementation()!;
    let send!: () => void;
    h.service.reply.mockImplementationOnce(async input => { await new Promise<void>(done => { send = done; }); return reply(input); });
    await h.receive(event('om_1', '内容甲'));
    await vi.waitFor(() => expect(send).toBeTruthy());
    await h.edit('om_1', '内容乙');
    expect((await h.record('om_1'))?.changeNote).toContain(notApplied);
    await h.edit('om_1', '内容甲');
    expect((await h.record('om_1'))?.changeNote).toBeUndefined();
    await h.edit('om_1', '内容丙');
    send();
    await vi.waitFor(() => expect(h.textOf(h.latest('om_1'))).toContain(notApplied));
    h.finishAll();
    await vi.waitFor(async () => expect(await h.statusOf('内容')).toEqual(['completed']));
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain('内容甲');
  });

  it.each([['om_1', '先说新的一半'], ['om_2', '再补新的一半']])('已经合并的，改 %s 都保持原样并在卡上说明', async (id, text) => {
    const h = await harness();
    await h.accepted('om_0', '前面的事', bob);
    await h.accepted('om_1', '先说一半');
    await h.accepted('om_2', '再补一半');
    await h.edit(id, text);
    await vi.waitFor(() => expect(h.textOf(h.latest('om_2'))).toMatch(new RegExp(`${notApplied}.*合并`)));
    expect(await h.queue()).toEqual(['先说一半\n\n再补一半']);
  });

  it('当作插话处理过的：保持原样并说明', async () => {
    const h = await harness({ steer: async () => 'promptRequired', configPatch: { steerOwnMessages: true } });
    await h.accepted('om_1', '第一件事');
    await vi.waitFor(() => expect(h.live('om_1')?.state).toBe('running'));
    await h.accepted('om_2', '补充一句');
    await h.edit('om_2', '补充另一句');
    await vi.waitFor(() => expect(h.textOf(h.latest('om_2'))).toMatch(new RegExp(`${notApplied}.*插话`)));
    expect(await h.queue()).toEqual(['补充一句']);
  });

  it('账本已经接收、入站记录还没写完：保持原样，仍执行一次', async () => {
    const h = await queuedBehind();
    const key = `lark.inbox.${h.config.appId}.om_2`;
    const { taskId: _task, ...unfinished } = JSON.parse((await h.repos.config.get(key))!);
    await h.repos.config.set(key, JSON.stringify({ ...unfinished, state: 'received' }));
    await h.edit('om_2', '新的第二件事', bob);
    await vi.waitFor(() => expect(h.textOf(h.latest('om_2'))).toContain(notApplied));
    h.finishAll();
    await vi.waitFor(async () => expect(await h.statusOf('旧的第二件事')).toEqual(['completed']));
    expect(h.prompts).toHaveLength(2);
  });

  it('私聊消息刚发出就修改：听得到这次修改，内容保持原样并说明', async () => {
    const h = await harness();
    const p2p = { chatId: 'oc_p2p', chatType: 'p2p' as const, threadId: undefined, rootId: undefined, mentions: [] };
    const original = event('om_p', '', { ...p2p, content: JSON.stringify({ text: '私聊旧内容' }) });
    const received = h.receive(original);
    await received;
    expect((await h.record('om_p'))?.state).toBe('unrouted');
    expect(await h.coordinator.awaitsEdit('om_p', h.config.appId)).toBe(true);
    await h.edit('om_p', '', { ...p2p, content: JSON.stringify({ text: '私聊新内容' }) });
    await vi.waitFor(() => expect(h.live('om_p')?.runtimeTaskId).toBeTruthy());
    await vi.waitFor(() => expect(h.textOf(h.latest('om_p'))).toMatch(new RegExp(`${notApplied}|${appliedText}`)));
    h.finishAll();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    expect(h.prompts[0]).toContain('私聊旧内容');
  });

  it.each([
    ['改成命令', '/new 换个会话', {}, '命令'],
    ['改成控制短语', '停', {}, '命令'],
    ['去掉 @', '', { content: JSON.stringify({ text: '新内容' }), mentions: [] }, '没有 @'],
    ['清空', '', {}, '没有内容'],
    ['改成图片消息', '', { messageType: 'image', content: '{"image_key":"img_3"}' }, '文字'],
    ['加了图片', '', { messageType: 'post', content: JSON.stringify({ title: '', content: [[{ tag: 'at', user_id: '@_user_1', user_name: 'Dock' }, { tag: 'text', text: '见图' }, { tag: 'img', image_key: 'img_2' }]] }) }, '文字']
  ])('%s：不执行新内容，保留旧内容，卡上说明没有生效', async (_name, text, patch, reason) => {
    const h = await queuedBehind();
    await h.edit('om_2', text, { ...bob, ...patch });
    await vi.waitFor(() => expect(h.textOf(h.latest('om_2'))).toMatch(new RegExp(`${notApplied}.*${reason}`)));
    expect(await h.statusOf('旧的第二件事')).toEqual(['queued']);
    h.finishAll();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2));
    expect(h.prompts[1]).toContain('旧的第二件事');
  });

  it('话题里没 @ 的续聊排队后修改（仍然没 @）：执行新内容，不会两版都不执行', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    const plain = (text: string) => ({ content: JSON.stringify({ text }), mentions: [], ...bob });
    await h.repos.config.set(`lark.inbox.${h.config.appId}.om_2`, JSON.stringify({ appId: h.config.appId, event: { ...event('om_2', '', plain('旧的续聊')), authorization: { strength: 'context', via: 'thread_continuation' } }, boot: 'previous', state: 'received',
      receivedAt: new Date().toISOString(), request: { prompt: '旧的续聊', scopeId: (await h.record('om_1'))!.request!.scopeId, resources: [] } }));
    await h.coordinator.handle((await h.record('om_2'))!.event, h.config, true, true);
    await vi.waitFor(async () => expect(await h.queue()).toEqual(['旧的续聊']));
    await vi.waitFor(async () => expect((await h.record('om_2'))?.state).toBe('accepted'));
    await h.edit('om_2', '', plain('新的续聊'));
    expect(await h.queue()).toEqual(['新的续聊']);
    h.finishAll();
    await vi.waitFor(async () => expect(await h.statusOf('新的续聊')).toEqual(['completed']));
    expect(h.prompts.join()).not.toContain('旧的续聊');
  });

  it('已经开始执行：不改变执行，也不改卡、不发消息', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await vi.waitFor(() => expect(h.live('om_1')?.state).toBe('running'));
    const sent = h.sent.length;
    await h.edit('om_1', '改了主意');
    await h.settle();
    expect(h.sent).toHaveLength(sent);
    expect(h.cardsOf('om_1').some(card => h.textOf(card).includes('修改'))).toBe(false);
    expect((await h.tasks()).map(task => task.prompt)).toEqual(['第一件事']);
  });

  it('内容没变、或不是原作者的修改：忽略', async () => {
    const h = await queuedBehind('第二件事');
    const cards = h.cardsOf('om_2').length;
    await h.edit('om_2', '第二件事', bob);
    await h.edit('om_2', '别人改的', { senderOpenId: 'ou_alice' });
    await h.settle();
    expect((await h.tasks()).map(task => task.prompt)).toEqual(['第一件事', '第二件事']);
    expect(h.cardsOf('om_2')).toHaveLength(cards);
  });

  it('修改后整个服务重启：只执行新内容，一次，结果照常送达', async () => {
    const h = await harness();
    h.runtime.setQueueHeld(true);
    await h.accepted('om_2', '旧的第二件事', bob);
    await h.edit('om_2', '新的第二件事', bob);
    await vi.waitFor(() => expect(h.textOf(h.latest('om_2'))).toContain(appliedText));
    h.finishAll();
    await h.reboot();
    await h.coordinator.reconcile(h.config);
    await vi.waitFor(() => expect(h.sent.filter(card => card.taskId === 'om_2')).toHaveLength(2));
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain('新的第二件事');
  });

  it.each([['换好之后', true, '新的第二件事', appliedText], ['换之前', false, '旧的第二件事', notApplied]] as const)('账本%s、入站记录写完之前退出：重启后只执行一版，卡上如实说明', async (_name, applied, text, note) => {
    const h = await queuedBehind();
    const dispatch = h.runtime.dispatchRequest.bind(h.runtime);
    vi.spyOn(h.runtime, 'dispatchRequest').mockImplementationOnce(async (...args) => { if (applied) await dispatch(...args); h.coordinator.stop(); return new Promise(() => {}); });
    void h.edit('om_2', '新的第二件事', bob);
    await vi.waitFor(() => expect(h.runtime.dispatchRequest).toHaveBeenCalled());
    await h.settle();
    await h.restart();
    expect(await h.queue()).toEqual([text]);
    await vi.waitFor(() => expect(h.textOf(h.latest('om_2'))).toContain(note));
    h.finishAll();
    await vi.waitFor(() => expect(h.sent.filter(card => card.taskId === 'om_2')).toHaveLength(2));
    await h.coordinator.reconcile(h.config);
    expect(h.sent.filter(card => card.taskId === 'om_2')).toHaveLength(2);
    expect(h.prompts).toHaveLength(2);
    expect((await h.record('om_2'))?.edit).toBeUndefined();
  });

  it('换的那一刻旧内容已经开始：继续执行旧内容，过程和结果照常更新', async () => {
    const h = await queuedBehind();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    const dispatch = h.runtime.dispatchRequest.bind(h.runtime);
    vi.spyOn(h.runtime, 'dispatchRequest').mockImplementationOnce(async (...args) => {
      h.finish();
      await vi.waitFor(async () => expect(await h.statusOf('旧的第二件事')).toEqual(['running']));
      return dispatch(...args);
    });
    await h.edit('om_2', '新的第二件事', bob);
    h.finishAll();
    await vi.waitFor(() => expect(h.sent.filter(card => card.taskId === 'om_2')).toHaveLength(2));
    expect(h.prompts).toHaveLength(2);
    expect(h.prompts[1]).toContain('旧的第二件事');
  });

  it('修改时已经没有权限：旧内容和新内容都不执行，卡上写明原因', async () => {
    const h = await harness({ configPatch: { allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }, { openId: 'ou_bob', name: 'Bob' }] } });
    await h.accepted('om_1', '第一件事');
    await h.accepted('om_2', '旧的第二件事', bob);
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([{ ...h.config, allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }] }]));
    await h.edit('om_2', '新的第二件事', bob);
    await vi.waitFor(() => expect(h.textOf(h.latest('om_2'))).toMatch(/没有权限.*都没有执行/));
    h.finishAll();
    await h.settle();
    expect(h.prompts).toHaveLength(1);
    await h.coordinator.reconcile(h.config);
    expect(h.sent.filter(card => card.taskId === 'om_2')).toHaveLength(1);
  });

  it('换上新内容之后点取消、重新执行，都按新内容', async () => {
    const h = await queuedBehind();
    await h.edit('om_2', '新的第二件事', bob);
    await vi.waitFor(() => expect(h.live('om_2')?.requestUpdate).toBeTruthy());
    const task = h.live('om_2')!;
    await h.runtime.cancelQueued(task.sessionId!, task.runtimeTaskId!, 'ou_bob');
    await vi.waitFor(() => expect(h.live('om_2')?.finalDeliveryState).toBe('delivered'));
    expect(await h.coordinator.handleAction({ action: 'retry', task_id: 'om_2', turn: String(task.turn) }, 'ou_bob', { messageId: task.finalMessageId!, chatId: 'oc_group' })).toMatchObject({ type: 'success' });
    await vi.waitFor(async () => expect(await h.queue()).toEqual(['新的第二件事']));
    h.finishAll();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2));
    expect(h.prompts[1]).toContain('新的第二件事');
    expect(h.prompts[1]).not.toContain('旧的第二件事');
  });

  it('只有请求还没开始的消息才需要没 @ 的修改事件', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await vi.waitFor(() => expect(h.live('om_1')?.state).toBe('running'));
    await h.accepted('om_2', '第二件事', bob);
    expect(await h.coordinator.awaitsEdit('om_1', h.config.appId)).toBe(false);
    expect(await h.coordinator.awaitsEdit('om_2', h.config.appId)).toBe(true);
    expect(await h.coordinator.awaitsEdit('om_unknown', h.config.appId)).toBe(false);
  });
});

it.each(['/tasks', '/status', '/stop', '/new'])('单聊菜单发出的「%s」就是一条没有 @ 的普通文字消息，按命令处理，不建任务', async command => {
  const h = await harness();
  await h.receive({ messageId: 'om_menu', chatId: 'oc_p2p', chatType: 'p2p', createTime: String(Date.now()), senderOpenId: 'ou_alice', senderType: 'user', messageType: 'text', content: JSON.stringify({ text: command }), mentions: [] });
  await vi.waitFor(async () => expect(await h.record('om_menu')).toMatchObject({ state: 'accepted', reason: command === '/tasks' ? 'workflow_handled' : 'command_handled' }));
  expect(h.sent).toHaveLength(1);
  expect(await h.tasks()).toEqual([]);
});
