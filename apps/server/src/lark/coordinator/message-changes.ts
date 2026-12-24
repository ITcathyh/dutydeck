import type { TaskRecord } from '@dutydeck/shared';
import type { StoredLarkConfig } from '../../bots/config.js';
import { ACT_CONFIRM_KIND } from '../participation/confirmations.js';
import { withLarkContextReadTimeout } from '../agent-tools/context-read-timeout.js';
import { startedByAnother, type LarkInboxRecord } from '../inbox/task-inbox.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { readLarkRuntimeTask } from '../listener/runtime.js';
import type { LarkTask } from './coordinator.js';
import { larkCardChannel } from './core.js';
import type { IntakeDependencies } from './inbound.js';
import { parseOptionalCardTask } from './persisted-card-task.js';
import type { CoordinatorState } from './state.js';
import { larkMergedRecalledCardNote, larkRecalledBeforeRun, larkRecalledCardNote } from './turn-request.js';

export const larkReactionTaskKind = (appId: string) => `reaction_task.${appId}`;

const recalledRunningNote = '原消息已撤回。任务已经开始，仍在执行；想停下可以点「中断」，或在这里回复「停」。';
const recalledSteerNote = '有一条插话的原消息已撤回，但内容已经送进这一轮，收不回来；想停下可以点「中断」，或在这里回复「停」。';
const recalledMergedNote = '并入这一轮的一条原消息已撤回，但任务已经开始，仍在执行；想停下可以点「中断」，或在这里回复「停」。';
const editedNote = '原消息已修改，但修改没有生效。仍按修改前的内容执行，需要按新内容执行请另发一条。';

const ended = new Set(['completed', 'failed', 'interrupted', 'cancelled']);

/**
 * 原消息在请求执行前后被撤回或修改。
 *
 * 撤回：登记和「禁止开始」标记同一次落库，执行账本每次取下一条任务时都检查这个标记，所以登记之后不会再开始；
 * 这里只负责收口——停下还在准备的、改卡片。和别的消息合并成一轮的，整轮不执行。已经开始的不中断。
 * 修改：一律按原内容执行，只在卡上说明没有生效。
 */
export class LarkMessageChanges {
  constructor(private readonly state: CoordinatorState, private readonly parts: IntakeDependencies, private readonly calls: {
    enqueueInbound(chatId: string, operation: () => Promise<void>): Promise<void>;
    /** 首卡没送达、正在等待重试的请求：撤销重试并返回 true。 */
    takeUndelivered(id: string): boolean;
  }) {}

  private get inbox() { return this.parts.core.inbox; }

  /** 这条消息的请求。同事的建议「单独执行」时另有编号，原消息是它的锚点。 */
  private taskOf(messageId: string): LarkTask | undefined {
    return this.state.tasks.get(messageId)
      ?? [...this.state.tasks.values()].find(task => task.inbox?.suggestion?.run && task.event.replyMessageId === messageId);
  }

  /** 还没开始执行：在准备、正在提交，或已受理但还在排队。换会话重试中的一轮已经执行过，不算。 */
  private unstarted(task: LarkTask) {
    return task.state === 'queued' && !task.launcherRecoveryPending && !task.quotaSwitch && !task.fallbackAttempted;
  }

  /** 这条消息的请求还没开始：去掉 @、私聊里没 @ 的修改也要听，才能说明没有生效。 */
  async awaitsEdit(messageId: string, appId: string): Promise<boolean> {
    const task = this.taskOf(messageId);
    if (task) return Boolean(this.unstarted(task) || task.inbox?.mergedInto);
    return ['unrouted', 'received'].includes((await this.inbox.lookup(appId, messageId))?.state ?? '');
  }

  /** 受理途中的检查点：撤回事件可能先于消息到达，也可能落在处理途中。别人确认后发起的不算。 */
  isRecalled(event: LarkMessageEvent, record?: LarkInboxRecord) {
    if (record && startedByAnother(record)) return false;
    return Boolean(record?.recalledAt) || this.state.recalledMessages.has(event.messageId)
      || Boolean(record?.suggestion?.run && event.replyMessageId && this.state.recalledMessages.has(event.replyMessageId));
  }

