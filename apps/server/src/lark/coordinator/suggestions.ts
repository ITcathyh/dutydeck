import { serialByKey, type PolicyAction } from '@dutydeck/shared';
import { isBotSenderType } from '../../bots/card-mentions.js';
import { readLarkConfig, type StoredLarkConfig } from '../../bots/config.js';
import { larkNotice } from '../../bots/notify-tier.js';
import { jsonSha256 } from '../../platform/hash.js';
import { withLarkContextReadTimeout } from '../agent-tools/context-read-timeout.js';
import { isLarkDeterministicFailure } from '../api/gate.js';
import { LarkServiceError, type LarkChatMessage } from '../api/client.js';
import { adoptedPrompt, suggestionElements, type SuggestionAction } from '../cards/suggestion-card.js';
import type { ButtonResult, ButtonSource } from '../handlers/button-context.js';
import { messageBodyDigest, unwrapEditedTextContent } from '../inbox/edited-message.js';
import type { LarkInboxRecord, LarkSuggestionTarget } from '../inbox/task-inbox.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { readLarkRuntimeTask } from '../listener/runtime.js';
import { larkMemberName } from '../session/member-name.js';
import { parsePrompt } from '../session/resolver.js';
import { isTopicMuted } from '../session/topic-mute.js';
import type { LarkGroup } from './coordinator.js';
import { sendTaskCard } from './core.js';
import { clipCodePoints } from './queue-summary.js';
import type { LarkCoordinatorRecovery, ReconcileDependencies } from './recovery.js';
import type { CoordinatorState } from './state.js';
import { larkVoiceResource, transcribeLarkVoice } from './voice.js';
import { adoptable, adoptAllDigest, transcribing, mutateSuggestions, openSuggestions, readSuggestions, suggestionFits, suggestionId, suggestionTextLimit,
  type SuggestionItem, type SuggestionRecord, type SuggestionRun } from './suggestion-store.js';
import { larkRecoveryNoticeExpired } from './turn-redispatch.js';

const terminalStatuses = new Set(['completed', 'failed', 'interrupted', 'cancelled']);
/** 按钮回调要在 3 秒内答复，核对原消息最多等这么久。 */
const verifyTimeoutMs = 2_000;
/** 卡片连续更新失败这么多次后不再占着对账，下次有变化时再试。 */
const maxRenderFailures = 5;
const stale: ButtonResult = { type: 'warning', content: '这张建议卡已失效，请回到原话题查看最新的卡片。' };

type Original = Pick<SuggestionItem, 'text' | 'digest' | 'blocked'> & { name?: string; message?: LarkChatMessage };

/**
 * 任务正在执行时，发起人和管理员以外的人在同一话题里说的话先作为建议列在一张卡上，发起人采纳后才进入任务。
 * 采纳就是以发起人的身份提交一条新请求：权限、高危规则、用量和凭据都按发起人算；正文写明原作者。
 */
export class LarkSuggestions {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly renderFailures = new Map<string, number>();
  /** 正在转写的语音（消息编号）。放在记录的处理队列之外，不挡采纳按钮和发起人的其他消息。 */
  private readonly voices = new Set<string>();
  constructor(private readonly state: CoordinatorState, private readonly parts: ReconcileDependencies,
    private readonly calls: Pick<LarkCoordinatorRecovery, 'cardTaskFor' | 'scheduleReconcile'>) {}
  private get store() { return this.state.workflowOptions.store; }

