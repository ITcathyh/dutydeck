import { createHash } from 'node:crypto';
import { AGENT_IDLE_TIMEOUT, AGENT_LOGIN_REQUIRED, isTerminalTaskStatus, unknownTaskActionLabels, type AgentEvent, type ConfigRepository, type UnknownTaskFacts } from '@dutydeck/shared';
import { describeUnknownTaskResolution, unknownTaskFactLines } from '../../tasks/resolution.js';
import { withExplicitFinalLock } from '../delivery/explicit-final.js';
import { readConfirmedLarkResult, sendLarkResult, type DeliveryTarget } from '../delivery/result-delivery.js';
import { larkRelaunchLabels, larkReplayLabels } from '../../bots/card/card-actions.js';
import { isRestartInterruption, larkHeldReason, larkInterruptionSummary, type LarkHeldCause } from './turn-redispatch.js';
import type { LarkCardInput, LarkCardService, LarkWriteGuard } from '../api/client.js';
import { isLarkMessageUnupdatable } from '../cards/renderer-errors.js';
import type { LarkUrgentManager } from '../workflow/urgent.js';
import type { LarkQueries, LarkRecovery } from '../listener/runtime.js';
import { readLarkRuntimeTask } from '../listener/runtime.js';
import { escapeCardInline } from '../../bots/card/card-elements.js';
import { larkCommandEcho } from '../commands/commands.js';

type RecoveryQueries = Pick<LarkQueries, 'getTask' | 'getTasks' | 'getTurnStall' | 'isQueueHeld'> & Pick<LarkRecovery, 'getTaskRecovery' | 'getTaskManualRetry'>;

/** 挡住排队消息的那一条：标题，和处理它的卡片链接。 */
export type LarkBlockingTurn = { title: string; url?: string };

const explanations: Record<string, string> = {
  DRIVER_RESOURCE_UNSAFE: '上一轮的 Agent 还没确认停下',
  DRIVER_STOP_BLOCKED: '上次停止 Agent 没有成功',
  WORKSPACE_EXECUTION_BUSY: '同一工作目录有正在执行或待核对的任务',
  WORKSPACE_PHYSICAL_RESOURCE_UNSAFE: '同一工作目录的执行资源尚未确认安全结束',
  WORKSPACE_RESOURCE_UNVERIFIABLE: '工作目录的真实身份无法核实',
  WORKSPACE_RECOVERY_REQUIRED: '工作目录需要先检查',
  VERIFICATION_RESOURCE_UNKNOWN: '验证命令还没确认停下',
  LEGACY_MULTIPLE_EXECUTIONS: '旧版本留下的执行记录需要核对',
  INPUT_OPTIONS_UNVERIFIABLE: '旧版本留下的请求无法核对',
  INPUT_SNAPSHOT_UNVERIFIABLE: '旧版本留下的请求无法核对',
  PREVIOUS_RESULT_UNKNOWN: '上一轮还不确定是否做完',
  QUEUE_START_CHECK_FAILED: '开始执行前的检查没通过'
};

/** 这一轮因无进展超时停下的分钟数（驱动发的 AGENT_IDLE_TIMEOUT error 事件，data.timeoutMinutes）；不是这样停下的返回 undefined。 */
export function larkIdleTimeoutMinutes(events: AgentEvent[]): number | undefined {
  const event = [...events].reverse().find(item => item.type === 'error' && (item.data as { code?: unknown } | undefined)?.code === AGENT_IDLE_TIMEOUT);
  if (!event) return undefined;
  const minutes = (event.data as { timeoutMinutes?: unknown }).timeoutMinutes;
  return typeof minutes === 'number' && minutes > 0 ? minutes : 0;
}

/** 「在原对话继续」交给 Agent 的说明：上一轮怎么停的，接着做、不要重复。不附原请求，原请求已在原对话里。 */
export const larkContinuePrompt = (cause: { code?: string; minutes?: number }) => `[Dutydeck 系统说明]\n${
  cause.code === AGENT_IDLE_TIMEOUT ? `上一轮因 ${cause.minutes ? `${cause.minutes} 分钟` : '长时间'}无输出被系统停止。`
  : isRestartInterruption(cause.code) ? '上一轮因服务重启中断。'
  : cause.code === 'DRIVER_INPUT_UNCONFIRMED' ? '上一轮的消息可能没有送到你这里。'
  : cause.code === AGENT_LOGIN_REQUIRED ? '上一轮因为没登录，消息没有处理。'
  : '上一轮被中断了。'}请先确认上一轮做到了哪一步，然后在这个对话里接着做完，不要重复已经完成的操作。`;

