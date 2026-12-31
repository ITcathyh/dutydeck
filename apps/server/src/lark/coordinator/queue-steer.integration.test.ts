import { TestLarkCoordinator } from './test-fixture.js';
// 排队、插话与中断的协调器级回归：排队卡上的插队按钮与审批提示、同一人连发的合并、
// /new /cancel /stop /steer /queue 与卡片按钮统一的中断口径、升级排空期间的排队说明。
//
// 与 chat-commands.test.ts 同样接真实 DutydeckRuntime + SQLite，只把飞书网络层换成内存桩：
// 这些行为的价值全在「真的改了队列、真的中断了那一轮」，只 mock runtime 的测试证明不了。
import { defaultDriverProviders } from '../../driver-providers.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../../tests/support/wait-for-defaults.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime, type AgentDriver } from '@dutydeck/runtime';
import { permissionOperation, type AgentConfig } from '@dutydeck/shared';
import { LarkMessageCoordinator } from './coordinator.js';
import { queuedAheadOf, readQueueTasks } from './queued-turns.js';
import { larkBotsConfigKey, type StoredLarkConfig } from '../../bots/config.js';
import { setLarkPluginCommands } from '../commands/plugin-commands.js';
import { PluginCommandRegistry } from '../../plugins/commands.js';
import { buildLarkCard, publishedProgress } from '../cards/layout.js';
import { LarkTaskInbox, type LarkInboxRecord } from '../inbox/task-inbox.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { LarkInteraction } from '../workflow/types.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const event = (id: string, text: string, patch: Partial<LarkMessageEvent> = {}): LarkMessageEvent => ({
  messageId: id, chatId: 'oc_group', chatType: 'group', threadId: 'omt_topic', rootId: 'om_root',
  senderOpenId: 'ou_alice', senderType: 'user', messageType: 'text', content: JSON.stringify({ text }),
  mentions: [{ key: '@_user_1', name: 'Dock', openId: 'ou_bot' }], ...patch
});

/** 白名单里登记了显示名：拒绝文案据此写出发起人是谁。 */
const named: Partial<StoredLarkConfig> = { allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }, { openId: 'ou_bob', name: 'Bob' }] };

async function harness(options: { configPatch?: Partial<StoredLarkConfig>; steer?: AgentDriver['steer']; permissionPrompt?: string; automation?: unknown; hold?: (prompt: string) => Promise<void> | undefined } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-lark-queue-steer-'));
  // 共享夹具每用例独立内存库（唯一连接）；restart() 只重建 coordinator 并复用同一 runtime/repos，不重开数据库文件。
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  let release: (() => void) | undefined;
  const gate = new Promise<void>(done => { release = done; });
  const prompts: string[] = [];
  let reportProgress: (text: string) => void;
  let emitStatus: (data: Record<string, unknown>) => void;
  const resolvePermission = vi.fn();
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(),
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
    driverFactory: (_config, _protocol, emit) => {
      // 每一轮一个序号：被中断的那一轮不能再替后面的轮次报完成。中断时立刻结束这一轮的 send。
      let current = 0;
      reportProgress = text => emit({ type: 'text', data: { text } });
      emitStatus = data => emit({ type: 'status', data });
      let approval: (() => void) | undefined;
      let abort: (() => void) | undefined;
      let stopped = false;
      const cancel = () => { current++; abort?.(); abort = undefined; emit({ type: 'completed', data: { stopReason: 'cancelled' } }); };
      const driver: AgentDriver = {
        start: async () => {}, resume: async () => {},
        // /new 结束旧会话要确认执行进程真的退出了。
        stop: async () => { stopped = true; cancel(); }, isStopped: async () => stopped, interrupt: async () => cancel(),
        send: async prompt => {
          const mine = ++current;
          prompts.push(prompt);
          const aborted = new Promise<void>(done => { abort = done; });
          if (options.permissionPrompt && prompt.includes(options.permissionPrompt)) {
            emit({ type: 'permission_request', data: { id: 'native_permission', title: '修改 config/app.yaml', status: 'pending', operation: permissionOperation('acp_tool_call', 'edit', {}, [], [{ path: 'config/app.yaml' }]), options: [{ id: 'once', label: '一次', kind: 'allow_once' }] } });
            await Promise.race([new Promise<void>(done => { approval = done; }), aborted]);
            if (mine !== current) return;
          }
          // 所有轮次默认挂在同一道闸门上，后续消息才会真的排队；按轮次覆盖可构造 A→B 翻页竞态。
          await Promise.race([options.hold?.(prompt) ?? gate, aborted]);
          if (mine !== current) return;
          emit({ type: 'text', data: { text: '已处理。' } });
          emit({ type: 'completed', data: { stopReason: 'end_turn' } });
        },
        resolvePermission: async (id, approved) => {
          resolvePermission(id, approved);
          emit({ type: 'permission_request', data: { id, title: '修改 config/app.yaml', status: approved ? 'approved' : 'rejected', options: [{ id: 'once', label: '一次', kind: 'allow_once' }] } });
          approval?.(); approval = undefined;
          return true;
        },
        ...(options.steer ? { steer: options.steer } : {})
      };
      return driver;
    }
  });
  const agent: AgentConfig = { id: 'mock', name: 'Mock Agent', command: process.execPath, args: [], protocol: 'acp', cwd, env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
  await runtime.initialize([agent]);
  const steerQueued = vi.spyOn(runtime, 'steerQueued');

  const config: StoredLarkConfig = { appId: 'cli_queue', appSecret: 'fake-secret', workspace: cwd, defaultAgentId: 'mock', permissionMode: 'ask', listening: true,
    fullTrustConfirmed: true, preInjectPrompt: '', structuredAskCards: false, groupCardMention: false, groupToolsEnabled: false, groupToolsAllowSend: false,
    pushIntervalMs: 1_000, hideTraceOnComplete: false, allowedUsers: [], allowedEmails: [], allowedBots: [], peerBotsAllowed: false,
    highRiskAllowedUsers: [], highRiskAllowedEmails: [], highRiskPattern: 'dangerous', riskControlMode: 'off', ...options.configPatch };
  await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));

  let nextCard = 0;
  const cards: any[] = [];
  const createCard = async (input: any) => { cards.push(input); return { messageId: `om_card_${++nextCard}` }; };
  const service = {
    send: vi.fn(createCard), reply: vi.fn(createCard),
    uploadFile: vi.fn(async () => 'file_x'), replyFile: vi.fn(createCard), sendFile: vi.fn(createCard),
    update: vi.fn(async (input: any) => { cards.push(input); return { messageId: input.messageId }; }),
    addReaction: vi.fn(async (messageId: string) => ({ messageId, reactionId: `reaction_${messageId}` })),
    deleteReaction: vi.fn(async () => {}), getUserEmails: vi.fn(async () => [] as string[]),
    listChatMembers: vi.fn(async () => ({ items: [{ memberId: 'ou_alice' }, { memberId: 'ou_bob' }], hasMore: false })),
    getMessageLink: vi.fn(async (id: string) => `https://example.test/message/${id}`),
    listChatMessages: vi.fn(async () => ({ items: [] as any[], hasMore: false })),
    getMessage: vi.fn(async (id: string) => ({ messageId: id, chatId: 'oc_group', messageType: 'text', rawContent: '{"text":""}', sender: { type: 'user' }, mentions: [] })),
    getMessageItems: vi.fn(async () => [] as any[]),
    downloadMessageResource: vi.fn(async () => ({ data: new Uint8Array(), contentType: 'text/plain' })),
    readDocument: vi.fn(async (url: string) => ({ url, title: '', text: '' }))
  };
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const createCoordinator = () => new TestLarkCoordinator(runtime, service as any, log, Math.random, 'ou_bot', undefined, repos.channelMappings, async () => 'group', undefined, undefined,
    { store: repos.config, ...(options.automation ? { automation: options.automation as any } : {}) });
  const coordinator = createCoordinator();
  await coordinator.initializeWorkflows(config);
  await coordinator.startReconciliation(config);
  const restarted: LarkMessageCoordinator[] = [];
  cleanups.push(async () => { coordinator.stop(); for (const item of restarted) item.stop(); release?.(); await runtime.shutdown(); repos.close(); await rm(cwd, { recursive: true, force: true }); });
  /** 模拟服务重启：旧协调器停下（手上没做完的就此作废），新协调器从持久化状态恢复。runtime 与数据库沿用。 */
  const restart = async () => {
    coordinator.stop();
    const next = createCoordinator();
    restarted.push(next);
    await next.initializeWorkflows(config);
    await next.startReconciliation(config);
    return next;
  };

  const markdownOf = (card: any) => String(card?.markdown ?? '') + JSON.stringify(card?.elements ?? []);
  const receiptNamed = (taskName: string) => cards.filter(card => card.readOnly === true && card.taskName === taskName).at(-1);
  /** 某条消息的任务卡最新一版（首卡、派发后的排队 PATCH、心跳帧都算）。 */
  const latestCard = (taskId: string) => cards.filter(card => card.taskId === taskId && !card.taskName?.startsWith('/')).at(-1);
  /** 按渲染后的卡片取操作区按钮文案，顺序即卡上的顺序。 */
  const buttonsOf = (card: any) => {
    const labels: string[] = [];
    const walk = (node: any) => {
      if (Array.isArray(node)) node.forEach(walk);
      else if (node && typeof node === 'object') {
        if (node.tag === 'button' && node.behaviors?.some((behavior: any) => behavior.type === 'callback' && behavior.value?.action)) labels.push(node.text?.content);
        Object.values(node).forEach(walk);
      }
    };
    walk(buildLarkCard(card));
    return labels;
  };
  /** 等某条排队卡出现指定文字，返回那一版。 */
  const waitCard = (taskId: string, text: string) => vi.waitFor(() => {
    const found = cards.filter(card => card.taskId === taskId && markdownOf(card).includes(text)).at(-1);
    if (!found) throw new Error(`${taskId} 的卡片没有出现「${text}」`);
    return found;
  }, { timeout: 6_000, interval: 50 });
  const dispatch = async (id: string, text: string, senderOpenId = 'ou_alice', patch: Partial<LarkMessageEvent> = {}) => {
    await coordinator.handle(event(id, text, { senderOpenId, ...patch }), config);
    await vi.waitFor(async () => {
      const [session] = await runtime.listSessions();
      expect((await runtime.getTasks(session!.id)).some(task => task.prompt.includes(text))).toBe(true);
    });
  };
  const sessionId = async () => (await runtime.listSessions())[0]!.id;
  const runtimeTask = async (text: string) => (await runtime.getTasks(await sessionId())).find(task => task.prompt.includes(text));
  const interactions = async () => (await repos.config.list!(`lark.interaction.${config.appId}.`)).map(row => JSON.parse(row.value) as LarkInteraction);
  const task = (id: string) => coordinator.parts.state.tasks.get(id)!;
  const inboxRecord = async (id: string) => {
    const raw = await repos.config.get(`lark.inbox.${config.appId}.${id}`);
    return raw ? JSON.parse(raw) as LarkInboxRecord : undefined;
  };
  return { repos, runtime, config, coordinator, service, cards, prompts, reportProgress: (text: string) => reportProgress(text), emitStatus: (data: Record<string, unknown>) => emitStatus(data), steerQueued, resolvePermission, markdownOf, receiptNamed, latestCard, buttonsOf, waitCard,
    dispatch, sessionId, runtimeTask, interactions, task, inboxRecord, restart, release: () => release?.() };
}

const promoteLabel = '中断当前这一轮，先做这条';
const injectLabel = '插进当前这一轮';
const injectedNote = '已把这条内容送进正在执行的这一轮。Agent 是否采纳，请看这一轮的后续回复。';
const pendingInjectedNote = '已送进正在执行的这一轮；这一轮还有审批没处理，Agent 有没有读到以它后续的回复为准。';
const unknownInjectedNote = '已送进正在执行的这一轮；审批状态暂时没读到，Agent 有没有读到以后续回复为准。';