  /**
   * 判断一条已授权的普通消息要不要列为建议。
   * offered：已列为建议，不再往下处理；separate：是别人的话但不列为建议，照常自己排一轮，不得送进正在执行的任务；
   * undefined：不归这里管，按原来的规则处理。
   */
  async offer(event: LarkMessageEvent, config: StoredLarkConfig, input: { prompt: string; group: LarkGroup; scopeId: string; inbox: LarkInboxRecord; addressed: boolean }): Promise<'offered' | 'separate' | undefined> {
    if (config.colleagueInput !== 'adopt' || event.chatType !== 'group' || event.senderType !== 'user' || !event.senderOpenId || !this.state.runtime.getTasks) return undefined;
    const { group, scopeId, inbox } = input;
    const sessionId = group.sessionId ?? (await this.parts.routing.findScopeSession(config, event, scopeId, group).catch(() => undefined))?.id;
    const running = sessionId ? (await this.state.runtime.getTasks(sessionId)).find(task => task.status === 'running') : undefined;
    if (!sessionId || !running) return undefined;
    const requester = await this.requesterOf(config, event.chatId, sessionId, running.id);
    // 网页、定时计划或机器人发起的任务没有能点「采纳」的人，照原来的规则处理。
    if (!requester || requester === event.senderOpenId || await this.parts.core.isInterruptOperatorAllowed(config, event.senderOpenId, event.chatId, sessionId, requester)) return undefined;
    // 没有使用权的人不进建议卡，由后面的建任务流程照常拒绝。
    if (!config.managedGroup && !await this.parts.core.isStaticOperatorAllowed(config, event.senderOpenId, event.chatId)) return undefined;
    // 场景包、表情和确认卡派来的不是同事在这里说的一句话；只 @ 不写内容的没有可采纳的文字。
    if (event.scenario || event.replyMessageId || !event.messageId.startsWith('om_') || event.authorization?.via === 'participation_confirmed'
      || !input.prompt.trim() && ['text', 'post', 'rich_text'].includes(event.messageType)) return 'separate';

    // 先标记再读原消息：从这里起，别的轮次收集话题上下文时就不再带上这条。
    // 去向一并落库：写进建议卡之前重启的话，由 resume 接着列，不会当成普通请求执行。
    const target: LarkSuggestionTarget = { sessionId, taskId: running.id, requester, scopeId, ...(input.addressed ? { addressed: true } : {}) };
    await this.parts.core.inbox.update(inbox, { suggestion: { card: suggestionId(config.appId, sessionId, running.id, 1), target } });
    await this.list(event, config, inbox, target);
    return 'offered';
  }

  /** 重启恢复：上次已决定列为建议、还没写进建议卡的消息接着列。那一轮任务可能已经结束，由后续处理提醒发起人。 */
  async resume(config: StoredLarkConfig, inbox: LarkInboxRecord) {
    await this.list(inbox.event, config, inbox, inbox.suggestion!.target!);
  }

  private async list(event: LarkMessageEvent, config: StoredLarkConfig, inbox: LarkInboxRecord, target: LarkSuggestionTarget) {
    const { addressed, ...base } = target;
    const senderOpenId = event.senderOpenId!;
    const original = await this.readOriginal(config, event.messageId, 5_000).catch(async error => {
      this.state.log.warn({ error, messageId: event.messageId }, '读取建议的原消息失败，先按收到的内容显示，采纳时再核对');
      return this.describe(config, { messageType: event.messageType, content: event.content, digest: bodyDigest({ messageType: event.messageType, rawContent: event.content }), mentions: event.mentions });
    });
    if (original === 'recalled') {
      await this.parts.core.inbox.update(inbox, { state: 'accepted', reason: 'colleague_suggestion', detail: '原消息已撤回' });
      return;
    }
    const name = original.name ?? await larkMemberName(this.state.service, config, event.chatId, senderOpenId);
    // 开了语音转文字的语音先占一个位置，转好后换成文字；没开时按附件处理。
    if (config.voiceTranscription === true && event.messageType === 'audio') original.blocked = 'transcribing';
    const link = original.blocked ? await this.state.service.getMessageLink(event.messageId).catch(() => undefined) : undefined;
    const item: SuggestionItem = { id: event.messageId, senderOpenId, ...(name ? { name } : {}), text: original.text, digest: original.digest,
      ...(addressed ? { addressed } : {}), ...(original.blocked ? { blocked: original.blocked } : {}), ...(link ? { link } : {}), ...(original.blocked === 'transcribing' ? { voice: event.content } : {}), state: 'pending' };
    const record = await this.append(config, { chatId: event.chatId, ...base,
      place: { messageId: event.messageId, ...(event.threadId ? { threadId: event.threadId } : {}), ...(event.rootId ? { rootId: event.rootId } : {}) } }, item);
    await this.parts.core.inbox.update(inbox, { state: 'accepted', reason: 'colleague_suggestion', suggestion: { card: record.id } });
    await this.advance(config, record.id);
  }

