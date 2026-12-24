import { watchHandoffReceipts } from '../delivery/agent-handoff.js';
import type { CoordinatorState } from './state.js';
import { LarkRiskApprovals, riskContinuationText, riskMessageId } from './risk-approvals.js';
import { fromRecord } from './turn-record.js';
import { larkMessageAnchor } from '../inbox/message-anchor.js';
import type { LarkInboxRecord } from '../inbox/task-inbox.js';
import { larkTurnIdentityError } from '../inbox/task-inbox.js';
import { parseLarkSourceId, type ChannelMapping, type TaskRecord } from '@dutydeck/shared';
import { type StoredLarkConfig } from '../../bots/config.js';
import { isLarkDeterministicFailure } from '../api/gate.js';
import { larkRecoveryNoticeExpired, larkRedispatchMaxAgeMs } from './turn-redispatch.js';
import { terminalTaskStates } from '../cards/task-events.js';
import { larkGroupKey } from '../session/resolver.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { LarkTask, PersistedLarkCardTask } from './coordinator.js';
import { parseOptionalCardTask } from './persisted-card-task.js';
import { larkCardChannel } from './core.js';
import { larkTurnRequest, larkTurnRequestKey } from './turn-request.js';
import type { IntakeDependencies } from './inbound.js';
import type { LarkCoordinatorInbound } from './inbound.js';
import type { LarkMessageChanges } from './message-changes.js';
import type { LarkAgentCommands } from './agent-commands.js';
import type { LarkWorkflowRoutes } from './workflow-route.js';

/** 启动恢复一条入站消息瞬时失败后的重试间隔：30 秒起翻倍，最长 5 分钟；记录过了恢复年龄上限就不再重试。 */
const larkInboundRecoveryDelayMs = (attempt: number) => Math.min(30_000 * 2 ** (attempt - 1), 300_000);

/** 把一轮接到会话队尾，并在它收尾前留着 task.run：还没收尾就说不准会停在哪一步。run 自己处理失败。 */
export function trackLarkRun(task: LarkTask, run: () => Promise<void>) {
  const current: Promise<void> = task.group.tail.then(run).finally(() => { if (task.run === current) task.run = undefined; });
  task.run = task.group.tail = current;
}

export class LarkInboundStartup {
  constructor(
    private readonly state: CoordinatorState,
    private readonly parts: IntakeDependencies,
    private readonly calls:
      & Pick<LarkCoordinatorInbound, 'handle'>
      & Pick<LarkAgentCommands, 'agentCommandOrigin' | 'registerAgentCommandConfirm' | 'registerAgentSettingsConfirm'>
      & Pick<LarkWorkflowRoutes, 'workflowReply'>
      & {
        changes: LarkMessageChanges;
        registerReactionTaskConfirm: (appId: string) => void;
        pruneIgnoredInbox: (appId: string) => Promise<void>;
        scheduleIgnoredPrune: (appId: string) => void;
        routeCaptured: (record: LarkInboxRecord, config: StoredLarkConfig) => Promise<void>;
        enqueueInbound: (chatId: string, operation: () => Promise<void>) => Promise<void>;
      }
  ) {
    this.approvals = new LarkRiskApprovals(state, async (record, config) => {
      const prompt = riskContinuationText(record);
      const event: LarkMessageEvent = { ...record.event, messageId: riskMessageId(record.taskId), replyMessageId: larkMessageAnchor(record.event),
        content: JSON.stringify({ text: prompt }), messageType: 'text', parentId: undefined, authorization: { strength: 'explicit', via: 'answer_reply' } };
      await parts.core.inbox.seed(record.appId, event, { prompt, scopeId: record.scopeId, resources: [] }, { sessionId: record.sessionId, workflowRequestId: record.taskId });
      void this.calls.handle(event, config, true, true).catch(error => state.log.warn({ error, taskId: record.taskId }, '高危审批续跑投递待对账'));
    }, (...args) => parts.core.withholdNotice(...args));
  }