describe('排队卡：紧排在正在执行的那一轮后面', () => {
  it('同毫秒按收件顺序计算位置，保留刚开跑或结束的目标，并与旧适配器一致', async () => {
    const repos = createRepositories(':memory:');
    cleanups.push(() => repos.close());
    const runtime = new DutydeckRuntime(repos, { providers: defaultDriverProviders() });
    const at = '2026-12-01T00:00:00.000Z';
    const save = (id: string, status: string, sessionId = 's') => repos.tasks.save({
      id, sessionId, status, createdAt: at, updatedAt: at, prompt: id, executionContext: { agentPrompt: 'private' },
      ...(status === 'running' ? { currentAttemptId: 'current' } : {})
    });
    await save('old', 'completed');
    await save('z', 'queued');
    await save('foreign', 'running', 'elsewhere');
    await save('target', 'queued');
    await save('a', 'queued');
    const legacy = { getTasks: runtime.getTasks.bind(runtime) };
    for (const status of ['queued', 'running', 'completed']) {
      await save('target', status);
      const tasks = await readQueueTasks(runtime, 's', 'target');
      const full = await readQueueTasks(legacy, 's', 'target');
      const attempt = full!.find(item => item.id === 'target')!.currentAttemptId;
      expect(attempt).toBe(status === 'queued' ? undefined : 'current');
      expect(tasks).toStrictEqual([
        { id: 'z', status: 'queued' }, { id: 'target', status, ...(attempt ? { currentAttemptId: attempt } : {}) },
        { id: 'a', status: 'queued' }
      ]);
      expect(queuedAheadOf(tasks!, 'target')).toBe(1);
      expect(queuedAheadOf(full!, 'target')).toBe(1);
    }
    const missing = await readQueueTasks(runtime, 's', 'foreign');
    expect(queuedAheadOf(missing!, 'foreign')).toBeUndefined();
    repos.tasks.listQueueTaskStates = undefined;
    expect(queuedAheadOf((await readQueueTasks(runtime, 's', 'target'))!, 'target')).toBe(1);
  });

  it('接受后的排队 PATCH 失败仍保留任务归属，之后正常交付独立结果', async () => {
    const h = await harness();
    await h.dispatch('om_1', '先处理第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    const update = h.service.update.getMockImplementation()!;
    let failed = false;
    h.service.update.mockImplementation(async input => {
      if (input.taskId === 'om_2' && input.state === 'queued' && !failed) { failed = true; throw new Error('PATCH unavailable'); }
      return update(input);
    });
    await h.dispatch('om_2', '再处理第二件事', 'ou_bob');
    expect(failed).toBe(true);
    const queued = (await h.runtimeTask('再处理第二件事'))!;
    expect(queued.status).toBe('queued');
    expect(await h.inboxRecord('om_2')).toMatchObject({ state: 'accepted', taskId: queued.id });
    const mapping = () => h.repos.channelMappings.get(`lark-card:${h.config.appId}`, 'om_2');
    expect(JSON.parse((await mapping())!.extra!)).toMatchObject({ runtime_task_id: queued.id, state: 'queued' });
    h.release();
    await vi.waitFor(async () => expect(JSON.parse((await mapping())!.extra!)).toMatchObject({
      runtime_task_id: queued.id, state: 'completed', final_delivery_state: 'delivered', progress_frozen: true
    }));
    const saved = JSON.parse((await mapping())!.extra!);
    expect(saved.final_message_id).not.toBe(saved.card_message_id);
    expect(h.prompts.filter(prompt => prompt.includes('再处理第二件事'))).toHaveLength(1);
  });

  it('写明不会传给正在执行的那一轮，并给出中断与插话两个按钮；排在别的排队项后面不给', async () => {
    const h = await harness();
    const queue = vi.spyOn(h.runtime, 'getQueueTaskStates');
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '第二件事', 'ou_bob');
    await h.dispatch('om_3', '第三件事');
    const second = await h.waitCard('om_2', '要等当前这一轮结束才会处理，不会传给它');
    expect(h.buttonsOf(second)).toEqual(['取消', promoteLabel, injectLabel, '刷新']);
    const third = await vi.waitFor(() => {
      const card = h.latestCard('om_3');
      expect(card?.state).toBe('queued');
      return card;
    });
    expect(h.markdownOf(third)).not.toContain('不会传给它');
    expect(h.buttonsOf(third)).toEqual(['取消', '刷新']);
    const task = h.task('om_3');
    expect(queue).toHaveBeenCalledWith(task.sessionId, task.runtimeTaskId);
    queue.mockClear();
    await task.requestUpdate!('queued');
    expect(queue).toHaveBeenCalledWith(task.sessionId, task.runtimeTaskId);
    expect(h.buttonsOf(h.latestCard('om_3'))).toEqual(['取消', '刷新']);
    expect(h.steerQueued).not.toHaveBeenCalled();
  });

  it('运行时不支持插话时只给中断按钮', async () => {
    const h = await harness();
    (h.runtime as any).injectQueued = undefined;
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '第二件事');
    const second = await h.waitCard('om_2', '不会传给它');
    expect(h.buttonsOf(second)).toEqual(['取消', promoteLabel, '刷新']);
  });

  it('叫停类的话把中断按钮排到最前，但不自动中断', async () => {
    const h = await harness();
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '先停一下！别改数据库了');
    const second = await h.waitCard('om_2', '不会传给它');
    expect(h.buttonsOf(second)[0]).toBe(promoteLabel);
    expect(h.steerQueued).not.toHaveBeenCalled();
    expect((await h.runtimeTask('第一件事'))?.status).toBe('running');
  });

  it('点「中断当前这一轮，先做这条」：提到队首并中断正在执行的那一轮，结果写回卡片', async () => {
    const h = await harness();
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '换个方向');
    await h.waitCard('om_2', '不会传给它');
    expect(await h.coordinator.handleAction({ action: 'steer_promote', task_id: 'om_2', turn: '1', target: (await h.runtimeTask('第一件事'))!.currentAttemptId }, 'ou_alice'))
      .toEqual({ type: 'success', content: '正在把这条提到队首' });
    const second = (await h.runtimeTask('换个方向'))!;
    const session = await h.sessionId();
    await vi.waitFor(() => expect(h.steerQueued).toHaveBeenCalledWith(session, second.id, 'ou_alice', undefined, undefined, expect.objectContaining({ attemptId: expect.any(String) })));
    await vi.waitFor(async () => expect((await h.runtimeTask('第一件事'))?.status).toBe('interrupted'));
    await vi.waitFor(() => expect(h.prompts.at(-1)).toContain('换个方向'));
    await h.waitCard('om_2', '已把这条内容提到队首，已请求中断原来的一轮，停止情况以回执为准。');
  });

  it('点「插进当前这一轮」：送进正在执行的那一轮，不另起一轮', async () => {
    const steer = vi.fn(async (_prompt: string) => 'injected' as const);
    const h = await harness({ steer });
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '顺便看下日志');
    await h.waitCard('om_2', '不会传给它');
    expect(await h.coordinator.handleAction({ action: 'steer_inject', task_id: 'om_2', turn: '1', target: (await h.runtimeTask('第一件事'))!.currentAttemptId }, 'ou_alice'))
      .toEqual({ type: 'success', content: '正在把这条插进当前这一轮' });
    await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
    expect(steer.mock.calls[0]![0]).toContain('顺便看下日志');
    await vi.waitFor(async () => expect((await h.runtimeTask('顺便看下日志'))?.status).toBe('completed'));
    await vi.waitFor(() => expect(h.cards.map(card => h.markdownOf(card)).join('\n')).toContain('已把这条内容送进正在执行的这一轮'));
    expect(h.steerQueued).not.toHaveBeenCalled();
    expect(h.prompts).toHaveLength(1);
  });

  it.each(['steer_inject', 'steer_promote'])('旧卡 %s 的目标缺失或同一任务的执行尝试已变，不再操作', async action => {
    const steer = vi.fn(async () => 'injected' as const);
    const h = await harness({ steer });
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '第二件事');
    const card = await h.waitCard('om_2', '不会传给它');
    const serialized = JSON.stringify(buildLarkCard(card));
    const running = (await h.runtimeTask('第一件事'))!;
    expect(serialized).toContain(`"target":"${running.currentAttemptId}"`);
    for (const target of [undefined, 'prior-attempt']) {
      expect(await h.coordinator.handleAction({ action, task_id: 'om_2', turn: '1', target }, 'ou_alice')).toMatchObject({ type: 'warning' });
    }
    expect(steer).not.toHaveBeenCalled();
    expect(h.steerQueued).not.toHaveBeenCalled();
    expect(h.task('om_2').promoted).not.toBe(true);
    expect((await h.runtimeTask('第一件事'))?.status).toBe('running');
    expect((await h.runtimeTask('第二件事'))?.status).toBe('queued');
  });

  it.each(['steer_inject', 'steer_promote'])('按钮 %s 在许可查询期间已自然开跑，不中断、不谎报仍在排队', async action => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const steer = vi.fn(async () => 'injected' as const);
    const h = await harness({ steer, hold: prompt => prompt.includes('task-A') ? gate : undefined });
    cleanups.push(release);
    await h.dispatch('om_a', 'task-A');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_b', 'task-B');
    const card = await h.waitCard('om_b', '不会传给它');
    const core = h.coordinator.parts.core;
    const allowed = core.isInterruptOperatorAllowed.bind(core);
    vi.spyOn(core, 'isInterruptOperatorAllowed').mockImplementationOnce(async (...args) => {
      const ok = await allowed(...args);
      release();
      await vi.waitFor(() => expect(h.prompts.at(-1)).toContain('task-B'));
      return ok;
    });
    await h.coordinator.handleAction({ action, task_id: 'om_b', turn: '1', target: card.capabilities.steerTarget }, 'ou_alice');
    await vi.waitFor(() => expect(h.task('om_b').steerNote).toContain('已经开始执行'));
    expect(h.task('om_b').steerNote).not.toContain('仍在排队');
    expect(h.task('om_b').promoted).not.toBe(true);
    expect(steer).not.toHaveBeenCalled();
    expect(h.steerQueued).not.toHaveBeenCalled();
    expect((await h.runtimeTask('task-B'))?.status).toBe('running');
  });

  it.each(['/queue steer 2', '/queue top 2', '/steer task-D'])('%s 从空闲转为有正在执行的任务时保留原队列', async command => {
    const steer = vi.fn(async () => 'injected' as const);
    const h = await harness({ steer });
    h.runtime.setQueueHeld(true);
    await h.dispatch('om_b', 'task-B', 'ou_bob');
    await h.dispatch('om_c', 'task-C');
    const start = async () => {
      h.runtime.setQueueHeld(false);
      await vi.waitFor(() => expect(h.prompts.at(-1)).toContain('task-B'));
    };
    if (command.startsWith('/steer')) {
      const dispatch = h.runtime.dispatchRequest.bind(h.runtime);
      vi.spyOn(h.runtime, 'dispatchRequest').mockImplementationOnce(async (...args) => { await start(); return dispatch(...args); });
    } else {
      const core = h.coordinator.parts.core;
      const check = core.isTaskOperatorAllowed.bind(core);
      vi.spyOn(core, 'isTaskOperatorAllowed').mockImplementationOnce(async (...args) => { await start(); return check(...args); });
    }
    await h.coordinator.handle(event('om_d', command), h.config);
    if (command.startsWith('/steer')) await h.waitCard('om_d', '未插话');
    expect((await h.runtimeTask('task-B'))?.status).toBe('running');
    expect((await h.runtimeTask('task-C'))?.status).toBe('queued');
    expect(h.task('om_c').promoted).not.toBe(true);
    expect(steer).not.toHaveBeenCalled();
    expect(h.steerQueued).not.toHaveBeenCalled();
  });

  it.each(['/queue steer 1', '/queue top 1', '/steer task-C'])('%s 只允许原来那次执行，任务编号相同也不能复用许可', async command => {
    const steer = vi.fn(async () => 'injected' as const);
    const h = await harness({ steer });
    await h.dispatch('om_a', 'task-A');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_b', 'task-B');
    const session = await h.sessionId();
    // 授权层看到旧尝试的快照，底层使用真实账本中的最新尝试。
    const list = h.runtime.getTasks.bind(h.runtime);
    vi.spyOn(h.runtime, 'getTasks').mockImplementation(async id => (await list(id)).map(task =>
      task.status === 'running' ? { ...task, currentAttemptId: 'old-attempt' } : task));
    await h.coordinator.handle(event('om_c', command), h.config);
    if (command.startsWith('/steer')) await h.waitCard('om_c', '未插话');
    const tasks = await list(session);
    expect(tasks.find(task => task.status === 'running')?.prompt).toBe('task-A');
    expect(tasks.filter(task => task.status === 'queued').map(task => task.prompt)).toEqual(command.startsWith('/steer') ? ['task-B', 'task-C'] : ['task-B']);
    expect(steer).not.toHaveBeenCalled();
    expect(h.receiptNamed('已提到队首')).toBeUndefined();
    expect(h.task('om_b').promoted).not.toBe(true);
  });

  it.each(['command', 'button'])('运行时确认受保护的目标未提升，%s 不标记成功', async entry => {
    const h = await harness();
    await h.dispatch('om_a', 'task-A');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_b', 'task-B');
    await h.waitCard('om_b', '不会传给它');
    h.steerQueued.mockResolvedValueOnce({ ...(await h.runtimeTask('task-B'))!, promoted: false });
    if (entry === 'button') {
      await h.coordinator.handleAction({ action: 'steer_promote', task_id: 'om_b', turn: '1',
        target: (await h.runtimeTask('task-A'))!.currentAttemptId }, 'ou_alice');
      await h.waitCard('om_b', '当前轮次受保护，未提升');
    } else {
      await h.coordinator.handle(event('om_top', '/queue top 1'), h.config);
      expect(h.markdownOf(h.receiptNamed('/queue 未提升'))).toContain('当前轮次受保护，未提升');
    }
    expect(h.steerQueued).toHaveBeenCalledOnce();
    expect(h.receiptNamed('已提到队首')).toBeUndefined();
    expect(h.task('om_b').promoted).not.toBe(true);
    expect((await h.runtimeTask('task-A'))?.status).toBe('running');
    expect((await h.runtimeTask('task-B'))?.status).toBe('queued');
  });

  it.each(['/queue steer 1', '/queue top 1'])('私聊 %s 初次核权后撤销白名单，不插话或提升', async command => {
    const steer = vi.fn(async () => 'injected' as const);
    const h = await harness({ configPatch: named, steer });
    const privateChat = { chatType: 'p2p', threadId: undefined, rootId: undefined } as const;
    await h.dispatch('om_a', 'task-A', 'ou_alice', privateChat);
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_b', 'task-B', 'ou_alice', privateChat);
    const core = h.coordinator.parts.core;
    const allowed = core.isTaskOperatorAllowed.bind(core);
    vi.spyOn(core, 'isTaskOperatorAllowed').mockImplementationOnce(async (...args) => {
      const ok = await allowed(...args);
      await h.repos.config.set(larkBotsConfigKey, JSON.stringify([{ ...h.config, allowedUsers: [{ openId: 'ou_bob', name: 'Bob' }] }]));
      return ok;
    });
    await h.coordinator.handle(event('om_queue', command, privateChat), h.config);
    expect(h.markdownOf(h.receiptNamed('/queue 未执行'))).toContain('仍在排队');
    expect(steer).not.toHaveBeenCalled();
    expect(h.steerQueued).not.toHaveBeenCalled();
    expect((await h.runtimeTask('task-A'))?.status).toBe('running');
    expect((await h.runtimeTask('task-B'))?.status).toBe('queued');
  });

  it.each(['allowlist', 'disabled', 'removed', 'unchanged'] as const)('/steer 插话返回不支持后，按最新机器人配置决定是否提升 (%s)', async change => {
    const h = await harness({ configPatch: named, steer: async () => {
      const config = { ...h.config, ...(change === 'allowlist' ? { allowedUsers: [{ openId: 'ou_bob', name: 'Bob' }] }
        : change === 'disabled' ? { listening: false } : {}) };
      await h.repos.config.set(larkBotsConfigKey, JSON.stringify(change === 'removed' ? [] : [config]));
      return 'unsupported';
    } });
    await h.dispatch('om_a', 'task-A');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.coordinator.handle(event('om_d', '/steer task-D'), h.config);
    if (change === 'unchanged') {
      await h.waitCard('om_d', '已把这条内容提到队首');
      expect(h.steerQueued).toHaveBeenCalledOnce();
      await vi.waitFor(async () => expect((await h.runtimeTask('task-A'))?.status).toBe('interrupted'));
      return;
    }
    await h.waitCard('om_d', '仍在排队');
    expect(h.steerQueued).not.toHaveBeenCalled();
    expect(h.task('om_d').promoted).not.toBe(true);
    expect((await h.runtimeTask('task-A'))?.status).toBe('running');
    expect((await h.runtimeTask('task-D'))?.status).toBe('queued');
  });

  it('不支持插话后再次核权，权限已撤销则 /steer 不能改用中断', async () => {
    const h = await harness({ steer: async () => 'unsupported' });
    await h.dispatch('om_a', 'task-A');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    const core = h.coordinator.parts.core;
    const check = vi.spyOn(core, 'isInterruptOperatorAllowed').mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(false);
    await h.coordinator.handle(event('om_d', '/steer task-D'), h.config);
    await h.waitCard('om_d', '仍在排队');
    expect(check).toHaveBeenCalledTimes(3);
    expect(h.steerQueued).not.toHaveBeenCalled();
    expect((await h.runtimeTask('task-A'))?.status).toBe('running');
    expect((await h.runtimeTask('task-D'))?.status).toBe('queued');
  });

  it('正在执行的是别人的一轮：按钮、/steer、/queue top 都按中断口径拒绝，写出发起人', async () => {
    const h = await harness({ configPatch: named });
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '第二件事', 'ou_bob');
    await h.waitCard('om_2', '不会传给它');
    const denial = '只有本轮发起人 Alice 和管理员能中断正在执行的这一轮。部署者可在 Web 停止。';
    expect(await h.coordinator.handleAction({ action: 'steer_promote', task_id: 'om_2', turn: '1', target: (await h.runtimeTask('第一件事'))!.currentAttemptId }, 'ou_bob')).toEqual({ type: 'warning', content: denial });
    expect(await h.coordinator.handleAction({ action: 'steer_inject', task_id: 'om_2', turn: '1', target: (await h.runtimeTask('第一件事'))!.currentAttemptId }, 'ou_bob')).toEqual({ type: 'warning', content: denial });
    await h.coordinator.handle(event('om_steer', '/steer 改成另一个方向', { senderOpenId: 'ou_bob' }), h.config);
    expect(h.markdownOf(h.receiptNamed('/steer 未执行'))).toContain(denial);
    await h.coordinator.handle(event('om_top', '/queue top 1', { senderOpenId: 'ou_bob' }), h.config);
    expect(h.markdownOf(h.receiptNamed('/queue 未执行'))).toContain(denial);
    expect(h.steerQueued).not.toHaveBeenCalled();
    expect((await h.runtimeTask('第一件事'))?.status).toBe('running');
  });
});

