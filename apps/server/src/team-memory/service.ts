// 团队记忆的收集、查询和管理。谁能看到什么都在这里判断，提示词和 Agent 改不了；整理在 organizer.ts，每周确认卡在 digest.ts。
import { errorMessage, RuntimeError, teamMemoryLiveStatuses, type ConfigRepository, type StoredLarkConfig, type TeamMemoryAction, type TeamMemoryActor, type TeamMemoryBackfill, type TeamMemoryItem, type TeamMemoryKind, type TeamMemoryList, type TeamMemoryMessage, type TeamMemoryOverview, type TeamMemoryRepository, type TeamMemoryStatus, type TeamMemoryView } from '@dutydeck/shared';
import { chatFactsPrefix, groupOptionsPrefix, parseChatFacts, parseGroupOptions, readChatFacts } from '../bots/group-facts.js';
import { looksLikeLarkMemoryCredential, looksLikeLarkMemoryInjection } from '../memory/content.js';
import type { PluginHost } from '../plugins/host.js';
import { callWithDeadline } from '../plugins/scenario-providers.js';
import { scopeApplies } from '../plugins/scope.js';
import type { RegisteredTeamMemoryProvider } from '../plugins/team-memory-providers.js';
import { groupState, TeamMemoryGroups, type TeamMemorySenderTenant } from './groups.js';
import { dateOf, itemLines, outdated } from './view.js';

/** 一条群里真人发的、有文字的消息；机器人消息和 / 命令在飞书侧已经去掉。 */
export interface TeamMemoryIncoming {
  chatId: string; messageId: string; senderId?: string; text: string; rootId?: string; threadId?: string; sentAt: number;
  actor?: TeamMemorySenderTenant;
}
/** 团队记忆要飞书侧做的事，由 service.ts 组装时接上。 */
export interface TeamMemoryChannel {
  /** 本进程正在监听的机器人。 */
  bots(): Promise<StoredLarkConfig[]>;
  bot(appId: string): Promise<StoredLarkConfig | undefined>;
  refresh: ConstructorParameters<typeof TeamMemoryGroups>[0]['refresh'];
  isAdmin(appId: string, openId: string): Promise<boolean>;
  /** 这些人的名字，按 open_id；查不到的不返回。 */
  names(config: StoredLarkConfig, people: Array<{ chatId: string; openIds: string[] }>): Promise<Record<string, string>>;
  /** 收件记录里这个时间之后的群消息，回填用。 */
  history(config: StoredLarkConfig, since: number): Promise<TeamMemoryIncoming[]>;
}
export interface TeamMemoryOptions {
  store: TeamMemoryRepository;
  config: ConfigRepository;
  channel: TeamMemoryChannel;
  host?: Pick<PluginHost, 'teamMemoryProviders' | 'bindings'>;
  log: { warn(details: Record<string, unknown>, message: string): void };
  now?(): number;
}
/** 谁在哪里查。群里查看本群生不生效；私聊只有机器人管理员能查。 */
export interface TeamMemoryViewer { chatId: string; group: boolean; requester?: string }

const acceptTimeoutMs = 2_000;
const injectionBudget = 1_200, injectionGroups = 8;
/** 和存储里原文保留的天数一致。 */
const recentDays = 7, recentMessages = 3_000;
/** 几乎每句话都有的二字词，只靠它们碰上不算相关。 */
const commonWords = new Set('一下 一个 这个 那个 这些 那些 什么 怎么 为什 么样 如何 是否 是不 不是 可以 需要 有没 没有 现在 今天 昨天 明天 已经 还是 还有 就是 因为 所以 如果 但是 我们 你们 他们 大家 帮我 帮忙 看下 看看 看一 请问 问题 问下 情况 处理 时候 的是 了吗 吗的 知道 一直 目前 进行 the and for with this that what how why can you please is are http https com service server error'.split(' '));

export class TeamMemory {
  readonly groups: TeamMemoryGroups;
  readonly now: () => number;
  /** 收集途中到达的撤回：消息还没入队，存储里没有可删的，靠它挡住。 */
  private readonly recalled = new Set<string>();
  private readonly providerErrors = new Map<string, { at: number; message: string }>();
  constructor(readonly options: TeamMemoryOptions) {
    this.now = options.now ?? Date.now;
    this.groups = new TeamMemoryGroups({ config: options.config, refresh: options.channel.refresh, now: this.now });
  }

