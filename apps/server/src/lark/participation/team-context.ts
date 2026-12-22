import { isSideMessage } from '../inbox/side-question.js';
import { createHash } from 'node:crypto';
import { RuntimeError, type CollaborationObservation, type CollaborationRepository, type CollaborationScope, type CollaborationTeamContext } from '@dutydeck/shared';
import { historicalObservation } from '../context/context-bootstrap.js';
import { larkExecutionConfirmed, type StoredLarkConfig } from '../../bots/config.js';
import type { LarkCardService, LarkChat } from '../api/client.js';
import { relevance } from '../../memory/text-relevance.js';

interface ReaderOptions {
  repository: CollaborationRepository;
  inboxStore?: import('@dutydeck/shared').ConfigRepository;
  readConfig(appId: string): Promise<StoredLarkConfig | undefined>;
  serviceFor(config: StoredLarkConfig): Pick<LarkCardService, 'listChats' | 'listChatMessages'>;
  /** 来源群此刻愿不愿意给其他群读近期消息；chat 是刚读到的群列表条目。 */
  canRead(scope: CollaborationScope, chat: LarkChat): Promise<boolean>;
  /** 发起群此刻能不能读其他群。 */
  canSearch(scope: CollaborationScope, chat: LarkChat): Promise<boolean>;
  now?: () => Date;
}
const sameScope = (a: CollaborationScope, b: CollaborationScope) => a.appId === b.appId && a.chatId === b.chatId;
const identity = (scope: CollaborationScope, value: string) => `team_${createHash('sha256').update(JSON.stringify([scope, value])).digest('hex')}`;
const enabled = (config: StoredLarkConfig | undefined): config is StoredLarkConfig => Boolean(config?.listening && config.groupToolsEnabled && larkExecutionConfirmed(config));

/** Host-controlled reads only: no source group activation, persistent writes or agent tools. */
export class LarkTeamContextReader {
  private readonly directories = new Map<string, { until: number; chats: LarkChat[] }>();
  private localBytes = 0;
  private readonly local = new Map<string, { bytes: number; until: number; observations: CollaborationObservation[]; missing: string[] }>();
  constructor(private readonly options: ReaderOptions) {}

  private now() { return (this.options.now?.() ?? new Date()).getTime(); }
  private configKey(config: StoredLarkConfig) { return createHash('sha256').update(JSON.stringify(config)).digest('hex'); }
  private remember<T>(cache: Map<string, T>, key: string, value: T, limit: number) {
    cache.delete(key); cache.set(key, value);
    while (cache.size > limit) cache.delete(cache.keys().next().value!);
  }

  private rememberLocal(key: string, value: { until: number; observations: CollaborationObservation[]; missing: string[] }) {
    const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
    // Oversized groups are still searched in full, but never retained in memory.
    if (bytes > 512 * 1024) return;
    const previous = this.local.get(key);
    if (previous) { this.localBytes -= previous.bytes; this.local.delete(key); }
    this.local.set(key, { ...value, bytes }); this.localBytes += bytes;
    while (this.local.size > 128 || this.localBytes > 4 * 1024 * 1024) {
      const oldest = this.local.keys().next().value!;
      this.localBytes -= this.local.get(oldest)!.bytes; this.local.delete(oldest);
    }
  }

  private async joined(config: StoredLarkConfig, fresh = false): Promise<LarkChat[]> {
    const key = this.configKey(config), cached = this.directories.get(key);
    if (!fresh && cached && cached.until > this.now()) return cached.chats;
    const client = this.options.serviceFor(config), chats = new Map<string, LarkChat>(), tokens = new Set<string>();
    let pageToken: string | undefined;
    do {
      const page = await client.listChats(pageToken);
      for (const chat of page.items) if (chat.chatId.startsWith('oc_') && chat.chatMode !== 'p2p') chats.set(chat.chatId, chat);
      if (!page.hasMore) {
        const result = [...chats.values()];
        if (Buffer.byteLength(JSON.stringify(result), 'utf8') <= 512 * 1024) this.remember(this.directories, key, { until: this.now() + 30_000, chats: result }, 16);
        return result;
      }
      if (!page.pageToken || tokens.has(page.pageToken)) throw new RuntimeError('TEAM_CONTEXT_PAGINATION_INCOMPLETE', '群列表分页不完整，无法确认团队上下文范围。', 502);
      pageToken = page.pageToken; tokens.add(pageToken);
    } while (true);
  }

