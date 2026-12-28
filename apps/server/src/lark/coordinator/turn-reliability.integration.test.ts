import { callbackValueOf } from '../../../../../tests/support/lark-card.js';
import { defaultDriverProviders } from '../../driver-providers.js';
import { TestLarkCoordinator } from './test-fixture.js';
import { TurnRecoveryDecisions, turnDecisionKey } from './recovery-decision.js';
import { MattersService } from '../../work/matters.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime } from '@dutydeck/runtime';
import type { AgentConfig, DriverFactory, NormalizedDriverEvent } from '@dutydeck/shared';
import { larkBotsConfigKey, type StoredLarkConfig } from '../../bots/config.js';
import { type PersistedLarkCardTask } from './coordinator.js';
import { completeExplicitFinal, explicitFinalContext, sendExplicitFinal } from '../delivery/explicit-final.js';
import { larkControlPhrase } from './chat-commands.js';
import { larkAgentAvailabilityLine } from '../commands/commands.js';
import { larkAgentUnavailableReason } from '../session/agent-fallback.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { buildLarkCard } from '../cards/layout.js';
import { LarkServiceError } from '../api/client.js';
import { larkResultKey, larkSilentResultAnchor } from '../delivery/result-delivery.js';
import { resolveUnknownTask } from '../../tasks/resolution.js';

/**
 * 执行可靠性（真实 Runtime + SQLite，只替换飞书服务）：
 * - A2：不是重启切断的「结果未知」一轮，Agent 已停下且没有对外操作时自动结束；否则停下给「在原对话继续」「重新执行」「放弃」。
 * - 「在原对话继续」：不重放原请求，在原会话里发接续说明；无进展超时停下的结果卡、排在结果未知后面的排队卡上同样可用。
 * - A1：Agent 没登录时不开新一轮，直接在话题里说清楚怎么修。
 * - C2：话题里的「继续」「停」「重来」。
 */

const until = async (check: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 600; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('condition not reached');
};
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Step = { kind: 'ok'; wait?: Promise<void>; text?: string } | { kind: 'unconfirmed'; tools?: NormalizedDriverEvent[] } | { kind: 'idle_timeout'; unconfirmed?: boolean } | { kind: 'login' } | { kind: 'provider'; code: string; detail?: Record<string, unknown>; activity?: NormalizedDriverEvent[] };

function feishu() {
  let issued = 0;
  const byKey = new Map<string, string>();
  const deliver = async (input: any) => {
    const existing = input.idempotencyKey ? byKey.get(input.idempotencyKey) : undefined;
    if (existing) return { messageId: existing };
    const messageId = `om_bot_${++issued}`;
    if (input.idempotencyKey) byKey.set(input.idempotencyKey, messageId);
    return { messageId };
  };
  return {
    addReaction: vi.fn(async () => ({ messageId: 'om_any', reactionId: 'reaction', emojiType: 'OK' })),
    deleteReaction: vi.fn(async () => {}),
    reply: vi.fn(deliver),
    send: vi.fn(deliver),
    replyText: vi.fn(deliver),
    update: vi.fn(async (input: any) => ({ messageId: input.messageId })),
    getUserEmails: vi.fn(async () => ['alice@example.com']),
    listChatMembers: vi.fn(async () => ({ items: [{ memberId: 'ou_alice', memberType: 'user', name: 'Alice' }], hasMore: false })),
    listChatMessages: vi.fn(async () => ({ items: [], hasMore: false }))
  };
}

const message = (messageId: string, text: string): LarkMessageEvent => ({
  messageId, chatId: 'oc_group', chatType: 'group', rootId: 'om_root', threadId: 'omt_topic', messageType: 'text',
  content: JSON.stringify({ text: `@_user_1 ${text}` }), senderOpenId: 'ou_alice', senderType: 'user',
  mentions: [{ key: '@_user_1', name: 'Dutydeck', openId: 'ou_bot' }]
});

const buttonTexts = (card: any) => [...JSON.stringify(buildLarkCard(card)).matchAll(/"tag":"plain_text","content":"([^"]+)"/g)].map(match => match[1]);
/** 改版前过程卡上「在原对话继续」「重新执行」「放弃」的回调值（第一条消息第 1 轮）：卡面后来改成只读，之前发出的卡照样能点。 */
const oldHeldCard = {
  continue_in_place: { action: 'continue_in_place', task_id: 'om_first', turn: '1' },
  replay_turn: { action: 'replay_turn', task_id: 'om_first', turn: '1' },
  abandon_turn: { action: 'abandon_turn', task_id: 'om_first', turn: '1' }
};
const push: NormalizedDriverEvent = { type: 'tool_call', data: { id: 'call_push', name: 'Bash', status: 'running', input: { command: 'git push origin master' } } };