/** Agent 停下后自动结束的那一轮，结果卡上补的说明。 */
export const larkQuietSettledNote = (cause: { code?: string; agent?: string }) =>
  `${larkInterruptionSummary(cause.code, cause.agent)}Agent 已经停下，这一轮也没有做过可能对外生效的操作，已自动结束。直接发下一条消息就会在原对话里继续。`;
/** 旧的一轮在对账时自动结束：不发结果卡，原来的过程卡原地改成终态，写上这一句。 */
export const larkStaleSettledNote = '服务重启前没有完成，已自动结束。';

/** Agent 不可用时在话题里回的那句话（A1）。 */
export const larkAgentUnavailableText = (botName: string, unavailable: { reason: string; remedy: string }) =>
  `${botName} 现在用不了：${unavailable.reason}。${unavailable.remedy}。修好后重发这条消息即可。`;

/** 恢复说明的收尾：原任务留在哪、谁去核对。卡上有 Web 详情入口时才指向 Web。 */
export const larkRecoveryRetainedNote = (webBaseUrl?: string) =>
  webBaseUrl ? '原任务已保留，可在 Web 详情里核对。' : '原任务已保留，可以请管理员核对。';

/** 执行卡上的「可能卡住」注记，分钟数随心跳更新。 */
export const larkStallNote = (stall: { silentMs: number; queued: number; cpu: 'inactive' | 'unknown' }) =>
  `<font color='orange'>**可能卡住**</font>　已经 ${Math.floor(stall.silentMs / 60_000)} 分钟没有新的输出${stall.cpu === 'inactive' ? '，进程也没有在占用 CPU' : ''}，`
  + `后面还有 ${stall.queued} 条请求在排队。Dutydeck 不会自动中断；确认卡住的话可以点「中断」，排队的请求也可以在各自的卡上点「${larkRelaunchLabels.run_in_new_session}」。`;

/**
 * Read-only projection: preserve the ledger state, expose no process/controller identifiers.
 *
 * options.relaunch 是调用方声明「这张卡能渲染转到新会话的按钮」。只有声明了且任务确实卡住，
 * 正文才提按钮；返回的 relaunch 就是按钮该不该出现，渲染端据此设 canRelaunch。
 * options.webBaseUrl 同理：只有卡上带详情链接时才传，否则正文不指向 Web。
 * options.interrupted：服务重启切断、停下等人选的一轮（见 coordinator.redispatchInterruptedTurn），显示为「结果未知」；
 * buttons 是卡上有没有「重新执行」「放弃」；noticeBelow 是按钮改在下方的结果未知提醒卡上，正文指向它。
 * options.blockingTurn 按 runtime 任务找出挡在前面、结果未知的那一条，正文写明在等它并链接到它的卡片。
 * 排在一轮可能卡住的任务后面（stalled）只是提示：不算受阻、不发恢复提醒，但同样给转到新会话的按钮——它从未执行，换过去不会重复任何操作。
 */
