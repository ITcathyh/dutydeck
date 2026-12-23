import type { CoordinatorState } from './state.js';
import type { CoordinatorParts } from './parts.js';
import { TurnRecoveryDecisions } from './recovery-decision.js';
import { type AgentEvent, type TaskRecord } from '@dutydeck/shared';
import { type StoredLarkConfig } from '../../bots/config.js';
import type { LarkTask } from './coordinator.js';
import { type LarkRelaunchAction } from './core.js';
import type { LarkContinueCause } from './continuation.js';
import { larkRecoveryOwner } from './held-action.js';
import { LarkCardReconciliation } from './reconciliation.js';
import { LarkTurnRelaunch } from './relaunch.js';
import { LarkTurnContinuation } from './continuation.js';
import { LarkUnknownTaskRecovery } from './unknown-task.js';
import { LarkQuotaResume } from './quota-resume.js';
import { LarkSuggestions } from './suggestions.js';

export { larkHeldActionFailure } from './held-action.js';

export interface ReconcileDependencies {
  cards: Pick<CoordinatorParts['cards'],
    | 'capabilitiesForTask' | 'continuesSession' | 'mutatePendingVerifications' | 'refreshResultFeedback' | 'refreshResultNote' | 'refreshResultVerification'
    | 'restoredCardTask' | 'resultActionCapabilities' | 'verificationView'>;
  core: Pick<CoordinatorParts['core'],
    | 'applyReminderSettings' | 'authorizeFinalRelay' | 'currentAccess' | 'externalGroupDenied' | 'foreignActionConfirmed' | 'inbox'
    | 'isDeferredTask' | 'isInterruptOperatorAllowed' | 'isOperatorAllowed' | 'isStaticOperatorAllowed' | 'notifyResultWithheld' | 'withholdNotice' | 'pins' | 'requesterOnlyReason'
    | 'boundaryElements' | 'requireExecution' | 'resolveSessionAgentName' | 'workflows'>;
  intake: Pick<CoordinatorParts['intake'], 'approvals' | 'handle' | 'recoverAcceptedCards' | 'scheduleTaskAgentPoll'>;
  routing: Pick<CoordinatorParts['routing'], 'findScopeSession' | 'sessionFor'>;
  runner: Pick<CoordinatorParts['runner'], 'runTurn'>;
}

export class LarkCoordinatorRecovery {
  private readonly reconciliation: LarkCardReconciliation;
  private readonly relaunch: LarkTurnRelaunch;
  private readonly continuation: LarkTurnContinuation;
  private readonly unknownTask: LarkUnknownTaskRecovery;
  /** 额度失败的任务到点接着跑。 */
  readonly quotaResume: LarkQuotaResume;
  /** 任务执行中同事提的建议。 */
  readonly suggestions: LarkSuggestions;

  constructor(private readonly state: CoordinatorState, parts: ReconcileDependencies) {
    this.decisions = new TurnRecoveryDecisions(state.workflowOptions.store, state.cardMappings, state.log);
    this.reconciliation = new LarkCardReconciliation(state, parts, this.decisions, {
      relaunchReady: (...args) => this.relaunch.relaunchReady(...args),
      redispatchInterruptedTurn: (...args) => this.continuation.redispatchInterruptedTurn(...args),
      staleTurn: (...args) => this.continuation.staleTurn(...args),
      notifyUnknownTask: (...args) => this.unknownTask.notifyUnknownTask(...args),
      continueCause: (...args) => this.continuation.continueCause(...args),
      blockingTurn: (...args) => this.unknownTask.blockingTurn(...args),
      performReconcile: (...args) => this.performReconcile(...args),
      quotaResume: () => this.quotaResume,
      suggestions: () => this.suggestions
    });
    this.relaunch = new LarkTurnRelaunch(state, parts, this.decisions, {
      cardActionGate: (...args) => this.continuation.cardActionGate(...args)
    });
    this.continuation = new LarkTurnContinuation(state, parts, this.decisions, {
      settleInterruptedAttempt: (...args) => this.settleInterruptedAttempt(...args),
      performRelaunch: (...args) => this.relaunch.performRelaunch(...args),
      unknownNoticeId: (...args) => this.unknownTask.unknownNoticeId(...args),
      markRelaunchedCard: (...args) => this.relaunch.markRelaunchedCard(...args)
    });
    this.unknownTask = new LarkUnknownTaskRecovery(state, parts, this.decisions, {
      staleTurn: (...args) => this.continuation.staleTurn(...args),
      replaySafety: (...args) => this.continuation.replaySafety(...args),
      cardTaskFor: (...args) => this.continuation.cardTaskFor(...args),
      scheduleReconcile: (...args) => this.reconciliation.scheduleReconcile(...args)
    });
    this.quotaResume = new LarkQuotaResume(state, parts, {
      cardActionGate: (...args) => this.continuation.cardActionGate(...args),
      submitContinuation: (...args) => this.continuation.submitContinuation(...args),
      scheduleReconcile: (...args) => this.reconciliation.scheduleReconcile(...args)
    });
    this.suggestions = new LarkSuggestions(state, parts, {
      cardTaskFor: (...args) => this.continuation.cardTaskFor(...args),
      scheduleReconcile: (...args) => this.reconciliation.scheduleReconcile(...args)
    });
  }

  readonly decisions: TurnRecoveryDecisions;

  performReconcile(config: StoredLarkConfig) {
    return this.reconciliation.performReconcile(config);
  }

  reconcile(config: StoredLarkConfig) {
    return this.reconciliation.reconcile(config);
  }

