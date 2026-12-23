import { withAgentHandoffs } from '../cards/agent-handoffs.js';
import { readAgentHandoffs } from '../delivery/agent-handoff.js';
import { toRecord } from './turn-record.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { CoordinatorState } from './state.js';
import type { planTerminalDelivery } from './terminal-plan.js';
import { larkMessageAnchor } from '../inbox/message-anchor.js';
import type { OnlineProcessCard, CardUpdateOutcome } from '../cards/online-process-card.js';
import { describeLarkTaskRecovery, larkRecoveryWithheldText, larkStallNote, notifyLarkTaskRecovery } from './task-recovery.js';
import type { LarkScenarioRecallLine } from '../scenarios/recall.js';
import type { Session } from '@dutydeck/shared';
import { deferredConfirmationId } from '@dutydeck/shared';
import { larkPermissionMode, type StoredLarkConfig } from '../../bots/config.js';
import { boundLarkCardElements, larkLongTurnNoteId } from '../cards/layout.js';
import { LarkServiceError } from '../api/client.js';
import { LARK_LAUNCHER_RECOVERY_NOTE } from '../cards/alerts.js';
import { renderLarkProcessElements } from '../cards/renderer.js';
import { type LarkCardElement } from '../cards/renderer-errors.js';
import { larkRedispatchCardNote } from './turn-redispatch.js';
import { readQueueSummary, QUEUE_SUMMARY_ELEMENT_ID } from './queue-summary.js';
import { replayedRecoveryNote } from './recovery-notes.js';
import { larkVoiceNote } from './voice.js';
import { larkNotice } from '../../bots/notify-tier.js';
import type { LarkTaskState, LarkTask } from './coordinator.js';
import { queuedAheadOf, type LarkQueuedTurns } from './queued-turns.js';
import type { DispatchDependencies } from './dispatch.js';

export interface TurnCardMetadata {
  cardLinks?: StoredLarkConfig['cardLinks'];
  beforeSend(): void;
  agentName: string;
  showAgentName: boolean;
  permissionMode: ReturnType<typeof larkPermissionMode>;
  workspace?: string;
  scenarioRecall?: LarkScenarioRecallLine;
  adhdMode?: true;
}

export interface TurnCardFrame {
  timer?: NodeJS.Timeout;
  heartbeatActive: boolean;
  eventRevision: number;
  renderedRevision?: number;
  renderedAt: number;
  longTurnToolCallCount?: number;
}

interface TurnUpdateInput {
  coordinator: CoordinatorState;
  parts: DispatchDependencies;
  queuedTurns: Pick<LarkQueuedTurns, 'queuedTurnOptions'>;
  task: LarkTask;
  session: Session;
  config: StoredLarkConfig;
  event: LarkMessageEvent;
  currentTurn: number;
  taskTitle: string;
  silentProgress: boolean;
  protocolNote?: string;
  cardContext: TurnCardMetadata;
  processCard?: OnlineProcessCard;
  turnObsolete(): boolean;
  frame: TurnCardFrame;
}

