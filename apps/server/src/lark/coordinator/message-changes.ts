import type { StoredLarkConfig } from '../../bots/config.js';
import { ACT_CONFIRM_KIND } from '../participation/confirmations.js';
import { withLarkContextReadTimeout } from '../agent-tools/context-read-timeout.js';
import { parseSlashCommand, resolveLarkCommand } from '../commands/commands.js';
import { resolveLarkPluginQuery } from '../commands/plugin-commands.js';
import { sideQuestionText } from '../inbox/side-question.js';
import type { LarkInboxRecord } from '../inbox/task-inbox.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { readLarkRuntimeTask } from '../listener/runtime.js';
import { parsePrompt } from '../session/resolver.js';
import { larkControlPhrase } from './chat-commands.js';
import type { LarkTask } from './coordinator.js';
import type { IntakeDependencies } from './inbound.js';
import type { CoordinatorState } from './state.js';
import { larkRecalledBeforeRun, larkRecalledCardNote } from './turn-request.js';

export const larkReactionTaskKind = (appId: string) => `reaction_task.${appId}`;

const recalledRunningNote = '原消息已撤回。任务已经开始，仍在执行；想停下可以点「中断」，或在这里回复「停」。';
const recalledSteerNote = '有一条插话的原消息已撤回，但内容已经送进这一轮，收不回来；想停下可以点「中断」，或在这里回复「停」。';
const recalledMergedNote = '并入这一轮的一条原消息已撤回，但任务已经开始，仍在执行；想停下可以点「中断」，或在这里回复「停」。';
const editedNote = '原消息已修改，按修改后的内容执行。';
const mergedRecalledNote = '并入这条的一条原消息已撤回，它的内容已去掉。';
const successorRecalledNote = '它并入的下一条消息已撤回，这条恢复单独执行。';
const keptNote = (reason: string) => `原消息已修改，但修改没有生效：${reason}。仍按修改前的内容执行。`;
const editNotRunCard = '**修改后的内容没有执行**\n\n这条请求没有再次通过执行前的检查，修改前和修改后的内容都没有执行。需要时请重新发送。';

const textTypes = ['text', 'post', 'rich_text'];
const ended = new Set(['completed', 'failed', 'interrupted', 'cancelled']);
type Parsed = Awaited<ReturnType<typeof parsePrompt>>;

/**
 * 原消息在请求执行前后被撤回或修改。
 *
 * 判断是不是「还没开始」只认两处：准备中看 submissionStarted（与派发同一同步段），排队中看账本能不能取消。
 * 已经开始的一律不中断、不改内容。换内容的做法是取消旧的一次、再按新内容受理一次并沿用原来的队列位置；
 * 先取消后受理，所以收到修改之后旧内容不会再执行。
 */
export class LarkMessageChanges {
  /** 正在把请求换成新内容的消息；换好（新的一轮已登记）后放行同一条消息的下一次变化。 */
  private readonly replacing = new Map<string, { done: Promise<void>; slot?: { start?: () => Promise<void> } }>();