async function topic(options: { fallback?: boolean; agentStatusCheck?: () => Promise<'logged_in' | 'logged_out' | 'unknown'> } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-lark-reliability-'));
  const agent: AgentConfig = { id: 'reliability-fixture', name: 'Fixture', command: 'unused', args: [], protocol: 'acp', cwd, env: {},
    permissionMode: 'full-trust', timeout: 60, capabilities: { pause: false, resume: true }, builtin: false };
  const config: StoredLarkConfig = { appId: 'app', appSecret: 'fixture', workspace: cwd, defaultAgentId: agent.id, ...(options.fallback ? { fallbackAgentId: 'spare' } : {}),
    fullTrustConfirmed: true, listening: true, preInjectPrompt: '', structuredAskCards: false, groupCardMention: false,
    groupToolsEnabled: false, groupToolsAllowSend: false, pushIntervalMs: 60_000, hideTraceOnComplete: false,
    allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }], allowedEmails: [], allowedBots: [], peerBotsAllowed: false,
    highRiskAllowedUsers: [], highRiskAllowedEmails: [], highRiskPattern: 'danger', riskControlMode: 'off' };
  const prompts: Array<{ sessionId: string; prompt: string }> = [];
  const steps: Step[] = [];
  const agentState = { idle: true, busy: false, stops: 0 };
  const factory: DriverFactory = (_agent, _protocol, emit, _exit, sessionId) => ({
    start: async () => {}, resume: async () => {}, interrupt: async () => {}, isStopped: async () => true, stop: async () => { agentState.stops++; },
    isIdle: () => agentState.idle,
    // 真实 PTY 在输入框残留草稿时报 unknown（认不出输入框），不是 busy。
    quiescence: () => agentState.idle ? { state: 'idle' as const, evidence: 'fixture_idle' }
      : agentState.busy ? { state: 'busy' as const, evidence: 'status_activity' } : { state: 'unknown' as const, evidence: 'composer_not_recognized' },
    send: async (input: any) => {
      prompts.push({ sessionId, prompt: typeof input === 'string' ? input : input.prompt });
      const step = steps.shift() ?? { kind: 'ok' };
      if (step.kind === 'unconfirmed') {
        for (const event of step.tools ?? []) emit(event);
        throw Object.assign(new Error('Agent 没确认收到消息'), { code: 'DRIVER_INPUT_UNCONFIRMED' });
      }
      if (step.kind === 'idle_timeout') {
        emit({ type: 'error', data: { message: '3 分钟没有任何输出，已停止', code: 'AGENT_IDLE_TIMEOUT', timeoutMinutes: 3, retryable: true } });
        // 取消没确认：这一轮进入结果未知，原因码同样是 AGENT_IDLE_TIMEOUT。
        if (step.unconfirmed) throw Object.assign(new Error('3 分钟没有任何输出，取消未确认'), { code: 'AGENT_IDLE_TIMEOUT' });
        emit({ type: 'completed', data: { stopReason: 'idle_timeout' } });
        return;
      }
      if (step.kind === 'provider') {
        for (const event of step.activity ?? []) emit(event);
        emit({ type: 'error', data: { code: step.code, message: 'Provider unavailable', ...step.detail } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
        return;
      }
      if (step.kind === 'login') {
        emit({ type: 'error', data: { message: 'Agent 未登录，没有处理这条消息', code: 'AGENT_LOGIN_REQUIRED', retryable: false } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
        return;
      }
      if (step.wait) await step.wait;
      emit({ type: 'text', data: { text: step.text ?? '已完成' } });
      emit({ type: 'completed', data: { stopReason: 'end_turn' } });
    }
  }) as any;
  const probe = () => ({ protocol: 'acp' as const, available: true, pause: false, resume: true });
  /** 一个服务进程；restart 按守护进程重启的顺序关停再打开，跑一次启动对账。age 在启动对账之前改写运行时读到的时间。 */
  const boot = async (first: boolean, age?: (runtime: DutydeckRuntime) => void) => {
    const repos = createRepositories(join(cwd, 'state.db'), { newDatabaseAuthority: 'ledger_v1' });
    if (first) await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));
    const runtime = new DutydeckRuntime(repos, { providers: defaultDriverProviders(), matterTracking: new MattersService(repos), driverIdleTimeoutMs: 0, probe, driverFactory: factory,
      ...(options.agentStatusCheck ? { agentStatusCheck: options.agentStatusCheck } : {}) } as any);
    await runtime.initialize([agent, ...(options.fallback ? [{ ...agent, id: 'spare', name: 'Spare', model: 'spare-model' }] : [])]);
    age?.(runtime);
    const service = feishu();
    const coordinator = new TestLarkCoordinator(runtime, service as any, { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any, Math.random, 'ou_bot',
      undefined, repos.channelMappings, undefined, undefined, undefined, { store: repos.config });
    await coordinator.initializeWorkflows(config);
    await coordinator.reconcile(config);
    return { repos, runtime, service, coordinator };
  };
  let daemon: Awaited<ReturnType<typeof boot>> | undefined = await boot(true);
  const shutdown = async () => {
    if (!daemon) return;
    daemon.coordinator.stop(); await daemon.runtime.shutdown(); daemon.repos.close(); daemon = undefined;
  };
  /**
   * 服务重启。age 改写重启前留下的时间（事件时间、这一轮与排队任务的开始时间），模拟「这些是多久以前的」，返回空串表示取不到；
   * 启动时账本补记的事件保持原样。
   */
  const restart = async (age?: (value: string) => string) => {
    await shutdown();
    const cutAt = Date.now();
    if (age) await new Promise(resolve => setTimeout(resolve, 5));
    daemon = await boot(false, age && (runtime => {
      const at = (value: string) => Date.parse(value) <= cutAt ? age(value) : value;
      const getEvents = runtime.getEvents.bind(runtime);
      const getTasks = runtime.getTasks.bind(runtime);
      const inspect = runtime.inspectExecutionRecovery.bind(runtime);
      vi.spyOn(runtime, 'getEvents').mockImplementation(async (...args) => (await getEvents(...args)).map(event => ({ ...event, timestamp: at(event.timestamp) })));
      const getAttemptActivity = runtime.getAttemptActivity.bind(runtime);
      vi.spyOn(runtime, 'getAttemptActivity').mockImplementation(async (...args) => {
        const activity = await getAttemptActivity(...args);
        return { ...activity, activityTimestamps: activity.activityTimestamps.map(at) };
      });
      vi.spyOn(runtime, 'getTasks').mockImplementation(async (...args) => (await getTasks(...args)).map(task => ({ ...task, createdAt: at(task.createdAt) })));
      vi.spyOn(runtime, 'inspectExecutionRecovery').mockImplementation(async (...args) => {
        const result = await inspect(...args);
        return { ...result, tasks: result.tasks.map(task => task.attempt ? { ...task, attempt: { ...task.attempt, createdAt: at(task.attempt.createdAt) } } : task) };
      });
    }));
  };
  cleanups.push(async () => { await shutdown(); await rm(cwd, { recursive: true, force: true }); });
  const d = () => daemon!;

  const mapping = async (id = 'om_first') => {
    const row = await d().repos.channelMappings.get('lark-card:app', id);
    return { sessionId: row!.sessionId, saved: JSON.parse(row!.extra!) as PersistedLarkCardTask };
  };
  const tasks = async (id = 'om_first') => d().runtime.getTasks((await mapping(id)).sessionId);
  const calls = () => [...d().service.reply.mock.calls, ...d().service.send.mock.calls, ...d().service.update.mock.calls].map(([input]) => input as any);
  const lastUpdate = (messageId: string) => d().service.update.mock.calls.map(([input]) => input as any).filter(input => input.messageId === messageId).at(-1);
  /** 某条消息这一轮的结果卡（结果卡与它的 messageId）。 */
  const resultCard = async (id = 'om_first') => {
    const { saved } = await mapping(id);
    const card = calls().filter(input => input.cardKind === 'result' && input.taskId === id && input.turn === saved.turn).at(-1);
    return card && { card, messageId: saved.final_message_id! };
  };
  const texts = () => d().service.replyText.mock.calls.map(([input]) => (input as any).text as string);
  /** 结果未知提醒卡（带 unknownTaskTarget 的那张）。 */
  const unknownNotice = () => calls().find(input => input.capabilities?.unknownTaskTarget);
  const send = async (id: string, text: string) => { await d().coordinator.handle(message(id, text), config); };
  return { config, prompts, steps, agentState, mapping, tasks, calls, lastUpdate, resultCard, texts, unknownNotice, send, restart,
    get runtime() { return d().runtime; }, get repos() { return d().repos; }, get service() { return d().service; }, get coordinator() { return d().coordinator; } };
}
type Topic = Awaited<ReturnType<typeof topic>>;
const daysEarlier = (days: number) => (value: string) => new Date(Date.parse(value) - days * 86_400_000).toISOString();

/** 第一条消息停在「结果未知」（原因码 DRIVER_INPUT_UNCONFIRMED），然后跑一次对账。 */
async function unconfirmedTurn(h: Topic, tools: NormalizedDriverEvent[] = []) {
  h.steps.push({ kind: 'unconfirmed', tools });
  await h.send('om_first', '整理本周报警并回复群里');
  await until(async () => (await h.repos.channelMappings.get('lark-card:app', 'om_first')) !== undefined
    && (await h.tasks()).some(task => task.status === 'reconcile_required'));
  await h.coordinator.reconcile(h.config);
}

describe('终态卡片的事件缓冲', () => {
  it('投递前保留整轮，送达后只释放重读的事件，审批标记、原卡、账本和重启对账不变', async () => {
    const h = await topic();
    const { cards, core, state, reconcile } = h.coordinator.parts;
    const save = cards.saveCardTask.bind(cards);
    const ended = vi.spyOn(reconcile.suggestions, 'taskEnded');
    let beforeDelivery = 0;
    vi.spyOn(cards, 'saveCardTask').mockImplementation((task, status) => {
      if (task.finalDeliveryFirstFailedAt && !task.finalDeliveryState) {
        beforeDelivery = task.events.length;
        core.workflowObserveOptions(task).onAutoApproved('late', { by: 'session_allow' });
      }
      return save(task, status);
    });
    h.steps.push({ kind: 'ok', text: '原结果仍在' });
    await h.send('om_first', '完成任务');
    await until(() => ended.mock.calls.length > 0);
    const task = state.tasks.get('om_first')!;
    expect(beforeDelivery).toBeGreaterThan(0);
    expect(task.events.map(event => event.data)).toEqual([{ id: 'late', autoApprovedBy: 'session_allow', sessionAllowed: true }]);
    const { saved, sessionId } = await h.mapping();
    expect(saved).toMatchObject({ state: 'completed', progress_frozen: true, final_delivery_state: 'delivered', final_message_id: task.finalMessageId });
    expect(JSON.stringify(saved.final_elements)).toContain('原结果仍在');
    expect(await h.runtime.getEvents(sessionId)).toContainEqual(expect.objectContaining({ type: 'text', data: expect.objectContaining({ text: '原结果仍在' }) }));
    await h.restart();
    expect((await h.mapping()).saved.final_message_id).toBe(saved.final_message_id);
    expect(h.calls().filter(input => input.cardKind === 'result')).toHaveLength(0);
  });

  it('结果被拒收时保留原记录', async () => {
    const h = await topic();
    const reply = h.service.reply.getMockImplementation()!;
    h.service.reply.mockImplementation(input => {
      if (input.cardKind === 'result') throw new LarkServiceError('LARK_OPENAPI_ERROR', 'audit rejected', 502, { upstreamHttpStatus: 400, upstreamCode: 230028 });
      return reply(input);
    });
    const ended = vi.spyOn(h.coordinator.parts.reconcile.suggestions, 'taskEnded');
    await h.send('om_first', '完成任务');
    await until(() => ended.mock.calls.length > 0);
    const task = h.coordinator.parts.state.tasks.get('om_first')!;
    expect(task.finalDeliveryState).toBe('failed');
    expect(task.events).toContainEqual(expect.objectContaining({ type: 'text', data: expect.objectContaining({ text: '已完成' }) }));
  });
});

describe('结果未知的一轮不锁住话题（A2）', () => {
  it.each(['web', 'lark'])('从 %s 重跑再次结果未知时，只接受当前尝试的处理决定', async channel => {
    const h = await topic();
    h.agentState.idle = channel === 'lark';
    await unconfirmedTurn(h, channel === 'lark' ? [push] : []);
    const { sessionId, saved } = await h.mapping();
    const taskId = saved.runtime_task_id!;
    const notice = h.unknownNotice();
    const target = notice.capabilities.unknownTaskTarget;
    const retry = callbackValueOf(notice, 'resolve_retry');
    const index = h.service.reply.mock.calls.findIndex(([card]) => card === notice);
    const { messageId } = await h.service.reply.mock.results[index]!.value;
    const click = () => h.coordinator.handleAction(retry, 'ou_alice', { messageId, chatId: 'oc_group' });
    h.agentState.idle = true;
    h.steps.push({ kind: 'unconfirmed', tools: [push] });
    if (channel === 'web') {
      await resolveUnknownTask(h.runtime, { sessionId, taskId, target, action: 'retry', operator: { channel, id: 'fixture' } });
    } else {
      expect(await click()).toMatchObject({ type: 'warning' });
      expect(await click()).toMatchObject({ type: 'success' });
    }
    await until(async () => h.prompts.length === 2 && (await h.tasks())[0]?.status === 'reconcile_required');
    await h.coordinator.reconcile(h.config);
    await h.coordinator.reconcile(h.config);
    const second = await h.runtime.inspectUnknownTask(sessionId, taskId);
    expect(second.actionable).toBe(true);
    expect(second.target).not.toBe(target);
    const notices = h.service.reply.mock.calls.map(([card]) => card).filter(card => card.capabilities?.unknownTaskTarget);
    expect(notices.map(card => card.capabilities.unknownTaskTarget)).toEqual([target, second.target]);
    expect(JSON.stringify(notices[1].elements)).toContain('建议先核对');
    expect(await click()).toMatchObject({ type: 'warning' });
    for (const action of Object.values(oldHeldCard)) {
      expect(await h.coordinator.handleAction(action, 'ou_alice', { messageId: saved.card_message_id!, chatId: 'oc_group' })).toMatchObject({ type: 'warning' });
    }
    const relaunch = { action: 'rerun_in_new_session', task_id: 'om_first', turn: '1' };
    expect(h.lastUpdate(saved.card_message_id!)).toMatchObject({ state: 'reconcile_required', readOnly: true });
    expect(h.lastUpdate(saved.card_message_id!).capabilities?.canRelaunch).not.toBe(true);
    expect(await h.coordinator.handleAction(relaunch, 'ou_alice', { messageId: saved.card_message_id!, chatId: 'oc_group' })).toMatchObject({ type: 'warning' });
    await h.restart();
    expect(h.unknownNotice()).toBeUndefined();
    expect(await h.runtime.inspectUnknownTask(sessionId, taskId)).toMatchObject({ actionable: true, target: second.target });
    expect(h.prompts).toHaveLength(2);
  });

  it('同一进程从 Web 重跑时只交付新尝试的完成答复，不带旧答复和未结束的工具', async () => {
    const h = await topic();
    await unconfirmedTurn(h, [push, { type: 'text', data: { text: '旧答复' } }]);
    const { sessionId, saved } = await h.mapping();
    const taskId = saved.runtime_task_id!;
    const facts = await h.runtime.inspectUnknownTask(sessionId, taskId);
    const target = facts.target!;
    expect(facts.actionable).toBe(true);
    expect((await h.runtime.getEvents(sessionId)).filter(event => event.attemptId === target)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'text', data: expect.objectContaining({ text: '旧答复' }) }),
      expect.objectContaining({ type: 'tool_call', data: expect.objectContaining({ name: 'Bash', status: 'running' }) })
    ]));
    // The unknown-result notice is itself a result card. Count all new deliveries after retry.
    const priorCards = new Set(h.calls());
    await resolveUnknownTask(h.runtime, { sessionId, taskId, target, action: 'retry', operator: { channel: 'web', id: 'fixture' } });
    await until(async () => (await h.tasks())[0]?.status === 'completed');
    await until(() => !h.coordinator.parts.state.tasks.get('om_first')?.requestUpdate);
    await h.coordinator.reconcile(h.config);
    await h.coordinator.reconcile(h.config);

    const results = h.calls().filter(card => !priorCards.has(card) && card.taskId === 'om_first' && card.cardKind === 'result');
    expect(results).toHaveLength(1);
    expect(results[0].idempotencyKey).toBe(larkResultKey(`retry:${saved.card_message_id}:${(await h.tasks())[0]!.currentAttemptId}`));
    expect(results[0]).toMatchObject({ state: 'completed', elements: expect.arrayContaining([
      expect.objectContaining({ element_id: 'final_output', content: '已完成' })
    ]) });
    expect(JSON.stringify(results[0].elements)).not.toMatch(/旧答复|git push/);
    expect((await h.mapping()).saved).toMatchObject({ retry_attempt_id: (await h.tasks())[0]?.currentAttemptId, final_delivery_state: 'delivered' });
    expect(h.prompts).toHaveLength(2);
  });

  it('人工重跑尚未完成时接回原话题，实时订阅读到重跑的答复，后续对账不重发', async () => {
    const h = await topic();
    h.config.silentProgress = true;
    await unconfirmedTurn(h);
    const { sessionId } = await h.mapping();
    await until(async () => Boolean((await h.mapping()).saved.final_message_id));
    await h.restart();
    const owner = { kind: 'installation_owner', id: 'installation_owner' } as const;
    const { runId, tasks, resourceChecks } = await h.runtime.inspectExecutionRecovery(sessionId, owner);
    const { attemptId, revision } = tasks[0]!.attempt!;
    let finish!: () => void;
    h.steps.push({ kind: 'ok', wait: new Promise<void>(resolve => { finish = resolve; }) });
    await h.runtime.confirmExecutionRecovery(sessionId, { runId, taskId: tasks[0]!.taskId, attemptId, expectedRevision: revision,
      resourceChecks, evidenceRefs: ['reviewed'], decisionId: 'retry', action: 'retry', allowDuplicateEffects: true }, owner);
    await until(() => h.prompts.length === 2);
    const subscription = vi.spyOn(h.runtime, 'subscribe');
    await h.coordinator.startReconciliation(h.config, 50);
    await until(() => subscription.mock.calls.some(([id]) => id === sessionId));
    finish();
    await until(async () => (await h.mapping()).saved.final_delivery_state === 'delivered');
    const result = (await h.resultCard())!;
    const { saved } = await h.mapping();
    const anchor = saved.card_message_id ?? larkSilentResultAnchor('om_first', saved.turn);
    expect(result.card.idempotencyKey).toBe(larkResultKey(`retry:${anchor}:${(await h.tasks())[0]!.currentAttemptId}`));
    expect(result.card.elements).toContainEqual(expect.objectContaining({ element_id: 'final_output', content: '已完成' }));
    await h.coordinator.startReconciliation(h.config, 50);
    expect(h.calls().filter(card => card.cardKind === 'result' && card.state === 'completed')).toHaveLength(1);
    expect(h.prompts).toHaveLength(2);
  });

  it('Agent 已停下、没有对外操作：自动按中断结束，结果卡写明原因并给「在原对话继续」；点了只发接续说明，不重放原请求', async () => {
    const h = await topic();
    await unconfirmedTurn(h);
    const { sessionId, saved } = await h.mapping();
    await until(async () => (await h.tasks())[0]?.status === 'interrupted');
    expect(JSON.parse(await h.repos.config.get('lark.settled.app.om_first.1') ?? '{}')).toEqual({ code: 'DRIVER_INPUT_UNCONFIRMED', agent: 'Fixture' });
    expect((await h.mapping()).saved.recovery).toMatchObject({ kind: 'settled',
      values: { settled: { code: 'DRIVER_INPUT_UNCONFIRMED', agent: 'Fixture' } } });
    await until(async () => Boolean(await h.resultCard()));
    const result = (await h.resultCard())!;
    expect(JSON.stringify(result.card.elements)).toContain('上一轮 Fixture 没确认收到消息，可能没开始执行。Agent 已经停下，这一轮也没有做过可能对外生效的操作，已自动结束。');
    expect(result.card.capabilities).toMatchObject({ canContinueInPlace: true });
    expect(buttonTexts(result.card)).toContain('在原对话继续');

    // 会话没被锁住：下一条消息照常执行。
    await h.send('om_second', '看一下今天的发布');
    await until(() => h.prompts.length === 2);
    await until(async () => (await h.tasks('om_second')).some(task => task.status === 'completed'));

    const value = callbackValueOf(result.card, 'continue_in_place');
    expect(value).toEqual({ action: 'continue_in_place', task_id: 'om_first', turn: String(saved.turn) });
    expect(await h.coordinator.handleAction(value, 'ou_alice', { messageId: result.messageId, chatId: 'oc_group' })).toMatchObject({ type: 'success' });
    await until(() => h.prompts.length === 3);
    expect(h.prompts[2]!.sessionId).toBe(sessionId);
    const originalMatter = h.repos.matters!.find('session', sessionId)!;
    expect(h.repos.matters!.find('session', h.prompts[2]!.sessionId)?.id).toBe(originalMatter.id);
    const continuation = (await h.repos.config.list!('lark.inbox.app.')).map(row => JSON.parse(row.value)).find(row => row.request?.prompt === '继续');
    expect(continuation.lineage).toEqual({ sessionId, relation: 'retry' });
    expect(h.prompts[2]!.prompt).toContain('[Dutydeck 系统说明]\n上一轮的消息可能没有送到你这里。请先确认上一轮做到了哪一步');
    expect(h.prompts[2]!.prompt).not.toContain('整理本周报警并回复群里');
    expect(h.texts()).toContain('「在原对话继续」继续');
    // 同一张卡再点只回执，不再发第二次。
    expect(await h.coordinator.handleAction(value, 'ou_alice', { messageId: result.messageId, chatId: 'oc_group' })).toMatchObject({ type: 'success', content: expect.stringContaining('已经「在原对话继续」了') });
    // 重复点击命中 continue=done 直接回执；等继续认领终态落定后确认没有第 4 个 prompt。
    await until(async () => (JSON.parse(await h.repos.config.get('lark.continue.app.om_first.1') ?? '{}') as { phase?: string }).phase === 'done');
    expect(h.prompts).toHaveLength(3);
  });

  it('执行过 git push：停下等人选，按钮在提醒卡上、过程卡只读指向它；后面的消息立刻收到排队受阻说明和「在原对话继续」；点旧卡的「在原对话继续」按没做完处理并在原会话接着做', async () => {
    const h = await topic();
    await unconfirmedTurn(h, [push]);
    const { sessionId, saved } = await h.mapping();
    const cardId = saved.card_message_id!;
    await until(() => h.lastUpdate(cardId)?.statusLabel === '结果未知');
    const card = h.lastUpdate(cardId);
    expect(card.markdown).toContain('上一轮 Fixture 没确认收到消息，可能没开始执行。这一轮执行过 git push，可能已经对外生效，所以没有自动继续。怎么处理见下方的提醒卡。');
    expect(card).toMatchObject({ readOnly: true });
    expect(buttonTexts(card).filter(text => ['在原对话继续', '重新执行', '放弃'].includes(text))).toEqual([]);
    // 提醒卡第一行一句结论，第二行不推荐直接重发；按钮在它上面。
    const notice = h.unknownNotice();
    expect(JSON.stringify(notice.elements)).toContain('**这条消息可能没发出去，也可能已经开始执行**\\n\\n建议先核对，不要直接重发：这一轮执行过 git push，可能已经对外生效。');
    expect(buttonTexts(notice)).toEqual(expect.arrayContaining(['重新执行', '标为已完成', '标为失败']));
    expect((await h.tasks())[0]).toMatchObject({ status: 'reconcile_required' });
    expect(JSON.parse(await h.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}')).toMatchObject({ phase: 'held',
      redispatch: { code: 'DRIVER_INPUT_UNCONFIRMED', unsafeReason: '执行过 git push' } });

    // 话题被挡住时再发消息：排队卡立刻说明原因并给「在原对话继续」，不会一声不响地排着。
    await h.send('om_second', '看一下今天的发布');
    await until(async () => (await h.repos.channelMappings.get('lark-card:app', 'om_second')) !== undefined
      && h.calls().some(input => input.taskId === 'om_second' && input.capabilities?.canContinueInPlace));
    const queued = h.calls().filter(input => input.taskId === 'om_second' && input.capabilities?.canContinueInPlace).at(-1);
    expect(queued.markdown).toMatch(/正在等「.+」这一条，它还不确定是否做完，为避免重复执行，不会自动开始。请先到\[它的卡片\]\(.+\)上选择怎么处理那一条/u);
    expect(queued.markdown).toContain('也可以点「在原对话继续」');
    expect(h.prompts).toHaveLength(1);

    const value = oldHeldCard.continue_in_place;
    expect(await h.coordinator.handleAction(value, 'ou_mallory', { messageId: cardId, chatId: 'oc_group' })).toMatchObject({ type: 'warning' });
    expect(await h.coordinator.handleAction(value, 'ou_alice', { messageId: cardId, chatId: 'oc_group' })).toMatchObject({ type: 'success' });
    // 旧一轮按结果未知收口（不是失败），排着的消息先跑，接续说明随后在同一会话里跑。
    expect(h.repos.execution.getTaskExecution(saved.runtime_task_id!)!.currentAttempt).toMatchObject({ state: 'settled', outcome: 'unknown' });
    await until(() => h.prompts.length === 3);
    expect(h.prompts.map(item => item.sessionId)).toEqual([sessionId, sessionId, sessionId]);
    expect(h.prompts[1]!.prompt).toContain('看一下今天的发布');
    expect(h.prompts[2]!.prompt).toContain('上一轮的消息可能没有送到你这里');
    expect(h.prompts[2]!.prompt).not.toContain('整理本周报警并回复群里');
    await until(() => h.lastUpdate(cardId)?.markdown?.includes('**已在原对话继续**'));
    expect(buttonTexts(h.lastUpdate(cardId)).filter(text => ['在原对话继续', '重新执行', '放弃'].includes(text))).toEqual([]);
    expect(JSON.parse(await h.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}')).toMatchObject({ phase: 'moved' });
    // 对账不再停在这一轮，旧卡上的「重新执行」也随之失效。
    await h.coordinator.reconcile(h.config);
    expect(await h.coordinator.handleAction(oldHeldCard.replay_turn, 'ou_alice', { messageId: cardId, chatId: 'oc_group' })).toMatchObject({ type: 'warning' });
    expect(h.prompts).toHaveLength(3);
  });

  it('提醒卡没发出去：过程卡照旧给三个按钮；提醒卡补发成功后，过程卡改成只读并指向它', async () => {
    const h = await topic();
    let failNotice = true;
    for (const method of [h.service.reply, h.service.send]) {
      const original = method.getMockImplementation()!;
      method.mockImplementation(async (input: any) => {
        if (failNotice && input.capabilities?.unknownTaskTarget) throw new Error('飞书暂时不可用');
        return original(input);
      });
    }
    await unconfirmedTurn(h, [push]);
    const cardId = (await h.mapping()).saved.card_message_id!;
    await until(() => h.lastUpdate(cardId)?.statusLabel === '结果未知');
    const noticeSent = async () => (await h.repos.config.list!('lark.unknown_task.')).some(row => Boolean(JSON.parse(row.value).messageId));
    expect(await noticeSent()).toBe(false);
    expect(h.lastUpdate(cardId).capabilities).toMatchObject({ canReplay: true, canContinueInPlace: true });
    expect(buttonTexts(h.lastUpdate(cardId))).toEqual(expect.arrayContaining(['在原对话继续', '重新执行', '放弃']));
    expect(callbackValueOf(h.lastUpdate(cardId), 'abandon_turn')).toEqual(oldHeldCard.abandon_turn);

    failNotice = false;
    await h.coordinator.reconcile(h.config);
    await until(async () => await noticeSent() && Boolean(h.lastUpdate(cardId)?.markdown?.includes('怎么处理见下方的提醒卡。')));
    expect(h.lastUpdate(cardId)).toMatchObject({ readOnly: true, statusLabel: '结果未知' });
    expect(buttonTexts(h.lastUpdate(cardId)).filter(text => ['在原对话继续', '重新执行', '放弃'].includes(text))).toEqual([]);
  });

  it('排队卡上的「在原对话继续」：只把挡在前面的那一轮按没做完处理，这条排队消息接着在原对话里执行', async () => {
    const h = await topic();
    await unconfirmedTurn(h, [push]);
    await h.send('om_second', '看一下今天的发布');
    await until(async () => h.calls().some(input => input.taskId === 'om_second' && input.capabilities?.canContinueInPlace));
    const queued = h.calls().filter(input => input.taskId === 'om_second' && input.capabilities?.canContinueInPlace).at(-1);
    const { saved } = await h.mapping('om_second');
    const value = callbackValueOf(queued, 'continue_in_place');
    expect(value).toEqual({ action: 'continue_in_place', task_id: 'om_second', turn: '1' });
    expect(await h.coordinator.handleAction(value, 'ou_alice', { messageId: saved.card_message_id!, chatId: 'oc_group' }))
      .toMatchObject({ type: 'success', content: '上一轮已按没做完处理，这条消息接着在原对话里执行' });
    await until(async () => (await h.tasks('om_second')).some(task => task.status === 'completed'));
    expect(h.prompts).toHaveLength(2);
    expect(h.prompts[1]!.prompt).toContain('看一下今天的发布');
    const held = (await h.mapping()).saved;
    await until(() => h.lastUpdate(held.card_message_id!)?.markdown?.includes('**已在原对话继续**'));
    // 对账再跑也不会把收尾改回去。
    await h.coordinator.reconcile(h.config);
    // 等对账后的最后一次卡面更新仍保留「已在原对话继续」，再核对卡面内容。
    await until(() => h.lastUpdate(held.card_message_id!)?.markdown?.includes('**已在原对话继续**'));
    expect(h.lastUpdate(held.card_message_id!).markdown).toContain('**已在原对话继续**');
  });

  it('Agent 当时没确认停下：先停下给三个按钮，说明还没停；之后对账发现已经停下就自动结束', async () => {
    const h = await topic();
    h.agentState.idle = false;
    await unconfirmedTurn(h);
    const { saved } = await h.mapping();
    await until(() => h.lastUpdate(saved.card_message_id!)?.statusLabel === '结果未知');
    expect(h.lastUpdate(saved.card_message_id!).markdown).toContain('Agent 还没确认停下，所以没有自动结束这一轮。');
    expect(JSON.parse(await h.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}')).toMatchObject({ phase: 'held', redispatch: { running: true } });
    await h.coordinator.reconcile(h.config);
    expect((await h.tasks())[0]!.status).toBe('reconcile_required');

    h.agentState.idle = true;
    await h.coordinator.reconcile(h.config);
    await until(async () => (await h.tasks())[0]?.status === 'interrupted');
    expect(JSON.parse(await h.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}')).toMatchObject({ phase: 'moved' });
    expect(await h.coordinator.handleAction(callbackValueOf(h.lastUpdate(saved.card_message_id!), 'replay_turn') ?? { action: 'replay_turn', task_id: 'om_first', turn: '1' },
      'ou_alice', { messageId: saved.card_message_id!, chatId: 'oc_group' })).toMatchObject({ type: 'warning' });
    expect(h.prompts).toHaveLength(1);
  });
});