describe('排队卡：当前这一轮被审批挡住', () => {
  const waitApproval = async (h: Awaited<ReturnType<typeof harness>>) => vi.waitFor(async () => {
    const record = (await h.interactions()).find(item => item.kind === 'permission' && item.state === 'pending' && item.cardId);
    expect(record).toBeDefined();
    return record!;
  });
  const mockPendingFor = async (h: Awaited<ReturnType<typeof harness>>, prompt: string) => {
    const current = (await h.runtimeTask(prompt))!;
    vi.spyOn(h.runtime, 'getPendingPermissions').mockReturnValue([{ id: 'native_current', title: '当前任务审批', status: 'pending' }]);
    vi.spyOn(h.runtime, 'getLatestPermissionRequest').mockImplementation(async (_sessionId, taskId, nativeId) => taskId === current.id
      ? { type: 'permission_request', taskId, attemptId: current.currentAttemptId, data: { id: nativeId, title: '当前任务审批', status: 'pending' } } as any : undefined);
    return current;
  };
  const legacyApproval = (record: LarkInteraction, action: 'approve' | 'reject', queuedTaskId = 'om_2') => ({
    dutydeck_workflow: action, request_id: record.id, generation: record.boot, dutydeck_queued_task: queuedTaskId, queued_turn: '1'
  });

  it.each(['approve', 'reject'] as const)('排队卡只回原审批卡，旧摘要按钮 %s 不替用户决议或取消确认词', async action => {
    const h = await harness({ permissionPrompt: '改超时配置' });
    await h.dispatch('om_1', '改超时配置');
    const record = await waitApproval(h);
    await h.dispatch('om_2', '可以，继续');
    const queued = await h.waitCard('om_2', '文字回复不算批准');
    expect(h.markdownOf(queued)).toContain(`[原审批卡](https://example.test/message/${record.cardId})`);
    expect(JSON.stringify(buildLarkCard(queued))).not.toMatch(/queued_approval_actions|dutydeck_workflow|允许本次|拒绝/);
    const result = await h.coordinator.handleAction(legacyApproval(record, action), 'ou_alice', { messageId: h.task('om_2').cardMessageId, chatId: 'oc_group' });
    expect(result).toMatchObject({ type: 'warning', content: expect.stringContaining('原审批卡') });
    expect(h.resolvePermission).not.toHaveBeenCalled();
    expect((await h.runtimeTask('可以，继续'))?.status).toBe('queued');
    expect((await h.interactions()).find(item => item.id === record.id)?.state).toBe('pending');
  });

  it('不是确认词的消息批准后照常执行，排队卡恢复普通说明；别人的消息不显示审批提示', async () => {
    const h = await harness({ permissionPrompt: '改超时配置' });
    await h.dispatch('om_1', '改超时配置');
    const record = await waitApproval(h);
    await h.dispatch('om_2', '顺便看下日志', 'ou_bob');
    await h.dispatch('om_3', '顺便补一条测试');
    const bob = await h.waitCard('om_2', '不会传给它');
    expect(h.markdownOf(bob)).not.toContain('文字回复不算批准');
    await h.waitCard('om_3', '文字回复不算批准');
    await h.runtime.resolvePermission(await h.sessionId(), record.nativeId, true);
    await vi.waitFor(() => expect(h.resolvePermission).toHaveBeenCalledWith('native_permission', true));
    // 审批有了结果，排队卡重绘成普通的排队说明（第一轮还挂在闸门上，这条仍在排队）。
    await vi.waitFor(() => {
      const card = h.latestCard('om_3');
      expect(card?.state).toBe('queued');
      expect(h.markdownOf(card)).not.toContain('文字回复不算批准');
    }, { timeout: 6_000 });
    expect((await h.runtimeTask('顺便补一条测试'))?.status).toBe('queued');
    h.release();
    await vi.waitFor(() => expect(h.prompts.some(prompt => prompt.includes('顺便补一条测试'))).toBe(true));
  });

  it('旧卡按钮被改成别人的排队编号或过期审批时，不取消任何任务，管理员也不能代批', async () => {
    const h = await harness({ permissionPrompt: '改超时配置' });
    await h.dispatch('om_1', '改超时配置');
    const record = await waitApproval(h);
    h.service.getMessageLink.mockRejectedValue(new Error('link unavailable'));
    await h.dispatch('om_2', '可以', 'ou_bob');
    await h.dispatch('om_3', '顺便补一条测试');
    const alice = await h.waitCard('om_3', '文字回复不算批准');
    expect(h.markdownOf(alice)).toContain('请回原审批卡');
    const source = { messageId: h.task('om_3').cardMessageId, chatId: 'oc_group' };
    const forged = legacyApproval(record, 'approve');
    vi.spyOn(h.coordinator.parts.core, 'authorizeInteraction').mockResolvedValue(true);
    for (const actor of ['ou_alice', 'ou_bob']) {
      expect((await h.coordinator.handleAction(forged, actor, source)).type).toBe('warning');
      expect((await h.coordinator.handleAction({ ...forged, generation: 'stale_boot' }, actor, source)).type).toBe('warning');
    }
    expect(h.resolvePermission).not.toHaveBeenCalled();
    expect((await h.runtimeTask('可以'))?.status).toBe('queued');
    expect((await h.runtimeTask('顺便补一条测试'))?.status).toBe('queued');
    expect(h.cards.some(card => h.markdownOf(card).includes('已按按钮批准'))).toBe(false);
  });

  it('当前任务仍有审批时，steerQueuedTurn 的派发 note 不承诺 Agent 已读', async () => {
    const steer = vi.fn(async (_prompt: string) => 'injected' as const);
    const h = await harness({ steer });
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '顺便看下日志');
    await mockPendingFor(h, '第一件事');
    const target = (await h.runtimeTask('顺便看下日志'))!;
    const steering = await h.coordinator.parts.runner.steerQueuedTurn(h.config, event('om_steer', '/steer 顺便看下日志'), await h.sessionId(), target, 'inject');
    expect(steering).toEqual({ steered: 'injected', note: pendingInjectedNote });
  });

  it('/queue steer 的即时回执只在当前任务仍有审批时换成不承诺已读的文案', async () => {
    const steer = vi.fn(async (_prompt: string) => 'injected' as const);
    const h = await harness({ steer });
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '顺便看下日志');
    await mockPendingFor(h, '第一件事');
    await h.coordinator.handle(event('om_queue_steer', '/queue steer 1'), h.config);
    const receipt = h.receiptNamed('已插话');
    expect(h.markdownOf(receipt)).toContain(pendingInjectedNote);
    expect(h.markdownOf(receipt)).not.toContain(injectedNote);
  });

  it('injected 返回后审批已解决时，/queue steer 只确认送达，不承诺采纳', async () => {
    const steer = vi.fn(async (_prompt: string) => 'injected' as const);
    const h = await harness({ steer });
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '顺便看下日志');
    let pending = [{ id: 'native_current', title: '当前任务审批', status: 'pending' as const }];
    vi.spyOn(h.runtime, 'getPendingPermissions').mockImplementation(() => pending);
    const injectQueued = h.runtime.injectQueued.bind(h.runtime);
    vi.spyOn(h.runtime, 'injectQueued').mockImplementation(async (...args) => {
      const result = await injectQueued(...args);
      pending = [];
      return result;
    });
    await h.coordinator.handle(event('om_queue_steer', '/queue steer 1'), h.config);
    const receipt = h.receiptNamed('已插话');
    expect(h.markdownOf(receipt)).toContain(injectedNote);
    expect(h.markdownOf(receipt)).not.toContain(pendingInjectedNote);
  });

  it('injected 成功后审批诊断查询失败，回执如实说明状态未知且不改变成功结算', async () => {
    const steer = vi.fn(async (_prompt: string) => 'injected' as const);
    const h = await harness({ steer });
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '第二件事');
    let injected = false;
    const injectQueued = h.runtime.injectQueued.bind(h.runtime);
    vi.spyOn(h.runtime, 'injectQueued').mockImplementation(async (...args) => {
      const result = await injectQueued(...args);
      expect(result.outcome).toBe('injected');
      injected = true;
      return result;
    });
    vi.spyOn(h.runtime, 'getLatestPermissionRequest').mockImplementation(async () => {
      expect(injected).toBe(true);
      throw new Error('permission diagnostic unavailable');
    });
    // 即使当前没有 pending，也让诊断本身失败，验证异常不能折叠成 confirmed-none。
    vi.spyOn(h.runtime, 'getPendingPermissions').mockReturnValue([{ id: 'native_current', title: '当前任务审批', status: 'pending' }]);
    await h.coordinator.handle(event('om_queue_steer', '/queue steer 1'), h.config);
    const receipt = h.receiptNamed('已插话');
    expect(h.markdownOf(receipt)).toContain(unknownInjectedNote);
    expect(h.markdownOf(receipt)).not.toContain(injectedNote);
    expect(h.markdownOf(receipt)).not.toContain(pendingInjectedNote);
    expect(h.receiptNamed('/queue 执行失败')).toBeUndefined();
  });

  it('无关任务 pending 和其他 outcome 都不改变既有回执', async () => {
    const steer = vi.fn(async (_prompt: string) => 'injected' as const);
    const h = await harness({ steer });
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '第二件事');
    vi.spyOn(h.runtime, 'getPendingPermissions').mockReturnValue([{ id: 'unrelated', title: '其他任务审批', status: 'pending' }]);
    await h.coordinator.handle(event('om_queue_steer', '/queue steer 1'), h.config);
    expect(h.markdownOf(h.receiptNamed('已插话'))).toContain(injectedNote);
    expect(h.markdownOf(h.receiptNamed('已插话'))).not.toContain(pendingInjectedNote);

    const other = await harness({ steer: vi.fn(async (_prompt: string) => 'startedNewTurn' as const) });
    await other.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(other.prompts).toHaveLength(1));
    await other.dispatch('om_2', '第二件事');
    await mockPendingFor(other, '第一件事');
    await other.coordinator.handle(event('om_queue_steer', '/queue steer 1'), other.config);
    const receipt = other.receiptNamed('已插话');
    expect(other.markdownOf(receipt)).toContain('Agent 已用这条内容另起了一轮；那一轮不在 Dutydeck 的执行记录里，结果不会回到这张卡片。');
    expect(other.markdownOf(receipt)).not.toContain(pendingInjectedNote);
  });

  const invokeSteeringEntry = async (h: Awaited<ReturnType<typeof harness>>, entry: 'dispatch' | 'queue') => {
    const target = (await h.runtimeTask('task-C'))!;
    const inject = h.runtime.injectQueued.bind(h.runtime);
    let injected = false;
    vi.spyOn(h.runtime, 'injectQueued').mockImplementation(async (...args) => {
      const result = await inject(...args);
      injected = true;
      return result;
    });
    // /queue steer 旧实现会在注入后另查 running。让它失效，防止把“碰巧查到同一个任务”当成 target 修复。
    const getTasks = h.runtime.getTasks.bind(h.runtime);
    const postInjectionTasks = vi.spyOn(h.runtime, 'getTasks').mockImplementation(async (...args) => {
      if (injected) throw new Error('post-injection running diagnostic unavailable');
      return getTasks(...args);
    });
    try {
      if (entry === 'queue') {
        await h.coordinator.handle(event('om_queue_steer', '/queue steer 1'), h.config);
        return { taskId: target.id, note: h.markdownOf(h.receiptNamed('已插话')) };
      }
      const steering = await h.coordinator.parts.runner.steerQueuedTurn(h.config, event('om_steer', '/steer task-C'), await h.sessionId(), target, 'inject');
      return { taskId: target.id, note: String(steering.note) };
    } finally {
      postInjectionTasks.mockRestore();
    }
  };

  it.each(['/queue steer 2', '/queue top 2', '/steer task-D'])('%s 核权期间 A 结束，不能插入或中断 B', async command => {
    let releaseA!: () => void;
    const gateA = new Promise<void>(resolve => { releaseA = resolve; });
    const steer = vi.fn(async () => 'injected' as const);
    const h = await harness({ steer, hold: prompt => prompt.includes('task-A') ? gateA : undefined });
    cleanups.push(releaseA);
    await h.dispatch('om_a', 'task-A');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_b', 'task-B', 'ou_bob');
    await h.dispatch('om_c', 'task-C');
    const core = h.coordinator.parts.core;
    const allowed = core.isInterruptOperatorAllowed.bind(core);
    const session = await h.sessionId();
    expect(await allowed(h.config, 'ou_alice', 'oc_group', session, 'ou_bob')).toBe(false);
    const check = vi.spyOn(core, 'isInterruptOperatorAllowed').mockImplementationOnce(async (...args) => {
      expect(args[4]).toBe('ou_alice');
      expect(await allowed(...args)).toBe(true);
      releaseA();
      await vi.waitFor(() => expect(h.prompts.at(-1)).toContain('task-B'));
      return true;
    });
    await h.coordinator.handle(event('om_d', command), h.config);
    expect(check).toHaveBeenCalled();
    if (command.startsWith('/steer')) await h.waitCard('om_d', '未插话');
    expect(steer).not.toHaveBeenCalled();
    expect((await h.runtimeTask('task-B'))?.status).toBe('running');
    const queue = (await h.runtime.getTasks(session)).filter(task => task.status === 'queued');
    expect(queue.map(item => item.prompt)).toEqual(command.startsWith('/steer') ? ['task-C', 'task-D'] : ['task-C']);
    expect(h.repos.execution.getTaskExecution(queue[0]!.id)!.steering).toBeUndefined();
    expect(h.receiptNamed('已提到队首')).toBeUndefined();
    expect(h.task('om_c').promoted).not.toBe(true);
  });

  it.each(['dispatch', 'queue'] as const)('A→B 翻页后实际注入 B，%s 只查询 B 的待审批', async entry => {
    let releaseA!: () => void, releaseB!: () => void;
    const gateA = new Promise<void>(resolve => { releaseA = resolve; });
    const gateB = new Promise<void>(resolve => { releaseB = resolve; });
    const steer = vi.fn(async (_prompt: string) => 'injected' as const);
    const h = await harness({ steer, permissionPrompt: 'task-B', hold: prompt => prompt.includes('task-A') ? gateA : prompt.includes('task-B') ? gateB : undefined });
    cleanups.push(async () => {
      releaseA(); releaseB();
      const session = await h.sessionId();
      for (const permission of h.runtime.getPendingPermissions(session)) await h.runtime.resolvePermission(session, permission.id, true);
    });
    await h.dispatch('om_1', 'task-A');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', 'task-B');
    await h.dispatch('om_3', 'task-C', 'ou_alice', { parentId: 'om_1' });
    const a = (await h.runtimeTask('task-A'))!, b = (await h.runtimeTask('task-B'))!;
    const receiptQueries: string[] = [];
    const latest = h.runtime.getLatestPermissionRequest.bind(h.runtime);
    vi.spyOn(h.runtime, 'getLatestPermissionRequest').mockImplementation(async (...args) => {
      receiptQueries.push(args[1]);
      return latest(...args);
    });
    releaseA();
    await vi.waitFor(async () => expect(h.runtime.getPendingPermissions(await h.sessionId())).toHaveLength(1));
    const { taskId, note } = await invokeSteeringEntry(h, entry);
    const operation = h.repos.execution.getTaskExecution(taskId)!.steering!;
    expect(operation.target.taskId).toBe(b.id);
    expect(operation.target.taskId).not.toBe(a.id);
    expect(receiptQueries.length).toBeGreaterThan(0);
    expect(new Set(receiptQueries)).toEqual(new Set([b.id]));
    expect(note).toContain(pendingInjectedNote);
    expect(note).not.toContain(injectedNote);
    expect(note).not.toContain(unknownInjectedNote);
  });

  it.each(['dispatch', 'queue'] as const)('A→B 翻页后 B 没有待审批，%s 不读取 A 的旧审批而误加警告', async entry => {
    let releaseA!: () => void, releaseB!: () => void;
    const gateA = new Promise<void>(resolve => { releaseA = resolve; });
    const gateB = new Promise<void>(resolve => { releaseB = resolve; });
    const steer = vi.fn(async (_prompt: string) => 'injected' as const);
    const h = await harness({ steer, hold: prompt => prompt.includes('task-A') ? gateA : prompt.includes('task-B') ? gateB : undefined });
    cleanups.push(() => { releaseA(); releaseB(); });
    await h.dispatch('om_1', 'task-A');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', 'task-B');
    await h.dispatch('om_3', 'task-C', 'ou_alice', { parentId: 'om_1' });
    const a = (await h.runtimeTask('task-A'))!, b = (await h.runtimeTask('task-B'))!;
    const receiptQueries: string[] = [];
    vi.spyOn(h.runtime, 'getPendingPermissions').mockReturnValue([{ id: 'stale-A', title: 'A 的旧审批', status: 'pending' }]);
    vi.spyOn(h.runtime, 'getLatestPermissionRequest').mockImplementation(async (_sessionId, taskId) => {
      receiptQueries.push(taskId);
      return taskId === a.id ? { type: 'permission_request', taskId, data: { id: 'stale-A', status: 'pending' } } as any : undefined;
    });
    releaseA();
    await vi.waitFor(() => expect(h.prompts.at(-1)).toContain('task-B'));
    const { taskId, note } = await invokeSteeringEntry(h, entry);
    const projection = h.repos.execution.getTaskExecution(taskId)!;
    expect(projection.steering, JSON.stringify({ note, status: projection.task.status })).toBeDefined();
    const operation = projection.steering!;
    expect(operation.target.taskId).toBe(b.id);
    expect(receiptQueries).toEqual([b.id]);
    expect(note).toContain(injectedNote);
    expect(note).not.toContain(pendingInjectedNote);
    expect(note).not.toContain(unknownInjectedNote);
  });
});

