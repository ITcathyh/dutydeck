import type { CoordinatorState } from './state.js';
import { readLarkRuntimeTask } from '../listener/runtime.js';
import { turnDecisionKey, TurnRecoveryDecisions, type TurnDecisionKey } from './recovery-decision.js';
import { clearTaskReportSafely } from '@dutydeck/shared';
import { TRANSCRIPT_ADAPTER_IDS } from '@dutydeck/pty-driver/support';
import { randomUUID } from 'node:crypto';
import { larkContinuePrompt, larkIdleTimeoutMinutes } from './task-recovery.js';
import type { LarkInboxRecord } from '../inbox/task-inbox.js';
import { AGENT_IDLE_TIMEOUT, AGENT_LOGIN_REQUIRED, type AgentEvent, type AttemptActivity, type ChannelMapping, type TaskRecord } from '@dutydeck/shared';
import { larkPermissionMode, readLarkConfig, type StoredLarkConfig } from '../../bots/config.js';
import { LarkServiceError } from '../api/client.js';
import { loadLarkTaskEvents } from '../cards/task-events.js';
import { type LarkInterruptedTurn } from '../delivery/reconciler.js';
import { isRestartInterruption, larkHeldWebNote, larkInterruptionSummary, larkAttemptActivity, larkLastActivityFrom, larkRecoveryNoticeExpired, larkRedispatchLimit, larkRedispatchMaxAgeMs, larkRedispatchWebNote, larkReplayEvidenceGap, larkReplayUnsafeReason, larkToolEvents, type LarkHeldCause } from './turn-redispatch.js';
import { larkReplayLabels } from '../../bots/card/card-actions.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { PersistedLarkCardTask } from './coordinator.js';
import { parseCardTask, parseOptionalCardTask } from './persisted-card-task.js';
import { larkCardChannel, type LarkRelaunchClaim, larkScopeContinuesFor } from './core.js';
import type { ReconcileDependencies } from './recovery.js';
import { larkHeldActionFailure, larkRecoveryOwner } from './held-action.js';
import type { LarkCoordinatorRecovery } from './recovery.js';
import type { LarkTurnRelaunch } from './relaunch.js';
import type { LarkUnknownTaskRecovery } from './unknown-task.js';

// 飞书消息协调器 · 恢复与对账：卡片终态对账、重启后收尾自动验证、从持久化的卡片映射恢复卡上操作、
// 「在新会话中执行」的转交，以及服务重启切断那一轮的重投。

export type LarkContinueCause = { code?: string; agent?: string; minutes?: number; settled?: boolean };

/** 结束那一轮时因进程状态失败的错误码：这几类给 larkHeldActionFailure 的说明，其余照旧。 */
const larkHeldFailureCodes = new Set(['RECOVERY_EXECUTION_ACTIVE', 'DRIVER_STOP_UNVERIFIED', 'SESSION_RESOURCE_BLOCKED', 'RESOURCE_OBSERVATION_CONFLICT', 'RESOURCE_OBSERVATION_REQUIRED']);

export class LarkTurnContinuation {
  constructor(
    private readonly state: CoordinatorState,
    private readonly parts: ReconcileDependencies,
    private readonly decisions: TurnRecoveryDecisions,
    private readonly calls:
      & Pick<LarkCoordinatorRecovery, 'settleInterruptedAttempt'>
      & Pick<LarkTurnRelaunch, 'performRelaunch' | 'markRelaunchedCard'>
      & Pick<LarkUnknownTaskRecovery, 'unknownNoticeId'>
  ) {}