  private async append(config: StoredLarkConfig, base: Pick<SuggestionRecord, 'chatId' | 'sessionId' | 'taskId' | 'requester' | 'scopeId' | 'place'>, item: SuggestionItem): Promise<SuggestionRecord> {
    let page = 1;
    for (;;) {
      const id = suggestionId(config.appId, base.sessionId, base.taskId, page);
      if (!suggestionFits(await readSuggestions(this.store, config.appId, id), item)) { page++; continue; }
      const saved = await mutateSuggestions(this.store, config.appId, id, current => {
        if (!suggestionFits(current, item)) return undefined;
        const record: SuggestionRecord = current ?? { version: 1, id, status: 'open', appId: config.appId, ...base, revision: 0, items: [], runs: [] };
        // 同一条消息恢复时再走一遍不重复添加；同一个任务在原处重跑时重新开始记「结束」。
        const { ended: _ended, ...rest } = record;
        return { ...rest, items: record.items.some(old => old.id === item.id) ? record.items : [...record.items, item] };
      });
      // 读到写之间被别人放满了：重新看这一张还放不放得下。
      if (saved) return saved;
    }
  }

  /** 这一轮的真人发起人；机器人发起的，或查不到的，返回 undefined。 */
  private async requesterOf(config: StoredLarkConfig, chatId: string, sessionId: string, taskId: string): Promise<string | undefined> {
    const live = [...this.state.tasks.values()].find(task => task.runtimeTaskId === taskId && task.sessionId === sessionId && task.config.appId === config.appId && task.event.chatId === chatId);
    if (live) return isBotSenderType(live.event.senderType) ? undefined : live.event.senderOpenId;
    const { saved } = await this.calls.cardTaskFor(config.appId, sessionId, taskId);
    return saved?.app_id === config.appId && saved.chat_id === chatId && !isBotSenderType(saved.sender_type) ? saved.sender_open_id : undefined;
  }

  private async describe(config: StoredLarkConfig, input: { messageType: string; content: string; digest: string; mentions: LarkMessageEvent['mentions'] }): Promise<Original> {
    const parsed = await parsePrompt({ messageId: '', chatId: '', chatType: 'group', messageType: input.messageType, content: input.content, mentions: input.mentions }, this.state.botOpenId);
    const attachment = !['text', 'post', 'rich_text'].includes(input.messageType) || parsed.resources.length > 0 || parsed.commandPrefix !== undefined;
    const text = clipCodePoints(parsed.prompt, suggestionTextLimit);
    return { text, digest: input.digest, ...(attachment ? { blocked: 'attachment' as const } : text !== parsed.prompt ? { blocked: 'truncated' as const } : {}) };
  }

  /** 原消息此刻的内容；已撤回返回 'recalled'，暂时读不到则抛错。 */
  private async readOriginal(config: StoredLarkConfig, messageId: string, timeoutMs: number): Promise<Original | 'recalled'> {
    let message: LarkChatMessage;
    try { message = await withLarkContextReadTimeout(signal => this.state.service.getMessage(messageId, signal), '核对建议的原消息', timeoutMs); }
    catch (error) {
      if (error instanceof LarkServiceError && (error.code === 'LARK_MESSAGE_NOT_FOUND' || error.statusCode === 404 || error.upstreamCode === 230001)) return 'recalled';
      throw error;
    }
    if (message.deleted) return 'recalled';
    const described = await this.describe(config, { messageType: message.messageType, content: bodyOf(message), digest: bodyDigest(message), mentions: this.mentionsOf(config, message) });
    return { ...described, message, ...(message.sender.name?.trim() ? { name: message.sender.name.trim() } : {}) };
  }
  private mentionsOf(config: StoredLarkConfig, message: LarkChatMessage): LarkMessageEvent['mentions'] {
    return message.mentions.map(mention => {
      const self = mention.idType === 'app_id' ? mention.id === config.appId : Boolean(this.state.botOpenId) && mention.id === this.state.botOpenId;
      return { key: mention.key ?? '', name: mention.name ?? '', ...(self ? { ...(this.state.botOpenId ? { openId: this.state.botOpenId } : {}), mentionedType: 'bot' } : mention.idType === 'open_id' && mention.id ? { openId: mention.id } : {}) };
    });
  }