export async function describeLarkTaskRecovery(runtime: RecoveryQueries, sessionId: string, taskId: string, status: string, queuedAhead?: number,
  options: { relaunch?: boolean; webBaseUrl?: string; interrupted?: LarkHeldCause & { buttons?: boolean; noticeBelow?: boolean }; continueInPlace?: boolean;
    blockingTurn?: (taskId: string) => Promise<LarkBlockingTurn | undefined> } = {}) {
  const recovery = await runtime.getTaskRecovery?.(sessionId, taskId);
  status = recovery?.status ?? status;
  // 已开始或结束的任务不再用排队门禁解释；底层资源仍由 runtime 负责核对。
  if (status === 'running' || isTerminalTaskStatus(status)) {
    const label = status === 'running' ? '执行中' : status === 'completed' ? '本轮已结束' : status === 'failed' ? '执行失败' : status === 'cancelled' ? '已取消' : '已中断';
    const detail = status === 'running' ? '之前的恢复等待已结束，任务已开始执行。'
      : status === 'completed' ? '本轮执行已结束，具体结果以本轮结果消息或 Web 执行记录为准。'
      : '本轮已停止，具体原因以本轮结果消息或执行记录为准。';
    return { status, blocked: false, label, relaunch: false, continueInPlace: false, markdown: `**${label}**\n\n${detail}\n\n发送 \`/status\` 查看最新状态。` };
  }
  const resolvedUnknown = recovery?.resolvedUnknown === true;
  const needsReview = !resolvedUnknown && (status === 'reconcile_required' || status === 'legacy_unresolved');
  const blockers = recovery?.blockers ?? [];
  const blocked = needsReview || blockers.length > 0;
  // 前面那一轮结果未知时，开始执行前的检查必然不过，只说前者。
  const previousUnknown = blockers.some(block => block.code === 'PREVIOUS_RESULT_UNKNOWN');
  const reasons = [...new Set(blockers.filter(block => !(previousUnknown && block.code === 'QUEUE_START_CHECK_FAILED'))
    .map(block => explanations[block.code] ?? '执行环境需要恢复检查'))];
  if (needsReview && options.interrupted) {
    const cause = options.interrupted;
    const choose = cause.buttons ? `可以点「${larkReplayLabels.continue_in_place}」让 Agent 接着做；确认再做一遍不会重复造成影响，可以点「${larkReplayLabels.replay_turn}」；不需要了就点「${larkReplayLabels.abandon_turn}」。`
      : cause.noticeBelow ? '怎么处理见下方的提醒卡。' : '';
    return { status, blocked, label: '结果未知', relaunch: false, continueInPlace: false,
      markdown: `**结果未知**\n\n${larkInterruptionSummary(cause.code, cause.agent)}${larkHeldReason(cause)}${choose}\n\n发送 \`/status\` 查看最新状态。` };
  }
  const stall = status === 'queued' && !blocked && recovery?.activeTaskId ? await runtime.getTurnStall?.(sessionId).catch(() => undefined) : undefined;
  const stalled = stall !== undefined && stall.taskId === recovery?.activeTaskId;
  const label = needsReview ? '需要核对' : blocked ? '排队受阻' : stalled ? '可能卡住' : resolvedUnknown ? '已核对，结果未确认' : '排队中';
  const workspaceBlocked = blockers.some(block => block.code.startsWith('WORKSPACE_'));
  const workspaceOnly = status === 'queued' && blockers.length > 0 && blockers.every(block => block.external === true);
  // 过程卡只标识轮次，不能代替重试后的新提醒来处理本次执行。未执行的排队消息仍可单独转交。
  const pendingRetry = needsReview && runtime.getTaskManualRetry?.(sessionId, taskId);
  const relaunch = !pendingRetry && !workspaceOnly && options.relaunch === true && (blocked || stalled) && ['queued', 'reconcile_required', 'legacy_unresolved'].includes(status);
  // 排在结果未知那一轮后面：可以把那一轮按没做完处理，这条接着在原对话里执行。
  const continueInPlace = options.continueInPlace === true && status === 'queued' && previousUnknown
    && !(recovery?.activeTaskId && runtime.getTaskManualRetry?.(sessionId, recovery.activeTaskId));
  const continueHint = continueInPlace ? `也可以点「${larkReplayLabels.continue_in_place}」：上一轮按没做完处理，这条消息接着在原对话里执行。` : '';
  const relaunchHint = !relaunch ? '' : status === 'queued'
    ? `可以点「${larkRelaunchLabels.run_in_new_session}」：取消这条排队请求，在本话题的新会话里执行原文，之后本话题的消息也进入新会话。`
    : `可以点「${larkRelaunchLabels.rerun_in_new_session}」在新会话里重新执行原请求。原执行结果未确认，重新执行可能把已经做过的操作再做一次。`;
  // 升级排空期间新消息照常入队、暂不开始：写明会自动执行，免得成员以为卡住了反复重发。
  const held = status === 'queued' && runtime.isQueueHeld?.() === true;
  const workspaceHint = workspaceBlocked ? '换新会话也不能绕过这个等待。先等待占用任务结束；如果不确定它有没有做完，请从原任务卡的详情核对，或者请管理员核对，确认后此请求会继续排队执行。' : '';
  const waitingFor = status === 'queued' && previousUnknown && recovery?.activeTaskId
    ? await options.blockingTurn?.(recovery.activeTaskId).catch(() => undefined) : undefined;
  if (waitingFor) reasons.splice(reasons.indexOf(explanations.PREVIOUS_RESULT_UNKNOWN!), 1, `正在等「${escapeCardInline(larkCommandEcho(waitingFor.title, 60))}」这一条，它还不确定是否做完`);
  const waitingHint = waitingFor ? `请先${waitingFor.url ? `到[它的卡片](${waitingFor.url})上` : ''}选择怎么处理那一条，选好后这条会接着执行。` : '';
  const detail = blocked
    ? `${reasons.join('；') || '这一轮还不确定是否做完'}，为避免重复执行，不会自动开始。${waitingHint}${workspaceHint}${relaunchHint}${continueHint}${larkRecoveryRetainedNote(options.webBaseUrl)}`
    : stalled ? `前面正在执行的那一轮长时间没有新的输出${stall.cpu === 'inactive' ? '，进程也没有在占用 CPU' : ''}，可能卡住了；Dutydeck 不会自动中断它。${relaunchHint}也可以在正在执行的那张卡上点「中断」。`
    : resolvedUnknown ? '这一轮已按不确定是否做完处理，不会自动重做；可以直接发新消息继续。'
    : held ? '服务正在升级，完成后会自动执行，无需重发。'
    : queuedAhead && queuedAhead > 0 ? `正在排队，前面还有 ${queuedAhead} 个任务…`
    // 紧排在执行中那一轮后面：这条不会传给那一轮，要插队得用卡上的按钮或 /steer。
    : recovery?.activeTaskId ? '要等当前这一轮结束才会处理，不会传给它。' : '已进入执行队列，等待 Agent 开始。';
  const action = resolvedUnknown && !blocked ? '发送 `/status` 查看最新状态。' : status === 'queued' ? '此请求尚未执行，可点击取消，或回原话题发送 `/cancel`；发送 `/status` 查看最新状态。'
    : '发送 `/status` 查看最新状态。';
  return { status, blocked, stalled, label, relaunch, continueInPlace, markdown: `**${label}**\n\n${detail}\n\n${action}` };
}