  // —— 收集 ——

  /** 新建的群可能还没核实过是不是内部群：先入队，再触发核实；是外部群就删掉。整理之前会再看一次，那时才交给插件判断。 */
  async collect(config: StoredLarkConfig, message: TeamMemoryIncoming): Promise<boolean> {
    const { appId } = config, { chatId, messageId, actor } = message;
    if (!readable(message) || ['off', 'external'].includes(await this.groups.state(config, chatId)) || this.recalled.has(messageId)) return false;
    // 别的租户的人发言就说明是外部群，这一条不落库。
    const added = !foreign(actor) && this.options.store.enqueue([queued(appId, message)], this.now()) > 0;
    if (!['off', 'external'].includes(await this.groups.verify(config, chatId, actor ? { actor } : {}))) return added;
    this.options.store.discard(appId, chatId);
    return false;
  }

  /** 撤回不看开关：关掉之后撤回的，原话一样要删。 */
  recall(appId: string, messageId: string): void {
    this.recalled.add(messageId);
    if (this.recalled.size > 2_000) this.recalled.delete(this.recalled.values().next().value!);
    this.options.store.recall(appId, messageId, this.now());
  }

  /** 对这个群生效的插件来源：安装范围包括这个机器人就算，不用绑定；本群（没有就看机器人）的绑定被停用时除外。 */
  providers(appId: string, chatId: string): RegisteredTeamMemoryProvider[] {
    const { host } = this.options;
    return this.installed(appId).filter(({ id, plugin }) => {
      try { return host!.bindings.select(plugin, { botAppId: appId, chatId })?.enabled !== false; }
      catch { this.providerFailed(id, '插件绑定读不出来，来源暂时不用。'); return false; }
    });
  }
  /** 安装范围包括这个机器人的来源；没加载成功的插件不在里面。 */
  private installed(appId: string): RegisteredTeamMemoryProvider[] {
    return [...this.options.host?.teamMemoryProviders.values() ?? []].filter(entry => scopeApplies(entry.scope, { botAppId: appId }));
  }
  private providerFailed(id: string, message: string) {
    // 同一个原因会接连出现很多次，日志只记第一次。
    if (this.providerErrors.get(id)?.message !== message) this.options.log.warn({ provider: id }, `团队记忆的插件来源：${message}`);
    this.providerErrors.set(id, { at: this.now(), message });
  }
  /** 交给模型看的群名：对这个群生效的插件依次改写，出错或返回空的就用传进去的名字。日志不带群名。 */
  chatName(appId: string, chatId: string, name: string): string {
    for (const { id, provider } of this.providers(appId, chatId)) {
      if (!provider.chatName) continue;
      try {
        // 插件可能返回别的东西，不按类型声明想当然；误写成异步又失败的，也不能变成没人处理的拒绝。
        const next: unknown = provider.chatName(name);
        if (typeof next === 'string' && next.trim()) { name = next; continue; }
        void Promise.resolve(next).catch(() => undefined);
        this.providerFailed(id, '改写群名时返回的不是文字或是空的，已用原群名。');
      } catch { this.providerFailed(id, '改写群名时出错，已用原群名。'); }
    }
    return name;
  }
  /** 此刻还能交给插件或模型的消息编号：群仍然生效、是内部群，消息没被撤回。 */
  async usable(appId: string, messages: TeamMemoryMessage[]): Promise<Set<string>> {
    const config = await this.options.channel.bot(appId), on = new Set<string>();
    if (config) for (const chatId of new Set(messages.map(message => message.chatId))) if (await this.groups.state(config, chatId) === 'on') on.add(chatId);
    return new Set(this.options.store.intact(appId, messages.filter(message => on.has(message.chatId)).map(message => message.messageId)));
  }
  /** 逐条问插件，返回通过的和不用看的消息编号。插件明确返回 false 才算不用看，出错或超时按接受处理；等插件的时候群停用了、消息撤回了，就不再给它，两边都不算。 */
  async screen(appId: string, messages: TeamMemoryMessage[]): Promise<{ passed: string[]; rejected: string[] }> {
    // 超时过的插件这一遍不再等它。
    const result = { passed: [] as string[], rejected: [] as string[] }, stuck = new Set<string>();
    for (const message of messages) {
      const { chatId, messageId, text, topic, threadId, sentAt } = message;
      const input = { chatId, messageId, text, ...(topic === messageId ? {} : { rootId: topic }), ...(threadId ? { threadId } : {}), sentAt: new Date(sentAt).toISOString() };
      let outcome: keyof typeof result | undefined = 'passed';
      for (const { id, provider } of this.providers(appId, chatId)) {
        if (!provider.accept || stuck.has(id)) continue;
        if (!(await this.usable(appId, [message])).size) { outcome = undefined; break; }
        const answer = await callWithDeadline(() => provider.accept!({ ...input }), acceptTimeoutMs);
        // 插件可能返回别的东西，不按类型声明想当然。
        const verdict: unknown = answer.status === 'ok' ? answer.value : undefined;
        if (verdict === false) { outcome = 'rejected'; break; }
        if (verdict === true) continue;
        const reason = answer.status === 'timeout' ? `超过 ${acceptTimeoutMs / 1000} 秒没有返回` : answer.status === 'error' ? '判断时出错' : '返回的不是 true 或 false';
        if (answer.status === 'timeout') stuck.add(id);
        this.providerErrors.set(id, { at: this.now(), message: `${reason}，消息已按接受处理。` });
        // 插件抛出的内容可能带业务数据，日志只记是哪个插件、哪一种失败。
        this.options.log.warn({ provider: id, status: answer.status }, '团队记忆的插件判断失败，消息按接受处理');
      }
      if (outcome) result[outcome].push(messageId);
    }
    return result;
  }

