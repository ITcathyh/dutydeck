import { larkTaskAgentGuid } from '../inbox/task-agent.js';
import type { CoordinatorState } from './state.js';
import { readLarkRuntimeTask, type LarkQueries } from '../listener/runtime.js';
import { larkCommandCapabilities } from '../commands/commands.js';
import { OnlineProcessCard } from '../cards/online-process-card.js';
import { describeLarkTaskRecovery, larkSteeringUnknownNote } from './task-recovery.js';
import type { QueueTaskState, TaskRecord } from '@dutydeck/shared';
import { RuntimeError } from '@dutydeck/shared';
import { isBotSenderType } from '../../bots/card-mentions.js';
import { larkPermissionMode, readLarkConfig, type StoredLarkConfig } from '../../bots/config.js';
import { eventsForRuntimeTask, steeringOutcomeText, type SteeringPermissionStatus } from '../cards/task-events.js';
import { type LarkCardElement } from '../cards/renderer-errors.js';
import { parseSlashCommand } from '../commands/commands.js';
import { type LarkInboxRecord } from '../inbox/task-inbox.js';
import { parsePrompt } from '../session/resolver.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { LarkSteeringTarget, LarkTask } from './coordinator.js';
import { type LarkInteraction } from '../workflow/types.js';
import { safeLarkWebUrl, type LarkCardCapabilities } from '../../bots/card/card-actions.js';
import { withoutLeadingBotMention } from './core.js';
import type { DispatchDependencies } from './dispatch.js';
import type { LarkCoordinatorDispatch } from './dispatch.js';

/** 去掉首尾空白与标点：「先停一下！」「可以。」这类短句按字面判断，不看标点。 */
const trimPunctuation = (text: string) => text.replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, '');
/** 整句只有停止动作，后面至多指明是当前任务：「取消」「暂停一下」「中断当前任务」。带了别的对象（「取消订单接口」）就是普通要求。 */
const stopPhrase = /^(?:请|麻烦|先)*(?:停(?:止|掉|下来?)?|暂停|取消|中断|中止|终止|cancel)(?:一下)?(?:(?:当前|正在执行的|这个|这|本)*(?:任务|一?轮))?吧?$/i;
/** 叫停类的话，包括「取消，改成先看日志」这种开头先叫停的：排队卡把「中断当前这一轮，先做这条」排到最前，也不当插话自动送进去。不自动中断。 */
export const isStopRequest = (text: string) => {
  const trimmed = trimPunctuation(text);
  return /^(?:停|先停|停下|别做了|算了|不用了|stop)/i.test(trimmed) || stopPhrase.test(trimmed.split(/[\p{P}\n]/u)[0]!.replace(/\s/g, ''));
};

export function readQueueTasks(runtime: Pick<LarkQueries, 'getQueueTaskStates' | 'getTasks'>, sessionId: string, taskId?: string) {
  const tasks = runtime.getQueueTaskStates ? runtime.getQueueTaskStates(sessionId, taskId) : runtime.getTasks?.(sessionId);
  return tasks?.catch(() => undefined);
}

/** 排在这条前面的排队项数（按收到顺序，与 /queue 编号同源）；列表里找不到这条时不作数。 */
export const queuedAheadOf = (tasks: QueueTaskState[], taskId?: string) => {
  const index = tasks.findIndex(item => item.id === taskId);
  return index < 0 ? undefined : tasks.slice(0, index).filter(item => item.status === 'queued').length;
};

/** 被并入下一条的排队卡原位改成的说明。 */
const mergedCardNote = '**已并入下一条**\n\n这条内容会和你紧接着发的消息一起执行，进度见新的任务卡。';

export class LarkQueuedTurns {
  constructor(
    private readonly state: CoordinatorState,
    private readonly parts: DispatchDependencies,
    private readonly calls: Pick<LarkCoordinatorDispatch, 'currentTurnInterruptDenial'> & {
    processCard: (task: LarkTask, elements?: LarkCardElement[]) => OnlineProcessCard;
  }
  ) {}

