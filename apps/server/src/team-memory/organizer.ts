// 每天 0 点把攒下的群消息整理成条目，平时不调用模型。很多群只有几条发言，所以按机器人合批、批内按群分段；全进程同时只跑一批。
// 结果和「已整理」在一个事务里写入，中途退出就等于没做，重启后接着来。
import { RuntimeError, type StoredLarkConfig, type TeamMemoryChatQueue, type TeamMemoryItem, type TeamMemoryMessage, type TeamMemoryOperation, type TeamMemoryOrganizeStart, type TeamMemoryOverview, type TeamMemoryQueueSelect } from '@dutydeck/shared';
import { readChatFacts } from '../bots/group-facts.js';
import { isQuestion, parseOperations, parseVerdicts } from './checks.js';
import { extractionPrompt, reviewPrompt, type OrganizeMaterial, type PromptGroup, type PromptMessage } from './prompts.js';
import { reasonOf, type TeamMemory } from './service.js';
import { beijing, dateOf } from './view.js';

export interface TeamMemoryAgent {
  /** 这个机器人用哪个 Agent 整理；不能用时 ready 为 false，reason 是给人看的说明。 */
  resolve(config: StoredLarkConfig): Promise<TeamMemoryOverview['organizer']>;
  /** 本月额度用完时的说明；这时先不整理，不算失败。 */
  refusal(appId: string): Promise<string | undefined>;
  /** 跑一次没有任何工具的提示词，返回最终文字；返回前会话已经停掉。 */
  run(input: { agentId: string; model?: string; appId: string; prompt: string; signal: AbortSignal }): Promise<string>;
}
const minuteMs = 60_000, hourMs = 60 * minuteMs, dayMs = 24 * hourMs;
const batchSize = 40;
const messageChars = 1_500, batchChars = 24_000, contextPerGroup = 5, contextChars = 500, relatedItems = 30;
/** 失败的当晚隔这么久各再试一次，还不行就留到下一个 0 点。 */
const retryDelays = [10 * minuteMs, 20 * minuteMs, 40 * minuteMs];
const giveUpMs = 7 * dayMs, staleMs = 14 * dayMs;

/** 一次整理：处理 through 及之前收到的消息。round 是已经重试过几遍，at 是下一遍什么时候开始。 */
interface Run { through: number; round: number; at: number }
const capCodes = new Set(['USAGE_CAP_EXCEEDED', 'USAGE_BACKGROUND_CAP_EXCEEDED']);
interface BatchGroup { chatId: string; name?: string; context: TeamMemoryMessage[]; messages: TeamMemoryMessage[] }

export class TeamMemoryOrganizer {
  private readonly controller = new AbortController();
  private running: string | undefined;
  private tail: Promise<void> | undefined;
  private prunedAt = 0;
  private readonly runs = new Map<string, Run>();
  constructor(private readonly memory: TeamMemory, private readonly agent: TeamMemoryAgent) {}

  /** 每分钟看一次有没有到时间的整理；上一轮还没跑完时直接沿用它，保证同时只有一批。 */
  tick(): Promise<void> { return this.tail ??= this.work().finally(() => { this.tail = undefined; }); }
  async close() { this.controller.abort(new RuntimeError('TEAM_MEMORY_STOPPED', '服务正在停止。', 503)); await this.tail?.catch(() => undefined); }

  /** 立即整理此刻为止收到的消息，和 0 点那次走同一条路。只负责开始，不等跑完。 */
  async organize(appId: string): Promise<TeamMemoryOrganizeStart> {
    const { store, log } = this.memory.options, config = await this.memory.bot(appId);
    const organizer = await this.agent.resolve(config), refusal = organizer.ready ? await this.agent.refusal(appId) : organizer.reason ?? '没有可以用来整理的 Agent。';
    if (refusal) throw new RuntimeError('TEAM_MEMORY_AGENT_UNAVAILABLE', refusal, 409);
    const now = this.memory.now(), pending = store.chats(appId).reduce((sum, chat) => sum + chat.pending, 0);
    if (!pending) return { pending };
    // 正在整理或在等重试的，直接把范围扩大到现在。
    this.runs.set(appId, Object.assign(this.runs.get(appId) ?? {}, { through: now, round: 0, at: now }));
    void this.tick().catch(error => log.warn({ error, appId }, '整理团队记忆出错，稍后重试'));
    return { pending };
  }

