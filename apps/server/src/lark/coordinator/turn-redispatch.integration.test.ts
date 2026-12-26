import { callbackValueOf } from '../../../../../tests/support/lark-card.js';
import { defaultDriverProviders } from '../../driver-providers.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepositories } from '@dutydeck/storage';
import { RelayCapabilityRegistry } from '@dutydeck/relay';
import { TurnAuthority } from '../../agent-host/turn-authority.js';
import { TaskPluginToolIdentity } from '../../plugins/tool-identity.js';
import { DutydeckRuntime } from '@dutydeck/runtime';
import type { AgentConfig, DriverFactory, NormalizedDriverEvent } from '@dutydeck/shared';
import { childEnvironment } from '../../../../../packages/shared/runtime/child-environment.mjs';
import { larkBotsConfigKey, type StoredLarkConfig } from '../../bots/config.js';
import { LarkMessageCoordinator, type PersistedLarkCardTask } from './coordinator.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { buildLarkCard } from '../cards/layout.js';

/**
 * 服务重启切断的一轮自动重投（真实 Runtime + SQLite，按守护进程重启的顺序关停再打开）。
 *
 * 假 Agent：hang 为 true 时一轮一直不结束，直到服务关停；否则直接完成。关停时执行进程确认已停止，
 * 原会话没有资源阻塞，被切断那一轮的原因码是 DAEMON_SHUTDOWN（与 PREVIOUS_RUNTIME_RESULT_UNKNOWN 同样处理）。
 * 执行进程未确认停止（有资源阻塞）的情形由 relaunch-session.integration.test.ts 覆盖：那里不自动重投。
 */

const until = async (check: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 600; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('condition not reached');
};
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const silentLog = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

/** 按 idempotencyKey 去重的卡片服务替身；每个进程用不同前缀。 */
function cardService(prefix: string) {
  let issued = 0;
  const byKey = new Map<string, string>();
  const deliver = async (input: any) => {
    const existing = input.idempotencyKey ? byKey.get(input.idempotencyKey) : undefined;
    if (existing) return { messageId: existing };
    const messageId = `${prefix}_card_${++issued}`;
    if (input.idempotencyKey) byKey.set(input.idempotencyKey, messageId);
    return { messageId };
  };
  return {
    addReaction: vi.fn(async () => ({ messageId: 'om_any', reactionId: 'reaction', emojiType: 'OK' })),
    deleteReaction: vi.fn(async () => {}),
    reply: vi.fn(deliver),
    send: vi.fn(deliver),
    update: vi.fn(async (input: any) => ({ messageId: input.messageId })),
    getUserEmails: vi.fn(async () => ['alice@example.com']),
    listChatMembers: vi.fn(async () => ({ items: [{ memberId: 'ou_alice', memberType: 'user', name: 'Alice' }, { memberId: 'ou_bob', memberType: 'user', name: 'Bob' }], hasMore: false })),
    listChatMessages: vi.fn(async () => ({ items: [], hasMore: false }))
  };
}

const message = (messageId: string, text: string): LarkMessageEvent => ({
  messageId, chatId: 'oc_group', chatType: 'group', rootId: 'om_root', threadId: 'omt_topic', messageType: 'text',
  content: JSON.stringify({ text: `@_user_1 ${text}` }), senderOpenId: 'ou_alice', senderType: 'user',
  mentions: [{ key: '@_user_1', name: 'Dutydeck', openId: 'ou_bot' }]
});

const callbackButtonCount = (card: any) => (JSON.stringify(buildLarkCard(card)).match(/"type":"callback"/g) ?? []).length;
/** 已发出提醒卡时过程卡只读、指向提醒卡，按钮只在提醒卡上。 */
const expectPointsToNotice = (card: any, notice: any) => {
  expect(card).toMatchObject({ state: 'reconcile_required', readOnly: true, markdown: expect.stringContaining('怎么处理见下方的提醒卡。') });
  expect(callbackButtonCount(card)).toBe(0);
  const rendered = JSON.stringify(buildLarkCard(notice));
  for (const phrase of ['重新执行', '标为已完成', '标为失败']) expect(rendered).toContain(phrase);
};
/** 旧卡上「在原对话继续」「重新执行」「放弃」的回调值：卡面改成只读后，之前渲染出的按钮照样能点。 */
const heldAction = (action: 'continue_in_place' | 'replay_turn' | 'abandon_turn', turn = 1) => ({ action, task_id: 'om_first', turn: String(turn) });