  private external(scope: CollaborationScope, source: string, eventId: string, text: string, at: string, refs: string[]): CollaborationObservation {
    return { id: identity(scope, `${source}:${eventId}`), scope, source, eventId, sequence: 1, revision: 1,
      occurredAt: at, receivedAt: at, senderKind: 'system', text: text.slice(0, 16000), refs: refs.slice(0, 100), origin: 'external',
      missing: text.length > 16000 ? ['team_text_truncated'] : [] };
  }

  private async stored(scope: CollaborationScope, at: string, config: StoredLarkConfig) {
    const revision = (await this.options.repository.snapshot(scope, 1)).contextRevision;
    const key = JSON.stringify([this.configKey(config), scope, revision]);
    const cached = this.local.get(key);
    if (cached && cached.until > this.now()) return { observations: cached.observations, missing: [...cached.missing] };
    const observations: CollaborationObservation[] = [], missing: string[] = [];
    let afterSequence = 0;
    for (let page = 0; page < 10; page++) {
      const items = await this.options.repository.listObservations(scope, { afterSequence, limit: 100 });
      for (const item of items) {
        if (!sameScope(scope, item.scope)) { missing.push('stored_scope_mismatch'); continue; }
        if (item.source === 'lark.message') observations.push({ ...item, scope, origin: item.origin === 'live' ? 'history' : item.origin });
      }
      if (items.length < 100) break;
      const next = Math.max(afterSequence, ...items.map(item => item.sequence));
      if (next <= afterSequence) { missing.push('stored_pagination_incomplete'); break; }
      afterSequence = next;
      if (page === 9) missing.push('stored_observation_limit_reached');
    }
    const followups = await this.options.repository.listFollowups(scope);
    for (const item of followups) {
      if (!sameScope(scope, item.scope)) { missing.push('stored_scope_mismatch'); continue; }
      observations.push(this.external(scope, 'lark.team.followup', item.id, JSON.stringify({ goal: item.goal, status: item.status,
        progress: item.progress, steps: item.steps, ownerId: item.ownerId, dueAt: item.dueAt, result: item.result,
        createdBy: item.createdBy, updatedBy: item.updatedBy, createdAt: item.createdAt, updatedAt: item.updatedAt }), item.updatedAt || at, [item.id, ...item.sourceRefs]));
    }
    this.rememberLocal(key, { until: this.now() + 30_000, observations, missing: [...missing] });
    return { observations, missing };
  }