  /** 只有 injected 刚返回时查询；新 runtime 只查实际 target，旧 runtime 缺 target 时仅复用已核验仍是同一轮的快照。 */
  async steeringPermissionStatus(
    sessionId: string,
    target: { taskId: string; attemptId: string } | undefined,
    fallbackTarget?: TaskRecord
  ): Promise<SteeringPermissionStatus> {
    let taskId = target?.taskId;
    let attemptId = target?.attemptId;
    try {
      if (!taskId) {
        if (!fallbackTarget) return 'unknown';
        const current = await readLarkRuntimeTask(this.state.runtime, sessionId, fallbackTarget.id);
        if (current?.status !== 'running' || current.currentAttemptId !== fallbackTarget.currentAttemptId) return 'unknown';
        taskId = current.id;
        attemptId = current.currentAttemptId;
      }
      if (!this.state.runtime.getPendingPermissions) return 'unknown';
      const pending = (await this.state.runtime.getPendingPermissions(sessionId)).filter(permission => permission.status === 'pending');
      if (!pending.length) return 'confirmed-none';
      if (!attemptId) return 'unknown';
      if (this.state.runtime.getLatestPermissionRequest) {
        let attemptUnknown = false;
        for (const permission of pending) {
          const event = await this.state.runtime.getLatestPermissionRequest(sessionId, taskId, permission.id);
          if (!event) continue;
          if (event.type !== 'permission_request' || event.attemptId !== attemptId) {
            attemptUnknown = true;
            continue;
          }
          if ((event.data as any)?.status === 'pending') return 'confirmed-pending';
        }
        return attemptUnknown ? 'unknown' : 'confirmed-none';
      }
      if (!this.state.runtime.getEvents) return 'unknown';
      const events = eventsForRuntimeTask(await this.state.runtime.getEvents(sessionId), taskId);
      const pendingIds = new Set(pending.map(permission => permission.id));
      const latest = new Map<string, string>();
      const otherAttempts = new Set<string>();
      for (const event of events) {
        if (event.type !== 'permission_request') continue;
        const data = event.data as any;
        if (!data || typeof data !== 'object' || typeof data.id !== 'string' || typeof data.status !== 'string') return 'unknown';
        if (!pendingIds.has(data.id)) continue;
        if (event.attemptId === attemptId) latest.set(data.id, data.status);
        else otherAttempts.add(data.id);
      }
      for (const permission of pending) if (latest.get(permission.id) === 'pending') return 'confirmed-pending';
      for (const permission of pending) if (!latest.has(permission.id) && otherAttempts.has(permission.id)) return 'unknown';
      return 'confirmed-none';
    } catch (error) {
      this.state.log.warn({ error, sessionId, taskId: taskId ?? fallbackTarget?.id }, '读取插话后的实时审批状态失败，审批状态按未知处理');
      return 'unknown';
    }
  }

