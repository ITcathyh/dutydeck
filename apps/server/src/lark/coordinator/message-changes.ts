import type { PromptPart, TaskExecutionContext, TaskRecord } from '@dutydeck/shared';
import { setTimeout as sleep } from 'node:timers/promises';
import { readLarkConfig, type StoredLarkConfig } from '../../bots/config.js';
import { planTaskOf } from '../../tasks/plan-mode.js';
import { ACT_CONFIRM_KIND } from '../participation/confirmations.js';
import { withLarkContextReadTimeout } from '../agent-tools/context-read-timeout.js';
import { parseSlashCommand, resolveLarkCommand } from '../commands/commands.js';
import { resolveLarkPluginQuery } from '../commands/plugin-commands.js';
import { sideQuestionText } from '../inbox/side-question.js';
import { startedByAnother, type LarkInboxRecord } from '../inbox/task-inbox.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { readLarkRuntimeTask } from '../listener/runtime.js';
import { parsePrompt } from '../session/resolver.js';
import { larkControlPhrase } from './chat-commands.js';
import type { LarkTask } from './coordinator.js';
import { larkCardChannel } from './core.js';
import type { IntakeDependencies } from './inbound.js';
import { parseOptionalCardTask } from './persisted-card-task.js';
import type { CoordinatorState } from './state.js';
import { larkRecalledBeforeRun, larkRecalledCardNote, larkTurnRequest, larkTurnRequestKey } from './turn-request.js';

export const larkReactionTaskKind = (appId: string) => `reaction_task.${appId}`;

const recalledRunningNote = '原消息已撤回。任务已经开始，仍在执行；想停下可以点「中断」，或在这里回复「停」。';
const recalledSteerNote = '有一条插话的原消息已撤回，但内容已经送进这一轮，收不回来；想停下可以点「中断」，或在这里回复「停」。';
const recalledMergedNote = '并入这一轮的一条原消息已撤回，但任务已经开始，仍在执行；想停下可以点「中断」，或在这里回复「停」。';
const editedNote = '原消息已修改，按修改后的内容执行。';
const mergedRecalledNote = '并入这条的一条原消息已撤回，它的内容已去掉。';
const mergedKeptNote = '并入这条的一条原消息已撤回，但撤回没有生效：没能把它的内容单独去掉。仍按合并后的内容执行，不想执行请点「取消」。';
const successorRecalledNote = '它并入的下一条消息已撤回，这条恢复单独执行。';
const successorLostCard = '**这条没有执行**\n\n它并入的下一条消息已撤回，单独恢复这条时出错。需要时请重新发送。';
const keptPrefix = '原消息已修改，但修改没有生效：';
const keptNote = (reason: string) => `${keptPrefix}${reason}。仍按修改前的内容执行，需要按新内容执行请另发一条。`;
const deniedCard = '**这条没有执行**\n\n原消息已修改，但你现在没有权限在这里发起任务，修改前和修改后的内容都没有执行。';

const textTypes = ['text', 'post', 'rich_text'];
const ended = new Set(['completed', 'failed', 'interrupted', 'cancelled']);
type Parsed = Awaited<ReturnType<typeof parsePrompt>>;
type Material = { agentPrompt: string; promptParts?: PromptPart[] };
/** 把一条还没开始的任务换成 prompt。context 来自已受理过的内容，原样采用；material 是新内容，照常经过准入。 */
type Replacement = { taskId: string; prompt: string; note: string; event?: LarkMessageEvent; version?: string; failureNote?: string; context?: TaskExecutionContext; material?: NonNullable<LarkTask['dispatched']> };

const resourceKeys = (input: Parsed) => JSON.stringify(input.resources.map(resource => [resource.type, resource.key]));

/** 只换用户请求那一段，其余材料不动。定位不到唯一的一段时返回 undefined。 */
export function replaceUserRequest<T extends Material>(material: T, from: string, to: string): T | undefined {
  if (from === to) return material;
  if (!from) return undefined;
  const { agentPrompt, promptParts } = material;
  const join = (parts: PromptPart[]) => parts.map(part => `${part.prefix ?? ''}${part.content}${part.suffix ?? ''}`).join('');
  const owned = promptParts?.filter(part => part.kind === 'user_request' && part.content === from) ?? [];
  const swapped = owned.length === 1 ? promptParts!.map(part => { if (part !== owned[0]) return part; const { digest: _digest, ...rest } = part; return { ...rest, content: to }; }) : undefined;
  if (swapped && join(promptParts!) === agentPrompt) return { ...material, agentPrompt: join(swapped), promptParts: swapped };
  if (promptParts && !swapped || agentPrompt.split(from).length !== 2) return undefined;
  return { ...material, agentPrompt: agentPrompt.replace(from, () => to), ...(swapped ? { promptParts: swapped } : {}) };
}