  readonly approvals: LarkRiskApprovals;
  /** 正在做启动恢复：只有这时才向飞书核对原消息有没有在停机期间撤回。 */
  starting = false;

  async requestRiskApproval(request: import('../agent-tools/command.js').LarkRiskRequest) {
    const { config, requested, scopeId } = await this.calls.agentCommandOrigin(request);
    const { operation } = request;
    const result = operation ? await this.approvals.operate({ ...request, operation }, config, requested, scopeId) : await this.approvals.request(request, config, requested, scopeId);
    this.parts.reconcile.scheduleReconcile();
    return result;
  }

  async initializeWorkflows(config: StoredLarkConfig) {
    this.state.reconcileConfig = config;
    const unsubscribe = this.state.runtime.onTaskRetry?.(session => {
      if (session.source === 'lark' && parseLarkSourceId(session.sourceId).appId === config.appId) this.parts.reconcile.scheduleReconcile();
    });
    if (unsubscribe) this.state.turnCleanups.add(unsubscribe);
    this.state.turnCleanups.add(watchHandoffReceipts(this.state.workflowOptions.store, config.appId, id => {
      const task = this.state.tasks.get(id);
      if (!task || terminalTaskStates.has(task.state)) this.parts.reconcile.scheduleReconcile();
      else if (task.state === 'running') void task.requestUpdate?.('running')
        .catch(error => this.state.log.warn({ error, taskId: id }, '交接状态将在下次进度更新时重试'));
    }));
    this.parts.core.applyReminderSettings(config);
    this.parts.cards.registerTurnDiffReview(config.appId);
    this.calls.registerAgentCommandConfirm(config.appId);
    this.calls.registerAgentSettingsConfirm(config.appId);
    this.calls.registerReactionTaskConfirm(config.appId);
    await this.parts.core.workflows.initialize(config.appId);
    await this.parts.reconcile.recoverAutoVerifications(config).catch(error => this.state.log.warn({ error, appId: config.appId }, '重启后收尾自动验证失败'));
    await this.calls.pruneIgnoredInbox(config.appId);
    // 入站恢复仍在监听建连之前、逐条完成：上次没处理完的旧请求先排进各自会话的队列，建连后新到的消息
    // （包括 /new）排在它们后面，不会反过来插队。单条记录失败只影响这一条，不让初始化抛出、不阻止建连；
    // 瞬时失败的记录交还后在后台重试，不占着建连。
    for (const record of await this.parts.core.inbox.orphanedCommands(config.appId)) {
      try {
        // 派给其他机器的任务已经落盘，会从记录里接着处理；提示重发反而会派出第二份。
        if (this.state.workflowOptions.nodeTasks?.owns(config.appId, record.event.messageId)) {
          await this.parts.core.inbox.update(record, { state: 'accepted', reason: 'command_handled' });
          continue;
        }
        await this.parts.core.inbox.update(record, { state: 'failed', error: '重启后无法确认命令是否完成；如未生效，请重新发送。' });
        const actor = record.event.senderOpenId;
        // 旧命令（larkRecoveryNoticeExpired）只记失败，不在群里回复。
        const receivedAt = Number(record.event.createTime) || Date.parse(record.receivedAt ?? '');
        if (actor && !larkRecoveryNoticeExpired(receivedAt) && await this.parts.core.currentAccess(config, record.event.chatId, record.event.chatType, actor, 'task.view_result')) {
          await this.calls.workflowReply(record.event, config, '重启后无法确认这条命令是否完成。如结果未生效，请重新发送该命令。', { failed: true }).catch(error => this.state.log.warn({ error }, '命令恢复回执发送失败'));
        }
      } catch (error) {
        this.state.log.warn({ error, messageId: record.event.messageId }, '重启后收尾命令记录失败，跳过这一条');
      }
    }
    this.starting = true;
    try {
      const { inbox } = this.parts.core;
      const pending = await inbox.recoverable(config.appId);
      for (const record of pending) await this.recoverInbound(record, config);
      const accepted = await inbox.cardRecoveryRecords(config.appId);
      for (const record of accepted) if (record.edit) await this.calls.changes.recoverReplacement(config, record)
        .catch(error => this.state.log.warn({ error, messageId: record.event.messageId }, '重启后核对排队内容的更换失败'));
      await this.recoverAcceptedCards(config);
      for (const { recalledAt, event: { messageId } } of [...pending, ...accepted]) if (recalledAt || this.state.tasks.has(messageId)) await this.calls.changes.recover(config, messageId)
        .catch(error => this.state.log.warn({ error, messageId }, '重启后处理原消息的变化失败'));
    } finally { this.starting = false; }
  }