describe('同一人紧接着连发的排队消息合并成一轮', () => {
  it('合并收据与仍在途的排队刷新共用队列，迟到刷新不能覆盖最终说明', async () => {
    const h = await harness();
    await h.dispatch('om_1', '处理主任务');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '第一段补充');
    const update = h.service.update.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let waiting = false;
    h.service.update.mockImplementation(async input => {
      if (input.taskId === 'om_2' && input.state === 'queued' && !waiting) { waiting = true; await gate; }
      return update(input);
    });
    const refresh = h.coordinator.handleAction({ action: 'refresh', task_id: 'om_2' }, 'ou_alice');
    await vi.waitFor(() => expect(waiting).toBe(true));
    const merged = h.dispatch('om_3', '第二段补充');
    try {
      await vi.waitFor(async () => expect((await h.runtimeTask('第一段补充'))?.status).toBe('cancelled'));
      expect(h.service.update.mock.calls.some(([input]) => input.taskId === 'om_2' && input.statusLabel === '已并入下一条')).toBe(false);
    } finally { release(); }
    await refresh;
    await merged;
    const receipt = await h.waitCard('om_2', '已并入下一条');
    expect(h.latestCard('om_2')).toBe(receipt);
    const mapping = await h.repos.channelMappings.get(`lark-card:${h.config.appId}`, 'om_2');
    expect(JSON.parse(mapping!.extra!)).toMatchObject({ state: 'cancelled', card_message_id: receipt.messageId,
      final_message_id: receipt.messageId, final_delivery_state: 'delivered', progress_frozen: true });
    expect(h.cards.some(card => card.taskId === 'om_2' && card.cardKind === 'result')).toBe(false);
  });

  it('前一条排队卡改成「已并入下一条」，合并后只执行一轮，被并入的那条重启后不会重放', async () => {
    const h = await harness();
    await h.dispatch('om_1', '看下登录为什么失败');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '是 staging 环境');
    await h.dispatch('om_3', '日志在 /tmp/x.log');
    const merged = (await h.runtimeTask('日志在 /tmp/x.log'))!;
    expect(merged.prompt).toContain('是 staging 环境\n\n日志在 /tmp/x.log');
    expect((await h.runtime.getTasks(await h.sessionId())).filter(task => task.status === 'queued').map(task => task.id)).toEqual([merged.id]);
    const absorbed = await h.waitCard('om_2', '已并入下一条');
    expect(absorbed).toMatchObject({ state: 'cancelled', statusLabel: '已并入下一条' });
    const mapping = await h.repos.channelMappings.get(`lark-card:${h.config.appId}`, 'om_2');
    expect(JSON.parse(mapping!.extra!)).toMatchObject({ state: 'cancelled', card_message_id: absorbed.messageId,
      final_message_id: absorbed.messageId, final_delivery_state: 'delivered', progress_frozen: true });
    // 重启后能被重放的只有还没交给 runtime 的消息：被并入的那条不在其中。
    expect((await new LarkTaskInbox(h.repos.config).recoverable(h.config.appId)).map(record => record.event.messageId)).not.toContain('om_2');
    h.release();
    await vi.waitFor(async () => expect((await h.runtimeTask('日志在 /tmp/x.log'))?.status).toBe('completed'));
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2));
    expect(h.prompts[1]).toContain('是 staging 环境\n\n日志在 /tmp/x.log');
    // 被并入的那条没有自己的结果卡。
    expect(h.cards.some(card => card.taskId === 'om_2' && card.state === 'completed')).toBe(false);
  });

  it('前一条取消失败（恰好开始执行）时不合并，两条各自执行，不丢也不重复', async () => {
    const h = await harness();
    await h.dispatch('om_1', '看下登录为什么失败');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '是 staging 环境');
    const cancelQueued = vi.spyOn(h.runtime, 'cancelQueued').mockRejectedValueOnce(new Error('queued task already started'));
    await h.dispatch('om_3', '日志在 /tmp/x.log');
    await vi.waitFor(() => expect(cancelQueued).toHaveBeenCalledTimes(1));
    expect((await h.runtimeTask('日志在 /tmp/x.log'))!.prompt).not.toContain('staging');
    expect((await h.runtimeTask('是 staging 环境'))?.status).toBe('queued');
    // 合并前已写进入站记录的合并原文恢复成这条自己的原文。
    expect((await h.inboxRecord('om_3'))?.request?.prompt).not.toContain('staging');
    h.release();
    await vi.waitFor(async () => expect((await h.runtime.getTasks(await h.sessionId())).every(task => task.status === 'completed')).toBe(true));
    expect(h.prompts).toHaveLength(3);
    expect(h.prompts.filter(prompt => prompt.includes('是 staging 环境'))).toHaveLength(1);
    expect(h.cards.some(card => card.taskId === 'om_2' && h.markdownOf(card).includes('已并入下一条'))).toBe(false);
    // 撤回了「本轮已交付」的预设：这条照常收到自己的完成收口。
    await vi.waitFor(() => expect(h.cards.some(card => card.taskId === 'om_2' && card.state === 'completed')).toBe(true));
  });
});