  /**
   * 结果未知的一轮：对账遇到「需要核对」的一轮先问这里。
   *
   * 服务重启切断的（原因码为重启类）：
   * - 原执行进程没确认停止（会话有资源阻塞或停止阻塞）时它可能还在跑：不重投，照旧留给人核对。
   * - 这一轮已记录的操作里有可能对外生效的（replay_unsafe）、最后一次活动距今超过 larkRedispatchMaxAgeMs（或取不到时间），
   *   或已自动重投满 larkRedispatchLimit 次：停下，卡上给「在原对话继续」「重新执行」「放弃」。
   * - 其余自动从入站记录重投：原会话还在就把旧一轮记为结果未知、在原会话续做；原会话已结束则走转交流程开新会话。
   *
   * 其他原因（没确认收到消息、无进展超时没确认停下、没登录等，A2）：
   * - 这一轮还有资源阻塞：照旧留给人核对。
   * - Agent 已停下（runtime 确认空闲）且没有可能对外生效的操作：自动结束这一轮（settleQuietTurn），会话照常接下一条消息。
   *   旧的一轮（larkRecoveryNoticeExpired）结束时不发结果卡，只把原来的卡原地改成终态。
   * - 否则停下，卡上给三个按钮；Agent 当时没确认停下的，之后每次对账再看一眼，停下了就自动结束。
   *
   * 重投记录按 App + 原消息 + 轮次落库（redispatchKey），并发的对账、重启后的对账与按钮点击读到的都是这一条。
   */
  async redispatchInterruptedTurn(config: StoredLarkConfig, mapping: ChannelMapping, saved: PersistedLarkCardTask, runtimeTask: TaskRecord): Promise<LarkInterruptedTurn | undefined> {
    if (await this.parts.core.isDeferredTask(mapping.sessionId, runtimeTask.id)) return { kind: 'handled' };
    // 手动重跑复用飞书轮次。旧轮次的决定不能替新尝试结算，交给本次执行的独立提醒。
    if (saved.retry_attempt_id || this.state.runtime.getTaskManualRetry?.(mapping.sessionId, runtimeTask.id)) return;
    const store = this.state.workflowOptions.store;
    if (!store.compareAndSet || !this.state.runtime.inspectExecutionRecovery || !this.state.runtime.confirmExecutionRecovery || !this.state.runtime.getEvents) return undefined;
    const turn = saved.turn ?? 0;
    const key = turnDecisionKey('redispatch', config.appId, mapping.externalId, turn);
    const raw = await this.decisions.get(key);
    const record = raw ? JSON.parse(raw) as LarkRelaunchClaim : undefined;
    if (record?.phase === 'held') {
      const cause = record.redispatch!;
      if (cause.running && !cause.unsafeReason && this.agentQuiet(mapping.sessionId)
        && await this.settleQuietTurn(config.appId, mapping, runtimeTask.id, turn, cause, await this.staleTurn(mapping.sessionId, runtimeTask))) {
        // 卡上的「重新执行」「放弃」随之失效。
        await this.decisions.compareAndSet(key, raw, JSON.stringify({ ...record, phase: 'moved' }));
        return { kind: 'handled' };
      }
      return { kind: 'hold', ...cause };
    }
    if (record?.phase === 'failed') return undefined;
    if (record?.phase === 'claimed' && record.boot !== this.state.relaunchBoot) {
      // 上一个进程半路退出：入站记录还停在这一轮就由本进程接着做完；已经交出去的，由它的重放接着执行。
      const inbox = await this.redispatchInbox(config.appId, mapping, saved);
      const next: LarkRelaunchClaim = inbox ? { ...record, boot: this.state.relaunchBoot } : { ...record, phase: 'moved' };
      if (await this.decisions.compareAndSet(key, raw, JSON.stringify(next)) && inbox) await this.continueRedispatch(config, key, next, saved, inbox);
      return { kind: 'handled' };
    }
    if (record) return { kind: 'handled' };
    const inbox = await this.redispatchInbox(config.appId, mapping, saved);
    const inspection = await this.state.runtime.inspectExecutionRecovery(mapping.sessionId, larkRecoveryOwner);
    const attempt = inspection.tasks.find(item => item.taskId === runtimeTask.id)?.attempt;
    if (attempt?.state !== 'reconcile_required' || inspection.stopBlock) return undefined;
    const code = attempt.reconcileReason?.code;
    const restart = isRestartInterruption(code);
    if (restart && (!inbox || inspection.blockers.length)) return undefined;
    // 运行中的执行进程本身不算阻塞（getTaskRecovery 已排除可复用的）；前面另有结果未知的一轮也不算，它自己会被这里处理。
    if (!restart && (await this.state.runtime.getTaskRecovery?.(mapping.sessionId, runtimeTask.id))?.blockers.some(block => block.code !== 'PREVIOUS_RESULT_UNKNOWN') !== false) return undefined;
    const count = inbox?.redispatch?.count ?? 0;
    const { own, unsafeReason } = await this.replaySafety(mapping.sessionId, runtimeTask.id, attempt.attemptId, restart);
    const agent = await this.parts.core.resolveSessionAgentName(config, mapping.sessionId);
    const lastActivity = larkLastActivityFrom(own.activityTimestamps, attempt.createdAt);
    if (!restart) {
      const quiet = this.agentQuiet(mapping.sessionId);
      const cause: LarkHeldCause = { count, ...(unsafeReason ? { unsafeReason } : {}), ...(code ? { code } : {}), agent, ...(quiet ? {} : { running: true }) };
      if (quiet && !unsafeReason && await this.settleQuietTurn(config.appId, mapping, runtimeTask.id, turn, cause, larkRecoveryNoticeExpired(lastActivity))) return { kind: 'handled' };
      if (!inbox) return undefined;
      const held: LarkRelaunchClaim = { id: randomUUID(), boot: this.state.relaunchBoot, phase: 'held', action: 'rerun_in_new_session', appId: config.appId,
        taskId: mapping.externalId, turn, chatId: saved.chat_id, cardMessageId: saved.card_message_id ?? '', taskName: saved.task_name,
        sessionId: mapping.sessionId, runtimeTaskId: runtimeTask.id, operatorOpenId: saved.sender_open_id ?? '',
        redispatch: { ...cause, resumed: false, auto: true } };
      if (await this.decisions.compareAndSet(key, undefined, JSON.stringify(held))) await this.publishRedispatchNote(mapping.sessionId, larkHeldWebNote(cause));
      return { kind: 'hold', ...cause };
    }
    if (!inbox) return undefined;
    const stale = lastActivity === undefined ? 'unknown' : Date.now() - lastActivity > larkRedispatchMaxAgeMs ? 'old' : undefined;
    const cause: LarkHeldCause = { count, ...(unsafeReason ? { unsafeReason } : {}), ...(stale ? { stale } : {}), ...(code ? { code } : {}), agent };
    const base: LarkRelaunchClaim = { id: randomUUID(), boot: this.state.relaunchBoot, phase: 'held', action: 'rerun_in_new_session', appId: config.appId,
      taskId: mapping.externalId, turn, chatId: saved.chat_id, cardMessageId: saved.card_message_id ?? '', taskName: saved.task_name,
      sessionId: mapping.sessionId, runtimeTaskId: runtimeTask.id, operatorOpenId: saved.sender_open_id ?? '',
      redispatch: { ...cause, resumed: false, auto: true } };
    if (unsafeReason || stale || count >= larkRedispatchLimit) {
      if (await this.decisions.compareAndSet(key, undefined, JSON.stringify(base))) await this.publishRedispatchNote(mapping.sessionId, larkHeldWebNote(cause));
      return { kind: 'hold', ...cause };
    }
    await this.startRedispatch(config, key, undefined, base, saved, inbox, { count: count + 1, auto: true });
    return { kind: 'handled' };
  }