  async recoverAcceptedCards(config: StoredLarkConfig, only?: ReadonlySet<string>) {
    const held = new Set<string>();
    if (!this.state.runtime.getAcceptedTask) return held;
    const records = only ? await Promise.all([...only].map(id => this.parts.core.inbox.lookup(config.appId, id))) : await this.parts.core.inbox.cardRecoveryRecords(config.appId);
    for (const record of records) {
      if (this.state.stopped || !record?.sessionId) continue;
      if (record.state === 'failed' && record.error === larkTurnIdentityError) {
        held.add(record.event.messageId);
        continue;
      }
      if (record.state !== 'accepted') continue;
      const id = record.event.messageId;
      try {
        const mapping = await this.state.cardMappings.get(larkCardChannel(config.appId), id);
        if (await this.recoverAcceptedCard(config, record, mapping) === false) held.add(id);
      } catch (error) {
        held.add(id);
        this.state.log.warn({ error, messageId: id }, '接回飞书任务卡失败，稍后重试');
      }
    }
    return held;
  }

  private async recoverAcceptedCard(config: StoredLarkConfig, record: LarkInboxRecord, mapping?: ChannelMapping) {
    const { event, sessionId } = record;
    const id = event.messageId;
    const saved = parseOptionalCardTask(mapping?.extra);
    if (record.taskId && saved?.runtime_task_id && record.taskId !== saved.runtime_task_id) {
      this.state.log.warn({ appId: config.appId, messageId: id, taskId: record.taskId, mappedTaskId: saved.runtime_task_id }, '飞书入站记录与卡片归属不符，等待核对');
      return false;
    }
    const taskId = record.taskId ?? saved?.runtime_task_id;
    const turn = record.turn ?? saved?.turn ?? 1;
    const scopeId = record.request?.scopeId ?? saved?.scope_id;
    const prompt = record.request?.prompt ?? saved?.prompt;
    if (!sessionId || !taskId) return;
    if (!scopeId || !event.senderOpenId || prompt === undefined) return false;
    const live = this.state.tasks.get(id);
    if (live && (live.runtimeTaskId !== taskId || live.turn !== turn || live.sessionId !== sessionId)) return;
    const mappingMatches = !mapping || saved && mapping.sessionId === sessionId && saved.app_id === config.appId
      && saved.chat_id === event.chatId && saved.sender_open_id === event.senderOpenId && saved.scope_id === scopeId
      && (saved.turn ?? 1) === turn
      && (!saved.card_message_id || !record.cardId || saved.card_message_id === record.cardId);
    if (mappingMatches && saved?.runtime_task_id === taskId && (live || terminalTaskStates.has(saved.state))) return;
    const request = larkTurnRequest(sessionId, config.appId, event, turn, prompt, record);
    const accepted = this.parts.runner.readAcceptedTurn(request, taskId);
    const runtimeTask = accepted.task;
    if (runtimeTask && !['running', 'queued'].includes(runtimeTask.status)) return;
    // During retry, reconciliation first moves the mapping and clears the previous attempt's result receipt.
    const retry = runtimeTask && this.state.runtime.getTaskManualRetry?.(sessionId, taskId);
    if (retry && saved?.runtime_task_id === taskId && retry.attemptId !== saved.retry_attempt_id) return;
    if (!mappingMatches) {
      this.state.log.warn({ appId: config.appId, messageId: id, turn, taskId }, '飞书入站记录与卡片归属不符，等待核对');
      return false;
    }
    if (!runtimeTask) return accepted.mismatch ? false : undefined;
    const source = await this.state.runtime.getSession(sessionId);
    const chat = parseLarkSourceId(source?.sourceId);
    if (accepted.mismatch || record.appId !== config.appId || source?.source !== 'lark'
      || chat.appId !== config.appId || chat.chatId !== event.chatId || chat.chatType !== event.chatType
      || taskId !== this.state.runtime.getAcceptedTaskByKey(request.namespace, sessionId, request.key)?.task.id) {
      this.state.log.warn({ appId: config.appId, messageId: id, turn, taskId, mismatch: accepted.mismatch }, '飞书入站记录与执行归属不符，等待核对');
      return false;
    }
    if (live) return (await this.parts.cards.saveCardTask(live)).saved;
    const effective = event.chatType === 'group' && this.state.groupManager ? await this.state.groupManager.resolved(config, event.chatId) : config;
    const adopted = await this.parts.core.inbox.adoptAccepted(record);
    if (!adopted || this.state.stopped || this.state.tasks.has(id)) return;
    const task = this.restoredTask(adopted, runtimeTask, effective, saved, { scopeId, prompt, turn: turn - 1 });
    trackLarkRun(task, () => this.parts.runner.runTurn(task).catch(error => this.attachFailed(task, error)));
  }