/** 恢复提醒没有发进外部群时私信发起人的说明。 */
export const larkRecoveryWithheldText = (taskName: string, label: string) => `任务「${taskName}」现在是「${label}」，不会自动执行，需要你处理。`;

/** One durable exception notice per accepted task/turn, updated independently of business-final delivery. */
export async function notifyLarkTaskRecovery(input: {
  runtime: RecoveryQueries & Pick<LarkRecovery, 'inspectUnknownTask'>; status: string;
  service: LarkCardService; store?: ConfigRepository; log: { warn: (...args: any[]) => void };
  appId: string; sessionId: string; taskId: string; turn?: number; target: DeliveryTarget;
  /** 只收敛已有提醒，不为可正常更新的过程卡另发消息。 */
  create?: boolean;
  /** 此刻已是结果未知、能发带按钮的「结果未知」卡：不新建这条提醒，返回 leftToCard 由对账去发那张卡。 */
  leaveUnknownToCard?: boolean;
  blockingTurn?: (taskId: string) => Promise<LarkBlockingTurn | undefined>;
  interrupted?: LarkHeldCause;
  beforeSend?: LarkWriteGuard;
  /** 群此刻是不许响应的外部群：不发；还没送达过的由 notifyWithheld 私信发起人，暂时发不出去时抛错。已送达的只在不再受阻时收敛。 */
  externalDenied?: () => Promise<boolean>;
  notifyWithheld?: (key: string, label: string) => Promise<unknown>;
  /** @ 发起人的标签随首次发送冻结；状态更新仍使用原标签。 */
  mention?: string;
}) {
  if (!input.store?.compareAndSet) {
    if (input.create === false) return;
    throw new Error('Recovery notification requires persistent CAS');
  }
  const store = input.store;
  const key = `recovery_${createHash('sha256').update(JSON.stringify([input.appId, input.sessionId, input.taskId, input.turn ?? 0])).digest('hex').slice(0, 40)}`;
  return withExplicitFinalLock(store, key, async () => {
    const recordKey = `lark.recovery.${key}`;
    let saved = await store.get(recordKey);
    if (!saved && input.create === false) return;
    const currentRecovery = async () => {
      const task = await readLarkRuntimeTask(input.runtime, input.sessionId, input.taskId);
      return describeLarkTaskRecovery(input.runtime, input.sessionId, input.taskId, task?.status ?? input.status, undefined,
        { ...(input.interrupted ? { interrupted: input.interrupted } : {}), ...(input.blockingTurn ? { blockingTurn: input.blockingTurn } : {}) });
    };
    const recovery = await currentRecovery();
    let created = false;
    if (!saved && !recovery.blocked) return;
    if (!saved && input.leaveUnknownToCard && recovery.status === 'reconcile_required'
      && (await input.runtime.inspectUnknownTask?.(input.sessionId, input.taskId))?.actionable) return { leftToCard: true as const };
    if (await input.externalDenied?.()) {
      const delivered = Boolean(await store.get(`lark.delivery.${key}.summary`));
      if (recovery.blocked && !delivered) await input.notifyWithheld?.(key, recovery.label);
      if (recovery.blocked || !delivered) return;
    }
    if (!saved) {
      await input.beforeSend?.();
      // Freeze the first payload for an ambiguous send retry under the same UUID.
      const record = JSON.stringify({ target: input.target, markdown: recovery.markdown, label: recovery.label, ...(input.mention ? { mention: input.mention } : {}) });
      created = await store.compareAndSet!(recordKey, saved, record);
      saved = await store.get(recordKey);
    }
    if (!saved) throw new Error('Recovery notification record was not saved');
    const record = JSON.parse(saved) as { target: DeliveryTarget; markdown: string; label: string; mention?: string; status_key?: string; unupdatable?: boolean };
    if (record.unupdatable) return;
    const elements = (markdown: string) => [...(record.mention ? [{ tag: 'markdown', element_id: 'group_mention', content: record.mention }] : []),
      { tag: 'markdown', element_id: 'task_recovery_notice', content: markdown }];
    const card = { taskId: input.taskId, taskName: '任务恢复提醒', sessionId: input.sessionId, turn: input.turn, readOnly: true,
      capabilities: { canCancelQueued: false, canInterrupt: false, canRetry: false, canRefresh: false } };
    // Only cancel before entering the provider: its internal retries may follow
    // an accepted request with a lost response and must retain the same UUID/payload.
    if (created && !(await currentRecovery()).blocked) {
      await store.compareAndSet!(recordKey, saved, '');
      return;
    }
    const sent = await sendLarkResult(input.service, { ...record.target, allowReplyFallback: false }, {
      ...card, state: 'reconcile_required', statusLabel: record.label, elements: elements(record.markdown), idempotencyKey: key
    }, input.log, store, input.beforeSend);
    // The task can start or finish while the provider request is in flight.
    // Read inside the per-notice lock so a late queued frame cannot overwrite its terminal state.
    const latest = await currentRecovery();
    const statusKey = JSON.stringify([latest.status, latest.label, latest.markdown]);
    const original = latest.blocked && latest.label === record.label && latest.markdown === record.markdown;
    if (record.status_key === statusKey || !record.status_key && original) return { messageId: sent.messageId };
    try {
      await input.beforeSend?.();
      await input.service.update({ ...card, beforeSend: input.beforeSend, messageId: sent.messageId,
        state: latest.status as LarkCardInput['state'], statusLabel: latest.label, elements: elements(latest.markdown) });
      await store.compareAndSet!(recordKey, saved, JSON.stringify({ ...record, status_key: statusKey }));
    } catch (error) {
      if (!isLarkMessageUnupdatable(error)) throw error;
      await store.compareAndSet!(recordKey, saved, JSON.stringify({ ...record, unupdatable: true }));
      input.log.warn({ error, messageId: sent.messageId }, '恢复提醒已不可更新，停止重试');
    }
    return { messageId: sent.messageId };
  });
}