  /** 重投的原请求：映射要有原任务、原文和有人能续聊的 scope，入站记录要已受理、与映射同会话同群同轮次。 */
  private async redispatchInbox(appId: string, mapping: ChannelMapping, saved: PersistedLarkCardTask) {
    if (saved.app_id !== appId || !saved.runtime_task_id || !saved.prompt?.trim() || !saved.scope_id || saved.scope_id.startsWith('message:')) return undefined;
    const raw = await this.state.workflowOptions.store.get(`lark.inbox.${appId}.${mapping.externalId}`);
    const inbox = raw ? JSON.parse(raw) as LarkInboxRecord : undefined;
    return inbox?.state === 'accepted' && !inbox.lineage?.review && inbox.sessionId === mapping.sessionId && inbox.event.chatId === saved.chat_id
      && (inbox.turn ?? 0) === (saved.turn ?? 0) ? inbox : undefined;
  }

  /**
   * 认领这一轮的重投并开始。原会话没归档、没停止就在原会话续做，Agent 接着原来的上下文；否则开新会话。
   * previousRaw 是认领前的记录（自动重投时没有，点「重新执行」时是停下的那条）；被别人抢先认领时 claimed 为 false，
   * 旧一轮没能核对、退回停下等人选时带上那个错误（error）。
   */
  private async startRedispatch(config: StoredLarkConfig, key: TurnDecisionKey, previousRaw: string | undefined, base: LarkRelaunchClaim,
    saved: PersistedLarkCardTask, inbox: LarkInboxRecord, next: { count: number; auto: boolean; operatorOpenId?: string }) {
    if (await this.parts.core.isDeferredTask(base.sessionId, base.runtimeTaskId)) return { claimed: false };
    const session = await this.state.runtime.getSession(base.sessionId);
    const resumed = Boolean(session && !session.archivedAt && session.state !== 'stopped');
    const claim: LarkRelaunchClaim = { ...base, id: randomUUID(), boot: this.state.relaunchBoot, phase: 'claimed',
      ...(next.operatorOpenId ? { operatorOpenId: next.operatorOpenId } : {}),
      // 认领记录带上停下时的事实（Agent 没确认停下、可能对外生效的原因等）：结算失败交还时原样带回，
      // 认领后服务退出、由重启后的对账接手时也一样；提醒卡的推荐和停下后自动结束都靠它们。
      redispatch: { ...base.redispatch, count: next.count, resumed, auto: next.auto } };
    if (!await this.decisions.compareAndSet(key, previousRaw, JSON.stringify(claim))) return { claimed: false };
    // 先写说明再动账本：旧一轮记为结果未知之后，排在后面的任务会马上开跑，那时写的说明会记进它的输出。
    await this.publishRedispatchNote(base.sessionId, larkRedispatchWebNote(claim.redispatch!));
    const error = await this.continueRedispatch(config, key, claim, saved, inbox);
    return { claimed: true, ...(error ? { error } : {}) };
  }

  /** 先持久核对旧一轮；核对失败保留可操作的原任务，不能改开新会话绕过，返回核对失败的错误。 */
  private async continueRedispatch(config: StoredLarkConfig, key: TurnDecisionKey, claim: LarkRelaunchClaim, saved: PersistedLarkCardTask, inbox: LarkInboxRecord): Promise<unknown> {
    let current = claim;
    if (claim.redispatch!.resumed) {
      try { await this.calls.settleInterruptedAttempt(claim.sessionId, claim.runtimeTaskId, `lark_redispatch:${claim.taskId}:${claim.turn}`, 'lark_restart_redispatch'); }
      catch (error) {
        this.state.log.warn({ error, taskId: claim.taskId }, '旧一轮未能核对，保留原任务等待人工恢复');
        current = { ...claim, phase: 'held', redispatch: { ...claim.redispatch!, count: Math.max(0, claim.redispatch!.count - 1) } };
        if (await this.decisions.compareAndSet(key, JSON.stringify(claim), JSON.stringify(current))) {
          await this.publishRedispatchNote(claim.sessionId, '**Dutydeck 恢复待核对**：旧任务尚未完成核对，没有重新执行。需要在飞书原话题里处理：有「结果未知」提醒卡时用它，没有时在原任务卡上选择「在原对话继续」「重新执行」或「放弃」；资源未确认安全时须先由管理员核对。');
        }
        return error ?? new Error('旧一轮未能核对');
      }
    }
    const chatType = saved.chat_type ?? 'group';
    const effective = chatType === 'group' && this.state.groupManager ? await this.state.groupManager.resolved(config, saved.chat_id) : config;
    this.calls.performRelaunch(config, effective, key, current, saved, inbox.event, false);
    return undefined;
  }

  /**
   * 这一轮的活动，以及重放它安不安全：已记录的操作里有可能对外生效的（larkReplayUnsafeReason）时 unsafeReason 是写进说明的原因；
   * evidenceGap 为真时另要求工具记录可核对（larkReplayEvidenceGap，自动重投只对重启切断的要求）。读不到记录按可能有外部副作用处理。
   */
  async replaySafety(sessionId: string, taskId: string, attemptId: string, evidenceGap: boolean): Promise<{ own: AttemptActivity; unsafeReason?: string }> {
    let own: AttemptActivity = { eventCount: 0, activityTimestamps: [] };
    try {
      own = await this.attemptActivity(sessionId, attemptId);
      // 没有按执行记账的旧事件退回按任务切片：切不出来时整段都算进来，只会更保守。
      const toolEvents = own.eventCount ? await this.attemptToolEvents(sessionId, attemptId)
        : larkToolEvents((await this.runtimeTaskEvents(sessionId, taskId)).filter(event => !event.taskId || event.taskId === taskId));
      const unsafeReason = larkReplayUnsafeReason(toolEvents) ?? (evidenceGap ? larkReplayEvidenceGap(await this.toolEventSource(sessionId), toolEvents) : undefined);
      return { own, ...(unsafeReason ? { unsafeReason } : {}) };
    } catch (error) {
      this.state.log.warn({ error, sessionId, taskId }, '读取这一轮的执行记录失败，按可能有外部副作用处理');
      return { own, unsafeReason: '的执行记录读取失败' };
    }
  }

