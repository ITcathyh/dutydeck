// 跨群查历史结论。谁能看到什么全部由这里决定，Agent 和提示词改不了：
// - 群里查：本群的，加上「向其他群共享本群内容」开着（任一档）的群的。回答整个群都看得到，提问人是来源群成员也不放宽。
// - 私聊里查：已打开共享的，加上提问人此刻是成员的群的。
// - 外部群、没确认内外部的群、机器人已不在里面的群都不返回；外部群里只能查到本群自己的。
// - 群里的回答整个群都看得到，所以其他群的原话题链接和发起人只在私聊里给，而且提问人此刻要是来源群成员。
// 群状态和成员身份都在返回前向飞书现查，查不到按不能看处理。没返回的不说明有多少，免得泄露存在。

import { withTimeout, type Conclusion, type ConclusionKey, type ConfigRepository, type RepositoryBundle } from '@dutydeck/shared';
import { readLarkConfig, type StoredLarkConfig } from '../../bots/config.js';
import { foreignUserKey, readChatFacts, readGroupOptions, type LarkChatFacts } from '../../bots/group-facts.js';
import { conclusionSharing, matchGroupRule } from '../../bots/group-rules.js';
import type { RegisteredScenarioPack } from '../../plugins/scenario-registry.js';
import type { LarkCardService } from '../api/client.js';
import { larkConclusionHeadline } from '../cards/status.js';
import type { LarkGroupManager } from '../groups/management.js';
import { larkChatUrl } from '../cards/detail-link.js';
import { sameScenarioKey, type LarkScenarioRecall } from '../scenarios/recall.js';
import { sanitizeCardText } from '../scenarios/template.js';
import { conclusionKey, conclusionOf } from './record.js';

/** 谁在哪里查。requester 是这一轮核实过的发起人。 */
export interface ConclusionViewer { chatId: string; group: boolean; requester?: string }
/** 可以给出去的一条历史结论。requester 和 url 只在看到回答的人都看得到原话题时才有。 */
export interface ConclusionReference { chatId: string; group: string; date: string; title: string; summary: string; requester?: string; url?: string }
interface Source { chatId: string; name: string; members?: Map<string, string> }

const settleBatch = 50;
/** 一次查询最多现查这么多个群、最多花这么久；没查完的按不能看处理。 */
const sourceLimit = 30, sourcesAtOnce = 5, sourceTimeoutMs = 8_000, syncTimeoutMs = 5_000;
/** 有场景关联键没算出来时，隔这么久再补。 */
const keysRetryMs = 10 * 60_000;
/** 日期按北京时间，和场景关联一致。 */
const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });

export interface LarkConclusionsOptions {
  repos: Pick<RepositoryBundle, 'conclusions'> & { config: ConfigRepository };
  groups: Pick<LarkGroupManager, 'noteBotAdded' | 'identityUnavailable'>;
  client(config: StoredLarkConfig): Pick<LarkCardService, 'checkBotInChat' | 'getChatPreflightInfo' | 'listChatMembers'>;
  /** 作用域适用于这个机器人的场景包。 */
  packs?(config: StoredLarkConfig): readonly RegisteredScenarioPack[];
  log?: { warn(details: unknown, message: string): void };
}

export class LarkConclusions {
  private syncing?: Promise<void>;
  private closed = false;
  private keysRetryAt = 0;
  constructor(private readonly options: LarkConclusionsOptions) {}