  /** 编辑事件：已列为建议、还没处理的，卡片换成新内容，旧按钮随指纹变化失效。返回 true 表示这条消息归建议处理。 */
  async edited(config: StoredLarkConfig, messageId: string): Promise<boolean> {
    const card = (await this.parts.core.inbox.lookup(config.appId, messageId))?.suggestion?.card;
    if (!card) return false;
    const item = (await readSuggestions(this.store, config.appId, card))?.items.find(old => old.id === messageId);
    // 由提出人单独执行的那条是普通请求，交给调用方按排队中的修改处理。
    if (item?.state === 'separate') return false;
    if (item?.state !== 'pending') return true;
    await this.refresh(config, card, item, await this.readOriginal(config, messageId, 5_000));
    await this.advance(config, card);
    return true;
  }

  /** 撤回事件：还没处理的那一条标成已撤回，不能再采纳。已经采纳的是发起人自己的请求，不受影响。 */
  async recalled(config: StoredLarkConfig, messageId: string) {
    const card = (await this.parts.core.inbox.lookup(config.appId, messageId))?.suggestion?.card;
    const item = card && (await readSuggestions(this.store, config.appId, card))?.items.find(old => old.id === messageId);
    if (!card || !item || item.state !== 'pending') return;
    await this.refresh(config, card, item, 'recalled');
    await this.advance(config, card);
  }

  private async refresh(config: StoredLarkConfig, id: string, shown: SuggestionItem, now: Original | 'recalled') {
    const link = now !== 'recalled' && now.blocked ? await this.state.service.getMessageLink(shown.id).catch(() => undefined) : undefined;
    return mutateSuggestions(this.store, config.appId, id, current => current && current.items.some(item => item.id === shown.id && item.state === 'pending' && item.digest === shown.digest) && (now === 'recalled' || now.digest !== shown.digest)
      ? { ...current, items: current.items.map(item => {
        if (item.id !== shown.id) return item;
        if (now === 'recalled') return { ...item, state: 'recalled' as const };
        const { blocked: _blocked, link: _link, voice: _voice, ...rest } = item;
        return { ...rest, text: now.text, digest: now.digest, ...(now.blocked ? { blocked: now.blocked } : {}), ...(link ? { link } : {}) };
      }) } : undefined);
  }