/** 结果未知提醒卡的存档键：每次执行（或每次插话）一张，同一次执行不论对账跑多少遍、重启多少次都只发一张。 */
export const larkUnknownTaskNoticeKey = (appId: string, sessionId: string, taskId: string, target: string) =>
  `unknown_${createHash('sha256').update(JSON.stringify([appId, sessionId, taskId, target])).digest('hex').slice(0, 40)}`;
export const larkUnknownTaskNoticeRecordKey = (key: string) => `lark.unknown_task.${key}`;
export type LarkUnknownTaskNotice = { target: DeliveryTarget; markdown: string; messageId?: string; mention?: string; sentAt?: number; urgentAt?: string; queued?: number; closed?: boolean; unupdatable?: boolean };

const unknownTaskNoticeElements = (record: LarkUnknownTaskNotice, queued: number) => [
  ...(record.mention ? [{ tag: 'markdown', element_id: 'group_mention', content: record.mention }] : []),
  { tag: 'markdown', element_id: 'unknown_task_notice', content: record.markdown + (queued
    ? `\n\n**同一会话还有 ${queued} 条消息排队。** 当前这一轮的结果还未确认，后续消息会等你选择处理方式后再按队列执行，无需重发。` : '') }
];

/** 按账本处理记录收尾，不因过程卡或独立结果的投递状态而跳过。 */
export async function closeLarkUnknownTaskNotice(input: {
  runtime: Pick<LarkRecovery, 'inspectUnknownTask'>; service: LarkCardService; store?: ConfigRepository; beforeSend?: LarkWriteGuard; log: { warn: (...args: any[]) => void };
  appId: string; sessionId: string; runtimeTaskId: string; taskId: string; taskName: string; turn: number; webBaseUrl?: string; target?: string;
}) {
  const { store, appId, sessionId, runtimeTaskId, taskId, taskName, turn, beforeSend } = input;
  const inspect = input.runtime.inspectUnknownTask?.bind(input.runtime);
  if (!store?.compareAndSet || !inspect) return;
  const current = input.target ? undefined : await inspect(sessionId, runtimeTaskId);
  if (current?.actionable) return;
  const target = input.target ?? current?.target;
  if (!target) return;
  const key = larkUnknownTaskNoticeKey(appId, sessionId, runtimeTaskId, target);
  await withExplicitFinalLock(store, key, async () => {
    const recordKey = larkUnknownTaskNoticeRecordKey(key);
    const raw = await store.get(recordKey);
    if (!raw) return;
    const notice = JSON.parse(raw) as LarkUnknownTaskNotice;
    if (notice.closed) return;
    const facts = current ?? await inspect(sessionId, runtimeTaskId, target);
    const resolution = facts.resolution;
    const terminal = isTerminalTaskStatus(facts.status) ? facts.status : undefined;
    if (facts.actionable || !resolution && !terminal) return;
    // The delivery receipt may have committed before the notice record got its message ID.
    const messageId = notice.messageId ?? (await readConfirmedLarkResult(input.service, notice.target,
      { idempotencyKey: key, elements: unknownTaskNoticeElements(notice, notice.queued ?? 0) }, input.log, store))?.messageId;
    if (!messageId) return;
    const quiet = resolution?.decisionId === `lark_quiet:${taskId}:${turn}`;
    const next = resolution?.action === 'retry' ? '原请求已重新排队执行，进度见原来的任务卡。'
      : resolution?.action === 'completed' || resolution?.action === 'failed' ? '这一轮不会再重发。' : '';
    const state = resolution?.action === 'retry' ? 'queued' : resolution?.action === 'completed' || resolution?.action === 'failed' ? resolution.action : terminal ?? 'reconcile_required';
    try {
      await beforeSend?.();
      if (!notice.unupdatable) await input.service.update({ messageId, taskId, taskName, sessionId, turn, beforeSend,
        state, readOnly: true, webBaseUrl: input.webBaseUrl,
        statusLabel: resolution && resolution.action !== 'other' ? `已${unknownTaskActionLabels[resolution.action]}` : '已处理',
        capabilities: { canCancelQueued: false, canInterrupt: false, canRetry: false, canRefresh: false },
        markdown: quiet ? 'Agent 已经停下，这一轮已自动结束。无需再处理这张提醒卡。'
          : resolution ? `**${describeUnknownTaskResolution(resolution, true)}**${next ? `\n\n${next}` : ''}` : '这一轮已经结束。请查看结果消息或执行记录。' });
    } catch (error) {
      if (!isLarkMessageUnupdatable(error)) throw error;
    }
    await store.compareAndSet!(recordKey, raw, JSON.stringify({ ...notice, messageId, closed: true }));
  });
}