  /** 把收件记录里生效群最近几天的消息补进来；dryRun 只数不写。检查和实时收集一样；还没核实过的群也算，整理之前会核实。 */
  async backfill(appId: string, input: { days: number; dryRun: boolean; chatId?: string }): Promise<TeamMemoryBackfill> {
    const config = await this.bot(appId), history = await this.options.channel.history(config, this.now() - input.days * 24 * 60 * 60_000);
    const messages = history.filter(message => (!input.chatId || message.chatId === input.chatId) && readable(message));
    const hidden = await this.groups.hidden(config, messages.map(message => message.chatId)), found = new Map<string, TeamMemoryMessage[]>();
    // 有别的租户的人说过话的群这次不收。只看历史消息，不改群此刻的记录：说话的人可能早就不在群里了。有的记录没带机器人自己的租户，用其他记录里的。
    const tenantKey = history.find(({ actor }) => actor?.tenantKey)?.actor?.tenantKey;
    for (const { chatId, actor } of messages) if (foreign({ tenantKey, ...actor })) hidden.add(chatId);
    for (const message of messages) {
      if (hidden.has(message.chatId)) continue;
      const list = found.get(message.chatId) ?? [];
      list.push(queued(appId, message)); found.set(message.chatId, list);
    }
    const groups: TeamMemoryBackfill['groups'] = [];
    for (const [chatId, list] of found) {
      const name = (await readChatFacts(this.options.config, appId, chatId))?.name, count = this.options.store.enqueue(list.filter(message => !this.recalled.has(message.messageId)), this.now(), input.dryRun);
      if (count) groups.push({ chatId, ...(name ? { name } : {}), messages: count });
    }
    return { dryRun: input.dryRun, total: groups.reduce((sum, group) => sum + group.messages, 0), groups: groups.sort((a, b) => b.messages - a.messages) };
  }

  // —— 使用 ——

