import type { CoordinatorState } from './state.js';
import { readLarkRuntimeTask } from '../listener/runtime.js';
import { larkCommandCapabilities } from '../commands/commands.js';
import { OnlineProcessCard } from '../cards/online-process-card.js';
import { describeLarkTaskRecovery, larkSteeringUnknownNote } from './task-recovery.js';
import type { TaskRecord } from '@dutydeck/shared';
import { RuntimeError } from '@dutydeck/shared';
import { isBotSenderType } from '../../bots/card-mentions.js';
import { larkPermissionMode, type StoredLarkConfig } from '../../bots/config.js';
import { eventsForRuntimeTask, steeringOutcomeText, type SteeringPermissionStatus } from '../cards/task-events.js';
import { type LarkCardElement } from '../cards/renderer-errors.js';
import { larkCommandEcho, parseSlashCommand } from '../commands/commands.js';
import { escapeLarkPromptEcho } from './queue-summary.js';
import { type LarkInboxRecord } from '../inbox/task-inbox.js';
import { parsePrompt } from '../session/resolver.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { LarkTask } from './coordinator.js';
import { type LarkInteraction } from '../workflow/types.js';
import type { LarkCardCapabilities } from '../../bots/card/card-actions.js';
import { withoutLeadingBotMention } from './core.js';
import type { DispatchDependencies } from './dispatch.js';
import type { LarkCoordinatorDispatch } from './dispatch.js';

/** 去掉首尾空白与标点：「先停一下！」「可以。」这类短句按字面判断，不看标点。 */
const trimPunctuation = (text: string) => text.replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, '');
/** 叫停类的话：排队卡把「中断当前这一轮，先做这条」排到最前。只调按钮顺序，不自动中断。 */
const isStopRequest = (text: string) => /^(?:停|先停|停下|别做了|算了|不用了|stop)/i.test(trimPunctuation(text));

/** 一句短确认（「可以」「好的，继续」）：审批已经按按钮批准时，它不必再单独执行一轮。 */
const isShortConfirmation = (text: string) => /^(?:可以|同意|好的|好|行|确认|批准|继续|ok|yes)(?:[\s\p{P}]*继续)?$/iu.test(trimPunctuation(text));

/** 排在这条前面的排队项数（runtime.getTasks 按收到顺序，与 /queue 编号同源）；列表里找不到这条时不作数。 */
export const queuedAheadOf = (tasks: TaskRecord[], taskId?: string) => {
  const index = tasks.findIndex(item => item.id === taskId);
  return index < 0 ? undefined : tasks.slice(0, index).filter(item => item.status === 'queued').length;
};

/** 被并入下一条的排队卡原位改成的说明。 */
const mergedCardNote = '**已并入下一条**\n\n这条内容会和你紧接着发的消息一起执行，进度见新的任务卡。';