  /**
   * 把一条排队中的内容提前，/steer 与排队卡的两个插队按钮共用。
   * mode：steer 仅在不支持插话时尝试提升；inject 只试插话；promote 只提到队首并请求中断已核权的那一轮。
   * 返回按真实结果写的说明，不预告成功；插话送达时一并返回插话结果。
   */
  async steerQueuedTurn(config: StoredLarkConfig, event: LarkMessageEvent, sessionId: string, target: { id: string; status: string },
    mode: 'steer' | 'inject' | 'promote', expected?: LarkSteeringTarget): Promise<{ steered?: string; promoted?: true; denied?: true; unknown?: true; note: string }> {
    const runtime = this.state.runtime;
    const tasks = await runtime.getTasks?.(sessionId).catch(() => undefined);
    const unknown = { unknown: true as const, note: `插话投递结果未知。${larkSteeringUnknownNote}` };
    const current = tasks?.find(item => item.id === target.id);
    const moved = (status?: string) => status === 'reconcile_required' ? unknown
      : { note: status === 'cancelled' ? '这条内容已被取消。' : status === 'running' ? '这条内容已经开始执行，按普通的一轮处理，没有插话。'
        : '请通过 `/status` 核对这条指令的最新执行记录。' };
    const unchanged = async (note: string) => {
      const latest = await readLarkRuntimeTask(runtime, sessionId, target.id).catch(() => undefined);
      return latest?.status === 'queued' ? { note: `${note}这条内容仍在排队，顺序没有改动。` } : moved(latest?.status);
    };
    if (target.status === 'reconcile_required') return unknown;
    if (current?.status !== 'queued') {
      if (current?.status === 'running' && mode === 'steer' && !expected?.taskId) return { note: '没有别的任务排在前面，这条内容已经开始执行，没有插话。' };
      return moved(current?.status);
    }
    const running = tasks!.find(item => item.status === 'running');
    const targetChanged = expected && (expected.sessionId !== sessionId || expected.taskId !== running?.id || expected.attemptId !== running?.currentAttemptId);
    if (targetChanged || running && !running.currentAttemptId) {
      return unchanged('正在执行的轮次已经变化或无法核对，未插话，也未提升。');
    }
    if (runtime.isRiskContinuation?.(sessionId) || running?.executionContext?.riskPolicy?.approvalRequestId) {
      return unchanged('管理员批准的本次请求正在执行，未插话，也未提升。');
    }
    if (!running && !queuedAheadOf(tasks!, target.id)) return { note: '此刻没有别的任务排在前面，这条内容会直接按顺序执行。' };
    // 插话回执可能晚于撤权。每次实际操作都重读配置，包括不支持插话后改为提升的那一次。
    const check = async () => {
      try {
        const stored = await readLarkConfig(this.state.workflowOptions.store, config.appId);
        if (!stored?.listening) return '机器人已停用或配置不可用，未执行操作。';
        const effective = event.chatType === 'group' && this.state.groupManager
          ? await this.state.groupManager.resolved(stored, event.chatId) : stored;
        if (!await this.parts.core.isTaskOperatorAllowed(effective, event, { sessionId, id: target.id }, 'queue.promote')) {
          return '当前账号没有操作这条排队指令的权限。';
        }
        if (running) return await this.calls.currentTurnInterruptDenial(effective, event, sessionId, running);
      } catch (error) {
        this.state.log.warn({ error, sessionId, taskId: target.id }, '无法核对队列操作权限');
        return '无法确认你有权操作这条指令。';
      }
    };
    const denial = await check();
    if (denial) return { denied: true, ...await unchanged(mode === 'promote' ? `提到队首会请求中断当前正在执行的那一轮。${denial}` : denial) };
    const authorized = running ? { taskId: running.id, attemptId: running.currentAttemptId! } : null;
    let reason = '';
    if (mode !== 'promote') {
      if (authorized && runtime.injectQueued) {
        const steering = await runtime.injectQueued(sessionId, target.id, event.senderOpenId, undefined, authorized).catch(error => {
          this.state.log.warn({ error, runtimeTaskId: target.id }, '插话未返回成功结果，核对任务状态');
          return undefined;
        });
        if (!steering) return unchanged('插话请求未确认，没有提到队首。');
        if (steering.task.status === 'reconcile_required') return unknown;
        const status = steering.outcome === 'injected' ? await this.steeringPermissionStatus(sessionId, steering.target, running) : 'confirmed-none';
        reason = steeringOutcomeText(steering.outcome, status);
        if (steering.outcome === 'injected') {
          const live = [...this.state.tasks.values()].find(item => item.sessionId === sessionId && item.runtimeTaskId === target.id);
          if (live) live.steeredInto = steering.target?.taskId ?? running?.id;
        }
        if (steering.outcome === 'injected' || steering.outcome === 'startedNewTurn') return { steered: steering.outcome, note: reason };
        if (steering.outcome !== 'unsupported') return unchanged(`${reason}未插话，也未提升。`);
      } else reason = authorized ? '当前 Agent 不支持插话。' : '当前没有正在执行的一轮可以插话。';
      if (mode === 'inject') return unchanged(reason);
      const revoked = await check();
      if (revoked) return { denied: true, ...await unchanged(revoked) };
    }
    if (!runtime.steerQueued) return unchanged(`${reason}运行时无法调整队列顺序。`);
    try {
      const promotion = await runtime.steerQueued(sessionId, target.id, event.senderOpenId, undefined, undefined, authorized);
      if (!promotion.promoted) return unchanged(`${reason}当前轮次受保护，未提升。`);
      return { promoted: true, note: `${reason}已把这条内容提到队首${authorized ? '，已请求中断原来的一轮，停止情况以回执为准' : ''}。` };
    } catch (error) {
      this.state.log.warn({ error, runtimeTaskId: target.id }, '提升队首未返回成功结果');
      if (error instanceof RuntimeError && ['STEERING_TARGET_CONFLICT', 'TASK_NOT_QUEUED', 'QUEUED_TASK_NOT_FOUND'].includes(error.code)) return unchanged('执行轮次已变化，未提升。');
      return { note: `${reason}未确认提到队首，请通过 \`/status\` 核对最新执行记录。` };
    }
  }