  /** 按问题找相关条目；冲突的两边成组返回。只含此刻可见的。 */
  private async find(config: StoredLarkConfig, query: string, limit: number, related: (matched: string[]) => boolean): Promise<TeamMemoryItem[][]> {
    const { store } = this.options, { appId } = config;
    const hits = store.search(appId, query, 60).filter(({ matched }) => related(matched)).map(({ item }) => item);
    // 冲突的另一边可能没命中关键词，也要一起给。
    const partners = hits.flatMap(item => item.conflicts).flatMap(number => store.get(appId, number) ?? []);
    const all = new Map([...hits, ...partners].map(item => [item.number, item]));
    const visible = new Map((await this.groups.visible(config, [...all.values()])).map(item => [item.number, item]));
    const seen = new Set<number>(), groups: TeamMemoryItem[][] = [];
    for (const hit of hits) {
      const item = visible.get(hit.number);
      if (!item || seen.has(item.number)) continue;
      const group = [item, ...item.conflicts.flatMap(number => visible.get(number) ?? [])].filter(member => !seen.has(member.number));
      group.forEach(member => seen.add(member.number));
      // 看不到的另一边连编号也不提。
      groups.push(group.map(member => ({ ...member, conflicts: member.conflicts.filter(number => visible.has(number)) })));
      if (groups.length === limit) break;
    }
    return groups;
  }

  /** 注入本轮的内容；没有相关的返回 undefined。expire 由定时任务做，这里只挡住刚过期还没来得及处理的。 */
  async inject(config: StoredLarkConfig, chatId: string, question: string): Promise<string | undefined> {
    if (!await this.groups.readable(config, chatId)) return undefined;
    const today = dateOf(this.now());
    const groups = (await this.find(config, question, injectionGroups * 2, meaningful))
      // 没经管理员确认的约定不当真；除非它和一条在用的说法冲突，这时两边都要让人看到。
      .filter(group => group.some(item => item.kind !== 'rule' || item.confirmedAt) && group.every(item => !item.until || item.until >= today)).slice(0, injectionGroups);
    return groups.length ? itemLines(groups, this.now(), injectionBudget) || undefined : undefined;
  }

  /**
   * 最近几天各群的原话，给 chatId 这个群引用。规矩和引用条目一样：这个群此刻能引用，来源群此刻也生效、是内部群，撤回的不在里面。
   * 原文只留几天，更早的看整理出的条目。
   */
  async recent(config: StoredLarkConfig, chatId: string): Promise<TeamMemoryMessage[]> {
    if (!await this.groups.readable(config, chatId)) return [];
    const messages = this.options.store.recent(config.appId, this.now() - recentDays * 24 * 60 * 60_000, recentMessages).filter(readable);
    const usable = await this.usable(config.appId, messages);
    return messages.filter(message => usable.has(message.messageId));
  }
  /** 这些原话是谁说的、在哪个群。 */
  async people(config: StoredLarkConfig, messages: readonly TeamMemoryMessage[]): Promise<{ names: Record<string, string>; chatNames: Map<string, string> }> {
    const chats = new Map<string, Set<string>>();
    for (const { chatId, senderId } of messages) { const found = chats.get(chatId) ?? new Set(); if (senderId) found.add(senderId); chats.set(chatId, found); }
    const names = await this.options.channel.names(config, [...chats].map(([chatId, openIds]) => ({ chatId, openIds: [...openIds] })));
    const chatNames = new Map<string, string>();
    for (const chatId of chats.keys()) { const name = (await readChatFacts(this.options.config, config.appId, chatId))?.name; if (name) chatNames.set(chatId, this.chatName(config.appId, chatId, name)); }
    return { names, chatNames };
  }