  async overview(appId: string): Promise<TeamMemoryOverview> {
    const config = await this.memory.bot(appId), now = this.memory.now(), retryAt = this.runs.get(appId)?.at ?? 0;
    return { ...await this.memory.overview(config), organizer: await this.agent.resolve(config), running: this.running === appId, nextRunAt: retryAt > now ? retryAt : new Date(now).setHours(24, 0, 0, 0) };
  }

  private async work() {
    const { store, channel, log } = this.memory.options, { signal } = this.controller;
    const now = this.memory.now(), midnight = new Date(now).setHours(0, 0, 0, 0), bots = await channel.bots();
    if (now - this.prunedAt > hourMs) { store.prune(now); this.prunedAt = now; }
    for (const { appId } of bots) {
      store.expire(appId, { today: dateOf(now), staleBefore: now - staleMs, now });
      // 0 点时服务没开着的，启动后在这里补上；同一天整理过就不再跑。
      if ((store.runState(appId).organizedThrough ?? 0) < midnight && (this.runs.get(appId)?.through ?? 0) < midnight) this.runs.set(appId, { through: midnight, round: 0, at: now });
    }
    for (let due; (due = [...this.runs].find(([, run]) => run.at <= this.memory.now())) && !signal.aborted;) {
      const [appId, run] = due;
      try { await this.round(appId, run); }
      catch (error) {
        if (signal.aborted) return;
        run.at = this.memory.now() + retryDelays[0]!;
        log.warn({ error, appId }, '整理团队记忆出错，稍后重试');
      }
    }
  }

  /** 把范围内的消息分批过一遍；一批失败不影响后面的，等全部过完再隔一会儿重试失败的。 */
  private async round(appId: string, run: Run) {
    const { store, channel } = this.memory.options, since = this.memory.now();
    for (let first = true; ; first = false) {
      this.controller.signal.throwIfAborted();
      const config = await channel.bot(appId);
      if (!config) { this.runs.delete(appId); return; }
      const { through } = run, select = { queuedBefore: through, failedBefore: since }, ready = await this.settle(config, select, first);
      // 途中要求立即整理的，范围已经扩大，接着看。
      if (!ready.length && run.through === through) break;
      if (!ready.length) continue;
      const organizer = await this.agent.resolve(config);
      if (!organizer.ready || await this.agent.refusal(appId)) return this.postpone(appId, run);
      this.running = appId;
      try { await this.batch(config, organizer, ready, select); }
      catch (error) {
        if (!capCodes.has((error as { code?: string })?.code ?? '')) throw error;
        return this.postpone(appId, run);
      } finally { this.running = undefined; }
    }
    if (run.round < retryDelays.length && store.chats(appId, { queuedBefore: run.through }).some(chat => chat.failing)) run.at = this.memory.now() + retryDelays[run.round++]!;
    else { this.runs.delete(appId); store.organized(appId, run.through); }
  }

  /** 没有可用的 Agent 或额度用完：不算失败，消息留着，过一阵再看。 */
  private postpone(appId: string, run: Run) { this.memory.options.store.postpone(appId); run.at = this.memory.now() + hourMs; }

  /** 清掉已停用和外部群的消息，再核实一遍各群还是不是内部群；返回可以整理的群，等得最久的在前。 */
  private async settle(config: StoredLarkConfig, select: TeamMemoryQueueSelect, verify: boolean): Promise<TeamMemoryChatQueue[]> {
    const { store } = this.memory.options, { groups } = this.memory, { appId } = config, now = this.memory.now();
    const ready: TeamMemoryChatQueue[] = [], unconfirmed: string[] = [];
    for (const chat of store.chats(appId, select)) {
      let state = await groups.state(config, chat.chatId);
      if (verify && !['off', 'external'].includes(state) && chat.pending) state = await groups.verify(config, chat.chatId, { waitMs: 2_000 });
      if (state === 'off' || state === 'external') store.discard(appId, chat.chatId);
      else if (state === 'unconfirmed') unconfirmed.push(chat.chatId);
      else if (chat.pending) ready.push(chat);
    }
    store.drop({ appId, chatIds: unconfirmed, queuedBefore: now - giveUpMs, error: '一直没能确认消息所在的群是不是内部群。', now });
    return ready;
  }