/** 插话投递结果未知时的回执：指向随后发到原话题的结果未知提醒卡（notifyLarkUnknownTask）和 Web 任务详情。 */
export const larkSteeringUnknownNote = `这条指令可能已送达，也可能没有，不会自动重发。请在随后发出的「结果未知」提醒卡上选择${unknownTaskActionLabels.retry}、${unknownTaskActionLabels.completed}或${unknownTaskActionLabels.failed}，也可以在 Web 任务详情里处理。`;

/** 提醒卡第一行：按原因说一句结论。 */
const unknownTaskHeadlines: Record<string, string> = {
  DRIVER_INPUT_UNCONFIRMED: '这条消息可能没发出去，也可能已经开始执行',
  PREVIOUS_RUNTIME_RESULT_UNKNOWN: '服务重启打断了这一轮，不知道做完没有',
  DAEMON_SHUTDOWN: '服务重启打断了这一轮，不知道做完没有',
  AGENT_IDLE_TIMEOUT: 'Agent 长时间没有输出，不知道这一轮做完没有',
  DRIVER_RESULT_UNKNOWN: 'Agent 没有返回结果，不知道这一轮做完没有',
  STEERING_DELIVERY_UNKNOWN: '这条插话可能没送到，也可能已经送到'
};

/** 推荐「重新执行」与否（见 notifyUnknownTask）：safe 才推荐；否则写为什么要先核对（可能已对外生效的操作、Agent 没确认停下）。 */
export type LarkUnknownTaskReplay = { safe: boolean; unsafeReason?: string; running?: boolean };

