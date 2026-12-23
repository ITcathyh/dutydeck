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
  const runtime = new DutydeckRuntime(repos, {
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
  const agent: AgentConfig = { id: 'mock', name: 'Mock Agent', command: process.execPath, args: [], protocol: 'acp', cwd, env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
  await runtime.initialize([agent]);
  const config: StoredLarkConfig = { appId: 'cli_changes', appSecret: 'fake-secret', workspace: cwd, defaultAgentId: 'mock', permissionMode: 'ask', listening: true,
    fullTrustConfirmed: true, preInjectPrompt: '', structuredAskCards: false, groupCardMention: false, groupToolsEnabled: false, groupToolsAllowSend: false,
    pushIntervalMs: 1_000, hideTraceOnComplete: false, allowedUsers: [], allowedEmails: [], allowedBots: [], peerBotsAllowed: false,
    highRiskAllowedUsers: [], highRiskAllowedEmails: [], highRiskPattern: 'dangerous', riskControlMode: 'off', ...options.configPatch };
  await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));

  let nextCard = 0;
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
    repos, runtime, config, service, log, sent, updates, prompts,
    get coordinator() { return coordinator; },
    finish: () => gates.shift()?.(),
    finishAll: () => { open = true; for (const done of gates.splice(0)) done(); },
    textOf: (card: any) => `${card?.markdown ?? ''}${JSON.stringify(card?.elements ?? [])}`,
    cardsOf: (id: string) => [...sent, ...updates].filter(card => card.taskId === id),
    /** 这条消息此刻的卡：最后一次更新，没更新过就是首卡。 */
    latest: (id: string) => updates.filter(card => card.taskId === id).at(-1) ?? sent.filter(card => card.taskId === id).at(-1),
    tasks: async () => { const sessions = await runtime.listSessions(); return sessions.length ? runtime.getTasks(sessions[0]!.id) : []; },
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
    edit: (id: string, text: string, patch: Partial<LarkMessageEvent> = {}) => coordinator.handleEdited(event(id, text, patch), config),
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
  it('修改前一条：合并的那条换成新内容', async () => {
    const h = await merged();
    await h.edit('om_1', '先说新的一半');
    await vi.waitFor(async () => expect((await h.tasks()).filter(task => task.status === 'queued').map(task => task.prompt)).toEqual(['先说新的一半\n\n再补一半']));
    await vi.waitFor(() => expect(h.textOf(h.latest('om_2'))).toContain(appliedText));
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

describe('修改还没开始执行的消息', () => {
  it('排队中的换成新内容，位置不变，卡上注明；旧内容不执行，不多发卡', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await h.accepted('om_2', '旧的第二件事', bob);
    await h.accepted('om_3', '第三件事');
    const before = h.sent.length;
    await h.edit('om_2', '新的第二件事', bob);
    await vi.waitFor(async () => expect((await h.tasks()).filter(task => task.status === 'queued').map(task => task.prompt)).toEqual(['新的第二件事', '第三件事']));
    await vi.waitFor(() => { expect(h.textOf(h.latest('om_2'))).toContain('要等当前这一轮结束'); expect(h.textOf(h.latest('om_2'))).toContain(appliedText); });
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

  it('连改两次只执行最后一次；改完又撤回则都不执行', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await h.accepted('om_2', '版本一', bob);
    await h.accepted('om_3', '草稿一');
    await Promise.all([h.edit('om_2', '版本二', bob), h.edit('om_2', '版本三', bob), h.edit('om_3', '草稿二')]);
    await h.recall('om_3');
    await vi.waitFor(async () => expect((await h.tasks()).filter(task => task.status === 'queued').map(task => task.prompt)).toEqual(['版本三']));
    h.finishAll();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2));
    await h.settle();
    expect(h.prompts).toHaveLength(2);
  });

  it('下载附件期间修改：执行新内容，仍排在后发的消息前面', async () => {
    const h = await harness();
    let download!: () => void;
    h.service.downloadMessageResource.mockImplementationOnce(() => new Promise(done => { download = () => done({ data: new Uint8Array([1]), contentType: 'image/png' }); }));
    const post = (text: string) => ({ messageType: 'post', content: JSON.stringify({ title: '', content: [[{ tag: 'at', user_id: '@_user_1', user_name: 'Dock' }, { tag: 'text', text }, { tag: 'img', image_key: 'img_1' }]] }) });
    await h.receive(event('om_1', '', post('看图旧要求')));
    await vi.waitFor(() => expect(h.service.downloadMessageResource).toHaveBeenCalled());
    await h.receive(event('om_2', '后发的事', bob));
    await vi.waitFor(() => expect(h.live('om_2')).toBeTruthy());
    await h.edit('om_1', '', post('看图新要求'));
    download();
    await vi.waitFor(async () => expect((await h.tasks()).length).toBe(2));
    h.finishAll();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2));
    expect(h.prompts[0]).toContain('看图新要求');
    expect(h.prompts[1]).toContain('后发的事');
    expect(h.prompts.join()).not.toContain('看图旧要求');
  });

  it('修改后、换上新内容之前又 /cancel：以取消为准，都不执行', async () => {
    const h = await harness();
    let download!: () => void;
    h.service.downloadMessageResource.mockImplementationOnce(() => new Promise(done => { download = () => done({ data: new Uint8Array([1]), contentType: 'image/png' }); }));
    const post = (text: string) => ({ messageType: 'post', content: JSON.stringify({ title: '', content: [[{ tag: 'at', user_id: '@_user_1', user_name: 'Dock' }, { tag: 'text', text }, { tag: 'img', image_key: 'img_1' }]] }) });
    await h.receive(event('om_1', '', post('看图旧要求')));
    await vi.waitFor(() => expect(h.service.downloadMessageResource).toHaveBeenCalled());
    await h.edit('om_1', '', post('看图新要求'));
    await h.receive(event('om_2', '/cancel'));
    download();
    await vi.waitFor(async () => expect((await h.record('om_2'))?.state).toBe('accepted'));
    await h.settle();
    const tasks = await h.tasks();
    expect(tasks.filter(task => task.status !== 'cancelled')).toEqual([]);
    expect(h.prompts).toEqual([]);
  });

  it('换上的新内容被接收后不再留着接替关系，之后重试按普通的新一轮排到队尾', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await h.accepted('om_2', '旧的第二件事', bob);
    await h.edit('om_2', '新的第二件事', bob);
    await vi.waitFor(async () => expect(await h.record('om_2')).toMatchObject({ state: 'accepted' }));
    expect(await h.record('om_2')).not.toHaveProperty('replaces');
  });

  it('加了图片：按新内容执行并带上图片', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await h.accepted('om_2', '第二件事', bob);
    await h.edit('om_2', '', { ...bob, messageType: 'post', content: JSON.stringify({ title: '', content: [[{ tag: 'at', user_id: '@_user_1', user_name: 'Dock' }, { tag: 'text', text: '第二件事，见图' }, { tag: 'img', image_key: 'img_2' }]] }) });
    await vi.waitFor(() => expect(h.service.downloadMessageResource).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(h.textOf(h.latest('om_2'))).toContain(appliedText));
  });

  it.each([
    ['改成命令', '/new 换个会话', {}, '命令'],
    ['改成控制短语', '停', {}, '命令'],
    ['去掉 @', '', { content: JSON.stringify({ text: '新内容' }), mentions: [] }, '没有 @'],
    ['清空', '', {}, '没有内容'],
    ['改成图片消息', '', { messageType: 'image', content: '{"image_key":"img_3"}' }, '文字消息']
  ])('%s：不执行新内容，保留旧内容，卡上说明没有生效', async (_name, text, patch, reason) => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await h.accepted('om_2', '旧的第二件事', bob);
    await h.edit('om_2', text, { ...bob, ...patch });
    await vi.waitFor(() => expect(h.textOf(h.latest('om_2'))).toMatch(new RegExp(`修改没有生效.*${reason}`)));
    expect(await h.statusOf('旧的第二件事')).toEqual(['queued']);
    h.finishAll();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2));
    expect(h.prompts[1]).toContain('旧的第二件事');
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
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await h.accepted('om_2', '第二件事', bob);
    const cards = h.cardsOf('om_2').length;
    await h.edit('om_2', '第二件事', bob);
    await h.edit('om_2', '别人改的', { senderOpenId: 'ou_alice' });
    await h.settle();
    expect((await h.tasks()).map(task => task.prompt)).toEqual(['第一件事', '第二件事']);
    expect(h.cardsOf('om_2')).toHaveLength(cards);
  });

  it('修改后重启：只执行新内容，一次', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await h.accepted('om_2', '旧的第二件事', bob);
    await h.edit('om_2', '新的第二件事', bob);
    await vi.waitFor(async () => expect(await h.statusOf('新的第二件事')).toEqual(['queued']));
    await vi.waitFor(async () => expect((await h.record('om_2'))?.state).toBe('accepted'));
    await h.restart();
    h.finishAll();
    await vi.waitFor(async () => expect(await h.statusOf('新的第二件事')).toEqual(['completed']));
    expect(h.prompts).toHaveLength(2);
    expect(h.prompts.join()).not.toContain('旧的第二件事');
  });

  it('记下修改后、替换之前退出：重启后接着替换', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await h.accepted('om_2', '旧的第二件事', bob);
    const key = `lark.inbox.${h.config.appId}.om_2`;
    const next = event('om_2', '新的第二件事', bob);
    await h.repos.config.set(key, JSON.stringify({ ...JSON.parse((await h.repos.config.get(key))!), edit: { event: { ...next, authorization: { strength: 'explicit', via: 'mention' } }, prompt: '新的第二件事', resources: [], note: '原消息已修改，按修改后的内容执行。' } }));
    await h.restart();
    await vi.waitFor(async () => expect((await h.tasks()).filter(task => task.status === 'queued').map(task => task.prompt)).toEqual(['新的第二件事']));
    expect((await h.record('om_2'))?.edit).toBeUndefined();
  });

  it('修改时已经没有权限：旧内容和新内容都不执行，卡上写明', async () => {
    const h = await harness({ configPatch: { allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }, { openId: 'ou_bob', name: 'Bob' }] } });
    await h.accepted('om_1', '第一件事');
    await h.accepted('om_2', '旧的第二件事', bob);
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([{ ...h.config, allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }] }]));
    await h.edit('om_2', '新的第二件事', bob);
    await vi.waitFor(() => expect(h.textOf(h.latest('om_2'))).toContain('没有执行'));
    h.finishAll();
    await h.settle();
    expect(h.prompts).toHaveLength(1);
    expect((await h.record('om_2'))?.state).toBe('failed');
  });

  it('只有还没开始执行的消息才需要没 @ 的修改事件', async () => {
    const h = await harness();
    await h.accepted('om_1', '第一件事');
    await vi.waitFor(() => expect(h.live('om_1')?.state).toBe('running'));
    await h.accepted('om_2', '第二件事', bob);
    expect(h.coordinator.awaitsEdit('om_1')).toBe(false);
    expect(h.coordinator.awaitsEdit('om_2')).toBe(true);
    expect(h.coordinator.awaitsEdit('om_unknown')).toBe(false);
  });
});

it.each(['/tasks', '/status', '/stop', '/new'])('单聊菜单发出的「%s」就是一条没有 @ 的普通文字消息，按命令处理，不建任务', async command => {
  const h = await harness();
  await h.receive({ messageId: 'om_menu', chatId: 'oc_p2p', chatType: 'p2p', createTime: String(Date.now()), senderOpenId: 'ou_alice', senderType: 'user', messageType: 'text', content: JSON.stringify({ text: command }), mentions: [] });
  await vi.waitFor(async () => expect(await h.record('om_menu')).toMatchObject({ state: 'accepted', reason: command === '/tasks' ? 'workflow_handled' : 'command_handled' }));
  expect(h.sent).toHaveLength(1);
  expect(await h.tasks()).toEqual([]);
});