  /** 某次执行的事件数与活动时间：按 attempt 索引只读两列；runtime 没提供时读整段会话再按同样规则过滤。 */
  private async attemptActivity(sessionId: string, attemptId: string): Promise<AttemptActivity> {
    if (this.state.runtime.getAttemptActivity) return this.state.runtime.getAttemptActivity(sessionId, attemptId);
    return larkAttemptActivity((await this.state.runtime.getEvents?.(sessionId) ?? []).filter(event => event.attemptId === attemptId));
  }

  /** 某次执行的工具调用与结果事件（larkReplayUnsafeReason 只看这两类）。 */
  private async attemptToolEvents(sessionId: string, attemptId: string): Promise<AgentEvent[]> {
    if (this.state.runtime.getAttemptToolEvents) return this.state.runtime.getAttemptToolEvents(sessionId, attemptId);
    return larkToolEvents((await this.state.runtime.getEvents?.(sessionId) ?? []).filter(event => event.attemptId === attemptId));
  }

  /** 会话的协议，以及终端模式的适配器有没有转写（larkReplayEvidenceGap）。会话不存在时返回 undefined。 */
  private async toolEventSource(sessionId: string) {
    const session = await this.state.runtime.getSession(sessionId);
    if (!session) return undefined;
    const agent = session.protocol === 'pty-cli' ? (await this.state.runtime.listAgents?.())?.find(item => item.id === session.agentId) : undefined;
    return { protocol: session.protocol, transcript: Boolean(agent && TRANSCRIPT_ADAPTER_IDS.includes(agent.adapterId ?? agent.id)) };
  }

  /** 某一轮 runtime 任务的事件切片：从最近的窗口往前扩到这一轮开头，不读整段会话历史。后台重跑沿用任务编号，只取最近那次重跑的。 */
  async runtimeTaskEvents(sessionId: string, taskId: string): Promise<AgentEvent[]> {
    if (!this.state.runtime.getRecentEvents && !this.state.runtime.getEvents) return [];
    return loadLarkTaskEvents(this.state.runtime, sessionId, taskId, 500, this.state.runtime.getTaskManualRetry?.(sessionId, taskId)?.attemptId);
  }

  private agentQuiet(sessionId: string) { return this.state.runtime.inspectAgentQuiescence?.(sessionId) === 'idle'; }

  /**
   * 旧的一轮（larkRecoveryNoticeExpired）。最后一次活动与重投同一个取法：这一轮执行记录的事件，没有就用开始时间；
   * 还没开始执行的（排队）用进队时间。读不到按旧的一轮处理。
   */
  async staleTurn(sessionId: string, task: TaskRecord) {
    try {
      const attempt = (await this.state.runtime.inspectExecutionRecovery?.(sessionId, larkRecoveryOwner))?.tasks.find(item => item.taskId === task.id)?.attempt;
      const timestamps = attempt ? (await this.attemptActivity(sessionId, attempt.attemptId)).activityTimestamps : [];
      return larkRecoveryNoticeExpired(larkLastActivityFrom(timestamps, attempt?.createdAt ?? task.createdAt));
    } catch { return true; }
  }

  /**
   * Agent 已停下、这一轮也没有可能对外生效的操作（A2）：按中断结束，无进展超时与没登录按失败；会话照常接下一条消息。
   * 先记下原因，结果卡据此补说明。记不上（执行资源未确认停止）时返回 false，照旧停下等人选。
   * 旧的一轮（stale）另记一笔，对账据此不发结果卡；会话里还排着旧消息时不结束、返回 false，否则它们会马上开始执行。
   */
  private async settleQuietTurn(appId: string, mapping: ChannelMapping, runtimeTaskId: string, turn: number, cause: LarkHeldCause, stale: boolean) {
    if (stale && (await this.state.runtime.getTasks?.(mapping.sessionId) ?? []).some(task => task.status === 'queued' && larkRecoveryNoticeExpired(Date.parse(task.createdAt)))) return false;
    const key = turnDecisionKey('settled', appId, mapping.externalId, turn, runtimeTaskId);
    const value = JSON.stringify({ code: cause.code, agent: cause.agent, ...stale ? { stale: true } : {} });
    if (!await this.decisions.compareAndSet(key, await this.decisions.get(key), value)) return false;
    const outcome = cause.code === AGENT_IDLE_TIMEOUT || cause.code === AGENT_LOGIN_REQUIRED ? 'failed' : 'interrupted';
    try {
      await this.calls.settleInterruptedAttempt(mapping.sessionId, runtimeTaskId, `lark_quiet:${mapping.externalId}:${turn}`, 'lark_agent_quiet', outcome);
      return true;
    } catch (error) {
      // 没结束成就撤掉原因，否则这一轮后来由人处理成失败/中断时，结果卡会写成「已自动结束」。配置库不许删这类键，改记为已撤销。
      await this.decisions.compareAndSet(key, value, JSON.stringify({ revoked: true })).catch(revokeError => this.state.log.warn({ error: revokeError, taskId: mapping.externalId }, '撤销自动结束原因失败'));
      this.state.log.warn({ error, taskId: mapping.externalId }, 'Agent 已停下的一轮未能自动结束，留给人选择');
      return false;
    }
  }