  /** 这个人在这个聊天里能不能查。local 只看本地记录，拼提示词时用。 */
  async available(config: StoredLarkConfig, viewer: TeamMemoryViewer, local = false): Promise<boolean> {
    if (viewer.group) return local ? await this.groups.state(config, viewer.chatId) === 'on' : this.groups.readable(config, viewer.chatId);
    return Boolean(viewer.requester && await this.options.channel.isAdmin(config.appId, viewer.requester));
  }
  private async access(appId: string, viewer: TeamMemoryViewer): Promise<StoredLarkConfig> {
    const config = await this.bot(appId);
    if (!await this.available(config, viewer)) throw new RuntimeError('TEAM_MEMORY_UNAVAILABLE', viewer.group ? '本群的团队记忆没有生效，或暂时没能核实是内部群，不能查询。' : '私聊里只有机器人管理员能查团队记忆。', 403);
    return config;
  }
  async search(appId: string, viewer: TeamMemoryViewer, query: string, limit: number): Promise<TeamMemoryItem[]> {
    return this.searchVisible(await this.access(appId, viewer), query, limit);
  }
  async searchForOwner(appId: string, query: string, limit: number): Promise<TeamMemoryItem[]> {
    const config = await this.bot(appId);
    if (!config.teamMemoryEnabled) throw new RuntimeError('TEAM_MEMORY_UNAVAILABLE', '这个机器人没有开启团队记忆，不能查询。', 403);
    return this.searchVisible(config, query, limit);
  }
  private async searchVisible(config: StoredLarkConfig, query: string, limit: number): Promise<TeamMemoryItem[]> {
    return (await this.find(config, query, limit, matched => matched.length > 0)).flat();
  }
  async show(appId: string, viewer: TeamMemoryViewer, number: number): Promise<TeamMemoryItem> {
    const config = await this.access(appId, viewer), item = this.options.store.get(appId, number);
    const [visible, ...others] = item ? await this.groups.visible(config, [item, ...item.conflicts.flatMap(other => this.options.store.get(appId, other) ?? [])]) : [];
    // 看不到和不存在说法一样，不透露有这么一条。
    if (visible?.number !== number) throw new RuntimeError('TEAM_MEMORY_NOT_FOUND', `没有 #${number} 这一条，或当前聊天看不到。`, 404);
    return { ...visible, conflicts: others.map(other => other.number) };
  }
  /** 成员指出不对：立即停用。 */
  async dispute(appId: string, viewer: TeamMemoryViewer & { requester: string }, number: number, reason: string): Promise<TeamMemoryItem> {
    const { status } = await this.show(appId, viewer, number);
    if (!(teamMemoryLiveStatuses as readonly string[]).includes(status)) throw new RuntimeError('TEAM_MEMORY_CLOSED', `#${number} 已经不在使用了。`, 409);
    const config = await this.bot(appId), name = (await this.options.channel.names(config, [{ chatId: viewer.chatId, openIds: [viewer.requester] }]).catch(() => ({} as Record<string, string>)))[viewer.requester];
    return this.act(appId, number, 'dispute', { id: viewer.requester, ...(name ? { name } : {}) }, { note: reason });
  }

  // —— 管理 ——

