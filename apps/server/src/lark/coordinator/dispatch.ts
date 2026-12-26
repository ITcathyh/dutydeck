import { externalGroupDeniedReason } from '../../bots/group-facts.js';
import { isTopicMuted } from '../session/topic-mute.js';
import { readQueueSummary } from './queue-summary.js';
import type { CoordinatorState } from './state.js';
import { readLarkRuntimeTask } from '../listener/runtime.js';
import type { CoordinatorParts } from './parts.js';
import { sleep } from '../../daemon/time.js';
import type { planTerminalDelivery } from './terminal-plan.js';
import { larkFallbackHasActivity, larkFallbackNoteForChat } from '../session/agent-fallback.js';
import { riskMessageId, readRiskApproval } from './risk-approvals.js';
import { allowedHighRiskActor } from '../../policy/high-risk.js';
import { recordTaskAuthorization } from '../../tasks/authorization.js';
import { larkMessageAnchor } from '../inbox/message-anchor.js';
import { type TaskRequestV1, type PromptPart } from '@dutydeck/shared';
import { composeLarkDispatchPrompt } from '../context/prompt-contributors.js';
import { redactTraceText } from '../../platform/secret-redaction.js';
import { OnlineProcessCard } from '../cards/online-process-card.js';
import type { TurnVerification } from '../context/turn-contributors/types.js';
import { createTurnContributors } from '../context/turn-contributors/index.js';
import { describeLarkTaskRecovery, larkAgentUnavailableText, verifiedLarkRecoveryOutput } from './task-recovery.js';
import { type LarkLaunchOptions } from '../session/new-session.js';
import { collectLarkTaskContext } from '../context/task-context.js';
import { withLarkContextReadTimeout } from '../agent-tools/context-read-timeout.js';
import type { AgentEvent, Session, TaskRecord, ToolCallData, ToolRiskPolicy } from '@dutydeck/shared';
import { isBackgroundFollowup, RuntimeError, supportsRemoteApproval } from '@dutydeck/shared';
import { isBotSenderType } from '../../bots/card-mentions.js';
import { defaultHighRiskPattern, defaultLarkIdleCompactHours, defaultLarkTraceLimit, larkPermissionMode, type StoredLarkConfig } from '../../bots/config.js';
import { boundLarkCardElements, larkLongTurnNoteId } from '../cards/layout.js';
import { larkFailureText } from '../cards/group-failure.js';
import { larkIdentityPermissionHelp, LarkServiceError } from '../api/client.js';
import { boundLarkTaskEvents, isLarkBackgroundSnapshot, loadLarkTaskEvents, steeringOutcomeText, type SteeringPermissionStatus } from '../cards/task-events.js';
import { hasUnresolvedToolCalls } from '../cards/tool-presentation.js';
import { LARK_LAUNCHER_RECOVERY_NOTE, larkGroupCachedErrorAlerts, isLarkRetryFutileMessage, larkNotDelivered, larkStartFailureReason } from '../cards/alerts.js';
import { renderLarkProcessElements } from '../cards/renderer.js';
import { larkRedispatchCardNote } from './turn-redispatch.js';
import { replayedRecoveryNote } from './recovery-notes.js';
import { protocolModeNote } from '../cards/protocol-hints.js';
import { larkNotice } from '../../bots/notify-tier.js';
import { larkTurnIdentityError, markLarkFirstCardUndelivered, type LarkInboxRecord } from '../inbox/task-inbox.js';
import { larkSessionHistoryBroken, larkSourceId, materializeLarkResources, takeLarkNewSessionNote } from '../session/resolver.js';
import { larkVoiceNote, larkVoiceResource, transcribeLarkVoice } from './voice.js';
import { larkForkReviewExpired } from '../session/fork.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { LarkGroup, LarkTaskState, LarkTask } from './coordinator.js';
import { isLarkWorkflowEvent } from '../workflow/interactions.js';
import { larkAutoApprovalEventPrefix } from '../workflow/permission-policy.js';
import { planTaskOf, planUnsupportedReason } from '../../tasks/plan-mode.js';
import { type LarkCommandPrompt, larkHumanTaskAllowed, sendTaskCard } from './core.js';
import { larkTurnRequest, larkCancelledBeforeSubmit, larkMergedRecalledCardNote, larkRecalledBeforeRun, larkRecalledCardNote } from './turn-request.js';
import { LarkQueuedTurns, readQueueTasks } from './queued-turns.js';
import { LarkAcceptedTurns } from './accepted-turn.js';
import { LarkDispatchFallback } from './dispatch-fallback.js';
import { updateTurnCard, type TurnCardFrame, type TurnCardMetadata } from './turn-update.js';
import { deliverTurnTerminal, type TurnResultState } from './turn-terminal.js';

export { larkTurnRequest, larkTurnRequestKey, larkCancelledBeforeSubmit } from './turn-request.js';

/** 过程卡没有新事件时只为刷新用时重绘，间隔放宽到这么久；有新事件仍按推送间隔刷新。 */
const larkIdleProgressRefreshMs = 10_000;
const longTurnToolCallThreshold = 80;

export interface DispatchDependencies {
  cards: Pick<CoordinatorParts['cards'],
    | 'capabilitiesForTask' | 'observeLiveWaiters' | 'pinLongRunningCard' | 'planAutoVerification'
    | 'refreshResultFeedback' | 'resultActionCapabilities' | 'runAutoVerification' | 'saveCardTask'
    | 'settlePendingVerification' | 'sharedWorkspaceFingerprint' | 'unpinTaskCard' | 'verificationView'>;
  core: Pick<CoordinatorParts['core'],
    | 'authorizeFinalRelay' | 'botTaskAllowed' | 'clearAcknowledgementReaction' | 'confirmationInputAllowed'
    | 'currentAccess' | 'externalGroupDenied' | 'inbox' | 'interactionContext' | 'isInterruptOperatorAllowed' | 'isTaskOperatorAllowed' | 'larkTaskOrigin' | 'prepareConfirmationTitle'
    | 'notifyResultWithheld' | 'withholdNotice' | 'pushTaskError' | 'requesterOnlyReason' | 'requireExecution' | 'resolveAgentName' | 'resolveSessionAgentName'
    | 'boundaryElements' | 'taskDisplayPrompt' | 'taskTitle' | 'workflowObserveOptions' | 'workflows'>;
  intake: Pick<CoordinatorParts['intake'], 'approvalBlock' | 'cancelUndeliveredRetries' | 'changes'>;
  reconcile: Pick<CoordinatorParts['reconcile'],
    | 'blockingTurn' | 'continuableScope' | 'continueCause' | 'quotaResume' | 'relaunchReady' | 'scheduleReconcile' | 'suggestions'>;
  routing: Pick<CoordinatorParts['routing'],
    | 'forkReviewPlan' | 'newSessionHandoff' | 'retireScopeSession' | 'sessionFor' | 'validateNewSession'>;
}

export class LarkCoordinatorDispatch {
  private readonly queuedTurns: LarkQueuedTurns;
  private readonly acceptedTurns: LarkAcceptedTurns;
  private readonly fallback: LarkDispatchFallback;

  constructor(private readonly state: CoordinatorState, private readonly parts: DispatchDependencies) {
    this.queuedTurns = new LarkQueuedTurns(state, parts, {
      currentTurnInterruptDenial: (...args) => this.currentTurnInterruptDenial(...args),
      processCard: (...args) => this.processCard(...args)
    });
    this.acceptedTurns = new LarkAcceptedTurns(state, parts);
    this.fallback = new LarkDispatchFallback(state, parts, {
      currentTurnInterruptDenial: (...args) => this.currentTurnInterruptDenial(...args),
      runTurn: (...args) => this.runTurn(...args),
      readAcceptedTurn: (...args) => this.acceptedTurns.readAcceptedTurn(...args),
      failPendingInbox: (...args) => this.acceptedTurns.failPendingInbox(...args)
    });
  }

  private resourceRetention(task: LarkTask) {
    const root = this.state.workflowOptions.resourceRoot;
    return root ? { root, retain: async (directory: string) => {
      if (task.inbox) await this.parts.core.inbox.update(task.inbox, { resourceDirectories: [...(task.inbox.resourceDirectories ?? []), directory] });
    } } : undefined;
  }

  private readonly processCards = new WeakMap<LarkTask, { turn: number; messageId: string; card: OnlineProcessCard }>();

  private processCard(task: LarkTask, elements = task.lastSuccessfulElements): OnlineProcessCard {
    const turn = task.turn;
    const messageId = task.cardMessageId!;
    const previous = this.processCards.get(task);
    if (previous?.turn === turn && previous.messageId === messageId) return previous.card;
    const card = new OnlineProcessCard({
      service: this.state.service, messageId,
      isCurrent: (): boolean => !this.state.stopped && this.processCards.get(task)?.card === card && task.turn === turn && task.cardMessageId === messageId,
      frozen: task.progressFrozen, unupdatable: task.progressUnupdatable,
      elements: task.event.chatType === 'group' ? larkGroupCachedErrorAlerts(elements) : elements,
      report: async delivery => {
        // The module invokes this only while this card/turn is current; mutations precede awaits.
        if (delivery.elements) task.lastSuccessfulElements = delivery.elements;
        if (delivery.frozen) task.progressFrozen = true;
        if (delivery.unupdatable) task.progressUnupdatable = true;
        if (delivery.repaired) this.state.log.warn({ messageId, state: delivery.state }, '飞书卡片增量被拒绝，已保留上次成功内容并原地修补');
        if (delivery.error) {
          this.state.log.warn({ error: delivery.error, taskId: task.id, messageId }, '在线过程卡更新失败，等待后续更新或对账');
          this.parts.reconcile.scheduleReconcile();
        }
        if (!delivery.delivered && !delivery.frozen) return;
        const mapping = await this.parts.cards.saveCardTask(task, delivery.state ?? task.state);
        if (!mapping.saved) this.parts.reconcile.scheduleReconcile();
      }
    });
    this.processCards.set(task, { turn, messageId, card });
    return card;
  }