  /** 失败或中断的这一轮能不能「在原对话继续」：Agent 停下后自动结束的（settled），或无进展超时停下的。不能时返回 undefined。 */
  async continueCause(appId: string, taskId: string, turn: number, scopeId: string | undefined, state: string, events: AgentEvent[]): Promise<LarkContinueCause | undefined> {
    if (!scopeId || scopeId.startsWith('message:') || !['failed', 'interrupted'].includes(state)) return undefined;
    const raw = await this.decisions.get(turnDecisionKey('settled', appId, taskId, turn));
    const settled = raw ? JSON.parse(raw) as { code?: string; agent?: string; revoked?: boolean } : undefined;
    if (settled && !settled.revoked) return { ...settled, settled: true };
    const minutes = larkIdleTimeoutMinutes(events);
    return minutes === undefined ? undefined : { code: AGENT_IDLE_TIMEOUT, minutes };
  }

  /** 会话里还没核对、挡着后面消息的那几轮（结果未知且没记为结果未知）。 */
  async unresolvedTurns(sessionId: string) {
    const tasks = await this.state.runtime.getTasks?.(sessionId) ?? [];
    const pending = tasks.filter(task => task.status === 'reconcile_required');
    const recoveries = await Promise.all(pending.map(task => this.state.runtime.getTaskRecovery?.(sessionId, task.id).catch(() => undefined)));
    return pending.filter((_task, index) => recoveries[index] && !recoveries[index]!.resolvedUnknown);
  }

  /**
   * 结果未知停下的那一轮按没做完处理（「在原对话继续」或在话题里说「继续」）：记为结果未知，原会话的队列随之放行；
   * 重投记录记为已转走，对账不再停在这一轮；旧卡改成「已在原对话继续」并去掉按钮。返回这一轮的原因码。
   */
  async closeUnresolvedTurn(config: StoredLarkConfig, sessionId: string, runtimeTaskId: string): Promise<LarkContinueCause> {
    const inspection = await this.state.runtime.inspectExecutionRecovery!(sessionId, larkRecoveryOwner);
    const code = inspection.tasks.find(item => item.taskId === runtimeTaskId)?.attempt?.reconcileReason?.code;
    const { mapping, saved } = await this.cardTaskFor(config.appId, sessionId, runtimeTaskId);
    // 无进展超时没确认停下的那一轮：接续说明写上几分钟没有输出。
    const minutes = code === AGENT_IDLE_TIMEOUT ? larkIdleTimeoutMinutes(await this.runtimeTaskEvents(sessionId, runtimeTaskId)) : undefined;
    const turn = saved?.turn ?? 0;
    const settle = () => this.calls.settleInterruptedAttempt(sessionId, runtimeTaskId, `lark_continue:${mapping?.externalId ?? runtimeTaskId}:${turn}`, 'lark_continue_in_place');
    if (!mapping || !saved) {
      await settle();
      return { code, ...minutes ? { minutes } : {} };
    }
    const key = turnDecisionKey('redispatch', config.appId, mapping.externalId, turn);
    const raw = await this.decisions.get(key);
    const record: LarkRelaunchClaim = raw ? JSON.parse(raw) : { id: randomUUID(), boot: this.state.relaunchBoot, phase: 'moved', action: 'rerun_in_new_session', appId: config.appId,
      taskId: mapping.externalId, turn, chatId: saved.chat_id, cardMessageId: saved.card_message_id ?? '', taskName: saved.task_name, sessionId, runtimeTaskId,
      operatorOpenId: saved.sender_open_id ?? '' };
    // 先认领：「重新执行」或自动重投已经拿走这一轮时不再结束它、不发「继续」，否则原会话既续做又重放原请求。
    const moved = JSON.stringify({ ...record, phase: 'moved' });
    if (raw && record.phase !== 'held' || !await this.decisions.compareAndSet(key, raw, moved, 'continue_unresolved')) throw new LarkServiceError('LARK_TURN_CLAIMED', '这一轮正在由别的操作处理，请发送 /status 查看最新状态', 409);
    try {
      await settle();
    } catch (error) {
      // 没结束成：交还认领。原来停着等人选的恢复原样；原来没有记录的记为失败，对账不再自动重投，留给人处理。
      await this.decisions.compareAndSet(key, moved, raw ?? JSON.stringify({ ...record, phase: 'failed' })).catch(() => undefined);
      throw error;
    }
    if (saved.card_message_id) {
      await this.state.service.update({
        cardKind: 'process', messageId: saved.card_message_id, taskId: mapping.externalId, taskName: saved.task_name, turn, sessionId,
        state: 'reconcile_required', statusLabel: '结果未知', readOnly: true,
        capabilities: { canCancelQueued: false, canInterrupt: false, canRetry: false, canRefresh: false },
        agentName: await this.parts.core.resolveSessionAgentName(config, sessionId), permissionMode: larkPermissionMode(config),
        ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
        markdown: `**已在原对话继续**\n\n${larkInterruptionSummary(code, record.redispatch?.agent)}已按没做完处理，在原来的会话里让 Agent 接着做，进度见新的任务卡。`
      }).catch(error => this.state.log.warn({ error, taskId: mapping.externalId }, '结果未知的旧卡未能更新为已在原对话继续'));
    }
    return { code, ...minutes ? { minutes } : {}, ...record.redispatch?.agent ? { agent: record.redispatch.agent } : {} };
  }

  /** 某个 runtime 任务当前那一轮的卡片映射（按 runtime_task_id 找）。 */
  async cardTaskFor(appId: string, sessionId: string, runtimeTaskId: string) {
    const mapping = (await this.state.cardMappings.list(larkCardChannel(appId))).find(item => item.sessionId === sessionId && item.extra
      && parseCardTask(item.extra).runtime_task_id === runtimeTaskId);
    return { mapping, saved: parseOptionalCardTask(mapping?.extra) };
  }