  /** 卡片按钮。只认回调里的操作人；按钮带的编号只用来定位，内容、身份和去向都以落库记录为准。 */
  async action(value: Record<string, unknown>, operator: string | undefined, context: ButtonSource | undefined): Promise<ButtonResult> {
    const appId = this.state.reconcileConfig?.appId;
    const action = value.dutydeck_suggestion as SuggestionAction;
    if (!appId || !operator || !context?.messageId || !context.chatId || typeof value.record !== 'string') return stale;
    try {
      const stored = await readLarkConfig(this.store, appId);
      if (!stored?.listening || this.state.stopped) return { type: 'warning', content: '机器人已停用，无法执行此操作。' };
      const record = await readSuggestions(this.store, appId, value.record);
      if (!record || record.chatId !== context.chatId || record.cardMessageId !== context.messageId) return stale;
      const redraw = () => void this.advance(stored, record.id);
      const item = action === 'adopt_all' ? undefined : record.items.find(old => old.id === value.item);
      if (action !== 'adopt_all' && !item) return stale;
      if (action === 'separate') {
        if (operator !== item!.senderOpenId) return { type: 'warning', content: '只有提出这条建议的人自己能让它单独执行。' };
        if (!item!.addressed) return stale;
      } else if (operator !== record.requester) return { type: 'warning', content: '只有这一轮任务的发起人能采纳或忽略建议。' };
      const chosen = action === 'adopt_all' ? record.items.filter(adoptable) : [item!];
      if (!chosen.length || chosen.some(old => old.state !== 'pending')) { redraw(); return { type: 'info', content: '这条建议已经处理过了。' }; }
      if (value.version !== (action === 'adopt_all' ? adoptAllDigest(record) : item!.digest)) { redraw(); return { type: 'warning', content: '建议的内容有变化，没有执行。请看最新的卡片再点一次。' }; }
      if (action === 'ignore') {
        const saved = await this.settle(record, chosen, 'ignored');
        redraw();
        return saved ? { type: 'success', content: '已忽略这条建议。' } : { type: 'info', content: '这条建议已经处理过了。' };
      }
      if (action !== 'adopt' && action !== 'adopt_all' && action !== 'separate') return stale;
      if (action === 'adopt' && item!.blocked) return stale;
      const refusal = await this.refusal(stored, record, operator);
      if (refusal) return { type: 'warning', content: refusal };
      const checked = await Promise.all(chosen.map(async old => ({ old, now: await this.readOriginal(stored, old.id, verifyTimeoutMs) })));
      const changed = checked.filter(({ old, now }) => now === 'recalled' || now.digest !== old.digest);
      if (changed.length) {
        for (const { old, now } of changed) await this.refresh(stored, record.id, old, now);
        redraw();
        return { type: 'warning', content: changed.some(({ now }) => now !== 'recalled') ? '原消息已经改过，没有执行。卡片会换成新内容，请看过后再点。' : '原消息已经撤回，没有执行。' };
      }
      const running = (await this.state.runtime.getTasks?.(record.sessionId))?.find(task => task.id === record.taskId && task.status === 'running');
      const separate = action === 'separate';
      const run: SuggestionRun = { messageId: `suggest_${jsonSha256([record.id, chosen.map(old => old.id), action]).slice(0, 24)}`, kind: separate ? 'separate' : 'adopt', operator, at: new Date().toISOString(),
        prompt: separate ? item!.text : adoptedPrompt(chosen), itemIds: chosen.map(old => old.id),
        ...(separate ? { source: sourceOf(checked[0]!.now as Original, this.mentionsOf(stored, (checked[0]!.now as Original).message!)) } : { target: { taskId: record.taskId, ...(running?.currentAttemptId ? { attemptId: running.currentAttemptId } : {}) } }) };
      if (!await this.settle(record, chosen, separate ? 'separate' : 'adopted', run)) { redraw(); return { type: 'info', content: '这条建议已经处理过了。' }; }
      redraw();
      const count = chosen.length > 1 ? ` ${chosen.length} 条建议` : '';
      return { type: 'success', content: separate ? '已作为你自己的新任务，当前任务结束后执行。' : running ? `已采纳${count}，正在送进当前任务。` : `已采纳${count}，会作为下一轮请求执行。` };
    } catch (error) {
      this.state.log.warn({ error, recordId: value.record, action }, '处理建议按钮失败');
      return { type: 'warning', content: '暂时核对不了原消息或权限，没有执行，请稍后再点。' };
    }
  }

  /** 操作人此刻还能不能在这个群里发起任务。提交后的那一轮还会按同样的规则再查一次。 */
  private async refusal(config: StoredLarkConfig, record: SuggestionRecord, operator: string): Promise<string | undefined> {
    const action: PolicyAction = 'task.create';
    if (!await this.parts.core.currentAccess(await this.resolved(config, record.chatId), record.chatId, 'group', operator, action, undefined, operator)) return '你现在没有在这个群里发起任务的权限，没有执行。';
    try { await this.parts.core.requireExecution('listener', action); }
    catch (error) { return error instanceof Error ? error.message : '机器人尚未获得运行权限。'; }
    return undefined;
  }

  /** 选中的几条都还没处理、内容也没变时一起改状态，连同要提交的请求一次落库；否则什么都不改。 */
  private settle(record: SuggestionRecord, chosen: SuggestionItem[], state: 'adopted' | 'ignored' | 'separate', run?: SuggestionRun) {
    return mutateSuggestions(this.store, record.appId, record.id, current => {
      if (!current || !chosen.every(old => current.items.some(item => item.id === old.id && item.state === 'pending' && item.digest === old.digest))) return undefined;
      return { ...current, items: current.items.map(item => chosen.some(old => old.id === item.id) ? { ...item, state } : item), runs: run ? [...current.runs, run] : current.runs };
    });
  }