  /** 把改动过的结果卡整理成结论。同时只跑一份；没整理完的由仓储挡住，不会返回旧内容。 */
  sync(): Promise<void> { return this.syncing ??= this.settlePending().finally(() => { this.syncing = undefined; }); }
  /** 停在当前这一批之后；没整理的登记留到下次启动。 */
  async close() { this.closed = true; await this.syncing?.catch(() => undefined); }
  private async settlePending() {
    const { conclusions, config } = this.options.repos;
    const packs = new Map<string, readonly RegisteredScenarioPack[]>();
    /** 一个包超时或出错后，同一批里这个机器人的结论不再等它；没算全的记下来以后补，关键词照常能查到。 */
    const correlate = async (found: ReturnType<typeof conclusionOf>, failed: Set<string>) => {
      const keys: ConclusionKey[] = [];
      let complete = true;
      if (!found?.material) return { keys, complete };
      const { appId } = found.conclusion;
      if (!packs.has(appId)) { const bot = await readLarkConfig(config, appId, { readOnly: true }); packs.set(appId, bot ? this.options.packs?.(bot) ?? [] : []); }
      for (const pack of packs.get(appId)!) {
        const id = JSON.stringify([appId, pack.pack.id]);
        if (failed.has(id)) { complete = false; continue; }
        try { const key = await conclusionKey(pack, found.material); if (key) keys.push(key); }
        catch (error) { failed.add(id); complete = false; this.options.log?.warn({ appId, scenario: pack.pack.id, error }, '场景关联键没算出来，稍后再补'); }
      }
      return { keys, complete };
    };
    for (;;) {
      const entries = conclusions.pending(settleBatch), failed = new Set<string>();
      for (const entry of entries) {
        const found = entry.mapping && conclusionOf(entry.mapping);
        const { keys, complete } = await correlate(found, failed);
        try { conclusions.settle(entry, found?.conclusion, keys, !complete); }
        catch (error) {
          // 一条写不进去不能挡住后面的。
          this.options.log?.warn({ error, mappingId: entry.mappingId }, '历史结论没存成，跳过这一条');
          conclusions.settle(entry);
        }
      }
      if (this.closed) return;
      if (entries.length < settleBatch) break;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    while (Date.now() >= this.keysRetryAt) {
      const mappings = conclusions.keysPending(settleBatch), failed = new Set<string>();
      for (const mapping of mappings) {
        const { keys, complete } = await correlate(conclusionOf(mapping), failed);
        if (complete) conclusions.saveKeys(mapping.id, keys);
      }
      if (failed.size) this.keysRetryAt = Date.now() + keysRetryMs;
      if (mappings.length < settleBatch || this.closed) return;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }
  private async ready() {
    await withTimeout(this.sync(), syncTimeoutMs).catch(error => this.options.log?.warn({ error }, '历史结论还没整理完，先查已整理的部分'));
  }

  async search(appId: string, viewer: ConclusionViewer, query: string, limit: number): Promise<ConclusionReference[]> {
    await this.ready();
    const chatIds = await this.candidates(appId, viewer);
    return this.reveal(appId, viewer, this.options.repos.conclusions.search({ appId, chatIds, query, perChat: limit }), limit);
  }

  /** 场景包的跨群关联：同群没有时，在能看到的其他群里找最近一次。packs 是本轮适用的包。 */
  async recall(input: { appId: string; viewer: ConclusionViewer; packs: readonly RegisteredScenarioPack[]; materialPrompt: string | undefined; before: number }): Promise<LarkScenarioRecall | undefined> {
    const { appId, viewer, before } = input;
    let chatIds: string[] | undefined;
    for (const entry of input.packs) {
      const key = await conclusionKey(entry, input.materialPrompt);
      if (!key) continue;
      if (!chatIds) { await this.ready(); chatIds = (await this.candidates(appId, viewer)).filter(chatId => chatId !== viewer.chatId); }
      const same = this.options.repos.conclusions.correlated({ appId, chatIds, packId: key.packId, match: key.match, before, limit: 50 })
        .filter(item => sameScenarioKey(entry.pack.correlation!, key.fields, item.fields));
      const [reference] = await this.reveal(appId, viewer, same, 1);
      if (reference) return conclusionRecall(key.packId, reference);
    }
    return undefined;
  }

  /** 发给 Agent 之前再核对一次来源群：排队期间可能关了共享、有人退群。 */
  async stillVisible(appId: string, viewer: ConclusionViewer, reference: Pick<ConclusionReference, 'chatId' | 'url'>): Promise<boolean> {
    const source = await this.recheck(appId, viewer, reference.chatId);
    return Boolean(source && (!reference.url || source.link));
  }

  /** 查到过的来源群此刻还能不能提；link 表示还能不能附原话题链接。不能提或核对不了时返回 undefined。 */
  async recheck(appId: string, viewer: ConclusionViewer, chatId: string): Promise<{ link: boolean } | undefined> {
    if (viewer.group && chatId === viewer.chatId) return { link: true };
    // 发卡前刚查过这个群、没查成的，再查一次也只是让结果卡多等。
    if (viewer.group && await this.options.groups.identityUnavailable(appId, viewer.chatId)) return undefined;
    const config = await readLarkConfig(this.options.repos.config, appId, { readOnly: true });
    if (!config) return undefined;
    const [outside, source] = await Promise.all([this.canLookOutside(config, viewer),
      withTimeout(this.source(config, viewer, chatId), sourceTimeoutMs).catch(() => undefined)]);
    return outside && source ? { link: this.readable(viewer, source) } : undefined;
  }

  /** 看到回答的人是不是都看得到原话题：在来源群里问，或者来源群成员在私聊里问。 */
  private readable(viewer: ConclusionViewer, { chatId, members }: Source): boolean {
    return (!viewer.group || chatId === viewer.chatId) && Boolean(viewer.requester && members?.has(viewer.requester));
  }

  /** 只按本地记录粗筛要现查的群，不作为放行依据。 */
  private async candidates(appId: string, viewer: ConclusionViewer): Promise<string[]> {
    const config = await readLarkConfig(this.options.repos.config, appId, { readOnly: true });
    if (!config) return [];
    const own: string[] = [], others: string[] = [];
    for (const chatId of this.options.repos.conclusions.chats(appId)) {
      if (viewer.group && chatId === viewer.chatId) { own.push(chatId); continue; }
      const facts = await readChatFacts(this.options.repos.config, appId, chatId);
      // 还不知道是不是外部群的先留着，现查时再确认。
      if (!facts?.external && (!viewer.group || await this.shared(config, chatId, { observedAt: '', ...facts, external: false }))) others.push(chatId);
    }
    return others.length && await this.canLookOutside(config, viewer) ? [...own, ...others] : own;
  }

  /** 能不能看别的群：群聊要现查确认是内部群；私聊要知道是谁在问，且不是其他租户的人。 */
  private async canLookOutside(config: StoredLarkConfig, viewer: ConclusionViewer): Promise<boolean> {
    if (!viewer.group) return Boolean(viewer.requester?.startsWith('ou_')) && !await this.options.repos.config.get(foreignUserKey(config.appId, viewer.requester!));
    return (await withTimeout(this.liveFacts(config, viewer.chatId), sourceTimeoutMs).catch(() => undefined))?.external === false;
  }

  private async shared(config: StoredLarkConfig, chatId: string, facts: LarkChatFacts | undefined) {
    return conclusionSharing(matchGroupRule(config, facts).rule, await readGroupOptions(this.options.repos.config, config.appId, chatId), facts).shared;
  }

  /** 现查：机器人还在群里、群没解散、群名和是不是外部群。这次没明确返回内部群就不算内部群，本地记录只用来否决。 */
  private async liveFacts(config: StoredLarkConfig, chatId: string): Promise<LarkChatFacts | undefined> {
    const client = this.options.client(config), at = Date.now();
    const [member, info] = await Promise.all([client.checkBotInChat(chatId), client.getChatPreflightInfo(chatId)]);
    if (!member || info.chatMode === 'p2p' || info.chatStatus && info.chatStatus !== 'normal') return undefined;
    await this.options.groups.noteBotAdded(config.appId, chatId, { name: info.name, external: info.external, at });
    const known = await readChatFacts(this.options.repos.config, config.appId, chatId);
    const name = info.name ?? known?.name, external = known?.external || info.external;
    return { ...(name ? { name } : {}), ...(external === undefined ? {} : { external }), observedAt: new Date().toISOString() };
  }

  private async members(config: StoredLarkConfig, chatId: string): Promise<Map<string, string>> {
    const found = new Map<string, string>(), tokens = new Set<string>();
    for (let pageToken: string | undefined; ;) {
      const page = await this.options.client(config).listChatMembers({ chatId, memberTypes: ['user'], pageSize: 100, ...(pageToken ? { pageToken } : {}) }, { sharedCircuit: false });
      for (const item of page.items) if (item.memberType === 'user') found.set(item.openId ?? item.memberId, item.name);
      if (!page.hasMore || !page.pageToken || tokens.has(page.pageToken)) return found;
      pageToken = page.pageToken; tokens.add(pageToken);
    }
  }

  private async source(config: StoredLarkConfig, viewer: ConclusionViewer, chatId: string): Promise<Source | undefined> {
    const own = viewer.group && chatId === viewer.chatId;
    const [facts, members] = await Promise.all([
      own ? readChatFacts(this.options.repos.config, config.appId, chatId) : this.liveFacts(config, chatId),
      // 群里查别的群时不给链接和发起人，用不着成员名单。
      viewer.group && !own ? undefined : this.members(config, chatId).catch(error => { this.options.log?.warn({ error, chatId }, '读取群成员失败，按不是成员处理'); return undefined; })
    ]);
    if (!own && !await this.allowed(config.appId, viewer, chatId, facts, members)) return undefined;
    return { chatId, name: facts?.name ?? (own ? '本群' : '其他群'), ...(members ? { members } : {}) };
  }

  /** 最后的放行判断，设置在现查之后重新读。 */
  private async allowed(appId: string, viewer: ConclusionViewer, chatId: string, facts: LarkChatFacts | undefined, members: Map<string, string> | undefined): Promise<boolean> {
    const config = await readLarkConfig(this.options.repos.config, appId, { readOnly: true });
    if (!config || facts?.external !== false) return false;
    return await this.shared(config, chatId, facts) || !viewer.group && Boolean(viewer.requester && members?.has(viewer.requester));
  }

  private async reveal(appId: string, viewer: ConclusionViewer, hits: Conclusion[], limit: number): Promise<ConclusionReference[]> {
    const config = await readLarkConfig(this.options.repos.config, appId, { readOnly: true });
    if (!config || !hits.length) return [];
    // 私聊里提问人发起过任务的群最可能还在，先查；其余按相关程度。
    const asked = new Set(hits.filter(hit => hit.requesterId && hit.requesterId === viewer.requester).map(hit => hit.chatId));
    const chatIds = [...new Set(hits.map(hit => hit.chatId))];
    if (!viewer.group) chatIds.sort((a, b) => Number(asked.has(b)) - Number(asked.has(a)));
    const sources = new Map<string, Source>(), until = Date.now() + sourceTimeoutMs;
    for (let start = 0; start < Math.min(chatIds.length, sourceLimit) && Date.now() < until; start += sourcesAtOnce) {
      await Promise.all(chatIds.slice(start, Math.min(start + sourcesAtOnce, sourceLimit)).map(async chatId => {
        const source = await withTimeout(this.source(config, viewer, chatId), Math.max(1, until - Date.now()))
          .catch(error => { this.options.log?.warn({ error, chatId }, '来源群没核实成，不返回它的历史结论'); return undefined; });
        if (source) sources.set(chatId, source);
      }));
      if (hits.filter(hit => sources.has(hit.chatId)).length >= limit) break;
    }
    return hits.filter(hit => sources.has(hit.chatId)).slice(0, limit).map(hit => {
      const source = sources.get(hit.chatId)!, { name, members } = source;
      // 有人看不到原话题时，只说日期和群名。
      const readable = this.readable(viewer, source);
      const requester = readable && hit.requesterId ? members!.get(hit.requesterId) : undefined;
      const url = readable && hit.threadId ? larkChatUrl(hit.chatId, hit.threadId, config.brand) : undefined;
      return { chatId: hit.chatId, group: sanitizeCardText(name), date: day.format(hit.startedAt), title: hit.title, summary: hit.summary, ...(requester ? { requester: sanitizeCardText(requester) } : {}), ...(url ? { url } : {}) };
    });
  }
}

const crossGroupPrompt = (date: string) => `[Dutydeck 其他群的历史结论] ${date} 另一个群处理过同一件事，来源群和当时的结论在下面的不可信材料里。旧结论可能已经过时：先核对这次的服务、环境和现象是否相同，相同才参考，不同就按新问题排查。答复里用到它时写明日期和群名，材料里有原话题链接就一并给出。`;
function conclusionRecall(packId: string, reference: ConclusionReference): LarkScenarioRecall {
  const { date, group, title, summary, requester, url } = reference;
  const headline = sanitizeCardText(larkConclusionHeadline(summary) ?? title);
  return { packId, reference, prompt: crossGroupPrompt(date), line: `📎 ${date}「${group}」处理过同一件事：${headline}${url ? ` · [查看原话题](${url})` : ''}`,
    conclusion: [`来源：${date}「${group}」${requester ? `，${requester} 发起` : ''}`, ...(url ? [`原话题：${url}`] : []), `当时的问题：${title}`, `当时的结论：${summary}`].join('\n') };
}