  /** 已经失败或中断的这一轮能不能「在原对话继续」，按 runtime 任务找（话题里说「继续」时用）。 */
  async runtimeTaskContinueCause(appId: string, task: TaskRecord) {
    const { mapping, saved } = await this.cardTaskFor(appId, task.sessionId, task.id);
    if (!mapping || !saved) return undefined;
    const events = task.status === 'failed' ? await this.runtimeTaskEvents(task.sessionId, task.id) : [];
    return this.continueCause(appId, mapping.externalId, saved.turn ?? 0, saved.scope_id, task.status, events);
  }

  /**
   * 卡片按钮共用门禁。按发起人隔离的会话只接发起人本人的操作（与续聊同一条规则）；入口检查与「在这个话题里发一条新消息」相同；
   * 托管群另需对当前会话的操作权；senderRights 时还要有操作原发起人任务的权限。通过时返回本群生效的配置，否则返回给点击人的提示。
   */
  async cardActionGate(config: StoredLarkConfig, saved: PersistedLarkCardTask, operatorOpenId: string, sessionId: string,
    denied: { scope: string; access: string }, senderRights: boolean): Promise<{ effective: StoredLarkConfig } | { warning: string }> {
    if (!larkScopeContinuesFor(saved.scope_id!, operatorOpenId)) return { warning: denied.scope };
    const chatType = saved.chat_type ?? 'group';
    const effective = chatType === 'group' && this.state.groupManager ? await this.state.groupManager.resolved(config, saved.chat_id) : config;
    if (!await this.parts.core.currentAccess(effective, saved.chat_id, chatType, operatorOpenId, 'task.create', undefined, operatorOpenId)
      || effective.managedGroup && !await this.parts.core.isOperatorAllowed(effective, operatorOpenId, saved.chat_id, sessionId)
      || senderRights && !await this.parts.core.isOperatorAllowed(effective, operatorOpenId, saved.chat_id, sessionId, saved.sender_open_id)) {
      return { warning: denied.access };
    }
    return { effective };
  }

  /**
   * 「在原对话继续」（continue_in_place）：不重放原请求，在原会话里让 Agent 接着做。
   * - 结果未知停下的那一轮：先按没做完处理（closeUnresolvedTurn），再代发一句「继续」交给原会话，Agent 收到的是按原因写的接续说明。
   * - 无进展超时停下、或 Agent 停下后自动结束的那一轮（已是失败或中断）：直接代发「继续」。
   * - 排在结果未知那一轮后面的排队消息：只把挡在前面的那几轮按没做完处理，这条消息随后就在原对话里执行。
   * 回调值只用来定位原消息与轮次；门禁与「重新执行」同一套：发起人隔离、入口权限、托管群操作权、他人任务二次确认。
   */
  async continueInPlaceAction(taskId: string, turn: number | undefined, operatorOpenId?: string, context?: { messageId?: string; chatId?: string }) {
    const store = this.state.workflowOptions.store;
    const appId = this.state.reconcileConfig?.appId;
    const label = larkReplayLabels.continue_in_place;
    if (!operatorOpenId || !context?.messageId || !context.chatId || !appId || !store.compareAndSet || turn === undefined) {
      return { type: 'warning', content: '此卡当前不可操作，请回原话题发送 /status 查看任务' };
    }
    // 要结束的那一轮（这张卡自己的，或挡在排队消息前面的）：结束失败时据此说明有没有提醒卡可用。
    let held: { sessionId: string; runtimeTaskId: string } | undefined;
    try {
      const config = await readLarkConfig(store, appId);
      if (!config?.listening) return { type: 'warning', content: '机器人已停用，无法执行此操作' };
      const mapping = await this.state.cardMappings.get(larkCardChannel(appId), taskId);
      const saved = parseOptionalCardTask(mapping?.extra);
      if (!mapping || !saved || saved.app_id !== appId || saved.chat_id !== context.chatId || (saved.turn ?? 0) !== turn || !saved.runtime_task_id
        || ![saved.card_message_id, saved.final_message_id].includes(context.messageId) || !saved.scope_id || saved.scope_id.startsWith('message:')) {
        return { type: 'warning', content: '此卡已失效，请在最新的任务卡上操作' };
      }
      const runtimeTask = await readLarkRuntimeTask(this.state.runtime, mapping.sessionId, saved.runtime_task_id);
      if (!runtimeTask) return { type: 'warning', content: '原任务记录不存在，请重新发送这条请求' };
      const unresolved = await this.unresolvedTurns(mapping.sessionId);
      const own = unresolved.some(task => task.id === runtimeTask.id);
      const queued = runtimeTask.status === 'queued' && unresolved.length > 0;
      if ((own || queued) && unresolved.some(task => this.state.runtime.getTaskManualRetry?.(mapping.sessionId, task.id))) {
        return { type: 'warning', content: '重新执行后仍未确认结果，请在最新的提醒卡或 Web 处理。' };
      }
      if (own || queued) held = { sessionId: mapping.sessionId, runtimeTaskId: own ? runtimeTask.id : unresolved.at(-1)!.id };
      if (!own && !queued && !['failed', 'interrupted'].includes(runtimeTask.status)) {
        return { type: 'warning', content: '这一轮现在不需要继续，请发送 /status 查看最新状态' };
      }
      const gate = await this.cardActionGate(config, saved, operatorOpenId, mapping.sessionId, {
        scope: '这个会话按发起人隔离，只有发起人本人可以操作，未执行', access: '当前账号没有在这个话题发起任务的权限，未执行'
      }, false);
      if ('warning' in gate) return { type: 'warning', content: gate.warning };
      await this.parts.core.requireExecution('listener', 'task.create');
      await this.parts.core.requireExecution('session', 'task.create');
      if (!this.parts.core.foreignActionConfirmed(operatorOpenId, saved.sender_open_id, `${taskId}|${turn}|continue_in_place`)) {
        return { type: 'warning', content: '该任务由他人发起，再次点击同一按钮以确认操作' };
      }
      const key = turnDecisionKey('continue', appId, taskId, turn, saved.runtime_task_id);
      const raw = await this.decisions.get(key);
      const previous = raw ? JSON.parse(raw) as { phase: 'claimed' | 'done' | 'failed'; boot: string } : undefined;
      if (previous?.phase === 'done' || previous?.phase === 'claimed' && previous.boot === this.state.relaunchBoot) {
        return { type: 'success', content: `已经「${label}」了，进度见话题里的任务卡` };
      }
      const claim = JSON.stringify({ phase: 'claimed', boot: this.state.relaunchBoot, operator: operatorOpenId });
      if (!await this.decisions.compareAndSet(key, raw, claim, own ? 'continue_unresolved' : 'operator_action')) return { type: 'warning', content: '正在处理，请勿重复点击' };
      try {
        if (queued) {
          for (const task of unresolved) await this.closeUnresolvedTurn(config, mapping.sessionId, task.id);
        } else {
          const events = runtimeTask.status === 'failed' ? await this.runtimeTaskEvents(mapping.sessionId, runtimeTask.id) : [];
          const cause = own ? await this.closeUnresolvedTurn(config, mapping.sessionId, runtimeTask.id)
            : await this.continueCause(appId, taskId, turn, saved.scope_id, runtimeTask.status, events) ?? {};
          await this.submitContinuation(config, saved, { operator: operatorOpenId, anchorMessageId: context.messageId, label, idempotencyKey: `continue_${taskId}:${turn}`,
            materialPrompt: larkContinuePrompt(cause), sourceSessionId: mapping.sessionId });
        }
      } catch (error) {
        await this.decisions.compareAndSet(key, claim, JSON.stringify({ phase: 'failed', boot: this.state.relaunchBoot })).catch(() => undefined);
        throw error;
      }
      await this.decisions.compareAndSet(key, claim, JSON.stringify({ phase: 'done', boot: this.state.relaunchBoot })).catch(() => undefined);
      return { type: 'success', content: queued ? '上一轮已按没做完处理，这条消息接着在原对话里执行' : '已在原对话继续，新一轮的进度见话题里的任务卡' };
    } catch (error) {
      this.state.log.warn({ error, taskId }, '在原对话继续失败');
      if (error instanceof LarkServiceError) return { type: 'warning', content: error.message };
      const code = (error as { code?: unknown }).code;
      if (!held || typeof code !== 'string' || !larkHeldFailureCodes.has(code)) return { type: 'warning', content: '暂时无法继续，请稍后重试' };
      const noticeSent = Boolean(await this.calls.unknownNoticeId(appId, held.sessionId, held.runtimeTaskId).catch(() => undefined));
      return { type: 'warning', content: larkHeldActionFailure(larkReplayLabels.continue_in_place, error, noticeSent) };
    }
  }