  /**
   * 排队中换过内容的一轮（或没换成、要接着跟踪的原来那轮）：沿用原来的卡接上账本里的任务。
   * live 是它在内存里的任务；没有时（重启后）按入站记录和卡片映射重建。
   */
  async attachReplacement(record: LarkInboxRecord, runtimeTask: TaskRecord, config: StoredLarkConfig, live?: LarkTask) {
    const { scopeId, prompt } = record.request!, turn = record.turn ?? 1;
    let task = live;
    if (!task) {
      const adopted = await this.parts.core.inbox.adoptAccepted(record);
      if (!adopted || this.state.stopped) return;
      const mapping = await this.state.cardMappings.get(larkCardChannel(config.appId), record.event.messageId);
      const effective = record.event.chatType === 'group' && this.state.groupManager ? await this.state.groupManager.resolved(config, record.event.chatId) : config;
      task = this.restoredTask(adopted, runtimeTask, effective, parseOptionalCardTask(mapping?.extra), { scopeId, prompt, turn });
    } else Object.assign(task, { event: { ...record.event, replyMessageId: task.event.replyMessageId }, inbox: record, prompt, runtimeTaskId: runtimeTask.id, turn, state: 'queued' });
    // 旧的一轮留下的交付和收口状态不带进来；卡片沿用。
    Object.assign(task, { retryMaterialPrompt: record.materials?.prompt ?? prompt, changeNote: record.changeNote, replaced: true, submissionStarted: false,
      cancelRequested: undefined, withdrawn: record.recalledAt ? 'recalled' : undefined, recovered: undefined, recallNote: undefined, finalMessageId: undefined, finalAttachmentMessageId: undefined,
      finalDeliveredTurn: undefined, finalDeliveryState: undefined, finalDeliveryError: undefined, finalDeliveryFirstFailedAt: undefined, finalElements: undefined,
      finalCardInput: undefined, lastSuccessfulElements: undefined, progressFrozen: task.progressUnupdatable } satisfies Partial<LarkTask>);
    await this.parts.cards.saveCardTask(task, 'queued');
    const attached = task;
    trackLarkRun(attached, async () => {
      if (attached.turn !== turn || attached.runtimeTaskId !== runtimeTask.id) return;
      Object.assign(attached, { turn: turn - 1, resumeTask: runtimeTask, restoring: true });
      await this.parts.runner.runTurn(attached).catch(error => this.attachFailed(attached, error));
    });
  }

  private attachFailed(task: LarkTask, error: unknown) {
    if (this.state.tasks.get(task.id) === task) this.state.tasks.delete(task.id);
    this.state.log.warn({ error, taskId: task.runtimeTaskId }, '恢复飞书任务交互失败');
    this.parts.reconcile.scheduleReconcile();
  }