describe('同一人连发合并：顺序与不合并的情形', () => {
  it('先写入新消息的入站记录，再取消前一条，最后改前一条的卡', async () => {
    const h = await harness();
    await h.dispatch('om_1', '看下登录为什么失败');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '是 staging 环境');
    const cancel = h.runtime.cancelQueued.bind(h.runtime);
    const atCancel: Array<{ inbox?: string; patched: boolean }> = [];
    vi.spyOn(h.runtime, 'cancelQueued').mockImplementation(async (...args: Parameters<typeof cancel>) => {
      atCancel.push({ inbox: (await h.inboxRecord('om_3'))?.request?.prompt, patched: h.cards.some(card => card.taskId === 'om_2' && h.markdownOf(card).includes('已并入下一条')) });
      return cancel(...args);
    });
    await h.dispatch('om_3', '日志在 /tmp/x.log');
    await h.waitCard('om_2', '已并入下一条');
    expect(atCancel).toHaveLength(1);
    expect(atCancel[0]!.inbox).toContain('是 staging 环境\n\n日志在 /tmp/x.log');
    expect(atCancel[0]!.patched).toBe(false);
  });

  it.each([
    ['前一条是引用回复', { om_2: { parentId: 'om_quoted' } }],
    ['后一条是引用回复', { om_3: { parentId: 'om_quoted' } }],
    ['前一条是富文本', { om_2: { messageType: 'post', content: JSON.stringify({ zh_cn: { title: '', content: [[{ tag: 'text', text: '是 staging 环境' }]] } }) } }]
  ] as const)('%s时不合并，两条各自排队', async (_name, patches) => {
    const h = await harness();
    await h.dispatch('om_1', '看下登录为什么失败');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    const patchOf = (id: 'om_2' | 'om_3') => (patches as Record<string, Partial<LarkMessageEvent>>)[id] ?? {};
    await h.dispatch('om_2', '是 staging 环境', 'ou_alice', patchOf('om_2'));
    await h.dispatch('om_3', '日志在 /tmp/x.log', 'ou_alice', patchOf('om_3'));
    expect((await h.runtimeTask('日志在 /tmp/x.log'))!.prompt).not.toContain('staging');
    expect((await h.runtime.getTasks(await h.sessionId())).filter(task => task.status === 'queued')).toHaveLength(2);
    expect(h.cards.some(card => card.taskId === 'om_2' && h.markdownOf(card).includes('已并入下一条'))).toBe(false);
  });
});

describe('合并写入之后、取消前一条之前进程退出', () => {
  /** 合并停在取消前一条那一步（模拟进程在这里退出）：合并原文与合并意图已落库，前一条还在排队。 */
  const crashBeforeCancel = async (h: Awaited<ReturnType<typeof harness>>) => {
    await h.dispatch('om_1', '看下登录为什么失败');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '是 staging 环境');
    const hang = vi.spyOn(h.runtime, 'cancelQueued').mockImplementationOnce(() => new Promise(() => {}));
    await h.coordinator.handle(event('om_3', '日志在 /tmp/x.log'), h.config);
    await vi.waitFor(() => expect(hang).toHaveBeenCalledTimes(1));
    expect(await h.inboxRecord('om_3')).toMatchObject({ state: 'received', request: { prompt: expect.stringContaining('是 staging 环境\n\n日志在 /tmp/x.log') },
      mergeFrom: { messageId: 'om_2', ownPrompt: '日志在 /tmp/x.log' } });
    expect((await h.inboxRecord('om_2'))?.mergedInto).toBe('om_3');
    expect((await h.runtimeTask('是 staging 环境'))?.status).toBe('queued');
  };

  it('前一条还在排队：重启后只执行一次合并后的原文，前一条不单独执行', async () => {
    const h = await harness();
    await crashBeforeCancel(h);
    await h.restart();
    h.release();
    await vi.waitFor(() => expect(h.prompts.some(prompt => prompt.includes('日志在 /tmp/x.log'))).toBe(true));
    await vi.waitFor(async () => expect((await h.runtime.getTasks(await h.sessionId())).some(task => task.status === 'queued' || task.status === 'running')).toBe(false));
    expect(h.prompts.filter(prompt => prompt.includes('是 staging 环境'))).toEqual([expect.stringContaining('是 staging 环境\n\n日志在 /tmp/x.log')]);
    const staging = (await h.runtime.getTasks(await h.sessionId())).filter(task => task.prompt.includes('是 staging 环境'));
    expect(staging.map(task => task.status).sort()).toEqual(['cancelled', 'completed']);
  });

  it('前一条已经执行过：重启后这条只执行自己的原文', async () => {
    const h = await harness();
    await crashBeforeCancel(h);
    h.release();
    await vi.waitFor(async () => expect((await h.runtimeTask('是 staging 环境'))?.status).toBe('completed'));
    await h.restart();
    await vi.waitFor(() => expect(h.prompts.some(prompt => prompt.includes('日志在 /tmp/x.log'))).toBe(true));
    expect(h.prompts.filter(prompt => prompt.includes('是 staging 环境'))).toHaveLength(1);
    expect(h.prompts.find(prompt => prompt.includes('日志在 /tmp/x.log'))).not.toContain('staging');
    expect((await h.inboxRecord('om_3'))?.mergeFrom).toBeUndefined();
  });
});

describe('合并恢复时读不到前一条的状态', () => {
  it('前一条已被合并取消、一次读错期间不派发；恢复读取后按合并原文执行一次', async () => {
    const h = await harness();
    await h.dispatch('om_1', '看下登录为什么失败');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '是 staging 环境');
    const update = h.service.update.getMockImplementation()!;
    h.service.update.mockImplementation(async (input: any) => input.statusLabel === '已并入下一条' ? new Promise(() => {}) : update(input));
    await h.coordinator.handle(event('om_3', '日志在 /tmp/x.log'), h.config);
    await vi.waitFor(async () => expect((await h.runtimeTask('是 staging 环境'))?.status).toBe('cancelled'));
    expect(await h.inboxRecord('om_3')).toMatchObject({ state: 'received', mergeFrom: { messageId: 'om_2', ownPrompt: '日志在 /tmp/x.log' } });

    const get = h.repos.config.get.bind(h.repos.config);
    let failRead = true;
    const read = vi.spyOn(h.repos.config, 'get').mockImplementation(async (key: string) => {
      if (failRead && key === `lark.inbox.${h.config.appId}.om_2`) throw new Error('store unavailable');
      return get(key);
    });
    const recovered = await h.restart();
    // 重启恢复链已在 await 内走到 om_2 入站读取并命中注入失败（fail-closed 不派发）；等该次读取发生后再核对负向断言。
    await vi.waitFor(() => expect(read.mock.calls.some(([key]) => key === `lark.inbox.${h.config.appId}.om_2`)).toBe(true));
    expect(h.prompts.some(prompt => prompt.includes('日志在 /tmp/x.log'))).toBe(false);
    expect(await h.inboxRecord('om_3')).toMatchObject({ state: 'received', mergeFrom: { messageId: 'om_2', ownPrompt: '日志在 /tmp/x.log' } });

    failRead = false;
    await recovered.parts.intake.recoverInbound((await h.inboxRecord('om_3'))!, h.config);
    h.release();
    await vi.waitFor(() => expect(h.prompts.some(prompt => prompt.includes('日志在 /tmp/x.log'))).toBe(true), { timeout: 6_000 });
    expect(h.prompts.filter(prompt => prompt.includes('是 staging 环境'))).toEqual([expect.stringContaining('是 staging 环境\n\n日志在 /tmp/x.log')]);
    expect(read).toHaveBeenCalled();
  });

  it('前一条已完成、一次状态读错期间不重发前文；恢复读取后只派自己的原文', async () => {
    const h = await harness();
    await h.dispatch('om_1', 'main request');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', 'perform first write');
    const hang = vi.spyOn(h.runtime, 'cancelQueued').mockImplementationOnce(() => new Promise(() => {}));
    await h.coordinator.handle(event('om_3', 'perform second write'), h.config);
    await vi.waitFor(() => expect(hang).toHaveBeenCalledTimes(1));
    h.release();
    await vi.waitFor(async () => expect((await h.runtimeTask('perform first write'))?.status).toBe('completed'));

    const getTask = h.runtime.getTask.bind(h.runtime);
    let failRead = true;
    let mergeReadAttempted = false;
    vi.spyOn(h.runtime, 'getTask').mockImplementation(async (...args) => {
      if (failRead && new Error().stack?.includes('resumeMergedInbox')) {
        failRead = false;
        mergeReadAttempted = true;
        throw new Error('synthetic transient storage read failure');
      }
      return getTask(...args);
    });
    const recovered = await h.restart();
    // 重启恢复链已在 await 内触发 resumeMergedInbox 的那次读失败；等失败分支确实发生后再核对期间不派发。
    await vi.waitFor(() => expect(mergeReadAttempted).toBe(true));
    expect(h.prompts.some(prompt => prompt.includes('perform second write'))).toBe(false);
    expect(h.prompts.filter(prompt => prompt.includes('perform first write'))).toHaveLength(1);
    expect(await h.inboxRecord('om_3')).toMatchObject({ state: 'received', mergeFrom: { messageId: 'om_2', ownPrompt: 'perform second write' } });

    await recovered.parts.intake.recoverInbound((await h.inboxRecord('om_3'))!, h.config);
    await vi.waitFor(() => expect(h.prompts.some(prompt => prompt.includes('perform second write'))).toBe(true), { timeout: 6_000 });
    expect(h.prompts.filter(prompt => prompt.includes('perform first write'))).toHaveLength(1);
    expect(h.prompts.find(prompt => prompt.includes('perform second write'))).not.toContain('perform first write');
    expect((await h.inboxRecord('om_3'))?.mergeFrom).toBeUndefined();
  });
});

describe('自然终态保存与公开重试的归属', () => {
  it('Runtime interrupt 的旧终态保存晚于公开 retry 完成时，持久记录仍保留新轮次和新 runtime task', async () => {
    const h = await harness();
    await h.dispatch('om_natural', 'review checkpoint natural');
    await vi.waitFor(() => expect(h.task('om_natural').state).toBe('running'));
    const task = h.task('om_natural');
    const oldTaskId = task.runtimeTaskId;
    const get = h.repos.channelMappings.get.bind(h.repos.channelMappings);
    let blocked = false;
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const spy = vi.spyOn(h.repos.channelMappings, 'get').mockImplementation(async (...args) => {
      const stack = new Error().stack ?? '';
      const value = await get(...args);
      if (!blocked && args[1] === 'om_natural' && task.turn === 1 && task.finalMessageId && stack.includes('persistCardTask')) {
        blocked = true;
        await barrier;
      }
      return value;
    });
    try {
      await h.runtime.interrupt(await h.sessionId(), oldTaskId, 'ou_alice');
      await vi.waitFor(() => expect(blocked).toBe(true), { timeout: 6_000 });
      // Runtime 的 interrupt intent 与驱动 stopReason=cancelled 都可能先成为终态；这里保护的是同一条旧终态保存，不能写死其中一个标签。
      expect(['interrupted', 'cancelled']).toContain(task.state);
      expect(task.finalMessageId).toBeTruthy();
      const oldTail = task.group.tail;
      expect(await h.coordinator.handleAction({ action: 'retry', task_id: 'om_natural', turn: '1' }, 'ou_alice')).toMatchObject({ type: 'success' });
      await vi.waitFor(async () => expect(JSON.parse((await get(`lark-card:${h.config.appId}`, 'om_natural'))!.extra!).turn).toBe(2));
      await vi.waitFor(() => expect(task.state).toBe('running'));
      await task.group.tail;
      const before = JSON.parse((await get(`lark-card:${h.config.appId}`, 'om_natural'))!.extra!);
      expect(task.turn).toBe(2);
      expect(before.runtime_task_id).toBe(task.runtimeTaskId);
      expect(task.runtimeTaskId).not.toBe(oldTaskId);

      release();
      await oldTail;
      const after = JSON.parse((await get(`lark-card:${h.config.appId}`, 'om_natural'))!.extra!);
      expect(after).toMatchObject({ turn: 2, state: 'running', runtime_task_id: task.runtimeTaskId });
      expect(task.turn).toBe(2);
      expect(task.runtimeTaskId).not.toBe(oldTaskId);
    } finally { release(); spy.mockRestore(); }
  });
});