  /**
   * 代发一句「继续」并交给原会话：与结果卡续问同一条路（代发消息、预登记入站记录、handle），
   * 入站记录里预先写好接续说明（materialPrompt），Agent 不会再读话题上下文，也不会收到原请求。
   * messageId 是已经代发过的那条消息（重启后接着提交时沿用）；onEcho 在登记入站记录之前调用，抛错就不再提交。
   */
  async submitContinuation(config: StoredLarkConfig, saved: PersistedLarkCardTask, input: { operator: string; anchorMessageId: string; label: string; idempotencyKey: string;
    materialPrompt: string; sourceSessionId: string; messageId?: string; onEcho?(messageId: string): Promise<void>; quotaResume?: LarkInboxRecord['quotaResume'] }) {
    const prompt = '继续';
    const messageId = input.messageId ?? (await this.state.service.replyText({ messageId: input.anchorMessageId, ...(saved.thread_id ? { replyInThread: true } : {}),
      text: `「${input.label}」${prompt}`, idempotencyKey: input.idempotencyKey.slice(0, 50) })).messageId;
    await input.onEcho?.(messageId);
    const event: LarkMessageEvent = {
      messageId, chatId: saved.chat_id, chatType: saved.chat_type ?? 'group',
      ...(saved.thread_id ? { threadId: saved.thread_id } : {}), createTime: String(Date.now()),
      messageType: 'text', content: JSON.stringify({ text: `@_user_1 ${prompt}` }), senderOpenId: input.operator, senderType: 'user',
      mentions: [{ key: '@_user_1', name: config.name?.trim() || 'Dutydeck', ...(this.state.botOpenId ? { openId: this.state.botOpenId } : {}), mentionedType: 'bot' }]
    };
    if (!await this.parts.core.inbox.seed(config.appId, event, { prompt, scopeId: saved.scope_id!, resources: [], materialPrompt: input.materialPrompt },
      { lineage: { sessionId: input.sourceSessionId, relation: 'retry' }, ...(input.quotaResume ? { quotaResume: input.quotaResume } : {}) })) return;
    void this.parts.intake.handle(event, config).catch(error => this.state.log.error({ error, messageId: event.messageId }, `${input.label}失败`));
  }

  /** 原会话时间线上的说明，Web 上能看到重投次数与原因。写不进去只留日志，不影响重投本身。 */
  private async publishRedispatchNote(sessionId: string, text: string) {
    try { await this.state.runtime.publishSessionEvent?.(sessionId, 'text', { text: `\n\n${text}`, source: 'lark_redispatch' }); }
    catch (error) { this.state.log.warn({ error, sessionId }, '重启恢复说明未能写进会话时间线'); }
  }

