import { withAgentHandoffs } from '../cards/agent-handoffs.js';
import { readAgentHandoffs } from './agent-handoff.js';
import { planTerminalDelivery, type TerminalState } from '../coordinator/terminal-plan.js';
import { resolveNeedsYouMentions } from './needs-you-mentions.js';
import type { ReplyPolish } from './reply-polish.js';
import { explicitFinalTextReceiptReader, completeExplicitFinal, readConfirmedExplicitFinal, explicitFinalContext, hasExplicitFinal, withExplicitFinalLock } from './explicit-final.js';
import { sleep } from '../../daemon/time.js';
import { closeLarkUnknownTaskNotice, describeLarkTaskRecovery, notifyLarkTaskRecovery, verifiedLarkRecoveryOutput, type LarkBlockingTurn } from '../coordinator/task-recovery.js';
import { readTaskReportSafely } from '@dutydeck/shared';
import { taskReportCardElements } from '../cards/task-report-card.js';
import { deferredConfirmationId } from '@dutydeck/shared';
import type { AgentEvent, ChannelMapping, ChannelMappingRepository, ConfigRepository, TaskRecord } from '@dutydeck/shared';
import { defaultLarkTraceLimit, larkPermissionMode, type StoredLarkConfig } from '../../bots/config.js';
import { externalResultWithheld, isExternalResultWithheld } from '../../bots/group-facts.js';
import { boundLarkCardElements } from '../cards/layout.js';
import { type LarkCardInput, type LarkCardService, type LarkWriteGuard, LarkServiceError } from '../api/client.js';
import { LARK_LAUNCHER_RECOVERY_NOTE, larkGroupCachedErrorAlerts } from '../cards/alerts.js';
import { eventsForRuntimeTask, larkTaskSteering, loadLarkTaskEvents, loadLarkTaskWindow, steeringOutcomeText, terminalTaskStates } from '../cards/task-events.js';
import { hasUnresolvedToolCalls } from '../cards/tool-presentation.js';
import { isLarkCardContentRejected, isLarkMessageRateLimit, isLarkMessageUnupdatable, larkRateLimitBackoffMs, patchRejectedCardDelta } from '../cards/renderer-errors.js';
import { larkAgentResultImages, larkCancellationStatusLabel, renderLarkProcessElements, renderLarkResultElements } from '../cards/renderer.js';
import { deliverLarkStatusReaction, larkAgentImagesOnCard, larkResultPresentation, readConfirmedLarkResult, sendLarkResult } from './result-delivery.js';
import { RECOVERY_TRACKING_NOTE } from '../coordinator/recovery-notes.js';
import { isLarkDeterministicFailure } from '../api/gate.js';
import { redactTraceText } from '../../platform/secret-redaction.js';
import { larkNotice } from '../../bots/notify-tier.js';
import type { ListenerLog, LarkRuntime } from '../listener/listener.js';
import { readLarkRuntimeTask } from '../listener/runtime.js';
import type { PersistedLarkCardTask } from '../coordinator/coordinator.js';
import { larkRecoveryNoticeExpired, type LarkHeldCause } from '../coordinator/turn-redispatch.js';
import { parseCardFields, parseCardTask, persistedReplyTarget } from '../coordinator/persisted-card-task.js';
import { persistedRecallLine } from '../scenarios/legacy.js';

/** 过程卡顶部场景关联那一行：新映射存 scenario_recall，升级前的存 alert_recall。 */
const recallOf = (persisted: PersistedLarkCardTask) => {
  const line = persistedRecallLine(persisted);
  return line ? { scenarioRecall: line } : {};
};

export type LarkInterruptedTurn = { kind: 'handled' } | ({ kind: 'hold' } & LarkHeldCause);

// 进程重启后分别对账执行过程卡的终态和独立结果消息。

const persistedCardTask = (value?: string | null): PersistedLarkCardTask | undefined => {
  if (!value) return;
  try {
    return parseCardTask(value);
  } catch { return; }
};

function cardForRetry(saved: PersistedLarkCardTask, retry: NonNullable<ReturnType<LarkRuntime['getTaskManualRetry']>>): PersistedLarkCardTask {
  if (retry.attemptId === saved.retry_attempt_id) return saved;
  // 旧版本没有执行编号的同状态收据，无法证明属于上一次。过期的历史结果也不追发。
  if (!saved.retry_attempt_id && saved.final_delivery_state && retry.status === saved.state) return saved;
  if (terminalTaskStates.has(retry.status) && larkRecoveryNoticeExpired(Date.parse(retry.updatedAt))) return saved;
  return {
    ...saved, retry_attempt_id: retry.attemptId, started_at: Date.parse(retry.createdAt), state: 'queued',
    ...(saved.final_message_id ? { earlier_message_ids: [...saved.earlier_message_ids ?? [], saved.final_message_id].slice(-20) } : {}),
    final_message_id: undefined, final_attachment_message_id: undefined, final_card_input: undefined, final_elements: undefined,
    final_delivery_state: undefined, final_delivery_error: undefined, final_delivery_attempts: undefined,
    final_delivery_retry_at: undefined, final_delivery_first_failed_at: undefined, recovery_status_key: undefined
  };
}

/** 结果卡瞬时失败后按映射退避：5 秒起翻倍，最长 5 分钟。 */
const larkResultRetryDelayMs = (attempts: number) => Math.min(5 * 60_000, 5_000 * 2 ** Math.max(0, attempts - 1));
/**
 * 瞬时失败最多自动重试的时长，从首次投递前持久化的时间算起（兼容旧记录的首次失败时间）。飞书同一 UUID 只在 1 小时内去重：
 * 超过这段时间再重发，前一次若其实已经送达，群里就会出现两份结果。
 */
const larkResultRetryWindowMs = 60 * 60_000;
const larkResultRetryExpiredReason = '自动重试超过 1 小时仍未确认送达，已停止自动重试；结果可能已送达，也可能没有';
// Local relay permission can return before the bounded delivery window ends.
const deterministicDeliveryFailure = (error: unknown) => isLarkDeterministicFailure(error)
  && !(error instanceof LarkServiceError && error.code === 'FINAL_RELAY_REVOKED');
const deliveryFailureReason = (error: unknown) => redactTraceText(error instanceof Error ? error.message : String(error)).slice(0, 300);

export type LarkResultDeliveryIssue = {
  sessionId: string; messageId: string; chatId: string; taskName: string;
  state: 'failed' | 'retrying'; error?: string; attempts?: number; retryAt?: string;
};
/** 结果没送达的轮次：已判定失败的，和正在退避重发的。/status 与 dutydeck recovery 共用。 */
export function larkResultDeliveryIssues(mappings: ChannelMapping[]): LarkResultDeliveryIssue[] {
  return mappings.flatMap((mapping): LarkResultDeliveryIssue[] => {
    let saved;
    try { saved = parseCardFields(mapping.extra); } catch { return []; }
    if (!saved?.app_id || !saved.chat_id || !saved.task_name || !saved.state || saved.started_at === undefined) return [];
    if (saved.final_delivery_state === 'delivered' || saved.final_delivery_state === 'reaction') return [];
    const base = { sessionId: mapping.sessionId, messageId: mapping.externalId, chatId: saved.chat_id, taskName: saved.task_name,
      ...(saved.final_delivery_error ? { error: saved.final_delivery_error } : {}) };
    if (saved.final_delivery_state === 'failed') return [{ ...base, state: 'failed' }];
    if (!saved.final_delivery_attempts) return [];
    return [{ ...base, state: 'retrying', attempts: saved.final_delivery_attempts,
      ...(saved.final_delivery_retry_at ? { retryAt: new Date(saved.final_delivery_retry_at).toISOString() } : {}) }];
  });
}

