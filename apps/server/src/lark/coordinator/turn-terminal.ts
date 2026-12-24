import { isBotSenderType } from '../../bots/card-mentions.js';
import { notifyHandoffReceipt } from '../delivery/agent-handoff.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { StoredLarkConfig } from '../../bots/config.js';
import { externalResultWithheld, externalResultWithheldReason, isExternalResultWithheld } from '../../bots/group-facts.js';
import type { CoordinatorState } from './state.js';
import { readLarkRuntimeTask } from '../listener/runtime.js';
import { planTerminalDelivery } from './terminal-plan.js';
import { resolveNeedsYouMentions } from '../delivery/needs-you-mentions.js';
import { toRecord } from './turn-record.js';
import { readTaskReportSafely } from '@dutydeck/shared';
import { credentialUseCardElements } from '../cards/credential-use.js';
import { conclusionReferenceElements } from '../conclusions/references.js';
import { taskReportCardElements } from '../cards/task-report-card.js';
import { larkAgentUnavailableReason, larkFallbackNoteElements } from '../session/agent-fallback.js';
import { redactTraceText } from '../../platform/secret-redaction.js';
import { completeExplicitFinal, explicitFinalContext, hasExplicitFinal, readConfirmedExplicitFinal, withExplicitFinalLock } from '../delivery/explicit-final.js';
import type { createTurnContributors } from '../context/turn-contributors/index.js';
import { larkQuietSettledNote } from './task-recovery.js';
import type { AgentEvent, Session } from '@dutydeck/shared';
import { deferredConfirmationId } from '@dutydeck/shared';
import { claudeUsageLimitMayContinue, claudeUsageLimitWithoutContinue } from '@dutydeck/pty-driver';
import { LarkServiceError } from '../api/client.js';
import { steeringOutcomeText } from '../cards/task-events.js';
import { isLarkLauncherVersionChanged, isLarkRetryFutile } from '../cards/alerts.js';
import { larkAgentResultImages, larkCancellationStatusLabel, renderLarkResultElements } from '../cards/renderer.js';
import { deliverLarkStatusReaction, isLarkFinalContentAuditRejected, larkAgentImagesOnCard, larkResultPresentation, sendLarkResult } from '../delivery/result-delivery.js';
import type { LarkTaskState, LarkTask } from './coordinator.js';
import type { LarkDispatchFallback } from './dispatch-fallback.js';

import type { LarkCoordinatorDispatch, DispatchDependencies } from './dispatch.js';
import type { TurnCardMetadata, updateTurnCard } from './turn-update.js';

export interface TurnResultState {
  retryAttemptId?: string;
  terminalDelivery?: Promise<void>;
  verifiedOutput?: AgentEvent;
}

type TerminalState = Extract<LarkTaskState, 'completed' | 'failed' | 'interrupted' | 'cancelled'>;

interface TurnTerminalInput {
  coordinator: CoordinatorState;
  parts: DispatchDependencies;
  fallback: Pick<LarkDispatchFallback, 'recoverLauncherSession'> & Pick<LarkCoordinatorDispatch, 'recoverFallbackSession'>;
  task: LarkTask;
  session: Session;
  config: StoredLarkConfig;
  event: LarkMessageEvent;
  currentTurn: number;
  taskTitle: string;
  cardContext: TurnCardMetadata;
  contributors: ReturnType<typeof createTurnContributors>;
  planTask?: string;
  restored: boolean;
  update(state: Exclude<LarkTaskState, 'interrupting'>, plan?: ReturnType<typeof planTerminalDelivery>): ReturnType<typeof updateTurnCard>;
  turnObsolete(): boolean;
  clearAcknowledgement(): Promise<void>;
  delivery: TurnResultState;
}

