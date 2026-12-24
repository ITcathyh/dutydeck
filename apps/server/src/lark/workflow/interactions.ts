import { isTopicMuted } from '../session/topic-mute.js';
import { relayAskGroupAnswerText, relayDiffDigest, relayDiffSummary, type RelayAskChoice, type RelayAskQuestion, type RelayAskBroker, type RelayDeferredAsk } from '@dutydeck/relay';
import { renderGroupMention, isGroupChat, isBotSenderType } from '../../bots/card-mentions.js';
import {
  type ConfigRepository,
  type PolicyAction,
  type PermissionRequestData,
  type AgentEvent,
  type DeferredQuestionStatus,
  deferredQuestionLabels,
  permissionDisplayText,
  permissionDisclosureNotice,
  permissionDetails,
  timeLoop,
  clearTaskReportSafely,
  freeTextInputViolation,
  freeTextInputMaxLength,
  latestTaskForPlan,
  cleanPermissionRejectReason,
  permissionRejectReasonMaxLength
} from '@dutydeck/shared';
import type {
  LarkInteraction,
  LarkWorkspaceApprovals,
  LarkWorkflowInteractionsOptions,
  LarkWorkflowUrgentOptions,
  LarkInteractionContext,
  LarkAutoApprovalSource
} from './types.js';
import { LarkServiceError, type LarkCardService } from '../api/client.js';
import { isLarkDeterministicFailure, larkFailureKind } from '../api/gate.js';
import { randomUUID, createHash } from 'node:crypto';
import type { ListenerLog, LarkMessageEvent } from '../listener/listener.js';
import { LarkUrgentManager, type LarkUrgentCheckResult } from './urgent.js';
import type { LarkPermissionControl, LarkQueries, LarkRecovery, LarkRuntimeReliability } from '../listener/runtime.js';
import { readLarkRuntimeTask } from '../listener/runtime.js';
import {
  pastDeadline,
  shanghaiClock,
  timeoutHours,
  rejectReasonSummary,
  withRejectReason,
  hasDeadline,
  larkPermissionTimeoutMs,
  larkPermissionReminderAfterMs,
  maxMentionedApprovers,
  larkPermissionTimeoutReason,
  clearOfHighRisk,
  permissionDigest,
  sessionAllowKey,
  approvalMentionWindowMs,
  workspaceRuleNotice,
  permissionDeadlineNotice,
  confirmationDeadline,
  workspaceRuleLabel
} from './permission-policy.js';
import { planStaleText, planClosedText, planPendingElements, type LarkPlanDecision } from '../coordinator/plan-flow.js';
import { describeLarkTaskRecovery } from '../coordinator/task-recovery.js';
import { formatUnknownTaskTime as deadlineText } from '../../tasks/resolution.js';
import { readLarkConfig } from '../../bots/config.js';
import {
  questionElement,
  intentElements,
  button,
  rejectReasonForm,
  multipleChoiceForm,
  singleChoiceElements,
  otherAnswerForm,
  freeTextForm,
  askChoiceLabels,
  askFullTextNotice,
  structuredCardBudgetHeadroomBytes,
  askFullText,
  askChoiceName,
  groupAnswerForm
} from './ask-cards.js';
import { isLarkMessageUnupdatable, type LarkCardElement } from '../cards/renderer-errors.js';
import { permissionIntent } from '../coordinator/permission-intent.js';
import { safeLarkWebUrl } from '../../bots/card/card-actions.js';
import { larkMessageAnchor } from '../inbox/message-anchor.js';
import type { LarkInboxRecord } from '../inbox/task-inbox.js';
import { buildLarkCard, larkCardRequestBytes, larkCardSafeLimits } from '../cards/layout.js';
import { countCardComponents } from '../../bots/card/card-elements.js';
import { sendLarkFile } from '../delivery/result-delivery.js';
import { escapeLarkPromptEcho } from '../coordinator/queue-summary.js';
import { larkCommandEcho } from '../commands/commands.js';
import { redactTraceText } from '../../platform/secret-redaction.js';

export { countCardComponents } from '../../bots/card/card-elements.js';

/** 差异提问的引用回复只认可见标签或序号，二者必须指向唯一选项。普通提问也认提交值。 */
const matchChoice = (choices: RelayAskChoice[], text: string, visibleOnly = false) => {
  const reply = text.trim().toLowerCase();
  if (visibleOnly) {
    const matches = choices.filter((item, index) => [item.label.trim(), askChoiceName(item.label), String(index + 1)].some(candidate => candidate.toLowerCase() === reply));
    return matches.length === 1 ? matches[0]!.value ?? matches[0]!.label : undefined;
  }
  const choice = choices.find((item, index) => [item.label, item.value ?? item.label, String(index + 1)].some(candidate => candidate.trim().toLowerCase() === reply))
    ?? choices.find(item => askChoiceName(item.label).toLowerCase() === reply);
  return choice ? choice.value ?? choice.label : undefined;
};
/** 多题表单的逐题答案；有题没答或选项不对时抛错，卡保持待回答。withOther=false 的卡没有文字输入，带了也不采纳。 */
const groupAnswers = (questions: RelayAskQuestion[], group: Array<{ selected: string[]; other: string }>, withOther: boolean, text = (choice: RelayAskChoice) => choice.value ?? choice.label) => {
  const filled = questions.map((question, index) => {
    const values = question.choices.map(choice => choice.value ?? choice.label);
    const selected = [...new Set(group[index]?.selected ?? [])];
    const other = withOther ? group[index]?.other.trim() ?? '' : '';
    if (selected.some(value => !values.includes(value)) || !question.multiple && selected.length > 1) throw new LarkServiceError('LARK_ANSWER_CHOICE_INVALID', '提交的选项已失效，请重新选择，或引用本卡片直接回复答案。', 400);
    if (other && freeTextInputViolation(other, freeTextInputMaxLength)) throw new LarkServiceError('LARK_ANSWER_TOO_LONG', `第 ${index + 1} 题的其他答案不能超过 ${freeTextInputMaxLength} 个字符。`, 400);
    const picked = question.choices.filter(choice => selected.includes(choice.value ?? choice.label)).map(text).join('、');
    return picked && other ? `所选项：${picked}\n补充文字：${other}` : picked || other;
  });
  const missing = filled.flatMap((answer, index) => answer ? [] : [index + 1]);
  if (missing.length) throw new LarkServiceError('LARK_ANSWER_EMPTY', `第 ${missing.join('、')} 题还没有回答，请填完再提交。`, 400);
  return filled;
};
/** 这句话对不对得上某个选项。 */
export const matchesAskChoice = (choices: RelayAskChoice[], text: string) => matchChoice(choices, text) !== undefined;
const answerOutcome = (record: LarkInteraction) => record.adhdMode === true && record.answerLabel
  ? `已${escapeLarkPromptEcho(record.answerLabel).replace(/[\\\[\]*_~\x60|]/g, '\\$&').replace(/[\r\n]+/g, ' ')}` : '已回答';
const mentions = (openIds: string[]) => openIds.map(renderGroupMention).filter(Boolean).join(' ');
const interactionPrefix = 'lark.interaction.';
const prefix = (appId: string) => `${interactionPrefix}${appId}.`;
/** 只读：所有机器人下仍在等人点按钮的计划卡与验收卡。「待处理」汇总用，是否仍有效由调用方对照任务状态判断。 */
export async function listPendingLarkDecisionCards(store: Pick<ConfigRepository, 'list'>): Promise<LarkInteraction[]> {
  return (await store.list!(interactionPrefix)).map(row => JSON.parse(row.value) as LarkInteraction)
    .filter(record => (record.kind === 'plan' || record.kind === 'result') && record.state === 'pending');
}
export function deferredQuestionStatus(record: LarkInteraction, continuation?: LarkInboxRecord, now = Date.now()): DeferredQuestionStatus | undefined {
  // 重新发起过的旧确认不再代表这条任务的状态，以新的那条为准。
  if (record.kind !== 'ask' || !record.durable || record.reissuedAs) return;
  if (record.state === 'pending') return confirmationDeadline(record) <= now ? 'expired' : 'awaiting_answer';
  if (record.state === 'expired') return record.timedOutAt ? 'expired' : 'closed';
  if (record.state !== 'resolving' && record.state !== 'answered') return;
  // The synthetic inbox seed acknowledges the answer. Only runtime admission assigns its task ID.
  if (continuation?.workflowRequestId === record.id && continuation.appId === record.appId
    && continuation.sessionId === record.sessionId && continuation.event.messageId === `confirmation_${record.id}`
    && continuation.event.chatId === record.event.chatId && continuation.event.senderOpenId === record.actorId) {
    if (continuation.taskId && continuation.taskId !== record.taskId) return 'continued';
    if (continuation.state === 'failed' || continuation.state === 'ignored') return 'closed';
  }
  return 'answer_received';
}

export async function readDeferredQuestionContinuations(store: Pick<ConfigRepository, 'list'>, appId: string, sessionId?: string) {
  // SQLite reads a single primary-key range containing only these synthetic requests.
  const rows = await store.list?.(`lark.inbox.${appId}.confirmation_`) ?? [];
  const receipts = new Map<string, LarkInboxRecord>();
  for (const row of rows) {
    const record = JSON.parse(row.value) as LarkInboxRecord;
    if (record.workflowRequestId && (!sessionId || record.sessionId === sessionId)) receipts.set(record.workflowRequestId, record);
  }
  return receipts;
}

export async function readDeferredQuestionStatuses(
  store: Pick<ConfigRepository, 'listByJsonField' | 'list'>, appId: string, sessionId: string, taskIds: string[]
): Promise<Map<string, DeferredQuestionStatus>> {
  const states = new Map<string, DeferredQuestionStatus>();
  const now = Date.now();
  let continuations: Awaited<ReturnType<typeof readDeferredQuestionContinuations>> | undefined;
  for (let i = 0; i < taskIds.length && store.listByJsonField; i += 500) {
    const rows = await store.listByJsonField(prefix(appId), { field: 'taskId', values: taskIds.slice(i, i + 500), sessionId });
    for (const row of rows) {
      const record = JSON.parse(row.value) as LarkInteraction;
      if (record.appId !== appId || record.sessionId !== sessionId) continue;
      if (record.durable && (record.state === 'answered' || record.state === 'resolving')) {
        continuations ??= await readDeferredQuestionContinuations(store, appId, sessionId);
      }
      const status = deferredQuestionStatus(record, continuations?.get(record.id), now);
      if (status) states.set(record.taskId, status);
    }
  }
  return states;
}

const stale = () => new LarkServiceError('LARK_INTERACTION_EXPIRED', '此操作已处理或失效。请发送 `/status` 查看任务状态，不要重复操作旧卡。', 409);
/** Only these runtime events can create or close a workflow card. */
export function isLarkWorkflowEvent(event: AgentEvent): boolean {
  if (event.type === 'permission_request') return true;
  if (event.type !== 'text') return false;
  const relay = (event.data as { relay?: unknown } | undefined)?.relay;
  return relay === 'ask' || relay === 'answer';
}

/** Persisted cards identify a live waiter; history never recreates executable approvals. */
export class LarkWorkflowInteractions {
  readonly boot = randomUUID();
  private closed = false;
  private repairWait?: { timer: NodeJS.Timeout; release(): void };
  private repairCancelled = false;
  private readonly closedCards = new Set<string>();
  private readonly closingCards = new Map<string, Promise<void>>();
  private readonly deferredCloses = new Map<string, { active: number; timer?: NodeJS.Timeout }>();
  private readonly deferredCloseMs: number;
  private readonly log?: Pick<ListenerLog, 'warn'>;
  private readonly delivering = new Set<string>();
  private readonly retryAfter = new Map<string, number>();
  urgentManager?: LarkUrgentManager;
  /** 当前生效的加急设置签名；相同就不重建 manager，避免每次对账都丢掉内存去重。 */
  private urgentSignature?: string;
  /** 「本会话允许」的命令只记在内存里，按会话存精确匹配键：服务重启或换了会话都不再生效。 */
  private readonly sessionAllowed = new Map<string, Set<string>>();
  /** 每个任务上一次在审批卡上 @ 人的时间。 */
  private readonly approvalMentionedAt = new Map<string, number>();
  /** 正在按「本会话允许」自动批准的请求，重复事件不再重复提交。 */
  private readonly autoApproving = new Set<string>();
  private readonly approverCandidates?: (record: LarkInteraction) => Promise<string[]>;
  private readonly workspaceApprovals?: LarkWorkspaceApprovals;
  private readonly authorizeWorkspaceRule?: (record: LarkInteraction, actor: string) => Promise<boolean>;
  private readonly onConfirmation?: (record: LarkInteraction) => Promise<void>;
  private readonly withhold?: LarkWorkflowInteractionsOptions['withhold'];
  private readonly confirmationAvailable?: (record: LarkInteraction, checkAccess?: boolean) => Promise<boolean>;
  private readonly confirming = new Set<string>();
  private readonly onPlanDecision?: (record: LarkInteraction) => Promise<void>;
  /** 每个 App 一个计时器，处理计划卡截止/提醒和终态卡关闭重试；无活跃任务时也能恢复。 */
  private readonly planTimers = new Map<string, NodeJS.Timeout>();
  constructor(
    private readonly store: ConfigRepository,
    private readonly runtime: LarkPermissionControl & Pick<LarkQueries, 'getEvents' | 'getTask' | 'getTasks' | 'isQueueHeld' | 'getTurnStall'> & Pick<LarkRecovery, 'getTaskRecovery'> & Pick<LarkRuntimeReliability, 'isRiskContinuation'>,
    private readonly service: LarkCardService,
    private readonly broker: RelayAskBroker | undefined,
    private readonly authorize: (record: LarkInteraction, actor: string, action: PolicyAction) => Promise<boolean>,
    options?: LarkWorkflowInteractionsOptions
  ) {
    if (!store.compareAndSet || !store.list) throw new Error('Lark workflows require persistent CAS and prefix listing');
    this.configureUrgent(options?.urgent, options?.urgentManager);
    this.approverCandidates = options?.approverCandidates;
    this.workspaceApprovals = options?.workspaceApprovals;
    this.authorizeWorkspaceRule = options?.authorizeWorkspaceRule;
    this.onPlanDecision = options?.onPlanDecision;
    this.onConfirmation = options?.onConfirmation;
    this.withhold = options?.withhold;
    this.confirmationAvailable = options?.confirmationAvailable;
    this.log = options?.log;
    this.deferredCloseMs = options?.deferredCloseMs ?? 1_000;
  }