  /**
   * 「重新执行」「放弃」：停在结果未知的那一轮。回调值只用来定位原消息与轮次，任务、会话与原文一律从重投记录、卡片映射与入站记录读。
   * 门禁与「在新会话中重新执行」同一套：发起人隔离、入口权限、托管群操作权、他人任务二次确认；放弃另需操作这条任务的权限（与取消同口径）。
   */
  async interruptedTurnAction(action: 'replay_turn' | 'abandon_turn', taskId: string, turn: number | undefined, operatorOpenId?: string,
    context?: { messageId?: string; chatId?: string }) {
    const store = this.state.workflowOptions.store;
    const appId = this.state.reconcileConfig?.appId;
    if (!operatorOpenId || !context?.messageId || !context.chatId || !appId || !store.compareAndSet || turn === undefined) {
      return { type: 'warning', content: '此卡当前不可操作，请回原话题发送 /status 查看任务' };
    }
    try {
      const config = await readLarkConfig(store, appId);
      if (!config?.listening) return { type: 'warning', content: '机器人已停用，无法执行此操作' };
      const key = turnDecisionKey('redispatch', appId, taskId, turn);
      const raw = await this.decisions.get(key);
      const record = raw ? JSON.parse(raw) as LarkRelaunchClaim : undefined;
      const mapping = await this.state.cardMappings.get(larkCardChannel(appId), taskId);
      const saved = parseOptionalCardTask(mapping?.extra);
      if (!raw || !record?.redispatch || !mapping || !saved || record.chatId !== context.chatId || saved.card_message_id !== context.messageId || (saved.turn ?? 0) !== turn) {
        return { type: 'warning', content: '此卡已失效，请在最新的任务卡上操作' };
      }
      if (saved.retry_attempt_id || this.state.runtime.getTaskManualRetry?.(mapping.sessionId, record.runtimeTaskId)) {
        return { type: 'warning', content: '这张卡对应的执行已被重试，请在最新的提醒卡或 Web 处理。' };
      }
      // 旧版本「放弃」不等账本结算就改了卡面：卡上已放弃、账本还停在结果未知时，再点「放弃」用同一个决定补记一次。
      const unsettledAbandon = record.phase === 'abandoned' && action === 'abandon_turn'
        && (await this.unresolvedTurns(mapping.sessionId)).some(task => task.id === record.runtimeTaskId);
      if (record.phase === 'abandoned' && !unsettledAbandon) return { type: 'success', content: '已放弃这一轮，不再执行' };
      if (record.phase !== 'held' && !unsettledAbandon) return { type: 'warning', content: record.phase === 'claimed' ? '正在重新执行，请勿重复点击' : '这一轮已经处理过，请发送 /status 查看最新状态' };
      const inbox = await this.redispatchInbox(appId, mapping, saved);
      if (!inbox) return { type: 'warning', content: '此卡已失效，请在最新的任务卡上操作' };
      const gate = await this.cardActionGate(config, saved, operatorOpenId, mapping.sessionId, {
        scope: '这个会话按发起人隔离，只有发起人本人可以操作，未执行', access: '当前账号没有在这个话题操作这条任务的权限，未执行'
      }, action === 'abandon_turn');
      if ('warning' in gate) return { type: 'warning', content: gate.warning };
      if (action === 'replay_turn') {
        if (await this.parts.core.isDeferredTask(mapping.sessionId, record.runtimeTaskId)) return { type: 'warning', content: '确认已登记，请使用原确认卡。' };
        await this.parts.core.requireExecution('listener', 'task.create');
        await this.parts.core.requireExecution('session', 'task.create');
      }
      if (!this.parts.core.foreignActionConfirmed(operatorOpenId, saved.sender_open_id, `${taskId}|${turn}|${action}`)) {
        return { type: 'warning', content: '该任务由他人发起，再次点击同一按钮以确认操作' };
      }
      const failed = async (label: string, error: unknown) => ({ type: 'warning',
        content: larkHeldActionFailure(label, error, Boolean(await this.calls.unknownNoticeId(appId, mapping.sessionId, record.runtimeTaskId).catch(() => undefined))) });
      if (action === 'replay_turn') {
        const started = await this.startRedispatch(config, key, raw, record, saved, inbox, { count: record.redispatch.count + 1, auto: false, operatorOpenId });
        if (!started.claimed) return { type: 'warning', content: '正在重新执行，请勿重复点击' };
        return started.error ? await failed('重新执行', started.error) : { type: 'success', content: '正在重新执行，话题里会出现新的任务卡' };
      }
      const abandoned: LarkRelaunchClaim = { ...record, phase: 'abandoned', operatorOpenId };
      if (!unsettledAbandon && !await this.decisions.compareAndSet(key, raw, JSON.stringify(abandoned))) return { type: 'warning', content: '这一轮正在处理，请发送 /status 查看最新状态' };
      // 记为结果未知后原会话照常接后面的消息。记不上（Agent 还没确认停下、执行资源未确认停止）时交还认领、卡面不改，与账本一致。
      try { await this.calls.settleInterruptedAttempt(mapping.sessionId, record.runtimeTaskId, `lark_abandon:${taskId}:${turn}`, 'lark_abandon'); }
      catch (error) {
        this.state.log.warn({ error, taskId }, '放弃的一轮未能记为结果未知');
        if (!unsettledAbandon) await this.decisions.compareAndSet(key, JSON.stringify(abandoned), raw).catch(() => undefined);
        return await failed('放弃', error);
      }
      await clearTaskReportSafely(store, record.runtimeTaskId);
      if (!unsettledAbandon) void this.calls.markRelaunchedCard(config, abandoned).catch(error => this.state.log.warn({ error, taskId }, '放弃后的任务卡未能更新'));
      return { type: 'success', content: '已放弃这一轮，不再执行' };
    } catch (error) {
      this.state.log.warn({ error, taskId, action }, '处理重启切断那一轮的操作失败');
      return { type: 'warning', content: error instanceof LarkServiceError ? error.message : '暂时无法处理，请稍后重试' };
    }
  }
}