/**
 * 原消息在请求执行前后被撤回或修改。
 *
 * 撤回：登记和「禁止开始」标记同一次落库，执行账本每次取下一条任务时都检查这个标记，所以登记之后不会再开始；
 * 这里只负责收口——改卡片、恢复被它带走的内容。已经开始的不中断。
 * 修改：只换已经在账本里排队、没合并过、没当插话处理的普通文字，取消旧的和受理新的在账本的同一事务里；
 * 其余一律保持原样并在卡上写明没有生效。
 */
export class LarkMessageChanges {
  constructor(private readonly state: CoordinatorState, private readonly parts: IntakeDependencies, private readonly calls: {
    enqueueInbound(chatId: string, operation: () => Promise<void>): Promise<void>;
    /** 首卡没送达、正在等待重试的请求：撤销重试并返回 true。 */
    takeUndelivered(id: string): boolean;
    /** 接上账本里已受理的一轮，沿用原来的卡。live 是它在内存里的任务，没有时按入站记录和卡片映射重建。 */
    attach(record: LarkInboxRecord, runtimeTask: TaskRecord, config: StoredLarkConfig, live?: LarkTask): Promise<void>;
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

  /** 这条消息的请求还没开始：去掉 @、私聊里没 @ 的修改也要听，才能说明有没有生效。 */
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
    const task = this.taskOf(messageId);
    const own = task?.id === messageId ? task : undefined;
    if (own && !(own.inbox && startedByAnother(own.inbox))) this.withdraw(own);
    // 落库之后才应答平台：从这里起账本不会再开始它。其余在后台按群串行收口。
    const record = await this.inbox.recall(config.appId, messageId, own?.turn);
    // 同事的话由他自己点「单独执行」时，那条请求也是他的；别人采纳的不受影响。
    const separate = task && !own && record?.event.senderOpenId && task.event.senderOpenId === record.event.senderOpenId ? task : undefined;
    if (separate) { this.withdraw(separate); await this.inbox.recall(config.appId, separate.id, separate.turn); }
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
      if (!task.launcherRecoveryPending && !task.quotaSwitch) task.withdrawn = 'recalled';
      task.contextReadAbort?.abort(new DOMException('Lark message was recalled', 'AbortError'));
    } else if (this.unstarted(task) || task.state === 'reconcile_required') {
      task.withdrawn = 'recalled';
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

  private turnTask(record: LarkInboxRecord) {
    return record.sessionId && record.taskId ? readLarkRuntimeTask(this.state.runtime, record.sessionId, record.taskId) : undefined;
  }

  /** 排队中的撤回任务被账本取消时，派发侧由此回来收口。 */
  settleLater(task: LarkTask) {
    void this.calls.enqueueInbound(task.event.chatId, async () => { if (!this.state.stopped) await this.settle(task.id, task.config); })
      .catch(error => this.state.log.error({ error, taskId: task.id }, '撤回的请求收口失败'));
  }

  /** 撤回登记之后的收口；重复执行没有第二次动作。 */
  private async settle(id: string, config: StoredLarkConfig): Promise<void> {
    const record = await this.inbox.lookup(config.appId, id);
    if (!record?.recalledAt || !record.request) return;
    const task = this.state.tasks.get(id);
    if (task && this.calls.takeUndelivered(id)) {
      task.state = 'cancelled';
      await this.inbox.update(task.inbox!, { state: 'failed', reason: 'message_recalled', error: larkRecalledBeforeRun });
    } else if (this.deferred(task, () => this.settle(id, config))) return;
    const owner = await this.ownerOf(record);
    if (owner.event.messageId !== id) return this.settleMerged(record, owner, config);
    if (!await this.stopped(config, id, task)) {
      if (!task) return;
      // 插话还没有结果的可能退回排队，由账本在轮到它时取消，那时仍按撤回收口。
      if (task.state === 'running' || ended.has(task.state)) task.withdrawn = undefined;
      await this.noteRunning(task, recalledRunningNote);
      if (task.steeredInto) await this.noteRunning([...this.state.tasks.values()].find(item => item.runtimeTaskId === task.steeredInto), recalledSteerNote);
      return;
    }
    const survivor = await this.survivorOf(record);
    if (survivor) await this.restore(survivor, record, config);
  }

  /** 撤回的这条确实没有执行，并且卡片已经收口。 */
  private async stopped(config: StoredLarkConfig, id: string, task: LarkTask | undefined): Promise<boolean> {
    const record = (await this.inbox.lookup(config.appId, id))!;
    if (record.reason === 'message_recalled') return true;
    let current = await this.turnTask(record);
    if (current?.status === 'queued') {
      await this.state.runtime.cancelQueued?.(record.sessionId!, current.id, record.event.senderOpenId)
        .catch(error => this.state.log.info({ error, taskId: id }, '撤回的请求没能立即取消，由执行账本在轮到它时取消'));
      current = await this.turnTask(record);
    }
    // 撤回之前就取消了的不再打扰。
    if (current?.status !== 'cancelled' || current.updatedAt < record.recalledAt!) return false;
    const shown = task ?? await this.shownTask(config, record);
    if (shown) await this.parts.runner.closeWithdrawnTurn(shown);
    await this.markStopped(config, id);
    return true;
  }

  private markStopped(config: StoredLarkConfig, id: string) {
    return this.inbox.revise(config.appId, id, latest => latest.reason === 'message_recalled' ? undefined
      : { ...latest, reason: 'message_recalled', disposition: { schemaVersion: 1, reason: 'message_recalled' } });
  }

  /** 内存里没有这一轮（重启前就停下了）：按卡片映射重建，只用来改卡。 */
  private async shownTask(config: StoredLarkConfig, record: LarkInboxRecord) {
    const mapping = await this.state.cardMappings.get(larkCardChannel(config.appId), record.event.messageId);
    const saved = parseOptionalCardTask(mapping?.extra);
    return mapping && saved && saved.runtime_task_id === record.taskId && saved.final_delivery_state !== 'delivered'
      ? this.parts.cards.restoredCardTask(config, mapping, saved) : undefined;
  }

  /** 撤回的是并进别的消息的一条：承载它的那条还没开始就去掉它的内容，去不掉就如实说明。最后都放行。 */
  private async settleMerged(record: LarkInboxRecord, owner: LarkInboxRecord, config: StoredLarkConfig): Promise<void> {
    const id = record.event.messageId, ownerId = owner.event.messageId;
    const running = this.state.tasks.get(ownerId);
    if (this.deferred(running, () => this.settle(id, config))) return;
    if (owner.recalledAt) return this.dropMerged(config, id);
    const prompt = await this.compose(owner);
    const current = await this.turnTask(owner);
    let removed = prompt === owner.request!.prompt;
    try {
      if (!removed && current?.status === 'queued') {
        const context = this.acceptedContext(owner.taskId!, owner.request!.prompt, prompt);
        removed = Boolean(context) && await this.replace(owner, { taskId: owner.taskId!, prompt, context, note: mergedRecalledNote, failureNote: mergedKeptNote }, config) === 'replaced';
      }
    } finally { await this.inbox.releaseStart(config.appId, ownerId); }
    if (removed) return this.dropMerged(config, id);
    if (!current) return;
    const latest = await this.turnTask(owner);
    if (latest?.status === 'queued') { if ((await this.inbox.lookup(config.appId, ownerId))?.changeNote !== mergedKeptNote) await this.note(config, ownerId, mergedKeptNote); }
    else await this.noteRunning(running, recalledMergedNote);
  }

  private async dropMerged(config: StoredLarkConfig, id: string) {
    const record = await this.inbox.lookup(config.appId, id);
    if (record?.reason === 'message_recalled') return;
    const task = this.state.tasks.get(id);
    if (task) await this.parts.runner.rewriteAbsorbedCard(task, larkRecalledCardNote, '已撤回');
    await this.markStopped(config, id);
  }

  /** 撤回的这条并入过前一条：把前一条接回来，占用撤回那条（没受理过就用前一条自己）原来的位置。 */
  private async restore(survivor: LarkInboxRecord, recalled: LarkInboxRecord, config: StoredLarkConfig) {
    const id = survivor.event.messageId;
    if (this.deferred(this.state.tasks.get(id), () => this.settle(recalled.event.messageId, config))) return;
    const prompt = await this.compose(survivor);
    const context = survivor.taskId && this.acceptedContext(survivor.taskId, survivor.request!.prompt, prompt);
    const latest = await this.inbox.lookup(config.appId, recalled.event.messageId);
    const result = context ? await this.replace(survivor, { taskId: latest?.taskId ?? survivor.taskId!, prompt, context, note: successorRecalledNote }, config) : 'failed';
    if (result === 'replaced') return;
    this.state.log.error({ messageId: id, result }, '撤回后一条时，前一条没能恢复执行');
    const task = this.state.tasks.get(id) ?? await this.shownTask(config, survivor);
    if (task) await this.parts.runner.rewriteAbsorbedCard(task, successorLostCard, '没有执行');
  }

  private acceptedContext(taskId: string, from: string, to: string): TaskExecutionContext | undefined {
    const context = this.state.runtime.getAcceptedTask?.(taskId)?.input?.executionContext;
    const next = context && replaceUserRequest(context, from, to);
    if (!next || next === context) return next;
    const { promptDiagnostics: _measured, ...rest } = next;
    return rest;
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
    for (;;) {
      const next = await this.inbox.successorOf(current);
      if (!next) return current;
      current = next;
    }
  }

  private async predecessorOf(record: LarkInboxRecord) {
    const previous = record.mergeFrom && await this.inbox.lookup(record.appId, record.mergeFrom.messageId);
    return previous?.mergedInto === record.event.messageId ? previous : undefined;
  }

  /** 并入这条、自己没有撤回的最近一条。 */
  private async survivorOf(record: LarkInboxRecord) {
    let previous = await this.predecessorOf(record);
    while (previous && this.isRecalled(previous.event, previous)) previous = await this.predecessorOf(previous);
    return previous;
  }

  /** 按合并关系重算这条该执行的原文，撤回的不算。 */
  private async compose(record: LarkInboxRecord): Promise<string> {
    const previous = await this.predecessorOf(record);
    const own = this.isRecalled(record.event, record) ? undefined : record.mergeFrom?.ownPrompt ?? record.request!.prompt;
    return [previous && await this.compose(previous), own].filter((part): part is string => Boolean(part)).join('\n\n');
  }

  /** 提交之前：并入的前一条已经撤回就去掉它的内容。没有要改的返回 undefined。 */
  async trimBeforeSubmit(task: LarkTask, material: Material): Promise<Material | undefined> {
    const record = await this.inbox.lookup(task.config.appId, task.id);
    if (!record?.request || !record.mergeFrom) return undefined;
    const prompt = await this.compose(record);
    if (!prompt || prompt === task.prompt) return undefined;
    const next = replaceUserRequest(material, task.prompt, prompt);
    if (!next) { task.changeNote = mergedKeptNote; return undefined; }
    const materials = task.inbox!.materials && replaceUserRequest({ agentPrompt: task.inbox!.materials.prompt, promptParts: task.inbox!.materials.promptParts }, task.prompt, prompt);
    await this.inbox.update(task.inbox!, { request: { ...task.inbox!.request!, prompt },
      ...(materials ? { materials: { ...task.inbox!.materials!, prompt: materials.agentPrompt, ...(materials.promptParts ? { promptParts: materials.promptParts } : {}) } } : {}) });
    task.prompt = prompt;
    task.retryMaterialPrompt = materials?.agentPrompt ?? prompt;
    task.changeNote = mergedRecalledNote;
    // 撤回的那条等这一轮提交后收口：它的卡改成说明，放行这一条。
    for (let previous = await this.predecessorOf(record); previous; previous = await this.predecessorOf(previous)) {
      const { messageId } = previous.event;
      if (this.isRecalled(previous.event, previous)) this.deferred(task, () => this.settle(messageId, task.config));
    }
    return next;
  }

  /** 原作者修改了消息。返回 true 表示这条消息归这里处理（包括明确不处理的），调用方不再当成新请求。 */
  async edited(event: LarkMessageEvent, config: StoredLarkConfig, change: { version?: string; mentioned?: boolean }): Promise<boolean> {
    const live = this.taskOf(event.messageId);
    const id = live?.id ?? event.messageId;
    const record = await this.inbox.lookup(config.appId, id);
    // 收到了还没分到任务、又没 @：保持收到时的内容，成为任务时带上说明。有 @ 的照常当成补 @。
    if (record?.state === 'unrouted' && change.mentioned === false && event.senderOpenId === record.event.senderOpenId) {
      await this.keep(config, record, '它还没有开始排队', change.version);
      return true;
    }
    if (!record || !['received', 'accepted'].includes(record.state)) return false;
    if (record.recalledAt || event.senderOpenId !== record.event.senderOpenId || event.chatId !== record.event.chatId) return true;
    if (!record.request) {
      if (record.state === 'received') await this.keep(config, record, '它还没有开始排队', change.version);
      return true;
    }
    // 旧的一版晚到：最后一版已经处理过。
    if (change.version && Number(change.version) <= Number(record.editedAt ?? 0)) return true;
    const owner = await this.ownerOf(record);
    const task = this.state.tasks.get(owner.event.messageId);
    if (!task || !this.unstarted(task)) return true;
    const preparing = this.parts.runner.preparingTurn(task);
    if (!preparing && this.deferred(task, () => this.edited(event, config, change))) return true;
    const next: LarkMessageEvent = { ...record.event, messageType: event.messageType, content: event.content, mentions: event.mentions };
    let before: Parsed, after: Parsed;
    try { [before, after] = await Promise.all([parsePrompt(record.event, this.state.botOpenId), parsePrompt(next, this.state.botOpenId)]); }
    catch { await this.keep(config, owner, '新内容没能解析', change.version, id); return true; }
    if (before.prompt === after.prompt && resourceKeys(before) === resourceKeys(after)) {
      // 改回了正在排队的内容：不再需要说明。
      if (record.changeNote?.startsWith(keptPrefix)) await this.note(config, id, undefined, change.version);
      return true;
    }
    const current = await this.turnTask(owner);
    if (current && current.status !== 'queued') return true;
    const reason = owner !== record || record.mergeFrom ? '它已经和相邻的消息合并'
      : preparing || record.state !== 'accepted' || !current || task.runtimeTaskId !== record.taskId ? '它还在准备中'
      : task.steer || task.busySupplement || task.steeredInto ? '它已经当作插话处理'
      : this.refusal(record, next, before, after, task) ?? (change.version ? undefined : '飞书没有给出修改时间，无法确认是不是最后一版');
    const material = reason ? undefined : task.dispatched && replaceUserRequest(task.dispatched, record.request.prompt, after.prompt);
    if (reason || !material) { await this.keep(config, owner, reason ?? (task.dispatched ? '没能把新内容换进已经准备好的请求' : '它排队期间服务重启过'), change.version, id); return true; }
    let allowed: boolean;
    try { allowed = await this.allowed(config, record); }
    catch (error) {
      this.state.log.warn({ error, messageId: id }, '修改生效前无法核对权限，保持原内容');
      await this.keep(config, record, '暂时无法核对你的权限', change.version);
      return true;
    }
    if (!allowed) {
      // 用户已经改掉的内容不再执行，新内容又没有权限执行。
      if (await this.parts.runner.absorbQueuedTask(task, deniedCard, '没有执行', record.event.senderOpenId)) {
        await this.inbox.revise(config.appId, id, latest => ({ ...latest, state: 'failed', reason: 'access_denied', disposition: { schemaVersion: 1, reason: 'access_denied' }, error: '原消息已修改，发送人已没有权限，两版都没有执行' }));
      }
      return true;
    }
    await this.replace(record, { taskId: record.taskId!, prompt: after.prompt, event: next, material, note: editedNote, version: change.version, failureNote: keptNote('换成新内容时出错') }, config);
    return true;
  }

  private async allowed(config: StoredLarkConfig, record: LarkInboxRecord) {
    const { chatId, chatType, senderOpenId } = record.event;
    const stored = await readLarkConfig(this.state.workflowOptions.store, config.appId);
    if (!stored?.listening || !senderOpenId || await this.parts.core.externalGroupDenied(config.appId, chatId, chatType)) return false;
    const effective = chatType === 'group' && this.state.groupManager ? await this.state.groupManager.resolved(stored, chatId) : stored;
    return this.parts.core.currentAccess(effective, chatId, chatType, senderOpenId, 'task.create', record.sessionId, senderOpenId, { propagateRefreshErrors: true });
  }

  /** 新内容不能照普通文字请求执行的原因。拿不准的都不执行新内容。 */
  private refusal(record: LarkInboxRecord, next: LarkMessageEvent, before: Parsed, after: Parsed, task: LarkTask): string | undefined {
    const { event, request } = record;
    if (!textTypes.includes(event.messageType) || !textTypes.includes(next.messageType) || before.resources.length || after.resources.length || request!.resources.length) return '只支持修改普通文字消息';
    if (!event.messageId.startsWith('om_') || event.scenario || startedByAnother(record) || event.authorization?.via === 'participation_confirmed'
      || request!.launchOptions || request!.materialPrompt || request!.prompt !== before.prompt || record.redispatch || record.lineage || record.workflowRequestId) return '这类请求不支持在执行前修改';
    if (this.commandLike(before, record.appId, task)) return '原来是一条命令，命令发出后不能修改';
    if (this.commandLike(after, record.appId, task)) return '改成了命令，命令需要单独发送';
    if (!after.prompt.trim()) return '修改后没有内容';
    if (event.chatType === 'group') {
      const addressed = (item: LarkMessageEvent) => item.mentions.some(mention => mention.openId === this.state.botOpenId);
      if (addressed(event) && !addressed(next)) return '修改后没有 @ 机器人';
      if (!addressed(next) && next.mentions.length) return '修改后 @ 的是别人';
    }
    return undefined;
  }

  private commandLike(input: Parsed, botAppId: string, task: LarkTask) {
    const text = input.commandPrefix ?? input.prompt;
    const command = parseSlashCommand(text);
    return Boolean(command && resolveLarkCommand(command) || resolveLarkPluginQuery(text, { botAppId, cwd: task.config.workspace })
      || larkControlPhrase(input.prompt)) || planTaskOf(input.prompt) !== undefined || sideQuestionText(text, Boolean(input.resources.length)) !== undefined;
  }

  /** 修改没有生效：内容不动，只在承载它的那张卡上说明原因，并记下处理到哪一版。 */
  private async keep(config: StoredLarkConfig, shownOn: LarkInboxRecord, reason: string, version: string | undefined, editedId = shownOn.event.messageId) {
    const id = shownOn.event.messageId;
    if (editedId !== id && version) await this.inbox.revise(config.appId, editedId, latest => ({ ...latest, editedAt: version }));
    await this.note(config, id, keptNote(reason), editedId === id ? version : undefined);
  }

  private async note(config: StoredLarkConfig, id: string, note: string | undefined, version?: string) {
    await this.inbox.revise(config.appId, id, latest => ({ ...latest, changeNote: note, ...(version ? { editedAt: version } : {}) }));
    const task = this.state.tasks.get(id);
    if (!task) return;
    task.changeNote = note;
    if (task.runtimeTaskId) await task.requestUpdate?.('queued').catch(error => this.state.log.warn({ error, taskId: task.id }, '原消息变化的说明未能写进卡片'));
  }

  /**
   * 把一条还没开始的任务换成新内容，沿用它的会话、队列位置和卡片。
   * 先在入站记录写下要换成的轮次，再由账本在一个事务里取消旧的、受理新的，最后把记录指过去；
   * 中途退出时，账本里有没有那个轮次就是换没换成的唯一依据（recover）。
   */
  private async replace(target: LarkInboxRecord, next: Replacement, config: StoredLarkConfig): Promise<'replaced' | 'started' | 'failed'> {
    const id = target.event.messageId, turn = (target.turn ?? 1) + 1, sessionId = target.sessionId!;
    const revision = this.state.runtime.getAcceptedTask?.(next.taskId)?.task.revision;
    if (!this.state.runtime.dispatchRequest || revision === undefined) return 'failed';
    let staged = false;
    await this.inbox.revise(config.appId, id, latest => {
      staged = !latest.recalledAt;
      return staged ? { ...latest, edit: { turn, prompt: next.prompt, note: next.note, ...(next.event ? { event: next.event } : {}) },
        // 没换成就退出的话，重启后卡上照这句说明；换成了由 commit 改成 note。
        ...(next.version ? { editedAt: next.version, changeNote: keptNote('处理修改时服务重启了') } : {}) } : undefined;
    });
    if (!staged) return 'started';
    const live = this.state.tasks.get(id);
    // 旧的一次到此为止：不再听它的事件，在途的更新也不再写这张卡。
    if (live) { live.detach?.(); live.turn = turn; }
    const request = larkTurnRequest(sessionId, config.appId, next.event ?? target.event, turn, next.prompt, target);
    let failure: unknown;
    try {
      await this.state.runtime.dispatchRequest(request, { ...next.material, inPlaceOf: { taskId: next.taskId, expectedRevision: revision, ...(next.context ? { context: next.context } : {}) } });
    } catch (error) { failure = error; }
    if (this.state.stopped) return 'failed';
    let accepted: TaskRecord | undefined;
    for (let attempt = 1; ; attempt++) {
      // 提交结果只认账本。一直读不到就留着登记，重启恢复时再核对，不在这里猜。
      try { accepted = this.state.runtime.getAcceptedTaskByKey(request.namespace, sessionId, request.key)?.task; break; }
      catch (error) { if (attempt === 3) throw error; await sleep(250 * attempt); }
    }
    if (accepted) {
      if (live) live.dispatched = next.material;
      await this.commit(config, id, accepted, live);
      return 'replaced';
    }
    this.state.log.info({ error: failure, messageId: id }, '没有换成新内容，原来的任务保持不变');
    const current = await this.turnTask(target);
    const record = await this.inbox.revise(config.appId, id, latest => ({ ...latest, edit: undefined, changeNote: current?.status === 'queued' && next.failureNote || target.changeNote }));
    if (live) live.turn = target.turn ?? 1;
    if (live && record && current && live.runtimeTaskId === current.id && !ended.has(live.state)) await this.calls.attach(record, current, config, live);
    return current?.status === 'queued' ? 'failed' : 'started';
  }

  /** 账本已经换好：把入站记录和卡片指向新的一轮。 */
  private async commit(config: StoredLarkConfig, id: string, accepted: TaskRecord, live?: LarkTask) {
    const record = await this.inbox.revise(config.appId, id, latest => {
      if (!latest.edit) return undefined;
      const { edit, mergedInto: _merged, materials, ...rest } = latest;
      const from = latest.request!.prompt;
      const next = materials && replaceUserRequest({ agentPrompt: materials.prompt, promptParts: materials.promptParts }, from, edit.prompt);
      return { ...rest, ...(edit.event ? { event: edit.event, originalEvent: latest.originalEvent ?? latest.event } : {}),
        state: 'accepted', turn: edit.turn, taskId: accepted.id, request: { ...latest.request!, prompt: edit.prompt }, changeNote: edit.note,
        ...(next ? { materials: { ...materials!, prompt: next.agentPrompt, ...(next.promptParts ? { promptParts: next.promptParts } : {}) } } : {}) };
    });
    if (record) await this.calls.attach(record, accepted, config, live);
  }

  /** 重启恢复，接回卡片之前：上次记下的更换以账本为准，换成了就接上新的一轮并返回 true，没换成就当没发生。 */
  async recoverReplacement(config: StoredLarkConfig, record: LarkInboxRecord): Promise<boolean> {
    if (!record.edit || !record.sessionId) return false;
    const id = record.event.messageId;
    const accepted = this.state.runtime.getAcceptedTaskByKey('runtime', record.sessionId, larkTurnRequestKey(config.appId, id, record.edit.turn))?.task;
    if (accepted) { await this.commit(config, id, accepted); return true; }
    await this.inbox.revise(config.appId, id, latest => ({ ...latest, edit: undefined }));
    return false;
  }

  /** 重启恢复，接回卡片之后：登记过的撤回接着收口；停机期间漏收的撤回，对还在排队的核对一次原消息。 */
  async recover(config: StoredLarkConfig, id: string) {
    const record = await this.inbox.lookup(config.appId, id);
    if (record?.recalledAt) { if (record.reason !== 'message_recalled' || record.mergeFrom) await this.settle(id, config); return; }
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