/**
 * 提醒卡正文：第一行结论，第二行推荐动作，再是两条事实和其他选择。按钮由卡片渲染；首屏不依赖「查看详情」（手机上常打不开）。
 * 正文首次落库后冻结，所以推荐只写静态结论：可以重做，或先核对再决定。
 */
export const larkUnknownTaskMarkdown = (facts: UnknownTaskFacts, replay: LarkUnknownTaskReplay = { safe: false }) => {
  const retry = `「${unknownTaskActionLabels.retry}」`, completed = `「${unknownTaskActionLabels.completed}」`, failed = `「${unknownTaskActionLabels.failed}」`;
  const check = '建议先核对，不要直接重发：';
  const [advice, others] = facts.kind === 'steering'
    ? [`建议先看 Agent 有没有按这条插话做：没做再点${retry}（要再点一次确认），已经做了点${completed}。`, `不需要了点${failed}，不会重发。`]
    : replay.safe ? [`建议点${retry}：这一轮没有做过可能对外生效的操作，再做一遍不会重复造成影响。要再点一次确认。`,
      `已经做完或不需要了，点${completed}或${failed}结束这一轮，不会重发。`]
    : [replay.unsafeReason ? `${check}这一轮${replay.unsafeReason}，可能已经对外生效。`
      : replay.running ? `${check}Agent 还没确认停下，这一轮可能还在执行，或已经做了一部分。`
      : `${check}这一轮做过什么没法确认，可能已经对外生效。`,
      `核对后：已经做完点${completed}，不需要了点${failed}，都不会重发；确认要按原请求再做一遍才点${retry}（要再点一次确认）。`];
  const [, submitted, lastOutput] = unknownTaskFactLines(facts);
  return [
    `**${unknownTaskHeadlines[facts.reasonCode ?? ''] ?? '不知道这一轮做完没有'}**`,
    advice,
    `- ${submitted}\n- ${lastOutput}`,
    `${others}本轮发起人和管理员可以操作。`
  ].join('\n\n');
};

/**
 * 结果未知时在原会话发一张带按钮的提醒卡，每次执行只发一次（larkUnknownTaskNoticeKey）。
 * 第一次落库的目的地与正文冻结下来：重启后重放用同一个幂等键和同一份内容，送达回执（sendLarkResult 的 delivered 记录）挡住重复发送。
 * 返回提醒卡的消息 ID，回调端据此确认点击来自这张卡。
 */