describe('/new 统一中断口径并写清停掉了什么', () => {
  it('正在执行的是别人的一轮时拒绝，写出发起人与 Web 停止', async () => {
    const h = await harness({ configPatch: named });
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.coordinator.handle(event('om_new', '/new', { senderOpenId: 'ou_bob' }), h.config);
    expect(h.markdownOf(h.receiptNamed('/new 未执行'))).toContain('只有本轮发起人 Alice 和管理员能中断正在执行的这一轮。部署者可在 Web 停止。');
    expect((await h.runtimeTask('第一件事'))?.status).toBe('running');
    expect(h.receiptNamed('/new 已受理')).toBeUndefined();
  });

  it('中断自己的这一轮：回执写标题、运行时长、取消的排队条数和随旧会话停用的定时计划', async () => {
    const automation = { listBySession: vi.fn(async () => ({ schedules: [{ name: '每日巡检', enabled: true }, { name: '已暂停的计划', enabled: false }], subscriptions: [], occurrences: [] })) };
    const h = await harness({ automation });
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '第二件事', 'ou_bob');
    await h.coordinator.handle(event('om_new', '/new'), h.config);
    const receipt = h.markdownOf(h.receiptNamed('/new 已受理'));
    expect(receipt).toContain('已中断『第一件事』（已运行不到 1 分钟），取消 1 条排队。');
    expect(receipt).toContain('以下定时计划随旧会话停用：每日巡检');
    expect(receipt).not.toContain('已暂停的计划');
    // 回执说的与事实一致：那一轮确实停了，排队的那条也不会再执行。
    await vi.waitFor(async () => expect((await h.runtimeTask('第一件事'))?.status).not.toBe('running'));
    expect((await h.runtimeTask('第二件事'))?.status).toBe('cancelled');
  });
});

describe('/cancel 与 /stop：中断正在执行的那一轮，并只取消自己的排队', () => {
  it('有正在执行的一轮：中断它并取消发送人自己的排队，别人的排队不动', async () => {
    const h = await harness();
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '第二件事');
    await h.dispatch('om_3', '第三件事', 'ou_bob');
    await h.dispatch('om_4', '第四件事');
    await h.coordinator.handle(event('om_cancel', '/cancel'), h.config);
    expect(h.markdownOf(h.receiptNamed('/cancel 已受理'))).toContain('已请求中断『第一件事』，并取消你的 2 条排队。');
    await vi.waitFor(async () => expect((await h.runtimeTask('第一件事'))?.status).toBe('interrupted'));
    expect((await h.runtimeTask('第二件事'))?.status).toBe('cancelled');
    expect((await h.runtimeTask('第四件事'))?.status).toBe('cancelled');
    await vi.waitFor(() => expect(h.prompts.at(-1)).toContain('第三件事'));
    await h.waitCard('om_2', '这条请求不会再执行');
  });

  it('/stop 遇到别人的这一轮：不中断它，只取消自己的排队，并说明原因', async () => {
    const h = await harness({ configPatch: named });
    await h.dispatch('om_1', '第一件事', 'ou_bob');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '第二件事');
    await h.coordinator.handle(event('om_stop', '/stop'), h.config);
    const receipt = h.markdownOf(h.receiptNamed('/cancel 已受理'));
    expect(receipt).toContain('已取消你的 1 条排队。');
    expect(receipt).toContain('没有中断『第一件事』：只有本轮发起人 Bob 和管理员能中断正在执行的这一轮。部署者可在 Web 停止。');
    expect((await h.runtimeTask('第一件事'))?.status).toBe('running');
    expect((await h.runtimeTask('第二件事'))?.status).toBe('cancelled');
  });

  it('没有正在执行的一轮：只取消自己的排队', async () => {
    const h = await harness();
    h.runtime.setQueueHeld(true);
    await h.dispatch('om_1', '第一件事');
    await h.dispatch('om_2', '第二件事', 'ou_bob');
    await h.coordinator.handle(event('om_cancel', '/cancel'), h.config);
    expect(h.markdownOf(h.receiptNamed('/cancel 已受理'))).toContain('已取消你的 1 条排队。');
    expect((await h.runtimeTask('第一件事'))?.status).toBe('cancelled');
    expect((await h.runtimeTask('第二件事'))?.status).toBe('queued');
  });
});

describe('服务升级排空期间的排队说明', () => {
  it('排队卡写明正在升级、无需重发，也不给插队按钮；排空结束后照常执行', async () => {
    const h = await harness();
    h.runtime.setQueueHeld(true);
    await h.dispatch('om_1', '第一件事');
    const queued = await h.waitCard('om_1', '服务正在升级，完成后会自动执行，无需重发。');
    expect(h.buttonsOf(queued)).toEqual(['取消', '刷新']);
    h.runtime.setQueueHeld(false);
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
  });
});

describe('富文本示例只有起始正文可以触发命令', () => {
  it.each(['post', 'rich_text'])('不把 %s 代码中的命令或后面的控制短语当作指令', async messageType => {
    const h = await harness({ configPatch: { busyTriage: true } });
    await h.dispatch('om_original', 'example task');
    await vi.waitFor(async () => expect((await h.runtimeTask('example task'))?.status).toBe('running'));
    const send = (id: string, nodes: object[]) => h.coordinator.handle(event(id, '', { messageType,
      content: JSON.stringify({ content: [[{ tag: 'at', user_id: 'ou_bot' }, ...nodes]] })
    }), h.config);
    const block = (text: string) => ({ tag: 'code_block', text });
    const body = (text: string) => ({ tag: 'text', text });
    const participation = { guardBotTurn: vi.fn(), handle: vi.fn(), noteHumanMessage: vi.fn(), triageBusy: vi.fn() };
    Object.assign(h.coordinator.parts.state.workflowOptions, { participation });
    const registry = new PluginCommandRegistry([{ name: 'example', scope: 'global', commands: [
      { name: 'doit', description: 'demo', template: 'expanded' }
    ] }]);
    cleanups.push(setLarkPluginCommands(registry));
    const expand = vi.spyOn(registry, 'expand');
    await send('om_code', [block('/stop')]);
    await send('om_mixed', [block('停'), body('/stop')]);
    await send('om_phrase', [block('停止')]);
    await send('om_plugin', [block('/doit')]);
    await send('om_btw_example', [block('/btw 做到哪了')]);
    expect(expand).not.toHaveBeenCalled();
    expect(h.task('om_plugin').prompt).toContain('/doit');
    expect(h.task('om_btw_example').prompt).toContain('/btw 做到哪了');
    await send('om_plain', [body('解释下面的命令'), block('/doit')]);
    expect(h.task('om_plain').prompt).toContain('/doit');
    expect(participation.triageBusy).not.toHaveBeenCalled();
    await send('om_unknown', [body('/unknown'), block('/stop')]);
    expect(h.task('om_unknown').prompt).toContain('/stop');
    expect(h.task('om_code').prompt).toBe('```\n/stop\n```');
    expect(h.task('om_mixed').prompt).toContain('\n/stop');
    expect(h.task('om_phrase').prompt).toBe('```\n停止\n```');
    expect((await h.runtimeTask('example task'))?.status).toBe('running');
    expect(h.receiptNamed('/cancel 已受理')).toBeUndefined();
    await send('om_cancel', [body('/stop'), block('示例')]);
    await vi.waitFor(async () => expect((await h.runtimeTask('example task'))?.status).toBe('cancelled'));
  });
});