  /** 从等得最久的群开始凑一批：补充说明相同的群才放一起，一个群的发言尽量整个放进来。 */
  private pick(config: StoredLarkConfig, ready: TeamMemoryChatQueue[], select: TeamMemoryQueueSelect): { guidance: string[]; groups: BatchGroup[] } {
    const { store } = this.memory.options, { appId } = config;
    const guidanceOf = (chatId: string) => this.memory.providers(appId, chatId).map(({ provider }) => provider.guidance.trim()).filter(Boolean);
    const guidance = guidanceOf(ready[0]!.chatId), groups: BatchGroup[] = [];
    // 反复失败的逐次减半，免得一条整理不了的消息拖住同批的其他消息。
    const size = Math.max(1, batchSize >> Math.max(0, ready[0]!.attempts - 1));
    let count = 0, chars = 0;
    for (const { chatId, pending } of ready) {
      if (count && (count + pending > size || JSON.stringify(guidanceOf(chatId)) !== JSON.stringify(guidance))) continue;
      const messages = store.pending(appId, chatId, select, size), length = (message: TeamMemoryMessage) => Math.min(message.text.length, messageChars);
      const total = messages.reduce((sum, message) => sum + length(message), 0);
      // 放不下就到此为止，不再往后翻，免得每批都把后面的群读一遍。
      if (count && chars + total > batchChars) break;
      // 一个群自己就超长时先整理前一段，剩下的留给下一批。
      let used = 0;
      const taken = messages.filter((message, index) => { used += length(message); return !index || used <= batchChars; });
      groups.push({ chatId, messages: taken, context: store.context(appId, chatId, [...new Set(taken.map(message => message.topic))], contextPerGroup).map(message => clip(message, contextChars)) });
      count += taken.length; chars += Math.min(total, batchChars);
      if (count >= size) break;
    }
    return { guidance, groups };
  }

  private async batch(config: StoredLarkConfig, organizer: TeamMemoryOverview['organizer'], ready: TeamMemoryChatQueue[], select: TeamMemoryQueueSelect) {
    const { store, log, channel, config: repository } = this.memory.options, { appId } = config, { signal } = this.controller;
    const { guidance, groups } = this.pick(config, ready, select);
    // 一次整理可能跑几个小时，这一批的群再核实一遍。
    for (const { chatId } of groups) await this.memory.groups.verify(config, chatId, { waitMs: 2_000 });
    const { passed, rejected: skipped } = await this.memory.screen(appId, groups.flatMap(group => group.messages));
    if (skipped.length) store.skip(appId, skipped);
    for (const group of groups) group.messages = group.messages.filter(message => passed.includes(message.messageId));
    const messages = groups.flatMap(group => group.messages), all = groups.flatMap(group => [...group.context, ...group.messages]);
    // 这一批还能用的消息，只减不增：每次交出内容和写入之前去掉停用的群和撤回的消息，中途又恢复的留到下一批。
    let live = new Set(all.map(message => message.messageId));
    const narrow = async () => { live = await this.memory.usable(appId, all.filter(message => live.has(message.messageId))); };
    const liveIds = () => messages.map(message => message.messageId).filter(id => live.has(id));
    try {
      const run = (prompt: string) => this.agent.run({ agentId: organizer.agentId!, ...(organizer.model ? { model: organizer.model } : {}), appId, prompt, signal });
      const chatNames: Record<string, string> = {};
      for (const group of groups) { const name = (await readChatFacts(repository, appId, group.chatId))?.name; if (name) group.name = chatNames[group.chatId] = name; }
      const names = await channel.names(config, groups.map(({ chatId, context, messages }) => ({ chatId, openIds: [...new Set([...context, ...messages].flatMap(message => message.senderId ?? []))] }))).catch(() => ({}));
      const related = await this.related(config, messages);
      const today = dateOf(this.memory.now()), ids = new Map(messages.map((message, index) => [`m${index + 1}`, message]));
      // 插件只收到此刻还有可用消息的群的名字。
      await narrow();
      for (const group of groups) if (group.name && group.messages.some(message => live.has(message.messageId))) group.name = this.memory.chatName(appId, group.chatId, group.name);
      const visible = async () => this.memory.groups.visible(await this.memory.bot(appId), related.flatMap(item => store.get(appId, item.number) ?? []));
      const latest = async () => {
        const items = await visible(); await narrow();
        const material: OrganizeMaterial = { today, guidance, groups: describe(groups, names, live),
          items: items.map(({ number, kind, status, content, until, untilText }) => ({ number, kind, status, content, ...(until ? { until } : {}), ...(untilText ? { untilText } : {}) })) };
        return { material, targets: new Map(items.map(item => [item.number, item.kind])) };
      };
      const before = await latest();
      if (!liveIds().length) return;
      const { accepted: extracted, rejected } = parseOperations(await run(extractionPrompt(before.material)), { today, targets: before.targets,
        messages: new Map([...ids].filter(([, message]) => live.has(message.messageId)).map(([id, message]) => [id, message.text])) });
      const after = await latest();
      // 有一条来源失效就整条不要：正文可能正是从它来的。
      const supported = (operation: TeamMemoryOperation, targets: { has(number: number): boolean }) => operation.sources.every(id => live.has(ids.get(id)!.messageId)) && (operation.target === undefined || targets.has(operation.target));
      const accepted = extracted.filter(operation => supported(operation, after.targets));
      const verdicts = accepted.length ? parseVerdicts(await run(reviewPrompt(after.material, accepted)), accepted.length) : [];
      signal.throwIfAborted();
      // 两次调用要几分钟，期间开关可能关了、群可能变成外部群：写入前重新核对，停用的群的消息出队后就不能再当来源。
      const current = await this.memory.bot(appId);
      for (const { chatId } of groups) if (['off', 'external'].includes(await this.memory.groups.verify(current, chatId, { waitMs: 2_000 }))) store.discard(appId, chatId);
      const targets = new Set((await visible()).map(item => item.number)); await narrow();
      const operations = accepted.filter((operation, index) => verdicts[index] && supported(operation, targets))
        .map(operation => ({ ...operation, sources: operation.sources.map(id => ids.get(id)!.messageId) }));
      store.commit({ appId, messageIds: liveIds(), questions: messages.filter(message => isQuestion(message.text)).map(message => message.messageId), operations, names, chatNames, now: this.memory.now() });
      if (rejected.length) log.warn({ appId, rejected }, '团队记忆的部分提取结果没有通过检查，已丢弃');
    } catch (error) {
      // 停服打断的、额度刚好用完的不算失败，消息留着下次再来。
      if (signal.aborted || capCodes.has((error as { code?: string })?.code ?? '')) throw error;
      const now = this.memory.now(), reason = reasonOf(error), messageIds = liveIds();
      const dropped = store.failed({ appId, messageIds, error: reason, dropBefore: now - giveUpMs, now });
      log.warn({ appId, messages: messageIds.length, dropped, reason }, dropped ? '团队记忆一直整理失败，已丢弃失败超过 7 天的消息' : '整理团队记忆失败，消息留着稍后重试');
    }
  }