  /**
   * 按当前配置决定要不要加急，以及用什么阈值。
   *
   * 加急开关在 Bot 配置里，而构造协调器时还读不到配置，所以必须能在拿到配置之后再落一次；
   * 传 false / undefined 会把已有的 manager 撤掉——把开关关掉的人期待的正是「立刻不再发」。
   * 设置没变时保留原 manager，否则每次对账重建都会丢掉它的内存去重。
   */
  configureUrgent(urgent: boolean | LarkWorkflowUrgentOptions | undefined, urgentManager?: LarkUrgentManager) {
    const enabled = typeof urgent === 'boolean'
      ? urgent
      : (typeof urgent === 'object' && urgent !== null && urgent.enabled !== false);
    if (!enabled) { this.urgentManager = undefined; this.urgentSignature = undefined; return; }
    const config = typeof urgent === 'object' && urgent !== null ? urgent : {};
    const signature = JSON.stringify([config.thresholdMs ?? null, config.maxPerHourPerChat ?? null, config.quietHours ?? null, Boolean(urgentManager)]);
    if (this.urgentManager && this.urgentSignature === signature) return;
    this.urgentSignature = signature;
    this.urgentManager = urgentManager ?? new LarkUrgentManager({
      service: this.service,
      thresholdMs: config.thresholdMs,
      maxPerHourPerChat: config.maxPerHourPerChat,
      quietHours: config.quietHours,
      onUrged: async (record, urgentAt) => {
        try {
          const current = await this.store.get(this.key(record));
          if (!current) return;
          const parsed = JSON.parse(current) as LarkInteraction;
          const next = { ...parsed, urgentAt };
          await this.store.compareAndSet!(this.key(record), current, JSON.stringify(next));
        } catch { /* best effort */ }
      }
    });
  }
  private key(record: Pick<LarkInteraction, 'appId' | 'id'>) { return prefix(record.appId) + record.id; }
  async list(appId: string): Promise<LarkInteraction[]> {
    return (await this.store.list!(prefix(appId))).map(row => JSON.parse(row.value));
  }
  async listForTask(appId: string, taskId: string): Promise<LarkInteraction[]> {
    const records: LarkInteraction[] = this.store.listByJsonField
      ? (await this.store.listByJsonField(prefix(appId), { field: 'taskId', values: [taskId] })).map(row => JSON.parse(row.value))
      : await this.list(appId);
    return records.filter(record => record.taskId === taskId);
  }
  async get(appId: string, id: string): Promise<LarkInteraction | undefined> {
    const raw = await this.store.get(this.key({ appId, id }));
    return raw ? JSON.parse(raw) as LarkInteraction : undefined;
  }
  async initialize(appId: string) {
    for (let record of await this.list(appId)) {
      record = await this.refreshPermissionDecision(record);
      if (record.durable && ['pending', 'resolving'].includes(record.state)) {
        await this.reconcileConfirmation(record).catch(error => this.log?.warn({ error, requestId: record.id }, 'Recovering durable confirmation failed'));
        continue;
      }
      const relay = record.kind === 'ask' ? this.broker?.get(record.nativeId) : undefined;
      if (relay?.mode === 'return-answer') {
        if (relay.status === 'answered') {
          record = await this.move(record, 'answered', undefined, this.askAttribution(record, relay.handledBy));
          await this.renderClosed(record, await this.closedMessage(record));
          continue;
        }
        if (await this.live(record, true)) {
          if (record.state === 'resolving') await this.move(record, 'pending', undefined);
          else if (record.state === 'expired') await this.restorePendingAsk(record);
          continue;
        }
      }
      if (record.kind === 'plan' && record.state === 'resolving') {
        // 上个进程提交决定到一半：重新提交（幂等）后收尾。
        await this.finishPlan(record).catch(() => undefined);
        continue;
      }
      if (record.kind === 'plan' && record.state === 'pending' && !pastDeadline(record)) continue;
      if (record.kind !== 'result' && !['pending', 'resolving'].includes(record.state)) {
        await this.renderClosed(record, await this.closedMessage(record));
      } else if (record.state === 'pending' && pastDeadline(record)) {
        // 截止时间在停机或协调器重建期间已过：按持久化的 expiresAt 补做超时处理，执行端仍挂着这条请求时一并拒绝。
        await this.timeoutPermission(record);
      } else if (record.kind !== 'result' && ['pending', 'resolving'].includes(record.state)) {
        // 快照与 move 之间记录可能已被旧协调器的 in-flight 终态处理移走（stop 不拦截
        // detached 续跑）；那种情况下重启收敛的目标已经达成，重读确认后不再重复处理，
        // 绝不能把别人的 resolved 决议倒回 expired。
        let target: LarkInteraction;
        try { target = await this.move(record, 'expired'); }
        catch (error) {
          if (!(error instanceof LarkServiceError) || error.code !== 'LARK_INTERACTION_EXPIRED') throw error;
          const current = await this.store.get(this.key(record));
          if (!current) continue;
          const stored = JSON.parse(current) as LarkInteraction;
          if (!['pending', 'resolving'].includes(stored.state)) continue;
          target = stored;
        }
        await this.renderClosed(target, await this.expiryMessage(target));
      }
    }
    await this.schedulePlanCheck(appId);
  }
  private askAttribution(record: LarkInteraction, handledBy?: string): Partial<LarkInteraction> {
    if (!handledBy) return {};
    return handledBy === record.actorId ? { handledBy: undefined } : { handledBy, actorId: undefined };
  }
  private async expiryMessage(record: LarkInteraction) {
    if (record.durable && record.timedOutAt) {
      const where = isGroupChat(record.event.chatType) ? '在原对话 @机器人'
        : record.event.threadId || (await readLarkConfig(this.store, record.appId, { readOnly: true }).catch(() => undefined))?.p2pMode === 'thread'
          ? '在原话题' : '在这段私聊中';
      if (record.reissuedAs) return '已过期，没有执行。已经重新发起，请在新的确认卡上选择。';
      if (record.reissuable) return `已过期，没有执行。点「重新发起」会按原来的内容再出一张确认卡，选了才会执行；也可以${where}发一条新消息，说明要继续的事项和你的选择。`;
      return `已过期。此卡没有触发续跑。若要继续，请${where}发一条新消息，说明要继续的事项和你的选择。`;
    }
    if (record.kind === 'ask' && record.adhdMode === true) return record.timedOutAt ? '已过期，未执行' : '已结束，未执行';
    // 超时的时刻就是截止时间：停机期间到期、重启后才补做的，也按截止时间写。
    if (record.timedOutAt && record.expiresAt) return `超时自动拒绝 · ${shanghaiClock(Date.parse(record.expiresAt))}\n\n超过 ${timeoutHours} 小时未处理，这次操作没有执行，不再接受批准；需要的话请重新发起。`;
    if (record.kind === 'plan') return planStaleText;
    const task = await readLarkRuntimeTask(this.runtime, record.sessionId, record.taskId);
    const recovery = task && ['queued', 'reconcile_required', 'legacy_unresolved'].includes(task.status) ? await describeLarkTaskRecovery(this.runtime, record.sessionId, record.taskId, task.status) : undefined;
    if (recovery?.blocked || recovery?.label === '已核对，结果未确认') {
      return `此请求已失效，不再接受回答或批准。\n\n${recovery.markdown}`;
    }
    const deadline = record.expiresAt ? `回答截止时间：${deadlineText(record.expiresAt)}。\n\n` : '';
    // 普通提问：引用这张旧卡回复会被拦（这段文字也是被拦时的回复），所以只指向发新消息；话题里不 @ 的消息过期后不再被接住。
    // 私聊按话题分会话（p2pMode=thread）时顶层新消息会开新会话，所以私聊里提问卡在话题中或按话题分会话时指向本话题。
    if (record.kind === 'ask' && !record.durable) {
      const send = isGroupChat(record.event.chatType) ? '在本话题 @机器人 发新消息'
        : record.event.threadId || (await readLarkConfig(this.store, record.appId, { readOnly: true }).catch(() => undefined))?.p2pMode === 'thread'
          ? '在本话题里发新消息' : '直接发新消息';
      // 只有提问真的到了截止时间才说没等到回答；任务结束、会话停止等其他原因按中性说法。
      return this.broker?.get(record.nativeId)?.status === 'expired'
        ? `${deadline}超时没等到回答，这个提问已失效，Agent 没有收到答案。要补充答案，请${send}，Agent 会收到你的补充。发送 /status 查看任务状态。`
        : `${deadline}此请求已失效，不再接受回答。发送 /status 查看任务状态；还要补充的话，请${send}。`;
    }
    return `${deadline}此请求已失效，不再接受回答或批准。发送 /status 查看任务状态，不要回复这张旧卡。`;
  }
  /** Heartbeats also repair persisted cards whose broker waiter has already ended. */
  async reconcile(appId: string, taskId?: string) {
    let unresolved = 0;
    for (let record of taskId ? await this.listForTask(appId, taskId) : await this.list(appId)) {
      if (record.kind === 'result') continue;
      const receipt = await this.permissionReceipt(record);
      record = await this.refreshPermissionDecision(record, receipt);
      if (record.durable && ['pending', 'resolving'].includes(record.state)) {
        // 已发出、等人点的确认不算未收敛：截止时间由 schedulePlanCheck 定时唤醒。
        try { record = await this.reconcileConfirmation(record); if (record.state === 'pending' && !record.cardId) unresolved++; }
        catch (error) { this.log?.warn({ error, requestId: record.id }, 'Reconciling durable confirmation failed'); unresolved++; continue; }
      }
      if (record.kind === 'ask' && !record.durable && (['pending', 'expired'].includes(record.state) || record.state === 'resolving' && record.boot !== this.boot)) {
        const ask = this.broker?.get(record.nativeId);
        if (ask?.status === 'answered') record = await this.move(record, 'answered', undefined, { closeMessage: undefined, cardClosedAt: undefined, closeAttempts: 0, closeRetryAt: undefined, ...this.askAttribution(record, ask.handledBy) });
        else if (ask?.status === 'pending' && ask.mode === 'return-answer' && record.state === 'resolving' && await this.live(record, true)) record = await this.move(record, 'pending', undefined);
        else if (ask?.status === 'pending' && record.state === 'expired' && await this.live(record, true)) record = await this.restorePendingAsk(record);
      }
      if (record.state === 'pending' && !await this.live(record, true)) {
        // Runtime hides a permission while its decision is being submitted.
        // A still-running task with a pending receipt has no expiry evidence.
        if (record.kind === 'permission' && record.boot === this.boot && receipt?.status === 'pending'
          && (await readLarkRuntimeTask(this.runtime, record.sessionId, record.taskId))?.status === 'running') continue;
        if (record.kind === 'ask' && this.broker?.get(record.nativeId)?.status === 'answering') continue;
        try { record = await this.move(record, 'expired'); } catch { continue; }
      }
      if (record.state === 'pending') record = await this.enforcePermissionDeadline(record);
      if (!['pending', 'resolving'].includes(record.state) && !await this.renderClosed(record, await this.closedMessage(record))) {
        const current = await this.current(record);
        if ((current.closeAttempts ?? 0) < 5) unresolved++;
      }
    }
    if (!taskId) await this.schedulePlanCheck(appId);
    if (this.urgentManager) {
      await this.checkAndUrgePending(appId).catch(() => undefined);
    }
    return unresolved;
  }
  async checkAndUrgePending(appId: string, options?: { now?: number }): Promise<LarkUrgentCheckResult> {
    if (!this.urgentManager) return { checked: 0, urged: [], skippedRateLimited: [], skippedNotEligible: [], skippedQuietHours: [], failed: [] };
    const records = await this.list(appId);
    return this.urgentManager.checkAndUrge(records, options?.now);
  }
  private async permissionReceipt(record: LarkInteraction): Promise<PermissionRequestData | undefined> {
    if (record.kind !== 'permission' || record.timedOutAt || !['pending', 'resolving', 'expired'].includes(record.state)) return undefined;
    if (this.runtime.getLatestPermissionRequest) {
      const event = await this.runtime.getLatestPermissionRequest(record.sessionId, record.taskId, record.nativeId);
      return event?.data as PermissionRequestData | undefined;
    }
    const events = await this.runtime.getEvents?.(record.sessionId);
    const event = events?.slice().reverse().find(event => event.type === 'permission_request' && event.taskId === record.taskId
      && (event.data as PermissionRequestData).id === record.nativeId);
    return event?.data as PermissionRequestData | undefined;
  }
  private async refreshPermissionDecision(record: LarkInteraction, ...receipts: [PermissionRequestData?]) {
    // An explicitly supplied undefined means this reconciliation already queried.
    const receipt = receipts.length ? receipts[0] : await this.permissionReceipt(record);
    if (receipt?.status !== 'approved' && receipt?.status !== 'rejected') return record;
    for (let attempt = 0; attempt < 3; attempt++) {
      // Finish any older expiry PATCH before writing the accepted decision, so
      // a delayed provider response cannot replace the final approval card.
      await this.closingCards.get(record.id);
      const current = await this.current(record);
      if (this.closingCards.has(record.id)) continue;
      if (current.timedOutAt || ['approved', 'rejected'].includes(current.state)
        || current.state === 'resolving' && current.boot === this.boot) return current;
      try {
        return await this.move(current, receipt.status, undefined, { ...(receipt.handledBy ? { handledBy: receipt.handledBy, actorId: undefined } : {}), closeMessage: undefined, cardClosedAt: undefined, closeAttempts: 0, closeRetryAt: undefined,
          ...(receipt.status === 'rejected' && receipt.reason ? { rejectReason: rejectReasonSummary(receipt.reason) } : {}) });
      } catch (error) {
        if (!(error instanceof LarkServiceError) || error.code !== 'LARK_INTERACTION_EXPIRED') throw error;
      }
    }
    return this.current(record);
  }
  private async closedMessage(record: LarkInteraction) {
    if (record.state === 'expired') return this.expiryMessage(record);
    if (record.closeMessage && !(record.durable && record.state === 'answered') && (record.state !== 'answered' || !record.answerLabel || record.closeMessage.startsWith(answerOutcome(record)))) return record.closeMessage;
    const actor = isGroupChat(record.event.chatType) && record.actorId ? renderGroupMention(record.actorId) : undefined;
    const outcome = record.kind === 'plan'
      ? ({ approved: '已批准', needs_changes: '已提修改意见', rejected: '已取消' } as Record<string, string>)[record.state]
      : ({ answered: answerOutcome(record), approved: '已允许', rejected: '已拒绝' } as Record<string, string>)[record.state];
    return [withRejectReason([outcome ?? '已处理', record.handledBy ? `已处理（经 ${record.handledBy}）` : undefined, actor, shanghaiClock(Date.parse(record.updatedAt))].filter(Boolean).join(' · '), record.state === 'rejected' ? record.rejectReason : undefined),
      ...(record.kind === 'plan' ? [planClosedText(record)] : []),
      ...(record.durable && record.state === 'answered' ? ['**已收到答复** · 后续进度见原对话消息。'] : [])].join('\n\n');
  }
  private async renderClosed(record: LarkInteraction, message: string) {
    if (!record.cardId || record.kind === 'result') return true;
    if (this.deferredCloses.has(this.key(record))) {
      record = await this.current(record);
      if (record.closeMessage !== message) await this.annotate(record, { closeMessage: message });
      return true;
    }
    const requestedState = record.state;
    const key = `${record.cardId}:${record.state}:${message}`;
    if (this.closedCards.has(key)) return true;
    if (this.closingCards.has(record.id)) return false;
    let release!: () => void;
    this.closingCards.set(record.id, new Promise<void>(resolve => { release = resolve; }));
    let changed = false;
    try {
      record = await this.current(record);
      if (record.state !== requestedState) {
        if (['pending', 'resolving'].includes(record.state)) return false;
        message = await this.closedMessage(record);
      }
      if (record.cardClosedAt && record.closeMessage === message) return true;
      if (record.closeMessage && record.closeMessage !== message) {
        changed = true;
        record = await this.annotate(record, { cardClosedAt: undefined, closeAttempts: 0, closeRetryAt: undefined });
      }
      if ((record.closeAttempts ?? 0) >= 5 || (record.closeRetryAt ?? 0) > Date.now()) return false;
      const attempts = (record.closeAttempts ?? 0) + 1;
      changed = true;
      record = await this.annotate(record, { closeMessage: message, closeAttempts: attempts,
        closeRetryAt: Date.now() + Math.min(60_000, 5_000 * 2 ** (attempts - 1)) });
      // 过期的持久提问保留问题，用户发新消息时能引用原上下文。
      const contentElements = record.durable && record.state === 'expired' && record.timedOutAt
        ? [questionElement('ask', record.question.slice(0, 6000))]
        : record.durable?.questions && record.state === 'answered' ? [questionElement('ask', record.durable.shownAnswer!.slice(0, 6000))]
        : record.kind === 'ask'
        ? record.adhdMode === true || record.diffDigest ? [] : record.askContentElements ?? [questionElement('ask', record.question.slice(0, 6000))]
        : [questionElement(record.kind, record.question)];
      const questionStatus = deferredQuestionStatus(record);
      await this.service.update({ ...(record.kind === 'ask' && record.adhdMode === true ? { adhdMode: true } : {}), messageId: record.cardId!, taskId: record.id, taskName: record.taskName || (record.kind === 'ask' ? 'Agent 提问' : record.kind === 'plan' ? '执行计划' : '本次操作确认'),
        permissionMode: 'ask', state: record.state === 'expired' ? 'interrupted' : 'completed', statusLabel: questionStatus ? deferredQuestionLabels[questionStatus] : record.state === 'expired' ? record.timedOutAt ? '已过期' : '已失效'
          : record.kind === 'plan' ? ({ approved: '已批准', needs_changes: '已提修改意见', rejected: '已取消' } as Partial<Record<LarkInteraction['state'], string>>)[record.state] ?? '已处理'
          : ({ answered: '已回答', approved: '已允许', rejected: '已拒绝' } as Partial<Record<LarkInteraction['state'], string>>)[record.state] ?? '已处理',
        readOnly: true, elements: [...intentElements(record), ...contentElements, { tag: 'markdown', content: message },
        ...(record.state === 'expired' && record.reissuable && !record.reissuedAs ? [button(record, 'reissue', '重新发起')] : [])] });
      await this.annotate(record, { cardClosedAt: new Date().toISOString() });
      this.closedCards.add(key);
      return true;
    } catch (error) {
      if (isLarkMessageUnupdatable(error)) {
        // 230031 等是永久错误（消息超过可更新期限/已删除），重试不会成功：
        // 落 cardClosedAt 让重启和后续对账都不再尝试，并按“已处理”返回。
        this.log?.warn({ cardId: record.cardId, requestId: record.id, code: error.details?.upstreamCode },
          '飞书交互卡已过期或不可更新，放弃关闭卡片且不再重试');
        await this.annotate(record, { cardClosedAt: new Date().toISOString() }).catch(() => undefined);
        this.closedCards.add(key);
        return true;
      }
      this.log?.warn({ error, cardId: record.cardId, requestId: record.id, attempt: record.closeAttempts,
        code: error instanceof LarkServiceError ? error.details?.upstreamCode ?? error.code : undefined,
        message: error instanceof Error ? error.message : String(error) }, '飞书交互卡关闭失败，等待有界重试');
      return false;
    } finally {
      this.closingCards.delete(record.id);
      release();
      if (changed) await this.schedulePlanCheck(record.appId);
    }
  }
  private async restorePendingAsk(record: LarkInteraction) {
    while (this.closingCards.has(record.id)) await this.closingCards.get(record.id);
    let release!: () => void;
    this.closingCards.set(record.id, new Promise<void>(resolve => { release = resolve; }));
    const clearClose = { closeMessage: undefined, cardClosedAt: undefined, closeAttempts: 0, closeRetryAt: undefined };
    try {
      record = await this.current(record);
      if (record.state !== 'expired' || this.broker?.get(record.nativeId)?.status !== 'pending') return record;
      if (record.diffDigest) {
        if (!record.cardId || !record.askPendingElements) return record;
        try { await this.checkDiffDelivery(record); } catch { return record; }
      }
      try { record = await this.move(record, 'pending', undefined, { actorId: undefined, handledBy: undefined, ...clearClose }); }
      catch (error) {
        if (!(error instanceof LarkServiceError) || error.code !== 'LARK_INTERACTION_EXPIRED') throw error;
        return this.current(record);
      }
      if (record.cardId) {
        for (const key of this.closedCards) if (key.startsWith(`${record.cardId}:`)) this.closedCards.delete(key);
        await this.service.update({ ...(record.adhdMode === true ? { adhdMode: true } : {}), messageId: record.cardId, taskId: record.id,
          taskName: record.taskName || 'Agent 需要你的回答', permissionMode: 'ask', state: 'running', statusLabel: '待回答', awaitingHuman: true, readOnly: true,
          ...(record.diffDigest ? { beforeSend: () => this.checkDiffDelivery(record) } : {}),
          elements: record.askPendingElements ?? [...(record.askContentElements ?? [questionElement('ask', record.question)]), { tag: 'markdown', content: '请引用本卡片回复你的答案。' }] });
      }
      record = await this.current(record);
      const ask = this.broker?.get(record.nativeId);
      if (record.state === 'pending' && ask && !['pending', 'answering'].includes(ask.status)) {
        try { record = await this.move(record, ask.status === 'answered' ? 'answered' : 'expired', undefined, this.askAttribution(record, ask.handledBy)); }
        catch (error) {
          if (!(error instanceof LarkServiceError) || error.code !== 'LARK_INTERACTION_EXPIRED') throw error;
          record = await this.current(record);
        }
      }
      // A decision can commit while the provider PATCH is in flight. Its
      // earlier close attempt was blocked by this lock, so redraw after release.
      if (!['pending', 'resolving'].includes(record.state)) record = await this.annotate(record, clearClose);
    } catch (error) {
      // A failed restore must remain eligible for the next reconciliation.
      const current = await this.current(record);
      if (current.state === 'pending') await this.move(current, 'expired').catch(() => undefined);
      if (record.diffDigest && error instanceof LarkServiceError && error.code === 'LARK_INTERACTION_EXPIRED') return this.current(record);
      throw error;
    } finally {
      this.closingCards.delete(record.id);
      release();
    }
    if (!['pending', 'resolving'].includes(record.state)) await this.renderClosed(record, await this.closedMessage(record));
    return this.current(record);
  }
  private async renderPendingPermission(record: LarkInteraction) {
    if (!record.cardId) return;
    const pending = (await this.runtime.getPendingPermissions?.(record.sessionId))?.find(item => item.id === record.nativeId);
    const canApprove = pending && record.permissionDigest && permissionDigest(pending) === record.permissionDigest;
    await this.service.update({ messageId: record.cardId, taskId: record.id, taskName: record.taskName || '确认本次操作', permissionMode: 'ask', state: 'running', statusLabel: '待审批', awaitingHuman: true, readOnly: true,
      elements: [...intentElements(record), questionElement('permission', record.question), { tag: 'markdown', content: canApprove ? '上次提交未送达执行端，请重新批准或拒绝。' : permissionDisclosureNotice }, ...(canApprove ? [button(record, 'approve', '允许本次')] : []), button(record, 'reject', '拒绝'), rejectReasonForm(record)] }).catch(() => undefined);
  }
  async expireTask(appId: string, taskId: string) {
    for (let record of await this.listForTask(appId, taskId)) {
      if (record.kind === 'permission') {
        record = await this.refreshPermissionDecision(record);
        if (['approved', 'rejected'].includes(record.state)) { await this.renderClosed(record, await this.closedMessage(record)); continue; }
      }
      if (record.durable || record.kind === 'result' || record.kind === 'plan' || record.state !== 'pending') continue;
      try { await this.renderClosed(await this.move(record, 'expired'), await this.expiryMessage(record)); }
      catch { /* A concurrently accepted decision owns this request. */ }
    }
  }
  /**
   * 权限卡的时限只认持久化的 expiresAt（请求首次建卡时间 + 24 小时）：请求发出满 30 分钟仍无人处理时在原话题提醒一次，
   * 任务继续等待；到 24 小时上限才自动拒绝。心跳对账、重启初始化和迟到的点击都按它处理，进程重启不会顺延、重发提醒或漏掉上限。
   * 提醒时刻由 expiresAt 反推，同一条请求换 boot 重新建卡也不重新计时。
   * 提醒只 @ 能批准的人；飞书里没有人能批准时不发，群里不多一条谁也处理不了的消息。
   * 加急（workflow-urgent）是机器人单独开关、单独阈值和频控的应用内强提醒，这里不代为触发：它照常由 reconcile 按自己的设置处理同一张卡。
   */
  private async enforcePermissionDeadline(record: LarkInteraction, now = Date.now()) {
    if (!hasDeadline(record) || record.state !== 'pending' || !record.expiresAt) return record;
    if (pastDeadline(record, now)) return this.timeoutPermission(record);
    const remindAt = Date.parse(record.expiresAt) - larkPermissionTimeoutMs + larkPermissionReminderAfterMs;
    if (record.remindedAt || !record.cardId || now < remindAt) return record;
    // 话题静音时不发提醒，审批卡和 24 小时上限不受影响。
    const approvers = await isTopicMuted(this.store, record.appId, record.event) ? [] : await this.approvers(record);
    if (approvers.length) {
      const mention = record.groupMention && isGroupChat(record.event.chatType) ? mentions(approvers) : '';
      try {
        await this.service.reply({ messageId: record.cardId, ...(record.event.threadId ? { replyInThread: true } : {}),
          taskId: record.id, taskName: '审批提醒', permissionMode: 'ask', state: 'running', statusLabel: '待审批', awaitingHuman: true, readOnly: true,
          elements: [{ tag: 'markdown', content: record.kind === 'plan'
            ? `${mention ? `${mention}\n\n` : ''}**这份计划已等待 ${larkPermissionReminderAfterMs / 60_000} 分钟**\n\nAgent 在等你决定，还没有执行；超过 ${timeoutHours} 小时（${deadlineText(record.expiresAt)}）未处理，计划卡失效。请在计划卡上点「批准执行」、提修改意见或「取消」。`
            : `${mention ? `${mention}\n\n` : ''}**这条审批已等待 ${larkPermissionReminderAfterMs / 60_000} 分钟**\n\n${record.intent ? `${record.intent}\n\n` : ''}任务仍在等待，不会因为这次提醒被拒绝；超过 ${timeoutHours} 小时（${deadlineText(record.expiresAt)}）仍未处理才自动拒绝。请在审批卡上点「允许本次」或「拒绝」。` }],
          idempotencyKey: `workflow_remind_${record.id}` });
      } catch { return record; }
    }
    return this.annotate(record, { remindedAt: new Date(now).toISOString() });
  }
  /** 飞书里能批准这条请求的人，判断与 respond 批准时同一道：发起人能批就只算发起人，否则看群里有这道权限的成员（工具审批是高风险审批，计划卡与中断同级）。 */
  private async approvers(record: LarkInteraction) {
    const allowed = (actor: string) => this.authorize(record, actor, record.kind === 'plan' ? 'run.interrupt' : 'high_risk.execute').catch(() => false);
    const requester = record.event.senderOpenId;
    if (requester && !isBotSenderType(record.event.senderType) && await allowed(requester)) return [requester];
    if (!isGroupChat(record.event.chatType) || !this.approverCandidates) return [];
    const approvers: string[] = [];
    for (const candidate of await this.approverCandidates(record).catch(() => [])) {
      if (approvers.length >= maxMentionedApprovers) break;
      if (candidate !== requester && !approvers.includes(candidate) && await allowed(candidate)) approvers.push(candidate);
    }
    return approvers;
  }
  /**
   * 按「本会话允许」或工作区规则代发起人批准：发起人此刻必须仍能批准，判断与点「允许本次」同一道。
   * 发起人已不能批准或执行端没接住时返回 false，照常发卡交给人处理；同一请求已在处理中返回 undefined。
   */
  private async autoApprove(context: LarkInteractionContext, nativeId: string, question: string, expectedDigest: string, expiresAt: string, workspaceRule?: string) {
    const key = `${context.sessionId}:${nativeId}`;
    if (this.autoApproving.has(key)) return undefined;
    this.autoApproving.add(key);
    try {
      const requester = context.event.senderOpenId;
      const probe: LarkInteraction = { ...context, id: this.interactionId(context, 'permission', nativeId), boot: this.boot, kind: 'permission', nativeId, question, state: 'pending', updatedAt: new Date().toISOString() };
      if (!requester || !await this.authorize(probe, requester, 'high_risk.execute')) return false;
      const live = (await this.runtime.getPendingPermissions?.(context.sessionId))?.find(item => item.id === nativeId);
      if (!live || permissionDigest(live) !== expectedDigest || Date.parse(expiresAt) <= Date.now()) return false;
      if (workspaceRule && (await this.workspaceApprovals?.match({ appId: context.appId, sessionId: context.sessionId,
        taskId: context.taskId, requester }, live) !== workspaceRule || Date.parse(expiresAt) <= Date.now())) return false;
      return await (workspaceRule
        ? this.runtime.resolvePermission!(context.sessionId, nativeId, true, undefined, { workspaceRule })
        : this.runtime.resolvePermission!(context.sessionId, nativeId, true)) !== false;
    } catch { return false; }
    finally { this.autoApproving.delete(key); }
  }
  /** 批准已被执行端接受之后才保存规则；保存失败不影响这次批准，只是之后仍会弹卡。 */
  private async rememberWorkspaceRule(record: LarkInteraction, actorId: string) {
    if (!record.workspaceRule || !this.workspaceApprovals) return false;
    try { await this.workspaceApprovals.remember({ ...record.workspaceRule, appId: record.appId }, actorId); return true; }
    catch (error) { this.log?.warn({ error, requestId: record.id }, '工作区审批规则保存失败'); return false; }
  }
  private allowForSession(record: LarkInteraction) {
    if (!record.sessionAllowKey) return;
    const keys = this.sessionAllowed.get(record.sessionId) ?? new Set<string>();
    keys.add(record.sessionAllowKey);
    this.sessionAllowed.set(record.sessionId, keys);
    if (this.sessionAllowed.size > 1_000) this.sessionAllowed.delete(this.sessionAllowed.keys().next().value!);
  }
  /** 超过 24 小时上限仍无人处理：先抢占 resolving，再让执行端带原因拒绝这条请求；已在处理中的人工决议优先。 */
  private async timeoutPermission(record: LarkInteraction) {
    let claimed: LarkInteraction;
    try { claimed = await this.move(record, 'resolving'); }
    catch { return this.current(record); }
    try {
      if ((await this.runtime.getPendingPermissions?.(record.sessionId))?.some(item => item.id === record.nativeId)) {
        await this.runtime.resolvePermission!(record.sessionId, record.nativeId, false, larkPermissionTimeoutReason);
      }
    } catch (error) {
      // 执行端暂时没接住拒绝（例如正在落盘决议意图）：退回 pending，下一次心跳再拒；请求已不存在或已被接受则照常收尾。
      if (!['PERMISSION_NOT_FOUND', 'PERMISSION_EXPIRED', 'PERMISSION_ACCEPTED_AUDIT_FAILED'].includes((error as { code?: string }).code ?? '')) {
        return this.move(claimed, 'pending').catch(() => this.current(record));
      }
    }
    let expired: LarkInteraction;
    try { expired = await this.move(claimed, 'expired', undefined, { timedOutAt: new Date().toISOString() }); }
    catch { return this.current(record); }
    await this.closeExpired(expired);
    return this.current(expired);
  }
  /** 失效/过期的卡收成只读；超时拒绝也只原位改这张卡，不另发消息，更新失败随对账重试。 */
  private async closeExpired(record: LarkInteraction) {
    return this.renderClosed(record, await this.expiryMessage(record));
  }
  private async current(record: LarkInteraction) {
    return await this.get(record.appId, record.id) ?? record;
  }
  /** 只补写附加字段；记录已被别处改写时按最新值重试，状态流转仍由 move 的 CAS 负责。 */
  private async annotate(record: LarkInteraction, patch: Partial<LarkInteraction>) {
    let current = record;
    for (let attempt = 0; attempt < 3; attempt++) {
      const next = { ...current, ...patch };
      if (await this.store.compareAndSet!(this.key(current), JSON.stringify(current), JSON.stringify(next))) return next;
      const raw = await this.store.get(this.key(current));
      if (!raw) return current;
      current = JSON.parse(raw) as LarkInteraction;
    }
    return current;
  }
  /** Disabled bots retain only bounded terminal-card PATCH retries, never a task dispatcher. */
  async repairClosedCards(appId: string) {
    this.repairCancelled = false;
    for (let cycle = 0; cycle < 5 && !this.repairCancelled; cycle++) {
      const records = (await this.list(appId)).filter(record => record.kind !== 'result'
        && !['pending', 'resolving'].includes(record.state) && !record.cardClosedAt && record.cardId && (record.closeAttempts ?? 0) < 5);
      if (!records.length) return;
      const nextAt = Math.min(...records.map(record => record.closeRetryAt ?? Date.now()));
      if (nextAt > Date.now()) await new Promise<void>(release => {
        const timer = setTimeout(release, nextAt - Date.now() + 10);
        timer.unref(); this.repairWait = { timer, release };
      });
      this.repairWait = undefined;
      if (this.repairCancelled) return;
      for (const record of records) await this.renderClosed(record, await this.closedMessage(record))
        .catch(error => this.log?.warn({ error, cardId: record.cardId }, 'Repairing closed card failed'));
    }
  }
  close() {
    this.closed = true;
    this.repairCancelled = true;
    if (this.repairWait) { clearTimeout(this.repairWait.timer); this.repairWait.release(); this.repairWait = undefined; }
    for (const timer of this.planTimers.values()) clearTimeout(timer);
    this.planTimers.clear();
    for (const entry of this.deferredCloses.values()) clearTimeout(entry.timer);
    this.deferredCloses.clear();
  }
  private async move(record: LarkInteraction, state: LarkInteraction['state'], actorId?: string, patch: Partial<LarkInteraction> = {}) {
    const next = { ...record, ...patch, state, updatedAt: new Date().toISOString(), ...(actorId ? { actorId } : {}) };
    if (!await this.store.compareAndSet!(this.key(record), JSON.stringify(record), JSON.stringify(next))) throw stale();
    return next;
  }
  private interactionId(context: LarkInteractionContext, kind: LarkInteraction['kind'], nativeId: string) {
    const persistentAsk = kind === 'ask' && this.broker?.get(nativeId)?.mode === 'return-answer';
    return createHash('sha256').update([context.appId, context.sessionId, context.taskId, context.turn, kind, nativeId, kind === 'result' || kind === 'plan' || persistentAsk ? '' : this.boot].join('\0')).digest('hex').slice(0, 24);
  }
  private async create(
    context: LarkInteractionContext,
    kind: LarkInteraction['kind'],
    nativeId: string,
    question: string,
    structured?: Pick<LarkInteraction, 'structured' | 'multiple' | 'expiresAt' | 'remindedAt' | 'diffDigest' | 'permissionDigest' | 'sessionAllowKey' | 'groupMention' | 'intent' | 'adhdMode' | 'durable'>,
    id = this.interactionId(context, kind, nativeId)
  ) {
    const record: LarkInteraction = {
      ...context, id, kind, nativeId, question, boot: this.boot, state: 'pending',
      updatedAt: new Date().toISOString(), ...(structured ?? {})
    };
    if (!await this.store.compareAndSet!(this.key(record), undefined, JSON.stringify(record))) {
      const old = await this.store.get(this.key(record));
      if (!old) throw stale();
      return { record: JSON.parse(old) as LarkInteraction, created: false };
    }
    return { record, created: true };
  }
  /**
   * 协调器重建后同一条执行端请求会换 boot 重新建卡；截止时间沿用最早那张卡持久化的 expiresAt，
   * 已发过的提醒也不再重发，重启不会让审批时限重新计时。
   */
  private async permissionDeadline(context: LarkInteractionContext, nativeId: string) {
    const earlier = (await this.listForTask(context.appId, context.taskId)).filter(record => record.kind === 'permission' && record.sessionId === context.sessionId
      && record.nativeId === nativeId && record.expiresAt)
      .sort((left, right) => Date.parse(left.expiresAt!) - Date.parse(right.expiresAt!))[0];
    return { expiresAt: earlier?.expiresAt ?? new Date(Date.now() + larkPermissionTimeoutMs).toISOString(), ...(earlier?.remindedAt ? { remindedAt: earlier.remindedAt } : {}) };
  }
  /** 这张卡此刻不能发进群里。私信暂时发不出去时卡同样不发，稍后随心跳或对账重试。 */
  private async withheld(record: LarkInteraction): Promise<boolean> {
    try {
      if (!await this.withhold?.(record)) return false;
      if (!record.withheldAt) await this.annotate(record, { withheldAt: new Date().toISOString() });
    } catch (error) {
      this.retryAfter.set(record.id, Date.now() + 5_000);
      this.log?.warn({ error, requestId: record.id }, '外部群里的卡没有发出，私信发起人暂时失败，稍后重试');
    }
    return true;
  }
  private async bindCard(record: LarkInteraction, cardId: string) {
    const now = new Date().toISOString();
    const next = { ...record, cardId, cardCreatedAt: record.cardCreatedAt ?? now, updatedAt: now };
    if (!await this.store.compareAndSet!(this.key(record), JSON.stringify(record), JSON.stringify(next))) throw stale();
    return next;
  }
  /**
   * options.structuredAskCards：结构化问答卡总开关（来自 config，默认开启，显式 false 关闭）。
   * 关闭时使用文本卡并展示可读选项；开启后：带选项的 ask 渲染单选按钮组/多选表单，
   * 无选项的 ask 渲染自由文本 input 表单。低版本客户端仍可引用本卡片直接回复。
   * options.webBaseUrl：仅在传入且为合法 http(s) 地址时透传给结构化 ask 卡，未配置不渲染、无公网兜底。
   * options.groupMention：群 @ 开关（P0-4，取自 Bot/群配置，配置默认开启；未传视为关闭）。开启且为群聊时在卡片最前方插入 @：
   * 问答卡 @ 发起人；审批卡 @ 能批准的人，同一任务 60 秒内的后续审批卡不再 @。关闭时不添加 @ 元素。
   * options.highRiskPattern：部署配置的高危正则，命中的命令不给「本会话允许此命令」；未传不给按钮。
   * options.onAutoApproved：按「本会话允许」或工作区规则自动批准、不再发卡时回调，source 写明是哪一种（按规则时带上命中的规则），调用方在进度卡上原位留一行记录。
   */
  async observe(
    context: LarkInteractionContext,
    event: AgentEvent,
    options: { adhdMode?: boolean; structuredAskCards?: boolean; webBaseUrl?: string; groupMention?: boolean; highRiskPattern?: string; onAutoApproved?: (permissionId: string, source: LarkAutoApprovalSource) => void } = {}
  ) {
    if (this.closed) return;
    const data = event.data as Record<string, any>;
    if (event.type === 'permission_request' && ['approved', 'rejected'].includes(data.status)) {
      for (let record of await this.listForTask(context.appId, context.taskId)) {
        if (record.kind !== 'permission' || record.sessionId !== context.sessionId || record.nativeId !== data.id) continue;
        record = await this.refreshPermissionDecision(record, data as PermissionRequestData);
        if (['approved', 'rejected'].includes(record.state)) await this.renderClosed(record, await this.closedMessage(record));
      }
      return;
    }
    if (event.type === 'text' && data.relay === 'answer' && data.handledBy) {
      const receipt = this.broker?.get(String(data.askId));
      if (receipt?.status !== 'answered' || receipt.sessionId !== context.sessionId) return;
      for (const record of await this.list(context.appId)) {
        if (record.kind !== 'ask' || record.durable || record.sessionId !== context.sessionId || record.nativeId !== data.askId || !['pending', 'resolving', 'expired'].includes(record.state)) continue;
        if (record.state === 'resolving' && record.actorId === receipt.handledBy) continue;
        const answered = await this.move(record, 'answered', undefined, { ...this.askAttribution(record, receipt.handledBy), closeMessage: undefined, cardClosedAt: undefined, closeAttempts: 0, closeRetryAt: undefined });
        await this.renderClosed(answered, await this.closedMessage(answered));
      }
      return;
    }
    let kind: 'ask' | 'permission';
    let nativeId: string;
    let question: string;
    let askChoices: RelayAskChoice[] | undefined;
    let diff: string | undefined, diffDigest: string | undefined;
    let askMultiple = false;
    let askQuestions: RelayAskQuestion[] | undefined;
    let expiresAt: string | undefined;
    let remindedAt: string | undefined;
    let approvalDigest: string | undefined;
    let allowKey: string | undefined;
    let workspaceRule: { workspace: string; pattern: string } | undefined;
    let intent: string | undefined;
    if (event.type === 'text' && data.relay === 'ask' && this.broker) {
      const ask = this.broker.get(String(data.askId));
      if (!ask || ask.status !== 'pending' || ask.sessionId !== context.sessionId) return;
      kind = 'ask'; nativeId = ask.id; question = ask.questionBody ?? ask.question;
      diff = ask.diff; diffDigest = relayDiffDigest(ask);
      askChoices = Array.isArray(ask.choices) ? ask.choices : undefined;
      askMultiple = ask.multiple === true;
      askQuestions = ask.questions;
      expiresAt = ask.expiresAt;
    } else if (event.type === 'permission_request' && data.status === 'pending' && this.runtime.resolvePermission && this.runtime.getPendingPermissions) {
      const request = (await this.runtime.getPendingPermissions(context.sessionId)).find(item => item.id === data.id);
      if (!request || request.status !== 'pending') return;
      approvalDigest = permissionDigest(request);
      kind = 'permission'; nativeId = request.id;
      ({ expiresAt, remindedAt } = await this.permissionDeadline(context, request.id));
      const operation = request.operation;
      question = [permissionDisplayText(request.title) || 'Agent 请求执行受控操作',
        operation ? '来源：执行端工具请求' : '执行端未提供详细操作。', permissionDetails(operation)].join('\n');
      // 摘要只是把标题原样再说一遍时不重复展示（执行端没给工具类别和参数）。
      intent = permissionIntent(request);
      if (intent === question.split('\n')[0]) intent = undefined;
      const riskCleared = await clearOfHighRisk(request, options.highRiskPattern);
      allowKey = sessionAllowKey(request, riskCleared);
      // 发起人已对这条命令点过「本会话允许」：代发起人批准，不再发卡。自动批准前的高危复核就是上面这次隔离匹配。
      const inTime = Date.parse(expiresAt) > Date.now();
      if (inTime && allowKey && this.sessionAllowed.get(context.sessionId)?.has(allowKey)) {
        const approved = await this.autoApprove(context, nativeId, question, approvalDigest!, expiresAt);
        if (approved === undefined) return;
        if (approved) { options.onAutoApproved?.(nativeId, { by: 'session_allow' }); return; }
      }
      // 工作区规则：每次都重跑高危正则、重新查库；命中且发起人此刻仍能批准时代为批准，否则照常发卡。
      const scope = { appId: context.appId, sessionId: context.sessionId, taskId: context.taskId, ...(context.event.senderOpenId ? { requester: context.event.senderOpenId } : {}) };
      if (inTime && riskCleared && this.workspaceApprovals) {
        const matched = await this.workspaceApprovals.match(scope, request).catch(() => undefined);
        if (matched) {
          const approved = await this.autoApprove(context, nativeId, question, approvalDigest!, expiresAt, matched);
          if (approved === undefined) return;
          if (approved) { options.onAutoApproved?.(nativeId, { by: 'workspace_rule', rule: matched }); return; }
        }
        workspaceRule = await this.workspaceApprovals.candidate(scope, request).catch(() => undefined);
      }
    } else return;
    const structuredOn = options.structuredAskCards !== false && kind === 'ask';
    const structuredChoices = structuredOn && askChoices && askChoices.length > 0 ? askChoices : undefined;
    const created = await this.create(
      context, kind, nativeId, question,
      { ...(options.adhdMode === true ? { adhdMode: true } : {}), ...(expiresAt ? { expiresAt } : {}), ...(remindedAt ? { remindedAt } : {}), ...(structuredChoices ? { structured: true, ...(askMultiple ? { multiple: true } : {}) } : {}),
        ...(diffDigest ? { diffDigest } : {}), ...(approvalDigest ? { permissionDigest: approvalDigest } : {}), ...(allowKey ? { sessionAllowKey: allowKey } : {}), ...(workspaceRule ? { workspaceRule } : {}), ...(intent ? { intent } : {}), ...(kind === 'permission' && options.groupMention === true ? { groupMention: true } : {}) }
    );
    let record = created.record;
    if (record.state !== 'pending' || record.cardId || record.relayDeliveryStartedAt || this.delivering.has(record.id) || (this.retryAfter.get(record.id) ?? 0) > Date.now()) return;
    this.delivering.add(record.id);
    if (await this.withheld(record)) { this.delivering.delete(record.id); return; }
    const approvers = kind === 'permission' ? await this.approvers(record).catch(() => []) : [];
    const requesterApproves = Boolean(context.event.senderOpenId) && approvers[0] === context.event.senderOpenId;
    const mentionKey = `${context.appId}:${context.taskId}`;
    const mentionAllowed = options.groupMention === true && isGroupChat(context.event.chatType);
    // 同一轮并发的几条审批都会走到这里：决定 @ 与占住本任务的提醒窗口在同一个同步段里完成，
    // 中间不能有 await，否则几张卡都会读到「尚未 @」；卡没发出去时再把窗口还回去。
    const previousMentionAt = this.approvalMentionedAt.get(mentionKey);
    const approvalMention = kind === 'permission' && mentionAllowed && Date.now() - (previousMentionAt ?? 0) >= approvalMentionWindowMs ? mentions(approvers) : '';
    const mentionClaimedAt = approvalMention ? Date.now() : undefined;
    if (mentionClaimedAt !== undefined) {
      this.approvalMentionedAt.set(mentionKey, mentionClaimedAt);
      if (this.approvalMentionedAt.size > 1_000) this.approvalMentionedAt.delete(this.approvalMentionedAt.keys().next().value!);
    }
    let mentionDelivered = false;
    // P0-4：仅在开关开启且为群聊时于卡首 @；关闭时该展开为空，卡面零变化。
    // 问答卡 @ 发起人；审批卡 @ 能批准的人，同一任务 60 秒内的后续审批卡不再 @。
    const groupMentionTag = !mentionAllowed ? undefined
      : kind === 'ask' ? context.event.senderOpenId ? renderGroupMention(context.event.senderOpenId) : undefined
      : approvalMention || undefined;
    // 提示语元素单独持有引用：结构化选项超预算回落为纯文本卡时，要替换的始终是这一条提示，
    // 不能写死下标——群 @ 开启时它前面还会插入 group_mention，下标会错位覆盖问题正文。
    const hintElement: LarkCardElement = { tag: 'markdown', content: kind === 'ask'
      ? (structuredOn
        ? askQuestions ? '填完全部题目后一次提交；也可引用本卡片，用一段话一起回答。' : structuredChoices ? '点选下方选项提交；也可引用本卡片直接回复你的答案。' : '在下方填写答案并点击提交；也可引用本卡片直接回复你的答案。'
        : '请引用本卡片回复你的答案。')
      : !record.permissionDigest ? '请拒绝或填写拒绝说明。' : [record.sessionAllowKey && requesterApproves
        ? '「允许本次」只处理这一条请求；「本会话允许此命令」仅允许目录、资源与命令完全相同的后续请求，服务重启后失效。'
        : '本次选择只处理这一条请求，不改变后续授权方式。',
        ...(record.workspaceRule && approvers.length ? [workspaceRuleNotice(record.workspaceRule.pattern)] : [])].join('\n\n') };
    const minimalAsk = kind === 'ask' && record.adhdMode === true;
    const displayedQuestion = questionElement(kind, question);
    const elements: LarkCardElement[] = [
      ...(!minimalAsk && groupMentionTag ? [{ tag: 'markdown', element_id: 'group_mention', content: groupMentionTag }] : []),
      ...(minimalAsk ? [] : intentElements(record)),
      displayedQuestion,
      // 正文只写读者做决定时需要知道的东西：授权范围（permission）、怎么答（ask）。
      // 原先还各带一份完整 slash 指令，`/approve wf_01H…` 里那串请求编号在 permission 卡上
      // 出现两次，正下方就是「批准一次 / 拒绝」两个按钮——对能点按钮的人是三行纯噪声。
      //
      // 编号因此不再出现在任何卡片正文里，按钮失灵时的备用路径改成「引用这张卡 + /approve」：
      // routeWorkflow 组装 requestId 时，没有显式编号就回落到被引用卡片的 id。删掉编号
      // 而不做那个回落，等于把这条备用路径一起删掉——命令会以「请填写请求编号」失败，
      // 而那个编号已经没有任何卡会显示。
      // 命令本身的可发现性由 `/help` 承担（commands.ts:173-175 已列出三条命令及其用法）。
      ...(minimalAsk ? [] : [hintElement]),
      ...(kind === 'permission' && record.permissionDigest && !approvers.length ? [{ tag: 'markdown', content: '飞书里没有人能批准这条请求，需要在 Web 上处理。' }] : []),
      ...(kind === 'permission' && record.permissionDigest ? [button(record, 'approve', '允许本次')] : []),
      ...(kind === 'permission' ? [button(record, 'reject', '拒绝')] : []),
      // 只有发起人能点、且只在发起人本人能批准时给；高危、被脱敏或被截断的命令没有匹配键，不给。
      ...(kind === 'permission' && record.permissionDigest && record.sessionAllowKey && requesterApproves ? [button(record, 'allow_session', '本会话允许此命令')] : []),
      // 只有机器人所有者或管理员能点，点击时校验；飞书里没人能批准时不给。
      ...(kind === 'permission' && record.permissionDigest && record.workspaceRule && approvers.length ? [button(record, 'allow_workspace', '本工作区允许此类命令')] : []),
      ...(kind === 'permission' ? [rejectReasonForm(record)] : []),
      ...(record.expiresAt && !(kind === 'ask' && record.adhdMode === true) ? [{ tag: 'markdown', element_id: 'workflow_deadline', text_size: 'notation', content: kind === 'permission'
        ? permissionDeadlineNotice(record.expiresAt)
        : `回答截止时间：${deadlineText(record.expiresAt)}。超时后请发送 /status 查看任务状态。` }] : []),
      // 飞书里没人能批准时，引用回复同样会被拒，不给这条提示。
      ...(kind === 'permission' && approvers.length ? [{ tag: 'markdown' as const, text_size: 'notation' as const,
        content: !record.permissionDigest ? '按钮无响应时，引用本卡回复 `/reject` 即可拒绝。' : '按钮无响应时，引用本卡回复 `/approve` 或 `/reject` 即可处理。' }] : [])
    ];
    // 结构化问答仅在开关开启且记录本身带选项时渲染；持久记录缺 structured（升级前的卡）
    // 一律走自由文本形态，绝不让新渲染逻辑作用于旧记录。
    // 候选按优先级排：先带「其他」输入，放不下再退回只有选项的版本。ADHD 提问卡只保留问题、选项和必要说明，不加输入。
    let structuredCandidates: { parts: LarkCardElement[]; withOther: boolean }[] = [];
    if (structuredOn && kind === 'ask') {
      if (askQuestions) {
        structuredCandidates = [...(record.adhdMode !== true ? [{ parts: [groupAnswerForm(record, askQuestions, true)], withOther: true }] : []),
          { parts: [groupAnswerForm(record, askQuestions, false)], withOther: false }];
      } else if (record.structured && structuredChoices) {
        const plain = record.multiple ? [multipleChoiceForm(record, structuredChoices)] : singleChoiceElements(record, structuredChoices);
        const extended = record.multiple ? [multipleChoiceForm(record, structuredChoices, true)] : [...plain, otherAnswerForm(record)];
        structuredCandidates = [...(!diff && record.adhdMode !== true ? [{ parts: extended, withOther: true }] : []), { parts: plain, withOther: false }];
      } else if (!record.structured) {
        structuredCandidates = [{ parts: [freeTextForm(record)], withOther: false }];
      }
    }
    const safeWebBaseUrl = structuredOn && kind === 'ask' ? safeLarkWebUrl(options.webBaseUrl) : undefined;
    try {
      if (!await this.live(record)) { await this.move(record, 'expired'); return; }
      if (kind === 'permission' && !this.withinAskCardBudget(elements)) {
        const next = { ...record, question: permissionDisclosureNotice, intent: undefined, permissionDigest: undefined,
          sessionAllowKey: undefined, workspaceRule: undefined };
        if (!await this.store.compareAndSet!(this.key(record), JSON.stringify(record), JSON.stringify(next))) throw stale();
        record = next;
        elements.splice(0, elements.length, questionElement('permission', record.question), button(record, 'reject', '拒绝'), rejectReasonForm(record));
      }
      if (kind === 'ask' && this.broker?.get(nativeId)?.mode === 'return-answer') {
        const next = { ...record, relayDeliveryStartedAt: new Date().toISOString() };
        if (!await this.store.compareAndSet!(this.key(record), JSON.stringify(record), JSON.stringify(next))) throw stale();
        record = next;
      }
      if (kind === 'ask') {
        const questionIndex = elements.indexOf(displayedQuestion);
        const labels = askChoiceLabels(askChoices ?? []);
        const choicesElement = (visible: number): LarkCardElement => ({ tag: 'div', text: { tag: 'plain_text',
          content: `可选项：\n${labels.slice(0, visible).join('\n')}${visible < labels.length ? `\n还有 ${labels.length - visible} 个选项未展示，请查看全文附件。` : ''}` } });
        const fullTextParts = labels.length ? [choicesElement(labels.length)] : [];
        let contentElements = [questionElement(kind, question), ...fullTextParts];
        if (diff && askChoices) {
          const { files, added, removed } = relayDiffSummary(diff);
          const summary = `改动 ${files.length} 个文件 · +${added} −${removed}\n${files.join('、')}`;
          const details = (content: string): LarkCardElement => ({ tag: 'div', element_id: 'workflow_diff_details', text: { tag: 'plain_text', content } });
          const full = details([question, summary, diff].join('\n\n'));
          let controls = structuredCandidates[0]?.parts ?? fullTextParts;
          const otherElements = elements.filter(element => element !== displayedQuestion);
          let displayed = full;
          if (!this.withinAskCardBudget([...otherElements, full, ...controls], safeWebBaseUrl)) {
            await this.deliverAskFullText(record, context.event, question, labels, diff);
            const excerpt = (text: string, max: number) => {
              const chars = Array.from(text);
              return chars.length > max ? chars.slice(0, max).join('') + '…' : text;
            };
            displayed = details([excerpt(question, 450), excerpt(summary, 300),
              '以下是节选，完整问题、选项和改动见本话题的全文附件。请阅读后选择。', excerpt(diff, 600)].join('\n\n'));
            if (!this.withinAskCardBudget([...otherElements, displayed, ...controls], safeWebBaseUrl)) {
              controls = [{ tag: 'div', text: { tag: 'plain_text', content: '请引用本卡，回复附件中的选项名称。' } }];
              hintElement.content = '请按附件中的选项名称回答。';
            }
          }
          elements.splice(questionIndex, 1, displayed);
          elements.push(...controls);
          contentElements = this.withinAskCardBudget([displayed, ...fullTextParts]) ? [displayed, ...fullTextParts] : [displayed];
        } else {
          // 多题的题目都写在表单里，卡首只写有几题；放不下表单时仍按全文走下面的文字回答。
          const envelope = askQuestions ? elements.map(element => element === displayedQuestion ? questionElement(kind, `有 ${askQuestions.length} 个问题需要你回答`) : element) : elements;
          const structuredFit = structuredCandidates.find(candidate => this.withinAskCardBudget([...envelope, ...candidate.parts], safeWebBaseUrl));
          if (structuredFit) {
            if (askQuestions) elements.splice(0, elements.length, ...envelope);
            if (structuredFit.withOther && !askQuestions) hintElement.content = '点选下方选项提交，或在「其他」里填写后提交；也可引用本卡片直接回复你的答案。';
            elements.push(...structuredFit.parts);
          } else {
            hintElement.content = '请引用本卡片回复你的答案。';
            if (this.withinAskCardBudget([...elements, ...fullTextParts], safeWebBaseUrl)) {
              elements.push(...fullTextParts);
            } else {
              // 只有问答全文确实放不下时上传；审批卡不经过这里，避免扩大命令/秘密的披露范围。
              await this.deliverAskFullText(record, context.event, question, labels);
              const notice: LarkCardElement = { tag: 'markdown', content: askFullTextNotice };
              let visible = labels.length;
              const excerpt = () => [questionElement(kind, question), ...(labels.length ? [choicesElement(visible)] : []), notice];
              // 先保留完整问题，逐个减少可见选项；问题自身超限时再按 Unicode 字符缩短。
              while (visible > 0 && !this.withinAskCardBudget([...elements.filter((_, index) => index !== questionIndex), ...excerpt()], safeWebBaseUrl)) visible--;
              const characters = Array.from(question);
              let low = 0, high = characters.length;
              while (low < high) {
                const middle = Math.ceil((low + high) / 2);
                const candidate = [questionElement(kind, characters.slice(0, middle).join('')), ...(labels.length ? [choicesElement(visible)] : []), notice];
                if (this.withinAskCardBudget([...elements.filter((_, index) => index !== questionIndex), ...candidate], safeWebBaseUrl)) low = middle;
                else high = middle - 1;
              }
              contentElements = [questionElement(kind, characters.slice(0, low).join('')), ...(labels.length ? [choicesElement(visible)] : []), notice];
              elements.splice(questionIndex, 1, ...contentElements);
            }
          }
        }
        // 展示真相独立于 broker 的 live waiter；回答/过期后的重绘仍保留当时全部可读内容。
        for (;;) {
          const next = { ...record, askContentElements: contentElements, askPendingElements: elements };
          if (await this.store.compareAndSet!(this.key(record), JSON.stringify(record), JSON.stringify(next))) { record = next; break; }
          const current = await this.store.get(this.key(record));
          if (!current) throw stale();
          record = JSON.parse(current) as LarkInteraction;
        }
      }
      if (!await this.live(record)) { await this.move(record, 'expired'); return; }
      if (record.diffDigest) await this.checkDiffDelivery(record);
      const card = await this.service.reply({ ...(minimalAsk ? { adhdMode: true } : {}), messageId: larkMessageAnchor(context.event), ...(context.event.threadId ? { replyInThread: true } : {}),
        state: 'running', statusLabel: kind === 'ask' ? '待回答' : '待审批', awaitingHuman: true, readOnly: true,
        taskId: record.id, taskName: record.taskName || (kind === 'ask' ? 'Agent 需要你的回答' : '确认本次操作'), permissionMode: 'ask', elements,
        ...(safeWebBaseUrl ? { webBaseUrl: safeWebBaseUrl } : {}),
        idempotencyKey: `workflow_${record.id}`,
        ...(kind === 'ask' ? { beforeSend: async () => {
          if (record.diffDigest) await this.checkDiffDelivery(record);
          else if (!await this.live(record)) throw stale();
        } } : {}) });
      if (record.diffDigest) {
        if (!card.messageId?.trim() || card.chatId !== record.event.chatId) throw stale();
        await this.checkDiffDelivery(record);
      }
      mentionDelivered = true;
      let bound: LarkInteraction;
      try { bound = await this.bindCard(record, card.messageId); }
      catch {
        const current = await this.store.get(this.key(record));
        if (!current) throw stale();
        bound = await this.bindCard(JSON.parse(current), card.messageId);
      }
      if (bound.state === 'expired') await this.renderClosed(bound, await this.expiryMessage(bound));
      else await this.reconcile(context.appId, context.taskId);
      this.retryAfter.delete(record.id);
    } catch (error) {
      // The waiter remains valid when delivery fails. A later task heartbeat
      // retries the same provider UUID; one in-flight delivery owns this boot.
      this.retryAfter.set(record.id, Date.now() + 5_000);
      // 熔断中请求根本没有发出：撤回“已开始投递”，之后（含重启后）用同一个幂等键再发。
      // 其余失败可能已经送达，或者重试也不会成功，标记保留，不再发第二张。
      if (record.relayDeliveryStartedAt && larkFailureKind(error) === 'not_sent' && !isLarkDeterministicFailure(error)) {
        await this.annotate(record, { relayDeliveryStartedAt: undefined })
          .catch(saveError => this.log?.warn({ error: saveError, requestId: record.id }, '提问没有发出，但未能登记为可重试'));
      }
      throw error;
    } finally {
      this.delivering.delete(record.id);
      // 占了提醒窗口但卡没发出去：窗口仍是这一次占的才还回去。
      if (mentionClaimedAt !== undefined && !mentionDelivered && this.approvalMentionedAt.get(mentionKey) === mentionClaimedAt) {
        if (previousMentionAt === undefined) this.approvalMentionedAt.delete(mentionKey);
        else this.approvalMentionedAt.set(mentionKey, previousMentionAt);
      }
    }
  }