describe('/btw 在原话题只查询已授权事实', () => {
  async function start(permissionPrompt?: string) {
    const h = await harness({ permissionPrompt, configPatch: { busyTriage: true } });
    h.service.getMessage.mockImplementation(async id => ({ messageId: id, chatId: 'oc_group', threadId: 'omt_topic', rootId: 'om_root',
      messageType: 'text', rawContent: '{"text":"/btw"}', sender: { type: 'user', id: 'ou_alice' }, mentions: [] }));
    const sent: any[] = [];
    const replyText = vi.fn(async input => {
      await input.beforeSend();
      sent.push(input);
      return { messageId: 'om_reply_' + input.messageId };
    });
    Object.assign(h.service, { replyText });
    h.service.update.mockImplementation(async input => {
      h.cards.push(input);
      input.onPublishedProgress?.(publishedProgress(JSON.stringify(buildLarkCard(input))));
      return { messageId: input.messageId };
    });
    await h.dispatch('om_live', '登录测试');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    const session = await h.sessionId();
    return { ...h, sent, session, replyText };
  }

  it('不进积极群观察、忙时分类、待答和审批，消息去重跨重启生效', async () => {
    const h = await start('登录测试');
    await h.dispatch('om_queued', '第二件事', 'ou_bob');
    await vi.waitFor(() => expect(h.runtime.getPendingPermissions(h.session)).toHaveLength(1));
    const tasks = await h.runtime.getTasks(h.session);
    const approvals = h.runtime.getPendingPermissions(h.session);
    const participation = { guardBotTurn: vi.fn(), handle: vi.fn(), noteHumanMessage: vi.fn(), triageBusy: vi.fn() };
    Object.assign(h.coordinator.parts.state.workflowOptions, { participation });
    const query = event('om_query', '/btw 在等谁');
    await h.coordinator.handle(query, h.config);
    await h.coordinator.handle(event('om_queue', '/btw 还有多少'), h.config);
    await h.coordinator.handle(event('om_agree', '/btw 确认执行'), h.config);
    expect(h.sent.map(input => input.text)).toEqual([expect.stringContaining('[已回答]'), expect.stringContaining('[已回答]'), expect.stringContaining('[已回答]')]);
    expect(h.sent.map(input => input.text)).toEqual([expect.stringContaining('审批'), expect.stringContaining('1 项排队'), expect.stringContaining('这里只能查询')]);
    expect(h.sent[0]).toMatchObject({ messageId: 'om_query', replyInThread: true, retry: false });
    expect(await h.inboxRecord('om_query')).toMatchObject({ event: { content: '' }, sideQuestion: { questionId: 'om_query', replyId: 'om_reply_om_query' } });
    expect((await h.inboxRecord('om_reply_om_query'))?.sideQuestion?.questionId).toBe('om_query');
    expect(h.runtime.getPendingPermissions(h.session)).toEqual(approvals);
    expect(h.resolvePermission).not.toHaveBeenCalled();
    expect(await h.runtime.getTasks(h.session)).toEqual(tasks);
    expect(h.prompts).toHaveLength(1);
    for (const method of Object.values(participation)) expect(method).not.toHaveBeenCalled();
    await h.coordinator.handle(query, h.config);
    const restarted = await h.restart();
    await restarted.handle(query, h.config);
    expect(h.replyText).toHaveBeenCalledTimes(3);
  });

  it('仅引用本轮成功发布的说明，旧尝试与未发布的原始事件不作为依据', async () => {
    const h = await start();
    const task = h.task('om_live');
    const active = (await h.runtimeTask('登录测试'))!;
    const phase = '先测登录，因为后续测试需要登录态。';
    let publish!: () => void;
    const held = new Promise<void>(done => { publish = done; });
    const send = h.service.update.getMockImplementation()!;
    h.service.update.mockImplementation(async input => { await held; return send(input); });
    h.reportProgress(phase);
    await vi.waitFor(() => expect(task.events.some(item => item.type === 'text' && (item.data as any).text === phase)).toBe(true));
    await h.coordinator.handle(event('om_unpublished', '/btw 为什么先测登录'), h.config);
    expect(h.sent.at(-1)?.text).toContain('[无可核对事实] 当前进度没有说明原因');
    publish();
    await task.requestUpdate!('running');
    await vi.waitFor(() => expect(task.publishedProgress?.phase).toEqual(phase));
    await h.coordinator.handle(event('om_plan', '/btw 为什么先测登录'), h.config);
    expect(h.sent.at(-1)?.text).toContain('任务卡');
    expect(h.sent.at(-1)?.text).toContain('「' + phase + '」');
    vi.spyOn(h.runtime, 'getTasks').mockResolvedValue([{ ...active, currentAttemptId: 'next' }]);
    await h.coordinator.handle(event('om_old', '/btw 为什么先测登录'), h.config);
    expect(h.sent.at(-1)?.text).toContain('当前进度没有说明原因');
  });

  it('迟到、原卡已换、交接失效时不读取旧进度，交接等待只报已确认状态', async () => {
    const h = await start();
    const task = h.task('om_live');
    const active = (await h.runtimeTask('登录测试'))!;
    await h.coordinator.handle(event('om_late', '/btw 还有多少', { createTime: '1' }), h.config);
    expect(h.sent.at(-1)?.text).toContain('无法确认');
    const originalCard = task.cardMessageId;
    task.cardMessageId = 'om_new_card';
    await h.coordinator.handle(event('om_moved', '/btw 还有多少'), h.config);
    expect(h.sent.at(-1)?.text).toContain('无法确认');
    task.cardMessageId = originalCard;
    const quotaSwitch = { turn: task.turn, sessionId: h.session, taskId: active.id, attemptId: active.currentAttemptId };
    Object.assign(task, { quotaSwitch, state: 'failed' });
    task.group.sessionId = undefined;
    (task.group.retiredSessionIds ??= new Set()).add(h.session);
    vi.spyOn(h.runtime, 'getTasks').mockResolvedValue([{ ...active, status: 'failed' }]);
    await h.coordinator.handle(event('om_handover', '/btw 在等谁'), h.config);
    expect(h.sent.at(-1)?.text).toContain('尚未交接');
    quotaSwitch.attemptId = 'other';
    await h.coordinator.handle(event('om_stale', '/btw 在等谁'), h.config);
    expect(h.sent.at(-1)?.text).toContain('无法确认');
    task.group.retiredSessionIds.delete(h.session);
    task.group.sessionId = h.session;
    Object.assign(task, { quotaSwitch: undefined, state: 'running' });
  });

  it('待答期间不消费旁问，也不把代码里的答案传给待答卡', async () => {
    const h = await start();
    const active = (await h.runtimeTask('登录测试'))!;
    const task = h.task('om_live');
    const workflow = h.coordinator.parts.core.workflows;
    const ask = { kind: 'ask', state: 'pending', id: 'ask', event: task.event, sessionId: h.session, taskId: active.id, turn: task.turn } as LarkInteraction;
    vi.spyOn(workflow, 'pendingAsks').mockResolvedValue([ask]);
    vi.spyOn(workflow, 'quoted').mockResolvedValue(ask);
    const respond = vi.spyOn(workflow, 'respond');
    await h.coordinator.handle(event('om_pending', '/btw 在等谁'), h.config);
    expect(h.sent.at(-1)?.text).toContain('等原提问的接收人回答');
    await h.coordinator.handle(event('om_answer_example', '', { messageType: 'post',
      content: JSON.stringify({ content: [[{ tag: 'code_block', text: '/answer ask 同意' }]] }) }), h.config);
    expect(respond).not.toHaveBeenCalled();
    expect(h.task('om_answer_example').prompt).toContain('/answer ask 同意');
  });

  it('通过持久化收件箱只受理一次，重启后不会把引用的旁问内容交给下一轮', async () => {
    const h = await start();
    const query = event('om_persisted', '/btw 是否传回主任务');
    await h.coordinator.receive(query, h.config);
    await vi.waitFor(async () => expect((await h.inboxRecord('om_persisted'))?.sideQuestion?.replyId).toBe('om_reply_om_persisted'));
    await h.coordinator.receive(query, h.config);
    const restarted = await h.restart();
    await restarted.handle(query, h.config);
    expect(h.sent).toHaveLength(1);
    expect(h.prompts).toHaveLength(1);
    const prior = ['om_persisted', 'om_reply_om_persisted'].map(messageId => ({
      messageId, threadId: 'omt_topic', chatId: 'oc_group', createTime: String(Date.now() - 100),
      messageType: 'text', rawContent: '{"text":"编辑过的旁问材料"}', sender: { type: 'user', id: 'ou_alice' }, mentions: []
    }));
    h.service.getMessageItems.mockResolvedValue([prior[1]]);
    h.service.listChatMessages.mockResolvedValue({ items: prior, hasMore: false });
    h.release();
    await vi.waitFor(async () => expect((await h.runtimeTask('登录测试'))?.status).toBe('completed'));
    await restarted.handle(event('om_next', '接着测试', { parentId: 'om_reply_om_persisted' }), h.config);
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2));
    expect(h.prompts[1]).toContain('接着测试');
    expect(h.prompts[1]).not.toMatch(/编辑过的旁问材料|是否传回主任务/);
  });

  it('普通群从根消息续接时，首次、查过状态和重启后均可旁问，缓存不能越过发起人与话题核验', async () => {
    const h = await harness();
    await h.dispatch('om_root', '测试顶层请求', 'ou_alice', { rootId: undefined, threadId: undefined });
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    const session = await h.sessionId();
    const sent: string[] = [];
    Object.assign(h.service, { replyText: async (input: any) => {
      await input.beforeSend();
      sent.push(input.text);
      return { messageId: 'om_reply_' + input.messageId };
    } });
    const ask = async (coordinator: LarkMessageCoordinator, id: string, actor = 'ou_alice', rootId = 'om_root') => {
      h.service.getMessage.mockImplementation(async messageId => ({
        messageId, chatId: 'oc_group', threadId: 'omt_topic', rootId, messageType: 'text',
        rawContent: '{"text":"/btw 还有多少"}', sender: { type: 'user', id: actor }, mentions: []
      }));
      const count = sent.length;
      await coordinator.handle(event(id, '/btw 还有多少', { senderOpenId: actor, rootId }), h.config);
      expect(sent).toHaveLength(count + 1);
      return sent.at(-1);
    };
    expect(await ask(h.coordinator, 'om_first')).toContain('0 项排队');
    await h.coordinator.handle(event('om_status', '/status'), h.config);
    const key = 'cli_queue:oc_group:thread:om_root';
    expect(h.coordinator.parts.state.groups.get(key)?.sessionId).toBe(session);
    expect(await ask(h.coordinator, 'om_cached')).toContain('0 项排队');
    expect(await ask(h.coordinator, 'om_other_person', 'ou_bob')).toContain('无法确认');
    h.coordinator.parts.state.groups.set('cli_queue:oc_group:thread:om_unrelated', { sessionId: session, tail: Promise.resolve() });
    expect(await ask(h.coordinator, 'om_other_topic', 'ou_alice', 'om_unrelated')).toContain('无法确认');
    const restarted = await h.restart();
    expect(await ask(restarted, 'om_restarted')).toContain('0 项排队');
    await restarted.handle(event('om_queue_check', '/queue'), h.config);
    expect(await ask(restarted, 'om_rebound')).toContain('0 项排队');
    expect(h.prompts).toHaveLength(1);
    expect(await h.runtime.getTasks(session)).toHaveLength(1);
  });

  it('未唤醒时无动作，附件不读取，旧插件只显示当前作用域的改名提示', async () => {
    const h = await start();
    await h.coordinator.handle(event('om_silent', '/btw', { mentions: [] }), h.config);
    expect(h.sent).toHaveLength(0);
    await h.coordinator.handle(event('om_img', '', { messageType: 'post',
      content: JSON.stringify({ content: [[{ tag: 'text', text: '/btw' }, { tag: 'img', image_key: 'image' }]] }) }), h.config);
    expect(h.sent.at(-1)?.text).toContain('只支持纯文字');
    expect(h.service.downloadMessageResource).not.toHaveBeenCalled();
    cleanups.push(setLarkPluginCommands(new PluginCommandRegistry(['cli_queue', 'other'].map((id, index) => ({
      name: 'legacy' + index, scope: 'bot:' + id, commands: [{ name: 'btw', template: 'plugin work', description: 'old' }]
    })))));
    await h.coordinator.handle(event('om_conflict', '/btw 进度'), h.config);
    expect(h.sent.at(-1)?.text).toContain('/legacy0:btw');
    expect(h.sent.at(-1)?.text).not.toContain('/legacy1:btw');
    expect(await h.runtime.getTasks(h.session)).toHaveLength(1);
  });

  it('原文撤回、换轮、撤权或发送不确定都不向群补发', async () => {
    const h = await start();
    const before = h.service.send.mock.calls.length;
    const active = (await h.runtimeTask('登录测试'))!;
    h.service.getMessage.mockResolvedValueOnce({ deleted: true } as any);
    await h.coordinator.handle(event('om_recalled', '/btw'), h.config);
    const getTasks = vi.spyOn(h.runtime, 'getTasks');
    getTasks.mockResolvedValueOnce([active]).mockResolvedValueOnce([{ ...active, currentAttemptId: 'next' }]);
    await h.coordinator.handle(event('om_changed', '/btw'), h.config);
    const access = vi.spyOn(h.coordinator.parts.core, 'currentAccess').mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await h.coordinator.handle(event('om_revoked', '/btw'), h.config);
    expect(access).toHaveBeenCalledTimes(2);
    h.replyText.mockRejectedValueOnce(new Error('timeout'));
    await h.coordinator.handle(event('om_unknown', '/btw'), h.config);
    await h.coordinator.handle(event('om_unknown', '/btw'), h.config);
    expect(h.replyText).toHaveBeenCalledTimes(4);
    expect(h.sent).toHaveLength(0);
    expect(h.service.send).toHaveBeenCalledTimes(before);
    expect(await h.runtime.getTasks(h.session)).toHaveLength(1);
  });
});

it('私聊中的卡片标题不能停止任务、回答待答或批准操作，补读失败也保留图文', async () => {
  const h = await harness({ permissionPrompt: '继续运行' });
  const direct = { chatType: 'p2p', threadId: undefined, rootId: undefined, mentions: [] };
  await h.dispatch('om_running', '继续运行', 'ou_alice', direct);
  const session = await h.sessionId();
  await vi.waitFor(() => expect(h.runtime.getPendingPermissions(session)).toHaveLength(1));
  const current = (await h.runtimeTask('继续运行'))!;
  const workflow = h.coordinator.parts.core.workflows;
  const respond = vi.spyOn(workflow, 'respond');
  const card = (id: string, content: object) => h.coordinator.handle(event(id, '', { ...direct, messageType: 'interactive', content: JSON.stringify(content) }), h.config);
  h.service.getMessageItems.mockResolvedValueOnce([{ messageId: 'om_stop', chatId: 'oc_group', messageType: 'interactive',
    rawContent: JSON.stringify({ card_link: { url: 'https://example.invalid/safe' } }) }]);
  await card('om_stop', { title: '/stop' });
  expect((await h.runtimeTask('继续运行'))?.status).toBe('running');
  await vi.waitFor(async () => expect((await h.inboxRecord('om_stop'))?.materials?.prompt).toContain('https://example.invalid/safe'));
  expect((await h.inboxRecord('om_stop'))?.request?.prompt).not.toContain('/stop');
  const ask = { kind: 'ask', state: 'pending', id: 'ask', event: h.task('om_running').event, taskId: current.id, sessionId: session, turn: 1 } as LarkInteraction;
  vi.spyOn(workflow, 'quoted').mockResolvedValue(ask);
  vi.spyOn(workflow, 'pendingAsks').mockResolvedValue([ask]);
  h.service.getMessageItems.mockRejectedValueOnce(new Error('read unavailable'));
  await card('om_answer', { json_card: JSON.stringify({ title: '/answer ask 同意', elements: [
    { tag: 'markdown', content: '原始正文' }, { tag: 'img', img_key: 'img_raw' }
  ] }) });
  await vi.waitFor(async () => expect((await h.inboxRecord('om_answer'))?.materials?.prompt).toContain('原始正文'));
  expect(h.service.downloadMessageResource).toHaveBeenCalledWith('om_answer', 'img_raw', 'image', expect.anything());
  await card('om_approve', { title: '/approve native_permission' });
  await card('om_no_link', { title: '/stop' });
  await vi.waitFor(async () => expect((await h.inboxRecord('om_no_link'))?.state).toBe('accepted'));
  expect(respond).not.toHaveBeenCalled();
  expect(h.resolvePermission).not.toHaveBeenCalled();
  expect(h.runtime.getPendingPermissions(session)).toHaveLength(1);
  expect((await h.runtimeTask('继续运行'))?.status).toBe('running');
});

it('带附件的消息同样把引用标成他人的资料，附件说明单独成段', async () => {
  const h = await harness();
  h.service.getMessageItems.mockResolvedValue([{ messageId: 'om_quoted', chatId: 'oc_group', messageType: 'text', rawContent: '{"text":"别人写的引用正文"}', sender: { type: 'user' }, mentions: [] }]);
  await h.coordinator.handle(event('om_with_image', '', { parentId: 'om_quoted', messageType: 'post',
    content: JSON.stringify({ content: [[{ tag: 'text', text: '看看这张图' }, { tag: 'img', image_key: 'img_key' }]] }) }), h.config);
  await vi.waitFor(async () => expect((await h.inboxRecord('om_with_image'))?.materials).toBeDefined());
  const { prompt, promptParts } = (await h.inboxRecord('om_with_image'))!.materials!;
  expect(promptParts?.map(part => `${part.prefix ?? ''}${part.content}${part.suffix ?? ''}`).join('')).toBe(prompt);
  expect(promptParts?.filter(part => part.content.includes('别人写的引用正文')).map(part => part.kind)).toEqual(['reference']);
  const request = promptParts!.filter(part => part.kind === 'user_request').map(part => part.content);
  expect(request).toHaveLength(1);
  expect(request[0]).toContain('看看这张图');
  expect(request[0]).not.toContain('附件处理结果');
  expect(promptParts!.at(-1)).toMatchObject({ kind: 'dynamic_context', trustScope: 'host', content: expect.stringContaining('[Dutydeck 飞书附件处理结果]') });
});