  async recalled({ messageId, chatId }: { messageId: string; chatId?: string }, config: StoredLarkConfig) {
    this.state.recalledMessages.add(messageId);
    if (this.state.recalledMessages.size > 5_000) this.state.recalledMessages.delete(this.state.recalledMessages.values().next().value!);
    try { this.state.workflowOptions.teamMemory?.memory.recall(config.appId, messageId); }
    catch (error) { this.state.log.error({ error, messageId }, '从团队记忆删除已撤回的原话失败'); }
    const task = this.taskOf(messageId);
    const own = task?.id === messageId ? task : undefined;
    if (own && !(own.inbox && startedByAnother(own.inbox))) this.withdraw(own);
    // 落库之后才应答平台：从这里起账本不会再开始它。其余在后台按群串行收口。
    const liveTurn = (id: string) => this.state.tasks.get(id)?.turn;
    const record = await this.inbox.recall(config.appId, messageId, liveTurn);
    const carrier = record && await this.inbox.carrierOf(record);
    const carrying = carrier && carrier !== record && this.state.tasks.get(carrier.event.messageId);
    if (carrying && await this.inbox.withdrawnAt(carrier)) this.withdraw(carrying);
    // 同事的话由他自己点「单独执行」时，那条请求也是他的；别人采纳的不受影响。
    const separate = task && !own && record?.event.senderOpenId && task.event.senderOpenId === record.event.senderOpenId ? task : undefined;
    if (separate) { this.withdraw(separate); await this.inbox.recall(config.appId, separate.id, liveTurn); }
    const chat = record?.event.chatId ?? chatId;
    if (!chat) return;
    void this.calls.enqueueInbound(chat, async () => {
      if (this.state.stopped) return;
      await this.state.workflowOptions.participation?.confirmations?.withdrawSource({ appId: config.appId, chatId: chat }, messageId,
        [ACT_CONFIRM_KIND, larkReactionTaskKind(config.appId)], '原消息已撤回，没有开始处理。');
      if (!record) return;
      if (record.suggestion && !record.suggestion.run) await this.parts.reconcile.suggestions.recalled(config, messageId);
      await this.settle(separate?.id ?? messageId, config);
    }).catch(error => this.state.log.error({ error, messageId }, '处理飞书消息撤回失败'));
  }

  /** 与派发前置 submissionStarted 在同一同步段内互斥：还没提交的停在下一个检查点；已提交的由账本拦住，这里只记下该怎么收口。 */
  private withdraw(task: LarkTask) {
    if (this.parts.runner.preparingTurn(task)) {
      task.cancelRequested = true;
      // 自动换会话途中的取消由换会话流程收口，与 /cancel 相同。
      if (!task.launcherRecoveryPending && !task.quotaSwitch) task.withdrawn = true;
      task.contextReadAbort?.abort(new DOMException('Lark message was recalled', 'AbortError'));
    } else if (this.unstarted(task) || task.state === 'reconcile_required') {
      task.withdrawn = true;
      // 重启前没建过会话的确定没有提交过；建过的等派发核对账本后再决定。
      if (task.recovered && !task.runtimeTaskId && !task.submissionStarted && !task.inbox?.sessionId) task.cancelRequested = true;
    }
  }

  /** 这一轮的派发还没收尾，说不准会停在哪一步：等它收尾再处理，不占着这个群的接收队列。 */
  private deferred(task: LarkTask | undefined, retry: () => Promise<unknown>) {
    if (!task?.run) return false;
    void task.run.then(() => this.calls.enqueueInbound(task.event.chatId, async () => { if (!this.state.stopped) await retry(); }))
      .catch(error => this.state.log.error({ error, taskId: task.id }, '原消息变化的后续处理失败'));
    return true;
  }

  private async turnTask(record: LarkInboxRecord): Promise<TaskRecord | undefined> {
    return record.sessionId && record.taskId ? readLarkRuntimeTask(this.state.runtime, record.sessionId, record.taskId) : undefined;
  }

  /** 排队中的撤回任务被账本取消时，派发侧由此回来收口。 */
  settleLater(task: LarkTask) {
    void this.calls.enqueueInbound(task.event.chatId, async () => { if (!this.state.stopped) await this.settle(task.id, task.config); })
      .catch(error => this.state.log.error({ error, taskId: task.id }, '撤回的请求收口失败'));
  }