  /**
   * 排队卡上跟「正在执行的那一轮」有关的部分，首张排队卡与之后的重绘共用。
   * - 那一轮停在审批上、且这条是那一轮的发起人发的：正文写明文字回复不算批准，只引导回原审批卡。
   * - 否则紧排在那一轮后面（前面没有别的排队项）：给「中断当前这一轮，先做这条」，Agent 支持插话时再给「插进当前这一轮」。
   * 排队受阻或服务升级排空时两样都不给：插队或批准都不会让它更早开始。那一轮可能卡住时不给「插进当前这一轮」，按钮位让给「在新会话中执行」。
   */
  async queuedTurnOptions(task: LarkTask, recovery: { blocked: boolean; stalled?: boolean; label: string }, tasks: QueueTaskState[] | undefined, queuedAhead: number | undefined) {
    // 派发与重绘之间这条可能已经自己开跑：它不再排队时没有「前一轮」可言。
    const queued = tasks?.find(item => item.id === task.runtimeTaskId)?.status === 'queued';
    const running = tasks?.find(item => item.status === 'running' && item.id !== task.runtimeTaskId);
    let approval: { record: LarkInteraction; markdown: string } | undefined;
    let capabilities: Partial<LarkCardCapabilities> = {};
    if (queued && running && task.sessionId && !recovery.blocked && !this.state.runtime.isQueueHeld?.()) {
      const record = (await this.parts.intake.approvalBlock(task.config.appId, task.sessionId))?.record;
      if (record?.taskId === running.id && record.event.chatId === task.event.chatId && record.event.senderOpenId && record.event.senderOpenId === task.event.senderOpenId) {
        const link = record.cardId ? safeLarkWebUrl(await this.state.service.getMessageLink?.(record.cardId).catch(() => undefined)) : undefined;
        const where = link ? `请回[原审批卡](${link})核对完整内容后处理。` : record.cardId
          ? '请回原审批卡核对完整内容后处理。' : '请在 Dutydeck Web 的任务详情中查看待处理的审批。';
        approval = { record, markdown: `**${recovery.label}**\n\n前一轮还在等你确认，文字回复不算批准。${where}` };
      } else if (!queuedAhead && running.currentAttemptId && !this.state.runtime.isRiskContinuation?.(task.sessionId) && larkCommandCapabilities(this.state.runtime).steerQueued) {
        capabilities = { canSteerPromote: true, steerTarget: running.currentAttemptId, ...(larkCommandCapabilities(this.state.runtime).injectQueued && !recovery.stalled ? { canSteerInject: true } : {}),
          ...(isStopRequest(withoutLeadingBotMention(task.prompt, task.config.name)) ? { steerFirst: true } : {}) };
      }
    }
    task.queuedApproval = approval?.record.id;
    return { capabilities, approval };
  }

  /** 把一张卡登记成任务导航卡：回调按 /tasks 看板的路径受理。 */
  saveTaskDashboardOrigin(config: StoredLarkConfig, card: { messageId: string }, event: LarkMessageEvent) {
    return this.state.workflowOptions.store.set(`lark.task_dashboard.${config.appId}.${card.messageId}`, JSON.stringify({
      messageId: event.messageId, ...(event.replyMessageId ? { replyMessageId: event.replyMessageId } : {}), chatId: event.chatId, chatType: event.chatType,
      senderOpenId: event.senderOpenId, messageType: 'text', content: '', mentions: []
    } satisfies LarkMessageEvent));
  }