describe('执行中发起人自己再发的话直接送进当前这一轮', () => {
  const direct = { steerOwnMessages: true };
  const injected = () => vi.fn(async (_prompt: string) => 'injected' as const);
  async function start(options: Parameters<typeof harness>[0] = {}) {
    const steer = options.steer ?? injected();
    const h = await harness({ ...options, steer, configPatch: { ...direct, ...options.configPatch } });
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    const triageBusy = vi.fn(async () => ({ kind: 'queue' as const }));
    const participation = { guardBotTurn: vi.fn(), handle: vi.fn(), noteHumanMessage: vi.fn(), taskContext: vi.fn(async () => undefined), instructions: vi.fn(async () => ''), triageBusy };
    return { ...h, steer: steer as ReturnType<typeof injected>, triageBusy, withParticipation: () => Object.assign(h.coordinator.parts.state.workflowOptions, { participation }) };
  }

  it('不调用模型就送进去，卡片写明已送达，不另起一轮', async () => {
    const h = await start();
    await h.dispatch('om_2', '顺便看下日志');
    await vi.waitFor(async () => expect((await h.runtimeTask('顺便看下日志'))?.status).toBe('completed'));
    expect(h.steer).toHaveBeenCalledTimes(1);
    expect(h.steer.mock.calls[0]![0]).toContain('顺便看下日志');
    await h.waitCard('om_2', injectedNote);
    expect(h.prompts).toHaveLength(1);
  });

  it('忙时先判断也开着时，自己的话不再经过模型，别人的话仍由它判断', async () => {
    const h = await start({ configPatch: { busyTriage: true } });
    h.withParticipation();
    await h.dispatch('om_2', '顺便看下日志');
    await vi.waitFor(() => expect(h.steer).toHaveBeenCalledTimes(1));
    expect(h.triageBusy).not.toHaveBeenCalled();
    await h.dispatch('om_3', '再看下监控', 'ou_bob');
    expect(h.triageBusy).toHaveBeenCalledTimes(1);
    expect(h.steer).toHaveBeenCalledTimes(1);
  });

  it('没有打开时照常排队', async () => {
    const h = await start({ configPatch: { steerOwnMessages: false } });
    await h.dispatch('om_2', '顺便看下日志');
    await h.waitCard('om_2', '不会传给它');
    expect(h.steer).not.toHaveBeenCalled();
  });

  it('别人的话、带附件的、未知斜杠命令和叫停类的话照常排队', async () => {
    const h = await start();
    await h.dispatch('om_bob', '再看下监控', 'ou_bob');
    await h.dispatch('om_slash', '/unknown 看下日志');
    await h.dispatch('om_stop', '先停一下！别改数据库了');
    await h.coordinator.handle(event('om_image', '', { messageType: 'image', content: JSON.stringify({ image_key: 'img_x' }) }), h.config);
    await h.coordinator.handle(event('om_post', '', { messageType: 'post',
      content: JSON.stringify({ content: [[{ tag: 'at', user_id: 'ou_bot' }, { tag: 'text', text: '按图改' }], [{ tag: 'img', image_key: 'img_y' }]] }) }), h.config);
    await vi.waitFor(async () => expect((await h.runtime.getTasks(await h.sessionId())).filter(item => item.status === 'queued')).toHaveLength(5));
    expect(h.steer).not.toHaveBeenCalled();
    expect((await h.runtimeTask('第一件事'))?.status).toBe('running');
  });

  it('停止控制短语仍然停止当前这一轮，不会被送进去', async () => {
    const h = await start();
    await h.coordinator.handle(event('om_stop', '停'), h.config);
    await vi.waitFor(async () => expect((await h.runtimeTask('第一件事'))?.status).not.toBe('running'));
    expect(h.steer).not.toHaveBeenCalled();
  });

  describe('只认当前这一轮的发起人本人，送进去之前再核一次权限', () => {
    const people: Partial<StoredLarkConfig> = { ...named, allowedBots: [{ openId: 'ou_helper', name: 'Helper' }] };
    const until = () => { let done!: () => void; const wait = new Promise<void>(resolve => { done = resolve; }); cleanups.push(done); return { wait, done }; };

    it.each([
      ['同事的普通文字', 'ou_bob', 'user'], ['机器人转述的消息', 'ou_helper', 'app'],
    ])('%s照常排队，不送进去', async (_, sender, senderType) => {
      const h = await start({ configPatch: people });
      await h.dispatch('om_2', '顺便看下日志', sender, { senderType });
      await h.waitCard('om_2', '不会传给它');
      expect(h.steer).not.toHaveBeenCalled(); expect((await h.runtimeTask('顺便看下日志'))?.status).toBe('queued');
    });

    it.each([['它自己', 'ou_helper', 'app'], ['真人', 'ou_alice', 'user']])('别的机器人发起的一轮：%s再发照常排队，不送进去', async (_, sender, senderType) => {
      const steer = injected();
      const h = await harness({ steer, configPatch: { ...direct, ...people } });
      await h.dispatch('om_1', '巡检一遍', 'ou_helper', { senderType: 'app' });
      await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
      await h.dispatch('om_2', '再补一项', sender, { senderType });
      await h.waitCard('om_2', '不会传给它');
      expect(steer).not.toHaveBeenCalled(); expect((await h.runtimeTask('再补一项'))?.status).toBe('queued');
    });

    it('定时任务发起的一轮没有真人发起人：建计划的人再发也照常排队', async () => {
      const first = until(), scheduled = until();
      const h = await start({ configPatch: people, hold: prompt => prompt.includes('定时巡检') ? scheduled.wait : first.wait });
      first.done();
      await vi.waitFor(async () => expect((await h.runtimeTask('第一件事'))?.status).toBe('completed'));
      await h.runtime.dispatch(await h.sessionId(), '定时巡检', 'queue', undefined, undefined, 'ou_alice', 'schedule:1');
      await vi.waitFor(async () => expect((await h.runtimeTask('定时巡检'))?.status).toBe('running'));
      await h.dispatch('om_2', '顺便看下日志');
      await h.waitCard('om_2', '不会传给它');
      expect(h.steer).not.toHaveBeenCalled();
    });

    /** 判断通过之后、送进终端之前停一下，好在这段时间里改权限或换轮次。 */
    const beforeDelivery = (h: Awaited<ReturnType<typeof start>>, change: () => Promise<unknown>) => {
      const runner = h.coordinator.parts.runner, original = runner.steerQueuedTurn.bind(runner);
      return vi.spyOn(runner, 'steerQueuedTurn').mockImplementationOnce(async (...args) => { await change(); return original(...args); });
    };

    it.each(['移出名单', '关闭监听'])('等待期间发起人被撤权（%s）：不送进去，留在队里并写明原因', async how => {
      const h = await start({ configPatch: people });
      const delivery = beforeDelivery(h, () => h.repos.config.set(larkBotsConfigKey, JSON.stringify([how === '关闭监听' ? { ...h.config, listening: false } : { ...h.config, allowedUsers: [{ openId: 'ou_bob', name: 'Bob' }] }])));
      await h.dispatch('om_2', '顺便看下日志');
      await vi.waitFor(() => expect(delivery).toHaveBeenCalled());
      expect(await delivery.mock.results[0]!.value).toMatchObject({ denied: true });
      expect(h.steer).not.toHaveBeenCalled(); expect((await h.runtimeTask('第一件事'))?.status).toBe('running');
    });

    it('等待期间换成别人发起的一轮：不送进那一轮', async () => {
      const first = until(), second = until();
      const h = await start({ configPatch: people, hold: prompt => prompt.includes('别人的事') ? second.wait : first.wait });
      await h.dispatch('om_bob', '别人的事', 'ou_bob');
      const delivery = beforeDelivery(h, async () => { first.done(); await vi.waitFor(async () => expect((await h.runtimeTask('别人的事'))?.status).toBe('running')); });
      await h.dispatch('om_2', '顺便看下日志');
      await vi.waitFor(() => expect(delivery).toHaveBeenCalled());
      expect(await delivery.mock.results[0]!.value).toMatchObject({ note: expect.stringContaining('已经变化') });
      expect(h.steer).not.toHaveBeenCalled(); expect((await h.runtimeTask('顺便看下日志'))?.status).toBe('queued');
    });

    it('忙时先判断也开着、模型把同事的话判为补充：同事不能中断这一轮，也就不能送进去', async () => {
      const h = await start({ configPatch: { ...people, busyTriage: true } });
      h.withParticipation();
      h.triageBusy.mockResolvedValue({ kind: 'supplement' } as never);
      await h.dispatch('om_2', '顺便看下日志', 'ou_bob');
      await h.waitCard('om_2', '仍在排队');
      expect(h.triageBusy).toHaveBeenCalledTimes(1);
      expect(h.steer).not.toHaveBeenCalled(); expect((await h.runtimeTask('顺便看下日志'))?.status).toBe('queued');
    });
  });

  it('这一刻送不进去时留在队里，不中断当前这一轮', async () => {
    const h = await start({ steer: vi.fn(async () => 'promptRequired' as const) });
    await h.dispatch('om_2', '顺便看下日志');
    await h.waitCard('om_2', '仍在排队');
    expect((await h.runtimeTask('顺便看下日志'))?.status).toBe('queued');
    expect((await h.runtimeTask('第一件事'))?.status).toBe('running');
    expect(h.steerQueued).not.toHaveBeenCalled();
    h.release();
    await vi.waitFor(() => expect(h.prompts.filter(prompt => prompt.includes('顺便看下日志'))).toHaveLength(1));
  });

  it('送进去后 Agent 始终没有执行：这一轮的过程卡和时间线都写明要重发哪一条，不自动重发', async () => {
    const h = await start();
    await h.dispatch('om_2', '顺便看下日志');
    await vi.waitFor(() => expect(h.steer).toHaveBeenCalledTimes(1));
    await vi.waitFor(async () => expect((await h.runtimeTask('顺便看下日志'))?.status).toBe('completed'));
    const { createHash } = await import('node:crypto');
    h.emitStatus({ state: 'steering_unused', sha256: createHash('sha256').update(h.steer.mock.calls[0]![0]).digest('hex').slice(0, 16) });
    await h.waitCard('om_1', '插话没有执行，请重发：「顺便看下日志」');
    h.release();
    await vi.waitFor(async () => expect((await h.runtimeTask('第一件事'))?.status).toBe('completed'));
    await vi.waitFor(() => {
      const receipt = h.cards.filter(card => card.taskId === 'om_1' && card.cardKind === 'process' && card.state === 'completed').at(-1);
      expect(receipt).toBeDefined();
      const body = (buildLarkCard(receipt) as any).body.elements as Array<Record<string, unknown>>;
      expect(body.some(element => String(element.content ?? '').includes('插话没有执行，请重发：「顺便看下日志」'))).toBe(true);
    }, { timeout: 6_000 });
    const notices = (await h.runtime.getEvents(await h.sessionId())).filter(item => (item.data as any)?.state === 'notice');
    expect(notices.map(item => (item.data as any).message)).toEqual(['插话没有执行，请重发：「顺便看下日志」']);
    expect(notices[0]!.taskId).toBe((await h.runtimeTask('第一件事'))!.id);
    expect(h.prompts).toHaveLength(1); expect(h.steer).toHaveBeenCalledTimes(1);
  });

  it.each(['取消', '暂停一下', '中断当前任务', '停止当前任务！', '先暂停', '取消吧', '终止本轮', '取消，改成先看日志', '暂停一下，先别动数据库'])('「%s」是在叫停：照常排队并把中断按钮排在最前，不当插话', async text => {
    const h = await start();
    await h.dispatch('om_mixed', text);
    const card = await h.waitCard('om_mixed', '不会传给它');
    expect(h.buttonsOf(card)[0]).toBe(promoteLabel);
    expect(h.steer).not.toHaveBeenCalled(); expect((await h.runtimeTask('第一件事'))?.status).toBe('running');
  });

  it.each(['取消订单接口也要加鉴权', '取消订单接口', '暂停按钮的颜色改成灰色', '中断重连', '不要取消', '取消任务列表的缓存'])('「%s」是普通要求，照常送进去', async text => {
    const h = await start();
    await h.dispatch('om_plain', text);
    await vi.waitFor(() => expect(h.steer).toHaveBeenCalledTimes(1));
  });

  it('当前 Agent 不支持插话时和没打开一样：连发的消息仍合并成一条排队', async () => {
    const h = await harness({ configPatch: direct });
    await h.dispatch('om_1', '第一件事');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.dispatch('om_2', '第二件事');
    await h.waitCard('om_2', '不会传给它');
    await h.dispatch('om_3', '第三件事');
    const queued = (await h.runtime.getTasks(await h.sessionId())).filter(item => item.status === 'queued');
    expect(queued).toHaveLength(1);
    expect(queued[0]!.prompt).toContain('第二件事');
    expect(queued[0]!.prompt).toContain('第三件事');
  });

  it('连发两条时按先后送进去，后一条不会因为前一条还没有回执而退回排队', async () => {
    let settle!: () => void;
    const first = new Promise<void>(resolve => { settle = resolve; });
    const steer = vi.fn(async (prompt: string) => { if (prompt.includes('看下日志')) await first; return 'injected' as const; });
    const h = await start({ steer });
    const one = h.dispatch('om_2', '看下日志');
    await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
    const two = h.dispatch('om_3', '也看下监控');
    await vi.waitFor(async () => expect(await h.inboxRecord('om_3')).toMatchObject({ state: 'received' }));
    expect(steer).toHaveBeenCalledTimes(1);
    settle();
    await Promise.all([one, two]);
    await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(2));
    expect(steer.mock.calls[1]![0]).toContain('也看下监控');
    await vi.waitFor(async () => expect((await h.runtimeTask('也看下监控'))?.status).toBe('completed'));
    expect(h.prompts).toHaveLength(1);
  });
});