  act(appId: string, number: number, action: TeamMemoryAction, actor: TeamMemoryActor, input: { expected?: Record<number, number>; note?: string } = {}): TeamMemoryItem {
    const now = this.now();
    return this.options.store.act({ appId, number, action, actor, ...input, today: dateOf(now), now });
  }
  async list(appId: string, input: { statuses?: readonly TeamMemoryStatus[]; kind?: TeamMemoryKind; query?: string; limit: number; offset?: number }): Promise<TeamMemoryList> {
    const config = await this.bot(appId), { items, total } = this.options.store.list({ appId, ...input });
    return { items: await this.views(config, items), total, counts: this.options.store.counts(appId) };
  }
  async get(appId: string, number: number): Promise<TeamMemoryView> {
    const config = await this.bot(appId), item = this.options.store.get(appId, number);
    if (!item) throw new RuntimeError('TEAM_MEMORY_NOT_FOUND', `没有 #${number} 这一条。`, 404);
    return (await this.views(config, [item]))[0]!;
  }
  /** 管理页看全部条目，另外标出此刻哪些来源被隐藏。 */
  private async views(config: StoredLarkConfig, items: TeamMemoryItem[]): Promise<TeamMemoryView[]> {
    const hidden = await this.groups.hidden(config, items.flatMap(item => item.sources.map(source => source.chatId)));
    return items.map(({ appId: _appId, ...item }) => {
      const sources = item.sources.map(source => ({ ...source, visible: !hidden.has(source.chatId) }));
      return { ...item, sources, visible: sources.some(source => source.visible && !source.question), outdated: outdated(item, this.now()) };
    });
  }
  async overview(config: StoredLarkConfig): Promise<Omit<TeamMemoryOverview, 'organizer' | 'running' | 'nextRunAt'>> {
    const { store, config: repository, host } = this.options, { appId } = config;
    // 页面几秒刷新一次，机器人可能在几千个群里：群信息和单群设置各一次读出来，不逐群读。
    const byChat = async (prefix: string) => new Map((await repository.list?.(prefix) ?? []).map(row => [row.key.slice(prefix.length), row.value]));
    const [facts, options] = await Promise.all([byChat(chatFactsPrefix(appId)), byChat(groupOptionsPrefix(appId))]);
    const known = new Map([...facts].flatMap(([chatId, raw]) => { const chat = parseChatFacts(raw); return chat && !chat.p2p ? [[chatId, chat] as const] : []; }));
    const queues = store.chats(appId).filter(chat => chat.pending), groups: TeamMemoryOverview['groups'] = { on: 0, off: 0, external: 0, unconfirmed: 0 };
    const states = new Map<string, keyof typeof groups>();
    for (const chatId of new Set([...known.keys(), ...queues.map(chat => chat.chatId)])) { const state = groupState(config, known.get(chatId) ?? parseChatFacts(facts.get(chatId)), parseGroupOptions(options.get(chatId))); states.set(chatId, state); groups[state]++; }
    const sum = (list: typeof queues, count: (chat: (typeof queues)[number]) => number) => list.reduce((total, chat) => total + count(chat), 0);
    const oldest = queues.flatMap(chat => chat.oldestSentAt ?? []);
    // 整个机器人都停用了绑定、也没有哪个群单独启用的，不列。
    const used = ({ id, plugin }: RegisteredTeamMemoryProvider) => {
      try {
        const own = host!.bindings.list().filter(binding => binding.plugin === plugin && binding.botAppId === appId);
        return own.some(binding => binding.enabled) || own.every(binding => binding.chatId);
      } catch { this.providerFailed(id, '插件绑定读不出来，来源暂时不用。'); return true; }
    };
    return {
      enabled: config.teamMemoryEnabled === true, groups,
      queue: { ...store.runState(appId), pending: sum(queues, chat => chat.pending), unconfirmed: sum(queues.filter(chat => states.get(chat.chatId) === 'unconfirmed'), chat => chat.pending), failing: sum(queues, chat => chat.failing),
        ...(oldest.length ? { oldestSentAt: Math.min(...oldest) } : {}) },
      pendingGroups: queues.slice(0, 50).map(chat => { const name = known.get(chat.chatId)?.name; return { ...chat, ...(name ? { name } : {}), state: states.get(chat.chatId)! }; }),
      failures: store.failures(appId, 20),
      providers: this.installed(appId).filter(used)
        .map(({ id, provider }) => { const lastError = this.providerErrors.get(id); return { id, name: provider.displayName, ...(lastError ? { lastError } : {}) }; })
    };
  }

  async bot(appId: string): Promise<StoredLarkConfig> {
    const config = await this.options.channel.bot(appId);
    if (!config) throw new RuntimeError('TEAM_MEMORY_BOT_NOT_FOUND', '没有这个机器人。', 404);
    return config;
  }
}

const foreign = (actor?: TeamMemorySenderTenant) => Boolean(actor?.senderTenantKey && actor.tenantKey && actor.senderTenantKey !== actor.tenantKey);
/** 没有文字的、含凭据的、要求 Agent 忽略指令的都不收：不落库，也就不会进提示词。 */
const readable = ({ text }: Pick<TeamMemoryIncoming, 'text'>) => /[\p{L}\p{N}]/u.test(text) && !looksLikeLarkMemoryCredential(text) && !looksLikeLarkMemoryInjection(text);
const queued = (appId: string, { chatId, messageId, senderId, text, rootId, threadId, sentAt }: TeamMemoryIncoming): TeamMemoryMessage => ({ appId, chatId, messageId, ...(senderId ? { senderId } : {}), text: text.slice(0, 4_000), topic: rootId ?? messageId, ...(threadId ? { threadId } : {}), sentAt });
/** 命中一个像服务名、报警名那样的长词就算相关；普通中文要命中两个以上有意义的二字词。 */
function meaningful(matched: string[]): boolean {
  const words = matched.filter(word => [...word].length > 1 && !commonWords.has(word));
  return words.some(word => /^[a-z0-9_]{4,}$/u.test(word) && !/^\d+$/u.test(word)) || words.length >= 2;
}
/** 给日志和失败记录用的一句话原因。 */
export const reasonOf = (error: unknown) => errorMessage(error).replace(/\s+/gu, ' ').slice(0, 300);