describe('服务启动时按同样规则处理已有记录', () => {
  it('停下时 Agent 没确认停下的一轮：重启后执行进程已退出、没有对外操作，启动对账自动结束，结果卡写明原因', async () => {
    const h = await topic();
    h.agentState.idle = false;
    await unconfirmedTurn(h);
    expect(JSON.parse(await h.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}')).toMatchObject({ phase: 'held', redispatch: { running: true } });
    const { sessionId } = await h.mapping();
    const notice = h.unknownNotice();
    const noticeIndex = h.service.reply.mock.calls.findIndex(([card]) => card === notice);
    const { messageId } = await h.service.reply.mock.results[noticeIndex]!.value;
    await h.restart();
    await until(async () => (await h.tasks())[0]?.status === 'interrupted');
    await h.coordinator.reconcile(h.config);
    await until(async () => Boolean(await h.resultCard()));
    const result = (await h.resultCard())!;
    expect(JSON.stringify(result.card.elements)).toContain('Agent 已经停下，这一轮也没有做过可能对外生效的操作，已自动结束。');
    expect(JSON.stringify(await h.runtime.getEvents(sessionId))).toContain('Agent 还没确认停下');
    expect(JSON.stringify(result.card.elements)).not.toContain('Agent 还没确认停下');
    expect(h.lastUpdate(messageId)).toMatchObject({ state: 'interrupted', readOnly: true, markdown: expect.stringContaining('已自动结束') });
    expect(h.lastUpdate(messageId).capabilities?.unknownTaskTarget).toBeUndefined();
    expect(await h.coordinator.handleAction(callbackValueOf(notice, 'resolve_retry'), 'ou_alice', { messageId, chatId: 'oc_group' }))
      .toMatchObject({ type: 'warning' });
    await h.coordinator.reconcile(h.config);
    expect(h.service.update.mock.calls.filter(([card]) => card.messageId === messageId)).toHaveLength(1);
    expect(result.card.capabilities).toMatchObject({ canContinueInPlace: true });
    expect(h.prompts).toHaveLength(1);
  });

  /** 旧的一轮（最后活动超过 24 小时或取不到）：启动对账自动结束，不发任何新消息，原卡原地改成终态；话题里的下一条消息照常在原对话执行。 */
  const settlesQuietly = async (age: (value: string) => string) => {
    const h = await topic();
    h.agentState.idle = false;
    await unconfirmedTurn(h);
    const { sessionId, saved } = await h.mapping();
    const cardId = saved.card_message_id!;
    await h.restart(age);
    await until(async () => (await h.tasks())[0]?.status === 'interrupted');
    expect(JSON.parse(await h.repos.config.get('lark.settled.app.om_first.1') ?? '{}')).toMatchObject({ stale: true });
    await h.coordinator.reconcile(h.config);
    await until(() => h.lastUpdate(cardId)?.state === 'interrupted');
    expect(h.lastUpdate(cardId)).toMatchObject({ cardKind: 'process', readOnly: true });
    expect(JSON.stringify(h.lastUpdate(cardId).elements)).toContain('服务重启前没有完成，已自动结束。');
    expect((await h.mapping()).saved).toMatchObject({ final_message_id: cardId, final_delivery_state: 'delivered', progress_frozen: true });
    await h.coordinator.reconcile(h.config);
    expect(h.service.send).toHaveBeenCalledTimes(0);
    expect(h.service.reply).toHaveBeenCalledTimes(0);
    expect(h.service.replyText).toHaveBeenCalledTimes(0);

    await h.send('om_second', '看一下今天的发布');
    await until(async () => (await h.repos.channelMappings.get('lark-card:app', 'om_second')) !== undefined
      && (await h.tasks('om_second')).some(task => task.status === 'completed'));
    expect((await h.mapping('om_second')).sessionId).toBe(sessionId);
    expect(h.prompts).toHaveLength(2);
  };

  it('最后活动在 3 天前的一轮：Agent 已停下、没有对外操作，启动对账自动结束但不发任何新消息，原卡原地改成终态；下一条消息照常执行', async () => {
    await settlesQuietly(daysEarlier(3));
  });

  it('取不到最后活动时间的一轮按旧的一轮处理：同样自动结束、不发新消息', async () => {
    await settlesQuietly(() => '');
  });

  it('最后活动在 3 天前、执行过 git push 的一轮：启动对账不发新消息，原卡原地给「在原对话继续」「重新执行」「放弃」', async () => {
    const h = await topic();
    h.steps.push({ kind: 'unconfirmed', tools: [push] });
    await h.send('om_first', '整理本周报警并回复群里');
    await until(async () => (await h.repos.channelMappings.get('lark-card:app', 'om_first')) !== undefined
      && (await h.tasks()).some(task => task.status === 'reconcile_required'));
    const cardId = (await h.mapping()).saved.card_message_id!;
    await h.restart(daysEarlier(3));
    await until(() => h.lastUpdate(cardId)?.statusLabel === '结果未知');
    const card = h.lastUpdate(cardId);
    expect(card.markdown).toContain('这一轮执行过 git push，可能已经对外生效，所以没有自动继续。');
    expect(card.capabilities).toMatchObject({ canReplay: true, canContinueInPlace: true });
    expect(buttonTexts(card)).toEqual(expect.arrayContaining(['在原对话继续', '重新执行', '放弃']));
    await h.coordinator.reconcile(h.config);
    expect((await h.tasks())[0]).toMatchObject({ status: 'reconcile_required' });
    expect(h.service.send).toHaveBeenCalledTimes(0);
    expect(h.service.reply).toHaveBeenCalledTimes(0);
    expect(h.service.replyText).toHaveBeenCalledTimes(0);
  });

  it('旧的一轮后面还排着旧消息：不自动结束（否则旧消息会马上执行），也不发新消息，原卡原地给三个按钮', async () => {
    const h = await topic();
    h.steps.push({ kind: 'unconfirmed' });
    await h.send('om_first', '整理本周报警并回复群里');
    await until(async () => (await h.repos.channelMappings.get('lark-card:app', 'om_first')) !== undefined
      && (await h.tasks()).some(task => task.status === 'reconcile_required'));
    await h.send('om_second', '看一下今天的发布');
    await until(async () => (await h.repos.channelMappings.get('lark-card:app', 'om_second')) !== undefined
      && (await h.tasks('om_second')).some(task => task.status === 'queued'));
    const cardId = (await h.mapping()).saved.card_message_id!;
    await h.restart(daysEarlier(3));
    await until(() => h.lastUpdate(cardId)?.statusLabel === '结果未知');
    expect(buttonTexts(h.lastUpdate(cardId))).toEqual(expect.arrayContaining(['在原对话继续', '重新执行', '放弃']));
    await h.coordinator.reconcile(h.config);
    // 旧轮后面还排着消息：安静收口不成立，等 redispatch held 决策落定后再核对任务状态与副作用计数。
    await until(async () => (JSON.parse(await h.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}') as { phase?: string }).phase === 'held');
    expect((await h.tasks()).map(task => task.status)).toEqual(['reconcile_required', 'queued']);
    expect(await h.repos.config.get('lark.settled.app.om_first.1')).toBeUndefined();
    expect(h.prompts).toHaveLength(1);
    expect(h.service.send).toHaveBeenCalledTimes(0);
    expect(h.service.reply).toHaveBeenCalledTimes(0);
    expect(h.service.replyText).toHaveBeenCalledTimes(0);
  });
});

describe('无进展超时（A4）', () => {
  it('失败的结果卡给「在原对话继续」，接续说明写明几分钟没有输出', async () => {
    const h = await topic();
    h.steps.push({ kind: 'idle_timeout' });
    await h.send('om_first', '整理本周报警并回复群里');
    await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_first')) && Boolean(await h.resultCard()));
    expect((await h.tasks())[0]!.status).toBe('failed');
    const result = (await h.resultCard())!;
    expect(result.card).toMatchObject({ state: 'failed', capabilities: expect.objectContaining({ canContinueInPlace: true }) });
    const ids = JSON.stringify(buildLarkCard(result.card)).match(/"element_id":"continue_in_place"/g) ?? [];
    expect(ids).toHaveLength(1);
    expect(buttonTexts(result.card).filter(text => text === '在原对话继续')).toHaveLength(1);
    expect(await h.coordinator.handleAction(callbackValueOf(result.card, 'continue_in_place'), 'ou_alice', { messageId: result.messageId, chatId: 'oc_group' }))
      .toMatchObject({ type: 'success' });
    await until(() => h.prompts.length === 2);
    expect(h.prompts[1]!.prompt).toContain('上一轮因 3 分钟无输出被系统停止。');
    expect(h.prompts[1]!.prompt).not.toContain('整理本周报警并回复群里');
  });
});

describe('无进展超时、取消没确认（A4）', () => {
  it('停在结果未知等人选；「在原对话继续」的接续说明同样写明几分钟没有输出', async () => {
    const h = await topic();
    h.agentState.idle = false;
    h.steps.push({ kind: 'idle_timeout', unconfirmed: true });
    await h.send('om_first', '整理本周报警并回复群里');
    await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_first')) && (await h.tasks())[0]?.status === 'reconcile_required');
    await h.coordinator.reconcile(h.config);
    const { saved } = await h.mapping();
    await until(() => h.lastUpdate(saved.card_message_id!)?.statusLabel === '结果未知');
    const card = h.lastUpdate(saved.card_message_id!);
    expect(card.markdown).toContain('上一轮 Fixture 长时间没有任何输出，已停止等待，不确定是否做完。Agent 还没确认停下');
    h.agentState.idle = true;
    expect(await h.coordinator.handleAction(oldHeldCard.continue_in_place, 'ou_alice', { messageId: saved.card_message_id!, chatId: 'oc_group' }))
      .toMatchObject({ type: 'success' });
    await until(() => h.prompts.length === 2);
    expect(h.prompts[1]!.prompt).toContain('上一轮因 3 分钟无输出被系统停止。');
  });
});

describe('失败的结果卡带「重试」', () => {
  it('过程卡收成一行后，结果卡上的「重试」按原请求重新执行', async () => {
    const h = await topic();
    h.steps.push({ kind: 'idle_timeout' });
    await h.send('om_first', '整理本周报警并回复群里');
    await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_first')) && Boolean(await h.resultCard()));
    const result = (await h.resultCard())!;
    expect(buttonTexts(result.card)).toEqual(expect.arrayContaining(['重试', '在原对话继续']));
    expect(await h.coordinator.handleAction(callbackValueOf(result.card, 'retry'), 'ou_alice', { messageId: result.messageId, chatId: 'oc_group' }))
      .toMatchObject({ type: 'success' });
    await until(() => h.prompts.length === 2);
    expect(h.prompts[1]!.prompt).toContain('整理本周报警并回复群里');
  });

  it('服务重启后点结果卡上的「重试」：提示改说「重来」，说了就按原请求重新执行', async () => {
    const h = await topic();
    h.steps.push({ kind: 'idle_timeout' });
    await h.send('om_first', '整理本周报警并回复群里');
    await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_first')) && Boolean(await h.resultCard()));
    const result = (await h.resultCard())!;
    await h.restart();
    expect(await h.coordinator.handleAction(callbackValueOf(result.card, 'retry'), 'ou_alice', { messageId: result.messageId, chatId: 'oc_group' }))
      .toMatchObject({ type: 'warning', content: expect.stringContaining('说「重来」或发送 /retry') });
    await h.send('om_again', '重来');
    await until(() => h.prompts.length === 2);
    expect(h.prompts[1]!.prompt).toContain('整理本周报警并回复群里');
  });
});

describe('Agent 不可用（A1）', () => {
  it('没登录：之后的消息不开新一轮，直接说明怎么修；/status 显示不可用；状态命令确认登录后照常执行', async () => {
    const states: Array<'logged_in' | 'logged_out'> = ['logged_out', 'logged_in'];
    const agentStatusCheck = vi.fn(async () => states.shift() ?? 'logged_in');
    const h = await topic({ agentStatusCheck });
    h.steps.push({ kind: 'login' });
    await h.send('om_first', '整理本周报警并回复群里');
    await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_first')) && (await h.tasks())[0]?.status === 'failed');
    expect(h.runtime.getAgentAvailability('reliability-fixture')).toMatchObject({ reason: expect.any(String), at: expect.any(String) });

    await h.send('om_status', '/status');
    await until(() => h.calls().some(input => JSON.stringify(input).includes('Agent 状态')));
    expect(JSON.stringify(h.calls().find(input => JSON.stringify(input).includes('Agent 状态')))).toContain('**Agent 状态**：不可用（');

    await h.send('om_second', '看一下今天的发布');
    await until(() => h.texts().some(text => text.includes('现在用不了')));
    expect(h.texts().find(text => text.includes('现在用不了'))).toMatch(/^Dutydeck 现在用不了：.+。.+。修好后重发这条消息即可。$/);
    expect(agentStatusCheck).toHaveBeenCalledTimes(1);
    expect(h.prompts).toHaveLength(1);
    expect(JSON.parse(await h.repos.config.get('lark.inbox.app.om_second') ?? '{}')).toMatchObject({ state: 'failed' });

    await h.send('om_third', '看一下今天的发布');
    await until(() => h.prompts.length === 2);
    expect(h.runtime.getAgentAvailability('reliability-fixture')).toBeUndefined();
  });
});

describe('话题里的短控制语（C2）', () => {
  it('去掉 @、空白和标点后整条就是控制语才算', () => {
    expect(larkControlPhrase('继续')).toBe('continue');
    expect(larkControlPhrase('@Dutydeck 接着做！')).toBe('continue');
    expect(larkControlPhrase(' 停一下。')).toBe('stop');
    expect(larkControlPhrase('别做了!!')).toBe('stop');
    expect(larkControlPhrase('再来一次～')).toBe('restart');
    expect(larkControlPhrase('继续写测试')).toBeUndefined();
    expect(larkControlPhrase('停止发布流程')).toBeUndefined();
    expect(larkControlPhrase('toString')).toBeUndefined();
  });

  it('「继续」：前面那一轮结果未知时按没做完处理，在原对话里接着做，回一句确认', async () => {
    const h = await topic();
    await unconfirmedTurn(h, [push]);
    const { sessionId, saved } = await h.mapping();
    await h.send('om_go', '继续');
    await until(() => h.prompts.length === 2);
    expect(h.prompts[1]).toMatchObject({ sessionId, prompt: expect.stringContaining('上一轮的消息可能没有送到你这里') });
    expect(h.prompts[1]!.prompt).not.toContain('整理本周报警并回复群里');
    expect(h.texts()).toContain('好，上一轮按没做完处理，接着在原对话里做。');
    expect(h.repos.execution.getTaskExecution(saved.runtime_task_id!)!.currentAttempt).toMatchObject({ state: 'settled', outcome: 'unknown' });
  });

  it('「重来」：停在结果未知等人选的那一轮同「重新执行」，回一句确认', async () => {
    const h = await topic();
    await unconfirmedTurn(h, [push]);
    const { sessionId } = await h.mapping();
    await h.send('om_again', '@Dutydeck 重来');
    await until(() => h.prompts.length === 2);
    expect(h.prompts[1]!.sessionId).toBe(sessionId);
    expect(h.prompts[1]!.prompt).toContain('整理本周报警并回复群里');
    expect(h.prompts[1]!.prompt).toContain('上一轮被中断了，用户选择重新执行');
    expect(h.texts()).toContain('好，重新执行上一条请求。');
  });

  it('「停」同 /cancel；没有可停的一轮时如实回执，不发给 Agent', async () => {
    const h = await topic();
    await h.send('om_first', '整理本周报警并回复群里');
    await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_first')) && (await h.tasks())[0]?.status === 'completed');
    await h.send('om_stop', '停一下');
    await until(() => h.calls().some(input => input.taskName === '/cancel 未执行'));
    expect(h.prompts).toHaveLength(1);
  });

  it('上一轮已经完成时「继续」是普通消息；不在机器人话题里的控制语也是普通消息', async () => {
    const h = await topic();
    await h.send('om_first', '整理本周报警并回复群里');
    await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_first')) && (await h.tasks())[0]?.status === 'completed');
    await h.send('om_go', '继续');
    await until(() => h.prompts.length === 2);
    expect(h.prompts[1]!.prompt).not.toContain('[Dutydeck 系统说明]');
    expect(h.texts()).toEqual([]);
  });
});

describe('/status 的 Agent 状态行', () => {
  it('可用 / 不可用（原因，北京时间）', () => {
    expect(larkAgentAvailabilityLine()).toBe('**Agent 状态**：可用');
    expect(larkAgentAvailabilityLine({ reason: 'Claude Code 未登录', at: '2026-10-07T02:05:00.000Z' })).toBe('**Agent 状态**：不可用（Claude Code 未登录，10-07 10:05）');
  });
});


describe('Bot Agent fallback with real Runtime and SQLite', () => {
  const timeout = 'stream disconnected before completion: the upstream did not respond in time (timeout) and the upstream attempt budget is exhausted';
  const terminal = { message: timeout, nativeTerminal: true, nativeTurnId: 'current', retryable: false };

  it.each([
    { name: '已确认失败且没有执行记录', fallback: true, activity: [], switched: true },
    { name: '没配置兜底', fallback: false, activity: [], switched: false },
    { name: '已经调用过工具', fallback: true, activity: [push], switched: false }
  ])('模型服务重试后仍超时，$name', async ({ fallback, activity, switched }) => {
    const h = await topic({ fallback });
    h.steps.push({ kind: 'provider', code: 'native_task_failed', detail: terminal, activity });
    await h.send('om_first', '执行任务');
    await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_first')) && Boolean(await h.resultCard()));
    const { card } = (await h.resultCard())!;
    expect(h.prompts).toHaveLength(switched ? 2 : 1);
    expect(card.state).toBe(switched ? 'completed' : 'failed');
    expect(JSON.stringify(card)).toContain('模型服务响应超时，重试次数已用完');
    expect(JSON.stringify(card)).not.toContain('stream disconnected');
    if (switched) expect(JSON.stringify(card)).toContain('兜底 Agent spare');
    else expect(buttonTexts(card)).toContain('重试');
  });

  it('仅凭断流、超时字样或缺少本轮回执的报错不切换兜底', () => {
    for (const detail of [{ message: timeout }, { ...terminal, nativeTurnId: '' }, { ...terminal, nativeTerminal: false },
      { ...terminal, message: 'stream disconnected before completion: timeout' }, { ...terminal, message: timeout + ' (other error)' }]) {
      expect(larkAgentUnavailableReason({ code: 'native_task_failed', ...detail })).toBeUndefined();
    }
  });

  // 这几个代码都只经 larkAgentUnavailableReason 的集合判断进入同一条切换路径：逐个确认分类，端到端只跑两个代表。
  it('classifies every provider code used here as unavailable', () => {
    for (const code of ['AGENT_LOGIN_REQUIRED', 'claude_api_rate_limit', 'claude_api_overloaded', 'usage_limit_exceeded']) expect(larkAgentUnavailableReason({ code, message: 'Provider unavailable' })).toBe('Provider unavailable');
  });

  it.each(['AGENT_LOGIN_REQUIRED', 'usage_limit_exceeded'])('switches once for %s before activity, then keeps the fallback after restart', async code => {
    const h = await topic({ fallback: true });
    h.config.defaultModel = 'primary-model';
    h.steps.push({ kind: 'provider', code, activity: [{ type: 'raw_terminal', data: { text: 'provider status screen' } } as any] });
    await h.send('om_first', '完成原任务');
    await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_first')) && (await h.resultCard())?.card.state === 'completed');
    const first = await h.mapping();
    expect((await h.runtime.getSession(first.sessionId))?.agentId).toBe('spare');
    expect((await h.runtime.getSession(first.sessionId))?.model).toBe('spare-model');
    expect(h.prompts).toHaveLength(2);
    expect(h.prompts[0].sessionId).not.toBe(h.prompts[1].sessionId);
    expect(JSON.stringify((await h.resultCard())?.card)).toContain('兜底 Agent spare');
    const inbox = JSON.parse((await h.repos.config.get('lark.inbox.app.om_first'))!);
    expect(inbox).toMatchObject({ sessionId: first.sessionId, taskId: first.saved.runtime_task_id, state: 'accepted' });
    expect(first.saved.fallback_note).toBe(inbox.fallbackNote);
    const originSessionId = h.prompts[0]!.sessionId;
    // Not a Claude quota failure: the original session is left as it was.
    expect((await h.runtime.getSession(originSessionId))?.state).not.toBe('stopped');
    const originTask = (await h.runtime.getTasks(originSessionId))[0]!;
    expect(inbox.request.materialPrompt).toContain(`来源 session=${originSessionId}`);
    expect(inbox.request.materialPrompt).toContain(`来源 task=${originTask.id} attempt=${originTask.currentAttemptId}`);
    expect(inbox.request.materialPrompt).toContain('原目标：完成原任务');
    expect(inbox.request.materialPrompt).toContain('不授予操作权限');
    expect(h.prompts[1]!.prompt).toContain(inbox.request.materialPrompt);
    await h.restart();
    await h.send('om_second', '继续处理下一项');
    await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_second')) && (await h.tasks('om_second')).some(task => task.status === 'completed'));
    expect(h.prompts.at(-1)?.sessionId).toBe(first.sessionId);
  });

  it('uses and persists a bot fallback model during mid-turn switching with real Runtime and SQLite', async () => {
    const h = await topic({ fallback: true });
    h.config.defaultModel = 'primary-model';
    h.config.fallbackModel = 'gpt-6.1-sol';
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([h.config]));
    h.steps.push({ kind: 'provider', code: 'usage_limit_exceeded' });
    await h.send('om_first', '执行任务');
    await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_first')) && (await h.resultCard())?.card.state === 'completed');
    const first = await h.mapping();
    expect((await h.runtime.getSession(h.prompts[0].sessionId))?.model).toBe('primary-model');
    expect((await h.runtime.getSession(first.sessionId))?.model).toBe('gpt-6.1-sol');
    expect(JSON.parse((await h.repos.config.get('lark.inbox.app.om_first'))!).request.launchOptions)
      .toMatchObject({ agentId: 'spare', model: 'gpt-6.1-sol', automaticFallback: true, useAgentDefaults: true });
    await h.restart();
    await h.send('om_second', '继续');
    await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_second')) && (await h.tasks('om_second')).some(task => task.status === 'completed'));
    expect(h.prompts.at(-1)?.sessionId).toBe(first.sessionId);
  });

  it.each([
    // thinking 与 tool_call 走 larkFallbackHasActivity 的同一分支；text 另有 role=user 例外，单独保留。
    { type: 'text', data: { text: '已经开始处理' } },
    push
  ] as NormalizedDriverEvent[])('does not replay after $type activity even when the final window is truncated', async activity => {
    const h = await topic({ fallback: true });
    h.steps.push({ kind: 'provider', code: 'claude_api_rate_limit', activity: [activity, ...Array.from({ length: 520 }, () => ({ type: 'status', data: { state: 'heartbeat' } } as NormalizedDriverEvent))] });
    await h.send('om_first', '执行任务');
    await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_first')) && (await h.resultCard())?.card.state === 'failed');
    expect(h.prompts).toHaveLength(1);
    expect((await h.runtime.listSessions()).some(session => session.agentId === 'spare')).toBe(false);
  });

  it('reports fallback failure and never switches back', async () => {
    const h = await topic({ fallback: true });
    h.steps.push({ kind: 'provider', code: 'claude_api_rate_limit' }, { kind: 'provider', code: 'claude_api_rate_limit' });
    await h.send('om_first', '执行任务');
    await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_first')) && (await h.resultCard())?.card.state === 'failed');
    expect(h.prompts).toHaveLength(2);
    expect((await h.runtime.getSession((await h.mapping()).sessionId))?.agentId).toBe('spare');
  });

  it('preserves completed results as background when an existing primary becomes unavailable', async () => {
    const h = await topic({ fallback: true });
    await h.send('om_first', '第一项任务');
    await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_first')) && (await h.resultCard())?.card.state === 'completed');
    const first = await h.mapping();
    const completedTask = (await h.tasks()).find(item => item.id === first.saved.runtime_task_id)!;
    const finalContext = explicitFinalContext({ externalId: 'om_first', sessionId: first.sessionId }, first.saved, completedTask.currentAttemptId)!;
    await sendExplicitFinal(h.repos.config, h.service as any, finalContext, '已通过 group send --final 交付的实际结论：修复了 502 错误。');
    h.steps.push({ kind: 'login' });
    await h.send('om_second', '完成后续任务');
    await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_second')) && (await h.resultCard('om_second'))?.card.state === 'completed');
    expect(h.prompts.at(-1)?.prompt).toContain('[Dutydeck 会话交接]');
    expect(h.prompts.at(-1)?.prompt).toContain('第一项任务');
    expect(h.prompts.at(-1)?.prompt).toContain('修复了 502 错误');
    expect(h.prompts.at(-1)?.prompt).toContain('完成后续任务');
  });
});


it('结论点名群里另一个人时，结果卡和 --final 答复卡都真正 @ 他', async () => {
  const h = await topic();
  h.config.groupCardMention = true;
  await h.repos.config.set(larkBotsConfigKey, JSON.stringify([h.config]));
  h.service.listChatMembers.mockResolvedValue({ items: [{ memberId: 'ou_owner', memberType: 'user', name: '小王' }], hasMore: false });
  h.steps.push({ kind: 'ok', text: '记录已保留。\n\n需要你：**@小王(ou_owner)**在本话题确认删除' });
  await h.send('om_first', '删除这条记录');
  await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_first')) && Boolean((await h.mapping()).saved.final_message_id));
  const mentioned = '**需要你：** **<at id=ou_owner></at>**在本话题确认删除';
  expect(JSON.stringify(buildLarkCard((await h.resultCard())!.card))).toContain(mentioned);
  // 之后重绘这张卡用的是落库的卡片参数，名单要一并保留。
  const { saved, sessionId } = await h.mapping();
  expect(saved.final_card_input).toMatchObject({ needsYouMentions: ['ou_owner'] });

  const task = (await h.tasks()).find(item => item.id === saved.runtime_task_id)!;
  const context = explicitFinalContext({ externalId: 'om_first', sessionId }, saved, task.currentAttemptId)!;
  await sendExplicitFinal(h.repos.config, h.service as any, context, '记录已保留。\n\n需要你：**@小王(ou_owner)**在本话题确认删除', undefined, undefined, undefined, undefined, async () => ['ou_owner']);
  expect(JSON.stringify(buildLarkCard(h.service.reply.mock.calls.at(-1)![0]))).toContain(mentioned);
  await completeExplicitFinal(h.repos.config, h.service as any, context, { cardKind: 'result', state: 'completed' }, []);
  expect(JSON.stringify(buildLarkCard(h.service.update.mock.calls.at(-1)![0]))).toContain(mentioned);
});

it('switches a cached unavailable primary before submitting another task', async () => {
  const h = await topic({ fallback: true, agentStatusCheck: async () => 'unknown' });
  h.config.fallbackAgentId = undefined;
  await h.repos.config.set(larkBotsConfigKey, JSON.stringify([h.config]));
  h.steps.push({ kind: 'login' });
  await h.send('om_first', '先记录登录失败');
  await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_first')) && (await h.resultCard())?.card.state === 'failed');
  h.config.fallbackAgentId = 'spare';
  await h.repos.config.set(larkBotsConfigKey, JSON.stringify([h.config]));
  await h.send('om_second', '这条直接交给备用');
  await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_second')) && (await h.resultCard('om_second'))?.card.state === 'completed');
  expect(h.prompts).toHaveLength(2);
  expect((await h.runtime.getSession(h.prompts[1].sessionId))?.agentId).toBe('spare');
});

it('returns to the primary after /new ends a fallback conversation', async () => {
  const h = await topic({ fallback: true });
  h.steps.push({ kind: 'provider', code: 'claude_api_rate_limit' });
  await h.send('om_first', '完成原任务');
  await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_first')) && (await h.resultCard())?.card.state === 'completed');
  const fallbackId = (await h.mapping()).sessionId;
  // claude_api_rate_limit: the original Claude session is stopped before the fallback runs.
  expect((await h.runtime.getSession(h.prompts[0]!.sessionId))?.state).toBe('stopped');
  expect((await h.runtime.getSession(fallbackId))?.state).not.toBe('stopped');
  await h.send('om_reset', '/new');
  await until(async () => (await h.runtime.getSession(fallbackId))?.state === 'stopped');
  await h.send('om_second', '新对话');
  await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_second')) && (await h.resultCard('om_second'))?.card.state === 'completed');
  expect((await h.runtime.getSession((await h.mapping('om_second')).sessionId))?.agentId).toBe('reliability-fixture');
});

it('does not fallback for a user-selected Agent or an ordinary task failure', async () => {
  const h = await topic({ fallback: true });
  h.steps.push({ kind: 'provider', code: 'TASK_FAILED' });
  await h.send('om_first', '普通失败');
  await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_first')) && (await h.resultCard())?.card.state === 'failed');
  h.steps.push({ kind: 'provider', code: 'claude_api_rate_limit' });
  await h.send('om_explicit', '/new --agent reliability-fixture -- 明确选择主 Agent');
  await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_explicit')) && (await h.resultCard('om_explicit'))?.card.state === 'failed');
  expect(h.prompts).toHaveLength(2);
  expect((await h.runtime.listSessions()).some(session => session.agentId === 'spare')).toBe(false);
});


describe('handoff of persisted legacy Lark source IDs', () => {
  // These source shapes are retained by larkSourceId and session-resolver continuity fixtures.
  it.each([
    ['app:oc_group:group', 'oc_group', 'group'],
    ['app:oc_group:group:user:ou_alice', 'oc_group', 'group'],
    ['app:oc_group:group:thread:om_task', 'oc_group', 'group'],
    ['app:ou_alice:p2p', 'ou_alice', 'p2p']
  ])('reads a real Runtime/SQLite session with %s', async (sourceId, chatId, chatType) => {
    const h = await topic();
    const session = await h.runtime.start({ agentId: 'reliability-fixture', cwd: h.config.workspace, permissionMode: 'full-trust', source: 'lark', sourceId });
    await h.runtime.send(session.id, 'legacy goal', undefined, undefined, 'ou_alice');
    const persisted = await h.repos.sessions.get(session.id);
    expect(persisted?.sourceId).toBe(sourceId);
    const tasks = await h.runtime.getTasks(session.id);
    const text = await h.coordinator.parts.routing.newSessionHandoff(h.config, { ...message('handoff', ''), chatId, chatType }, session.id, tasks, 'legacy note');
    expect(text).toContain(`来源 session=${session.id}`);
    expect(text).toContain(`来源 task=${tasks[0]!.id} attempt=${tasks[0]!.currentAttemptId}`);
    expect(text).toContain('原目标：legacy goal');
    expect(text).toContain('用户备注：legacy note');
    expect(text).toContain('outputDigest=unknown（未读取账本结果）');
  });
});

describe('收尾操作与控制语的并发和失败', () => {
  it('控制语执行期间入站记录标成命令，重启后不会被当成普通消息重放', async () => {
    const h = await topic();
    await h.send('om_first', '整理本周报警并回复群里');
    await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_first')) && (await h.tasks())[0]?.status === 'completed');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    for (const method of [h.service.reply, h.service.send]) {
      const original = method.getMockImplementation()!;
      method.mockImplementation(async (input: any) => {
        if (input.taskName === '/cancel 未执行') await gate;
        return original(input);
      });
    }
    const handling = h.send('om_stop', '停一下');
    await until(() => h.calls().some(input => input.taskName === '/cancel 未执行'));
    expect(JSON.parse(await h.repos.config.get('lark.inbox.app.om_stop') ?? '{}')).toMatchObject({ state: 'command' });
    release();
    await handling;
    expect(JSON.parse(await h.repos.config.get('lark.inbox.app.om_stop') ?? '{}')).toMatchObject({ state: 'accepted' });
    expect(h.prompts).toHaveLength(1);
  });

  it('不按控制处理的「继续」改回普通消息，照常执行', async () => {
    const h = await topic();
    await h.send('om_first', '整理本周报警并回复群里');
    await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_first')) && (await h.tasks())[0]?.status === 'completed');
    await h.send('om_go', '继续');
    await until(() => h.prompts.length === 2);
    await until(async () => JSON.parse(await h.repos.config.get('lark.inbox.app.om_go') ?? '{}').state === 'accepted');
  });

  it.each(['继续', '重来'])('「%s」在判断上一轮时出错：改回普通消息照常执行，不丢消息', async phrase => {
    const h = await topic();
    await h.send('om_first', '整理本周报警并回复群里');
    await until(async () => Boolean(await h.repos.channelMappings.get('lark-card:app', 'om_first')) && (await h.tasks())[0]?.status === 'completed');
    const getTasks = h.runtime.getTasks.bind(h.runtime);
    let failed = false;
    vi.spyOn(h.runtime, 'getTasks').mockImplementation(async (...args: Parameters<typeof getTasks>) => {
      if (!failed) { failed = true; throw new Error('storage busy'); }
      return getTasks(...args);
    });
    await h.send('om_go', phrase);
    expect(failed).toBe(true);
    await until(() => h.prompts.length === 2);
    expect(h.prompts[1]!.prompt).toContain(phrase);
    await until(async () => JSON.parse(await h.repos.config.get('lark.inbox.app.om_go') ?? '{}').state === 'accepted');
  });

  it('「重新执行」已认领这一轮时，「在原对话继续」不再结束它、不发「继续」', async () => {
    const h = await topic();
    await unconfirmedTurn(h, [push]);
    const { saved } = await h.mapping();
    const cardId = saved.card_message_id!;
    await until(() => h.lastUpdate(cardId)?.statusLabel === '结果未知');
    const card = h.lastUpdate(cardId);
    const key = 'lark.redispatch.app.om_first.1';
    const held = JSON.parse((await h.repos.config.get(key))!);
    expect(held).toMatchObject({ phase: 'held' });
    // 模拟「重新执行」先一步把这一轮认领走（同一进程，对账不会接手）。
    const decisions = new TurnRecoveryDecisions(h.repos.config, h.repos.channelMappings, { warn: vi.fn() });
    expect(await decisions.compareAndSet(turnDecisionKey('redispatch', 'app', 'om_first', 1), JSON.stringify(held),
      JSON.stringify({ ...held, phase: 'claimed', boot: h.coordinator.parts.state.relaunchBoot }))).toBe(true);
    expect(await h.coordinator.handleAction(oldHeldCard.continue_in_place, 'ou_alice', { messageId: cardId, chatId: 'oc_group' }))
      .toMatchObject({ type: 'warning' });
    // 竞争认领未被 continue 改写：redispatch 记录仍是测试预置的 claimed，动作在 CAS 竞争处直接回执。
    await until(async () => (JSON.parse(await h.repos.config.get(key) ?? '{}') as { phase?: string }).phase === 'claimed');
    expect((await h.tasks())[0]).toMatchObject({ status: 'reconcile_required' });
    expect(h.texts()).not.toContain('「在原对话继续」继续');
    expect(h.prompts).toHaveLength(1);
  });

  it('「在原对话继续」没能结束这一轮时交还认领，卡上的按钮照旧可用', async () => {
    const h = await topic();
    await unconfirmedTurn(h, [push]);
    const { saved } = await h.mapping();
    const cardId = saved.card_message_id!;
    await until(() => h.lastUpdate(cardId)?.statusLabel === '结果未知');
    const card = h.lastUpdate(cardId);
    const settle = vi.spyOn(h.coordinator.parts.reconcile, 'settleInterruptedAttempt').mockRejectedValueOnce(new Error('执行资源未确认停止'));
    expect(await h.coordinator.handleAction(oldHeldCard.continue_in_place, 'ou_alice', { messageId: cardId, chatId: 'oc_group' }))
      .toMatchObject({ type: 'warning' });
    expect(JSON.parse((await h.repos.config.get('lark.redispatch.app.om_first.1'))!)).toMatchObject({ phase: 'held' });
    settle.mockRestore();
    expect(await h.coordinator.handleAction(oldHeldCard.continue_in_place, 'ou_alice', { messageId: cardId, chatId: 'oc_group' }))
      .toMatchObject({ type: 'success' });
    await until(() => h.prompts.length === 2);
    expect(JSON.parse((await h.repos.config.get('lark.redispatch.app.om_first.1'))!)).toMatchObject({ phase: 'moved' });
  });

  it('Agent 已停下但自动结束失败：不留「已自动结束」的原因，之后的结果卡不会这样写', async () => {
    const h = await topic();
    vi.spyOn(h.coordinator.parts.reconcile, 'settleInterruptedAttempt').mockRejectedValue(new Error('执行资源未确认停止'));
    await unconfirmedTurn(h);
    const { saved } = await h.mapping();
    expect((await h.tasks())[0]).toMatchObject({ status: 'reconcile_required' });
    const raw = await h.repos.config.get('lark.settled.app.om_first.1');
    expect(raw === undefined || JSON.parse(raw).revoked === true).toBe(true);
    expect(await h.coordinator.parts.reconcile.continueCause('app', 'om_first', saved.turn ?? 0, saved.scope_id, 'interrupted', [])).toBeUndefined();
  });
});

describe('Agent 没确认停下时点过程卡按钮（K2-0）', () => {
  /** 第一轮停在结果未知、驱动还连着，屏幕认不出空闲（unknown，输入框残留草稿）或认出在忙（busy）。 */
  const notIdle = async (busy: boolean) => {
    const h = await topic();
    h.agentState.idle = false;
    h.agentState.busy = busy;
    await unconfirmedTurn(h);
    const { sessionId, saved } = await h.mapping();
    const cardId = saved.card_message_id!;
    await until(() => h.lastUpdate(cardId)?.statusLabel === '结果未知' && Boolean(h.unknownNotice()));
    expect(JSON.parse(await h.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}')).toMatchObject({ phase: 'held', redispatch: { running: true } });
    return { h, sessionId, saved, cardId };
  };
  const attempt = (h: Topic, saved: PersistedLarkCardTask) => h.repos.execution.getTaskExecution(saved.runtime_task_id!)!.currentAttempt;
  const phase = async (h: Topic) => (JSON.parse(await h.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}') as { phase?: string }).phase;
  const press = (h: Topic, action: string, cardId: string) =>
    h.coordinator.handleAction(oldHeldCard[action as keyof typeof oldHeldCard], 'ou_alice', { messageId: cardId, chatId: 'oc_group' });

  it.each([['unknown', false], ['busy', true]] as const)('三个按钮都不生效也不谎报（Agent 状态 %s）：卡面、账本、停下记录都不变，不停 Agent，回执是中文并指向提醒卡', async (_state, busy) => {
    const { h, sessionId, saved, cardId } = await notIdle(busy);
    const before = h.lastUpdate(cardId);
    const failure = 'Agent 可能还在执行。请等它停下后再点；如果它一直没反应，可以用下方提醒卡处理（Agent 状态认不出时会先停掉它）。';
    expect(await press(h, 'abandon_turn', cardId)).toEqual({ type: 'warning', content: `没能放弃：${failure}` });
    expect(await press(h, 'continue_in_place', cardId)).toEqual({ type: 'warning', content: `没能在原对话继续：${failure}` });
    expect(await press(h, 'replay_turn', cardId)).toEqual({ type: 'warning', content: `没能重新执行：${failure}` });
    expect(h.lastUpdate(cardId)).toBe(before);
    expect(attempt(h, saved)).toMatchObject({ state: 'reconcile_required' });
    expect(await phase(h)).toBe('held');
    expect((await h.coordinator.parts.reconcile.unresolvedTurns(sessionId)).map(task => task.id)).toEqual([saved.runtime_task_id]);
    expect(h.agentState.stops).toBe(0);
    expect(h.prompts).toHaveLength(1);
  });

  it('过程卡「重新执行」没结算成功、交还认领后，停下记录仍带原事实；之后补发的提醒卡不推荐直接重新执行', async () => {
    const h = await topic();
    h.agentState.idle = false;
    h.agentState.busy = true;
    // 提醒卡记录还没建立：读不到这一轮的核对信息时不发提醒卡。
    const inspect = vi.spyOn(h.runtime, 'inspectUnknownTask').mockRejectedValue(new Error('暂时读不到'));
    await unconfirmedTurn(h);
    const { sessionId, saved } = await h.mapping();
    const cardId = saved.card_message_id!;
    await until(() => h.lastUpdate(cardId)?.statusLabel === '结果未知');
    const before = JSON.parse(await h.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}');
    expect(before).toMatchObject({ phase: 'held', redispatch: { running: true, code: 'DRIVER_INPUT_UNCONFIRMED', agent: 'Fixture' } });
    expect(h.unknownNotice()).toBeUndefined();

    expect(await press(h, 'replay_turn', cardId)).toEqual({ type: 'warning', content: '没能重新执行：Agent 可能还在执行。请等它停下后再点。' });
    expect(attempt(h, saved)).toMatchObject({ state: 'reconcile_required' });
    expect(JSON.parse(await h.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}')).toMatchObject({ phase: 'held',
      redispatch: { running: true, code: 'DRIVER_INPUT_UNCONFIRMED', agent: 'Fixture', count: before.redispatch.count } });
    // Web 时间线的说明与停下时的说明同口径：有提醒卡用提醒卡，没有才用原任务卡。
    expect(JSON.stringify(await h.runtime.getEvents(sessionId))).toContain('没有重新执行。需要在飞书原话题里处理：有「结果未知」提醒卡时用它');

    inspect.mockRestore();
    await h.coordinator.reconcile(h.config);
    await until(() => Boolean(h.unknownNotice()));
    const notice = JSON.stringify(h.unknownNotice().elements);
    expect(notice).toContain('建议先核对，不要直接重发：Agent 还没确认停下');
    expect(notice).not.toContain('建议点「重新执行」');
    expect(h.prompts).toHaveLength(1);
  });

  it('「重新执行」写下认领后服务退出：重启后的对账接手、结算失败交还时，停下记录仍带原事实，补发的提醒卡不推荐直接重新执行', async () => {
    const h = await topic();
    h.agentState.idle = false;
    h.agentState.busy = true;
    const inspect = vi.spyOn(h.runtime, 'inspectUnknownTask').mockRejectedValue(new Error('暂时读不到'));
    await unconfirmedTurn(h);
    const { saved } = await h.mapping();
    const cardId = saved.card_message_id!;
    await until(() => h.lastUpdate(cardId)?.statusLabel === '结果未知');
    const decisions = new TurnRecoveryDecisions(h.repos.config, h.repos.channelMappings, { warn: vi.fn() });
    const key = turnDecisionKey('redispatch', 'app', 'om_first', 1);
    const read = async () => JSON.parse((await decisions.get(key)) ?? '{}');
    expect(await read()).toMatchObject({ phase: 'held', redispatch: { running: true, code: 'DRIVER_INPUT_UNCONFIRMED', agent: 'Fixture' } });

    // 点「重新执行」：认领已写下，结算还没完成服务就退出了（结算一直不返回）。
    const settle = vi.spyOn(h.coordinator.parts.reconcile, 'settleInterruptedAttempt').mockImplementationOnce(() => new Promise(() => {}));
    void press(h, 'replay_turn', cardId);
    await until(async () => (await read()).phase === 'claimed' && settle.mock.calls.length === 1);
    settle.mockRestore();
    // 认领记录交给重启后的进程：换成上一个进程的 boot。
    const claimedRaw = (await decisions.get(key))!;
    expect(await decisions.compareAndSet(key, claimedRaw, JSON.stringify({ ...JSON.parse(claimedRaw), boot: 'boot_before_restart' }))).toBe(true);

    // 对账接手这条认领，Agent 仍在忙、结算失败，交还为停下记录。
    await h.coordinator.reconcile(h.config);
    await until(async () => (await read()).phase === 'held');
    expect(await read()).toMatchObject({ phase: 'held', redispatch: { running: true, code: 'DRIVER_INPUT_UNCONFIRMED', agent: 'Fixture' } });
    expect(attempt(h, saved)).toMatchObject({ state: 'reconcile_required' });

    inspect.mockRestore();
    await h.coordinator.reconcile(h.config);
    await until(() => Boolean(h.unknownNotice()));
    const notice = JSON.stringify(h.unknownNotice().elements);
    expect(notice).toContain('建议先核对，不要直接重发：Agent 还没确认停下');
    expect(notice).not.toContain('建议点「重新执行」');
    expect(h.prompts).toHaveLength(1);
  });

  it('话题里说「继续」「重来」：不谎报已处理，按普通消息排在后面（与现状一致）', async () => {
    const { h, saved } = await notIdle(false);
    await h.send('om_go', '继续');
    await h.send('om_again', '重来');
    // 两条都当普通消息排在结果未知那一轮后面（排队时合并成一条），不回「好，…」的确认。
    await until(() => h.calls().some(input => input.taskId === 'om_again' && input.statusLabel === '排队受阻'));
    expect((await h.tasks()).map(task => task.status)).toEqual(['reconcile_required', 'cancelled', 'queued']);
    expect(h.texts()).toEqual([]);
    expect(attempt(h, saved)).toMatchObject({ state: 'reconcile_required' });
    expect(await phase(h)).toBe('held');
    expect(h.agentState.stops).toBe(0);
  });

  it('提醒卡的按钮在状态不明时先停掉原 Agent 再处理；明确在忙时拒绝，回执是中文', async () => {
    const unknown = await notIdle(false);
    const notice = unknown.h.unknownNotice();
    const noticeId = (await unknown.h.service.reply.mock.results.find((_result, index) => unknown.h.service.reply.mock.calls[index]![0] === notice)?.value)?.messageId
      ?? (await unknown.h.service.send.mock.results.find((_result, index) => unknown.h.service.send.mock.calls[index]![0] === notice)?.value)?.messageId;
    const failed = callbackValueOf(notice, 'resolve_failed');
    expect(await unknown.h.coordinator.handleAction(failed, 'ou_alice', { messageId: noticeId, chatId: 'oc_group' }))
      .toEqual({ type: 'success', content: '已标为失败，这一轮不会再重发。Agent 当时没有确认停下，已先停掉它的进程再处理。' });
    expect(unknown.h.agentState.stops).toBe(1);
    expect(attempt(unknown.h, unknown.saved)).toMatchObject({ state: 'settled', outcome: 'failed',
      settlement: { decision: { evidenceRefs: expect.arrayContaining(['stopped_original_driver']) } } });

    const busy = await notIdle(true);
    const busyNotice = busy.h.unknownNotice();
    const busyId = (await busy.h.service.reply.mock.results.find((_result, index) => busy.h.service.reply.mock.calls[index]![0] === busyNotice)?.value)?.messageId
      ?? (await busy.h.service.send.mock.results.find((_result, index) => busy.h.service.send.mock.calls[index]![0] === busyNotice)?.value)?.messageId;
    expect(await busy.h.coordinator.handleAction(callbackValueOf(busyNotice, 'resolve_failed'), 'ou_alice', { messageId: busyId, chatId: 'oc_group' }))
      .toEqual({ type: 'warning', content: 'Agent 还在执行，现在处理可能和它同时进行。等它停下后再试。' });
    expect(busy.h.agentState.stops).toBe(0);
    expect(attempt(busy.h, busy.saved)).toMatchObject({ state: 'reconcile_required' });
  });

  it('「放弃」没结算成功时交还认领、卡面不改；Agent 停下后再点就结算并改成已放弃', async () => {
    const { h, sessionId, saved, cardId } = await notIdle(true);
    const before = h.lastUpdate(cardId);
    expect(await press(h, 'abandon_turn', cardId)).toMatchObject({ type: 'warning', content: expect.stringContaining('没能放弃') });
    expect(h.lastUpdate(cardId)).toBe(before);
    expect(before.markdown).not.toContain('已放弃');
    expect(await phase(h)).toBe('held');
    expect((await h.coordinator.parts.reconcile.unresolvedTurns(sessionId)).map(task => task.id)).toEqual([saved.runtime_task_id]);

    h.agentState.busy = false;
    h.agentState.idle = true;
    expect(await press(h, 'abandon_turn', cardId)).toEqual({ type: 'success', content: '已放弃这一轮，不再执行' });
    expect(attempt(h, saved)).toMatchObject({ state: 'settled', outcome: 'unknown', settlement: { decision: { evidenceRefs: ['lark_abandon'] } } });
    expect(await h.coordinator.parts.reconcile.unresolvedTurns(sessionId)).toEqual([]);
    await until(() => h.lastUpdate(cardId)?.statusLabel === '已放弃');
    expect(await phase(h)).toBe('abandoned');
  });

  it('旧版本留下的「卡上已放弃、账本还在等人选」：再点「放弃」用同一个决定补记，不直接回已放弃', async () => {
    const { h, sessionId, saved, cardId } = await notIdle(true);
    // 经卡片映射优先的决定记录写入 abandoned：只写旧 config 镜像时点击读到的仍是 held，测不到补记分支。
    const decisions = new TurnRecoveryDecisions(h.repos.config, h.repos.channelMappings, { warn: vi.fn() });
    const key = turnDecisionKey('redispatch', 'app', 'om_first', 1);
    const held = (await decisions.get(key))!;
    expect(await decisions.compareAndSet(key, held, JSON.stringify({ ...JSON.parse(held), phase: 'abandoned', operatorOpenId: 'ou_alice' }))).toBe(true);
    const decided = async () => (JSON.parse((await decisions.get(key)) ?? '{}') as { phase?: string }).phase;
    expect(await decided()).toBe('abandoned');
    expect(await press(h, 'abandon_turn', cardId)).toMatchObject({ type: 'warning', content: expect.stringContaining('没能放弃') });
    expect(attempt(h, saved)).toMatchObject({ state: 'reconcile_required' });
    // 补记失败不交还认领：记录仍是 abandoned，账本仍未结。
    expect(await decided()).toBe('abandoned');
    expect((await h.coordinator.parts.reconcile.unresolvedTurns(sessionId)).map(task => task.id)).toEqual([saved.runtime_task_id]);

    h.agentState.busy = false;
    h.agentState.idle = true;
    expect(await press(h, 'abandon_turn', cardId)).toEqual({ type: 'success', content: '已放弃这一轮，不再执行' });
    expect(attempt(h, saved)).toMatchObject({ state: 'settled', outcome: 'unknown', settlement: { decision: { decisionId: 'lark_abandon:om_first:1' } } });
    expect(await h.coordinator.parts.reconcile.unresolvedTurns(sessionId)).toEqual([]);
    expect(await press(h, 'abandon_turn', cardId)).toEqual({ type: 'success', content: '已放弃这一轮，不再执行' });
  });
});