  private resolved(config: StoredLarkConfig, chatId: string) {
    return this.state.groupManager ? this.state.groupManager.resolved(config, chatId) : Promise.resolve(config);
  }

  /** 任务结束：还有没处理的建议就告诉发起人。 */
  async taskEnded(config: StoredLarkConfig, taskId: string) {
    for (const record of await openSuggestions(this.store, config.appId)) if (record.taskId === taskId) await this.advance(config, record.id);
  }

  /** 周期对账和重启后：补上没提交的请求、没发的提醒和没更新的卡片。返回还没做完的条数。 */
  async reconcile(config: StoredLarkConfig): Promise<number> {
    let unresolved = 0;
    for (const record of await openSuggestions(this.store, config.appId)) {
      if (this.state.stopped) break;
      if (!await this.process(config, record.id)) unresolved++;
    }
    return unresolved;
  }

  private async advance(config: StoredLarkConfig, id: string) {
    if (!await this.process(config, id)) this.calls.scheduleReconcile();
  }

  /** 把一条记录推进到没有待办；返回 false 表示要稍后再试。同一条记录逐个处理，卡片不会倒退。 */
  private process(config: StoredLarkConfig, id: string): Promise<boolean> {
    return serialByKey(this.locks, id, async () => {
      try {
        let record = await readSuggestions(this.store, config.appId, id);
        if (!record || this.state.stopped) return true;
        for (const item of record.items) if (transcribing(item)) void this.transcribe(config, record, item);
        for (const run of record.runs) if (!run.submitted) await this.submit(config, record, run);
        record = await this.noteEnded(config, record);
        // 群变成不许响应的外部群后不再发卡、改卡；重新允许后由对账补上。
        if (!await this.parts.core.externalGroupDenied(config.appId, record.chatId)) await this.render(config, record);
        record = await readSuggestions(this.store, config.appId, id);
        if (record?.ended?.notice === 'due') await this.notifyEnded(config, record);
        await mutateSuggestions(this.store, config.appId, id, current => current && current.status === 'open' && current.ended?.notice === 'done' && current.renderedRevision === current.revision && current.runs.every(run => run.submitted) && !current.items.some(transcribing)
          ? { ...current, status: 'closed' } : undefined, true);
        this.renderFailures.delete(id);
        return true;
      } catch (error) {
        const failures = (this.renderFailures.get(id) ?? 0) + 1;
        this.renderFailures.set(id, failures);
        this.state.log.warn({ error, recordId: id, failures }, '同事建议的后续处理没做完，稍后重试');
        return failures >= maxRenderFailures;
      }
    });
  }

  /** 把一条语音建议转成文字；转不出来就写明，不能一键采纳。结果只写进还没处理的那一条，重启后由对账重新转。 */
  private async transcribe(config: StoredLarkConfig, record: SuggestionRecord, item: SuggestionItem) {
    if (this.voices.has(item.id)) return;
    this.voices.add(item.id);
    try {
      const event: LarkMessageEvent = { ...this.eventAt(record, item.senderOpenId), messageId: item.id, replyMessageId: undefined, messageType: 'audio', content: item.voice ?? '' };
      const { prompt, resources } = await parsePrompt(event, this.state.botOpenId);
      const effective = await this.resolved(config, record.chatId);
      const resource = effective.voiceTranscription === true ? larkVoiceResource({ event, resources }) : undefined;
      const outcome = resource && await transcribeLarkVoice(this.state, { event, config: effective, prompt, turn: 1, contextReadAbort: new AbortController() }, resource)
        .catch(error => { this.state.log.warn({ error, messageId: item.id }, '转写语音建议失败'); return undefined; });
      if (this.state.stopped) return;
      const full = outcome && 'prompt' in outcome ? outcome.prompt : '';
      const text = clipCodePoints(full, suggestionTextLimit);
      const saved = await mutateSuggestions(this.store, record.appId, record.id, current => current && current.items.some(old => old.id === item.id && transcribing(old))
        ? { ...current, items: current.items.map(old => {
          if (old.id !== item.id) return old;
          const { blocked: _blocked, voice: _voice, ...rest } = old;
          return { ...rest, text, ...(!full ? { blocked: 'voice' as const } : text !== full ? { blocked: 'truncated' as const } : {}) };
        }) } : undefined);
      if (saved) await this.advance(config, record.id);
    } catch (error) {
      this.state.log.warn({ error, messageId: item.id }, '保存语音建议的文字失败，稍后重试');
      this.calls.scheduleReconcile();
    } finally { this.voices.delete(item.id); }
  }