  /** 撤回登记之后，给此刻承载这条内容的那一轮收口；重复执行没有第二次动作。 */
  private async settle(id: string, config: StoredLarkConfig): Promise<void> {
    const record = await this.inbox.lookup(config.appId, id);
    if (!record) return;
    const carrier = await this.inbox.carrierOf(record), carrierId = carrier.event.messageId;
    const withdrawnAt = await this.inbox.withdrawnAt(carrier);
    // 由别人发起的、撤回之后又重新执行的，都没有这个标记。
    if (!withdrawnAt) return;
    const task = this.state.tasks.get(carrierId);
    if (task && this.calls.takeUndelivered(carrierId)) {
      task.state = 'cancelled';
      await this.inbox.update(task.inbox!, { state: 'failed', reason: 'message_recalled', error: larkRecalledBeforeRun });
    } else if (this.deferred(task, () => this.settle(id, config))) return;
    if (await this.stopped(config, carrierId, task, withdrawnAt)) return this.closeMerged(config, carrier);
    if (!task) return;
    // 插话还没有结果的可能退回排队，由账本在轮到它时取消，那时仍按撤回收口。
    if (task.state === 'running' || ended.has(task.state)) task.withdrawn = undefined;
    await this.noteRunning(task, carrierId === id ? recalledRunningNote : recalledMergedNote);
    if (task.steeredInto) await this.noteRunning([...this.state.tasks.values()].find(item => item.runtimeTaskId === task.steeredInto), recalledSteerNote);
  }

  /** 这一轮确实没有执行，并且卡片已经收口。 */
  private async stopped(config: StoredLarkConfig, id: string, task: LarkTask | undefined, withdrawnAt: string): Promise<boolean> {
    const record = (await this.inbox.lookup(config.appId, id))!;
    if (record.reason === 'message_recalled') return true;
    let current = await this.turnTask(record);
    if (current?.status === 'queued') {
      await this.state.runtime.cancelQueued?.(record.sessionId!, current.id, record.event.senderOpenId)
        .catch(error => this.state.log.info({ error, taskId: id }, '撤回的请求没能立即取消，由执行账本在轮到它时取消'));
      current = await this.turnTask(record);
    }
    // 撤回之前就取消、已经按取消收口的不再打扰。
    if (current?.status !== 'cancelled' || !task?.withdrawn && current.updatedAt < withdrawnAt) return false;
    const shown = task ?? await this.shownTask(config, record);
    if (shown && shown.finalDeliveryState !== 'delivered') await this.parts.runner.closeWithdrawnTurn(shown, record);
    await this.markStopped(record);
    return true;
  }

  /** 并进这一轮的几条也没有执行：它们的卡还写着「已并入下一条」，改成说明。 */
  private async closeMerged(config: StoredLarkConfig, carrier: LarkInboxRecord) {
    for (let item = await this.predecessorOf(carrier); item; item = await this.predecessorOf(item)) {
      if (item.reason === 'message_recalled' || (await this.turnTask(item))?.status !== 'cancelled') continue;
      const task = this.state.tasks.get(item.event.messageId) ?? await this.shownTask(config, item);
      const [note, label] = item.recalledAt ? [larkRecalledCardNote, '已撤回'] : [larkMergedRecalledCardNote, '没有执行'];
      if (task) await this.parts.runner.rewriteAbsorbedCard(task, note, label);
      await this.markStopped(item);
    }
  }

  private markStopped({ appId, event: { messageId } }: LarkInboxRecord) {
    return this.inbox.revise(appId, messageId, latest => ({ ...latest, reason: 'message_recalled', disposition: { schemaVersion: 1, reason: 'message_recalled' } }));
  }

  /** 内存里没有这一轮（重启前就停下了）：按卡片映射重建，只用来改卡。 */
  private async shownTask(config: StoredLarkConfig, record: LarkInboxRecord) {
    const mapping = await this.state.cardMappings.get(larkCardChannel(config.appId), record.event.messageId);
    const saved = parseOptionalCardTask(mapping?.extra);
    return mapping && saved && saved.runtime_task_id === record.taskId ? this.parts.cards.restoredCardTask(config, mapping, saved) : undefined;
  }