  /**
   * 会中断正在执行的那一轮的入口（/cancel、/new、/steer、/queue top|steer、排队卡的插队按钮）与进度卡「中断」同一口径：
   * 只有这一轮的发起人和管理员能动它。被拒时返回说明，放行或没有正在执行的一轮时返回 undefined。
   */
  async currentTurnInterruptDenial(config: StoredLarkConfig, event: LarkMessageEvent, sessionId: string, snapshot?: TaskRecord): Promise<string | undefined> {
    const running = snapshot ?? (this.state.runtime.getTasks ? (await this.state.runtime.getTasks(sessionId)).find(task => task.status === 'running') : undefined);
    if (!running) return undefined;
    // 私聊里只有这一个人能发消息：找不到记录的那一轮也是他发起的。
    const requester = (await this.parts.core.larkTaskOrigin(config, event.chatId, { id: running.id, sessionId }))?.requester
      ?? (event.chatType === 'p2p' ? event.senderOpenId : undefined);
    return await this.parts.core.isInterruptOperatorAllowed(config, event.senderOpenId, event.chatId, sessionId, requester)
      ? undefined : this.parts.core.requesterOnlyReason(config, requester, '中断正在执行的这一轮', true);
  }

  steeringPermissionStatus(sessionId: string, target: { taskId: string; attemptId: string } | undefined, fallbackTarget?: TaskRecord): Promise<SteeringPermissionStatus> {
    return this.queuedTurns.steeringPermissionStatus(sessionId, target, fallbackTarget);
  }

  steerQueuedTurn(...args: Parameters<LarkQueuedTurns['steerQueuedTurn']>) {
    return this.queuedTurns.steerQueuedTurn(...args);
  }

  saveTaskDashboardOrigin(config: StoredLarkConfig, card: { messageId: string }, event: LarkMessageEvent) {
    return this.queuedTurns.saveTaskDashboardOrigin(config, card, event);
  }

  queuedSteerCapabilities(task: LarkTask) {
    return this.queuedTurns.queuedSteerCapabilities(task);
  }

  absorbQueuedTask(task: LarkTask, markdown: string, statusLabel: string, actorId?: string): Promise<boolean> {
    return this.queuedTurns.absorbQueuedTask(task, markdown, statusLabel, actorId);
  }

  rewriteAbsorbedCard(task: LarkTask, markdown: string, statusLabel: string) {
    return this.queuedTurns.rewriteAbsorbedCard(task, markdown, statusLabel);
  }

  /** 原消息已撤回、没有执行的一轮：已有的卡原位改成说明，不另发结果卡。 */
  async closeWithdrawnTurn(task: LarkTask, record = task.inbox) {
    task.state = 'cancelled'; task.retryable = false;
    if (task.inbox?.state === 'received') await this.parts.core.inbox.update(task.inbox, { state: 'failed', reason: 'message_recalled', error: larkRecalledBeforeRun });
    task.sessionId ??= task.inbox?.sessionId;
    task.startedAt ??= Date.now();
    task.finalDeliveredTurn = task.turn;
    if (task.cardMessageId) { task.finalMessageId = task.cardMessageId; task.finalDeliveryState = 'delivered'; }
    else task.finalDeliveryState = 'reaction';
    task.progressFrozen = true;
    await this.queuedTurns.rewriteAbsorbedCard(task, record?.mergeFrom ? larkMergedRecalledCardNote : larkRecalledCardNote, '已撤回');
    await this.parts.core.clearAcknowledgementReaction(task);
    this.state.log.info({ taskId: task.id, chatId: task.event.chatId }, '原消息已撤回，这一轮没有执行');
  }

  resumeMergedInbox(inbox: LarkInboxRecord): Promise<string | undefined> {
    return this.queuedTurns.resumeMergedInbox(inbox);
  }

  /**
   * 当前会话**最近**那一轮，且它确实是失败或被中断。
   *
   * 刻意不是 `reverse().find(failed)`：那会越过最新的 completed/running/queued，
   * 把用户早就放下的旧请求重新跑一遍。语义与内存里的 latestTask 一致——只看最近一轮，
   * 它不可重试就诚实地说没有可重试的任务。
   */
  pickRetryableRuntimeTask(tasks?: TaskRecord[]) {
    const latest = tasks?.at(-1);
    return latest && (latest.status === 'failed' || latest.status === 'interrupted' || latest.status === 'cancelled') ? latest : undefined;
  }

  restoreRetryPrompt(config: StoredLarkConfig, event: LarkMessageEvent, target: { id: string; sessionId: string }): Promise<LarkCommandPrompt | undefined> {
    return this.acceptedTurns.restoreRetryPrompt(config, event, target);
  }

  preparingTurn(task: LarkTask) {
    return this.acceptedTurns.preparingTurn(task);
  }

  cancelPreparingTurns(group: LarkGroup, senderOpenId: string | undefined) {
    return this.acceptedTurns.cancelPreparingTurns(group, senderOpenId);
  }

  readAcceptedTurn(request: TaskRequestV1, taskId?: string) {
    return this.acceptedTurns.readAcceptedTurn(request, taskId);
  }

  failPendingInbox(task: LarkTask, error: string) {
    return this.acceptedTurns.failPendingInbox(task, error);
  }

  validateFallbackRecovery(task: LarkTask, config: StoredLarkConfig, options: LarkLaunchOptions): Promise<LarkLaunchOptions> {
    return this.fallback.validateFallbackRecovery(task, config, options);
  }

  recoverFallbackSession(task: LarkTask, session: Session, reason: string, restored: boolean, quotaCode?: 'claude_api_rate_limit' | 'claude_api_billing_error', failedAttemptId?: string): Promise<boolean> {
    return this.fallback.recoverFallbackSession(task, session, reason, restored, quotaCode, failedAttemptId);
  }

  private readonly turnVerification: TurnVerification = {
    fingerprint: (task, session) => this.parts.cards.sharedWorkspaceFingerprint(task, session),
    plan: (task, before) => this.parts.cards.planAutoVerification(task, before),
    run: (task, plan) => this.parts.cards.runAutoVerification(task, plan),
    inFlight: taskId => this.state.verifyInFlight.has(taskId),
    settle: (appId, taskId) => this.parts.cards.settlePendingVerification(appId, taskId),
    view: (task, config, state, changed) => this.parts.cards.verificationView(task, config, state, changed),
  };

  restoreQuotaHandoff(task: LarkTask) {
    return this.fallback.restoreQuotaHandoff(task);
  }