  /** 回调端按此刻的队列重算排队卡的插队按钮：与渲染同一个判断，卡上画得出的按钮才受理。 */
  async queuedSteerCapabilities(task: LarkTask) {
    if (task.state !== 'queued' || !task.sessionId || !task.runtimeTaskId || !this.state.runtime.getTasks) return { capabilities: {}, running: undefined };
    const tasks = await this.state.runtime.getTasks(task.sessionId);
    const queuedAhead = queuedAheadOf(tasks, task.runtimeTaskId);
    const recovery = await describeLarkTaskRecovery(this.state.runtime, task.sessionId, task.runtimeTaskId, 'queued', queuedAhead);
    const capabilities = (await this.queuedTurnOptions(task, recovery, tasks, queuedAhead)).capabilities;
    return { capabilities, running: tasks.find(item => item.status === 'running') };
  }

  /**
   * 取消一条还在排队的任务，把它的卡原位改成一句说明（已并入下一条、已取消）。
   * 不走普通取消的收尾：那会再发一张「已取消」结果卡。取消前把这张过程卡记成本轮的收据（静默进展下没有卡，记作已交付），
   * 取消事件回来时 deliverTerminal 与对账都不再另发；取消失败立即撤回，这条照常执行。
   */
  async absorbQueuedTask(task: LarkTask, markdown: string, statusLabel: string, actorId?: string): Promise<boolean> {
    if (!await this.cancelQueuedInPlace(task, actorId)) return false;
    await this.rewriteAbsorbedCard(task, markdown, statusLabel);
    return true;
  }

  /** absorbQueuedTask 的前半：只取消，卡片留给 rewriteAbsorbedCard。取消成功返回 true。 */
  private async cancelQueuedInPlace(task: LarkTask, actorId?: string): Promise<boolean> {
    if (task.state !== 'queued' || !task.sessionId || !task.runtimeTaskId || !this.state.runtime.cancelQueued) return false;
    const turn = task.turn;
    const previous = { finalMessageId: task.finalMessageId, finalDeliveryState: task.finalDeliveryState, finalDeliveredTurn: task.finalDeliveredTurn };
    task.finalDeliveredTurn = task.turn;
    if (task.cardMessageId) { task.finalMessageId = task.cardMessageId; task.finalDeliveryState = 'delivered'; }
    else task.finalDeliveryState = 'reaction';
    try {
      await this.state.runtime.cancelQueued(task.sessionId, task.runtimeTaskId, actorId);
    } catch (error) {
      if (task.turn !== turn) return false;
      Object.assign(task, previous);
      this.state.log.info({ error, taskId: task.id, runtimeTaskId: task.runtimeTaskId }, '排队任务未能取消（可能已经开始执行），按原样执行');
      return false;
    }
    if (this.state.stopped || task.turn !== turn) return false;
    task.state = 'cancelled';
    task.progressFrozen = true;
    return true;
  }

  /** absorbQueuedTask 的后半：把已取消的排队卡原位改成一句说明，并记下映射。群现在不许响应时不改群里的卡。 */
  async rewriteAbsorbedCard(task: LarkTask, markdown: string, statusLabel: string) {
    if (!task.sessionId) return;
    const turn = task.turn;
    if (task.cardMessageId && !await this.parts.core.externalGroupDenied(task.config.appId, task.event.chatId, task.event.chatType)) {
      const card = this.calls.processCard(task);
      const webBaseUrl = task.config.webBaseUrl?.trim().replace(/\/$/, '');
      await card.rewriteReceipt({
        cardKind: 'process', messageId: task.cardMessageId, taskId: task.id, taskName: this.parts.core.taskTitle(task), turn: task.turn,
        sessionId: task.sessionId, state: 'cancelled', statusLabel, readOnly: true, markdown,
        capabilities: { canCancelQueued: false, canInterrupt: false, canRetry: false, canRefresh: false,
          ...(webBaseUrl ? { webUrl: `${webBaseUrl}/sessions/${encodeURIComponent(task.sessionId)}` } : {}),
          ...(this.state.workflowOptions.loginLinks ? { detailLogin: true } : {}) },
        agentName: await this.parts.core.resolveSessionAgentName(task.config, task.sessionId), showAgentName: task.config.showAgentName === true, permissionMode: larkPermissionMode(task.config),
        ...(task.config.webBaseUrl ? { webBaseUrl: task.config.webBaseUrl } : {})
      });
    }
    if (this.state.stopped || task.turn !== turn) return;
    await this.parts.cards.saveCardTask(task, 'cancelled').catch(error => this.state.log.warn({ error, taskId: task.id }, '排队任务已取消，卡片映射待对账'));
  }