// 旧版实时订阅可能把原执行的空结果发到了重跑卡。仅原地补齐本次执行，绝不另发消息。
async function restoreMissingRetryOutput(input: Parameters<typeof performLarkCardReconcile>[0], mapping: ChannelMapping, saved: PersistedLarkCardTask) {
  const { runtime, cardMappings, config } = input;
  const { sessionId, externalId } = mapping;
  const { runtime_task_id: taskId, retry_attempt_id: attemptId, final_elements: previous, final_card_input: card, final_message_id: messageId } = saved;
  if (!taskId || !attemptId || !messageId || saved.app_id !== config.appId || card?.cardKind !== 'result'
    || card.taskId !== externalId || card.sessionId !== sessionId || saved.final_attachment_message_id
    || saved.retry_output_withheld === attemptId
    || !previous?.some(item => item.element_id === 'result_missing') || previous.some(item => item.element_id === 'final_output')) return;
  const current = async () => {
    const task = await readLarkRuntimeTask(runtime, sessionId, taskId);
    return task?.status === 'completed' && task.currentAttemptId === attemptId && !larkRecoveryNoticeExpired(Date.parse(task.updatedAt))
      && runtime.getTaskManualRetry?.(sessionId, taskId)?.attemptId === attemptId;
  };
  if (!await current()) return;
  const events = await loadLarkTaskEvents(runtime, sessionId, taskId, Math.max((config.traceLimit ?? defaultLarkTraceLimit) * 30, 500), attemptId);
  const output = renderLarkResultElements(events, { state: 'completed', chatType: saved.chat_type }).find(item => item.element_id === 'final_output');
  if (!output || !await current()) return;
  const elements = previous.map(item => item.element_id === 'result_missing' ? output : item);
  const save = async (patch: Partial<PersistedLarkCardTask>) => {
    const extra = JSON.stringify({ ...saved, ...patch });
    if (!await cardMappings.compareAndSetExtra(mapping.id, mapping.extra, extra)) throw new LarkServiceError('LARK_WRITE_OBSOLETE', '重跑结果卡的记录已更新。', 409);
    mapping.extra = extra;
    Object.assign(saved, patch);
  };
  const beforeSend = async () => {
    const latest = await cardMappings.get(mapping.channel, externalId);
    if (!latest || latest.extra !== mapping.extra || latest.sessionId !== sessionId || !await current()
      || input.skipTask?.(externalId, sessionId, saved.turn ?? 0)) {
      throw new LarkServiceError('LARK_WRITE_OBSOLETE', '重跑结果已不属于这张卡。', 409);
    }
    if (await input.externalDenied?.(saved)) throw externalResultWithheld();
  };
  try {
    if (await input.externalDenied?.(saved)) throw externalResultWithheld();
    await input.service.update({ ...card, state: 'completed', messageId, beforeSend, elements });
  } catch (error) {
    // 群不许响应：正文不进群，记下这次重跑已处理。之后放行也不补，与普通结果一致。
    if (isExternalResultWithheld(error)) {
      await save({ retry_output_withheld: attemptId });
      input.log.info({ messageId, sessionId, externalId }, '群现在是外部群，重跑结果没有补到群里的卡上');
      return;
    }
    if (!isLarkMessageUnupdatable(error) && !deterministicDeliveryFailure(error)) throw error;
    input.log.warn({ error, messageId }, '重跑结果卡无法原地补齐，保留原卡');
    return;
  }
  await save({ final_elements: elements });
}