  async runTurn(task: LarkTask, launcherRecovery = false) {
    if (!await this.parts.core.confirmationInputAllowed(task.inbox)) return;
    if (this.state.stopped) return;
    const resumeTask = task.resumeTask;
    task.resumeTask = undefined;
    const restoring = task.restoring;
    task.restoring = false;
    task.submissionStarted = false;
    task.fallbackNote ??= task.inbox?.fallbackNote;
    task.fallbackAttempted ||= Boolean(task.fallbackNote);
    task.fallbackHasActivity = false;
    task.fallbackResultNote = undefined;
    task.quotaSessionStopped = undefined;
    // 每次 runTurn 递增轮次编号，用于让上一轮的终态回调（finish）识别自己已过期，
    // 避免它在 await getEvents 期间被重试打断后，把 task.state 覆盖回终态。
    task.turn = (task.turn ?? 0) + 1;
    const currentTurn = task.turn;
    let retryHandedOff = false;
    const turnObsolete = () => this.state.stopped || task.turn !== currentTurn || retryHandedOff;
    task.contextReadAbort?.abort(new DOMException('Lark turn was replaced', 'AbortError'));
    task.contextReadAbort = new AbortController();
    // 手动重试另建卡片；启动器失败自动换会话复用原过程卡。
    // 先递增 turn，再清理关联，防止旧轮在途请求覆盖新轮消息归属。
    if (currentTurn > 1 && !restoring) {
      if (!launcherRecovery) task.launcherRecoveryNote = undefined;
      // 重试默认留在原会话；原会话的历史已损坏时解除绑定，由 sessionFor 换新会话。
      const rebind = launcherRecovery || Boolean(task.inbox?.sessionId && await larkSessionHistoryBroken(this.state.runtime, task.inbox.sessionId));
      if (task.inbox && !task.quotaSwitch) await this.parts.core.inbox.update(task.inbox, { state: launcherRecovery && !task.fallbackAttempted ? 'failed' : 'received', turn: currentTurn, cardId: launcherRecovery ? task.cardMessageId : undefined, taskId: undefined, materials: undefined, ...(rebind ? { sessionId: undefined } : {}) });
      if (!launcherRecovery) task.cardMessageId = undefined;
      task.finalMessageId = undefined;
      task.finalAttachmentMessageId = undefined;
      task.finalDeliveredTurn = undefined;
      // 留着会让新一轮在尚未交付时就写出 final_delivery_state: 'reaction'，
      // 而 reconciler 把它当作「已交付」且不要求 final_message_id，对账会永久跳过补发。
      task.finalDeliveryState = undefined;
      task.finalDeliveryFirstFailedAt = undefined;
      task.finalDeliveryError = undefined;
      task.finalElements = undefined;
      task.finalCardInput = undefined;
      task.lastSuccessfulElements = undefined;
      task.runtimeTaskId = undefined;
      if (!launcherRecovery) task.progressUnupdatable = undefined;
      task.progressFrozen = task.progressUnupdatable;
    }
    const { group, event } = task;
    // 静音的话题里不发过程卡；已经有过程卡的那一轮照常更新到结束。
    if (!task.cardMessageId && task.config.silentProgress !== true && await isTopicMuted(this.state.workflowOptions.store, task.config.appId, event)) task.config = { ...task.config, silentProgress: true };
    const { config } = task;
    // 群级呈现覆盖已由 groupManager.resolved() 折算进 config，这里直接读。
    /** 中间进展静默：不新建过程卡、不刷进展帧；提问卡/审批卡与最终结果不受影响。 */
    const silentProgress = config.silentProgress === true;
    // P0-4：仅独立失败/拒绝新消息在开启群 @ 时前置 @ 发起人；排队卡、心跳、私聊永不经过这里。
    const withGroupMention = (markdown: string): string => {
      const mention = larkNotice('failure_receipt', config, event).mention;
      return mention ? `${mention}\n\n${markdown}` : markdown;
    };
    /** 还没发卡时就被 /cancel 取消：不派发，撤掉收到表情；/cancel 的回执已经说明。 */
    const cancelledBeforeCard = async () => {
      if (!task.cancelRequested) return false;
      if (launcherRecovery && !task.quotaSwitch) throw new Error(larkCancelledBeforeSubmit);
      if (task.withdrawn) { await this.closeWithdrawnTurn(task); return true; }
      task.state = 'cancelled'; task.retryable = false;
      await this.failPendingInbox(task, larkCancelledBeforeSubmit);
      if (task.quotaSwitch && task.cardMessageId && !turnObsolete()) {
        await this.processCard(task).rewriteReceipt({ cardKind: 'process', messageId: task.cardMessageId,
          taskId: task.id, taskName: this.parts.core.taskTitle(task), turn: currentTurn, state: 'cancelled', readOnly: true,
          markdown: '原会话已停止，已取消尚未提交给兜底 Agent 的请求。' });
      }
      await this.parts.core.clearAcknowledgementReaction(task);
      this.state.log.info({ taskId: task.id, chatId: event.chatId }, '本轮在提交前已被 /cancel 取消，不再派发');
      return true;
    };
    const supersededOrCancelled = async (session?: Session) =>
      await this.acceptedTurns.supersededTurn(task, session) || await cancelledBeforeCard();
    if (await cancelledBeforeCard()) return;
    // 排队期间群变成不许响应的外部群：不执行，也不在群里说明，私信发起人。已经在执行的接着跑，由终态收口。
    if (!resumeTask && !launcherRecovery && await this.parts.core.externalGroupDenied(config.appId, event.chatId, event.chatType)) {
      task.state = 'failed'; task.retryable = false;
      await this.failPendingInbox(task, externalGroupDeniedReason);
      await this.parts.core.withholdNotice({ appId: config.appId, chatId: event.chatId, chatType: event.chatType, openId: event.senderOpenId, senderType: event.senderType },
        `not_run:${event.messageId}:${currentTurn}`, `任务「${this.parts.core.taskTitle(task)}」没有执行，需要的话请在别的群或私聊里重新发送。`)
        .catch(error => this.state.log.warn({ error, taskId: task.id }, '私信「任务没有执行」失败'));
      await this.parts.core.clearAcknowledgementReaction(task);
      return;
    }
    const beforeTurnSend = () => {
      if (turnObsolete()) throw new LarkServiceError('LARK_WRITE_OBSOLETE', '飞书写入已失去当前轮次归属。', 409);
    };
    const cardContext: TurnCardMetadata = { cardLinks: config.cardLinks, beforeSend: beforeTurnSend, agentName: await this.parts.core.resolveAgentName(config), showAgentName: config.showAgentName === true, permissionMode: larkPermissionMode(config), ...(config.workspace ? { workspace: config.workspace } : {}), ...(config.adhdMode === true && task.id.startsWith('confirmation_') ? { adhdMode: true } : {}) };
    const clearAcknowledgement = () => this.parts.core.clearAcknowledgementReaction(task);
    /** 执行前就失败：结束待办记录、发失败卡、撤掉收到表情。inboxReason 缺省同 taskName。 */
    const failBeforeRun = async (taskName: string, markdown: string, idempotencyKey: string, reason: 'access_denied' | 'context_failed' | 'plan_unsupported' | 'identity_failed' | 'participation_usage_cap' | 'processing_failed', options: { inboxReason?: string; readOnly?: true } = {}) => {
      if (launcherRecovery) throw new Error(taskName);
      task.state = 'failed'; task.retryable = false; task.startedAt = Date.now();
      if (task.inbox) await this.parts.core.inbox.update(task.inbox, { reason, detail: (options.inboxReason ?? taskName).slice(0, 500) });
      await this.failPendingInbox(task, options.inboxReason ?? taskName);
      const card = await sendTaskCard(this.state.service, event, { ...cardContext, state: 'failed', retryable: false, ...(options.readOnly ? { readOnly: true } : {}),
        taskId: task.id, taskName, markdown, idempotencyKey: idempotencyKey.slice(0, 50),
        ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}) }, this.state.log);
      task.cardMessageId = card.messageId;
      await clearAcknowledgement();
    };
    const reviewLineage = task.inbox?.lineage?.review ? task.inbox.lineage : task.matterLineage;
    const review = reviewLineage?.review;
    const rejectReview = async (error: unknown) => {
      this.state.log.warn({ error, taskId: task.id }, '复核派发前未能核实来源与目标');
      if (turnObsolete()) return;
      if (!task.cardMessageId) {
        await failBeforeRun('复核未执行', larkForkReviewExpired, `review_expired_${event.messageId}`, 'access_denied', { inboxReason: larkForkReviewExpired, readOnly: true });
        return;
      }
      task.state = 'failed'; task.retryable = false;
      await this.failPendingInbox(task, larkForkReviewExpired);
      await this.parts.cards.saveCardTask(task).catch(error => this.state.log.warn({ error, taskId: task.id }, '复核未执行状态未能保存'));
      await this.state.service.update({ messageId: task.cardMessageId, taskId: task.id, taskName: '复核未执行', readOnly: true,
        retryable: false, state: 'failed', markdown: larkForkReviewExpired, beforeSend: beforeTurnSend })
        .catch(error => this.state.log.warn({ error, taskId: task.id }, '复核未执行回执未能更新'));
      await clearAcknowledgement();
    };
    const verifyReview = async (session?: Session) => {
      try {
        if (typeof review !== 'object' || !reviewLineage || !task.inbox || review.actorId !== event.senderOpenId) throw new Error(larkForkReviewExpired);
        const selected = await this.parts.routing.forkReviewPlan(config.appId, event, reviewLineage.sessionId, review.scopeId, review.agentId);
        const launch = selected.plan.launchOptions;
        if (selected.proof.revision !== review.revision || selected.proof.sourceTaskId !== review.sourceTaskId
          || selected.permissionMode !== review.permissionMode || larkPermissionMode(config) !== review.permissionMode
          || JSON.stringify(launch) !== JSON.stringify(task.launchOptions)) throw new Error('Confirmed review launch no longer matches current routing');
        if (session) {
          const current = await this.state.runtime.getSession(session.id);
          if (current?.source !== 'lark' || current.sourceId !== larkSourceId(config, event.chatId, event.chatType, task.scopeId)) {
            throw new Error('Review destination topic differs from the confirmed launch');
          }
          if (current.agentId !== launch.agentId || (current.model ?? undefined) !== launch.model
            || (current.reasoningEffort ?? undefined) !== launch.reasoningEffort || current.permissionMode !== review.permissionMode) {
            throw new Error('Review destination settings differ from the confirmed launch');
          }
          if ((current.workspaceMode ?? 'shared') !== launch.workspaceMode || (current.workspaceSourceCwd ?? current.cwd) !== launch.cwd) {
            throw new Error('Review destination workspace differs from the confirmed launch');
          }
        }
        return true;
      } catch (error) { await rejectReview(error); return false; }
    };
    const failContextRead = async (error: unknown, activeSession?: Session) => {
      if (turnObsolete() || await supersededOrCancelled(activeSession)) return;
      this.state.log.warn({ error, chatId: event.chatId, messageId: event.messageId }, '执行前读取飞书上下文失败');
      await failBeforeRun('上下文读取失败', '上下文读取超时或失败，Agent 尚未执行。请稍后重新发送请求。', `context_failed_${task.id}`, 'context_failed',
        { inboxReason: '上下文读取超时或失败', readOnly: true });
    };
    // 用户仅 @ 机器人而未发送文字时，拉取最近聊天记录作为上下文，让 Agent 判断用户意图。
    if (!task.prompt.trim()) {
      try { task.prompt = await withLarkContextReadTimeout(signal => this.fallback.buildEmptyMessageFallback(event, config.appId, signal), '空 @ 上下文读取', undefined, task.contextReadAbort?.signal); }
      catch (error) { await failContextRead(error); return; }
    }
    if (!restoring && !resumeTask && currentTurn === 1) await this.queuedTurns.mergeQueuedPredecessor(task);
    let prompt = task.prompt;
    await this.parts.core.prepareConfirmationTitle(task);
    /** 先出计划的计划轮（请求原文以 /plan 开头）：只调研出计划，以 deny-all 运行，结果卡带计划操作。 */
    const planTask = planTaskOf(prompt);
    let taskTitle = this.parts.core.taskTitle(task, planTask !== undefined ? `计划：${planTask}` : prompt);
    if (task.inbox?.request && task.inbox.request.prompt !== prompt) await this.parts.core.inbox.update(task.inbox, { request: { ...task.inbox.request, prompt } });

    let actorEmails: string[] | undefined;
    const lookupEmails = async (openId: string) => {
      actorEmails ??= await this.state.service.getUserEmails(openId);
      return actorEmails;
    };
    const allowedUsers = config.allowedUsers ?? [];
    const allowedEmails = config.allowedEmails ?? [];
    const highRiskAllowedUsers = config.highRiskAllowedUsers ?? [];
    const highRiskAllowedEmails = config.highRiskAllowedEmails ?? [];
    const highRiskPattern = config.highRiskPattern || defaultHighRiskPattern;
    const riskControlEnabled = config.riskControlMode !== 'off';
    const botSender = isBotSenderType(event.senderType);
    let botAllowed = false;
    if (botSender) {
      try {
        botAllowed = await this.parts.core.botTaskAllowed(config, event);
      } catch (error) {
        await failBeforeRun('Agent 协作身份校验失败', withGroupMention(`**无法验证发起交接的 Agent。**\n\n${larkFailureText(event.chatType, error, '这条消息没有执行。请稍后重新发送；还是不行，请联系管理员。')}`), `fail_peer_${event.messageId}_${currentTurn}`, 'identity_failed');
        return;
      }
    } else if ((!allowedUsers.length && allowedEmails.length) || (riskControlEnabled && !highRiskAllowedUsers.length && highRiskAllowedEmails.length)) {
      try {
        if (!event.senderOpenId) throw new Error('消息事件未包含发送人 open_id');
        if (!(await lookupEmails(event.senderOpenId)).length) throw new LarkServiceError('LARK_SENDER_EMAIL_EMPTY', '飞书没有返回当前发送人的邮箱字段', 409);
      } catch (error) {
        await failBeforeRun('身份解析权限缺失', withGroupMention(larkIdentityPermissionHelp(error, config.appId, event.chatType)), `fail_id_${event.messageId}_${currentTurn}`, 'identity_failed');
        return;
      }
    }
    const senderOpenId = event.senderOpenId ?? '';
    const allowed = botSender ? botAllowed : Boolean(config.managedGroup) || larkHumanTaskAllowed(config, senderOpenId, actorEmails ?? []);
    if (!allowed) {
      await failBeforeRun('访问被拒绝', withGroupMention('**当前账号不在机器人白名单中。**\n\n如需使用，请联系机器人管理员添加你。'), `fail_acl_${event.messageId}_${currentTurn}`, 'access_denied');
      return;
    }
    const approvalId = task.inbox?.workflowRequestId;
    const continuation = approvalId && event.messageId === riskMessageId(approvalId) ? await readRiskApproval(this.state.workflowOptions.store, config.appId, approvalId) : undefined;
    if (approvalId && event.messageId === riskMessageId(approvalId) && (!continuation || !continuation.category && config.riskControlMode !== 'enforced' || !['approved','started'].includes(continuation.status)
      || continuation.status === 'approved' && continuation.expiresAt <= Date.now() || continuation.sessionId !== task.inbox?.sessionId || continuation.actorId !== event.senderOpenId)) return;
    const groupRisk = config.riskControlMode === 'enforced' && event.chatType === 'group' && config.managedGroup
      ? await this.state.groupManager?.authorize(config.appId, event.chatId, event.senderOpenId, 'high_risk.execute', group.sessionId, { taskRequesterOpenId: event.senderOpenId }) : undefined;
    const highRiskAuthorized = groupRisk?.allowed === false ? false : botSender ? false : !riskControlEnabled ? allowed
      : await allowedHighRiskActor({ highRiskAllowedUsers, highRiskAllowedEmails }, event.senderOpenId, lookupEmails, this.state.log);
    const actorEmail = actorEmails?.[0];
    const riskPolicy: ToolRiskPolicy | undefined = config.riskControlMode === 'enforced' ? {
      enabled: true,
      authorized: continuation && !continuation.category ? false : highRiskAuthorized,
      // 类别确认只放行一次内容相同的操作，由确认入口核对；这一轮的高危策略和普通轮次一样。
      ...(continuation && !continuation.category ? { approvalRequestId: continuation.taskId } : {}),
      pattern: highRiskPattern,
      ...(actorEmail ? { actorEmail } : {}),
      reason: '当前飞书发送人不在高危操作允许名单中'
    } : undefined;
    let session: Session;
    try {
      if (this.state.groupManager && event.chatType === 'group') {
        const decision = await this.state.groupManager.authorize(config.appId, event.chatId, event.senderOpenId, 'task.create', group.sessionId);
        if (decision && !decision.allowed) throw new LarkServiceError(decision.code, decision.reason, 403);
      }
      await this.parts.core.requireExecution('session', 'task.create');
      if (riskPolicy) await this.parts.core.requireExecution('high_risk', 'high_risk.execute');
      // 语音消息：所有准入判断通过后才下载和识别；结果随收件记录保存，不保存音频。
      const voice = config.voiceTranscription && !resumeTask ? larkVoiceResource(task) : undefined;
      if (voice) {
        const outcome = await transcribeLarkVoice(this.state, task, voice);
        // 识别期间被 /cancel 或 /new 的请求按取消收口，不再回识别结果。
        if (turnObsolete() || await supersededOrCancelled()) return;
        if ('failure' in outcome) {
          await failBeforeRun('语音消息未执行', withGroupMention(outcome.failure), `voice_${event.messageId}_${currentTurn}`, outcome.reason, { inboxReason: outcome.failure, readOnly: true });
          return;
        }
        prompt = task.prompt = outcome.prompt;
        task.resources = task.resources.filter(resource => resource.key !== voice.key);
        taskTitle = this.parts.core.taskTitle(task, prompt);
        if (task.inbox?.request) await this.parts.core.inbox.update(task.inbox, { request: { ...task.inbox.request, prompt, resources: task.resources } });
      }
      // 附件下载与身份解析都可能很慢，期间用户可能已经 /new。此刻建会话等于把旧请求
      // 送进一个用户已经宣布结束的上下文，还会顺带创建一条新会话污染新上下文。
      if (await supersededOrCancelled() || !await this.parts.core.confirmationInputAllowed(task.inbox)) return;
      if (review && !resumeTask && !task.inbox?.sessionId && (!await verifyReview() || turnObsolete())) return;
      session = resumeTask ? (await this.state.runtime.getSession(resumeTask.sessionId))! : task.inbox?.sessionId ? (await this.state.runtime.getSession(task.inbox.sessionId))! : await this.parts.routing.sessionFor(group, config, event.chatId, event.chatType, task.scopeId, task.launchOptions,
        task.launchOptions && restoring && !review ? async () => (task.launchOptions = task.launchOptions!.automaticFallback
          ? await this.validateFallbackRecovery(task, config, task.launchOptions!) : await this.parts.routing.validateNewSession(config, event, task.launchOptions!)) : undefined,
        Boolean(task.inbox && !restoring && !launcherRecovery && !review && !continuation && planTask === undefined));
      if (!session) throw new LarkServiceError('LARK_SESSION_MISSING', '原任务会话已不存在，请重新发送目标。', 409);
      const lineage = task.matterLineage ?? task.inbox?.lineage ?? (await this.parts.core.inbox.lookup(config.appId, event.messageId))?.lineage;
      const sourceSessionId = lineage?.sessionId ?? task.inbox?.fallbackFromSessionId ?? task.inbox?.mergeFrom?.sessionId;
      await this.state.runtime.trackMatterSession?.(session.id, { ...(sourceSessionId ? { sourceSessionId } : {}), relation: lineage?.relation ?? (task.inbox?.fallbackFromSessionId ? 'agent_switch' : 'handoff'), title: task.prompt,
        originAppId: config.appId, originChatId: event.chatId, originMessageId: event.messageId });

      cardContext.agentName = await this.parts.core.resolveAgentName(config, session.agentId);
      // 建会话本身也可能卡住（runtime.start 未返回）。回来后再确认一次，
      // 并把这条会话交给 /new 收走，不留下一个游离的新上下文。
      if (await supersededOrCancelled(session)) return;
    }
    catch (error) {
      // Keep the durable inbox pending for the next daemon; lifecycle shutdown
      // is not an Agent startup failure.
      if (error instanceof RuntimeError && error.code === 'RUNTIME_SHUTTING_DOWN') return;
      if (launcherRecovery) throw error;
      if (event.chatType === 'group' && error instanceof LarkServiceError && error.code === 'admin_required') {
        const markdown = withGroupMention('**请求未执行**\n\n只有机器人所有者或有权管理本群的管理员才能修改会话启动选项。');
        await failBeforeRun(taskTitle, markdown, `fail_acl_${event.messageId}_${currentTurn}`, 'access_denied', { inboxReason: error.message });
        return;
      }
      task.state = 'failed'; task.startedAt = Date.now();
      const knownReason = error instanceof RuntimeError && (
        error.code === 'AGENT_NOT_FOUND' ? '配置的 Agent 不存在' :
        (error.code === 'WORKSPACE_NOT_FOUND' || error.code === 'WORKSPACE_UNAVAILABLE') ? '工作目录不可用' :
        error.code === 'DRIVER_CONFIGURATION_UNKNOWN' ? 'Agent 启动配置无法识别' :
        undefined
      );
      if (knownReason) {
        task.retryable = false;
        await this.failPendingInbox(task, knownReason);
        const markdown = withGroupMention(`**${knownReason}**\n\n这条消息没有执行。请联系部署者在 Web 上修改配置。`);
        const card = await sendTaskCard(this.state.service, event, { ...cardContext, state: 'failed', retryable: false, turn: currentTurn, taskId: task.id, taskName: taskTitle, markdown, idempotencyKey: `fail_cfg_${event.messageId}_${currentTurn}`.slice(0, 50), ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}) }, this.state.log);
        task.cardMessageId = card.messageId;
        await clearAcknowledgement();
        return;
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      await this.failPendingInbox(task, rawMessage);
      this.state.log.warn({ error, messageId: event.messageId }, 'Agent 启动失败');
      const known = larkStartFailureReason(rawMessage);
      if (isLarkRetryFutileMessage(rawMessage)) task.retryable = false;
      const detail = known ?? (event.chatType === 'group' ? '这条消息没有执行，可以直接重试；还是不行，请联系管理员。'
        : `这条消息没有执行，可以直接重试。错误详情：\n${redactTraceText(rawMessage).slice(0, 500)}`);
      const markdown = withGroupMention(`**Agent 启动失败**\n\n${detail}`);
      const card = await sendTaskCard(this.state.service, event, { ...cardContext, state: 'failed', ...(task.retryable === false ? { retryable: false } : {}), turn: currentTurn, taskId: task.id, taskName: taskTitle, markdown, idempotencyKey: `fail_start_${event.messageId}_${currentTurn}`.slice(0, 50), ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}) }, this.state.log);
      task.cardMessageId = card.messageId;
      await clearAcknowledgement();
      return;
    }
    const request = task.inbox ? larkTurnRequest(session.id, config.appId, event, currentTurn, prompt, task.inbox) : undefined;
    let accepted: ReturnType<typeof this.readAcceptedTurn> | undefined;
    if (request) {
      for (let attempt = 1; ; attempt++) {
        try { accepted = this.readAcceptedTurn(request); break; }
        catch (error) {
          this.state.log.warn({ error, requestKey: request.key, attempt }, '执行记录暂时无法核验，保留入站记录');
          if (resumeTask) throw error; // The accepted-card reconciler already schedules its own retries.
          if (attempt === 3) {
            if (!await this.parts.core.inbox.release(task.inbox!)) return;
            if (this.state.tasks.get(task.id) === task) {
              this.state.tasks.delete(task.id);
              this.state.handledMessages.delete(task.id);
            }
            await clearAcknowledgement();
            await sendTaskCard(this.state.service, event, { ...cardContext, state: 'reconcile_required', taskName: taskTitle,
              readOnly: true, markdown: '请求结果未知', idempotencyKey: `acceptance_read_${event.messageId}_${currentTurn}`.slice(0, 50) }, this.state.log)
              .catch(noticeError => this.state.log.warn({ error: noticeError, requestKey: request.key }, '入站认领已交还，核对提示未送达'));
            return;
          }
          await sleep(250 * attempt);
          if (turnObsolete() || await supersededOrCancelled(session)) return;
        }
      }
    }
    if (accepted?.mismatch) {
      const error = larkTurnIdentityError;
      this.state.log.warn({ appId: config.appId, messageId: event.messageId, turn: currentTurn, taskId: accepted.task?.id, mismatch: accepted.mismatch }, error);
      task.state = 'failed';
      task.retryable = false;
      await this.parts.core.inbox.update(task.inbox!, { state: 'failed', error });
      if (task.cardMessageId) await this.state.service.update({ ...cardContext, messageId: task.cardMessageId, taskId: task.id, taskName: taskTitle,
        turn: currentTurn, cardKind: 'process', state: 'failed', readOnly: true, retryable: false, markdown: error });
      await clearAcknowledgement();
      return;
    }
    // A1：Agent 已知不可用（没登录、凭据失效）时不开新一轮，直接在话题里说清楚怎么修。
    // 每次有新消息（用户重发）都先跑一次不调模型的状态命令复查，修好了就照常执行。
    const reliability = this.state.runtime;
    const previous = accepted?.task ?? resumeTask;
    // 账本里没有这一轮：重启前确实没有提交过，从这里起可以按「还没提交」取消或撤回。
    if (request && !previous) {
      task.recovered = undefined;
      if (task.withdrawn) task.cancelRequested = true;
      if (await cancelledBeforeCard()) return;
    }
    if (review && !previous && task.inbox?.sessionId && !await verifyReview(session)) return;
    const unavailable = !previous && reliability.getAgentAvailability?.(session.agentId)
      ? await reliability.checkAgentAvailability?.(session.agentId).catch(() => reliability.getAgentAvailability?.(session!.agentId)) : undefined;
    if (unavailable) {
      if (await this.recoverFallbackSession(task, session, unavailable.reason, restoring || Boolean(resumeTask))) return;
      if (launcherRecovery) throw new Error(unavailable.reason);
      task.state = 'failed'; task.retryable = false; task.startedAt = Date.now();
      await this.failPendingInbox(task, unavailable.reason);
      const diagnostic = event.chatType === 'group'
        ? { reason: 'Agent 的登录失效了，这条消息没有执行', remedy: '请联系管理员重新登录' }
        : task.fallbackNote ? { ...unavailable, reason: `${unavailable.reason}。${task.fallbackNote}` } : unavailable;
      await this.state.service.replyText({ beforeSend: beforeTurnSend, messageId: larkMessageAnchor(event), ...(event.threadId?.trim() ? { replyInThread: true } : {}),
        text: larkAgentUnavailableText(config.name?.trim() || 'Dutydeck', diagnostic), idempotencyKey: `unavailable_${event.messageId}_${currentTurn}`.slice(0, 50) });
      await clearAcknowledgement();
      return;
    }
    if (!previous && planTask !== undefined) {
      // 拦不住写操作的 Agent 明确拒绝，绝不退回直接执行。
      const reason = planUnsupportedReason(session, (await this.state.runtime.listAgents?.())?.find(item => item.id === session.agentId) as Parameters<typeof planUnsupportedReason>[1]);
      if (reason) {
        await failBeforeRun('无法先出计划', withGroupMention(reason), `plan_unsupported_${event.messageId}_${currentTurn}`, 'plan_unsupported', { inboxReason: '当前 Agent 不支持先出计划', readOnly: true });
        return;
      }
    }
    task.sessionId = session.id;
    task.newSessionNote = task.fallbackNote ?? takeLarkNewSessionNote(session);
    if (session.agentId === config.fallbackAgentId && task.newSessionNote) task.fallbackNote ??= task.newSessionNote;
    if (task.inbox && task.fallbackNote && task.inbox.fallbackNote !== task.fallbackNote) await this.parts.core.inbox.update(task.inbox, { fallbackNote: task.fallbackNote });
    if (task.fallbackNote) task.newSessionNote = larkFallbackNoteForChat(task.fallbackNote, event.chatType);
    const legacyUpgradeNote = task.group.legacyUpgradeSessionId === session.id
      ? '这是升级后创建的新上下文；旧会话历史仍可查看，但原上下文未自动恢复。'
      : undefined;
    if (legacyUpgradeNote) task.group.legacyUpgradeSessionId = undefined;
    // P0-7：ask 模式下 pty/pty-cli 任务的工具确认只能在电脑前响应，首卡、排队卡与每帧心跳都如实标注；
    // Claude 家族终端模式经权限 hook 在飞书审批，不标注。
    const sessionAgent = session.protocol === 'pty-cli' ? (await this.state.runtime.listAgents?.())?.find(item => item.id === session.agentId) : undefined;
    const protocolNote = protocolModeNote(session.protocol, larkPermissionMode(config),
      session.protocol === 'pty-cli' && supportsRemoteApproval({ id: session.agentId, adapterId: sessionAgent?.adapterId, protocol: 'pty-cli' }));
    // S3：未知命令近似提示只追加到卡面，绝不进入 prompt（materialPrompt 保持原文）。
    // S8：replayed 置位后排队 PATCH 也带恢复注记；心跳帧的同名元素在 update() 内另拼。
    // 任务卡住时不写重启注记：它承诺「将继续跟踪执行进度」，卡住的任务没有进度可跟踪。
    const withCardNotes = (markdown: string, blocked = false): string =>
      [larkVoiceNote(task), markdown, legacyUpgradeNote, protocolNote, task.replayedNote && !blocked ? replayedRecoveryNote() : undefined,
        task.redispatch ? larkRedispatchCardNote(task.redispatch) : undefined, task.changeNote, task.steerNote,
        task.launcherRecoveryNote ? LARK_LAUNCHER_RECOVERY_NOTE : task.newSessionNote,
        task.quoteFailureNote,
        task.commandSuggestion ? `${task.commandSuggestion} 原文仍会作为普通请求执行。` : undefined]
        .filter((part): part is string => Boolean(part)).join('\n\n');
    cardContext.workspace = session.cwd;
    await this.state.groupManager?.recordRun(session, config, event, task.scopeId);
    let materialPrompt = task.retryMaterialPrompt ?? prompt;
    let materialParts: PromptPart[] | undefined;
    let contextCommit: (() => Promise<void>) | undefined;
    if (!resumeTask && (!previous || task.inbox?.materials)) {
      const contextKey = `lark.context.${config.appId}.${session.id}`;
      let snapshot = task.inbox?.materials;
      if (!snapshot) {
        const raw = await this.state.workflowOptions.store.get(contextKey);
        const previous = raw ? JSON.parse(raw) : {};
        if (task.retryMaterialPrompt) snapshot = { prompt: task.retryMaterialPrompt, ...previous, contextBefore: raw };
        else {
          let context: Awaited<ReturnType<typeof collectLarkTaskContext>>;
          try {
            context = await withLarkContextReadTimeout(signal => collectLarkTaskContext({ event, prompt: planTask ?? prompt, resources: task.resources, service: this.state.service, selfAppId: config.appId, inboxStore: this.state.workflowOptions.store, ...previous, signal }), '话题上下文读取', undefined, task.contextReadAbort?.signal);
          } catch (error) { await failContextRead(error, session); return; }
          if (turnObsolete() || await supersededOrCancelled(session)) return;
          materialPrompt = context.agentPrompt;
          task.quoteFailureNote = context.quoteFailureNote;
          try {
            for (const sourceId of new Set(context.resources.map(resource => resource.sourceMessageId))) {
              materialPrompt = await materializeLarkResources(sourceId, materialPrompt, context.resources.filter(resource => resource.sourceMessageId === sourceId), this.state.service, task.contextReadAbort?.signal, this.resourceRetention(task));
            }
          } catch (error) { await failContextRead(error, session); return; }
          if (turnObsolete() || await supersededOrCancelled(session)) return;
          // 附件说明接在原文后面，作为宿主文字单独成段；引用仍各自标着资料。
          const attachments = materialPrompt.startsWith(context.agentPrompt) ? materialPrompt.slice(context.agentPrompt.length) : undefined;
          const promptParts: PromptPart[] | undefined = attachments ? [...context.promptParts, { kind: 'dynamic_context', trustScope: 'host', content: attachments }]
            : attachments === '' ? context.promptParts : undefined;
          snapshot = { prompt: materialPrompt, ...(promptParts ? { promptParts } : {}), cursor: context.cursor, readMessageIds: context.readMessageIds, contextBefore: raw };
        }
        if (task.inbox) await this.parts.core.inbox.update(task.inbox, { sessionId: session.id, materials: snapshot });
      }
      materialPrompt = snapshot!.prompt;
      materialParts = snapshot!.promptParts;
      const acceptedSnapshot = snapshot!;
      contextCommit = async () => {
        const next = JSON.stringify({ cursor: acceptedSnapshot.cursor, readMessageIds: acceptedSnapshot.readMessageIds });
        // A replay may arrive after a later accepted turn. Never roll its cursor back.
        if (await this.state.workflowOptions.store.get(contextKey) === next) return;
        await this.state.workflowOptions.store.compareAndSet!(contextKey, acceptedSnapshot.contextBefore, next);
      };
    }
    task.retryMaterialPrompt = materialPrompt;
    const initialState = resumeTask?.status === 'running' ? 'running' : 'queued';
    task.state = initialState;
    const retry = resumeTask && this.state.runtime.getTaskManualRetry?.(session.id, resumeTask.id);
    task.events = resumeTask
      ? await loadLarkTaskEvents(this.state.runtime, session.id, resumeTask.id, Math.max((config.traceLimit ?? defaultLarkTraceLimit) * 30, 500), retry && (resumeTask.currentAttemptId ?? retry.attemptId))
      : [];
    if (!resumeTask) task.startedAt = Date.now();
    task.interruptRequested = false;
    const contributors = createTurnContributors({
      task, config, event, session, botSender, currentTurn, reattaching: Boolean(previous), materialPrompt, materialParts,
      alarmAccess: { service: this.state.service, currentAccess: this.parts.core.currentAccess.bind(this.parts.core) },
      verification: this.turnVerification, cardMappings: this.state.cardMappings, options: this.state.workflowOptions, log: this.state.log,
    });
    await contributors.beforeCard(cardContext);
    // An accepted task keeps its original card and mapping while reattaching.
    if (await cancelledBeforeCard()) return;
    if (!resumeTask || !task.cardMessageId && !silentProgress) {
      const initialElements = boundLarkCardElements(renderLarkProcessElements([], config));
      const initialMarkdown = withCardNotes(initialState === 'queued' ? '任务已接收，正在准备执行…' : '正在思考中…');
      // 首张卡也必须带本轮 turn：它的按钮回调把 turn 写进 value，缺省会渲染成 "0"，
      // 而本轮 turn 从 1 起算——回调随后会被轮次校验当成上一轮的点击拒掉，
      // 直到某次心跳重绘才恢复。UI 不变，只是把回调绑到正确的轮次上。
      // 「正在思考中…」这张卡本身就是一条中间进展消息：静默时既不新建、也不刷已有的那张
      // （重放到一半才打开开关的旧卡仍会在终态被冻结，不会永远停在执行中）。
      // 首卡没送达时 Agent 还没接到任务：打上标记，入站侧保留入站记录，稍后重试整条处理。
      if (silentProgress) {
        this.state.log.info({ taskId: task.id, chatId: event.chatId }, '中间进展静默：本轮不发执行过程卡');
      } else if (await this.parts.core.externalGroupDenied(config.appId, event.chatId, event.chatType)) {
        this.state.log.info({ taskId: task.id, chatId: event.chatId }, '群现在是外部群，本轮不发执行过程卡');
      } else if (task.cardMessageId) {
        const outcome = await this.processCard(task, initialElements).update({ ...cardContext, cardKind: 'process', messageId: task.cardMessageId, permissionMode: larkPermissionMode(config), state: initialState, statusLabel: initialState === 'queued' ? '已接收' : undefined, taskId: task.id, taskName: taskTitle, markdown: initialMarkdown, sessionId: task.sessionId, turn: currentTurn, ...(task.inbox ? { idempotencyKey: `task_${event.messageId}_${currentTurn}`.slice(0, 50) } : {}), ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}), ...(this.state.workflowOptions.loginLinks ? { detailLogin: true } : {}) });
        if (!outcome.delivered) {
          if (turnObsolete()) return;
          markLarkFirstCardUndelivered(outcome.error ?? new Error('过程卡未送达'));
        }
      } else {
        const card = await sendTaskCard(this.state.service, event, { ...cardContext, cardKind: 'process', ...(task.inbox ? { idempotencyKey: `task_${event.messageId}_${currentTurn}`.slice(0, 50) } : {}), state: initialState, statusLabel: initialState === 'queued' ? '已接收' : undefined, readOnly: initialState === 'queued', taskId: task.id, taskName: taskTitle, markdown: initialMarkdown, sessionId: task.sessionId, turn: currentTurn, ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}), ...(this.state.workflowOptions.loginLinks ? { detailLogin: true } : {}) }, this.state.log).catch(markLarkFirstCardUndelivered);
        if (turnObsolete()) return;
        task.cardMessageId = card.messageId;
      }
      if (turnObsolete()) return;
      task.lastSuccessfulElements = initialElements;
      await this.parts.cards.saveCardTask(task);
      if (task.inbox) await this.parts.core.inbox.update(task.inbox, { sessionId: session.id, cardId: task.cardMessageId, turn: currentTurn });
      if (!silentProgress) await clearAcknowledgement();
    }

    // 心跳据此判断上一帧送达之后会话里有没有新事件：流式文本并进上一条时条数不变，所以另记一个计数；
    // 同会话其他请求的事件也算，卡上的排队摘要跟着它们变。
    const frame: TurnCardFrame = { heartbeatActive: false, eventRevision: 0, renderedAt: 0 };
    // 过程记录是滑动窗口。按运行时的调用 ID 去重，达到阈值后只保留提示状态。
    const toolCallIds = new Set<string>();
    const recordToolCall = (item: AgentEvent) => {
      if (silentProgress || frame.longTurnToolCallCount || item.type !== 'tool_call' || isBackgroundFollowup(item)) return false;
      const id = (item.data as ToolCallData | undefined)?.id;
      if (!id) return false;
      toolCallIds.add(id);
      if (toolCallIds.size < longTurnToolCallThreshold) return false;
      frame.longTurnToolCallCount = toolCallIds.size;
      toolCallIds.clear();
      return true;
    };
    if (resumeTask && !silentProgress) {
      if (task.lastSuccessfulElements?.some(element => element.element_id === larkLongTurnNoteId)) {
        frame.longTurnToolCallCount = longTurnToolCallThreshold;
      } else {
        for (const item of task.events) if (item.taskId === resumeTask.id && recordToolCall(item)) break;
      }
    }
    const processCard = task.cardMessageId ? this.processCard(task) : undefined;
    const presentation = { coordinator: this.state, parts: this.parts, task, session, config, event, currentTurn, taskTitle, cardContext, turnObsolete };
    const updateInput = { ...presentation, queuedTurns: this.queuedTurns, silentProgress, protocolNote, processCard, frame };
    const update = (state: Exclude<LarkTaskState, 'interrupting'>, terminalPlan?: ReturnType<typeof planTerminalDelivery>) =>
      updateTurnCard(updateInput, state, terminalPlan);
    const delivery: TurnResultState = { retryAttemptId: retry?.attemptId };
    const terminalInput = { ...presentation, contributors, planTask, restored: Boolean(restoring || resumeTask), update, clearAcknowledgement, delivery,
      fallback: {
        recoverFallbackSession: (...args: Parameters<LarkCoordinatorDispatch['recoverFallbackSession']>) => this.recoverFallbackSession(...args),
        recoverLauncherSession: (...args: Parameters<LarkDispatchFallback['recoverLauncherSession']>) => this.fallback.recoverLauncherSession(...args)
      }
    };
    const deliverTerminal = (state: 'completed' | 'failed' | 'interrupted' | 'cancelled', completed = false) =>
      deliverTurnTerminal(terminalInput, state, completed);

    const closeSupersededPreparedTurn = async () => {
      if (task.epoch === (group.epoch ?? 0)) return false;
      this.parts.core.pushTaskError(task, `这条请求没有执行：${this.acceptedTurns.supersededReason(task)}。请在新会话中重新发送。`);
      task.state = 'interrupted'; task.retryable = false;
      await this.failPendingInbox(task, '请求在执行前被 /new 作废');
      await deliverTerminal('interrupted', false);
      return true;
    };
    /** 过程卡发出之后、提交之前被 /cancel 取消：与作废同样收口，卡上写明没有执行。 */
    const closeCancelledPreparedTurn = async () => {
      if (!task.cancelRequested) return false;
      if (task.withdrawn) { await this.closeWithdrawnTurn(task); return true; }
      this.parts.core.pushTaskError(task, '这条请求没有执行：执行前收到了 /cancel。需要时请重新发送。');
      task.state = 'cancelled'; task.retryable = false;
      await this.failPendingInbox(task, larkCancelledBeforeSubmit);
      await deliverTerminal('cancelled', false);
      return true;
    };
    const closePreparedTurn = async () => await closeSupersededPreparedTurn() || await closeCancelledPreparedTurn();

    const scheduleHeartbeat = () => {
      if (!frame.heartbeatActive || frame.timer) return;
      frame.timer = setTimeout(() => {
        frame.timer = undefined;
        if (!this.state.stopped && task.turn === currentTurn) {
          void this.parts.cards.observeLiveWaiters(task).catch(error => this.state.log.warn({ error, taskId: task.id }, '待处理问题卡暂未送达，将随心跳重试'));
          // 跑够长才置顶：短任务不该改写群成员的会话列表。失败已在管理器内兜底。
          void this.parts.cards.pinLongRunningCard(task);
        }
        if (frame.renderedRevision === frame.eventRevision && Date.now() - frame.renderedAt < larkIdleProgressRefreshMs) { scheduleHeartbeat(); return; }
        void update('running').finally(scheduleHeartbeat);
      }, config.pushIntervalMs);
    };
    task.requestUpdate = async (state, completed) => {
      if (state === 'completed' || state === 'failed' || state === 'interrupted' || state === 'cancelled') return deliverTerminal(state, completed);
      await update(state);
    };
    try {
      await contributors.readContext();
    } catch (error) {
      if (turnObsolete() || await closePreparedTurn()) return;
      this.state.log.warn({ error, chatId: event.chatId, messageId: event.messageId }, '执行前读取群上下文失败');
      if (!previous) {
        this.parts.core.pushTaskError(task, '上下文读取超时或失败，Agent 尚未执行。请稍后重新发送请求。');
        task.state = 'failed'; task.retryable = false;
        await this.failPendingInbox(task, '上下文读取超时或失败');
        await deliverTerminal('failed', false);
        await clearAcknowledgement();
        return;
      }
    }
    if (turnObsolete() || await closePreparedTurn()) return;
    await contributors.preparePrompt();
    const resultImages = planTask === undefined && await this.state.workflowOptions.resultImages?.permitted(config, session, session.permissionMode, () => riskPolicy);
    const { agentPrompt, promptParts } = await composeLarkDispatchPrompt({
      session, config, event, ...contributors.prompt,
      silentProgress, ...(resultImages ? { resultImages } : {}), approvedContinuation: Boolean(continuation), highRiskPattern: riskControlEnabled && !highRiskAuthorized && !continuation ? highRiskPattern : undefined,
      redispatch: task.redispatch, plan: planTask !== undefined, materialPrompt, materialParts
    });

    if (turnObsolete() || await closePreparedTurn()) return;

    const appendEvent = (agentEvent: AgentEvent) => {
      // A background task's later answer belongs to no turn, so the live card never shows it.
      if (isBackgroundFollowup(agentEvent)) return;
      if (larkFallbackHasActivity(agentEvent)) task.fallbackHasActivity = true;
      const previous = task.events.at(-1);
      const data = agentEvent.data as any;
      const previousData = previous?.data as any;
      if (agentEvent.type === 'text' && previous?.type === 'text'
        && (data?.role ?? 'assistant') === (previousData?.role ?? 'assistant')) {
        task.events[task.events.length - 1] = { ...previous, data: { ...previousData, text: `${previousData?.text ?? ''}${data?.text ?? ''}` } };
      } else task.events.push(agentEvent);
      // Bound activity history after merging streamed text, so a long answer
      // also stays complete for runtimes without durable event retrieval.
      const maxBufferedEvents = Math.max((config.traceLimit ?? defaultLarkTraceLimit) * 20, 200);
      task.events = boundLarkTaskEvents(task.events, maxBufferedEvents);
    };

    task.state = 'queued';
    let runtimeTaskId: string | undefined;
    let active = false;
    let activeAttemptId = [...task.events].reverse().find(event => event.attemptId)?.attemptId;
    let settling = false;
    let settled = false;
    let buffered: AgentEvent[] = [];
    let unsubscribe = () => {};
    const cleanup = () => {
      this.state.turnCleanups.delete(cleanup);
      frame.heartbeatActive = false;
      if (frame.timer) clearTimeout(frame.timer);
      unsubscribe();
      // 只清自己那一轮的句柄。旧轮次的 cleanup 可能在重试开跑之后才执行
      // （deliverTerminal 的 await 刚回来），此时 requestUpdate 已经属于新一轮，
      // 清掉会让新一轮的刷新/取消变成「任务已结束」——与非 dispatch 分支的 finally 同规则。
      if (task.turn === currentTurn) task.requestUpdate = undefined;
    };
    this.state.turnCleanups.add(cleanup);
    const finish = (state: 'completed' | 'failed' | 'interrupted' | 'cancelled', attemptId?: string) => {
      if (settling || settled) return;
      settling = true;
      active = false;
      void contributors.settling(state);
      frame.heartbeatActive = false;
      void (async () => {
        let reloaded: { events: AgentEvent[]; count: number } | undefined;
        if (runtimeTaskId) {
          try {
            const recentLimit = Math.max((config.traceLimit ?? defaultLarkTraceLimit) * 30, 500);
            const persistedEvents = await loadLarkTaskEvents(this.state.runtime, session.id, runtimeTaskId, recentLimit, retry && (attemptId ?? retry.attemptId));
            // 读事件期间用户可能已经重试；旧轮次不得改写新一轮的事件缓冲。
            if (turnObsolete()) return;
            // 自动批准（本会话允许、工作区规则）的标注只在内存里，重读的执行记录里没有，接回去。
            task.events = [...persistedEvents, ...task.events.filter(item => item.id.startsWith(larkAutoApprovalEventPrefix))];
            reloaded = { events: task.events, count: persistedEvents.length };
          } catch (error) {
            this.state.log.warn({ error, taskId: task.id, runtimeTaskId }, '读取任务最终事件失败，使用已接收事件生成终态卡片');
          }
        }
        // 若轮次已变（用户点击了重试并启动了新一轮），本轮终态回调不得覆盖新状态。
        if (turnObsolete()) return;
        const recoveredOutput = state === 'completed' && runtimeTaskId
          ? await verifiedLarkRecoveryOutput(this.state.runtime, session.id, runtimeTaskId, task.events) : undefined;
        if (turnObsolete()) return;
        delivery.verifiedOutput = recoveredOutput;
        const resolvedState = state === 'completed' && !delivery.verifiedOutput && hasUnresolvedToolCalls(task.events) ? 'failed' : state;
        if (resolvedState !== state) this.state.log.warn({ taskId: task.id, runtimeTaskId }, '任务已结束但仍有工具未返回结果，按失败终态处理');
        settled = true;
        active = false;
        task.state = resolvedState;
        if (runtimeTaskId) await this.parts.core.workflows.expireTask(config.appId, runtimeTaskId);
        // 撤回的请求轮到时由账本取消：卡片按撤回收口，不发「已取消」结果卡。
        if (resolvedState === 'cancelled' && (task.withdrawn || task.inbox && await this.parts.core.inbox.withdrawnAt(task.inbox))) {
          task.withdrawn = true; cleanup(); this.parts.intake.changes.settleLater(task); return;
        }
        await contributors.planDelivery(resolvedState);
        await deliverTerminal(resolvedState, resolvedState === 'completed').finally(cleanup);
        // The receipt and frozen card keep their own content. Release only the
        // persisted prefix, leaving in-memory approvals and any late additions.
        if (reloaded?.count && task.events === reloaded.events && resolvedState === 'completed' && !turnObsolete() && task.state === 'completed'
          && task.sessionId === session.id && task.runtimeTaskId === runtimeTaskId && task.finalDeliveredTurn === currentTurn
          && (!task.cardMessageId || task.progressFrozen)
          && (task.finalDeliveryState === 'reaction' || task.finalDeliveryState === 'delivered' && task.finalMessageId)) {
          task.events = task.events.slice(reloaded.count);
        }
        contributors.afterDelivery(resolvedState, runtimeTaskId);
        if (runtimeTaskId) await this.parts.reconcile.suggestions.taskEnded(config, runtimeTaskId);
      })().catch(error => this.state.log.error({ error, taskId: task.id, runtimeTaskId }, '生成飞书任务终态失败'));
    };
    const receive = (agentEvent: AgentEvent) => {
      // 旧订阅可能在重试之后才送来事件（unsubscribe 发生在 cleanup，而 cleanup 排在
      // 终态交付之后）。这些事件属于上一轮，既不能推进新一轮状态，也不能混进它的缓冲。
      if (turnObsolete() || !runtimeTaskId) return;
      if (agentEvent.taskId && agentEvent.taskId !== runtimeTaskId) return;
      if (agentEvent.type === 'task') {
        const record = (agentEvent.data as any)?.task;
        if (!record || record.id !== runtimeTaskId) return;
        // Web/提醒卡重跑会复用 runtimeTaskId 和飞书轮次。先让对账切换投递归属，
        // 旧订阅不再读取或投递新执行的结果。
        const nextRetry = record.status === 'queued' || task.state === 'reconcile_required'
          ? this.state.runtime.getTaskManualRetry?.(session.id, runtimeTaskId) : undefined;
        if (nextRetry && nextRetry.attemptId !== retry?.attemptId) {
          retryHandedOff = true;
          cleanup();
          this.processCards.delete(task);
          if (this.state.tasks.get(task.id) === task) this.state.tasks.delete(task.id);
          void clearAcknowledgement();
          void this.parts.cards.unpinTaskCard(task);
          this.parts.reconcile.scheduleReconcile();
          return;
        }
        if (settling || settled) return;
        if (record.status === 'running') {
          if (agentEvent.attemptId && activeAttemptId !== agentEvent.attemptId) {
            activeAttemptId = agentEvent.attemptId;
            task.events = task.events.filter(event => !isLarkBackgroundSnapshot(event) || event.attemptId === activeAttemptId);
          }
          active = true;
          frame.heartbeatActive = true;
          // runtime 每次修订运行中的任务都会再发一次 running，最后一次紧挨着完成；只在出队时起算用时。
          if (!resumeTask && task.state === 'queued') task.startedAt = Date.now();
          task.state = 'running';
          void update('running').finally(scheduleHeartbeat);
        } else if (record.status === 'reconcile_required' || record.status === 'legacy_unresolved') {
          // 同一轮再次报需要核对（多是已收口为结果未知）：卡片交给对账，不盖掉「已在原对话继续」「已放弃」这类收尾。
          if (task.state === record.status) { this.parts.reconcile.scheduleReconcile(); return; }
          active = false;
          frame.heartbeatActive = false;
          task.state = record.status;
          void update(record.status)
            .then(() => { if (!turnObsolete()) return this.parts.cards.saveCardTask(task, record.status); })
            .catch(error => this.state.log.warn({ error, taskId: task.id, status: record.status }, '更新需要核对状态卡片失败'))
            .finally(() => this.parts.reconcile.scheduleReconcile());
        } else if (record.status === 'queued' && task.state === 'reconcile_required') {
          // 插话没送进去，退回排队。
          task.state = 'queued';
          void update('queued').then(() => { if (!turnObsolete()) return this.parts.cards.saveCardTask(task, task.state); })
            .catch(error => this.state.log.warn({ error, taskId: task.id }, '插话退回排队后更新卡片失败'));
        } else if (record.status === 'completed' || record.status === 'failed' || record.status === 'interrupted' || record.status === 'cancelled') {
          const steering = (agentEvent.data as any)?.steering;
          if (record.status === 'completed' && steering?.outcome && task.steered !== steering.outcome) { task.steered = String(steering.outcome); task.steerNote = `${task.busySupplement ? '按补充当前任务处理。' : ''}${steeringOutcomeText(task.steered)}`; }
          finish(record.status, agentEvent.attemptId ?? record.currentAttemptId ?? activeAttemptId);
        }
        return;
      }
      if (!active || settling || settled) return;
      const reachedToolCallThreshold = agentEvent.taskId === runtimeTaskId && recordToolCall(agentEvent);
      if (isLarkBackgroundSnapshot(agentEvent) && agentEvent.attemptId && activeAttemptId && agentEvent.attemptId !== activeAttemptId) return;
      appendEvent(agentEvent);
      if (reachedToolCallThreshold && task.cardMessageId && !task.progressFrozen) {
        void update('running').catch(error => this.state.log.warn({ error, taskId: task.id }, '更新长任务提示失败')).finally(scheduleHeartbeat);
      }
      if (agentEvent.type === 'status' && (agentEvent.data as any)?.state === 'compaction' && !settling) void update('running').catch(error => this.state.log.warn({ error, taskId: task.id }, '更新上下文压缩进度失败'));
      if (isLarkWorkflowEvent(agentEvent)) {
        const context = this.parts.core.interactionContext(task);
        if (context) void this.parts.core.workflows.observe(context, agentEvent, this.parts.core.workflowObserveOptions(task)).catch(error => this.state.log.error({ error, taskId: task.id }, '发送飞书工作请求失败'));
      }
      if (!settling) scheduleHeartbeat();
    };
    unsubscribe = this.state.runtime.subscribe(session.id, agentEvent => {
      frame.eventRevision++;
      if (!runtimeTaskId) buffered.push(agentEvent);
      else receive(agentEvent);
    });
    try {
      // 补上恢复时读历史事件与订阅之间的调用，订阅重复读到时由同一组 ID 去重。
      if (previous?.currentAttemptId && !silentProgress && !frame.longTurnToolCallCount) {
        const tools = await this.state.runtime.getAttemptToolEvents?.(session.id, previous.currentAttemptId).catch(error => {
          this.state.log.warn({ error, taskId: task.id }, '恢复长任务工具次数失败');
        });
        for (const item of tools ?? []) if (recordToolCall(item)) break;
      }
      // 重启后接上的任务没有开始时的指纹，共享目录里就不自动验证。
      if (!previous) {
        await contributors.captureWorkspace();
      }
      if (turnObsolete()) { cleanup(); return; }
      if (task.epoch !== (group.epoch ?? 0) || task.cancelRequested) { await closePreparedTurn(); cleanup(); return; }
      await contributors.freezeRequest();
      if (review && !previous && !await verifyReview(session)) { cleanup(); return; }
      if (turnObsolete()) { cleanup(); return; }
      if (task.epoch !== (group.epoch ?? 0) || task.cancelRequested) { await closePreparedTurn(); cleanup(); return; }
      const quotaRefusal = previous ? undefined : await this.parts.reconcile.quotaResume.refusalBeforeDispatch(task, session);
      if (turnObsolete()) { cleanup(); return; }
      if (quotaRefusal) {
        this.parts.core.pushTaskError(task, `没有自动继续：${quotaRefusal}。需要时回复「继续」接着做。`);
        task.state = 'cancelled'; task.retryable = false;
        await this.failPendingInbox(task, '自动继续在执行前取消');
        await deliverTerminal('cancelled', false);
        cleanup(); return;
      }
      if (task.epoch !== (group.epoch ?? 0) || task.cancelRequested) { await closePreparedTurn(); cleanup(); return; }
      task.submissionStarted = true;
      const idleCompactHours = config.idleCompactEnabled !== false ? config.idleCompactHours ?? defaultLarkIdleCompactHours : undefined;
      // Keep the known acceptance even if refreshing its status after subscribing fails.
      if (previous) runtimeTaskId = previous.id;
      const runtimeTask = previous
        ? { ...(this.state.runtime.getAcceptedTask(previous.id)?.task ?? previous), replayed: true, queuedAhead: 0 }
        : request ? await this.state.runtime.dispatchRequest(request, { agentPrompt, riskPolicy, idleCompactHours, promptParts })
        : await this.state.runtime.dispatch(session.id, prompt, 'queue', agentPrompt, riskPolicy,
          config.managedGroup ? event.senderOpenId : undefined, undefined, undefined, undefined, idleCompactHours, promptParts,
          planTask !== undefined ? 'deny-all' : undefined);
      runtimeTaskId = runtimeTask.id;
      await contributors.accepted(runtimeTask);
      // S8：恢复接上的任务只置位一次；之后排队 PATCH 与每一帧非终态心跳都带重启注记。
      if (runtimeTask.replayed) task.replayedNote = true;
      // Evidence belongs to this accepted runtime task even if the visible turn has changed.
      if (event.authorization) await recordTaskAuthorization(this.state.workflowOptions.store, {
        schemaVersion: 1, taskId: runtimeTask.id, sessionId: session.id, ...event.authorization,
        ...(event.senderOpenId ? { actorOpenId: event.senderOpenId } : {}), chatId: event.chatId, recordedAt: new Date().toISOString()
      }).catch(error => {
        this.state.log.warn({ error, taskId: runtimeTask.id }, '任务已接收，授权依据待对账补记');
        this.parts.reconcile.scheduleReconcile();
      });
      // dispatch 期间用户可能已经重试（group.tail 在 dispatch 建立订阅后就 resolve 了）。
      // 旧轮次不得把自己的 runtime task 写成新一轮的，否则 mapping 里的任务归属就错了。
      if (task.turn !== currentTurn) return;
      task.runtimeTaskId = runtimeTask.id;
      task.launcherRecoveryPending = false;
      await contributors.attached(runtimeTask);
      // /steer：先尝试插话；明确未投递才可降级为提到队首，结果未知时等待核对。
      // 注记按真实结果写：插话送达、提升成功、提升失败、或本来就没有排队都各说各的，不预告成功。
      if (task.steer || task.busySupplement && (await readLarkRuntimeTask(this.state.runtime, session.id, task.busySupplement.taskId))?.status === 'running') {
        const steering = await this.steerQueuedTurn(config, event, session.id, runtimeTask, task.busySupplement ? 'inject' : 'steer', task.busySupplement ? { sessionId: session.id, ...task.busySupplement } : task.steer);
        if (steering.promoted) task.promoted = true;
        if (steering.steered) task.steered = steering.steered;
        task.steerNote = `${task.busySupplement ? '按补充当前任务处理。' : ''}${steering.note}`;
      }
      const mapping = await this.parts.cards.saveCardTask(task, task.state);
      if (!mapping.saved) this.parts.reconcile.scheduleReconcile();
      const contextCommitted = await (contextCommit?.() ?? Promise.resolve()).then(() => true, error => {
        this.state.log.warn({ error, runtimeTaskId }, '任务已接收，材料水位待重启对账'); return false;
      });
      if (task.inbox && contextCommitted) await this.parts.core.inbox.update(task.inbox, { state: 'accepted', taskId: runtimeTask.id }).catch(error => this.state.log.error({ error, runtimeTaskId }, '任务已接收，入站记录待重启对账'));
      if (task.turn !== currentTurn) return;
      // 先提交 queued UI，再消费订阅期间缓存的 running 事件，杜绝 running→queued 闪回。
      if (runtimeTask.status === 'queued' && task.state === 'queued' && !task.steered) {
        const recovery = await describeLarkTaskRecovery(this.state.runtime, session.id, runtimeTask.id, 'queued', runtimeTask.queuedAhead,
          { relaunch: await this.parts.reconcile.relaunchReady(config.appId, task.id, 'queued', task.turn), ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
            continueInPlace: this.parts.reconcile.continuableScope(task), blockingTurn: this.parts.reconcile.blockingTurn(config, session.id) });
        const turnOptions = await this.queuedTurns.queuedTurnOptions(task, recovery, await readQueueTasks(this.state.runtime, session.id, runtimeTask.id), runtimeTask.queuedAhead)
          .catch(error => { this.state.log.warn({ error, runtimeTaskId }, '读取排队卡的插队与审批信息失败，本次按普通排队卡呈现'); return undefined; });
        const queueMarkdown = withCardNotes(turnOptions?.approval?.markdown ?? recovery.markdown, recovery.blocked);
        // 此时 runtimeTaskId 已就位，取消排队才真正可执行，因此这一版卡片开始提供
        // 「取消」。首张「已接收」卡片刻意不提供（runtimeTaskId 尚未分配，点了必失败）。
        try {
          // 外部群不许响应时也走 update：它不改群里的卡，受阻时私信发起人。
          if (!task.cardMessageId || silentProgress || task.progressFrozen || await this.parts.core.externalGroupDenied(config.appId, event.chatId, event.chatType)) await update('queued');
          else {
            const summary = await readQueueSummary(this.state.runtime, session.id,
              item => this.parts.core.taskDisplayPrompt(config, event.chatId, session.id, item)).catch(() => undefined);
            if (turnObsolete()) return;
            const elements: Record<string, unknown>[] = [{ tag: 'markdown', element_id: turnOptions?.approval ? 'queued_approval' : 'task_recovery', content: queueMarkdown }];
            if (summary?.element) elements.push({ ...summary.element });
            await processCard!.update({ ...cardContext, cardKind: 'process', messageId: task.cardMessageId, permissionMode: larkPermissionMode(config), state: 'queued', statusLabel: recovery.label, taskId: task.id, taskName: taskTitle, markdown: queueMarkdown,
              elements, sessionId: task.sessionId, turn: task.turn, capabilities: { ...this.parts.cards.capabilitiesForTask(task), ...(recovery.relaunch ? { canRelaunch: true } : {}), ...(recovery.continueInPlace ? { canContinueInPlace: true } : {}), ...turnOptions?.capabilities }, ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}) });
          }
          if (turnObsolete()) return;
          await this.parts.cards.saveCardTask(task, 'queued');
        } catch (error) {
          // Runtime already owns this task. A receipt/mapping outage must not
          // discard buffered events or report the accepted execution failed.
          this.state.log.warn({ error, runtimeTaskId }, '任务已接收，排队卡片待后续更新');
          this.parts.reconcile.scheduleReconcile();
        }
      }
      for (const agentEvent of buffered) receive(agentEvent);
      buffered = [];
      if (runtimeTask.replayed) {
        receive({ id: `replayed_${runtimeTask.id}`, sessionId: session.id, sequence: 0, timestamp: new Date().toISOString(), type: 'task', data: { task: runtimeTask } });
        if (runtimeTask.status === 'running') await this.parts.cards.observeLiveWaiters(task).catch(error => this.state.log.error({ error, runtimeTaskId }, '恢复任务待处理问题失败'));
      }
    } catch (error) {
      // dispatch 失败也可能是在重试之后才抛出的；旧轮次不得把新一轮打成 failed。
      if (task.turn !== currentTurn) return;
      if (error instanceof RuntimeError && error.code === 'RUNTIME_SHUTTING_DOWN') { cleanup(); return; }
      if (launcherRecovery && !runtimeTaskId) { cleanup(); throw error; }
      if (runtimeTaskId) {
        // runtime 已接收这一轮，结果只能以它为准：不判失败、不给重试，保留订阅并交给对账。
        this.state.log.warn({ error, taskId: task.id, runtimeTaskId }, '任务已接收，后续步骤失败，结果交给订阅与对账');
        task.runtimeTaskId = runtimeTaskId;
        for (const agentEvent of buffered) receive(agentEvent);
        buffered = [];
        await this.parts.cards.saveCardTask(task, task.state).catch(saveError => this.state.log.warn({ error: saveError, runtimeTaskId }, '任务已接收，卡片映射待对账'));
        this.parts.reconcile.scheduleReconcile();
        return;
      }
      this.state.log.warn({ error, messageId: event.messageId }, 'Agent 接收任务失败');
      const usageRefusal = error instanceof RuntimeError && ['USAGE_CAP_EXCEEDED', 'USAGE_BACKGROUND_CAP_EXCEEDED'].includes(error.code);
      const message = event.chatType !== 'group' || usageRefusal ? (error instanceof Error ? error.message : String(error))
        : larkNotDelivered;
      task.events.push({ id: `lark-error-${event.messageId}`, sessionId: session.id, sequence: Number.MAX_SAFE_INTEGER, type: 'error', timestamp: new Date().toISOString(), data: { message, ...(error instanceof RuntimeError ? { code: error.code } : {}) } });
      task.state = 'failed';
      await deliverTerminal('failed', false);
      cleanup();
    }
  }
}