  /** 交给模型比对的已有条目：每条消息各找几条最像的，此刻可见的才给。 */
  private async related(config: StoredLarkConfig, messages: TeamMemoryMessage[]): Promise<TeamMemoryItem[]> {
    const { store } = this.memory.options, found = new Map<number, TeamMemoryItem>(), each = 5;
    const ranked = messages.map(message => store.search(config.appId, message.text, each).map(({ item }) => item));
    for (let rank = 0; rank < each; rank++) for (const items of ranked) if (items[rank]) found.set(items[rank]!.number, items[rank]!);
    return (await this.memory.groups.visible(config, [...found.values()])).slice(0, relatedItems);
  }
}

const clip = (message: TeamMemoryMessage, limit: number): TeamMemoryMessage => message.text.length > limit ? { ...message, text: `${message.text.slice(0, limit)}…` } : message;

/** 编号按整批排好，再去掉不在 usable 里的，提取和复核用的编号才对得上。 */
function describe(groups: BatchGroup[], names: Record<string, string>, usable: Set<string>): PromptGroup[] {
  const all = groups.flatMap(group => [...group.context, ...group.messages]), speakers = [...new Set(all.map(message => message.senderId ?? ''))];
  // 只有一条的话题不标，免得满屏编号。
  const topics = [...new Set(all.map(message => message.topic))].filter(topic => all.filter(message => message.topic === topic).length > 1);
  let context = 0, current = 0;
  const row = (id: string, message: TeamMemoryMessage): PromptMessage => ({
    id, at: beijing(message.sentAt).toISOString().slice(0, 16).replace('T', ' '), speaker: names[message.senderId ?? ''] ?? `成员${speakers.indexOf(message.senderId ?? '') + 1}`,
    ...(topics.includes(message.topic) ? { topic: `t${topics.indexOf(message.topic) + 1}` } : {}), text: message.text
  });
  const rows = (messages: TeamMemoryMessage[], next: () => string) => messages.map(message => ({ id: next(), message })).filter(({ message }) => usable.has(message.messageId)).map(({ id, message }) => row(id, message));
  return groups.map(group => ({ name: group.name ?? '（不知道群名）', context: rows(group.context, () => `c${++context}`), messages: rows(group.messages.map(message => clip(message, messageChars)), () => `m${++current}`) })).filter(group => group.messages.length);
}