export async function updateTurnCard(
  input: TurnUpdateInput,
  state: Exclude<LarkTaskState, 'interrupting'>,
  terminalPlan?: ReturnType<typeof planTerminalDelivery>
): Promise<CardUpdateOutcome> {
  const { coordinator, parts, queuedTurns, task, session, config, event, currentTurn, taskTitle, silentProgress, protocolNote,
    cardContext, processCard, turnObsolete, frame } = input;
  if (turnObsolete()) return { delivered: false } as CardUpdateOutcome;
  const revision = frame.eventRevision;
  // Runtime running is monotonic for a turn. Late dispatch/cancel bookkeeping may
  // still report queued, but must never repaint an executing card backwards.
  if (state === 'queued' && task.state === 'running') return Promise.resolve({ delivered: false } as CardUpdateOutcome);
  const terminal = state === 'completed' || state === 'failed' || state === 'interrupted' || state === 'cancelled';
  // 执行期间群变成不许响应的外部群：不再把过程刷进群里，等终态帧收口；排队受阻仍要私信告诉发起人。
  const withheldFrame = !terminal && await parts.core.externalGroupDenied(config.appId, event.chatId, event.chatType, true);
  // 排队卡的重绘与首张排队卡同一口径：前面还有几条排队；紧排在执行中那一轮后面时给插队按钮或审批说明。
  const queueTasks = state === 'queued' && task.sessionId && coordinator.runtime.getTasks ? await coordinator.runtime.getTasks(task.sessionId).catch(() => undefined) : undefined;
  const queuedAhead = queueTasks && queuedAheadOf(queueTasks, task.runtimeTaskId);
  const blockingTurn = parts.reconcile.blockingTurn(config, session.id);
  const recovery = task.sessionId && task.runtimeTaskId && ['queued', 'reconcile_required', 'legacy_unresolved'].includes(state)
    ? await describeLarkTaskRecovery(coordinator.runtime, task.sessionId, task.runtimeTaskId, state, queuedAhead,
      { relaunch: await parts.reconcile.relaunchReady(config.appId, task.id, state, task.turn), ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
        continueInPlace: parts.reconcile.continuableScope(task), blockingTurn }) : undefined;
  const notifyRecovery = async () => {
    if (!task.sessionId || !task.runtimeTaskId) return;
    const noticeTaskId = task.runtimeTaskId;
    const recoveryMention = larkNotice('task_recovery_notice', config, event).mention;
    // 带按钮的结果未知提醒仍归原链路；已发出的恢复提醒在任何状态都原地收敛。
    const create = (!task.cardMessageId || silentProgress || task.progressFrozen || withheldFrame)
      && state !== 'reconcile_required';
    try {
      const notice = await notifyLarkTaskRecovery({
        runtime: coordinator.runtime, status: state, create, leaveUnknownToCard: true, blockingTurn,
        service: coordinator.service, store: coordinator.workflowOptions.store, log: coordinator.log, appId: config.appId,
        sessionId: task.sessionId, taskId: noticeTaskId, turn: currentTurn,
        beforeSend: async () => {
          if (turnObsolete() || task.sessionId !== session.id || task.runtimeTaskId !== noticeTaskId) {
            throw new LarkServiceError('LARK_WRITE_OBSOLETE', '恢复提醒已失去当前轮次归属。', 409);
          }
        },
        externalDenied: () => parts.core.externalGroupDenied(config.appId, event.chatId, event.chatType),
        notifyWithheld: (key, label) => parts.core.withholdNotice({ appId: config.appId, chatId: event.chatId, chatType: event.chatType, openId: event.senderOpenId, senderType: event.senderType, sessionId: session.id },
          key, larkRecoveryWithheldText(taskTitle, label)),
        ...(recoveryMention ? { mention: recoveryMention } : {}),
        target: { chatId: event.chatId, ...(event.chatType === 'group'
          ? { replyMessageId: larkMessageAnchor(event), replyInThread: Boolean(event.threadId?.trim()) } : {}) }
      });
      if (notice && 'leftToCard' in notice) parts.reconcile.scheduleReconcile();
    } catch (error) {
      coordinator.log.warn({ error, taskId: task.id }, '恢复提醒更新失败，等待对账');
      parts.reconcile.scheduleReconcile();
    }
  };
  await notifyRecovery();
  if (withheldFrame) return { delivered: false };
  // The notice uses the latest recovery state even when this queued frame cannot repaint the process card.
  if (state === 'queued' && recovery && recovery.status !== 'queued') return { delivered: false };
  if (!task.cardMessageId || terminalPlan?.closeProcess === false || (!terminal && (silentProgress || task.progressFrozen))) {
    return { delivered: false } as CardUpdateOutcome;
  }
  if (frame.timer) { clearTimeout(frame.timer); frame.timer = undefined; }
  const taskId = task.runtimeTaskId;
  const cardId = task.cardMessageId;
  const attemptId = task.events.at(-1)?.attemptId;
  // 修补帧复用上次内容。只沿用本轮有确切归属的字段，不能把旧快照认成新尝试。
  const identified = taskId && attemptId && state === 'running'
    && task.events.every(item => item.taskId === taskId && item.attemptId === attemptId);
  let elements: LarkCardElement[] = boundLarkCardElements(renderLarkProcessElements(task.events, config, terminal, event.chatType));
  const turnOptions = recovery && state === 'queued' ? await queuedTurns.queuedTurnOptions(task, recovery, queueTasks, queuedAhead).catch(error => {
    coordinator.log.warn({ error, taskId: task.id }, '读取排队卡的插队与审批信息失败，本帧按普通排队卡呈现'); return undefined;
  }) : undefined;
  if (recovery) elements = turnOptions?.approval ? [{ tag: 'markdown', element_id: 'queued_approval', content: turnOptions.approval.markdown }]
    : [{ tag: 'markdown', element_id: 'task_recovery', content: recovery.markdown }];
  if (!terminal) {
    // 非终态帧只在原卡追加注记；终态帧一律不带。
    // 排队摘要读取失败只丢本帧摘要，不影响心跳主链路。
    const frameNotes: LarkCardElement[] = [];
    const voiceNote = larkVoiceNote(task);
    if (voiceNote) frameNotes.push({ tag: 'markdown', element_id: 'voice_note', content: voiceNote, text_size: 'notation', margin: '0px' });
    if (state === 'running' && frame.longTurnToolCallCount) frameNotes.push({
      tag: 'markdown', element_id: larkLongTurnNoteId, text_size: 'notation', margin: '0px',
      content: `本轮已达到 ${frame.longTurnToolCallCount} 次工具调用。可先问 Agent 已有哪些结论、还有哪些子任务在运行，再决定是否继续查找。`
    });
    if (protocolNote) frameNotes.push({ tag: 'markdown', element_id: 'protocol_hint', content: protocolNote, text_size: 'notation', margin: '0px' });
    if (task.replayedNote && !recovery?.blocked) frameNotes.push({ tag: 'markdown', element_id: 'recovery_note', content: replayedRecoveryNote(), text_size: 'notation', margin: '0px' });
    if (task.redispatch) frameNotes.push({ tag: 'markdown', element_id: 'redispatch_note', content: larkRedispatchCardNote(task.redispatch), text_size: 'notation', margin: '0px' });
    // /steer 的降级说明也要跟着心跳走：这一轮没排队直接开跑时没有排队卡，注记只能挂在这里。
    if (task.changeNote) frameNotes.push({ tag: 'markdown', element_id: 'change_note', content: task.changeNote, text_size: 'notation', margin: '0px' });
    if (task.recallNote && state === 'running') frameNotes.push({ tag: 'markdown', element_id: 'recall_note', content: task.recallNote, text_size: 'notation', margin: '0px' });
    if (task.steerNote) frameNotes.push({ tag: 'markdown', element_id: 'steer_note', content: task.steerNote, text_size: 'notation', margin: '0px' });
    if (task.sessionId && (typeof coordinator.runtime.getQueuedTaskPrompts === 'function' || typeof coordinator.runtime.getTasks === 'function')) {
      try {
        const sessionId = task.sessionId;
        const { element } = await readQueueSummary(coordinator.runtime, sessionId,
          item => parts.core.taskDisplayPrompt(config, event.chatId, sessionId, item));
        if (element) frameNotes.push(element);
        // 排队卡上的审批说明跟着这里的心跳收：挡住它们的那条审批有了结果（或换了一条），就把这几张排队卡重绘成当前的样子。
        const showingApproval = [...coordinator.tasks.values()].filter(item => item !== task && item.sessionId === task.sessionId && item.state === 'queued' && item.queuedApproval);
        if (showingApproval.length) {
          const current = (await parts.intake.approvalBlock(config.appId, task.sessionId))?.record?.id;
          for (const item of showingApproval) if (item.queuedApproval !== current) void item.requestUpdate?.('queued').catch(() => undefined);
        }
      } catch (error) {
        coordinator.log.warn({ error, taskId: task.id }, '读取排队摘要失败，本帧跳过排队摘要');
      }
    }
    if (frameNotes.length) {
      elements = [
        ...elements.filter(element => element.element_id !== 'protocol_hint'
          && element.element_id !== 'voice_note'
          && element.element_id !== 'recovery_note'
          && element.element_id !== 'redispatch_note'
          && element.element_id !== 'steer_note'
          && element.element_id !== 'change_note'
          && element.element_id !== 'recall_note'
          && element.element_id !== QUEUE_SUMMARY_ELEMENT_ID),
        ...frameNotes
      ];
    }
  }
  if (event.chatType === 'group' && task.runtimeTaskId && state !== 'queued') {
    const agentHandoffs = await readAgentHandoffs(coordinator.workflowOptions.store, coordinator.runtime, toRecord(task), session.id, task.id)
      .catch(error => { coordinator.log.warn({ error, taskId: task.id }, '读取交接回执失败'); return []; });
    elements = withAgentHandoffs(elements, { agentHandoffs }, terminal);
  }
  if (terminalPlan?.processElements) elements = [...terminalPlan.processElements];
  if (task.launcherRecoveryNote) elements.push({ tag: 'markdown', element_id: 'launcher_recovery_note', content: LARK_LAUNCHER_RECOVERY_NOTE });
  let awaitingAnswer = false;
  if (task.state === 'running' && task.sessionId) {
    try {
      awaitingAnswer = (await parts.core.workflows.pendingAsks(config.appId, task.sessionId)).length > 0;
    } catch (error) {
      coordinator.log.warn({ error, taskId: task.id }, '读取等待回答状态失败');
    }
  }
  // 这一轮可能卡住：只提示，不中断。同一会话的排队卡跟着这里的心跳（含这一轮的终态帧）标出和撤销同一提示。
  const stall = state === 'running' && !awaitingAnswer && task.sessionId && task.runtimeTaskId
    ? await coordinator.runtime.getTurnStall?.(task.sessionId).catch(() => undefined) : undefined;
  const stalled = stall !== undefined && stall.taskId === task.runtimeTaskId;
  if (stalled) elements = [...elements, { tag: 'markdown', element_id: 'stall_note', content: larkStallNote(stall), text_size: 'notation', margin: '0px' }];
  if (stalled !== Boolean(task.stallNoted)) {
    task.stallNoted = stalled;
    for (const item of coordinator.tasks.values()) if (item !== task && item.sessionId === task.sessionId && item.state === 'queued') void item.requestUpdate?.('queued').catch(() => undefined);
  }
  const compaction = task.events.filter(item => item.type === 'status' && (item.data as any)?.state === 'compaction').at(-1)?.data as { phase?: string } | undefined;
  const compacting = state === 'running' && compaction?.phase === 'start';
  if (turnObsolete()) return { delivered: false } as CardUpdateOutcome;
  if (terminal) {
    frame.heartbeatActive = false;
    if (frame.timer) { clearTimeout(frame.timer); frame.timer = undefined; }
  }
  const outcome = await processCard!.update({
    ...cardContext,
    cardKind: 'process',
    ...(state === 'running' && event.senderType === 'user' && event.senderOpenId && typeof coordinator.runtime.getTasks === 'function'
      && typeof coordinator.runtime.getAcceptedTask === 'function' && taskId ? { sideQuestionHelp: true } : {}),
    ...(identified ? { onPublishedProgress: (progress: import('../api/types.js').PublishedProgress, repaired?: boolean) => {
      if (turnObsolete() || task.runtimeTaskId !== taskId || task.cardMessageId !== cardId) return;
      const previous = task.publishedProgress;
      if (repaired && (previous?.taskId !== taskId || previous.cardId !== cardId
        || previous.turn !== currentTurn || previous.attemptId !== attemptId)) return;
      task.publishedProgress = { taskId, attemptId, cardId, turn: currentTurn, at: new Date().toISOString(),
        ...(!repaired ? progress : Object.fromEntries(Object.entries(progress).filter(([key, value]) =>
          previous?.[key as keyof typeof progress] === value))) };
    } } : {}),
    messageId: task.cardMessageId!,
    permissionMode: larkPermissionMode(config),
    state,
    ...(terminal && deferredConfirmationId(task.events, task.runtimeTaskId ?? task.id) ? { statusLabel: '已转提问，详见提问卡' } : recovery ? { statusLabel: recovery.label } : task.state === 'interrupting' ? { statusLabel: '等待停止确认', actionState: 'interrupting' as const } : compacting ? { statusLabel: '正在压缩历史上下文' } : stalled ? { statusLabel: '可能卡住' } : {}),
    ...(state === 'running' && task.quotaSwitch?.turn === currentTurn ? { statusLabel: '原任务限流，尚未交接' } : {}),
    ...(awaitingAnswer ? { awaitingAnswer: true } : {}),
    taskId: task.id,
    taskName: taskTitle,
    // Receipt time includes preparation before the task entered the durable queue.
    elapsedSeconds: state === 'queued' ? 0 : (Date.now() - task.startedAt!) / 1_000,
    ...(state === 'queued' && queuedAhead !== undefined ? { queuePosition: queuedAhead + 1 } : {}),
    // 卡住、排队受阻、待核对时用时不再累加，卡上改写「停在 HH:MM」：停在最后一次有动静的时刻。
    ...((recovery && state !== 'queued') || stalled ? { stoppedAt: task.events.at(-1)?.timestamp ?? task.startedAt } : {}),
    sessionId: task.sessionId,
    // 按钮能力按 runtime 实际状态注入。终态同样按能力表渲染，而不是一刀切 readOnly：
    // 失败/中断的这张卡就是用户唯一的入口，重试必须留在上面。
    turn: task.turn,
    ...(terminal && task.retryable !== undefined ? { retryable: task.retryable } : {}),
    // 结束后的过程卡收成一行，原因与按钮交给随后发的结果卡：只贴表情的模式下成功不会再发结果消息，
    // 失败、中断、取消总会发。
    ...(terminalPlan?.resultFollows ? { resultFollows: true } : {}),
    capabilities: { ...parts.cards.capabilitiesForTask(task), ...(recovery?.relaunch ? { canRelaunch: true } : {}), ...(recovery?.continueInPlace ? { canContinueInPlace: true } : {}), ...turnOptions?.capabilities },
    ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
    elements
  });
  if (outcome.delivered) { frame.renderedRevision = revision; frame.renderedAt = Date.now(); }
  if (task.progressFrozen) await notifyRecovery();
  return outcome;
}