  private async noteEnded(config: StoredLarkConfig, record: SuggestionRecord): Promise<SuggestionRecord> {
    if (record.ended) return record;
    const task = await readLarkRuntimeTask(this.state.runtime, record.sessionId, record.taskId);
    if (task && !terminalStatuses.has(task.status)) return record;
    const pending = record.items.some(item => item.state === 'pending');
    return await mutateSuggestions(this.store, config.appId, record.id, current => current && !current.ended
      ? { ...current, ended: { at: new Date().toISOString(), notice: current.items.some(item => item.state === 'pending') ? 'due' : 'done' } } : undefined, !pending) ?? (await readSuggestions(this.store, config.appId, record.id))!;
  }

  /** 每次任务结束只提醒一次；话题静音时只更新卡片，不另发提醒。 */
  private async notifyEnded(config: StoredLarkConfig, record: SuggestionRecord): Promise<SuggestionRecord> {
    const pending = record.items.filter(item => item.state === 'pending').length;
    const event = this.eventAt(record, record.requester);
    if (pending && !larkRecoveryNoticeExpired(Date.parse(record.ended!.at)) && !await isTopicMuted(this.store, record.appId, event)) {
      const { mention } = larkNotice('ask_card', await this.resolved(config, record.chatId), event);
      if (!await this.parts.core.withholdNotice({ appId: record.appId, chatId: record.chatId, openId: record.requester, sessionId: record.sessionId }, `suggest:${record.id}`,
        `你的一个任务已经结束，还有 ${pending} 条同事的建议没处理；群重新允许响应后才能在建议卡上采纳。`)) await sendTaskCard(this.state.service, event, { state: 'running', statusLabel: '等待采纳', awaitingHuman: true, readOnly: true, retryable: false, taskId: record.id, taskName: '还有建议没处理',
        markdown: `${mention ? `${mention}\n\n` : ''}**任务已经结束，还有 ${pending} 条同事的建议没处理。**\n\n在上面的建议卡上点「采纳」，会作为下一轮请求执行；不处理就不会执行。`,
        idempotencyKey: `suggest_end_${record.id}`.slice(0, 50) }, this.state.log);
    }
    return await mutateSuggestions(this.store, record.appId, record.id, current => current?.ended ? { ...current, ended: { ...current.ended, notice: 'done' } } : undefined, true) ?? record;
  }

  private eventAt(record: SuggestionRecord, sender: string): LarkMessageEvent {
    return { messageId: record.place.messageId, chatId: record.chatId, chatType: 'group', messageType: 'text', content: '', mentions: [], senderOpenId: sender, senderType: 'user',
      ...(record.cardMessageId ? { replyMessageId: record.cardMessageId } : {}), ...(record.place.threadId ? { threadId: record.place.threadId } : {}), ...(record.place.rootId ? { rootId: record.place.rootId } : {}) };
  }