  /**
   * 同一发起人连发几条短消息：前一条还在排队、两条都是没有附件的普通文字时，把前一条并进这一条一起执行，
   * 免得拆成几轮、第一轮看不到后面的补充。只并紧挨着的、排在队尾的那一条，不改变别人任务的先后。
   * 取消失败（例如它刚好开始执行）就不合并，两条照常各跑各的。
   */
  async mergeQueuedPredecessor(task: LarkTask) {
    let previous: LarkTask | undefined;
    for (const item of this.state.tasks.values()) {
      if (item === task) break;
      if (item.group === task.group) previous = item;
    }
    const sessionId = previous?.sessionId;
    if (sessionId && this.state.runtime.isRiskContinuation?.(sessionId) || task.id.startsWith('risk_approval_') || previous?.id.startsWith('risk_approval_')) return;
    if (!previous || !sessionId || !previous.runtimeTaskId || previous.state !== 'queued' || previous.turn !== 1 || previous.steer || previous.busySupplement || task.busySupplement || previous.promoted
      || previous.withdrawn || this.state.recalledMessages.has(previous.id) || task.withdrawn || previous.redispatch || previous.epoch !== task.epoch || !task.event.senderOpenId || previous.event.senderOpenId !== task.event.senderOpenId
      || task.group.sessionId !== sessionId || task.group.retiredSessionIds?.has(sessionId) || task.launchOptions || task.redispatch
      || !this.state.runtime.getTasks || !this.state.runtime.cancelQueued) return;
    // 两条都得是人发的普通文字：命令、附件和机器人消息各自成一轮。
    // 只认纯文本且不是引用：引用、富文本和合并转发带的材料不在 prompt 原文里，并过去就丢了。
    const plain = async (item: LarkTask) => {
      if (larkTaskAgentGuid(item.event.messageId) || isBotSenderType(item.event.senderType) || item.event.messageType !== 'text' || item.event.parentId) return false;
      const parsed = await parsePrompt(item.event, this.state.botOpenId).catch(() => undefined);
      return Boolean(parsed && !parsed.resources.length && parsed.prompt.trim() && !parseSlashCommand(parsed.prompt));
    };
    if (!await plain(task) || !await plain(previous)) return;
    if ((await this.state.runtime.getTasks(sessionId)).filter(item => item.status === 'queued').at(-1)?.id !== previous.runtimeTaskId) return;
    const merged = `${previous.prompt}\n\n${task.prompt}`;
    // 顺序：先把合并后的原文连同合并意图写进这条消息的入站记录，再在前一条的入站记录上写明并入了这条，
    // 然后取消前一条，最后改前一条的卡。中途进程退出时，重启恢复这条之前先按合并意图收口（resumeMergedInbox）：
    // 前一条还在排队就取消它、按合并原文执行；已被这次合并取消也按合并原文；其余情况只执行这条自己的原文。
    const original = task.inbox?.request;
    const restore = async () => {
      if (task.inbox && original) await this.parts.core.inbox.update(task.inbox, { request: original, mergeFrom: undefined }).catch(error => this.state.log.warn({ error, taskId: task.id }, '入站记录未能恢复原文'));
    };
    if (task.inbox && original) {
      try {
        await this.parts.core.inbox.update(task.inbox, { request: { ...original, prompt: merged },
          mergeFrom: { messageId: previous.id, sessionId, taskId: previous.runtimeTaskId, ownPrompt: task.prompt } });
      } catch (error) { this.state.log.warn({ error, taskId: task.id }, '合并前写入入站记录失败，不合并'); return; }
      if (!await this.markMergedInto(task.config.appId, previous.id, task.id, previous.inbox) || await this.withdrawnBeforeMerge(task.inbox, previous.id)) { await restore(); return; }
    }
    // 没合并成：入站记录恢复成这条自己的原文。
    if (!await this.absorbQueuedTask(previous, mergedCardNote, '已并入下一条', task.event.senderOpenId)) { await restore(); return; }
    task.prompt = merged;
    this.state.log.info({ taskId: task.id, mergedTaskId: previous.id }, '同一发起人连发的排队消息已合并');
  }