  scheduleReconcile(mode: 'wake' | 'steady' | 'backoff' = 'wake') {
    return this.reconciliation.scheduleReconcile(mode);
  }

  startReconciliation(config: StoredLarkConfig, intervalMs = 5_000) {
    return this.reconciliation.startReconciliation(config, intervalMs);
  }

  recoverAutoVerifications(config: StoredLarkConfig) {
    return this.reconciliation.recoverAutoVerifications(config);
  }

  restoreQueuedCardAction(taskId: string, turn: number | undefined, context?: { messageId?: string; chatId?: string }): Promise<LarkTask | undefined> {
    return this.reconciliation.restoreQueuedCardAction(taskId, turn, context);
  }

  restoreVerifyCardAction(taskId: string, turn: number | undefined, context?: { messageId?: string; chatId?: string }): Promise<LarkTask | undefined> {
    return this.reconciliation.restoreVerifyCardAction(taskId, turn, context);
  }

  relaunchReady(appId: string, taskId: string, _status: string, turn: number) {
    return this.relaunch.relaunchReady(appId, taskId, _status, turn);
  }

  relaunchBlockedSession(appId: string, sessionId: string) {
    return this.relaunch.relaunchBlockedSession(appId, sessionId);
  }

  relaunchCardAction(action: LarkRelaunchAction, taskId: string, turn: number | undefined, operatorOpenId?: string, context?: { messageId?: string; chatId?: string }) {
    return this.relaunch.relaunchCardAction(action, taskId, turn, operatorOpenId, context);
  }

  /**
   * 把旧一轮记为结果未知（不是失败），原会话的队列随之放行。同一 decisionId 重复记只回放。
   * Agent 停下后自动结束的一轮记为中断或失败（outcome）。
   */
  async settleInterruptedAttempt(sessionId: string, taskId: string, decisionId: string, evidence: string, outcome: 'unknown' | 'interrupted' | 'failed' = 'unknown') {
    const inspection = await this.state.runtime.inspectExecutionRecovery!(sessionId, larkRecoveryOwner);
    const attempt = inspection.tasks.find(item => item.taskId === taskId)?.attempt;
    if (!attempt) throw new Error('原任务记录不存在。');
    if (this.state.runtime.getTaskManualRetry?.(sessionId, taskId)) throw new Error('原执行已被重试，请按最新的提醒核对。');
    if (attempt.state === 'settled') return;
    try {
      await this.state.runtime.confirmExecutionRecovery!(sessionId, { runId: inspection.runId, taskId, attemptId: attempt.attemptId, expectedRevision: attempt.revision,
        decisionId, action: 'confirm_result', outcome, evidenceRefs: [evidence], resourceChecks: inspection.resourceChecks }, larkRecoveryOwner);
    } catch (error) {
      // 会话的驱动还连着（没重启过）：账本把它算作没停下的进程。驱动确认空闲时改由运行时按空闲收口，否则照旧报错。
      const settleIdle = this.state.runtime.settleIdleAttempt;
      if (!settleIdle || (error as { code?: unknown }).code !== 'SESSION_RESOURCE_BLOCKED') throw error;
      await settleIdle.call(this.state.runtime, sessionId, { taskId, attemptId: attempt.attemptId, decisionId, outcome, evidenceRefs: [evidence] }, larkRecoveryOwner);
    }
  }

  continueCause(appId: string, taskId: string, turn: number, scopeId: string | undefined, state: string, events: AgentEvent[]): Promise<LarkContinueCause | undefined> {
    return this.continuation.continueCause(appId, taskId, turn, scopeId, state, events);
  }

  /** 这条消息的话题能不能「在原对话继续」：要有人能续聊的 scope（不是单条消息）和入站记录。 */
  continuableScope(task: LarkTask) { return Boolean(task.scopeId && !task.scopeId.startsWith('message:')); }

  blockingTurn(config: StoredLarkConfig, sessionId: string) {
    return this.unknownTask.blockingTurn(config, sessionId);
  }

  unresolvedTurns(sessionId: string) {
    return this.continuation.unresolvedTurns(sessionId);
  }

  closeUnresolvedTurn(config: StoredLarkConfig, sessionId: string, runtimeTaskId: string): Promise<LarkContinueCause> {
    return this.continuation.closeUnresolvedTurn(config, sessionId, runtimeTaskId);
  }

  cardTaskFor(appId: string, sessionId: string, runtimeTaskId: string) {
    return this.continuation.cardTaskFor(appId, sessionId, runtimeTaskId);
  }

  runtimeTaskContinueCause(appId: string, task: TaskRecord) {
    return this.continuation.runtimeTaskContinueCause(appId, task);
  }

  continueInPlaceAction(taskId: string, turn: number | undefined, operatorOpenId?: string, context?: { messageId?: string; chatId?: string }) {
    return this.continuation.continueInPlaceAction(taskId, turn, operatorOpenId, context);
  }

  interruptedTurnAction(action: 'replay_turn' | 'abandon_turn', taskId: string, turn: number | undefined, operatorOpenId?: string, context?: { messageId?: string; chatId?: string }) {
    return this.continuation.interruptedTurnAction(action, taskId, turn, operatorOpenId, context);
  }

  unknownTaskAction(action: 'resolve_retry' | 'resolve_completed' | 'resolve_failed', taskId: string, turn: number | undefined, target: string | undefined, operatorOpenId?: string, context?: { messageId?: string; chatId?: string }) {
    return this.unknownTask.unknownTaskAction(action, taskId, turn, target, operatorOpenId, context);
  }
}