/** tools：第一轮在挂起前记下的工具调用；protocol / adapterId：终端模式的 Agent 与它的适配器；execute：每次真实 send 执行的本地命令。 */
async function interruptedTopic({ appId = 'app', tools = [] as NormalizedDriverEvent[], protocol = 'acp' as 'acp' | 'pty-cli', adapterId = undefined as string | undefined, execute = undefined as (() => void) | undefined } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-lark-redispatch-'));
  const path = join(cwd, 'state.db');
  const agent: AgentConfig = { id: 'redispatch-fixture', name: 'Fixture', command: 'unused', args: [], protocol, ...(adapterId ? { adapterId } : {}), cwd, env: {},
    permissionMode: 'full-trust', timeout: 60, capabilities: { pause: false, resume: true }, builtin: false };
  const config: StoredLarkConfig = { appId, appSecret: 'fixture', workspace: cwd, defaultAgentId: agent.id,
    fullTrustConfirmed: true, listening: true, preInjectPrompt: '', structuredAskCards: false, groupCardMention: false,
    groupToolsEnabled: false, groupToolsAllowSend: false, pushIntervalMs: 60_000, hideTraceOnComplete: false,
    allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }, { openId: 'ou_bob', name: 'Bob' }], allowedEmails: [], allowedBots: [], peerBotsAllowed: false,
    highRiskAllowedUsers: [], highRiskAllowedEmails: [], highRiskPattern: 'danger', riskControlMode: 'off' };
  const prompts: Array<{ sessionId: string; prompt: string }> = [];
  const agentState = { hang: true };
  const pending = new Set<() => void>();
  let script = tools;
  const factory: DriverFactory = (_agent, _protocol, emit, _exit, sessionId) => ({
    start: async () => {}, resume: async () => {}, interrupt: async () => {}, isStopped: async () => true,
    stop: async () => { for (const release of pending) release(); pending.clear(); },
    send: async (input: any) => {
      prompts.push({ sessionId, prompt: typeof input === 'string' ? input : input.prompt });
      execute?.();
      if (agentState.hang) {
        for (const event of script) emit(event);
        script = [];
        await new Promise<void>(resolve => pending.add(resolve));
        return;
      }
      emit({ type: 'text', data: { text: '已接着做完' } });
      emit({ type: 'completed', data: { stopReason: 'end_turn' } });
    }
  }) as any;
  const probe = () => ({ protocol, available: true, pause: false, resume: true });
  type Daemon = { repos: ReturnType<typeof createRepositories>; runtime: DutydeckRuntime; coordinator: LarkMessageCoordinator; service: ReturnType<typeof cardService> };
  let daemon: Daemon | undefined;
  let boots = 0;
  const boot = async (): Promise<Daemon> => {
    const repos = createRepositories(path, { newDatabaseAuthority: 'ledger_v1' });
    if (!boots) await repos.config.set(larkBotsConfigKey, JSON.stringify([config]));
    const runtime = new DutydeckRuntime(repos, { providers: defaultDriverProviders(), driverIdleTimeoutMs: 0, probe, driverFactory: factory });
    await runtime.initialize([agent]);
    const service = cardService(`p${++boots}`);
    const coordinator = new LarkMessageCoordinator(runtime, service as any, silentLog(), Math.random, 'ou_bot',
      undefined, repos.channelMappings, undefined, undefined, undefined, { store: repos.config });
    await coordinator.initializeWorkflows(config);
    return { repos, runtime, coordinator, service };
  };
  const shutdown = async () => {
    if (!daemon) return;
    daemon.coordinator.stop();
    await daemon.runtime.shutdown();
    daemon.repos.close();
    daemon = undefined;
  };
  cleanups.push(async () => { await shutdown(); await rm(cwd, { recursive: true, force: true }); });
  const current = () => daemon!;
  const inbox = async (id = 'om_first') => JSON.parse(await current().repos.config.get(`lark.inbox.${appId}.${id}`) ?? '{}');
  const mapping = async (id = 'om_first') => {
    const row = await current().repos.channelMappings.get(`lark-card:${appId}`, id);
    return { sessionId: row!.sessionId, saved: JSON.parse(row!.extra!) as PersistedLarkCardTask };
  };
  /** 等这一轮被 runtime 接收：入站记录已受理、卡片映射已记下 runtime 任务。 */
  const accepted = (turn: number) => until(async () => {
    const record = await inbox();
    const row = await current().repos.channelMappings.get(`lark-card:${appId}`, 'om_first');
    const saved = row?.extra ? JSON.parse(row.extra) as PersistedLarkCardTask : undefined;
    return record.state === 'accepted' && record.turn === turn && saved?.turn === turn && Boolean(saved.runtime_task_id);
  });
  /** 服务重启：关停当前进程再打开，跑一次启动对账。 */
  const restart = async (beforeReconcile?: (daemon: Daemon) => Promise<unknown>) => {
    await shutdown();
    daemon = await boot();
    await beforeReconcile?.(daemon);
    await daemon.coordinator.reconcile(config);
    return daemon;
  };
  /**
   * 重启，并把这一轮在重启前留下的时间（事件时间与开始时间）交给 time 改写，模拟「切断发生在多久以前」；
   * time 返回空串表示取不到。启动时账本补记的事件保持原样。
   */
  const restartAged = async (time: (value: string) => string) => {
    await shutdown();
    const cutAt = Date.now();
    await new Promise(resolve => setTimeout(resolve, 5));
    daemon = await boot();
    const runtime = daemon.runtime;
    const at = (value: string) => Date.parse(value) <= cutAt ? time(value) : value;
    const getEvents = runtime.getEvents.bind(runtime);
    const inspect = runtime.inspectExecutionRecovery.bind(runtime);
    vi.spyOn(runtime, 'getEvents').mockImplementation(async (...args) => (await getEvents(...args)).map(event => ({ ...event, timestamp: at(event.timestamp) })));
    const getAttemptActivity = runtime.getAttemptActivity.bind(runtime);
    vi.spyOn(runtime, 'getAttemptActivity').mockImplementation(async (...args) => {
      const activity = await getAttemptActivity(...args);
      return { ...activity, activityTimestamps: activity.activityTimestamps.map(at) };
    });
    vi.spyOn(runtime, 'inspectExecutionRecovery').mockImplementation(async (...args) => {
      const result = await inspect(...args);
      return { ...result, tasks: result.tasks.map(task => task.attempt ? { ...task, attempt: { ...task.attempt, createdAt: at(task.attempt.createdAt) } } : task) };
    });
    await daemon.coordinator.reconcile(config);
    return daemon;
  };
  const minutesEarlier = (minutes: number) => (value: string) => new Date(Date.parse(value) - minutes * 60_000).toISOString();
  const lastUpdate = (messageId: string) =>
    current().service.update.mock.calls.map(([input]) => input as any).filter(input => input.messageId === messageId).at(-1);
  /** 这个进程发出的结果未知提醒卡（带 unknownTaskTarget 的那张）。 */
  const unknownNotice = () => [...current().service.reply.mock.calls, ...current().service.send.mock.calls].map(([input]) => input as any)
    .find(input => input.capabilities?.unknownTaskTarget);
  const tasks = async () => current().runtime.getTasks((await mapping()).sessionId);
  const timelineNotes = async (sessionId: string) => (await current().runtime.getEvents(sessionId))
    .filter(event => event.type === 'text' && (event.data as any)?.source === 'lark_redispatch').map(event => String((event.data as any).text));

  daemon = await boot();
  await daemon.coordinator.handle(message('om_first', '整理本周报警并回复群里'), config);
  await until(() => prompts.length === 1);
  await accepted(1);
  return { config, prompts, agentState, restart, restartAged, minutesEarlier, current, inbox, mapping, accepted, lastUpdate, unknownNotice, tasks, timelineNotes };
}