  private restoredTask(record: LarkInboxRecord, runtimeTask: TaskRecord, effective: StoredLarkConfig, saved: PersistedLarkCardTask | undefined,
    { scopeId, prompt, turn }: { scopeId: string; prompt: string; turn: number }): LarkTask {
    const { event } = record, id = event.messageId, sessionId = record.sessionId!;
    const key = larkGroupKey(event, scopeId, effective.appId);
    const group = this.state.groupFor(key);
    const restored = saved && fromRecord(saved, { externalId: id, sessionId }, effective);
    const task: LarkTask = Object.assign(restored ?? { id, config: effective, resources: [], events: [], sessionId, startedAt: Date.parse(runtimeTask.createdAt) }, {
      event: { ...event, replyMessageId: saved?.anchor_message_id ? restored?.event.replyMessageId : event.replyMessageId },
      prompt, group, inbox: record, state: 'queued' as const, turn, scopeId, epoch: group.epoch ?? 0,
      ...(record.changeNote ? { changeNote: record.changeNote } : {}),
      ...(record.lineage?.review ? { launchOptions: record.request?.launchOptions } : {}),
      retryMaterialPrompt: restored?.retryMaterialPrompt ?? record.request?.materialPrompt, cardMessageId: restored?.cardMessageId ?? record.cardId,
      runtimeTaskId: runtimeTask.id, fallbackNote: restored?.fallbackNote ?? record.fallbackNote, resumeTask: runtimeTask, restoring: true });
    this.state.tasks.set(id, task);
    this.state.handledMessages.add(id);
    return task;
  }

  /** 启动恢复里瞬时失败、正在等待重试的入站消息，按消息记已重试次数。 */
  private readonly inboundRecoveryRetries = new Map<string, number>();