// Freeze the process card, then send one immutable result. Neither operation
// counts as success for the other; reconciliation retries only the missing part.
export function deliverTurnTerminal(input: TurnTerminalInput, state: TerminalState, completed = false): Promise<void> {
  const { coordinator, parts, fallback, task, session, config, event, currentTurn, taskTitle, cardContext, contributors,
    planTask, restored, update, turnObsolete, clearAcknowledgement, delivery } = input;
  if (task.finalDeliveryState === 'failed' || task.finalDeliveredTurn === currentTurn && (task.finalMessageId || task.finalDeliveryState === 'reaction')) return Promise.resolve();
  if (delivery.terminalDelivery) return delivery.terminalDelivery;
  delivery.terminalDelivery = withExplicitFinalLock(coordinator.workflowOptions.store, task.runtimeTaskId ?? task.id, async () => {
    if (turnObsolete()) return;
    // 启动器版本变化优先自动换一次会话；无法换新时不允许在旧会话重试。
    // 必须在 update(state) 之前，过程卡终态帧与结果卡才会一起隐藏「重试」。
    if (state === 'failed') {
      const failure = task.events.find(item => item.type === 'error' && larkAgentUnavailableReason(item.data));
      const reason = failure && larkAgentUnavailableReason(failure.data);
      const code = (failure?.data as { code?: unknown } | undefined)?.code;
      const quotaCode = code === 'claude_api_rate_limit' || code === 'claude_api_billing_error' ? code : undefined;
      if (reason && await fallback.recoverFallbackSession(task, session, reason, restored, quotaCode, failure?.attemptId)) return;
      if (turnObsolete()) return;
      // A subscription Claude may continue this request by itself after the reset; retrying here would ask twice.
      if (failure && claudeUsageLimitMayContinue(failure.data)) task.retryable = false;
    }
    if (state === 'failed' && isLarkLauncherVersionChanged(task.events)) {
      task.retryable = false;
      if (await fallback.recoverLauncherSession(task, restored)) return;
    }
    if (state === 'failed' && isLarkRetryFutile(task.events)) task.retryable = false;
    const confirmation = deferredConfirmationId(task.events, task.runtimeTaskId ?? task.id);
    // 中断时也要读：账本上记了操作人的是有人主动停下的，不贴失败表情。
    const runtimeTask = task.sessionId && task.runtimeTaskId
      ? await readLarkRuntimeTask(coordinator.runtime, task.sessionId, task.runtimeTaskId) : undefined;
    const cancellationStatusLabel = (state === 'interrupted' || state === 'cancelled') && runtimeTask?.interruptedByActor
      ? await larkCancellationStatusLabel(coordinator.service, runtimeTask.interruptedByActor, task.finalCardInput)
      : undefined;
    const record = { ...toRecord(task, state, taskTitle), retry_attempt_id: delivery.retryAttemptId };
    const finalContext = task.sessionId ? explicitFinalContext({ externalId: task.id, sessionId: task.sessionId }, record,
      runtimeTask?.currentAttemptId) : undefined;
    const reportElements = taskReportCardElements(task.runtimeTaskId ? await readTaskReportSafely(coordinator.workflowOptions.store, task.runtimeTaskId) : undefined);
    const explicit = await hasExplicitFinal(coordinator.workflowOptions.store, finalContext, state);
    const withheld = await parts.core.externalGroupDenied(config.appId, event.chatId, event.chatType);
    const plan = planTerminalDelivery(record, task.id, config, { state, withheld, agentName: cardContext.agentName, now: Date.now(), explicit,
      quiet: Boolean(confirmation), hasReport: reportElements.length > 0, steered: Boolean(task.steered),
      interruptedByUser: Boolean(task.interruptRequested || runtimeTask?.interruptedByActor) });
    if (turnObsolete()) return;
    if (plan.kind === 'quiet') {
      task.retryable = false;
      await update('cancelled', plan);
      if (turnObsolete()) return;
      await parts.cards.unpinTaskCard(task);
      if (turnObsolete()) return;
      task.finalDeliveredTurn = currentTurn;
      task.finalDeliveryState = 'delivered';
      await parts.cards.saveCardTask(task, 'cancelled');
      return;
    }
    await update(state, plan);
    if (turnObsolete()) return;
    // 终态先撤置顶：轮次校验之后再撤，重试开的新一轮会让上一轮的进度卡永远挂在置顶里。
    await parts.cards.unpinTaskCard(task);
    if (turnObsolete()) return;
    if (plan.kind === 'delivered' || plan.kind === 'wait') return;
    if (plan.kind === 'reaction') {
      const reacted = await deliverLarkStatusReaction(coordinator.service, plan.reaction!, coordinator.log, coordinator.workflowOptions.store);
      if (turnObsolete()) return;
      // 贴失败就不记「已交付」：这枚表情是用户唯一能看到的完成信号，交给对账重试。
      if (reacted) {
        task.finalDeliveredTurn = currentTurn;
        task.finalDeliveryState = 'reaction';
      } else parts.reconcile.scheduleReconcile();
      await parts.cards.saveCardTask(task, state);
      return;
    }
    /** 不发进群里，私信发起人，并按投递失败收口，对账不再补发。Agent 早先已自己发出最终答复的，按已送达记。 */
    const withhold = async () => {
      const published = await readConfirmedExplicitFinal(coordinator.workflowOptions.store, coordinator.service, finalContext);
      if (!published) await parts.core.notifyResultWithheld(record, task.id, task.sessionId, plan.key);
      if (turnObsolete()) return;
      task.finalMessageId = published?.messageId;
      task.finalAttachmentMessageId = published?.attachmentMessageId;
      task.finalElements = published?.elements;
      task.finalDeliveryState = published ? 'delivered' : 'failed';
      task.finalDeliveryError = published ? undefined : externalResultWithheldReason;
      task.finalDeliveredTurn = currentTurn;
      await parts.cards.saveCardTask(task, state);
    };
    if (plan.kind === 'withheld') { await withhold(); return; }
    // 插话送达的这一轮没有自己的输出，也就没有可验收的结果。
    const context = completed && !task.steered ? parts.core.interactionContext(task) : undefined;
    // P0-4：完成/失败/被中断的独立新消息在群聊开启时 @ 发起人；超长结果转文件消息时
    // 长文的 @ 保留在摘要卡，附件不 @；reaction 不承担通知。
    const terminalMention = plan.mention;
    // 「它说做完了，其实没做完」是这类产品最常见的失望。平台验证是可核对的反证，
    // 但此前只存在于 Web；结果卡上必须把「验证过没有」和 Agent 的自述分开写清楚。
    // 本轮有没有改这个仓库：「使用这个验证命令」按钮和 git 状态行都只在改了的时候才有意义。
    const cardAdditions = await contributors.inspectResult(state);
    // 计划卡不给续问、定时这些结果操作：它们和批准共用这张卡做下一轮的锚点。
    // 先登记再取按钮：结果卡上的自动继续按钮读的就是这条登记。
    const quotaElements = state === 'failed' ? await parts.reconcile.quotaResume.resultElements(task, config, task.events) : [];
    const resultActions = planTask === undefined ? await parts.cards.resultActionCapabilities(task, config, state) : {};
    const continueCause = await parts.reconcile.continueCause(config.appId, task.id, currentTurn, task.scopeId, state, task.events);
    const answer = delivery.verifiedOutput ? [delivery.verifiedOutput] : task.events;
    const agentImages = explicit || task.steered ? [] : larkAgentResultImages(answer);
    const images = await coordinator.workflowOptions.resultImages?.forTask(coordinator.service, config, task.sessionId, task.runtimeTaskId, agentImages);
    const resultElements = await contributors.resultElements(state, cardAdditions, cardContext.workspace);
    const elements = [
      ...reportElements,
      ...(task.fallbackResultNote ? larkFallbackNoteElements(task.fallbackResultNote) : plan.fallbackElements),
      ...(continueCause?.settled ? [{ tag: 'markdown', element_id: 'recovery_note', content: larkQuietSettledNote(continueCause) }] : []),
      ...(explicit ? [] : task.steered ? [{ tag: 'markdown', element_id: 'steer_note', content: task.steerNote ?? steeringOutcomeText(task.steered) }] : renderLarkResultElements(delivery.verifiedOutput ? [delivery.verifiedOutput]
        // A stopped session cannot continue: this card drops the 「继续」 advice; the stored event is unchanged.
        : task.quotaSessionStopped ? task.events.map(item => item.type === 'error' ? { ...item, data: claudeUsageLimitWithoutContinue(item.data) } : item) : task.events, { ...plan.resultOptions, agentImagesOnCard: await larkAgentImagesOnCard(coordinator.workflowOptions.store, plan.key, agentImages, images) })),
      ...quotaElements,
      ...(context ? await parts.core.workflows.result(context, '') : []),
      ...await credentialUseCardElements(coordinator.workflowOptions.store, task.runtimeTaskId),
      ...await conclusionReferenceElements(coordinator.workflowOptions.store, coordinator.workflowOptions.participation?.conclusions, { appId: config.appId, chatId: event.chatId, group: event.chatType === 'group' }, task.runtimeTaskId),
      ...resultElements,
      ...await parts.core.boundaryElements(task.sessionId),
      ...plan.mentionElements];
    // The task ledger remains raw. Only replace the final prose element,
    // before the first provider attempt, and freeze it under its delivery key.
    const output = elements.find(element => element.element_id === 'final_output');
    if (plan.polish
      && typeof output?.content === 'string' && coordinator.workflowOptions.polishReply) {
      // A pre-feature/disabled first attempt may already have used this UUID.
      // On recovery, use cached polish only; never invent a new payload.
      output.content = await coordinator.workflowOptions.polishReply(config, output.content, plan.key, event.chatId, task.finalDeliveryFirstFailedAt !== undefined);
    }
    const needsYouMentions = await resolveNeedsYouMentions(coordinator.service, config, event, output?.content, coordinator.log);
    const planContext = planTask !== undefined && state === 'completed' && !explicit ? context : undefined;
    if (planContext) {
      const planText = typeof output?.content === 'string' ? output.content : undefined;
      const planElements = await parts.core.workflows.plan(planContext, '', typeof planText === 'string' ? planText : '', { groupMention: Boolean(terminalMention) });
      elements.splice(terminalMention ? elements.length - 1 : elements.length, 0, ...planElements);
    }
    if (turnObsolete()) return;
    // 同一轮的过程、审批与结果卡保留任务名；结论由正文和通知预览承载。
    const resultCardInput = {
      ...cardContext, cardKind: 'result' as const, ...(config.adhdMode === true ? { adhdMode: true } : {}), state, taskId: task.id, taskName: taskTitle,
      ...(cancellationStatusLabel ? { statusLabel: cancellationStatusLabel } : {}),
      ...(needsYouMentions.length ? { needsYouMentions } : {}),
      // 只有完成的结果卡是只读收据；失败、中断、取消时过程卡已收成一行，「重试」只能放在这张卡上。
      sessionId: task.sessionId, turn: currentTurn, readOnly: state === 'completed',
      elapsedSeconds: (Date.now() - task.startedAt!) / 1_000,
      capabilities: { ...parts.cards.capabilitiesForTask(task), ...cardAdditions.capabilities, ...resultActions, ...(continueCause ? { canContinueInPlace: true } : {}) },
      ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {})
    };
    const beforeSend = async () => {
      if (turnObsolete() || task.sessionId !== session.id) {
        throw new LarkServiceError('LARK_WRITE_OBSOLETE', '飞书结果已失去当前轮次归属。', 409);
      }
      if (await parts.core.externalGroupDenied(config.appId, event.chatId, event.chatType)) throw externalResultWithheld();
    };
    let result: Awaited<ReturnType<typeof sendLarkResult>> | NonNullable<Awaited<ReturnType<typeof completeExplicitFinal>>>;
    try {
      await beforeSend();
      // 名称解析（包括失败后的旧文案回退）随首次投递冻结，重试与重启补偿不再查通讯录。
      if ((state === 'interrupted' || state === 'cancelled') && runtimeTask?.interruptedByActor) task.finalCardInput = resultCardInput;
      if (task.finalDeliveryFirstFailedAt === undefined) {
        task.finalDeliveryFirstFailedAt = Date.now();
        try {
          const anchor = await parts.cards.saveCardTask(task, state);
          if (!anchor.saved) throw new Error(anchor.reason);
        }
        catch (error) { task.finalDeliveryFirstFailedAt = undefined; throw error; }
      }
      result = await completeExplicitFinal(coordinator.workflowOptions.store, coordinator.service, finalContext, resultCardInput, elements, beforeSend, (scope, actorId) => parts.core.authorizeFinalRelay(scope, actorId), images) ?? await sendLarkResult(coordinator.service, plan.target, { ...resultCardInput, elements, idempotencyKey: plan.key }, coordinator.log, coordinator.workflowOptions.store, beforeSend, { images });
    } catch (error) {
      if (!isExternalResultWithheld(error)) throw error;
      await withhold();
      return;
    }
    if (turnObsolete()) return;
    task.finalAttachmentMessageId = result.attachmentMessageId;
    task.finalMessageId = result.messageId;
    const deliveryFailure = 'deliveryFailure' in result && typeof result.deliveryFailure === 'string' ? result.deliveryFailure : undefined;
    const textReceipt = 'textReceipt' in result && result.textReceipt === true;
    task.finalDeliveryState = deliveryFailure ? 'failed' : 'delivered';
    task.finalDeliveryError = deliveryFailure;
    task.finalDeliveredTurn = currentTurn;
    task.finalElements = result.elements;
    task.finalCardInput = textReceipt ? undefined : { ...resultCardInput, ...larkResultPresentation(result) };
    if (deliveryFailure) { await parts.cards.saveCardTask(task, state); return; }
    if (!textReceipt && context) await parts.core.workflows.result(context, result.messageId, result.attachmentMessageId ? [result.attachmentMessageId] : undefined).catch(error => {
      coordinator.log.warn({ error, taskId: task.id }, '结果已送达，验收绑定等待对账补齐');
      parts.reconcile.scheduleReconcile();
    });
    if (!textReceipt && planContext) await parts.core.workflows.plan(planContext, result.messageId, undefined, result.attachmentMessageId ? { relatedCardIds: [result.attachmentMessageId] } : {}).catch(error => {
      coordinator.log.warn({ error, taskId: task.id }, '计划卡已送达，按钮绑定等待对账补齐');
      parts.reconcile.scheduleReconcile();
    });
    // 结果送达后在原消息上留一枚状态表情，话题列表里不点进去就能看出成没成；用户自己取消、停下的不贴。
    // 贴失败只 warn：结果卡已经送达。
    if (plan.reaction) {
      await deliverLarkStatusReaction(coordinator.service, plan.reaction, coordinator.log, coordinator.workflowOptions.store);
    }
    if (turnObsolete()) return;
    await parts.cards.saveCardTask(task, state);
    if (!textReceipt && context) {
      const feedback = (await parts.core.workflows.listForTask(config.appId, context.taskId)).find(item => item.kind === 'result' && ['accepted', 'needs_changes'].includes(item.state));
      if (feedback) await parts.cards.refreshResultFeedback(config, feedback.id);
    }
  }).catch(async error => {
    if (isLarkFinalContentAuditRejected(error) && !coordinator.stopped && task.turn === currentTurn) {
      task.finalDeliveryState = 'failed';
      task.finalDeliveryError = redactTraceText(error instanceof Error ? error.message : String(error)).slice(0, 300);
      await parts.cards.saveCardTask(task, state).catch(error => coordinator.log.warn({ error, taskId: task.id }, '保存内容审核投递失败记录失败'));
    }
    coordinator.log.error({ error, taskId: task.id, state }, '交付飞书执行结果失败，等待对账补偿');
    parts.reconcile.scheduleReconcile();
  }).finally(async () => {
    // 静默进展时，OK 是执行中的回执；终态交付结束后撤销，失败也不留下悬挂的确认。
    if (!coordinator.stopped && task.turn === currentTurn) await clearAcknowledgement();
    delivery.terminalDelivery = undefined;
    if (isBotSenderType(event.senderType)) await notifyHandoffReceipt(coordinator.workflowOptions.store, config.appId, event.messageId)
      .catch(error => coordinator.log.warn({ error }, '交接结果等待对账'));
  });
  return delivery.terminalDelivery;
}