  private async predecessorOf(record: LarkInboxRecord) {
    const previous = record.mergeFrom && await this.inbox.lookup(record.appId, record.mergeFrom.messageId);
    return previous?.mergedInto === record.event.messageId ? previous : undefined;
  }

  private async noteRunning(task: LarkTask | undefined, note: string) {
    if (!task || ended.has(task.state) || task.recallNote === note) return;
    task.recallNote = note;
    // 还没画成执行中的，由接下来的「执行中」那一帧带上。
    if (task.state === 'running') await task.requestUpdate?.('running').catch(error => this.state.log.warn({ error, taskId: task.id }, '撤回说明未能写进过程卡'));
  }

  /**
   * 原作者修改了消息：还没开始的保持原内容，在承载它的卡上说明；已经开始或结束的不处理。
   * 返回 false 表示这条消息还没有请求，由调用方按「编辑时补 @」处理。
   */
  async edited(event: LarkMessageEvent, config: StoredLarkConfig, mentioned: boolean): Promise<boolean> {
    const record = await this.inbox.lookup(config.appId, this.taskOf(event.messageId)?.id ?? event.messageId);
    // 收到了还没处理的（unrouted）：有 @ 的照常当成补 @，没 @ 的留下说明，成为任务时带上。
    if (!record || !['received', 'accepted', ...(mentioned ? [] : ['unrouted'])].includes(record.state)) return false;
    if (record.recalledAt || event.senderOpenId !== record.event.senderOpenId || event.chatId !== record.event.chatId) return true;
    const carrier = await this.inbox.carrierOf(record), id = carrier.event.messageId;
    const task = this.state.tasks.get(id);
    if (task ? !this.unstarted(task) : carrier.state === 'accepted' && (await this.turnTask(carrier))?.status !== 'queued') return true;
    await this.inbox.revise(config.appId, id, latest => ({ ...latest, changeNote: editedNote }));
    if (!task) return true;
    task.changeNote = editedNote;
    // 派发还没收尾的，首张排队卡可能已经发出：等它收尾再补上说明。
    const show = async () => {
      if (task.runtimeTaskId && this.unstarted(task)) await task.requestUpdate?.('queued').catch(error => this.state.log.warn({ error, taskId: task.id }, '修改没有生效的说明未能写进卡片'));
    };
    if (!this.deferred(task, show)) await show();
    return true;
  }

  /** 重启恢复，接回卡片之后：登记过的撤回接着收口；停机期间漏收的撤回，对还在排队的核对一次原消息。 */
  async recover(config: StoredLarkConfig, id: string) {
    const record = await this.inbox.lookup(config.appId, id);
    if (record?.recalledAt) return this.settle(id, config);
    const task = this.state.tasks.get(id);
    if (task && record && (await this.turnTask(record))?.status === 'queued') void this.recalledWhileDown(task).catch(error => this.state.log.warn({ error, messageId: id }, '重启后核对原消息失败'));
  }

  /**
   * 停机期间的撤回事件收不到。只对重启恢复、还没开始的请求核对一次原消息，并入它的几条也各核对一次；
   * 只有明确读到「已撤回」才不执行，读不到、没权限或超时都照常执行。
   */
  async recalledWhileDown(task: LarkTask) {
    const ids = [task.inbox?.suggestion?.run ? task.event.replyMessageId : task.id];
    for (let previous = task.inbox && await this.predecessorOf(task.inbox); previous; previous = await this.predecessorOf(previous)) ids.push(previous.event.messageId);
    await Promise.all(ids.map(async id => {
      if (!id?.startsWith('om_') || this.state.stopped || this.state.recalledMessages.has(id)) return;
      const message = await withLarkContextReadTimeout(signal => this.state.service.getMessage(id, signal), '核对原消息是否已撤回', 5_000)
        .catch(error => { this.state.log.info({ error, messageId: id }, '重启后没读到原消息，照常执行'); return undefined; });
      if (message?.messageId === id && message.deleted === true) await this.recalled({ messageId: id, chatId: task.event.chatId }, task.config);
    }));
  }
}