export async function notifyLarkUnknownTask(input: {
  service: LarkCardService; store?: ConfigRepository; log: { warn: (...args: any[]) => void };
  appId: string; sessionId: string; runtimeTaskId: string; facts: UnknownTaskFacts;
  /** 原请求的飞书消息 ID 与轮次：按钮回调靠它们找回卡片映射。 */
  messageTaskId: string; turn?: number; taskName: string; agentName?: string;
  target: DeliveryTarget; webBaseUrl?: string; detailLogin?: boolean;
  /** @ 发起人的卡内标签（见 notify-tier）；随正文一起冻结。 */
  mention?: string;
  /** 推荐「重新执行」与否；不给时按可能已对外生效处理，推荐先核对。 */
  replay?: LarkUnknownTaskReplay;
  queued?: number;
  beforeSend?: LarkWriteGuard;
}) {
  const target = input.facts.target;
  if (!input.facts.actionable || !target) return undefined;
  if (!input.store?.compareAndSet) throw new Error('Unknown-task notification requires persistent CAS');
  const store = input.store;
  const key = larkUnknownTaskNoticeKey(input.appId, input.sessionId, input.runtimeTaskId, target);
  const recordKey = larkUnknownTaskNoticeRecordKey(key);
  return withExplicitFinalLock(store, key, async () => {
    let saved = await store.get(recordKey);
    if (!saved) {
      const record: LarkUnknownTaskNotice = { target: input.target, markdown: larkUnknownTaskMarkdown(input.facts, input.replay), queued: input.queued ?? 0, ...(input.mention ? { mention: input.mention } : {}) };
      await store.compareAndSet!(recordKey, saved, JSON.stringify(record));
      saved = await store.get(recordKey);
    }
    if (!saved) throw new Error('Unknown-task notification record was not saved');
    const record = JSON.parse(saved) as LarkUnknownTaskNotice;
    const webBaseUrl = input.webBaseUrl?.trim().replace(/\/$/, '');
    const card = (queued: number) => ({
      taskId: input.messageTaskId, taskName: input.taskName, sessionId: input.sessionId, turn: input.turn,
      ...(input.agentName ? { agentName: input.agentName } : {}),
      state: 'reconcile_required', statusLabel: '结果未知',
      capabilities: { canCancelQueued: false, canInterrupt: false, canRetry: false, canRefresh: false, unknownTaskTarget: target,
        ...(webBaseUrl ? { webUrl: `${webBaseUrl}/sessions/${encodeURIComponent(input.sessionId)}` } : {}), ...(input.detailLogin && webBaseUrl ? { detailLogin: true } : {}) },
      ...(webBaseUrl ? { webBaseUrl } : {}),
      elements: unknownTaskNoticeElements(record, queued),
      beforeSend: input.beforeSend
    } satisfies LarkCardInput);
    if (record.closed) return;
    if (record.messageId) {
      const queued = input.queued ?? 0;
      if (record.unupdatable || queued === (record.queued ?? 0)) return record.messageId;
      try {
        await input.beforeSend?.();
        await input.service.update({ ...card(queued), messageId: record.messageId });
        await store.compareAndSet!(recordKey, saved, JSON.stringify({ ...record, queued }));
      } catch (error) {
        if (!isLarkMessageUnupdatable(error)) throw error;
        // A recalled notice no longer offers actions. Keep its receipt to prevent a second send.
        const withdrawn = error.upstreamCode === 230011;
        await store.compareAndSet!(recordKey, saved, JSON.stringify({ ...record, unupdatable: true, closed: withdrawn }));
        if (withdrawn) return;
      }
      return record.messageId;
    }
    const sent = await sendLarkResult(input.service, { ...record.target, allowReplyFallback: false }, {
      ...card(record.queued ?? 0), idempotencyKey: key
    }, input.log, store);
    await store.compareAndSet!(recordKey, saved, JSON.stringify({ ...record, messageId: sent.messageId, sentAt: Date.now() }));
    return sent.messageId;
  });
}

/**
 * 结果未知提醒卡挂太久仍没人处理时，按已有加急规则加急发起人一次（阈值、免打扰、频控都在 manager 里）。
 * 阈值从提醒卡发出的时刻（sentAt）起算；升级前发出、没有 sentAt 的卡从第一次看到起算。对账每轮都会走到这里，urgentAt 落库后不再重复。
 */
export async function urgeLarkUnknownTask(input: {
  store: ConfigRepository; manager: Pick<LarkUrgentManager, 'urgeNotice'>;
  appId: string; sessionId: string; runtimeTaskId: string; target: string; chatId: string; targetUserId: string; now?: number;
}) {
  const now = input.now ?? Date.now();
  const recordKey = larkUnknownTaskNoticeRecordKey(larkUnknownTaskNoticeKey(input.appId, input.sessionId, input.runtimeTaskId, input.target));
  const saved = await input.store.get(recordKey);
  const record = saved ? JSON.parse(saved) as LarkUnknownTaskNotice : undefined;
  if (!saved || !record?.messageId || record.closed) return undefined;
  if (record.sentAt === undefined) {
    await input.store.compareAndSet!(recordKey, saved, JSON.stringify({ ...record, sentAt: now }));
    return undefined;
  }
  const outcome = await input.manager.urgeNotice({ id: recordKey, chatId: input.chatId, messageId: record.messageId, targetUserId: input.targetUserId,
    since: record.sentAt, ...(record.urgentAt ? { urgentAt: record.urgentAt } : {}) }, 'unknown_task_notice', now);
  if (outcome === 'urged') await input.store.compareAndSet!(recordKey, saved, JSON.stringify({ ...record, urgentAt: new Date(now).toISOString() }));
  return outcome;
}

/** Only a ledger-backed manual completion can supersede historical open tools. */
export async function verifiedLarkRecoveryOutput(runtime: RecoveryQueries, sessionId: string, taskId: string, events: AgentEvent[]) {
  const verified = (await runtime.getTaskRecovery?.(sessionId, taskId))?.verifiedOutput;
  if (!verified) return;
  const event = events.find(item => item.id === verified.eventId && item.type === 'text');
  const text = (event?.data as { text?: unknown } | undefined)?.text;
  if (!event || typeof text !== 'string' || createHash('sha256').update(text).digest('hex') !== verified.digest) {
    throw new Error('Verified recovery output is unavailable or does not match its receipt');
  }
  return event;
}