describe('服务重启切断的一轮自动重投（真实 Runtime + SQLite）', () => {
  it('插件工具在重启重投后仍能取得原话题根消息', async () => {
    const h = await interruptedTopic({ appId: 'cli_app' });
    const root = async () => {
      const { repos, runtime } = h.current();
      const { sessionId } = await h.mapping();
      const active = runtime.getActiveTaskContext(sessionId)!;
      const relay = new RelayCapabilityRegistry(repos.sessions, 'http://localhost', 'test-relay');
      const turns = new TurnAuthority(repos.sessions, 'http://localhost', 'test-turn');
      try {
        const auth = new TaskPluginToolIdentity(repos, relay, turns, runtime);
        const turn = turns.workbenchTurnToken(sessionId, active.taskId, active.attemptId!);
        return (await auth.resolve(relay.tokenFor(sessionId), turn)).identity.rootMessageId;
      } finally { turns.close(); }
    };
    const before = await root();
    await h.restart();
    await h.accepted(2);
    expect([before, await root()]).toEqual(['om_root', 'om_root']);
  });

  it('安全的一轮在原会话自动重投一次：prompt 前附说明，旧一轮结果未知、不标失败，重复对账与再次重启都不再重投', async () => {
    const h = await interruptedTopic();
    const { sessionId, saved: before } = await h.mapping();
    const oldCardId = before.card_message_id!;
    const oldTaskId = before.runtime_task_id!;
    h.agentState.hang = false;

    await h.restart();
    await until(() => h.prompts.length === 2);
    const replay = h.prompts[1]!;
    expect(replay.sessionId).toBe(sessionId);
    for (const phrase of ['[Dutydeck 重启恢复 · 系统说明]', '服务刚才重启，请从中断处继续，不要重复已经完成的操作。', '先检查上一轮是不是已经做过', '整理本周报警并回复群里']) {
      expect(replay.prompt).toContain(phrase);
    }
    expect(replay.prompt.indexOf('[Dutydeck 重启恢复 · 系统说明]')).toBeLessThan(replay.prompt.indexOf('[用户请求]'));

    // 旧一轮记为结果未知（不是失败），新的一轮在同一会话里跑完。
    await until(async () => (await h.tasks()).some(task => task.id !== oldTaskId && task.status === 'completed'));
    expect((await h.tasks()).map(task => task.status)).toEqual(['reconcile_required', 'completed']);
    expect(await h.current().runtime.getTaskRecovery(sessionId, oldTaskId)).toMatchObject({ status: 'reconcile_required', resolvedUnknown: true });
    expect(h.current().repos.execution.getTaskExecution(oldTaskId)!.currentAttempt).toMatchObject({ state: 'settled', outcome: 'unknown' });

    // 旧卡：结果未知，写明重投次数与去向，没有按钮。新卡带注记，映射与入站记录转到第 2 轮。
    await until(() => h.lastUpdate(oldCardId)?.statusLabel === '结果未知');
    const oldCard = h.lastUpdate(oldCardId);
    expect(oldCard).toMatchObject({ state: 'reconcile_required', readOnly: true, sessionId });
    expect(oldCard.markdown).toContain('服务更新中断，已自动继续（第 1/2 次）');
    expect(oldCard.markdown).toContain('已在原对话里接着做');
    expect(callbackButtonCount(oldCard)).toBe(0);
    expect(h.current().service.reply).toHaveBeenCalledWith(expect.objectContaining({ turn: 2, markdown: expect.stringContaining('服务更新中断，已自动继续（第 1/2 次）') }));
    expect(await h.inbox()).toMatchObject({ turn: 2, redispatch: { count: 1, resumed: true, auto: true } });
    expect((await h.mapping()).saved).toMatchObject({ turn: 2, earlier_message_ids: expect.arrayContaining([oldCardId]) });
    expect(await h.timelineNotes(sessionId)).toEqual([expect.stringContaining('已自动继续（第 1/2 次）')]);

    // 再对账、再重启：这一轮已经完成，不会再发第三次。
    await h.current().coordinator.reconcile(h.config);
    await h.restart();
    // 第三次启动的对账已在 restart() 内 await；等第一轮重投决策链落到 moved，确认没有遗留派发尾部。
    await until(async () => (JSON.parse(await h.current().repos.config.get('lark.redispatch.app.om_first.1') ?? '{}') as { phase?: string }).phase === 'moved');
    expect(h.prompts).toHaveLength(2);
  });

  it('重投判定按这一轮的执行记录读事件，不把整段会话历史读进来', async () => {
    const h = await interruptedTopic({ tools: [{ type: 'tool_call', data: { id: 'call_push', name: 'Bash', status: 'running',
      input: { command: 'git push origin master', description: 'Push' } } }] });
    h.agentState.hang = false;
    let fullReads = 0;
    let attemptReads = 0;
    const daemon = await h.restart(async daemon => {
      const getEvents = daemon.runtime.getEvents.bind(daemon.runtime);
      vi.spyOn(daemon.runtime, 'getEvents').mockImplementation(async (...args) => { fullReads++; return getEvents(...args); });
      const getAttemptToolEvents = daemon.runtime.getAttemptToolEvents.bind(daemon.runtime);
      vi.spyOn(daemon.runtime, 'getAttemptToolEvents').mockImplementation(async (...args) => { attemptReads++; return getAttemptToolEvents(...args); });
    });
    const { saved } = await h.mapping();
    await until(() => h.lastUpdate(saved.card_message_id!)?.statusLabel === '结果未知');
    // 只读这一轮的事件也照样认出 git push，不自动重投。
    expect(JSON.parse(await daemon.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}')).toMatchObject({ redispatch: { unsafeReason: '执行过 git push' } });
    expect(h.prompts).toHaveLength(1);
    expect(attemptReads).toBeGreaterThan(0);
    expect(fullReads).toBe(0);
  });

  it('旧一轮核对失败时保留可操作状态，人工重试核对后在原会话执行一次', async () => {
    const h = await interruptedTopic();
    const { sessionId, saved: before } = await h.mapping();
    const oldCardId = before.card_message_id!;
    h.agentState.hang = false;
    const daemon = await h.restart(async daemon => { vi.spyOn(daemon.runtime, 'confirmExecutionRecovery').mockRejectedValueOnce(new Error('EXECUTION_REVISION_CONFLICT')); });
    await daemon.coordinator.reconcile(h.config);
    await until(() => h.lastUpdate(oldCardId)?.statusLabel === '结果未知');
    expect(h.prompts).toHaveLength(1);
    expect(await daemon.runtime.listSessions()).toHaveLength(1);
    expect((await h.mapping()).sessionId).toBe(sessionId);
    expect(await daemon.runtime.getTaskRecovery(sessionId, before.runtime_task_id!)).toMatchObject({ status: 'reconcile_required', resolvedUnknown: false });
    expect(JSON.parse(await daemon.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}')).toMatchObject({ phase: 'held', redispatch: { count: 0 } });
    expect(JSON.stringify(await daemon.runtime.getEvents(sessionId))).toContain('旧任务尚未完成核对，没有重新执行');
    await until(() => Boolean(h.lastUpdate(oldCardId)?.markdown?.includes('见下方的提醒卡')));
    expectPointsToNotice(h.lastUpdate(oldCardId), h.unknownNotice());
    expect(await daemon.coordinator.handleAction(heldAction('replay_turn'), 'ou_alice', { messageId: oldCardId, chatId: 'oc_group' })).toMatchObject({ type: 'success' });
    await until(() => h.prompts.length === 2);
    expect(h.prompts[1]).toMatchObject({ sessionId, prompt: expect.stringContaining('请从中断处继续') });
    expect(await h.inbox()).toMatchObject({ turn: 2, sessionId, redispatch: { count: 1, resumed: true, auto: false } });
    expect(await daemon.runtime.getTaskRecovery(sessionId, before.runtime_task_id!)).toMatchObject({ status: 'reconcile_required', resolvedUnknown: true });
    await daemon.coordinator.reconcile(h.config);
    expect(h.prompts).toHaveLength(2);
  });

  it('最后一次活动在 60 分钟内（59 分钟前）照常自动重投', async () => {
    const h = await interruptedTopic({ tools: [{ type: 'tool_call', data: { id: 'call_read', name: 'Read', status: 'completed', input: { file_path: '/work/alerts.md' } } }] });
    h.agentState.hang = false;
    await h.restartAged(h.minutesEarlier(59));
    await until(() => h.prompts.length === 2);
    expect(h.prompts[1]!.prompt).toContain('服务刚才重启，请从中断处继续');
    expect(await h.inbox()).toMatchObject({ turn: 2, redispatch: { count: 1, resumed: true, auto: true } });
  });

  it('最后一次活动超过 60 分钟：不自动重投，停在结果未知，说明中断时间较早并给「在原对话继续」「重新执行」「放弃」；重新执行照常可用', async () => {
    const h = await interruptedTopic({ tools: [{ type: 'tool_call', data: { id: 'call_read', name: 'Read', status: 'completed', input: { file_path: '/work/alerts.md' } } }] });
    h.agentState.hang = false;
    const daemon = await h.restartAged(h.minutesEarlier(61));
    const { sessionId, saved } = await h.mapping();
    const cardId = saved.card_message_id!;
    await until(() => h.lastUpdate(cardId)?.statusLabel === '结果未知');
    await daemon.coordinator.reconcile(h.config);
    // 等「超过 1 小时」的 held 决策落库（重复对账仍停在 held），再断言没有自动重投。
    await until(async () => (JSON.parse(await daemon.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}') as { phase?: string }).phase === 'held');
    expect(h.prompts).toHaveLength(1);
    const card = h.lastUpdate(cardId);
    expect(card.markdown).toContain('上一轮因服务重启中断，不确定是否做完。中断已经超过 1 小时，所以没有自动继续。');
    expectPointsToNotice(card, h.unknownNotice());
    // 只读过文件、Agent 已停下（重启后没有驱动）：提醒卡推荐「重新执行」。
    expect(JSON.stringify(h.unknownNotice().elements)).toContain('**服务重启打断了这一轮，不知道做完没有**\\n\\n建议点「重新执行」：这一轮没有做过可能对外生效的操作，再做一遍不会重复造成影响。要再点一次确认。');
    expect(await h.timelineNotes(sessionId)).toEqual([expect.stringContaining('中断已经超过 1 小时，所以没有自动继续')]);
    expect(JSON.parse(await daemon.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}')).toMatchObject({ phase: 'held', redispatch: { count: 0, stale: 'old' } });

    expect(await daemon.coordinator.handleAction(heldAction('replay_turn'), 'ou_alice', { messageId: cardId, chatId: 'oc_group' })).toMatchObject({ type: 'success' });
    await until(() => h.prompts.length === 2);
    expect(h.prompts[1]).toMatchObject({ sessionId, prompt: expect.stringContaining('服务刚才重启，请从中断处继续') });
    await until(() => h.lastUpdate(cardId)?.markdown?.includes('已按「重新执行」重新执行'));
  });

  it('这一轮的时间取不到：按不自动重投处理', async () => {
    const h = await interruptedTopic();
    h.agentState.hang = false;
    const daemon = await h.restartAged(() => '');
    const { saved } = await h.mapping();
    const cardId = saved.card_message_id!;
    await until(() => h.lastUpdate(cardId)?.statusLabel === '结果未知');
    // 等「时间取不到」的 held 决策落库，再断言没有自动重投。
    await until(async () => (JSON.parse(await daemon.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}') as { phase?: string }).phase === 'held');
    expect(h.prompts).toHaveLength(1);
    expect(h.lastUpdate(cardId).markdown).toContain('不知道是什么时候中断的，所以没有自动继续');
    expect(h.lastUpdate(cardId).capabilities).toMatchObject({ canReplay: true });
    expect(JSON.parse(await daemon.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}')).toMatchObject({ phase: 'held', redispatch: { stale: 'unknown' } });
  });

  it('每一轮最多自动重投 2 次：第三次被切断时停在结果未知，给「重新执行」「放弃」；放弃之后不再执行', async () => {
    const h = await interruptedTopic();
    await h.restart();
    await until(() => h.prompts.length === 2);
    await h.accepted(2);
    await h.restart();
    await until(() => h.prompts.length === 3);
    await h.accepted(3);
    expect(await h.inbox()).toMatchObject({ turn: 3, redispatch: { count: 2, auto: true } });

    const daemon = await h.restart();
    const { sessionId, saved } = await h.mapping();
    const cardId = saved.card_message_id!;
    await until(() => h.lastUpdate(cardId)?.statusLabel === '结果未知');
    // 第 3 轮已重投满 2 次：等 turn=3 的 held 决策落库，再断言不会有第 4 个 prompt。
    await until(async () => (JSON.parse(await daemon.repos.config.get('lark.redispatch.app.om_first.3') ?? '{}') as { phase?: string }).phase === 'held');
    expect(h.prompts).toHaveLength(3);
    const card = h.lastUpdate(cardId);
    expect(card.capabilities.canRelaunch).toBeUndefined();
    expect(card.markdown).toContain('已经自动继续 2 次仍被重启打断，不再自动继续');
    expectPointsToNotice(card, h.unknownNotice());
    expect(await h.timelineNotes(sessionId)).toContainEqual(expect.stringContaining('已经自动继续 2 次仍被重启打断'));
    // 对账反复跑也只停在这里，不会偷偷再投。
    await daemon.coordinator.reconcile(h.config);
    expect(h.prompts).toHaveLength(3);

    const value = heldAction('abandon_turn', 3);
    const context = { messageId: cardId, chatId: 'oc_group' };
    expect(await daemon.coordinator.handleAction(value, 'ou_mallory', context)).toMatchObject({ type: 'warning' });
    expect(await daemon.coordinator.handleAction({ ...value }, 'ou_alice', { messageId: 'om_other_card', chatId: 'oc_group' })).toMatchObject({ type: 'warning', content: expect.stringContaining('已失效') });
    expect(await daemon.coordinator.handleAction(value, 'ou_alice', context)).toMatchObject({ type: 'success', content: expect.stringContaining('已放弃') });
    await until(() => h.lastUpdate(cardId)?.statusLabel === '已放弃');
    expect(callbackButtonCount(h.lastUpdate(cardId))).toBe(0);
    // 放弃把这一轮记为结果未知，原会话照常接后面的消息；对账不再把卡改回去，也不再执行。
    expect(await daemon.runtime.getTaskRecovery(sessionId, saved.runtime_task_id!)).toMatchObject({ status: 'reconcile_required', resolvedUnknown: true });
    await daemon.coordinator.reconcile(h.config);
    expect(h.lastUpdate(cardId)?.statusLabel).toBe('已放弃');
    expect(await daemon.coordinator.handleAction(heldAction('replay_turn', 3), 'ou_alice', context)).toMatchObject({ type: 'success', content: expect.stringContaining('已放弃') });
    // 放弃决策已落为 abandoned；对已放弃卡片的「重新执行」在门禁处直接回执，不会再派发。
    await until(async () => (JSON.parse(await daemon.repos.config.get('lark.redispatch.app.om_first.3') ?? '{}') as { phase?: string }).phase === 'abandoned');
    expect(h.prompts).toHaveLength(3);
  });

  it('普通 git diff 可能执行仓库 textconv，恢复消费者停在人工确认而不自动重投', async () => {
    const h = await interruptedTopic({ tools: [{ type: 'tool_call', data: { id: 'call_diff', name: 'Bash', status: 'completed',
      input: { command: 'git diff -- report.txt', description: 'Show changes' } } }] });
    h.agentState.hang = false;
    const daemon = await h.restart();
    const { saved } = await h.mapping();
    await until(() => h.lastUpdate(saved.card_message_id!)?.statusLabel === '结果未知');
    expect(h.prompts).toHaveLength(1);
    expect(JSON.parse(await daemon.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}'))
      .toMatchObject({ phase: 'held', redispatch: { count: 0, unsafeReason: '执行过 git diff' } });
  });

  it('显式关闭外部 diff 与 textconv 仍不能证明仓库执行配置已净化，恢复消费者停在人工确认', async () => {
    const h = await interruptedTopic({ tools: [{ type: 'tool_call', data: { id: 'call_diff', name: 'Bash', status: 'completed',
      input: { command: 'git diff --no-ext-diff --no-textconv -- report.txt', description: 'Show changes' } } }] });
    h.agentState.hang = false;
    const daemon = await h.restart();
    const { saved } = await h.mapping();
    await until(() => h.lastUpdate(saved.card_message_id!)?.statusLabel === '结果未知');
    await daemon.coordinator.reconcile(h.config);
    expect(h.prompts).toHaveLength(1);
    expect(JSON.parse(await daemon.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}'))
      .toMatchObject({ phase: 'held', redispatch: { count: 0, unsafeReason: '执行过 git diff' } });
  });

  it('git status 执行过仓库 fsmonitor 后，真实 Runtime 与 SQLite 重开保持 held，不重复副作用', async () => {
    const sample = await mkdtemp(join(tmpdir(), 'dutydeck-lark-status-monitor-'));
    cleanups.push(() => rm(sample, { recursive: true, force: true }));
    const env = childEnvironment({ PATH: process.env.PATH!, HOME: sample, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' });
    const git = (args: string[]) => execFileSync('git', args, { cwd: sample, env, encoding: 'utf8', timeout: 5000 });
    git(['init', '--quiet']);
    git(['config', 'user.name', 'Replay Fixture']);
    git(['config', 'user.email', 'replay@example.invalid']);
    git(['config', 'core.hooksPath', '/dev/null']);
    writeFileSync(join(sample, 'report.txt'), 'before\n');
    git(['add', '.']);
    git(['commit', '--quiet', '-m', 'fixture']);
    writeFileSync(join(sample, 'report.txt'), 'after\n');
    writeFileSync(join(sample, 'fsmonitor.sh'), '#!/bin/sh\nprintf "called\\n" >> fsmonitor-marker\nprintf "fixture-clock\\0/\\0"\n', { mode: 0o700 });
    git(['config', 'core.fsmonitorHookVersion', '2']);
    git(['config', 'core.fsmonitor', './fsmonitor.sh']);
    const marker = () => existsSync(join(sample, 'fsmonitor-marker')) ? readFileSync(join(sample, 'fsmonitor-marker'), 'utf8').trim().split('\n').filter(Boolean).length : 0;
    const command = `git -C ${sample} status --short`;
    const h = await interruptedTopic({ tools: [{ type: 'tool_call', data: { id: 'call_status', name: 'Bash', status: 'completed',
      input: { command, description: 'Show status' } } }], execute: () => { git(['status', '--short']); } });
    expect(marker()).toBe(1);
    h.agentState.hang = false;

    const daemon = await h.restart();
    const { saved } = await h.mapping();
    await until(() => h.lastUpdate(saved.card_message_id!)?.statusLabel === '结果未知');
    await daemon.coordinator.reconcile(h.config);
    const recovery = async () => JSON.parse(await daemon.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}');
    // moved 会先落库、第二次 send 随后才执行；等 held 或第二次 prompt，不能拿重放尚未发生的瞬间冒充 marker 未增长。
    await until(async () => (await recovery()).phase === 'held' || h.prompts.length === 2);
    expect(marker()).toBe(1);
    expect(h.prompts).toHaveLength(1);
    expect(await recovery()).toMatchObject({ phase: 'held', redispatch: { count: 0, unsafeReason: '执行过 git status' } });

    // 对照：只移除 fsmonitor，同一条命令不再写 marker；历史账本仍没有当时环境已净化的证据，重开决策保持 held。
    git(['config', '--unset-all', 'core.fsmonitor']);
    git(['status', '--short']);
    expect(marker()).toBe(1);
    await daemon.coordinator.reconcile(h.config);
    expect(h.prompts).toHaveLength(1);
    expect(marker()).toBe(1);
  });

  it('执行过 git push 的一轮标为 replay_unsafe、不自动重投；卡上说明原因，「重新执行」走现有鉴权与他人任务二次确认', async () => {
    const h = await interruptedTopic({ tools: [{ type: 'tool_call', data: { id: 'call_push', name: 'Bash', status: 'running',
      input: { command: 'cd /work && git push origin master', description: 'Push' } } }] });
    h.agentState.hang = false;
    const daemon = await h.restart();
    const { sessionId, saved } = await h.mapping();
    const cardId = saved.card_message_id!;
    await until(() => h.lastUpdate(cardId)?.statusLabel === '结果未知');
    // 等 git push 的 held 决策落库，再断言没有自动重投。
    await until(async () => (JSON.parse(await daemon.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}') as { phase?: string }).phase === 'held');
    expect(h.prompts).toHaveLength(1);
    const card = h.lastUpdate(cardId);
    expect(card.markdown).toContain('这一轮执行过 git push，可能已经对外生效，所以没有自动继续');
    expect(card.markdown).not.toContain('origin master');
    expectPointsToNotice(card, h.unknownNotice());
    // 提醒卡第一行说结论，第二行不推荐直接重发。
    const notice = JSON.stringify(h.unknownNotice().elements);
    expect(notice).toContain('**服务重启打断了这一轮，不知道做完没有**\\n\\n建议先核对，不要直接重发：这一轮执行过 git push，可能已经对外生效。');
    expect(notice).not.toContain('origin master');
    // 旧一轮原样留着：没有被记成失败，也没有被记成结果未知以外的任何东西。
    expect(await daemon.runtime.getTaskRecovery(sessionId, saved.runtime_task_id!)).toMatchObject({ status: 'reconcile_required', resolvedUnknown: false });
    expect(await h.timelineNotes(sessionId)).toEqual([expect.stringContaining('执行过 git push')]);
    const redispatch = JSON.parse(await daemon.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}');
    expect(redispatch).toMatchObject({ phase: 'held', redispatch: { count: 0, unsafeReason: '执行过 git push' } });

    const value = heldAction('replay_turn');
    const context = { messageId: cardId, chatId: 'oc_group' };
    // 白名单外：拒绝。他人发起的任务：第一次只提示，60 秒内再点一次才执行，执行身份是点击人。
    expect(await daemon.coordinator.handleAction(value, 'ou_mallory', context)).toMatchObject({ type: 'warning' });
    expect(await daemon.coordinator.handleAction(value, 'ou_bob', context)).toMatchObject({ type: 'warning', content: expect.stringContaining('再次点击') });
    expect(h.prompts).toHaveLength(1);
    const results = await Promise.all([1, 2].map(() => daemon.coordinator.handleAction(value, 'ou_bob', context)));
    expect(results.filter(result => result?.type === 'success')).toHaveLength(1);
    await until(() => h.prompts.length === 2);
    expect(h.prompts[1]).toMatchObject({ sessionId, prompt: expect.stringContaining('服务刚才重启，请从中断处继续') });
    expect(h.prompts[1]!.prompt).toContain('整理本周报警并回复群里');
    await until(() => h.lastUpdate(cardId)?.markdown?.includes('已按「重新执行」重新执行'));
    expect(callbackButtonCount(h.lastUpdate(cardId))).toBe(0);
    expect(await h.inbox()).toMatchObject({ turn: 2, event: { senderOpenId: 'ou_bob' }, redispatch: { count: 1, auto: false } });
    expect(await daemon.coordinator.handleAction(value, 'ou_bob', context)).toMatchObject({ type: 'warning' });
    // 人工重投的决策链已落到 moved；重复点击在动作入口直接回执，不会产生第 3 个 prompt。
    await until(async () => (JSON.parse(await daemon.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}') as { phase?: string }).phase === 'moved');
    expect(h.prompts).toHaveLength(2);
  });

  // 终端里执行的命令只有带转写的适配器才会记成工具事件；没有工具事件不能说明这一轮只读。
  it.each([
    ['没有转写的终端适配器，这一轮只读过文件', 'gemini', [{ type: 'tool_call', data: { id: 'call_read', name: 'Read', status: 'running', input: { file_path: '/work/a.md' } } }]],
    ['带转写的终端适配器，这一轮没有任何工具事件', 'codex', []]
  ] as Array<[string, string, NormalizedDriverEvent[]]>)('终端模式拿不出工具记录时不自动重投，停在结果未知等人选择：%s', async (_name, adapterId, tools) => {
    const h = await interruptedTopic({ protocol: 'pty-cli', adapterId, tools });
    h.agentState.hang = false;
    const daemon = await h.restart();
    const { sessionId, saved } = await h.mapping();
    const cardId = saved.card_message_id!;
    await until(() => h.lastUpdate(cardId)?.statusLabel === '结果未知');
    // 等终端工具记录缺口的 held 决策落库，再断言没有自动重投。
    await until(async () => (JSON.parse(await daemon.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}') as { phase?: string }).phase === 'held');
    expect(h.prompts).toHaveLength(1);
    const card = h.lastUpdate(cardId);
    expect(card.markdown).toContain('这一轮的终端操作没有可核对的工具记录，可能已经对外生效，所以没有自动继续');
    expectPointsToNotice(card, h.unknownNotice());
    expect(JSON.stringify(h.unknownNotice().elements)).toContain('建议先核对，不要直接重发：这一轮的终端操作没有可核对的工具记录');
    expect(await daemon.runtime.getTaskRecovery(sessionId, saved.runtime_task_id!)).toMatchObject({ status: 'reconcile_required', resolvedUnknown: false });
    expect(JSON.parse(await daemon.repos.config.get('lark.redispatch.app.om_first.1') ?? '{}'))
      .toMatchObject({ phase: 'held', redispatch: { count: 0, unsafeReason: '的终端操作没有可核对的工具记录' } });
  });

  it('带转写的终端适配器，这一轮只有只读工具事件：照常自动重投', async () => {
    const h = await interruptedTopic({ protocol: 'pty-cli', adapterId: 'codex',
      tools: [{ type: 'tool_call', data: { id: 'call_read', name: 'Read', status: 'running', input: { file_path: '/work/a.md' } } }] });
    h.agentState.hang = false;
    await h.restart();
    await until(() => h.prompts.length === 2);
    expect(h.prompts[1]!.prompt).toContain('服务刚才重启，请从中断处继续');
  });
});