  /** 前一条在标记合并之前就撤回了：它的内容不能并进来。标记之后才撤回的会同时登记到 into 名下，由整轮不执行收口。 */
  private async withdrawnBeforeMerge(into: LarkInboxRecord, previousId: string) {
    const { inbox } = this.parts.core;
    const previous = await inbox.lookup(into.appId, previousId);
    return Boolean(previous && await inbox.withdrawnAt(previous) && !await inbox.withdrawnAt(into));
  }

  /** 取消前一条之前，在它的入站记录上写明并进了哪条消息。读不到或写不上时返回 false，调用方不合并。 */
  private async markMergedInto(appId: string, messageId: string, into: string, record?: LarkInboxRecord) {
    const raw = record ? undefined : await this.state.workflowOptions.store.get(`lark.inbox.${appId}.${messageId}`);
    const current = record ?? (raw ? JSON.parse(raw) as LarkInboxRecord : undefined);
    if (!current) return false;
    if (current.mergedInto === into) return true;
    return this.parts.core.inbox.update(current, { mergedInto: into }).then(() => true, error => {
      this.state.log.warn({ error, messageId, into }, '前一条的入站记录未能标记合并，不合并'); return false;
    });
  }

  /**
   * 从入站记录恢复一条并入过前一条的消息（重启恢复、首卡重试）：派发前先把合并意图收口，返回这次该执行的原文。
   * 恢复路径不再走合并，两条又各有自己的幂等键；不在这里收口，前一条的内容会执行两次。
   * - 前一条还在排队：先标记、再取消它，按合并后的原文执行。
   * - 前一条已被这次合并取消（它的入站记录写着并入了这条）：按合并后的原文执行。
   * - 其余情况（已开始、已完成、被别的原因取消、找不到，或取消没成功）：这条恢复成自己的原文执行。
   * 读取失败不等于「确定不是」：保留 received/mergeFrom 与全文并返回 undefined，本次不派发；
   * 后续对账读清状态后再决定，既不重发可能已执行的前文，也不丢确实被合并取消的前文。
   */
  async resumeMergedInbox(inbox: LarkInboxRecord): Promise<string | undefined> {
    const intent = inbox.mergeFrom!;
    const request = inbox.request!;
    let merged: boolean;
    try {
      if (!this.state.runtime.getTask && !this.state.runtime.getTasks) return request.prompt;
      const previous = await readLarkRuntimeTask(this.state.runtime, intent.sessionId, intent.taskId);
      if (previous?.status === 'queued') {
        const live = [...this.state.tasks.values()].find(item => item.runtimeTaskId === intent.taskId && item.state === 'queued');
        merged = await this.markMergedInto(inbox.appId, intent.messageId, inbox.event.messageId, live?.inbox) && !await this.withdrawnBeforeMerge(inbox, intent.messageId) && (live
          ? await this.absorbQueuedTask(live, mergedCardNote, '已并入下一条', inbox.event.senderOpenId)
          : Boolean(this.state.runtime.cancelQueued) && await this.state.runtime.cancelQueued!(intent.sessionId, intent.taskId, inbox.event.senderOpenId).then(() => true, error => {
            this.state.log.info({ error, runtimeTaskId: intent.taskId }, '恢复合并时前一条未能取消，这条按自己的原文执行'); return false;
          }));
      } else if (previous?.status === 'cancelled') {
        const raw = await this.state.workflowOptions.store.get(`lark.inbox.${inbox.appId}.${intent.messageId}`);
        merged = Boolean(raw && (JSON.parse(raw) as LarkInboxRecord).mergedInto === inbox.event.messageId) && !await this.withdrawnBeforeMerge(inbox, intent.messageId);
      } else merged = false;
    } catch (error) {
      this.state.log.warn({ error, messageId: inbox.event.messageId }, '恢复合并时读取前一条的状态失败，保留合并意图并等待下次核验');
      return undefined;
    }
    if (merged) return request.prompt;
    await this.parts.core.inbox.update(inbox, { request: { ...request, prompt: intent.ownPrompt }, mergeFrom: undefined })
      .catch(error => this.state.log.warn({ error, messageId: inbox.event.messageId }, '入站记录未能恢复成自己的原文'));
    return intent.ownPrompt;
  }
}