  /**
   * 恢复一条上次没处理完的入站消息。handle 会重新检查当前配置和成员身份，凭据从不重放。
   * - 超过恢复年龄上限：unrouted 静默 ignored；received 先按幂等键查执行账本（inboundTurnAccepted），
   *   已接收的照常重放接回结果；确认没接收的标 failed，给仍有权限的发送人提示重新发送；查不到的标 failed，
   *   只说结果未知，不说没有执行。旧消息（larkRecoveryNoticeExpired）不回。
   * - 平台明确拒绝（机器人不在群里、群已解散、没有权限）：标 failed 并写原因，重试也不会成功。
   * - 网络、5xx、超时这类瞬时失败：交还记录，退避后在后台重试，不丢；过了年龄上限按上一条收口。
   */
  async recoverInbound(record: LarkInboxRecord, config: StoredLarkConfig) {
    if (this.state.stopped) return;
    const messageId = record.event.messageId;
    const receivedAt = record.state === 'unrouted' ? Date.parse(record.receivedAt ?? '') : Number(record.event.createTime) || Date.parse(record.receivedAt ?? '');
    if (Date.now() - receivedAt > larkRedispatchMaxAgeMs) {
      this.inboundRecoveryRetries.delete(messageId);
      const hours = larkRedispatchMaxAgeMs / 3_600_000;
      try {
        if (record.state === 'unrouted') {
          await this.parts.core.inbox.update(record, { state: 'ignored', reason: 'backlog_expired' });
          this.calls.scheduleIgnoredPrune(config.appId);
          return;
        }
        const accepted = await this.inboundTurnAccepted(record, config);
        if (accepted !== true) {
          const unknown = accepted === undefined;
          await this.parts.core.inbox.update(record, { state: 'failed', reason: 'backlog_expired',
            error: unknown ? `重启后超过 ${hours} 小时，无法确认是否已执行，不再自动执行。` : `重启后超过 ${hours} 小时仍未执行，不再自动执行。` });
          const actor = record.event.senderOpenId;
          if (actor && !larkRecoveryNoticeExpired(receivedAt) && await this.parts.core.currentAccess(config, record.event.chatId, record.event.chatType, actor, 'task.view_result')) {
            await this.calls.workflowReply(record.event, config, unknown
              ? `服务重启后无法确认这条请求是否已经执行，且已超过 ${hours} 小时，不会自动重发。请先核对结果，如仍需要再重新发送。`
              : `服务重启后，这条请求已超过 ${hours} 小时没有执行，不会再自动执行。如仍需要，请重新发送。`,
              { failed: true, taskName: unknown ? '请求结果未知' : '请求未执行' });
          }
          return;
        }
      } catch (error) {
        this.state.log.warn({ error, messageId }, '过期的入站记录收尾失败');
        return;
      }
    }
    try {
      if (record.state === 'unrouted') await this.calls.routeCaptured(record, config);
      // The review seed is a bot-created topic with no @ mention. The durable
      // confirmation wakes it again, while dispatch still rechecks consent.
      else await this.calls.handle(record.event, config, true, Boolean(record.lineage?.review));
      this.inboundRecoveryRetries.delete(messageId);
      return;
    } catch (error) {
      try {
        // 失败可能发生在路由或认领前后：仅交还库中仍待处理的 unrouted/received。
        const current = await this.parts.core.inbox.reload(record);
        if (current?.state !== 'received' && current?.state !== 'unrouted') return;
        const reason = error instanceof Error ? error.message : String(error);
        if (isLarkDeterministicFailure(error)) {
          this.inboundRecoveryRetries.delete(messageId);
          await this.parts.core.inbox.update(current, { state: 'failed', error: reason });
          this.state.log.warn({ error, messageId }, '重启恢复的入站消息被飞书明确拒绝，已标记失败');
          return;
        }
        const released = await this.parts.core.inbox.release(current);
        if (!released) return;
        const attempt = (this.inboundRecoveryRetries.get(messageId) ?? 0) + 1;
        this.inboundRecoveryRetries.set(messageId, attempt);
        const delayMs = larkInboundRecoveryDelayMs(attempt);
        const cancel = () => { clearTimeout(timer); this.state.turnCleanups.delete(cancel); };
        const timer = setTimeout(() => {
          cancel();
          void this.calls.enqueueInbound(released.event.chatId, async () => {
            if (this.state.stopped) return;
            const latest = await this.parts.core.inbox.reload(released);
            // 等待期间被别的路径认领（例如同一条消息被再次推送）或已收口：不再重试。
            if (this.state.stopped || (latest?.state !== 'received' && latest?.state !== 'unrouted') || latest.boot) return;
            this.state.handledMessages.delete(messageId);
            await this.recoverInbound(latest, config);
          }).catch(retryError => this.state.log.error({ error: retryError, messageId }, '重试恢复入站消息失败'));
        }, delayMs);
        timer.unref?.();
        this.state.turnCleanups.add(cancel);
        this.state.log.warn({ error, messageId, attempt, retryInMs: delayMs }, '重启恢复入站消息暂时失败，稍后重试');
      } catch (settleError) {
        this.state.log.error({ error: settleError, cause: error, messageId }, '重启恢复入站消息失败后收口出错');
        return;
      }
    }
  }

  /**
   * 入站记录当前这一轮有没有被 runtime 接收。派发前一定先写会话和轮次，没写过就没有派发；
   * 写过时按这一轮的幂等键查执行账本。没有账本、会话或读取失败时返回 undefined（结果未知）。
   */
  private async inboundTurnAccepted(record: LarkInboxRecord, config: StoredLarkConfig): Promise<boolean | undefined> {
    const { sessionId, turn } = record;
    if (!sessionId || !turn) return false;
    if (!this.state.runtime.getAcceptedTask) return undefined;
    try {
      if (!await this.state.runtime.getSession(sessionId)) return undefined;
      const key = larkTurnRequestKey(config.appId, record.event.messageId, turn);
      return Boolean(this.state.runtime.getAcceptedTaskByKey('runtime', sessionId, key));
    } catch (error) {
      this.state.log.warn({ error, messageId: record.event.messageId }, '重启后查询入站请求的执行记录失败，按结果未知处理');
      return undefined;
    }
  }
}