/** 排队卡上那条审批的摘要：取审批记录里的命令行，没有就取标题。记录生成时已按审批卡的规则脱敏。 */
const approvalSummary = (record: LarkInteraction) => {
  const lines = record.question.split('\n');
  const command = lines.find(line => line.startsWith('命令（已脱敏）：'))?.slice('命令（已脱敏）：'.length);
  return escapeLarkPromptEcho(larkCommandEcho(command || lines[0], 120));
};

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
   * mode：steer 先试插话、送不进去再提到队首；inject 只试插话；promote 只提到队首并中断正在执行的那一轮。
   * 返回按真实结果写的说明，不预告成功；插话送达时一并返回插话结果。
   */
  async steerQueuedTurn(config: StoredLarkConfig, event: LarkMessageEvent, sessionId: string, target: { id: string; status: string }, mode: 'steer' | 'inject' | 'promote', expectedTarget?: { taskId: string; attemptId?: string }): Promise<{ steered?: string; note: string }> {
    // 前面真的有东西才谈得上插队：只有自己一条时 steerQueued 无事可做，
    // 调了它再把异常写成「提升失败」，会把一个本来正常的情形说成出了问题。
    const tasks = this.state.runtime.getTasks ? await this.state.runtime.getTasks(sessionId).catch(() => []) : [];
    if (this.state.runtime.isRiskContinuation?.(sessionId) || tasks.some(item => item.status === 'running' && item.executionContext?.riskPolicy?.approvalRequestId)) return { note: '管理员批准的本次请求正在执行，消息已按普通顺序排队。' };
    const unknownNote = `插话投递结果未知。${larkSteeringUnknownNote}`;
    if (target.status === 'reconcile_required' || tasks.find(item => item.id === target.id)?.status === 'reconcile_required') return { note: unknownNote };
    const ahead = tasks.filter(item => item.id !== target.id && (item.status === 'queued' || item.status === 'running'));
    // 派发要花上几秒（附件、建会话），期间正在执行的可能已经换成别人的任务：
    // 插话与提升都会改变那一轮，真正动手前重新过一次中断门，命令层那次检查不能替这一刻背书。
    // 这道门要查通讯录（isMember 会真打飞书接口），抛异常不能连累这条任务：
    // runtime 已经接收它、还会照跑，把它打成 failed 就是发一张与事实相反的终态卡。
    // 插话与提升本身 fail closed：判不了就都不做。提升带中断（promoteQueued 的 interrupt），所以要过与 /cancel 同一道中断门。
    const allowed = target.status === 'queued' && ahead.length > 0
      && await this.calls.currentTurnInterruptDenial(config, event, sessionId).then(denial => !denial, () => false);
    const running = ahead.find(item => item.status === 'running');
    // 派发到插话之间这几秒，这条可能已经自己开跑或被取消：按它此刻的状态写，不说成插话或提升失败。
    const movedNote = async () => {
      const status = (await readLarkRuntimeTask(this.state.runtime, sessionId, target.id).catch(() => undefined))?.status;
      return !status || status === 'queued' ? undefined
        : status === 'reconcile_required' ? unknownNote : status === 'cancelled' ? '这条内容在插话之前已被取消。' : status === 'running' ? '这条内容在插话之前已经开始执行，按普通的一轮处理，没有插话。' : '这条内容已不在队列中，请通过 `/status` 核对最新执行记录。';
    };
    const steering = mode !== 'promote' && allowed && running && this.state.runtime.injectQueued
      ? await (expectedTarget ? this.state.runtime.injectQueued(sessionId, target.id, event.senderOpenId, undefined, expectedTarget)
        : this.state.runtime.injectQueued(sessionId, target.id, event.senderOpenId)).catch(async error => {
        if (error instanceof RuntimeError && error.code === 'QUEUED_TASK_NOT_FOUND') return { outcome: 'moved' };
        this.state.log.warn({ error, runtimeTaskId: target.id }, '插话请求未返回成功结果，核对任务状态');
        const task = await readLarkRuntimeTask(this.state.runtime, sessionId, target.id).catch(() => undefined);
        return { outcome: 'failed', task };
      })
      : undefined;
    if (steering && 'task' in steering && (steering.task?.status === 'reconcile_required' || steering.outcome === 'failed' && !steering.task)) return { note: unknownNote };
    // 没过中断门时没有尝试插话，原因由下面的门分支写。
    const steeringTarget = steering && 'target' in steering
      ? steering.target as { taskId: string; attemptId: string } | undefined : undefined;
    const permissionStatus: SteeringPermissionStatus = steering?.outcome === 'injected'
      ? await this.steeringPermissionStatus(sessionId, steeringTarget, running)
      : 'confirmed-none';
    const reason = steering ? steeringOutcomeText(steering.outcome, permissionStatus)
      : mode === 'promote' ? '' : !this.state.runtime.injectQueued ? '当前 Agent 不支持插话。' : !running ? '当前没有正在执行的一轮可以插话。' : '';
    if (steering?.outcome === 'injected' || steering?.outcome === 'startedNewTurn') return { steered: steering.outcome, note: reason };
    if (steering?.outcome === 'failed' && 'task' in steering && steering.task?.status !== 'queued') return { note: '插话请求未确认，这条内容已不在队列中，请通过 `/status` 核对最新执行记录。' };
    if (steering?.outcome === 'moved') return { note: await movedNote() ?? '插话前任务状态已变化，请通过 `/status` 核对最新执行记录。' };
    const idle = target.status !== 'queued' || !ahead.length;
    if (mode === 'inject') {
      return { note: idle ? `${reason}此刻没有别的任务排在前面，这条内容会直接按顺序执行。`
        : !allowed && running ? '无法确认你有权中断正在执行的那一轮：这条内容按正常顺序排队。' : `${reason}这条内容按正常顺序排队。` };
    }
    // 「也」只在先试过插话时才说得通。
    const also = mode === 'steer' ? '也' : '';
    return { note: idle
      ? `${reason}此刻没有别的任务排在前面，这条内容会直接按顺序执行。`
      : !this.state.runtime.steerQueued
        ? `${reason}运行时${also}无法调整队列顺序：这条内容按正常顺序排队。`
        : !allowed
          ? `${reason}无法确认你有权中断正在执行的那一轮：这条内容按正常顺序排队。`
          : await this.state.runtime.steerQueued(sessionId, target.id, event.senderOpenId)
            .then(() => `${reason}已把这条内容提到队首，当前正在执行的那一轮会被中断。`)
            .catch(async error => {
              this.state.log.warn({ error, runtimeTaskId: target.id }, '提升队首失败，任务按原顺序排队');
              return await movedNote() ?? `${reason}提升队首${also}失败了：这条内容按正常顺序排队。`;
            }) };
  }

  /**
   * 排队卡上跟「正在执行的那一轮」有关的部分，首张排队卡与之后的重绘共用。
   * - 那一轮停在审批上、且这条是那一轮的发起人发的：正文写明文字回复不算批准，卡上给「允许本次」「拒绝」。
   * - 否则紧排在那一轮后面（前面没有别的排队项）：给「中断当前这一轮，先做这条」，Agent 支持插话时再给「插进当前这一轮」。
   * 排队受阻或服务升级排空时两样都不给：插队或批准都不会让它更早开始。那一轮可能卡住时不给「插进当前这一轮」，按钮位让给「在新会话中执行」。
   */
  async queuedTurnOptions(task: LarkTask, recovery: { blocked: boolean; stalled?: boolean; label: string }, tasks: TaskRecord[] | undefined, queuedAhead: number | undefined) {
    // 派发与重绘之间这条可能已经自己开跑：它不再排队时没有「前一轮」可言。
    const queued = tasks?.find(item => item.id === task.runtimeTaskId)?.status === 'queued';
    const running = tasks?.find(item => item.status === 'running' && item.id !== task.runtimeTaskId);
    let approval: { record: LarkInteraction; markdown: string } | undefined;
    let capabilities: Partial<LarkCardCapabilities> = {};
    if (queued && running && task.sessionId && !recovery.blocked && !this.state.runtime.isQueueHeld?.()) {
      const record = (await this.parts.intake.approvalBlock(task.config.appId, task.sessionId))?.record;
      if (record?.taskId === running.id && record.event.senderOpenId && record.event.senderOpenId === task.event.senderOpenId) {
        approval = { record, markdown: `**${recovery.label}**\n\n上面的操作还在等你确认：${approvalSummary(record)}。文字回复不算批准。` };
      } else if (!queuedAhead && larkCommandCapabilities(this.state.runtime).steerQueued) {
        capabilities = { canSteerPromote: true, ...(larkCommandCapabilities(this.state.runtime).injectQueued && !recovery.stalled ? { canSteerInject: true } : {}),
          ...(isStopRequest(withoutLeadingBotMention(task.prompt, task.config.name)) ? { steerFirst: true } : {}) };
      }
    }
    task.queuedApproval = approval?.record.id;
    // 这两个审批按钮不在原审批卡上：登记成任务导航卡，回调才按 /tasks 行内审批的路径受理，鉴权与一次性决议照旧。
    if (approval && task.cardMessageId) await this.saveTaskDashboardOrigin(task.config, { messageId: task.cardMessageId }, task.event);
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
    if (task.state !== 'queued' || !task.sessionId || !task.runtimeTaskId || !this.state.runtime.getTasks) return {};
    const tasks = await this.state.runtime.getTasks(task.sessionId);
    const queuedAhead = queuedAheadOf(tasks, task.runtimeTaskId);
    const recovery = await describeLarkTaskRecovery(this.state.runtime, task.sessionId, task.runtimeTaskId, 'queued', queuedAhead);
    return (await this.queuedTurnOptions(task, recovery, tasks, queuedAhead)).capabilities;
  }

  /**
   * 排队卡上「允许本次」「拒绝」的回调，submit 提交审批决议。
   * 关联哪条排队任务只认服务端：这张卡对应的那条任务；callback 里带的任务 id 与轮次只用来核对。
   * 这条任务不在这张卡上、不是操作人自己发的、或不在这条审批所属的会话里，就只处理审批，不动任何排队任务。
   * 批准、且这条排队只是一句确认（「可以」「好的，继续」）时，先取消它再提交决议：先放行的话 Agent 可能很快做完，
   * 确认词已经开跑就来不及取消。取消前按 respond 同一道授权与状态判断确认这次批准会被受理，判不了就不取消。
   * 其余情况在审批成功后把排队卡重绘成当前的样子，审批说明随之撤下。
   */
  async respondFromQueuedCard(claim: { taskId: unknown; turn: unknown }, approval: Record<string, unknown>, operatorOpenId: string | undefined,
    cardMessageId: string | undefined, submit: () => Promise<{ type: string; content: string }>): Promise<{ type: string; content: string }> {
    const task = cardMessageId ? [...this.state.tasks.values()].find(item => item.cardMessageId === cardMessageId) : undefined;
    const requestId = task ? String(approval.request_id ?? '') : '';
    const record = task ? await this.parts.core.workflows.get(task.config.appId, requestId) : undefined;
    if (!task || !record || record.id !== requestId || !operatorOpenId || claim.taskId !== task.id || String(claim.turn ?? '') !== String(task.turn) || task.state !== 'queued'
      || task.event.senderOpenId !== operatorOpenId || !task.sessionId || task.sessionId !== record.sessionId) return submit();
    const confirmation = approval.dutydeck_workflow === 'approve' && isShortConfirmation(withoutLeadingBotMention(task.prompt, task.config.name))
      && record.kind === 'permission' && record.state === 'pending' && String(approval.generation ?? '') === record.boot
      && await this.parts.core.authorizeInteraction(record, operatorOpenId, 'high_risk.execute').catch(() => false)
      && await this.cancelQueuedInPlace(task, operatorOpenId);
    const result = await submit();
    if (confirmation) {
      const approved = result.type === 'success';
      void this.rewriteAbsorbedCard(task, approved ? '**已按按钮批准，这条确认消息不再单独执行。**' : '**审批没有成功，这条确认消息已取消，请重新点按钮或重新发送。**',
        approved ? '已按按钮批准' : '审批没有成功');
    } else if (result.type === 'success') void task.requestUpdate?.('queued').catch(() => undefined);
    return result;
  }

  /** 排队卡上的审批说明与按钮。按钮值与审批卡同形，另带这条排队任务，批准后据此决定这条还要不要单独执行。 */
  queuedApprovalElements(task: LarkTask, record: LarkInteraction, content: string): LarkCardElement[] {
    const button = (action: 'approve' | 'reject', label: string) => ({
      tag: 'button', element_id: `queued_${action}`, type: action === 'approve' ? 'primary' : 'default', text: { tag: 'plain_text', content: label },
      behaviors: [{ type: 'callback', value: { dutydeck_workflow: action, request_id: record.id, generation: record.boot, dutydeck_queued_task: task.id, queued_turn: String(task.turn) } }]
    });
    return [{ tag: 'markdown', element_id: 'queued_approval', content },
      { tag: 'column_set', element_id: 'queued_approval_actions', flex_mode: 'flow', horizontal_spacing: '4px', margin: '0px',
        columns: [button('approve', '允许本次'), button('reject', '拒绝')].map(item => ({ tag: 'column', width: 'auto', vertical_align: 'center', elements: [item] })) }];
  }

  /**
   * 取消一条还在排队的任务，把它的卡原位改成一句说明（已并入下一条、已按按钮批准）。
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

  /** absorbQueuedTask 的后半：把已取消的排队卡原位改成一句说明，并记下映射。 */
  private async rewriteAbsorbedCard(task: LarkTask, markdown: string, statusLabel: string) {
    if (!task.sessionId) return;
    const turn = task.turn;
    if (task.cardMessageId) {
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
      || previous.redispatch || previous.epoch !== task.epoch || !task.event.senderOpenId || previous.event.senderOpenId !== task.event.senderOpenId
      || task.group.sessionId !== sessionId || task.group.retiredSessionIds?.has(sessionId) || task.launchOptions || task.redispatch
      || !this.state.runtime.getTasks || !this.state.runtime.cancelQueued) return;
    // 两条都得是人发的普通文字：命令、附件和机器人消息各自成一轮。
    // 只认纯文本且不是引用：引用、富文本和合并转发带的材料不在 prompt 原文里，并过去就丢了。
    const plain = async (item: LarkTask) => {
      if (isBotSenderType(item.event.senderType) || item.event.messageType !== 'text' || item.event.parentId) return false;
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
      if (!await this.markMergedInto(task.config.appId, previous.id, task.id, previous.inbox)) { await restore(); return; }
    }
    // 没合并成：入站记录恢复成这条自己的原文。
    if (!await this.absorbQueuedTask(previous, mergedCardNote, '已并入下一条', task.event.senderOpenId)) { await restore(); return; }
    task.prompt = merged;
    this.state.log.info({ taskId: task.id, mergedTaskId: previous.id }, '同一发起人连发的排队消息已合并');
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
        merged = await this.markMergedInto(inbox.appId, intent.messageId, inbox.event.messageId, live?.inbox) && (live
          ? await this.absorbQueuedTask(live, mergedCardNote, '已并入下一条', inbox.event.senderOpenId)
          : Boolean(this.state.runtime.cancelQueued) && await this.state.runtime.cancelQueued!(intent.sessionId, intent.taskId, inbox.event.senderOpenId).then(() => true, error => {
            this.state.log.info({ error, runtimeTaskId: intent.taskId }, '恢复合并时前一条未能取消，这条按自己的原文执行'); return false;
          }));
      } else if (previous?.status === 'cancelled') {
        const raw = await this.state.workflowOptions.store.get(`lark.inbox.${inbox.appId}.${intent.messageId}`);
        merged = Boolean(raw && (JSON.parse(raw) as LarkInboxRecord).mergedInto === inbox.event.messageId);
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