  /** 首次发卡，之后原位更新同一张；渲染期间又有变化就接着画最新的。 */
  private async render(config: StoredLarkConfig, initial: SuggestionRecord) {
    let record: SuggestionRecord | undefined = initial;
    while (record && record.renderedRevision !== record.revision) {
      const current: SuggestionRecord = record;
      const pending = current.items.some(item => item.state === 'pending');
      const event = this.eventAt(current, current.requester);
      const { mention } = larkNotice('ask_card', await this.resolved(config, current.chatId), event);
      const card = { state: pending ? 'running' as const : 'completed' as const, statusLabel: pending ? '等待采纳' : '已处理', ...(pending ? { awaitingHuman: true } : {}), readOnly: true, retryable: false,
        taskId: current.id, taskName: '同事的建议', elements: suggestionElements(current, mention) };
      let messageId = current.cardMessageId;
      if (messageId) {
        try { await this.state.service.update({ ...card, messageId }); }
        catch (error) {
          // 卡片被撤回或过期改不了：重发一张，只重发两次。
          if (!isLarkDeterministicFailure(error) || (current.resend ?? 0) >= 2) throw error;
          record = await mutateSuggestions(this.store, current.appId, current.id, latest => {
            if (!latest) return undefined;
            const { cardMessageId: _gone, ...rest } = latest;
            return { ...rest, resend: (latest.resend ?? 0) + 1 };
          });
          continue;
        }
      } else messageId = (await sendTaskCard(this.state.service, event, { ...card, idempotencyKey: `suggest_${current.resend ?? 0}_${current.id}`.slice(0, 50) }, this.state.log)).messageId;
      record = await mutateSuggestions(this.store, current.appId, current.id, latest => latest && { ...latest, cardMessageId: messageId!, renderedRevision: current.revision }, true);
    }
  }

  /**
   * 提交一条采纳或单独执行的请求：先登记入站记录（编号固定，重复登记不生效），再走普通建任务流程。
   * 采纳的以发起人的身份执行、挂在建议卡下面；单独执行的以提出人的身份执行、挂在原消息下面。
   */
  private async submit(config: StoredLarkConfig, record: SuggestionRecord, run: SuggestionRun) {
    const base = { chatId: record.chatId, chatType: 'group', ...(record.place.threadId ? { threadId: record.place.threadId } : {}), ...(record.place.rootId ? { rootId: record.place.rootId } : {}),
      createTime: String(Date.parse(run.at)), senderOpenId: run.operator, senderType: 'user' };
    let event: LarkMessageEvent;
    let request: NonNullable<LarkInboxRecord['request']>;
    if (run.kind === 'adopt') {
      event = { ...base, messageId: run.messageId, ...(record.cardMessageId ? { replyMessageId: record.cardMessageId } : {}), messageType: 'text', content: JSON.stringify({ text: run.prompt }), mentions: [],
        authorization: { strength: 'explicit', via: 'suggestion_adopted' } };
      request = { prompt: run.prompt, scopeId: record.scopeId, resources: [] };
    } else {
      event = { ...base, ...run.source!, messageId: run.messageId, replyMessageId: run.itemIds[0]!, authorization: { strength: 'explicit', via: 'mention' } };
      const parsed = await parsePrompt(event, this.state.botOpenId);
      request = { prompt: parsed.prompt, scopeId: record.scopeId, resources: parsed.resources };
    }
    const seeded = await this.parts.core.inbox.seed(record.appId, event, request, { suggestion: { card: record.id, run: true }, ...(run.target ? { supplement: run.target } : {}) });
    await mutateSuggestions(this.store, record.appId, record.id, current => current && { ...current, runs: current.runs.map(item => item.messageId === run.messageId ? { ...item, submitted: true as const } : item) }, true);
    if (seeded) void this.parts.intake.handle(event, config).catch(error => this.state.log.error({ error, messageId: event.messageId }, '执行采纳的建议失败'));
  }
}

const sourceOf = (original: Original, mentions: LarkMessageEvent['mentions']) => ({ messageType: original.message!.messageType, content: bodyOf(original.message!), mentions });
/** 语音按文件编号认，不看原始内容里的其他字段；语音不能编辑，只会撤回。 */
function bodyDigest(message: { messageType: string; rawContent: string }) {
  if (message.messageType !== 'audio') return messageBodyDigest(message);
  let key: unknown;
  try { key = (JSON.parse(message.rawContent) as { file_key?: unknown }).file_key; } catch { /* 读不懂时按整段内容认 */ }
  return typeof key === 'string' ? jsonSha256(['audio', key]) : messageBodyDigest(message);
}
const bodyOf = (message: LarkChatMessage) => message.messageType === 'text' ? unwrapEditedTextContent(message.rawContent) : message.rawContent;