export async function performLarkCardReconcile(input: {
  runtime: LarkRuntime;
  service: LarkCardService;
  cardMappings: ChannelMappingRepository;
  log: ListenerLog;
  config: StoredLarkConfig;
  channel: string;
  deliveryStore?: ConfigRepository;
  polishReply?: ReplyPolish;
  resultImages?: import('./result-images.js').LarkResultImageUploads;
  /** Registered confirmations own the original request, including crashes before its host marker. */
  deferredTask?(sessionId: string, taskId: string): Promise<boolean>;
  authorizeFinalRelay?: (scope: import('./explicit-final.js').ExplicitFinalScope, actorId: string) => Promise<void>;
  /**
   * 结果卡上的交互元素（cardId 为空时是发卡前取元素，否则是发卡后绑定）。补发前取元素时给出 created：本轮自己的结果正文
   * （插话、显式回传的轮次没有）和群 @ 开关，计划轮的计划记录还没建时据此补建。
   */
  resultElements?: (mapping: ChannelMapping, saved: PersistedLarkCardTask, cardId: string, created?: { finalOutput?: string; groupMention: boolean }) => Promise<Array<Record<string, any>>>;
  /** events 是正文用的同一份事件：后台重跑过的任务只含当前这次执行，不能再按任务编号整段重读。 */
  terminalDecoration?: (mapping: ChannelMapping, saved: PersistedLarkCardTask, config: StoredLarkConfig, events: AgentEvent[]) => Promise<{ elements: Array<Record<string, any>>; cardInput: LarkCardInput }>;
  /** 群此刻明确是外部群、且不许在里面响应：结果不发进群里。查不清时返回 false，照常补发。 */
  externalDenied?: (saved: PersistedLarkCardTask) => Promise<boolean>;
  /** 恢复提醒因外部群没有发出时私信发起人一次；key 标识这条提醒。 */
  notifyRecoveryWithheld?: (saved: PersistedLarkCardTask, sessionId: string, key: string, label: string) => Promise<unknown>;
  /** 结果没发进外部群时私信任务发起人；暂时发不出去才抛错，按投递退避重试。 */
  notifyWithheld?: (mapping: ChannelMapping, saved: PersistedLarkCardTask, key: string) => Promise<void>;
  /** 按记录所属会话解析生效配置（群级呈现覆盖）。缺省时全部按 Bot 级配置补发。 */
  resolveConfig?: (saved: PersistedLarkCardTask) => Promise<StoredLarkConfig>;
  /** 卡住的任务能否在卡上给「在新会话中执行」按钮，与 coordinator 回调端同一个判定（按 message_id 读映射与入站记录）。缺省不给。 */
  relaunchReady?: (taskId: string, status: string, turn: number) => Promise<boolean>;
  /**
   * 「需要核对」的一轮先交给它：服务重启切断的轮次自动重投，Agent 已停下的其他中断自动结束。handled 表示已交给重投流程、已自动结束或已放弃，这里不再重绘；
   * hold 表示停下等人在卡上选「在原对话继续」「重新执行」「放弃」；undefined 照旧按需要核对处理。
   */
  interruptedTurn?: (mapping: ChannelMapping, saved: PersistedLarkCardTask, runtimeTask: TaskRecord) => Promise<LarkInterruptedTurn | undefined>;
  /** Web 要求登录：重绘的过程卡上「查看详情」是回调按钮。结果卡的这项能力由 terminalDecoration 带上。 */
  detailLogin?: boolean;
  /** 旧的一轮（见 larkRecoveryNoticeMaxAgeMs）：恢复提醒不另发消息，只原地改卡。缺省都按近期的一轮处理。 */
  staleTurn?: (sessionId: string, runtimeTask: TaskRecord) => Promise<boolean>;
  /** 在线自动换会话接管的旧轮次不交给对账交付；重启后由旧失败记录正常补发。 */
  skipTask?: (externalId: string, sessionId: string, turn: number) => boolean;
  /**
   * 这一轮结束时不发结果卡、只把过程卡原地改成终态：返回写在过程卡上的那一句（旧的一轮在对账时自动结束，见 coordinator 的 settleQuietTurn）。
   * 与 absorbQueuedTask 同一个记法：过程卡记作这一轮的收据，没有过程卡记作已交付。
   */
  quietTerminalNote?: (mapping: ChannelMapping, saved: PersistedLarkCardTask) => Promise<string | undefined>;
  /**
   * 结果未知、没有被自动处理的一轮：在原会话发一张带「重新执行」「标为已完成」「标为失败」的提醒卡（每次执行一张，幂等）。
   * 给了它，结果未知的一轮就不再发下面那张没有按钮的恢复提醒。
   */
  /** 发结果未知提醒卡，返回已发出的提醒卡消息 ID（没发出时 undefined）。 */
  unknownTaskNotice?: (mapping: ChannelMapping, saved: PersistedLarkCardTask, runtimeTask: TaskRecord, effective: StoredLarkConfig, beforeSend: LarkWriteGuard) => Promise<string | undefined>;
  /** 找出挡在排队消息前面的那一条（见 describeLarkTaskRecovery 的 options.blockingTurn）。 */
  blockingTurn?: (sessionId: string) => (taskId: string) => Promise<LarkBlockingTurn | undefined>;
  /** 只核对这些映射（externalId），按 ID 读；缺省读出全部映射。 */
  only?: ReadonlySet<string>;
  missingTaskWarnings?: Set<string>;
  /** 本轮没收敛的映射记在这里；值为 true 表示在等排队或执行中的任务往前走。 */
  pending?: Map<string, boolean>;
}): Promise<number> {
  const { runtime, service, cardMappings, log, config, channel } = input;
  if ((!runtime.getTask && !runtime.getTasks) || !runtime.getEvents) return 0;
  let agents: Awaited<ReturnType<NonNullable<LarkRuntime['listAgents']>>> | undefined;
  try { agents = await runtime.listAgents?.(); }
  catch (error) { log.warn({ error }, '读取 Agent 展示名失败，使用 Agent ID 对账卡片'); }
  const mappings = input.only
    ? (await Promise.all([...input.only].map(id => cardMappings.get(channel, id)))).filter((mapping): mapping is ChannelMapping => Boolean(mapping))
    : await cardMappings.list(channel);
  const isTextReceipt = await explicitFinalTextReceiptReader(input.deliveryStore);
  let unresolved = 0;
  for (const mapping of mappings) {
    const before = unresolved;
    let live = false;
    try {
      const original = persistedCardTask(mapping.extra);
      if (!original || original.relaunch_pending || input.skipTask?.(mapping.externalId, mapping.sessionId, original.turn ?? 0)) continue;
      // 后台重试沿用任务和飞书轮次。先按执行账本切换投递归属，再检查上一次的回执和退避。
      const readRetry = () => original.runtime_task_id && original.state !== 'completed' && original.app_id === config.appId
        ? runtime.getTaskManualRetry?.(mapping.sessionId, original.runtime_task_id) : undefined;
      const retry = readRetry();
      const persisted = retry ? cardForRetry(original, retry) : original;
      if (persisted !== original) {
        const extra = JSON.stringify(persisted);
        if (!await cardMappings.compareAndSetExtra(mapping.id, mapping.extra, extra)) { unresolved++; continue; }
        mapping.extra = extra;
      }
      const chatType = persisted.chat_type ?? 'group';
      const previousElements = chatType === 'group' ? larkGroupCachedErrorAlerts(persisted.last_successful_elements) : persisted.last_successful_elements;
      const target = persistedReplyTarget(persisted);
      // Frozen delivery authority survives task completion, but never a replacement mapping/turn.
      const scope = (saved: PersistedLarkCardTask) => JSON.stringify([saved.app_id, saved.chat_id, saved.turn ?? 0,
        saved.runtime_task_id, saved.retry_attempt_id, saved.card_message_id, saved.anchor_message_id, saved.thread_id, saved.fallback_note, saved.reply_message_id, saved.root_message_id, saved.reply_in_thread, saved.started_at]);
      const beforeProcessSend = async () => {
        const latest = await cardMappings.get(mapping.channel, mapping.externalId);
        const saved = persistedCardTask(latest?.extra);
        if (!latest || latest.sessionId !== mapping.sessionId || !saved || scope(saved) !== scope(persisted)
          || readRetry()?.attemptId !== retry?.attemptId
          || saved.relaunch_pending || input.skipTask?.(mapping.externalId, mapping.sessionId, persisted.turn ?? 0)) {
          throw new LarkServiceError('LARK_WRITE_OBSOLETE', '飞书写入的持久轮次归属已失效。', 409);
        }
      };
      const beforeSend = async () => {
        await beforeProcessSend();
        if (persisted.final_delivery_first_failed_at !== undefined && Date.now() - persisted.final_delivery_first_failed_at > larkResultRetryWindowMs) {
          throw new LarkServiceError('LARK_RESULT_RETRY_EXPIRED', larkResultRetryExpiredReason, 409);
        }
        if (await input.externalDenied?.(persisted)) throw externalResultWithheld();
      };
      const noticeRejectedEarlier = async () => {
        if (!persisted.unknown_notice_rejected || !persisted.runtime_task_id) return false;
        const facts = await runtime.inspectUnknownTask?.(mapping.sessionId, persisted.runtime_task_id);
        return facts?.actionable === true && facts.target === persisted.unknown_notice_rejected;
      };
      // 独立提醒不依赖过程卡或结果投递状态；静默轮次、已交付结果和旧提醒都要收敛。
      if (persisted.runtime_task_id) try {
        if (persisted.app_id === config.appId) {
          const notice = { runtime, service, store: input.deliveryStore, log, beforeSend: beforeProcessSend,
            appId: config.appId, sessionId: mapping.sessionId, runtimeTaskId: persisted.runtime_task_id,
            taskId: mapping.externalId, taskName: persisted.task_name, turn: persisted.turn ?? 0, webBaseUrl: config.webBaseUrl };
          const retrySource = (retry ?? (persisted.retry_attempt_id
            ? runtime.getTaskManualRetry?.(mapping.sessionId, persisted.runtime_task_id) : undefined))?.causeAttemptId;
          if (retrySource && retrySource !== original.unknown_notice_target) await closeLarkUnknownTaskNotice({ ...notice, target: retrySource });
          if (original.unknown_notice_target || original.state === 'reconcile_required' || original.recovery?.values.settled) {
            await closeLarkUnknownTaskNotice({ ...notice, target: original.unknown_notice_target });
          }
        }
        const blockingTurn = input.blockingTurn?.(mapping.sessionId);
        // 已改用文字提醒的结果未知一轮由下面带着停下原因更新，这里不重复改写。
        if (!await noticeRejectedEarlier()) await notifyLarkTaskRecovery({ runtime, status: persisted.state, create: false, ...(blockingTurn ? { blockingTurn } : {}),
          service, store: input.deliveryStore, log, appId: persisted.app_id, sessionId: mapping.sessionId,
          taskId: persisted.runtime_task_id, turn: persisted.turn, beforeSend: beforeProcessSend,
          externalDenied: async () => await input.externalDenied?.(persisted) ?? false,
          target: { chatId: persisted.chat_id } });
      } catch (error) {
        unresolved++;
        log.warn({ error, sessionId: mapping.sessionId, externalId: mapping.externalId }, '恢复提醒收敛失败，稍后重试');
      }
      // 结果卡已判定投递失败，或还在这条映射自己的退避期内：这一轮不再打平台。过程卡也已收敛时整条跳过；
      // 退避中的仍算未解决，让对账循环继续跑到下一次重发。
      // 瞬时失败已持续超过重试窗口：不再打平台，走下面的写回记为失败。
      const retryExpired = persisted.final_delivery_state !== 'failed' && persisted.final_delivery_first_failed_at !== undefined
        && Date.now() - persisted.final_delivery_first_failed_at > larkResultRetryWindowMs;
      const resultDue = persisted.final_delivery_state !== 'failed' && !retryExpired && !((persisted.final_delivery_retry_at ?? 0) > Date.now());
      const receiptOnly = retryExpired || persisted.final_delivery_state === 'failed' && persisted.final_delivery_error === larkResultRetryExpiredReason;
      if (!resultDue && !receiptOnly && terminalTaskStates.has(persisted.state) && persisted.final_delivery_state !== 'delivered' && persisted.final_delivery_state !== 'reaction'
        && (persisted.progress_frozen || !persisted.card_message_id)) {
        if (persisted.final_delivery_state !== 'failed') unresolved++;
        continue;
      }
      // 呈现开关可以按群覆盖：补发方式必须按这条记录所属会话的生效配置决定。
      const effective = (await input.resolveConfig?.(persisted)) ?? config;
      const agentId = (await runtime.getSession?.(mapping.sessionId))?.agentId ?? effective.defaultAgentId;
      const agentName = agents?.find(agent => agent.id === agentId)?.name ?? agentId ?? 'Dutydeck';
      const cardContext = { agentName, showAgentName: effective.showAgentName === true, ...(effective.workspace ? { workspace: effective.workspace } : {}) };
      const processContext = { ...cardContext, ...(input.detailLogin ? { detailLogin: true } : {}) };

      const handoffs = async () => persisted.app_id === config.appId
        ? readAgentHandoffs(input.deliveryStore, runtime, persisted, mapping.sessionId, mapping.externalId)
          .catch(error => { log.warn({ error, externalId: mapping.externalId }, '读取交接回执失败'); return []; })
        : [];
      const terminalPersisted = terminalTaskStates.has(persisted.state);
      const savedPlan = terminalPersisted ? planTerminalDelivery(persisted, mapping.externalId, effective, {
        state: persisted.state as TerminalState, now: Date.now(), receiptOnly, resultDue
      }) : undefined;
      const alreadyDelivered = savedPlan?.kind === 'delivered';
      // 旧版单卡结果已经交付，保留历史消息，不追发。
      if (alreadyDelivered && persisted.final_message_id && persisted.final_message_id === persisted.card_message_id) continue;
      if (alreadyDelivered) {
        if (persisted.state === 'completed' && persisted.final_message_id && (input.resultElements || persisted.retry_attempt_id)
          && !await isTextReceipt(mapping, persisted, persisted.final_message_id)) {
          if (persisted.retry_attempt_id) await restoreMissingRetryOutput(input, mapping, persisted);
          await input.resultElements?.(mapping, persisted, persisted.final_message_id);
        }
        // 没有过程卡就没有可冻结的对象，直接收敛。
        if (!persisted.card_message_id || persisted.progress_unupdatable) continue;
        const previous = previousElements ?? [];
        if (!savedPlan.closeProcess && !previous.some(element => element.element_id === 'agent_handoffs')) continue;
        const legacyElements = withAgentHandoffs(previous, { agentHandoffs: await handoffs() }, true);
        if (!savedPlan.closeProcess && previous === legacyElements) continue;
        if (await input.externalDenied?.(persisted)) continue;
        // A late return must not add the peer's wait time to the original run.
        const duration = persisted.final_card_input?.elapsedSeconds;
        const elapsedSeconds = !savedPlan.closeProcess && typeof duration === 'number' ? duration
          : Math.max(0, (Date.now() - persisted.started_at) / 1_000);
        try {
          await service.update({
            beforeSend: beforeProcessSend,
            ...processContext,
            ...recallOf(persisted),
            cardKind: 'process',
            messageId: persisted.card_message_id,
            permissionMode: larkPermissionMode(config),
            state: persisted.state as 'completed' | 'failed' | 'interrupted',
            taskId: mapping.externalId,
            taskName: persisted.task_name,
            elapsedSeconds,
            sessionId: mapping.sessionId,
            readOnly: true,
            turn: persisted.turn,
            // 结果早已作为另一条消息送达（只贴表情时没有这一条）。
            ...(savedPlan.resultFollows ? { resultFollows: true } : {}),
            ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
            ...(legacyElements.length ? { elements: legacyElements } : {})
          });
          const saved = await cardMappings.compareAndSetExtra(mapping.id, mapping.extra, JSON.stringify({ ...persisted, progress_frozen: true, last_successful_elements: legacyElements.length ? legacyElements : undefined }));
          if (!saved) unresolved++;
        } catch (error) {
          // 过程卡已被删除或过了可更新期：它永远不可能再收敛，重试只是每轮空打一次 API。
          // 结论早已作为另一条消息送达，这里不发任何卡片，就地记为已冻结即可。
          if (isLarkMessageUnupdatable(error)) {
            const saved = await cardMappings.compareAndSetExtra(mapping.id, mapping.extra, JSON.stringify({ ...persisted, progress_frozen: true, progress_unupdatable: true }));
            if (saved) {
              log.info({ externalId: mapping.externalId, messageId: persisted.card_message_id }, '执行过程卡已不可更新，就地收敛不再重试');
            } else {
              unresolved++;
            }
            continue;
          }
          unresolved++;
          log.warn({ error, sessionId: mapping.sessionId, externalId: mapping.externalId }, '执行过程卡收敛失败，稍后重试');
        }
        continue;
      }
      let runtimeTask: TaskRecord | undefined;
      try {
        if (persisted.runtime_task_id) runtimeTask = await readLarkRuntimeTask(runtime, mapping.sessionId, persisted.runtime_task_id);
      }
      catch (error) { unresolved++; log.warn({ error, sessionId: mapping.sessionId, externalId: mapping.externalId }, '读取待补偿飞书任务失败'); continue; }
      if (!runtimeTask) {
        unresolved++;
        if (!input.missingTaskWarnings?.has(mapping.externalId)) {
          input.missingTaskWarnings?.add(mapping.externalId);
          log.warn({ externalId: mapping.externalId, sessionId: mapping.sessionId, taskId: persisted.runtime_task_id }, '飞书卡片缺少可核对的执行记录');
        }
        continue;
      }
      const registeredConfirmation = await input.deferredTask?.(mapping.sessionId, runtimeTask.id);
      if (registeredConfirmation && !terminalTaskStates.has(runtimeTask.status)) { unresolved++; continue; }
      if (runtimeTask.status === 'reconcile_required') {
        // A registered confirmation is never an interrupted request to redispatch.
        // Unknown termination remains blocked until recovery proves the driver stopped.
        const confirmation = runtime.getDeferredConfirmationId
          ? await runtime.getDeferredConfirmationId(mapping.sessionId, runtimeTask.id)
          : deferredConfirmationId(eventsForRuntimeTask(await loadLarkTaskWindow(runtime, mapping.sessionId, runtimeTask.id, 500), runtimeTask.id), runtimeTask.id);
        if (confirmation) { unresolved++; continue; }
      }
      if (!terminalTaskStates.has(runtimeTask.status)) {
        live = runtimeTask.status === 'queued' || runtimeTask.status === 'running';
        // 执行已结算的结果未知：任务不会再变，卡片画到位就算收敛；只有下面的写入失败才留到下一轮。
        const settledUnknown = runtimeTask.status === 'reconcile_required'
          && (await runtime.getTaskRecovery?.(mapping.sessionId, runtimeTask.id))?.resolvedUnknown === true;
        const retryLater = () => { if (settledUnknown) unresolved++; };
        if (!settledUnknown) unresolved++;
        const interrupted = runtimeTask.status === 'reconcile_required' ? await input.interruptedTurn?.(mapping, persisted, runtimeTask) : undefined;
        if (interrupted?.kind === 'handled') continue;
        const hold = interrupted?.kind === 'hold' ? interrupted : undefined;
        const unknownNotice = runtimeTask.status === 'reconcile_required' && Boolean(input.unknownTaskNotice);
        // 没有过程卡可画时按钮无处可放，说明里也不提。
        const cardless = Boolean(effective.silentProgress || persisted.progress_frozen || !persisted.card_message_id);
        // 带按钮的提醒卡被飞书明确拒收：没有过程卡时改发一条文字提醒，不让人漏掉。记下来，之后只重试和更新文字提醒，不再补发按钮卡。
        let noticeRejected = unknownNotice && cardless && await noticeRejectedEarlier();
        const noticeId = unknownNotice && !noticeRejected ? await input.unknownTaskNotice!(mapping, persisted, runtimeTask, effective, beforeProcessSend)
          .catch(error => { noticeRejected = deterministicDeliveryFailure(error) && !(error instanceof LarkServiceError && error.code === 'LARK_WRITE_OBSOLETE'); retryLater(); log.warn({ error, sessionId: mapping.sessionId, externalId: mapping.externalId }, '结果未知提醒卡发送失败，下次对账重试'); return undefined; }) : undefined;
        // 停下等人选的一轮已有提醒卡：按钮只留在提醒卡上，过程卡只读、指向它；提醒卡没发出去时过程卡照旧给按钮。
        const noticeBelow = Boolean(hold && noticeId && !cardless);
        const blockingTurn = input.blockingTurn?.(mapping.sessionId);
        const recovery = ['queued', 'reconcile_required', 'legacy_unresolved'].includes(runtimeTask.status)
          ? await describeLarkTaskRecovery(runtime, mapping.sessionId, runtimeTask.id, runtimeTask.status, undefined, {
            relaunch: !hold && await input.relaunchReady?.(mapping.externalId, runtimeTask.status, persisted.turn ?? 0) === true,
            ...(hold ? { interrupted: { ...hold, buttons: !cardless && !noticeBelow, ...(noticeBelow ? { noticeBelow: true } : {}) } } : {}),
            // 排在结果未知那一轮后面的排队消息：卡上给「在原对话继续」，按钮要能找到有人能续聊的话题。
            ...(!cardless && persisted.scope_id && !persisted.scope_id.startsWith('message:') ? { continueInPlace: true } : {}),
            ...(blockingTurn ? { blockingTurn } : {}),
            ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}) }) : undefined;
        const state = runtimeTask.status === 'reconcile_required' || runtimeTask.status === 'legacy_unresolved'
          ? runtimeTask.status : runtimeTask.status === 'queued' ? 'queued' : 'running';
        const canCancel = state === 'queued' && Boolean(persisted.sender_open_id);
        const canRelaunch = recovery?.relaunch === true;
        const canReplay = Boolean(hold) && recovery?.label === '结果未知' && !cardless && !noticeBelow;
        // 停下等人选的一轮，入站记录与话题都在（同 canReplay），就能在原对话继续。
        const canContinueInPlace = canReplay || recovery?.continueInPlace === true;
        const actionable = canCancel || canRelaunch || canReplay || canContinueInPlace;
        // Repaint whenever durable recovery facts change, including older cards
        // already marked read-only. Never retain an old thinking/queued trace.
        const agentHandoffs = cardless ? [] : await handoffs();
        const statusKey = JSON.stringify([state, recovery?.markdown, canCancel, ...(noticeBelow ? [noticeId] : []), ...agentHandoffs]);
        const notifyRecovery = async () => {
          if (unknownNotice && !noticeRejected || !recovery?.blocked || await input.staleTurn?.(mapping.sessionId, runtimeTask)) return undefined;
          const recoveryMention = larkNotice('task_recovery_notice', effective,
            { chatType: persisted.chat_type, senderOpenId: persisted.sender_open_id, senderType: persisted.sender_type }).mention;
          return notifyLarkTaskRecovery({
            runtime, status: runtimeTask.status, ...(hold ? { interrupted: hold } : {}), ...(blockingTurn ? { blockingTurn } : {}), beforeSend: beforeProcessSend,
            service, store: input.deliveryStore, log, appId: persisted.app_id,
            sessionId: mapping.sessionId, taskId: runtimeTask.id, turn: persisted.turn,
            externalDenied: async () => await input.externalDenied?.(persisted) ?? false,
            notifyWithheld: async (key, label) => input.notifyRecoveryWithheld?.(persisted, mapping.sessionId, key, label),
            ...(recoveryMention ? { mention: recoveryMention } : {}),
            target
          });
        };
        // 群变成不许响应的外部群：不改群里的过程卡，也不记成已画到位，重新允许后再补。
        if (await input.externalDenied?.(persisted)) { await notifyRecovery(); continue; }
        if (effective.silentProgress || persisted.progress_frozen || !persisted.card_message_id) {
          if (!await cardMappings.compareAndSetExtra(mapping.id, mapping.extra, JSON.stringify({ ...persisted, state,
            runtime_task_id: runtimeTask.id, recovery_read_only: true, recovery_status_key: statusKey,
            ...(noticeRejected ? { unknown_notice_rejected: persisted.unknown_notice_target } : {}) }))) {
            retryLater();
            // 没记下「已改用文字提醒」就先不发，否则下一轮会再补一张按钮卡。
            if (noticeRejected) continue;
          }
          await notifyRecovery();
          continue;
        }
        if (persisted.recovery_status_key !== statusKey) try {
          await service.update({
            beforeSend: beforeProcessSend,
            ...processContext, ...recallOf(persisted), cardKind: 'process', messageId: persisted.card_message_id,
            permissionMode: larkPermissionMode(config), state,
            ...(recovery ? { statusLabel: recovery.label } : {}),
            taskId: mapping.externalId, taskName: persisted.task_name,
            // 停在需要核对的一轮不再计时：用时停在 runtime 最后一次改它的时候。
            elapsedSeconds: Math.max(0, ((state === 'reconcile_required' || state === 'legacy_unresolved' ? Date.parse(runtimeTask.updatedAt) || Date.now() : Date.now()) - persisted.started_at) / 1_000),
            sessionId: mapping.sessionId, readOnly: !actionable, turn: persisted.turn ?? 0,
            capabilities: { canCancelQueued: canCancel, canInterrupt: false, canRetry: false, canRefresh: false, ...(canRelaunch ? { canRelaunch: true } : {}), ...(canReplay ? { canReplay: true } : {}),
              ...(canContinueInPlace ? { canContinueInPlace: true } : {}) },
            ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
            ...(agentHandoffs.length
              ? { elements: withAgentHandoffs([{ tag: 'markdown', content: recovery?.markdown ?? RECOVERY_TRACKING_NOTE }], { agentHandoffs }, false) }
              : { markdown: recovery?.markdown ?? RECOVERY_TRACKING_NOTE })
          });
          if (!await cardMappings.compareAndSetExtra(mapping.id, mapping.extra, JSON.stringify({ ...persisted, state, runtime_task_id: runtimeTask.id, recovery_read_only: !actionable, recovery_status_key: statusKey }))) retryLater();
        } catch (error) {
          if (isLarkMessageUnupdatable(error)) {
            const saved = await cardMappings.compareAndSetExtra(mapping.id, mapping.extra, JSON.stringify({
              ...persisted, state, runtime_task_id: runtimeTask.id, recovery_read_only: !actionable, recovery_status_key: statusKey, progress_frozen: true, progress_unupdatable: true
            }));
            if (saved) {
              await notifyRecovery();
              log.info({ externalId: mapping.externalId, messageId: persisted.card_message_id }, '恢复过程卡已冻结，异常通知按原目的地交付');
            } else retryLater();
          } else {
            retryLater();
            log.warn({ error, sessionId: mapping.sessionId, externalId: mapping.externalId }, '恢复中的飞书卡片刷新失败');
          }
        }
        continue;
      }
      let state: 'completed' | 'failed' | 'interrupted' | 'cancelled' = runtimeTask.status === 'completed'
        ? 'completed'
        : runtimeTask.status === 'failed' ? 'failed' : runtimeTask.status === 'cancelled' ? 'cancelled' : 'interrupted';
      const recentLimit = Math.max((config.traceLimit ?? defaultLarkTraceLimit) * 30, 500);
      let events, steered: string | undefined;
      try {
        const current = await loadLarkTaskWindow(runtime, mapping.sessionId, runtimeTask.id, recentLimit,
          persisted.retry_attempt_id ? runtimeTask.currentAttemptId ?? persisted.retry_attempt_id : undefined);
        events = eventsForRuntimeTask(current, runtimeTask.id);
        // 插话送达的这一轮没有自己的输出：重启后按账本里的插话结果写卡，不另存标记。
        steered = state === 'completed' ? larkTaskSteering(current, runtimeTask.id) : undefined;
      }
      catch (error) {
        unresolved++;
        log.warn({ error, taskId: runtimeTask.id, sessionId: mapping.sessionId, externalId: mapping.externalId }, '读取执行结果失败，等待下次对账');
        continue;
      }
      const confirmation = registeredConfirmation || deferredConfirmationId(events, runtimeTask.id);
      const verifiedOutput = state === 'completed'
        ? await verifiedLarkRecoveryOutput(runtime, mapping.sessionId, runtimeTask.id, events) : undefined;
      if (state === 'completed' && !verifiedOutput && hasUnresolvedToolCalls(events)) state = 'failed';
      if (input.skipTask?.(mapping.externalId, mapping.sessionId, persisted.turn ?? 0)) continue;
      const completed = state === 'completed';
      const quietNote = confirmation ? '已转提问，详见提问卡' : completed ? undefined : await input.quietTerminalNote?.(mapping, persisted);
      const elapsedSeconds = Math.max(0, (Date.parse(runtimeTask.updatedAt) - persisted.started_at) / 1_000);
      const cardMessageId = persisted.card_message_id;
      // 没有过程卡的轮次直接视为「过程已收敛」，只补结果这条腿。
      let lastError: unknown;
      let contentRejected = false;
      const currentElements = boundLarkCardElements(withAgentHandoffs([...quietNote ? [{ tag: 'markdown', element_id: 'recovery_note', content: quietNote }] : [],
        ...renderLarkProcessElements(events, config, true, chatType),
        ...(persisted.launcher_recovery_note ? [{ tag: 'markdown', element_id: 'launcher_recovery_note', content: LARK_LAUNCHER_RECOVERY_NOTE }] : [])], { agentHandoffs: await handoffs() }, true));
      const reportElements = taskReportCardElements(input.deliveryStore ? await readTaskReportSafely(input.deliveryStore, runtimeTask.id) : undefined);
      await withExplicitFinalLock(input.deliveryStore, runtimeTask.id, async () => {
        if (input.skipTask?.(mapping.externalId, mapping.sessionId, persisted.turn ?? 0)) return;
        const finalContext = explicitFinalContext(mapping, persisted, runtimeTask.currentAttemptId);
        const explicit = await hasExplicitFinal(input.deliveryStore, finalContext, state);
        const withheld = await input.externalDenied?.(persisted) ?? false;
        const plan = planTerminalDelivery(persisted, mapping.externalId, effective, { state, withheld, agentName, now: Date.now(), explicit,
          quiet: Boolean(quietNote), hasReport: reportElements.length > 0, steered: Boolean(steered),
          interruptedByUser: Boolean(runtimeTask.interruptedByActor), resultDue, receiptOnly });
        let updated = !plan.closeProcess;
        const processElements = plan.processElements ?? currentElements;
        let deliveredElements = previousElements;
        const updateProcessCard = (messageId: string, elements: Array<Record<string, any>>) => service.update({
          beforeSend: beforeProcessSend,
          ...processContext,
          ...recallOf(persisted),
          cardKind: 'process',
          messageId,
          permissionMode: larkPermissionMode(config),
          state,
          taskId: mapping.externalId,
          taskName: persisted.task_name,
          elapsedSeconds,
          sessionId: mapping.sessionId,
          readOnly: true,
          turn: persisted.turn,
          ...(plan.resultFollows ? { resultFollows: true } : {}),
          ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}),
          elements
        });
        for (let attempt = 1; !updated && cardMessageId && attempt <= 3; attempt++) {
          try {
            await updateProcessCard(cardMessageId, processElements);
            updated = true;
            deliveredElements = processElements;
            break;
          } catch (error) {
            lastError = error;
            if (isLarkCardContentRejected(error)) { contentRejected = true; break; }
            if (isLarkMessageUnupdatable(error)) break;
            if (attempt < 3) {
              const delay = isLarkMessageRateLimit(error) ? larkRateLimitBackoffMs(attempt) : attempt * 300;
              await sleep(delay);
            }
          }
        }
        // 内容被拒绝只允许原地降级，不允许因此另发一条消息。
        if (!updated && cardMessageId && contentRejected && previousElements?.length) {
          const patchedElements = patchRejectedCardDelta(previousElements, processElements);
          try {
            await updateProcessCard(cardMessageId, patchedElements);
            updated = true;
            deliveredElements = patchedElements;
            lastError = undefined;
            log.warn({ messageId: persisted.card_message_id, state }, '飞书终态卡片增量被拒绝，已保留上次成功内容并原地修补');
          } catch (error) {
            lastError = error;
          }
        }
        if (!updated && isLarkMessageUnupdatable(lastError)) {
          const extra = JSON.stringify({ ...persisted, progress_frozen: true, progress_unupdatable: true });
          if (!await cardMappings.compareAndSetExtra(mapping.id, mapping.extra, extra)) { unresolved++; return; }
          mapping.extra = extra;
          persisted.progress_unupdatable = persisted.progress_frozen = updated = true;
        }
        let finalCardInput: LarkCardInput | undefined;
        let finalMessageId: string | undefined;
        let finalAttachmentMessageId: string | undefined;
        let finalElements: Array<Record<string, any>> | undefined;
        let reactionDelivered = false;
        let resultCallbackFailed = false;
        let deliveryError: unknown;
        let receiptDeliveryFailure: string | undefined;
        let textReceipt = false;
        try {
          // 完成时只贴表情：重启补发同样不发结果卡，只补那一枚表情。
          // 失败/中断/取消照旧补发结果卡——重启不是把失败藏起来的理由。
          if (plan.kind === 'withheld') throw externalResultWithheld();
          if (plan.kind === 'reaction') {
            reactionDelivered = await deliverLarkStatusReaction(
              service, plan.reaction!, log, input.deliveryStore);
          } else if (plan.kind === 'result' || plan.kind === 'receipt_only') {
            // P0-4：重启对账补发的结果/失败/中断卡与实时链路同口径 @ 发起人；idempotencyKey
            // 保证消息不重发，@ 也不会重复。开关按群覆盖后的生效配置取值（与实时链路一致），
            // 群里关掉 @ 时本元素不存在。
            // 发起人是机器人时同样不 @ 回去：刷屏事故里最容易触发的恰好是重启对账这条路。
            const mention = plan.mention;
            const decoration = !receiptOnly ? await input.terminalDecoration?.(mapping, { ...persisted, runtime_task_id: runtimeTask.id, state }, effective, events) : undefined;
            const answer = verifiedOutput ? [verifiedOutput] : events;
            const agentImages = explicit || steered ? [] : larkAgentResultImages(answer);
            const images = await input.resultImages?.forTask(service, effective, mapping.sessionId, runtimeTask.id, agentImages);
            const resultBody = explicit ? [] : steered ? [{ tag: 'markdown', element_id: 'steer_note', content: steeringOutcomeText(steered) }] : renderLarkResultElements(answer, { ...plan.resultOptions, agentImagesOnCard: await larkAgentImagesOnCard(input.deliveryStore, plan.key, agentImages, images) });
            const prose = resultBody.find(element => element.element_id === 'final_output');
            if (plan.polish
              && typeof prose?.content === 'string' && input.polishReply) {
              prose.content = await input.polishReply(effective, prose.content,
                plan.key, persisted.chat_id, true);
            }
            const needsYouMentions = await resolveNeedsYouMentions(service, effective,
              { chatId: persisted.chat_id, chatType: persisted.chat_type, senderType: persisted.sender_type }, prose?.content, log);
            const finalOutput = explicit || steered ? undefined : String(resultBody.find(element => element.element_id === 'final_output')?.content ?? '');
            const elements = [
              ...reportElements,
              ...plan.fallbackElements,
              ...resultBody,
              ...(decoration?.elements ?? []),
              ...(!receiptOnly && completed && input.resultElements ? await input.resultElements(mapping, persisted, '', { finalOutput, groupMention: Boolean(mention) }) : []),
              ...plan.mentionElements];
            const cancellationStatusLabel = !receiptOnly && (state === 'interrupted' || state === 'cancelled') && runtimeTask.interruptedByActor
              ? await larkCancellationStatusLabel(service, runtimeTask.interruptedByActor, persisted.final_card_input)
              : undefined;
            finalCardInput = {
              ...cardContext, permissionMode: larkPermissionMode(config), state, cardKind: 'result',
              ...(cancellationStatusLabel ? { statusLabel: cancellationStatusLabel } : {}),
              ...(needsYouMentions.length ? { needsYouMentions } : {}),
              taskId: mapping.externalId, taskName: persisted.task_name,
              elapsedSeconds, sessionId: mapping.sessionId, turn: persisted.turn, readOnly: true,
              ...(config.webBaseUrl ? { webBaseUrl: config.webBaseUrl } : {}), ...decoration?.cardInput
            };
            await beforeProcessSend();
            if (receiptOnly) {
              const receipt = await readConfirmedExplicitFinal(input.deliveryStore, service, finalContext)
                ?? (!explicit ? await readConfirmedLarkResult(service, plan.target, { ...finalCardInput, elements, idempotencyKey: plan.key }, log, input.deliveryStore) : undefined);
              await beforeProcessSend();
              finalMessageId = receipt?.messageId;
              finalAttachmentMessageId = receipt?.attachmentMessageId;
              finalElements = receipt?.elements;
              // Read-only recovery must not claim execution decorations were published.
              finalCardInput = undefined;
            } else {
              const freezeCancellationInput = (state === 'interrupted' || state === 'cancelled') && runtimeTask.interruptedByActor && !persisted.final_card_input;
              if (persisted.final_delivery_first_failed_at === undefined || freezeCancellationInput) {
                const anchored = { ...persisted,
                  ...(persisted.final_delivery_first_failed_at === undefined ? { final_delivery_first_failed_at: Date.now() } : {}),
                  ...(freezeCancellationInput ? { final_card_input: finalCardInput as Record<string, unknown> } : {}) };
                const extra = JSON.stringify(anchored);
                if (!await cardMappings.compareAndSetExtra(mapping.id, mapping.extra, extra)) {
                  throw new LarkServiceError('LARK_WRITE_OBSOLETE', '首次投递时间写入时轮次已更新。', 409);
                }
                persisted.final_delivery_first_failed_at = anchored.final_delivery_first_failed_at;
                persisted.final_card_input = anchored.final_card_input;
                mapping.extra = extra;
              }
              const result = await completeExplicitFinal(input.deliveryStore, service, finalContext, finalCardInput, elements, beforeSend, input.authorizeFinalRelay ?? (async () => { throw new LarkServiceError('FINAL_RELAY_REVOKED', '回传恢复缺少授权检查。', 403); }), images) ?? await sendLarkResult(service, plan.target, { ...finalCardInput, elements, idempotencyKey: plan.key }, log, input.deliveryStore, beforeSend, { images });
              finalCardInput = { ...finalCardInput, ...larkResultPresentation(result) };
              receiptDeliveryFailure = 'deliveryFailure' in result && typeof result.deliveryFailure === 'string' ? result.deliveryFailure : undefined;
              textReceipt = 'textReceipt' in result && result.textReceipt === true;
              if (textReceipt) finalCardInput = undefined;
              finalAttachmentMessageId = result.attachmentMessageId;
              finalMessageId = result.messageId;
              finalElements = result.elements;
            }
            if (!receiptOnly && !textReceipt && finalMessageId && completed && input.resultElements) {
              try {
                await input.resultElements(mapping, { ...persisted, final_attachment_message_id: finalAttachmentMessageId }, finalMessageId);
              } catch (callbackError) {
                resultCallbackFailed = true;
                log.warn({ error: callbackError, messageId: persisted.card_message_id, finalMessageId, sessionId: mapping.sessionId, externalId: mapping.externalId }, '执行结果回调写入失败，稍后重试');
              }
            }
            // 补发结果后同实时链路一样在原消息上贴状态表情。用户自己取消、停下的不贴；旧的一轮也不贴，
            // 重启时不给几天前的消息补表情。贴失败只 warn，幂等键保证对账重入不重复贴。
            if (plan.reaction && !receiptDeliveryFailure
              && !await input.staleTurn?.(mapping.sessionId, runtimeTask)) {
              await deliverLarkStatusReaction(service, plan.reaction, log, input.deliveryStore);
            }
          }
        } catch (error) {
          if (error instanceof LarkServiceError && error.code === 'LARK_WRITE_OBSOLETE') { unresolved++; return; }
          deliveryError = error;
          if (isExternalResultWithheld(error)) try {
            // Agent 早先已自己发出最终答复的，按已送达记；否则私信发起人后按投递失败收口，不再补发。
            const published = await readConfirmedExplicitFinal(input.deliveryStore, service, finalContext);
            if (published) {
              finalMessageId = published.messageId;
              finalAttachmentMessageId = published.attachmentMessageId;
              finalElements = published.elements;
            } else await input.notifyWithheld?.(mapping, persisted, plan.key);
          } catch (noticeError) { deliveryError = noticeError; }
          log.warn({ error: deliveryError, messageId: persisted.card_message_id, sessionId: mapping.sessionId, externalId: mapping.externalId },
            isExternalResultWithheld(deliveryError) ? '群现在是外部群，结果没有发到群里' : deterministicDeliveryFailure(deliveryError) ? '执行结果被飞书明确拒收，停止自动重发' : '执行结果交付待下次对账重试');
        }
        // 投递失败只记在投递字段上，不改任务结果。确定性失败写失败终态、不再重试；瞬时失败按这条映射退避。
        const deliveryFailed = !finalMessageId && !reactionDelivered && (retryExpired
          || (deliveryError === undefined ? persisted.final_delivery_state === 'failed' : deterministicDeliveryFailure(deliveryError)));
        const attempts = (persisted.final_delivery_attempts ?? 0) + 1;
        const clearedRetry = { final_delivery_error: undefined, final_delivery_attempts: undefined, final_delivery_retry_at: undefined, final_delivery_first_failed_at: undefined };
        const deliveryPatch = finalMessageId || reactionDelivered ? {}
          : retryExpired ? { ...clearedRetry, final_delivery_state: 'failed', final_delivery_error: larkResultRetryExpiredReason }
          : deliveryError === undefined ? {}
          : deliveryFailed ? { ...clearedRetry, final_delivery_state: 'failed', final_delivery_error: deliveryFailureReason(deliveryError) }
          : { final_delivery_error: deliveryFailureReason(deliveryError), final_delivery_attempts: attempts, final_delivery_retry_at: Date.now() + larkResultRetryDelayMs(attempts),
            final_delivery_first_failed_at: persisted.final_delivery_first_failed_at ?? Date.now() };
        // 不发结果卡的这一轮，过程卡改好就算交付完。
        const inPlace = Boolean(quietNote) && updated;
        if (!updated || (!finalMessageId && !reactionDelivered && !deliveryFailed && !inPlace) || resultCallbackFailed) unresolved++;
        // 原子 CAS：只有 mapping.extra 仍是本轮读到的旧快照时才写回，避免在 PATCH/结果发送
        // 在途期间新一轮 turn 已 save 后，旧快照把新 turn/新卡覆盖回旧值并误冻结。
        const casSaved = await cardMappings.compareAndSetExtra(mapping.id, mapping.extra, JSON.stringify({
          ...persisted, runtime_task_id: runtimeTask.id, state,
          progress_frozen: updated,
          ...(finalMessageId
            ? { ...clearedRetry, final_message_id: finalMessageId, final_attachment_message_id: finalAttachmentMessageId, final_delivery_state: receiptDeliveryFailure ? 'failed' : 'delivered', ...(receiptDeliveryFailure ? { final_delivery_error: receiptDeliveryFailure } : {}), final_elements: finalElements, final_card_input: finalCardInput }
            : reactionDelivered ? { final_delivery_state: 'reaction' }
            : inPlace ? cardMessageId ? { final_message_id: cardMessageId, final_delivery_state: 'delivered' } : { final_delivery_state: 'reaction' }
            : deliveryPatch),
          last_successful_elements: deliveredElements
        }));
        if (casSaved) {
          log.info({ messageId: persisted.card_message_id, finalMessageId, reactionDelivered, state, progressFrozen: updated }, '飞书过程与结果消息对账完成');
        } else {
          // CAS 失败说明映射已被更新的一轮/实时链路写过：不覆盖，多跑一轮继续跟踪。
          unresolved++;
          log.info({ externalId: mapping.externalId, messageId: persisted.card_message_id }, '飞书卡片映射在对账期间已被更新，放弃旧快照写回并继续跟踪');
        }
      });
    } catch (error) {
      unresolved++;
      log.warn({ error, sessionId: mapping.sessionId, externalId: mapping.externalId }, '对账单条卡片映射处理异常，稍后重试');
    } finally {
      if (unresolved > before) input.pending?.set(mapping.externalId, live);
    }
  }
  return unresolved;
}