  async read(originScope: CollaborationScope, query: string): Promise<CollaborationTeamContext> {
    const at = (this.options.now?.() ?? new Date()).toISOString();
    const context: CollaborationTeamContext = { query: query.slice(0, 2000), searchedAt: at, sources: [], observations: [] };
    const config = await this.options.readConfig(originScope.appId);
    if (!enabled(config) || config.appId !== originScope.appId) return context;
    const score = relevance(context.query);
    const candidates = [], chats = await this.joined(config);
    const origin = chats.find(chat => chat.chatId === originScope.chatId);
    if (!origin || !await this.options.canSearch(originScope, origin)) return context;
    for (const chat of chats) {
      if (chat.chatId === originScope.chatId) continue;
      const scope = { appId: originScope.appId, chatId: chat.chatId };
      let allowed = false;
      try { allowed = await this.options.canRead(scope, chat); } catch { /* Unverified sources have no readable material. */ }
      // 没共享的群不出现在结果里，查询里写了群名也不说明它存在。
      if (!allowed) continue;
      let stored = { observations: [] as CollaborationObservation[], missing: [] as string[] };
      try {
        stored = await this.stored(scope, at, config);
      } catch { stored.missing.push('stored_context_unavailable'); }
      const named = Boolean(chat.name.trim() && context.query.toLowerCase().includes(chat.name.trim().toLowerCase()));
      candidates.push({ chat, scope, ...stored, rank: (named ? 1_000_000 : 0) + score(chat.name)
        + Math.max(0, ...stored.observations.map(item => score(item.text))) });
    }
    candidates.sort((a, b) => b.rank - a.rank || a.chat.chatId.localeCompare(b.chat.chatId));
    for (const candidate of candidates.slice(0, 8)) {
      const source: CollaborationTeamContext['sources'][number] = { scope: candidate.scope, name: candidate.chat.name.slice(0, 256), status: 'complete', missing: [...candidate.missing] };
      context.sources.push(source);
      if (candidates.length > 8) source.missing.push('team_source_limit_reached');
      try {
        // A successful platform read is required even when local observations exist.
        const page = await this.options.serviceFor(config).listChatMessages({ chatId: candidate.scope.chatId, order: 'desc', pageSize: 50 });
        if (page.hasMore) source.missing.push('recent_history_partial');
        const observations = new Map<string, CollaborationObservation>();
        const key = (item: CollaborationObservation) => item.messageId ? `message:${item.messageId}` : item.id;
        for (const item of candidate.observations) observations.set(key(item), item);
        for (const message of page.items) {
          if (message.chatId && message.chatId !== candidate.scope.chatId) { source.missing.push('message_scope_mismatch'); continue; }
          if (await isSideMessage(message, candidate.scope.appId, this.options.inboxStore)) continue;
          const item = { ...await historicalObservation(candidate.scope, message, at), id: identity(candidate.scope, message.messageId), sequence: 1, revision: 1 };
          observations.set(key(item), item);
        }
        context.observations.push(...observations.values());
        for (const item of observations.values()) source.missing.push(...item.missing);
        source.missing = [...new Set(source.missing)].slice(0, 100);
        if (source.missing.length) source.status = 'partial';
      } catch {
        source.status = 'unavailable'; source.missing.push('message_read_unavailable');
      }
    }
    context.observations.sort((a, b) => score(b.text) - score(a.text) || b.occurredAt.localeCompare(a.occurredAt) || a.id.localeCompare(b.id));
    if (context.observations.length > 80) {
      const omitted = context.observations.slice(80);
      for (const source of context.sources) if (omitted.some(item => sameScope(item.scope, source.scope))) {
        source.status = 'partial'; source.missing = [...new Set([...source.missing, 'team_observation_limit_reached'])].slice(0, 100);
      }
      context.observations = context.observations.slice(0, 80);
    }
    for (const source of context.sources) source.missing = [...new Set(source.missing)].slice(0, 100);
    return context;
  }

  /** read 排序所用的词面相关度打分；分数为 0 表示文本与查询没有词面重合。 */
  scorer(query: string): (text: string) => number {
    return relevance(query.slice(0, 2000));
  }

  async authorize(originScope: CollaborationScope, context: CollaborationTeamContext): Promise<boolean> {
    try {
      const config = await this.options.readConfig(originScope.appId);
      if (!enabled(config) || config.appId !== originScope.appId) return false;
      if (context.sources.some(source => source.scope.appId !== originScope.appId || source.scope.chatId === originScope.chatId)) return false;
      if (!context.sources.length && !context.observations.length) return true;
      const chats = new Map((await this.joined(config, true)).map(chat => [chat.chatId, chat]));
      // 来源群名本身也算它的内容，没读到消息的来源同样要核对。
      const visible = async () => {
        const origin = chats.get(originScope.chatId);
        if (!origin || !await this.options.canSearch(originScope, origin)) return false;
        for (const { scope } of context.sources) {
          const chat = chats.get(scope.chatId);
          if (!chat || !await this.options.canRead(scope, chat)) return false;
        }
        return true;
      };
      if (!await visible()) return false;
      for (const item of context.observations) {
        const source = context.sources.find(source => sameScope(source.scope, item.scope));
        if (!source || source.status === 'unavailable' || item.scope.appId !== originScope.appId || item.scope.chatId === originScope.chatId) return false;
      }
      for (const source of context.sources) {
        if (!context.observations.some(item => sameScope(item.scope, source.scope))) continue;
        // Verify the platform's current read permission without changing frozen evidence.
        await this.options.serviceFor(config).listChatMessages({ chatId: source.scope.chatId, pageSize: 1, order: 'desc' });
      }
      // 上面读平台期间可能关了共享。
      return await visible();
    } catch { return false; }
  }
}