  constructor(private readonly state: CoordinatorState, private readonly parts: IntakeDependencies, private readonly calls: {
    enqueueInbound(chatId: string, operation: () => Promise<void>): Promise<void>;
    /** 首卡没送达、正在等待重试的请求：撤销重试并返回 true。 */
    takeUndelivered(id: string): boolean;
    /** 按入站记录重新走一遍受理；瞬时失败会自己重试并返回 false。 */
    recoverInbound(record: LarkInboxRecord, config: StoredLarkConfig, retrying?: LarkTask): Promise<boolean>;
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

  awaitsEdit(messageId: string): boolean {
    const task = this.taskOf(messageId);
    return Boolean(task && (this.unstarted(task) || task.inbox?.mergedInto));
  }

  /** 受理途中的检查点：撤回事件可能先于消息到达，也可能落在处理途中。 */
  isRecalled(event: LarkMessageEvent, record?: LarkInboxRecord) {
    return Boolean(record?.recalledAt) || this.state.recalledMessages.has(event.messageId)
      || Boolean(record?.suggestion?.run && event.replyMessageId && this.state.recalledMessages.has(event.replyMessageId));
  }

  async recalled({ messageId, chatId }: { messageId: string; chatId?: string }, config: StoredLarkConfig) {
    this.state.recalledMessages.add(messageId);
    if (this.state.recalledMessages.size > 5_000) this.state.recalledMessages.delete(this.state.recalledMessages.values().next().value!);
    const task = this.taskOf(messageId);
    if (task) this.withdraw(task);
    // 落库之后才应答平台；其余在后台按群串行处理。
    const record = await this.markRecalled(config, messageId);
    if (task && task.id !== messageId) await this.markRecalled(config, task.id);
    const chat = record?.event.chatId ?? chatId;
    if (!chat) return;
    void this.calls.enqueueInbound(chat, async () => {
      if (this.state.stopped) return;
      await this.state.workflowOptions.participation?.confirmations?.withdrawSource({ appId: config.appId, chatId: chat }, messageId,
        [ACT_CONFIRM_KIND, larkReactionTaskKind(config.appId)], '原消息已撤回，没有开始处理。');
      if (!record) return;
      if (record.suggestion && !record.suggestion.run) await this.parts.reconcile.suggestions.recalled(config, messageId);
      await this.settleRecall(task?.id ?? messageId, config);
    }).catch(error => this.state.log.error({ error, messageId }, '处理飞书消息撤回失败'));
  }

  private markRecalled(config: StoredLarkConfig, id: string) {
    return this.inbox.revise(config.appId, id, latest => latest.recalledAt ? undefined : { ...latest, recalledAt: new Date().toISOString() });
  }

  /** 与派发前置 submissionStarted 在同一同步段内互斥：登记上的一定不会再提交。 */
  private withdraw(task: LarkTask) {
    if (this.parts.runner.preparingTurn(task)) {
      task.cancelRequested = true;
      // 自动换会话途中的取消由换会话流程收口，与 /cancel 相同。
      if (!task.launcherRecoveryPending && !task.quotaSwitch) task.withdrawn = 'recalled';
      task.contextReadAbort?.abort(new DOMException('Lark message was recalled', 'AbortError'));
    } else if (task.recovered && !task.runtimeTaskId && !task.submissionStarted) {
      // 重启前可能已经提交过：没建过会话的确定没有，其余等派发核对账本后再决定。
      task.withdrawn = 'recalled';
      if (!task.inbox?.sessionId) task.cancelRequested = true;
    }
  }

  /** 正在派发的一轮还说不准会不会提交：等它的派发收尾再处理，不占着这个群的接收队列。 */
  private deferred(task: LarkTask | undefined, retry: () => Promise<unknown>) {
    if (!task?.run || task.runtimeTaskId || task.state !== 'queued') return false;
    void task.run.then(() => this.calls.enqueueInbound(task.event.chatId, async () => { if (!this.state.stopped) await retry(); }))
      .catch(error => this.state.log.error({ error, taskId: task.id }, '原消息变化的后续处理失败'));
    return true;
  }

  /** 撤回登记之后的收口；重复执行没有第二次动作。 */
  private async settleRecall(id: string, config: StoredLarkConfig, retried = false): Promise<void> {
    await this.replacing.get(id)?.done;
    const record = await this.inbox.lookup(config.appId, id);
    if (!record?.recalledAt || !record.request) return;
    const task = this.state.tasks.get(id);
    if (task && this.calls.takeUndelivered(id)) {
      task.state = 'cancelled';
      await this.inbox.update(task.inbox!, { state: 'failed', reason: 'message_recalled', error: larkRecalledBeforeRun });
      return;
    }
    if (!retried && this.deferred(task, () => this.settleRecall(id, config, true))) return;
    const owner = await this.ownerOf(record);
    if (owner.event.messageId !== id) {
      const running = this.state.tasks.get(owner.event.messageId);
      if (running && !retried && !this.parts.runner.preparingTurn(running) && this.deferred(running, () => this.settleRecall(id, config, true))) return;
      return this.settleMergedRecall(task, running, config);
    }
    // 它并入过前一条：撤回的只是这一条，前一条要接着执行。取消之前先记下，中途退出时重启后接着做。
    const survivor = await this.survivorOf(record);
    const survivorId = survivor?.event.messageId;
    if (survivorId) await this.inbox.revise(config.appId, survivorId, latest => ({ ...latest, edit: { note: successorRecalledNote } }));
    const absorbed = task?.state === 'queued' && task.runtimeTaskId
      && await this.parts.runner.absorbQueuedTask(task, larkRecalledCardNote, '已撤回', task.event.senderOpenId);
    const withdrawn = absorbed || (await this.inbox.lookup(config.appId, id))?.reason === 'message_recalled';
    if (survivorId) {
      if (withdrawn) await this.rerun(survivorId, config, this.state.tasks.get(survivorId));
      else await this.dropEdit(config, survivorId);
    }
    if (withdrawn || !task) return;
    // 取消失败的同时可能刚被并入下一条：按新的归属再看一次。
    const latest = await this.inbox.lookup(config.appId, id);
    if (!retried && latest && (await this.ownerOf(latest)).event.messageId !== id) return this.settleRecall(id, config, true);
    await this.noteRunning(task, recalledRunningNote);
    if (task.steeredInto) await this.noteRunning([...this.state.tasks.values()].find(item => item.runtimeTaskId === task.steeredInto), recalledSteerNote);
  }

  private async settleMergedRecall(task: LarkTask | undefined, running: LarkTask | undefined, config: StoredLarkConfig) {
    if (!running) return;
    if (this.unstarted(running) && await this.replace(running.id, { note: mergedRecalledNote }, config)) {
      if (task) await this.parts.runner.rewriteAbsorbedCard(task, larkRecalledCardNote, '已撤回');
    } else await this.noteRunning(running, recalledMergedNote);
  }

  private async noteRunning(task: LarkTask | undefined, note: string) {
    if (!task || ended.has(task.state) || task.recallNote === note) return;
    task.recallNote = note;
    // 还没画成执行中的，由接下来的「执行中」那一帧带上。
    if (task.state === 'running') await task.requestUpdate?.('running').catch(error => this.state.log.warn({ error, taskId: task.id }, '撤回说明未能写进过程卡'));
  }

  /** 顺着合并关系找到此刻真正承载这条内容的那条消息。两边的记录对得上才算并入。 */
  private async ownerOf(record: LarkInboxRecord): Promise<LarkInboxRecord> {
    let current = record;
    while (current.mergedInto) {
      const next = await this.inbox.lookup(record.appId, current.mergedInto);
      if (next?.mergeFrom?.messageId !== current.event.messageId) break;
      current = next;
    }
    return current;
  }

  private async predecessorOf(record: LarkInboxRecord) {
    const previous = record.mergeFrom && await this.inbox.lookup(record.appId, record.mergeFrom.messageId);
    return previous?.mergedInto === record.event.messageId ? previous : undefined;
  }

  /** 并入这条、自己没有撤回的最近一条。 */
  private async survivorOf(record: LarkInboxRecord) {
    let previous = await this.predecessorOf(record);
    while (previous?.recalledAt) previous = await this.predecessorOf(previous);
    return previous;
  }

  /** 按现有的合并关系重算这条该执行的原文：撤回的不算，修改过的用新内容。 */
  private async compose(record: LarkInboxRecord): Promise<string> {
    const previous = await this.predecessorOf(record);
    const own = record.recalledAt ? undefined : record.edit?.prompt ?? record.mergeFrom?.ownPrompt ?? record.request!.prompt;
    return [previous && await this.compose(previous), own].filter((part): part is string => part !== undefined && part !== '').join('\n\n');
  }

  /** 原作者修改了消息。返回 true 表示这条消息归这里处理（包括明确不处理的），调用方不再当成新请求。 */
  async edited(event: LarkMessageEvent, config: StoredLarkConfig, retried = false): Promise<boolean> {
    const live = this.taskOf(event.messageId);
    const id = live?.id ?? event.messageId;
    await this.replacing.get(id)?.done;
    const record = await this.inbox.lookup(config.appId, id);
    if (!record || !['received', 'accepted'].includes(record.state)) return false;
    if (!record.request) {
      // 瞬时失败、等着重试受理的：直接换成新内容，重试时按它判断。
      if (record.state !== 'received' || record.boot || event.senderOpenId !== record.event.senderOpenId) return record.state === 'accepted';
      await this.inbox.revise(config.appId, id, latest => latest.boot || latest.request ? undefined : { ...latest, event: changed(latest.event, event) });
      return true;
    }
    if (record.recalledAt || event.senderOpenId !== record.event.senderOpenId || event.chatId !== record.event.chatId) return true;
    const owner = await this.ownerOf(record);
    const ownerId = owner.event.messageId;
    const task = this.state.tasks.get(ownerId);
    if (!task || !this.unstarted(task)) return true;
    // 正在提交，或重启恢复后还没核对账本：等派发收尾再看是在排队还是已经开始。
    if (!this.parts.runner.preparingTurn(task) && !retried && this.deferred(task, () => this.edited(event, config, true))) return true;
    const next = changed(record.event, event);
    let before: Parsed, after: Parsed;
    try { [before, after] = await Promise.all([parsePrompt(record.event, this.state.botOpenId), parsePrompt(next, this.state.botOpenId)]); }
    catch { await this.keep(task, '新内容没能解析'); return true; }
    if (before.prompt === after.prompt && resourceKeys(before) === resourceKeys(after)) return true;
    const reason = this.refusal(record, next, before, after, task, ownerId !== id);
    if (reason) { await this.keep(task, reason); return true; }
    if (ownerId === id) {
      if (await this.replace(id, { event: next, prompt: after.prompt, resources: after.resources, note: editedNote }, config)) return true;
      // 没换成：要么已经开始执行，要么刚好被并入了下一条，后者改到下一条里。
      const latest = await this.inbox.lookup(config.appId, id);
      return !retried && latest && (await this.ownerOf(latest)).event.messageId !== id ? this.edited(event, config, true) : true;
    }
    const previous = record;
    const revised = await this.inbox.revise(config.appId, id, latest => withOwnPrompt({ ...latest, event: next }, after.prompt));
    if (!await this.replace(ownerId, { note: editedNote }, config) && revised) {
      await this.inbox.revise(config.appId, id, latest => ({ ...latest, event: previous.event, request: previous.request, mergeFrom: previous.mergeFrom }));
    }
    return true;
  }

  /** 新内容不能照普通文字请求执行的原因。拿不准的都不执行新内容。 */
  private refusal(record: LarkInboxRecord, next: LarkMessageEvent, before: Parsed, after: Parsed, task: LarkTask, merged: boolean): string | undefined {
    const { event, request } = record;
    if (!textTypes.includes(event.messageType) || !textTypes.includes(next.messageType)) return '只有文字消息能在执行前修改';
    if (!event.messageId.startsWith('om_') && !record.suggestion?.run || event.scenario || event.authorization?.via === 'participation_confirmed'
      || request?.launchOptions || request?.materialPrompt || record.redispatch || record.lineage || record.workflowRequestId || record.supplement
      || task.busySupplement || task.steer) return '这类请求不支持在执行前修改';
    if (this.commandLike(before, record.appId, task)) return '原来是一条命令，命令发出后不能修改';
    if (this.commandLike(after, record.appId, task)) return '改成了命令，命令需要单独发送';
    if (!after.prompt.trim() && !after.resources.length) return '修改后没有内容';
    if (event.chatType === 'group') {
      const addressed = (item: LarkMessageEvent) => item.mentions.some(mention => mention.openId === this.state.botOpenId);
      if (addressed(event) && !addressed(next)) return '修改后没有 @ 机器人';
      if (!addressed(next) && next.mentions.length) return '修改后 @ 的是别人';
    }
    return merged && after.resources.length ? '这条已并入下一条，只能改文字' : undefined;
  }

  private commandLike(input: Parsed, botAppId: string, task: LarkTask) {
    const text = input.commandPrefix ?? input.prompt;
    const command = parseSlashCommand(text);
    return Boolean(command && resolveLarkCommand(command) || resolveLarkPluginQuery(text, { botAppId, cwd: task.config.workspace })
      || larkControlPhrase(input.prompt)) || sideQuestionText(text, Boolean(input.resources.length)) !== undefined;
  }

  /** 修改没有生效：旧内容照常执行，只在卡上说明原因。 */
  private async keep(task: LarkTask, reason: string) {
    task.changeNote = keptNote(reason);
    await this.inbox.revise(task.config.appId, task.id, latest => ({ ...latest, changeNote: task.changeNote }));
    if (task.runtimeTaskId) await task.requestUpdate?.('queued').catch(error => this.state.log.warn({ error, taskId: task.id }, '修改未生效的说明未能写进卡片'));
  }

  private dropEdit(config: StoredLarkConfig, id: string) {
    return this.inbox.revise(config.appId, id, latest => latest.edit ? { ...latest, edit: undefined } : undefined);
  }

  /** 停下还没开始的那一次，换成新内容。返回 false 表示它已经开始，什么都没有改。 */
  private async replace(id: string, edit: NonNullable<LarkInboxRecord['edit']>, config: StoredLarkConfig): Promise<boolean> {
    await this.replacing.get(id)?.done;
    if (!await this.inbox.revise(config.appId, id, latest => ({ ...latest, edit: { ...(edit.event ? {} : latest.edit), ...edit } }))) return false;
    const task = this.state.tasks.get(id);
    if (task && this.calls.takeUndelivered(id)) { await this.rerun(id, config, task); return true; }
    if (task && this.parts.runner.preparingTurn(task)) {
      // 停在下一个检查点，由这一轮自己的位置接着跑新内容（resume），不会排到后发的消息后面。
      task.withdrawn = 'edited';
      task.cancelRequested = true;
      task.contextReadAbort?.abort(new DOMException('Lark message was edited', 'AbortError'));
      return true;
    }
    if (!task?.runtimeTaskId || !await this.parts.runner.cancelQueuedInPlace(task, task.event.senderOpenId)) { await this.dropEdit(config, id); return false; }
    await this.rerun(id, config, task);
    return true;
  }

  /** 准备中被修改的一轮已经停下：在它原来的位置上按新内容重新受理并执行。 */
  async resume(task: LarkTask) {
    if (this.state.stopped) return;
    if (task.withdrawn !== 'edited') {
      // 停下之后、换上之前又被 /cancel：没有别的检查点会再收口它。
      if (task.cancelRequested && task.state === 'queued' && !task.runtimeTaskId) {
        task.state = 'cancelled';
        await this.parts.runner.rewriteAbsorbedCard(task, '**已取消，这条没有执行。**', '已取消');
      }
      return;
    }
    const slot: { start?: () => Promise<void> } = {};
    await this.rerun(task.id, task.config, task, slot);
    await slot.start?.();
  }

  /** 新的一轮在原来的位置上跑，不接到会话队尾。返回 true 表示已接下。 */
  startInPlace(id: string, start: () => Promise<void>) {
    const slot = this.replacing.get(id)?.slot;
    if (slot) slot.start = start;
    return Boolean(slot);
  }

  /** 换内容重新受理的一轮确定没有提交过，照普通的准备中请求对待。 */
  isReplacing(id: string) { return this.replacing.has(id); }

  /** 把记下的新内容写进入站记录，再按恢复未处理消息的同一条路重新受理：权限重查，沿用原会话和原过程卡。 */
  private async rerun(id: string, config: StoredLarkConfig, old: LarkTask | undefined, slot?: { start?: () => Promise<void> }) {
    let finish!: () => void;
    this.replacing.set(id, { done: new Promise(resolve => { finish = resolve; }), ...(slot ? { slot } : {}) });
    try {
      const record = await this.commit(config, id);
      if (!record) return;
      if (old) {
        // 旧的一次到此为止：它迟到的回调不再改这张卡；/new、/cancel 在换好之前仍能找到并作废它。
        old.turn++;
        Object.assign(old, { state: 'queued', runtimeTaskId: undefined, submissionStarted: false, recovered: undefined, cancelRequested: undefined, withdrawn: undefined, inbox: record });
      }
      this.state.handledMessages.delete(id);
      const settled = await this.calls.recoverInbound(record, config, old);
      if (!settled || this.state.stopped || this.state.tasks.get(id) !== old) return;
      const latest = await this.inbox.lookup(config.appId, id);
      if (latest?.state === 'received') await this.inbox.update(latest, { state: 'failed', error: '修改后的内容没有通过执行前的检查' });
      if (!old) return;
      old.state = 'cancelled';
      await this.parts.runner.rewriteAbsorbedCard(old, editNotRunCard, '没有执行');
    } finally {
      this.replacing.delete(id);
      finish();
    }
  }

  private async commit(config: StoredLarkConfig, id: string): Promise<LarkInboxRecord | undefined> {
    const staged = await this.inbox.lookup(config.appId, id);
    if (!staged?.edit || !staged.request || !['received', 'accepted'].includes(staged.state)) return undefined;
    const prompt = await this.compose(staged);
    let written = false;
    const record = await this.inbox.revise(config.appId, id, latest => {
      written = Boolean(latest.edit && latest.request && ['received', 'accepted'].includes(latest.state));
      if (!written) return undefined;
      const { edit, taskId, materials, mergedInto: _merged, replaces, ...rest } = latest;
      const previous = taskId ? { taskId, ...(materials ? { context: { ...(materials.contextBefore === undefined ? {} : { before: materials.contextBefore }) } } : {}) } : replaces;
      return { ...rest, event: edit!.event ?? latest.event, originalEvent: latest.originalEvent ?? latest.event, state: 'received', boot: '', changeNote: edit!.note,
        // 旧的一次已被账本接收时换一个轮次，幂等键才不会认回旧内容。
        ...(taskId ? { turn: (latest.turn ?? 1) + 1 } : {}), ...(previous ? { replaces: previous } : {}),
        request: { ...latest.request!, prompt, ...(edit!.resources ? { resources: edit!.resources } : {}) },
        ...(latest.mergeFrom ? { mergeFrom: { ...latest.mergeFrom, ...(edit!.prompt === undefined ? {} : { ownPrompt: edit!.prompt }) } } : {}) };
    });
    return written ? record : undefined;
  }

  /** 重启恢复：上次记下的撤回或修改还没做完的接着做；停机期间漏收的撤回，对还在排队的核对一次原消息。 */
  async recover(config: StoredLarkConfig, record: LarkInboxRecord) {
    const id = record.event.messageId;
    const later = (operation: () => Promise<unknown>) => void this.calls.enqueueInbound(record.event.chatId, async () => { if (!this.state.stopped) await operation(); })
      .catch(error => this.state.log.warn({ error, messageId: id }, '重启后处理原消息的变化失败'));
    const task = this.state.tasks.get(id);
    if (record.recalledAt) { void (task?.run ?? Promise.resolve()).then(() => later(() => this.settleRecall(id, config))); return; }
    if (!record.edit) {
      if (task) void task.run?.then(() => task.state === 'queued' ? this.recalledWhileDown(task) : undefined);
      return;
    }
    void (task?.run ?? Promise.resolve()).then(() => later(async () => {
      if (task) return this.replace(id, record.edit!, config);
      const own = record.sessionId && record.taskId ? await readLarkRuntimeTask(this.state.runtime, record.sessionId, record.taskId) : undefined;
      const owner = await this.ownerOf(record);
      const successor = owner === record ? undefined : owner.sessionId && owner.taskId ? await readLarkRuntimeTask(this.state.runtime, owner.sessionId, owner.taskId) : undefined;
      const stopped = own?.status === 'cancelled' && (owner === record || Boolean(owner.recalledAt) && (owner.state === 'failed' || successor?.status === 'cancelled'));
      return stopped ? this.rerun(id, config, undefined) : this.dropEdit(config, id);
    }));
  }

  /** 恢复还没处理完的入站记录之前：上次记下的修改先换上。可能已经提交过的不换，执行归账本。 */
  async recoverPending(config: StoredLarkConfig, record: LarkInboxRecord, submitted: boolean | undefined): Promise<LarkInboxRecord> {
    if (!record.edit) return record;
    return submitted === false ? await this.commit(config, record.event.messageId) ?? record : (await this.dropEdit(config, record.event.messageId))!;
  }

  /**
   * 停机期间的撤回事件收不到。只对重启恢复、还没开始的请求核对一次原消息；只有明确读到「已撤回」才不执行，
   * 读不到、没权限或超时都照常执行。平时不核对：平台会重推没应答的事件，不值得每次派发都多一次请求。
   */
  async recalledWhileDown(task: LarkTask) {
    const id = task.inbox?.suggestion?.run ? task.event.replyMessageId : task.id;
    if (!id?.startsWith('om_') || this.state.stopped || this.state.recalledMessages.has(id)) return;
    const message = await withLarkContextReadTimeout(signal => this.state.service.getMessage(id, signal), '核对原消息是否已撤回', 5_000)
      .catch(error => { this.state.log.info({ error, messageId: id }, '重启后没读到原消息，照常执行'); return undefined; });
    if (message?.messageId === id && message.deleted === true) await this.recalled({ messageId: id, chatId: task.event.chatId }, task.config);
  }
}

/** 只换内容；会话、话题、发送人和授权依据都沿用收到时的。 */
const changed = (original: LarkMessageEvent, edited: LarkMessageEvent): LarkMessageEvent =>
  ({ ...original, messageType: edited.messageType, content: edited.content, mentions: edited.mentions });
const resourceKeys = (input: Parsed) => JSON.stringify(input.resources.map(resource => [resource.type, resource.key]));
const withOwnPrompt = (record: LarkInboxRecord, prompt: string): LarkInboxRecord => record.mergeFrom
  ? { ...record, mergeFrom: { ...record.mergeFrom, ownPrompt: prompt } } : { ...record, request: { ...record.request!, prompt } };