  /**
   * 预测「信封 + 结构化元素」拼装后的整卡体积，选项过多时由调用方回落成普通文本问答卡。
   * 不能直接 buildLarkCard(elements) 试算：buildLarkCard 超预算时会静默把整卡换成只剩
   * 提示文案的兜底卡，拿兜底卡反算永远「达标」。这里用同入参的空信封卡测得固定开销，
   * arrange 会把未登记 element_id 的结构化元素原样追加进 body，将元素追加到空信封后，连 content 外层 JSON 转义一起计入请求预算。
   */
  private withinAskCardBudget(elements: LarkCardElement[], webBaseUrl?: string) {
    const envelope = buildLarkCard({
      state: 'running', statusLabel: '待回答', awaitingHuman: true, readOnly: true,
      taskName: 'Agent 需要你的回答', permissionMode: 'ask',
      ...(webBaseUrl ? { webBaseUrl } : {})
    });
    envelope.body.elements.push(...elements);
    // reply 的 content 是再次序列化的 JSON 字符串；引号和反斜杠会放大整个 HTTP 请求。
    const projectedRequestBytes = larkCardRequestBytes(envelope, { msg_type: 'interactive',
      reply_in_thread: true, uuid: `workflow_${'x'.repeat(24)}` });
    const projectedComponents = countCardComponents(envelope);
    return projectedRequestBytes <= larkCardSafeLimits.bytes - structuredCardBudgetHeadroomBytes
      && projectedComponents <= larkCardSafeLimits.components;
  }
  async result(context: LarkInteractionContext, cardId: string, relatedCardIds?: string[]) {
    const raw = await this.store.get(prefix(context.appId) + this.interactionId(context, 'result', context.taskId));
    if (!raw) return [];
    let record = JSON.parse(raw) as LarkInteraction;
    for (;;) {
      const next = { ...record, cardId, ...(relatedCardIds ? { relatedCardIds } : {}) };
      if (JSON.stringify(record) === JSON.stringify(next)) break;
      if (await this.store.compareAndSet!(this.key(record), JSON.stringify(record), JSON.stringify(next))) {
        record = next;
        break;
      }
      const current = await this.store.get(this.key(record));
      if (!current) throw stale();
      record = JSON.parse(current) as LarkInteraction;
    }
    return record.state === 'pending' ? [
      { tag: 'markdown', element_id: 'workflow_result_status', content: '执行已结束。请验收结果；需要修改时，回复此卡片并说明要求。' },
      button(record, 'accept', '验收通过'), button(record, 'changes', '需要修改')
    ] : [{ tag: 'markdown', element_id: 'workflow_result_status', content: record.state === 'accepted' ? '验收：已通过' : '验收：需要修改，回复此卡片说明要求。' }];
  }
  /**
   * 计划轮的结果卡：第一次调用（planText 给出、cardId 为空）建计划记录并返回卡上的计划操作；
   * 结果卡发出后再带 cardId 调一次绑定。没有记录又没给计划正文时返回空（对账补发的普通结果卡）。
   */
  async plan(context: LarkInteractionContext, cardId: string, planText?: string, options: { groupMention?: boolean; relatedCardIds?: string[] } = {}) {
    const id = this.interactionId(context, 'plan', context.taskId);
    let raw = await this.store.get(prefix(context.appId) + id);
    if (!raw && planText === undefined) return [];
    if (!raw) {
      await this.create(context, 'plan', context.taskId, planText || '（Agent 没有给出计划正文）', {
        expiresAt: new Date(Date.now() + larkPermissionTimeoutMs).toISOString(), ...(options.groupMention ? { groupMention: true } : {}) });
      raw = await this.store.get(prefix(context.appId) + id);
      if (!raw) throw stale();
    }
    let record = JSON.parse(raw) as LarkInteraction;
    if (cardId && (record.cardId !== cardId || options.relatedCardIds && JSON.stringify(record.relatedCardIds) !== JSON.stringify(options.relatedCardIds))) {
      record = await this.annotate(record, { cardId, cardCreatedAt: record.cardCreatedAt ?? new Date().toISOString(), ...(options.relatedCardIds ? { relatedCardIds: options.relatedCardIds } : {}) });
      await this.schedulePlanCheck(context.appId);
    }
    return record.state === 'pending' ? planPendingElements(record) : [{ tag: 'markdown', element_id: 'workflow_plan_status', content: planClosedText(record) }];
  }
  /** 计划卡可操作：计划轮已完成，且会话里没有更新的任务（之后又发了消息，这份计划就不是最新的上文了）。 */
  async endConfirmation(appId: string, requestId: string) {
    const record = await this.get(appId, requestId);
    if (!record?.durable || record.state === 'expired') return;
    const ended = await this.move(record, 'expired');
    await this.renderClosed(ended, '已结束，未执行');
  }
  /** Register one structured question without keeping the original turn open. */
  async defer(context: LarkInteractionContext, input: RelayDeferredAsk, snapshot: NonNullable<LarkInteraction['durable']>['snapshot'], signal?: AbortSignal) {
    // A retry in the same original turn must not register another dependent question.
    const existing = (await this.listForTask(context.appId, context.taskId)).find(record => record.durable && record.sessionId === context.sessionId);
    // 几题放不进一张卡：在登记之前退回，由提问方改为逐题。
    if (!existing && input.questions && !this.withinAskCardBudget(this.groupConfirmationElements({ id: 'x'.repeat(24), boot: this.boot, adhdMode: true } as LarkInteraction, input.questions, Date.now()))) {
      throw new LarkServiceError('LARK_CONFIRMATION_TOO_LARGE', '问题和选项过长，请逐个提问。', 400);
    }
    if (!existing && signal?.aborted) throw new LarkServiceError('LARK_CONFIRMATION_ENDED', '已结束，未执行', 409);
    const record = existing ?? (await this.create(context, 'ask', `deferred_${context.taskId}`, input.question, {
      adhdMode: true, structured: true, ...(input.multiple ? { multiple: true } : {}), durable: { choices: input.choices, ...(input.questions ? { questions: input.questions } : {}), snapshot },
      expiresAt: new Date(Date.now() + larkPermissionTimeoutMs).toISOString()
    })).record;
    if (record.state === 'pending') await this.deliverConfirmation(record).catch(error => this.log?.warn({ error, requestId: record.id }, 'Delivering durable confirmation failed; reconcile will retry'));
    return { status: 'deferred' as const, askId: record.id, reason: '确认已登记，等待用户点击后另起一轮；本轮结束，不执行依赖该确认的操作。' };
  }
  private groupConfirmationElements(record: LarkInteraction, questions: RelayAskQuestion[], deadline: number) {
    return [questionElement('ask', `有 ${questions.length} 个问题需要你回答`),
      { tag: 'markdown', element_id: 'workflow_confirmation_instructions',
        content: `**待答复** · 每题都要选，选完一起提交。截止时间为 ${deadlineText(new Date(deadline))}。过期后不会执行，可以在卡上重新发起。` } as LarkCardElement,
      groupAnswerForm(record, questions, false)];
  }
  private confirmationElements(record: LarkInteraction, choices = record.durable!.choices, withFullTextNotice = false) {
    if (record.durable!.questions) return this.groupConfirmationElements(record, record.durable!.questions, confirmationDeadline(record));
    const deadline = deadlineText(new Date(confirmationDeadline(record)));
    return [questionElement('ask', record.question),
      { tag: 'markdown', element_id: 'workflow_confirmation_instructions',
        content: `**待答复** · ${record.multiple ? '至少选择一项并提交' : '请选择一项'}。截止时间为 ${deadline}。过期后不会执行，可以在卡上重新发起。` } as LarkCardElement,
      ...(withFullTextNotice ? [{ tag: 'markdown', content: askFullTextNotice } as LarkCardElement] : []),
      ...(record.multiple ? [multipleChoiceForm(record, choices)] : singleChoiceElements(record, choices))];
  }
  private async checkDiffDelivery(record: LarkInteraction) {
    const requester = record.event.senderOpenId;
    if (!requester || !await this.authorize(record, requester, 'turn.append') || !await this.live(record)) throw stale();
  }
  private async deliverAskFullText(record: LarkInteraction, event: LarkMessageEvent, question: string, labels: string[], diff?: string) {
    const attachment = await sendLarkFile(this.service, {
      chatId: event.chatId, replyMessageId: larkMessageAnchor(event),
      replyInThread: Boolean(event.threadId), allowReplyFallback: false
    }, {
      data: Buffer.from(askFullText(question, labels) + (diff ? '\n\n' + diff : ''), 'utf8'),
      filename: `question-${record.id}.txt`, idempotencyKey: `workflow_${record.id}_full`
    }, { warn: () => undefined }, this.store, async () => {
      if (diff) await this.checkDiffDelivery(record);
      else if (!await this.live(record)) throw stale();
    });
    if (!attachment.messageId || diff && attachment.chatId !== event.chatId) throw new Error('Question attachment delivery has no receipt');
  }
  /** 长说明只在卡上节选；提交值和全文保持原样，重试沿用持久化的同一份降级元素。 */
  private async degradeConfirmation(record: LarkInteraction) {
    const full = this.confirmationElements(record);
    if (this.withinAskCardBudget(full)) return full;
    const labels = askChoiceLabels(record.durable!.choices);
    await this.deliverAskFullText(record, record.event, record.question, labels);
    const choices = record.durable!.choices;
    const withoutDescriptions = choices.map(choice => ({ ...choice, description: undefined }));
    let fitted = this.confirmationElements(record, withoutDescriptions, true);
    if (!this.withinAskCardBudget(fitted)) throw new LarkServiceError('LARK_CONFIRMATION_TOO_LARGE', '问题和选项过长，请拆成一个较短的问题。', 400);
    const descriptions = choices.map(choice => Array.from(choice.description ?? ''));
    let low = 0, high = Math.max(...descriptions.map(characters => characters.length));
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      const excerpt = choices.map((choice, index) => {
        const characters = descriptions[index]!;
        return { ...choice, description: characters.length > middle ? `${characters.slice(0, middle).join('')}…` : choice.description };
      });
      const candidate = this.confirmationElements(record, excerpt, true);
      if (this.withinAskCardBudget(candidate)) { fitted = candidate; low = middle; }
      else high = middle - 1;
    }
    return fitted;
  }
  private async deliverConfirmation(record: LarkInteraction) {
    if (record.cardId || this.delivering.has(record.id) || this.closed || (record.deliveryRetryAt ?? 0) > Date.now()) return;
    this.delivering.add(record.id);
    try {
      if (await this.withheld(record)) return;
      const attempts = (record.deliveryAttempts ?? 0) + 1;
      record = await this.annotate(record, { deliveryAttempts: attempts, deliveryRetryAt: Date.now() + 5_000 * 2 ** (attempts - 1) });
      const elements = record.askPendingElements ?? await this.degradeConfirmation(record);
      if (!record.askPendingElements) record = await this.annotate(record, { askPendingElements: elements });
      const card = await this.service.reply({ messageId: larkMessageAnchor(record.event),
        ...(record.event.threadId ? { replyInThread: true } : {}), state: 'running', statusLabel: '待答复', awaitingHuman: true,
        readOnly: true, adhdMode: true, taskId: record.id, taskName: record.taskName || '待答复', permissionMode: 'ask', elements,
        idempotencyKey: `workflow_${record.id}` });
      const bound = await this.bindCard(record, card.messageId);
      await this.annotate(bound, { deliveryRetryAt: undefined });
    } catch (error) {
      this.log?.warn({ error, requestId: record.id, attempts: record.deliveryAttempts }, 'Delivering durable confirmation failed');
      if ((record.deliveryAttempts ?? 0) >= 5) await this.move(await this.current(record), 'expired');
    } finally {
      this.delivering.delete(record.id);
      await this.schedulePlanCheck(record.appId);
    }
  }
  /** 对账只看本地状态；群成员和操作人权限留到点击时（respondConfirmation、finishConfirmation）再查。 */
  private async reconcileConfirmation(record: LarkInteraction) {
    if (record.state === 'pending' && confirmationDeadline(record) <= Date.now()) return this.expireConfirmation(record);
    if (!await this.live(record, true)) {
      const ended = await this.move(record, 'expired');
      await this.renderClosed(ended, '已结束，未执行');
      return ended;
    }
    if (record.state === 'resolving') return this.finishConfirmation(record);
    await this.deliverConfirmation(record);
    return this.current(record);
  }
  /** 过了截止时间仍没人点：按已过期结案并收卡，不回放原请求。 */
  private async expireConfirmation(record: LarkInteraction) {
    const expired = await this.move(record, 'expired', undefined, { timedOutAt: new Date().toISOString(), reissuable: true });
    await this.renderClosed(expired, await this.expiryMessage(expired));
    return expired;
  }
  /** 过期的确认按原来的问题、选项和操作对象再出一张新卡：不执行，不带旧选择，24 小时重新计。同一张旧卡只能发起一次。 */
  private async reissueConfirmation(record: LarkInteraction, input: { actorId?: string; callback?: boolean }) {
    if (!input.callback || !record.durable || !record.reissuable || record.state !== 'expired') throw stale();
    const repeated = '已经重新发起过，请在新的确认卡上选择。';
    if (record.reissuedAs) return repeated;
    if (!await this.live(record)) throw new LarkServiceError('LARK_CONFIRMATION_ENDED', '原来的对话已经结束，不能重新发起。请发一条新消息，说明要继续的事项和你的选择。', 409);
    if (!input.actorId || !await this.authorize(record, input.actorId, 'run.interrupt')) throw new LarkServiceError('LARK_INTERACTION_DENIED', '当前账号无权重新发起这张确认卡。', 403);
    const { appId, sessionId, taskId, taskName, turn, event, question, multiple } = record;
    const { choices, questions, snapshot } = record.durable;
    // 新确认的 ID 由旧的决定：并发点击、点到一半重启都只会有这一条。先建新的，再把旧的标成已发起。
    const { record: next, created } = await this.create({ appId, sessionId, taskId, ...(taskName ? { taskName } : {}), turn, event }, 'ask', `reissue_${record.id}`, question, {
      adhdMode: true, structured: true, ...(multiple ? { multiple } : {}), durable: { choices, ...(questions ? { questions } : {}), snapshot },
      expiresAt: new Date(Date.now() + larkPermissionTimeoutMs).toISOString()
    }, createHash('sha256').update(`reissue\0${record.id}`).digest('hex').slice(0, 24));
    const closed = await this.annotate(record, { reissuedAs: next.id, cardClosedAt: undefined, closeAttempts: 0, closeRetryAt: undefined });
    await this.renderClosed(closed, await this.expiryMessage(closed));
    if (!created) return repeated;
    void this.deliverConfirmation(next).catch(error => this.log?.warn({ error, requestId: next.id }, 'Delivering reissued confirmation failed; reconcile will retry'));
    return '已重新发起，请在新的确认卡上选择。';
  }
  private async finishConfirmation(record: LarkInteraction) {
    if (this.confirming.has(record.id)) return record;
    this.confirming.add(record.id);
    try {
      // Recheck current authority on recovery, before the idempotent inbox seed.
      if (!record.actorId || !await this.live(record) || !await this.authorize(record, record.actorId, 'run.interrupt')) {
        const ended = await this.move(record, 'expired');
        await this.renderClosed(ended, '已结束，未执行');
        return ended;
      }
      if (!this.onConfirmation) throw new LarkServiceError('LARK_CONFIRMATION_UNAVAILABLE', '确认暂不可用，请稍后重试。', 409);
      await this.onConfirmation(record);
      const answered = await this.move(record, 'answered');
      await this.renderClosed(answered, await this.closedMessage(answered));
      return answered;
    } finally { this.confirming.delete(record.id); }
  }
  private async respondConfirmation(record: LarkInteraction, input: { actorId?: string; callback?: boolean; answer?: string; selected?: string[]; group?: Array<{ selected: string[]; other: string }> }) {
    if (record.state === 'expired') throw new LarkServiceError('LARK_CONFIRMATION_ENDED', await this.expiryMessage(record), 409);
    if (!input.callback) throw new LarkServiceError('LARK_CONFIRMATION_CLICK_REQUIRED', '请点击卡片选项。', 400);
    if (record.state === 'pending' && confirmationDeadline(record) <= Date.now()) {
      const expired = await this.expireConfirmation(record);
      throw new LarkServiceError('LARK_CONFIRMATION_ENDED', await this.expiryMessage(expired), 409);
    }
    if (!await this.live(record)) {
      if (record.state === 'pending') await this.renderClosed(await this.move(record, 'expired'), '已结束，未执行');
      throw new LarkServiceError('LARK_CONFIRMATION_ENDED', '已结束，未执行', 409);
    }
    if (!input.actorId || !await this.authorize(record, input.actorId, 'run.interrupt')) throw new LarkServiceError('LARK_INTERACTION_DENIED', '当前账号无权确认。', 403);
    if (record.state !== 'pending') return '已登记，请勿重复确认。';
    const { questions } = record.durable!;
    if (questions) {
      const answers = groupAnswers(questions, input.group ?? [], false);
      record = await this.move(record, 'resolving', input.actorId, { durable: { ...record.durable!, answer: relayAskGroupAnswerText(questions, answers),
        shownAnswer: relayAskGroupAnswerText(questions, groupAnswers(questions, input.group ?? [], false, choice => askChoiceName(choice.label))) } });
      const finished = await this.finishConfirmation(record);
      if (finished.state === 'expired') throw new LarkServiceError('LARK_CONFIRMATION_ENDED', await this.expiryMessage(finished), 409);
      return '已收到答复，后续进度见原对话消息。';
    }
    const selected = record.multiple ? [...new Set(input.selected ?? [])] : [input.answer?.trim() ?? ''];
    const choices = record.durable!.choices;
    if (!selected.length || selected.some(value => !choices.some(choice => (choice.value ?? choice.label) === value))) {
      throw new LarkServiceError('LARK_ANSWER_CHOICE_INVALID', '请选择卡片上的选项。', 400);
    }
    const answerLabel = choices.filter(choice => selected.includes(choice.value ?? choice.label)).map(choice => askChoiceName(choice.label)).join('、');
    record = await this.move(record, 'resolving', input.actorId, { answerLabel,
      durable: { ...record.durable!, answer: selected.join('、'), selected } });
    const finished = await this.finishConfirmation(record);
    if (finished.state === 'expired') throw new LarkServiceError('LARK_CONFIRMATION_ENDED', await this.expiryMessage(finished), 409);
    return '已收到答复，后续进度见原对话消息。';
  }

  private async planLive(record: LarkInteraction) {
    if (this.closed) return false;
    const latest = latestTaskForPlan(await this.runtime.getTasks?.(record.sessionId) ?? []);
    return latest?.id === record.taskId && latest.status === 'completed';
  }
  /** 没有任务心跳时，在最近的计划提醒、截止或关闭重试时刻对账。 */
  private async schedulePlanCheck(appId: string) {
    if (this.closed) return;
    const now = Date.now();
    const records = await this.list(appId);
    if (this.closed) return;
    const due = records.filter(record => record.kind === 'plan' && record.state === 'pending' && record.expiresAt && record.cardId)
      .flatMap(record => [Date.parse(record.expiresAt!), ...(record.remindedAt ? [] : [Date.parse(record.expiresAt!) - larkPermissionTimeoutMs + larkPermissionReminderAfterMs])])
      .filter(at => at > now);
    due.push(...records.filter(record => record.durable && record.state === 'pending' && record.cardId).map(confirmationDeadline).filter(at => at > now));
    due.push(...records.filter(record => record.durable && record.state === 'pending' && !record.cardId && record.deliveryRetryAt && (record.deliveryAttempts ?? 0) < 5).map(record => Math.max(now, record.deliveryRetryAt!)));
    due.push(...records.filter(record => record.kind !== 'result' && !['pending', 'resolving'].includes(record.state)
      && !record.cardClosedAt && record.closeRetryAt && (record.closeAttempts ?? 0) < 5).map(record => Math.max(now, record.closeRetryAt!)));
    clearTimeout(this.planTimers.get(appId));
    this.planTimers.delete(appId);
    if (!due.length) return;
    const timer = setTimeout(() => {
      this.planTimers.delete(appId);
      void timeLoop('lark.interaction-plan-check', this.log, () => this.reconcile(appId), undefined, appId).catch(() => this.schedulePlanCheck(appId));
    }, Math.min(...due) - now + 1_000);
    timer.unref();
    this.planTimers.set(appId, timer);
  }
  /** 决定已占住（resolving）：提交下一轮，再落到终态并把计划卡收成只读。 */
  private async finishPlan(record: LarkInteraction) {
    if (record.decision !== 'cancel') {
      if (!this.onPlanDecision) throw new LarkServiceError('LARK_PLAN_UNAVAILABLE', '当前服务不能提交计划的下一轮。', 409);
      await this.onPlanDecision(record);
    }
    const closed = await this.move(record, record.decision === 'approve' ? 'approved' : record.decision === 'revise' ? 'needs_changes' : 'rejected');
    await clearTaskReportSafely(this.store, record.taskId);
    const actor = isGroupChat(closed.event.chatType) && closed.actorId ? renderGroupMention(closed.actorId) : undefined;
    const outcome = closed.state === 'approved' ? '已批准' : closed.state === 'needs_changes' ? '已提修改意见' : '已取消';
    await this.renderClosed(closed, [[outcome, actor, shanghaiClock(Date.parse(closed.updatedAt))].filter(Boolean).join(' · '), planClosedText(closed)].join('\n\n'));
    return closed;
  }
  /** local：持久确认只核本地状态，不查群成员（对账用）。 */
  private async live(record: LarkInteraction, local = false) {
    if (record.durable) return !this.closed && await this.confirmationAvailable?.(record, !local) === true;
    if (record.kind === 'plan') return this.planLive(record);
    const relay = record.kind === 'ask' ? this.broker?.get(record.nativeId) : undefined;
    if (relay?.mode === 'return-answer' && relay.requestId) {
      if (this.closed || relay.sessionId !== record.sessionId || relay.taskId && relay.taskId !== record.taskId) return false;
      await this.broker!.refreshPending(record.sessionId);
      const current = await this.broker!.result(record.sessionId, relay.requestId);
      return current.status === 'pending' && current.continuation === 'available' && relayDiffDigest(current) === record.diffDigest
        && (!record.diffDigest || current.expiresAt === record.expiresAt && Date.parse(current.expiresAt) > Date.now());
    }
    if (this.closed || record.diffDigest || record.boot !== this.boot) return false;
    if ((await readLarkRuntimeTask(this.runtime, record.sessionId, record.taskId))?.status !== 'running') return false;
    return record.kind === 'ask'
      ? this.broker?.get(record.nativeId)?.status === 'pending'
      : (await this.runtime.getPendingPermissions?.(record.sessionId))?.some(item => item.id === record.nativeId) === true;
  }
  /** Same liveness and operator checks as the original request, without consuming it. */
  async actionableBy(record: LarkInteraction, actor: string, now: number) {
    const expiry = record.durable ? confirmationDeadline(record) : record.expiresAt ? Date.parse(record.expiresAt) : undefined;
    if (record.kind === 'result' || record.state !== 'pending' || record.targetUserId && record.targetUserId !== actor
      || expiry !== undefined && (!Number.isFinite(expiry) || expiry <= now)) return false;
    if (record.kind === 'ask' && actor !== record.event.senderOpenId && this.runtime.isRiskContinuation?.(record.sessionId, record.taskId)) return false;
    return await this.live(record) && await this.authorize(record, actor, record.kind === 'permission' ? 'high_risk.execute' : 'run.interrupt');
  }

  async pendingAsks(appId: string, sessionId?: string) {
    const records: LarkInteraction[] = this.store.listPendingLarkAsks
      ? (await this.store.listPendingLarkAsks(appId, sessionId)).map(row => JSON.parse(row.value))
      : await this.list(appId);
    const pending: LarkInteraction[] = [];
    for (const record of records) {
      if (sessionId !== undefined && record.sessionId !== sessionId) continue;
      if (!record.durable && record.kind === 'ask' && record.state === 'pending' && record.cardId && await this.live(record)) pending.push(record);
    }
    return pending;
  }
  private askQuestions(record: LarkInteraction) { return this.broker?.get(record.nativeId)?.questions; }
  /** 这条提问是不是一次问多题。 */
  asksGroup(record: LarkInteraction) { return Boolean(this.askQuestions(record)); }
  askChoices(record: LarkInteraction): RelayAskChoice[] { return this.broker?.get(record.nativeId)?.choices ?? []; }
  /**
   * 不引用卡片的直接回复算不算这条提问的回答：带选项的只认对得上某个选项的文字，自由作答照旧都算。
   * 一次问多题的，只有 addressed 为真（见 LarkWorkflowRoutes.addressesAsk）时整段算作统一回复：群里没 @ 的话可能是同事间的讨论，「停一下」这类控制语也不算。
   */
  acceptsReply(record: LarkInteraction, text: string, addressed: boolean) {
    if (record.diffDigest) return false;
    if (this.askQuestions(record)) return addressed;
    const choices = this.askChoices(record);
    return !choices.length || matchesAskChoice(choices, text);
  }
  /** 过期的提问：已收成 expired，或仍记为 pending 但执行端已不再等这条回答。 */
  private async askExpired(record: LarkInteraction) {
    if (record.state === 'expired') return true;
    if (record.state !== 'pending' || await this.live(record) || this.broker?.get(record.nativeId)?.status === 'answering') return false;
    try { await this.renderClosed(await this.move(record, 'expired'), await this.expiryMessage(record)); }
    catch { return false; }
    return true;
  }
  async respond(input: { appId: string; chatId: string; actorId?: string; requestId: string; action: 'answer' | 'reissue' | 'approve' | 'reject' | 'accept' | 'changes' | 'allow_session' | 'allow_workspace' | 'plan_approve' | 'plan_revise' | 'plan_cancel'; answer?: string; reason?: string; selected?: string[]; other?: string; group?: Array<{ selected: string[]; other: string }>; cardId?: string; generation?: string; callback?: boolean; deferClose?: boolean }): Promise<string> {
    if (!input.deferClose) return this.respondNow(input);
    const key = prefix(input.appId) + input.requestId;
    const entry = this.deferredCloses.get(key) ?? { active: 0, timer: undefined };
    clearTimeout(entry.timer);
    entry.active++;
    this.deferredCloses.set(key, entry);
    try { return await this.respondNow(input); }
    finally {
      if (--entry.active === 0 && !this.closed) {
        entry.timer = setTimeout(() => {
          this.deferredCloses.delete(key);
          void (async () => {
            const raw = await this.store.get(key);
            if (this.closed || !raw) return;
            const record = JSON.parse(raw) as LarkInteraction;
            if (!['pending', 'resolving'].includes(record.state)) await this.renderClosed(record, await this.closedMessage(record));
          })().catch(error => this.log?.warn({ error, requestId: input.requestId }, '延迟收卡失败，等待终态补关'));
        }, this.deferredCloseMs);
        entry.timer.unref();
      }
    }
  }
  private requireContinuationRequester(record: LarkInteraction, actor: string) {
    if (record.kind === 'ask' && actor !== record.event.senderOpenId && this.runtime.isRiskContinuation?.(record.sessionId, record.taskId))
      throw new LarkServiceError('LARK_INTERACTION_DENIED', '只有原请求发起人可以回答本次高危操作续跑中的提问。', 403);
  }
  private async respondNow(input: Parameters<LarkWorkflowInteractions['respond']>[0]) {
    const raw = await this.store.get(prefix(input.appId) + input.requestId);
    if (!raw || !input.actorId) throw stale();
    let record = JSON.parse(raw) as LarkInteraction;
    if (record.event.chatId !== input.chatId || record.appId !== input.appId || !record.cardId) throw stale();
    if (record.diffDigest && (input.cardId !== record.cardId || input.other !== undefined || input.callback &&
      !record.askPendingElements?.some(element => element.element_id === 'workflow_answer_form' || element.element_id === 'workflow_answer_choice_0'))) throw stale();
    if (input.callback && (input.cardId !== record.cardId || input.generation !== record.boot)) throw stale();
    const expectedKind = input.action === 'answer' || input.action === 'reissue' ? 'ask' : ['approve', 'reject', 'allow_session', 'allow_workspace'].includes(input.action) ? 'permission' : input.action.startsWith('plan_') ? 'plan' : 'result';
    if (record.kind !== expectedKind) throw stale();
    this.requireContinuationRequester(record, input.actorId);
    if (input.action === 'reissue') return this.reissueConfirmation(record, input);
    if (record.durable) return this.respondConfirmation(record, input);
    if (input.action === 'allow_session') {
      if (!record.sessionAllowKey) throw new LarkServiceError('LARK_SESSION_ALLOW_UNAVAILABLE', '这条命令不能设为本会话允许，请点「允许本次」。', 400);
      if (input.actorId !== record.event.senderOpenId) throw new LarkServiceError('LARK_INTERACTION_DENIED', '只有发起人可以设置本会话允许此命令。', 403);
    }
    if (input.action === 'allow_workspace') {
      if (!record.workspaceRule || !this.workspaceApprovals) throw new LarkServiceError('LARK_WORKSPACE_ALLOW_UNAVAILABLE', '这条命令不能设为本工作区允许，请点「允许本次」。', 400);
      if (!await this.authorizeWorkspaceRule?.(record, input.actorId).catch(() => false)) throw new LarkServiceError('LARK_INTERACTION_DENIED', '只有机器人所有者或管理员可以设置本工作区允许此类命令。', 403);
    }
    // 提问过期后发起人再用文字回复：答案不再作废，交回调用方附上原问题，作为一条新消息发给 Agent。
    // 只认发起人本人；新消息照常走建任务的授权，这里不代任何人答题。
    // 现行提问（带 requestId）过期后仍拦下这条回复，但在授权之前就回过期说明：那一轮多半已结束，授权必然不过，发起人只会看到「无权操作」。
    if (record.kind === 'ask' && !input.callback && input.actorId === record.event.senderOpenId) {
      const returnAnswer = this.broker?.get(record.nativeId)?.mode === 'return-answer';
      if (!record.diffDigest && !returnAnswer && await this.askExpired(record)) {
        throw new LarkServiceError('LARK_ASK_EXPIRED', '这条提问已过期，回复会作为新消息发给 Agent。', 409, { question: record.question });
      }
      if (returnAnswer && record.state === 'expired' && !record.durable && record.adhdMode !== true) {
        const message = await this.expiryMessage(record);
        await this.renderClosed(record, message);
        throw new LarkServiceError('LARK_INTERACTION_EXPIRED', message, 409);
      }
    }
    // 计划卡三个动作与验收、中断同一道：发起人本来就能直接发这个任务，批准计划不要更高权限。
    const policy: PolicyAction = input.action === 'approve' || input.action === 'allow_session' || input.action === 'allow_workspace' ? 'high_risk.execute' : 'run.interrupt';
    if (!await this.authorize(record, input.actorId, policy)) throw new LarkServiceError('LARK_INTERACTION_DENIED', '当前账号无权操作此任务。', 403);
    if (record.kind === 'ask' && this.broker?.get(record.nativeId)?.status === 'answering') throw stale();
    // 截止时间已过而对账还没轮到它：先按超时收尾，迟到的批准不再生效。
    if (record.state === 'pending' && pastDeadline(record)) record = await this.timeoutPermission(record);
    if (record.state !== 'pending') {
      if (record.state === 'expired') {
        const message = await this.expiryMessage(record);
        await this.renderClosed(record, message);
        throw new LarkServiceError('LARK_INTERACTION_EXPIRED', message, 409);
      }
      throw stale();
    }
    if (record.kind === 'plan') {
      const decision: LarkPlanDecision = input.action === 'plan_approve' ? 'approve' : input.action === 'plan_revise' ? 'revise' : 'cancel';
      const feedback = input.answer?.trim() ?? '';
      if (decision === 'revise' && !feedback) throw new LarkServiceError('LARK_ANSWER_EMPTY', '请先写下修改意见再提交。', 400);
      if (!await this.planLive(record)) {
        await this.renderClosed(await this.move(record, 'expired'), planStaleText).catch(() => undefined);
        throw new LarkServiceError('LARK_INTERACTION_EXPIRED', planStaleText, 409);
      }
      record = await this.move(record, 'resolving', input.actorId, { decision, ...(decision === 'revise' ? { feedback: feedback.slice(0, 2000) } : {}) });
      try { await this.finishPlan(record); }
      catch (error) {
        // 下一轮没提交成功：放回待处理，卡上还能再点。
        await this.move(record, 'pending').catch(() => undefined);
        throw error;
      }
      return decision === 'approve' ? '已批准，Agent 开始按计划执行，进度发在下方。' : decision === 'revise' ? '已提交修改意见，Agent 会重新出计划。' : '已取消，这份计划不会执行。';
    }
    if (record.kind === 'result') {
      record = await this.move(record, input.action === 'accept' ? 'accepted' : 'needs_changes', input.actorId);
      await clearTaskReportSafely(this.store, record.taskId);
      return input.action === 'accept' ? '已记录验收通过。' : '已记录需要修改。请回复结果卡片，说明具体修改要求。';
    }
    if (!await this.live(record)) {
      const message = await this.expiryMessage(record);
      await this.renderClosed(await this.move(record, 'expired'), message);
      throw new LarkServiceError('LARK_INTERACTION_EXPIRED', message, 409);
    }
    // 结构化卡只接受选项集合内的提交值：单选值来自按钮 value，多选值来自表单 form_value。
    // 校验在 resolving CAS 之前，失败时卡片保持 pending，读者仍可引用卡片回复。
    let answerText = '';
    let answers: string[] | undefined;
    let echo = '';
    if (input.action === 'answer') {
      // 严格选项校验只约束卡片回调：按钮/表单的提交值必须是渲染过的选项，防止伪造 value。
      // 普通提问仍接收自由文本，差异提问只能引用原卡选择可见选项。
      const questions = this.askQuestions(record);
      if (questions && input.callback) {
        answers = groupAnswers(questions, input.group ?? [], record.adhdMode !== true);
        answerText = relayAskGroupAnswerText(questions, answers);
      } else if (record.structured && input.callback) {
        const values = (this.broker?.get(record.nativeId)?.choices ?? []).map(choice => choice.value ?? choice.label);
        const invalidChoice = () => new LarkServiceError('LARK_ANSWER_CHOICE_INVALID', '提交的选项已失效，请点选卡片上的最新选项，或引用本卡片直接回复答案。', 400);
        // 「其他」文字只有带输入框的普通提问卡才会提交；ADHD 提问卡只收选项，带了也不采纳。
        const other = record.adhdMode === true ? undefined : input.other?.trim();
        if (other && freeTextInputViolation(other, freeTextInputMaxLength)) throw new LarkServiceError('LARK_ANSWER_TOO_LONG', `其他答案不能超过 ${freeTextInputMaxLength} 个字符。`, 400);
        if (record.multiple) {
          const picked = Array.isArray(input.selected)
            ? [...new Set(input.selected.filter((value): value is string => typeof value === 'string'))]
            : [];
          if (picked.some(value => !values.includes(value))) throw invalidChoice();
          if (!picked.length && !other) throw invalidChoice();
          // 选项和「其他」文字都有时分行标明：Agent 收到的是一条文本，要能分清哪些是所选项、哪些是补充。
          answerText = picked.length && other ? `所选项：${picked.join('、')}\n补充文字：${other}` : picked.length ? picked.join('、') : other!;
        } else if (input.other !== undefined && record.adhdMode !== true) {
          if (!other) throw new LarkServiceError('LARK_ANSWER_EMPTY', '请先填写其他答案，或点选上方选项。', 400);
          answerText = other;
        } else {
          answerText = input.answer?.trim() ?? '';
          if (!answerText || !values.includes(answerText)) throw invalidChoice();
        }
      } else {
        answerText = input.answer?.trim() ?? '';
        // 差异提问不能猜测选项，也不接收自由文本。
        const choice = matchChoice(this.broker?.get(record.nativeId)?.choices ?? [], answerText, !!record.diffDigest);
        if (choice !== undefined) answerText = choice;
        else if (record.diffDigest) throw new LarkServiceError('LARK_ANSWER_CHOICE_INVALID', '请引用原提问卡回复有效的选项名称。', 400);
        else if (!input.callback) echo = escapeLarkPromptEcho(larkCommandEcho(redactTraceText(answerText), 200));
      }
      if (!answerText) throw new LarkServiceError('LARK_ANSWER_EMPTY', '回答不能为空。', 400);
    }
    // 拒绝说明：与「拒绝」同一授权、同一幂等路径；只在最终提交前清洗，空说明等同于普通拒绝。
    const rejectReasonText = input.action === 'reject' && typeof input.reason === 'string' ? cleanPermissionRejectReason(input.reason) : undefined;
    if (rejectReasonText && freeTextInputViolation(rejectReasonText, permissionRejectReasonMaxLength)) throw new LarkServiceError('LARK_REASON_TOO_LONG', `拒绝说明不能超过 ${permissionRejectReasonMaxLength} 个字符。`, 400);
    const rejectReason = rejectReasonText ? rejectReasonSummary(rejectReasonText) : undefined;
    const answerLabel = record.kind === 'ask' && record.adhdMode === true
      ? (this.broker?.get(record.nativeId)?.choices ?? []).filter(choice => (input.selected ?? [answerText]).includes(choice.value ?? choice.label)).map(choice => askChoiceName(choice.label)).join('、') || undefined
      : undefined;
    if (record.kind === 'permission' && input.action !== 'reject') {
      const request = (await this.runtime.getPendingPermissions?.(record.sessionId))?.find(item => item.id === record.nativeId);
      if (!request || !record.permissionDigest || permissionDigest(request) !== record.permissionDigest)
        throw new LarkServiceError('LARK_PERMISSION_INCOMPLETE', permissionDisclosureNotice, 409);
      if (input.action === 'allow_session' && sessionAllowKey(request, true) !== record.sessionAllowKey) throw stale();
      if (input.action === 'allow_workspace') {
        const current = await this.workspaceApprovals!.candidate({ appId: record.appId, sessionId: record.sessionId, taskId: record.taskId, requester: record.event.senderOpenId }, request);
        if (!current || current.workspace !== record.workspaceRule?.workspace || current.pattern !== record.workspaceRule.pattern) throw stale();
      }
      if (pastDeadline(record)) throw stale();
    }
    record = await this.move(record, 'resolving', input.actorId);
    try {
      // The authoritative broker/runtime repeats the single-consumer and liveness check.
      if (input.action === 'answer') await this.broker!.answer(record.nativeId, answerText, { sessionId: record.sessionId, handledBy: input.actorId, ...(answers ? { answers } : {}), ...(record.diffDigest ? { diffDigest: record.diffDigest } : {}),
        beforeClaim: async () => {
          this.requireContinuationRequester(record, input.actorId!);
          if (record.diffDigest) await this.checkDiffDelivery(record);
          if (!await this.authorize(record, input.actorId!, 'turn.append')) throw new LarkServiceError('LARK_INTERACTION_DENIED', '当前账号无权回答此任务。', 403);
        } });
      else {
        const resolved = rejectReasonText
          ? await this.runtime.resolvePermission!(record.sessionId, record.nativeId, false, rejectReasonText)
          : await this.runtime.resolvePermission!(record.sessionId, record.nativeId, input.action !== 'reject');
        if (resolved === false) throw stale();
      }
    } catch (error) {
      if ((error as { code?: string }).code === 'PERMISSION_ACCEPTED_AUDIT_FAILED') {
        if (input.action === 'allow_session') this.allowForSession(record);
        if (input.action === 'allow_workspace') await this.rememberWorkspaceRule(record, input.actorId);
        await this.move(record, input.action === 'reject' ? 'rejected' : 'approved', undefined, rejectReason ? { rejectReason } : {}).catch(() => undefined);
        return '执行端已接受决策，审计回执暂未完成；请勿重复提交。';
      }
      // Runtime may reject before its driver consumes the decision (for example
      // while persisting intent). A live permission remains safely retryable;
      // do not burn its fixed interaction id.
      const code = (error as { code?: string }).code;
      if (record.kind === 'permission' && !['PERMISSION_NOT_FOUND', 'PERMISSION_EXPIRED', 'LARK_INTERACTION_EXPIRED'].includes(code ?? '') && await this.live(record)) {
        const pending = await this.move(record, 'pending');
        await this.renderPendingPermission(pending);
        throw error;
      }
      if (record.kind === 'ask') {
        const ask = this.broker?.get(record.nativeId);
        if (ask?.status === 'answered') {
          const answered = await this.move(record, 'answered', undefined, { ...this.askAttribution(record, ask.handledBy) });
          await this.renderClosed(answered, await this.closedMessage(answered));
          throw error;
        }
        if (!ask || ['pending', 'answering'].includes(ask.status)) {
          // The broker may restore pending after a failed receipt write. No
          // terminal receipt means the original card must remain actionable.
          await this.move(record, 'pending', undefined, { actorId: undefined });
          throw error;
        }
      }
      await this.renderClosed(await this.move(record, 'expired'), await this.expiryMessage(record));
      throw error;
    }
    if (input.action === 'allow_session') this.allowForSession(record);
    const ruleSaved = input.action === 'allow_workspace' ? await this.rememberWorkspaceRule(record, input.actorId) : false;
    const state = input.action === 'answer' ? 'answered' : input.action === 'reject' ? 'rejected' : 'approved';
    try { record = await this.move(record, state, undefined, { ...(answerLabel ? { answerLabel } : {}), ...(rejectReason ? { rejectReason } : {}) }); }
    catch { return '执行端已接受决策，回执记录暂未更新；请勿重复提交。'; }
    // 关闭后的卡写清结果、处理人和时间；ADHD 模式回显受控选项文案，自由文本回答不上卡。
    const actor = isGroupChat(record.event.chatType) && record.actorId ? renderGroupMention(record.actorId) : undefined;
    const outcome = [input.action === 'answer' ? answerOutcome(record) : input.action === 'reject' ? '已拒绝' : '已允许', actor, shanghaiClock(Date.parse(record.updatedAt))].filter(Boolean).join(' · ');
    const ruleNote = !record.workspaceRule ? '' : ruleSaved
      ? `本工作区之后执行 ${workspaceRuleLabel(record.workspaceRule.pattern)}（只带允许的参数）会自动允许。`
      : '本次已允许，但工作区规则没有保存成功，之后仍会弹卡。';
    const rendered = await this.renderClosed(record, input.action === 'allow_session' ? `${outcome}\n\n本会话内完全相同的命令之后会自动允许。`
      : input.action === 'allow_workspace' ? `${outcome}\n\n${ruleNote}` : withRejectReason(outcome, rejectReason));
    if (!rendered) return '已处理，卡片状态更新失败，稍后自动重试；请勿重复提交。';
    if (input.action === 'answer') return echo ? `回答已送达原任务：${echo}` : '回答已送达原任务。';
    if (input.action === 'allow_workspace') return `已允许。${ruleNote}`;
    return input.action === 'allow_session' ? '已允许，本会话内完全相同的命令之后会自动允许。' : input.action === 'approve' ? '执行端已接受本次批准。' : '执行端已接受拒绝。';
  }
  async quoted(appId: string, event: LarkMessageEvent) {
    if (!event.parentId) return undefined;
    return (await this.list(appId)).find(record => (record.cardId === event.parentId || (record.kind === 'result' || record.kind === 'plan') && record.relatedCardIds?.includes(event.parentId!)) && record.event.chatId === event.chatId);
  }
}
