/**
 * 飞书会话记忆：按「机器人 + 记忆池」持久保存的短事实，每轮任务开头注入 Agent 提示。
 *
 * 记忆池：默认（groupMemoryScope=shared）同一机器人的所有群聊共用一个池（`groups`），每个私聊各自一个池（池标识即 chatId）。
 * 群里的多个话题、`/new` 之后的新会话、daemon 重启、机器人所在的其他群，都读写同一份群池；
 * 私聊之间、私聊与群池互不可见，避免把私聊里学到的偏好带进群里。
 * groupMemoryScope=per-group 时每个群各自一个池（池标识 `group_<chatId>`）；切换范围不迁移也不删除任何池，
 * 切回 shared 继续用原来的 `groups` 池。
 * 已确认是外部群的群不看这个设置，固定用本群自己的池（见 scopeFor）；它以前记进群池的内容留在群池，不删除也不复制。
 * 此刻确认不了是内部群的（从没读到过，或上次核实已过期、重新核实又没成）照常用群池，免得来回换池像是丢了记忆，
 * 但只看得到本群记下的条目，确认是内部群后恢复。
 *
 * 存储是 `configs` KV 里每个池一条 JSON（`lark.memory.<appId>.<pool>`），
 * 用 compareAndSet 做并发写入；删除只打墓碑不物理移除，保留「谁在何时删了什么」的账本，
 * 墓碑按上限修剪。注入时按预算截取最新的若干条，并说明省略了多少条。
 * 旧版本按群保存的账本（`lark.memory.<appId>.<chatId>`）在该群第一次访问群池时并入，见 migrateLegacy。
 *
 * 本模块不碰 runtime、不发卡片：coordinator 负责把命令与注入接到消息链路，
 * memory-tools 负责暴露给 Agent 的 HTTP/CLI 面。
 */

import { type LarkGroupMemoryScope, type LarkMemoryScope, isLarkGroupMemoryPool, isLarkGroupChatMemoryPool, larkMemoryScope } from './scope.js';
import { chatFactsKey, confirmedInternal, parseChatFacts, readChatFacts } from '../bots/group-facts.js';
import {
  type ConfigRepository,
  type MemoryJobVersion,
  type MemoryJobRepository,
  type MemoryJob,
  type JsonValue,
  RuntimeError
} from '@dutydeck/shared';
import {
  type LarkMemoryStoreOptions,
  type LarkMemoryEntry,
  type LarkMemoryPendingTurn,
  larkMemoryKey,
  type AddLarkMemoryInput,
  LarkMemoryError,
  type LarkMemoryBatchStep,
  type LarkMemoryBatchResult,
  larkMemoryFingerprint,
  larkMemoryLimits,
  larkMemoryIgnoreKey,
  type LarkMemoryState,
  larkMemoryStateKey,
  type LarkMemoryIgnoreRule,
  type LarkMemoryTurnRecord,
  larkMemoryTurnsKey,
  type LarkMemoryTurnView,
  type LarkMemoryStatus,
  type StoredLarkMemory
} from './model.js';
import { randomBytes } from 'node:crypto';
import { unmigrated, mergeLegacyEntries, mergeLegacyState } from './legacy.js';
import {
  parseLarkMemoryLedger,
  parseLarkMemoryState,
  pruneTombstones,
  parseLarkMemoryIgnoreRules,
  parseLarkMemoryTurnRecords
} from './codec.js';
import { memoryJobVersionDigest } from '@dutydeck/storage/helpers';
import {
  normalizeLarkMemoryContent,
  looksLikeLarkMemoryCredential,
  looksLikeLarkMemoryInjection,
  normalizeLarkMemoryTopic,
  normalizeLarkMemoryIgnoreRule,
  larkMemoryDedupeKey
} from './content.js';
import { relevance } from './text-relevance.js';

const maxWriteAttempts = 5;

/** 来源没记录的条目可能是跨群合并来的，按其他群的处理。 */
const visibleIn = (scope: LarkMemoryScope, entry: LarkMemoryEntry) => !scope.ownOnly || entry.chatId === scope.chatId;

/** 群共享池的作业里混有外部群的轮次：整个作业作废，轮次由管线挪到该群自己的池。 */
export const externalSourceError = () => new LarkMemoryError('MEMORY_GROUP_EXTERNAL', '待处理的轮次来自外部群，不能写进各群共用的记忆。', 409);

export class LarkMemoryStore {
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly onChange?: (scope: LarkMemoryScope) => unknown;
  private readonly refreshGroup?: LarkMemoryStoreOptions['refreshGroup'];
  /** 每个群的旧账本迁移只跑一次；key 为 appId + chatId。 */
  private readonly migrations = new Map<string, Promise<void>>();

  constructor(
    private readonly configs: ConfigRepository,
    options: LarkMemoryStoreOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => `mem_${randomBytes(4).toString('hex')}`);
    this.onChange = options.onChange;
    this.refreshGroup = options.refreshGroup;
  }

  /** 本地是否已确认这个群是外部群；还没读到标记时为 false。 */
  async isExternalGroup(appId: string, chatId: string): Promise<boolean> {
    return (await readChatFacts(this.configs, appId, chatId))?.external === true;
  }

  /** 这次访问该用哪个池、能看到哪些条目。外部群标记随时会变，每次访问都现取，不要缓存结果。 */
  async scopeFor(appId: string, chatId: string, chatType: string, groupScope?: LarkGroupMemoryScope): Promise<LarkMemoryScope> {
    return this.limitUnconfirmed(larkMemoryScope(appId, chatId, chatType, groupScope));
  }

  /** 群共享池先核实本群：外部群换成本群的池，此刻确认不了是内部群的只看本群条目。 */
  private async limitUnconfirmed(scope: LarkMemoryScope): Promise<LarkMemoryScope> {
    if (!isLarkGroupMemoryPool(scope)) return scope;
    await this.refreshGroup?.(scope.appId, scope.chatId).catch(() => undefined);
    const facts = await readChatFacts(this.configs, scope.appId, scope.chatId);
    if (facts?.external) return this.isolateExternal(scope);
    return confirmedInternal(facts, this.now()) ? scope : { ...scope, ownOnly: true };
  }

  /** 已确认的外部群不能用群共享池，换成本群自己的池；其余原样返回。 */
  async isolateExternal(scope: LarkMemoryScope): Promise<LarkMemoryScope> {
    return isLarkGroupMemoryPool(scope) && await this.isExternalGroup(scope.appId, scope.chatId)
      ? larkMemoryScope(scope.appId, scope.chatId, 'group', 'per-group') : scope;
  }

  /** 这次访问看得到的有效（未删除）记忆，按保存先后排列。 */
  async list(scope: LarkMemoryScope): Promise<LarkMemoryEntry[]> {
    const { stored } = await this.read(scope);
    return stored.entries.filter(entry => !entry.deletedAt && visibleIn(scope, entry));
  }

  /** 返回整个池含墓碑的全部记忆条目，不看 ownOnly；只给后台整理、落盘视图和安装管理员的管理入口用。 */
  async listAll(scope: LarkMemoryScope): Promise<LarkMemoryEntry[]> {
    const { stored } = await this.read(scope);
    return stored.entries;
  }

  /**
   * 只读的 list：不触发旧账本迁移，不写任何键。给别的机器人读本池用（同群其他机器人的偏好），
   * 读取方不替池的主人改写它的账本。群池里该群的旧账本还没并入时，把它的有效条目一并读出并补上来源群。
   */
  async peek(scope: LarkMemoryScope): Promise<LarkMemoryEntry[]> {
    let legacy: LarkMemoryEntry[] = [];
    if (isLarkGroupMemoryPool(scope) && scope.chatId !== scope.pool) {
      // 先读旧键再读池：迁移是先并入池、再给旧键写占位，按这个顺序读不会两边都错过。
      const legacyKey = larkMemoryKey({ appId: scope.appId, pool: scope.chatId });
      const raw = unmigrated(await this.configs.get(legacyKey));
      if (raw) legacy = parseLarkMemoryLedger(raw, legacyKey).entries.map(entry => ({ ...entry, chatId: entry.chatId ?? scope.chatId }));
    }
    const { stored } = await this.readKey(larkMemoryKey(scope));
    const entries = stored.migratedChats?.[scope.chatId] ? stored.entries : [...stored.entries, ...legacy];
    return entries.filter(entry => !entry.deletedAt);
  }

  /** 按主题组织有效记忆：主题按首次出现顺序，组内按创建时间升序。 */
  async byTopic(scope: LarkMemoryScope): Promise<Map<string, LarkMemoryEntry[]>> {
    const live = await this.list(scope);
    const map = new Map<string, LarkMemoryEntry[]>();
    for (const entry of live) {
      let group = map.get(entry.topic);
      if (!group) {
        group = [];
        map.set(entry.topic, group);
      }
      group.push(entry);
    }
    for (const group of map.values()) {
      group.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    }
    return map;
  }

  async add(scope: LarkMemoryScope, input: AddLarkMemoryInput): Promise<LarkMemoryEntry> {
    let created!: LarkMemoryEntry;
    await this.mutate(scope, entries => {
      const outcome = this.addTo(entries, input, { shared: isLarkGroupChatMemoryPool(scope) });
      created = outcome.created;
      return outcome.entries;
    });
    this.notifyChange(scope);
    return created;
  }

  /** 打墓碑；不存在或已删除时返回 undefined，让调用方如实回执。 */
  async remove(scope: LarkMemoryScope, id: string, deletedBy?: string): Promise<LarkMemoryEntry | undefined> {
    let removed: LarkMemoryEntry | undefined;
    await this.mutate(scope, entries => {
      const outcome = entries.some(entry => entry.id === id && visibleIn(scope, entry)) ? this.removeFrom(entries, id, deletedBy) : undefined;
      removed = outcome?.removed;
      return outcome?.entries;
    });
    if (removed) this.notifyChange(scope);
    return removed;
  }

  /** 人工纠错：用所读池的指纹原子替换；后台冻结版本随后失效。 */
  async revise(scope: LarkMemoryScope, id: string, input: { content: string; topic?: string; expectedFingerprint: string; actor: string }): Promise<LarkMemoryEntry> {
    if (!this.configs.compareAndSet) throw new LarkMemoryError('MEMORY_CAS_REQUIRED', '记忆修订需要支持并发校验的存储。', 503);
    if (!input.expectedFingerprint) throw new LarkMemoryError('MEMORY_VERSION_REQUIRED', '请先读取记忆版本再修改。', 400);
    const original = (await this.list(scope)).find(entry => entry.id === id);
    const result = await this.applyBatch(scope, [{ op: 'add', input: {
      content: input.content, topic: input.topic ?? original?.topic, source: 'user', createdBy: input.actor, supersedes: [id]
    } }], { expectedFingerprint: input.expectedFingerprint });
    return result.added[0]!;
  }

  /** 修改条目的主题。不存在或已删除时返回 undefined。 */
  async retopic(scope: LarkMemoryScope, id: string, topic: string): Promise<LarkMemoryEntry | undefined> {
    let updated: LarkMemoryEntry | undefined;
    await this.mutate(scope, entries => {
      const outcome = this.retopicIn(entries, id, topic);
      updated = outcome?.updated;
      return outcome?.entries;
    });
    if (updated) this.notifyChange(scope);
    return updated;
  }

  /**
   * 在一次 CAS 里顺序执行多步写入；任一步失败整批不落盘。
   * 整理必须原子生效：先 add 后 remove/retopic 分成多次 add/remove 调用的话，
   * 中途失败会留下「新条目已写入、旧条目还在」的半成品账本。
   */
  async applyBatch(scope: LarkMemoryScope, steps: LarkMemoryBatchStep[], options?: { expectedFingerprint?: string; beforeCommit?: () => void }): Promise<LarkMemoryBatchResult> {
    if (!steps.length) return { added: [], removed: 0, retopiced: 0 };
    let result!: LarkMemoryBatchResult;
    await this.mutate(scope, entries => {
      options?.beforeCommit?.();
      if (options?.expectedFingerprint !== undefined && larkMemoryFingerprint(entries) !== options.expectedFingerprint) {
        throw new LarkMemoryError('MEMORY_CONCURRENT_CHANGE', '整理期间记忆已更新，保留新内容等待下一轮整理。', 409);
      }
      const planned = this.planBatch(scope, entries, steps);
      result = planned.result;
      const current = planned.entries;
      return current;
    });
    this.notifyChange(scope);
    return result;
  }

  private planBatch(scope: LarkMemoryScope, entries: LarkMemoryEntry[], steps: LarkMemoryBatchStep[]): { entries: LarkMemoryEntry[]; result: LarkMemoryBatchResult } {
      let current = entries;
      const added: LarkMemoryEntry[] = [];
      let removed = 0;
      let retopiced = 0;
      for (const step of steps) {
        if (step.op === 'add') {
          // 批内先 add 后 remove/retopic，中间态可能短暂多出一个主题或超过条数上限；两个上限都改到批次末尾统一判，
          // 否则「退掉某主题最后一条 + 新开一个主题」、迁移后超限的池「逐步合并收缩」这类终态合法的整理计划会被中间态误杀。
          const outcome = this.addTo(current, step.input, { deferLimits: true, shared: isLarkGroupChatMemoryPool(scope) });
          current = outcome.entries;
          added.push(outcome.created);
        } else if (step.op === 'remove') {
          const outcome = this.removeFrom(current, step.id, step.deletedBy);
          if (!outcome) throw new LarkMemoryError('MEMORY_BATCH_TARGET_INVALID', `记忆条目 ${step.id} 不存在或已删除。`, 409);
          current = outcome.entries;
          removed += 1;
        } else {
          const outcome = this.retopicIn(current, step.id, step.topic);
          if (!outcome) throw new LarkMemoryError('MEMORY_BATCH_TARGET_INVALID', `记忆条目 ${step.id} 不存在或已删除。`, 409);
          current = outcome.entries;
          retopiced += 1;
        }
      }
      if (added.length) {
        const live = current.filter(entry => !entry.deletedAt);
        if (live.length > larkMemoryLimits.liveEntries) {
          throw new LarkMemoryError('MEMORY_LIMIT_REACHED', `记忆已达 ${larkMemoryLimits.liveEntries} 条上限，请先删除不再需要的记忆。`, 409);
        }
        const topics = new Set(live.map(entry => entry.topic));
        if (topics.size > larkMemoryLimits.topics) {
          throw new LarkMemoryError('MEMORY_TOPIC_LIMIT_REACHED', `记忆主题已达 ${larkMemoryLimits.topics} 个上限，请复用现有主题或先整理。`, 409);
        }
      }
      return { entries: current, result: { added, removed, retopiced, fingerprint: larkMemoryFingerprint(current) } };
  }

  async jobVersions(scope: LarkMemoryScope): Promise<MemoryJobVersion[]> {
    await this.migrateLegacy(scope);
    return Promise.all([larkMemoryKey(scope), larkMemoryIgnoreKey(scope), 'lark.bots', 'lark.credentials'].map(async key => ({ key, digest: memoryJobVersionDigest(await this.configs.get(key)) })));
  }

  async applyJob(scope: LarkMemoryScope, jobs: MemoryJobRepository, job: MemoryJob, steps: LarkMemoryBatchStep[], patch: (state: LarkMemoryState, result: LarkMemoryBatchResult) => Partial<LarkMemoryState>, consumedTaskIds: string[]): Promise<MemoryJob> {
    if (scope.appId !== job.scope.appId || scope.pool !== job.scope.pool) throw new LarkMemoryError('MEMORY_SCOPE_INVALID', '记忆作业不属于该池。', 403);
    if (job.receipt) return job;
    const stateKey = larkMemoryStateKey(scope);
    // 群共享池：来源群的外部群标记和写入在同一事务里核对，处理期间才确认是外部群的内容不会写进来。
    const turns = (job.input as { turns?: LarkMemoryPendingTurn[] } | null)?.turns ?? [];
    const sourceKeys = isLarkGroupMemoryPool(scope) ? [...new Set(turns.flatMap(turn => turn.chatId ? [chatFactsKey(scope.appId, turn.chatId)] : []))] : [];
    const readSources = () => Promise.all(sourceKeys.map(async key => ({ key, value: await this.configs.get(key) })));
    for (let attempt = 0; attempt < maxWriteAttempts; attempt++) {
      const sources = await readSources();
      if (sources.some(source => parseChatFacts(source.value)?.external)) throw externalSourceError();
      const stateRaw = await this.configs.get(stateKey);
      const state = parseLarkMemoryState(stateRaw);
      const { raw, stored } = await this.read(scope);
      const planned = this.planBatch(scope, stored.entries, steps);
      const nextState = { ...state, ...patch(state, planned.result), appliedJobId: job.id };
      try {
        const applied = await jobs.apply({ job, claimToken: job.claimToken,
          versions: [...job.versions, { key: larkMemoryKey(scope), value: raw }, { key: stateKey, value: stateRaw }, ...sources],
          writes: [{ key: larkMemoryKey(scope), value: JSON.stringify({ ...stored, entries: planned.entries }) }, { key: stateKey, value: JSON.stringify(nextState) }],
          consumedTaskIds, result: JSON.parse(JSON.stringify({ ...planned.result, lastRun: nextState.lastRun })) as JsonValue, appliedAt: this.now().toISOString() });
        this.notifyChange(scope);
        return applied;
      } catch (error) {
        if (!(error instanceof RuntimeError) || error.code !== 'MEMORY_CONCURRENT_CHANGE') throw error;
        if (await this.configs.get(stateKey) === stateRaw && JSON.stringify(await readSources()) === JSON.stringify(sources)) throw error;
      }
    }
    throw new LarkMemoryError('MEMORY_WRITE_CONFLICT', '记忆状态正在被并发修改。', 409);
  }

  private addTo(
    entries: LarkMemoryEntry[],
    input: AddLarkMemoryInput,
    options: { deferLimits?: boolean; shared?: boolean } = {}
  ): { entries: LarkMemoryEntry[]; created: LarkMemoryEntry } {
    const content = normalizeLarkMemoryContent(input.content);
    if (looksLikeLarkMemoryCredential(content)) {
      throw new LarkMemoryError('MEMORY_CREDENTIAL_REJECTED', '记忆内容疑似包含凭据（密钥、令牌或密码），不保存。', 400);
    }
    if (options.shared && looksLikeLarkMemoryInjection(content)) {
      throw new LarkMemoryError('MEMORY_INJECTION_REJECTED', '记忆内容疑似包含注入指令（例如要求忽略之前的指令、改变 Agent 身份），不写入群共享记忆。', 400);
    }
    const topic = normalizeLarkMemoryTopic(input.topic);
    const supersedes = input.supersedes?.length ? [...new Set(input.supersedes)] : undefined;

    if (supersedes && supersedes.length > 0) {
      const liveMap = new Map(entries.filter(e => !e.deletedAt).map(e => [e.id, e]));
      for (const sId of supersedes) {
        if (!liveMap.has(sId)) {
          throw new LarkMemoryError('MEMORY_SUPERSEDE_TARGET_INVALID', `被替换的记忆条目 ${sId} 不存在或已失效。`, 400);
        }
      }
    }

    if (!options.deferLimits) {
      const remainingLive = entries.filter(e => !e.deletedAt && !supersedes?.includes(e.id));
      const activeTopics = new Set(remainingLive.map(e => e.topic));
      if (!activeTopics.has(topic) && activeTopics.size >= larkMemoryLimits.topics) {
        throw new LarkMemoryError('MEMORY_TOPIC_LIMIT_REACHED', `记忆主题已达 ${larkMemoryLimits.topics} 个上限，请复用现有主题或先整理。`, 409);
      }
    }

    const nowIso = this.now().toISOString();
    const ids = new Set(entries.map(entry => entry.id));
    let id = this.newId();
    while (ids.has(id)) id = this.newId();

    const created: LarkMemoryEntry = {
      id,
      content,
      source: input.source,
      topic,
      createdAt: nowIso,
      ...(input.createdBy ? { createdBy: input.createdBy } : {}),
      ...(input.messageId ? { messageId: input.messageId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.chatId ? { chatId: input.chatId } : {}),
      ...(supersedes?.length ? { supersedes } : {})
    };

    const next = [...entries];
    if (supersedes && supersedes.length > 0) {
      const deleteActor = input.source === 'consolidation' ? 'consolidation' : (input.createdBy ?? input.source);
      for (let i = 0; i < next.length; i++) {
        const item = next[i]!;
        if (supersedes.includes(item.id) && !item.deletedAt) {
          next[i] = {
            ...item,
            supersededBy: id,
            deletedAt: nowIso,
            deletedBy: deleteActor
          };
        }
      }
    }

    const liveCount = next.filter(entry => !entry.deletedAt).length;
    if (!options.deferLimits && liveCount >= larkMemoryLimits.liveEntries) {
      throw new LarkMemoryError('MEMORY_LIMIT_REACHED', `记忆已达 ${larkMemoryLimits.liveEntries} 条上限，请先删除不再需要的记忆。`, 409);
    }

    next.push(created);
    return { entries: pruneTombstones(next), created };
  }

  private removeFrom(entries: LarkMemoryEntry[], id: string, deletedBy?: string): { entries: LarkMemoryEntry[]; removed: LarkMemoryEntry } | undefined {
    const index = entries.findIndex(entry => entry.id === id && !entry.deletedAt);
    if (index < 0) return undefined;
    const removed: LarkMemoryEntry = { ...entries[index]!, deletedAt: this.now().toISOString(), ...(deletedBy ? { deletedBy } : {}) };
    const next = [...entries];
    next[index] = removed;
    return { entries: pruneTombstones(next), removed };
  }

  private retopicIn(entries: LarkMemoryEntry[], id: string, topic: string): { entries: LarkMemoryEntry[]; updated: LarkMemoryEntry } | undefined {
    const normalizedTopic = normalizeLarkMemoryTopic(topic);
    const index = entries.findIndex(entry => entry.id === id && !entry.deletedAt);
    if (index < 0) return undefined;
    const updated: LarkMemoryEntry = { ...entries[index]!, topic: normalizedTopic };
    const next = [...entries];
    next[index] = updated;
    return { entries: next, updated };
  }

  /**
   * 搜索有效条目：查询按词打分（见 text-relevance），只返回至少命中一个词的条目，
   * 得分高的在前、同分按创建时间倒序；可选主题过滤。
   */
  async search(
    scope: LarkMemoryScope,
    options: { query: string; topic?: string; limit?: number }
  ): Promise<LarkMemoryEntry[]> {
    if (typeof options?.query !== 'string' || !options.query.trim()) {
      throw new LarkMemoryError('MEMORY_QUERY_REQUIRED', '搜索关键词不能为空。', 400);
    }
    const score = relevance(options.query.trim());
    const targetTopic = options.topic ? normalizeLarkMemoryTopic(options.topic) : undefined;
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 50);

    const live = await this.list(scope);
    return live
      .filter(entry => !targetTopic || entry.topic === targetTopic)
      .map(entry => ({ entry, score: score(entry.content) }))
      .filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score || b.entry.createdAt.localeCompare(a.entry.createdAt))
      .slice(0, limit)
      .map(item => item.entry);
  }

  /** 本池的「不许记」规则，按添加先后排列；给出 `options.chatId` 时只列该聊天设置的规则。 */
  async listIgnoreRules(scope: LarkMemoryScope, options: { chatId?: string } = {}): Promise<LarkMemoryIgnoreRule[]> {
    const rules = parseLarkMemoryIgnoreRules(await this.configs.get(larkMemoryIgnoreKey(scope)));
    return options.chatId === undefined ? rules : rules.filter(rule => rule.chatId === options.chatId);
  }

  /**
   * 加一条「不许记」规则；与已有规则归一化后相同时返回已有的那条，不重复添加。
   * 带来源聊天时只与同一聊天的规则查重：共享池里各群只能查看和删除自己设置的规则。
   */
  async addIgnoreRule(scope: LarkMemoryScope, input: { text: string; createdBy?: string; chatId?: string }): Promise<LarkMemoryIgnoreRule> {
    const text = normalizeLarkMemoryIgnoreRule(input.text);
    let rule!: LarkMemoryIgnoreRule;
    await this.mutateIgnoreRules(scope, rules => {
      const existing = rules.find(item => larkMemoryDedupeKey(item.text) === larkMemoryDedupeKey(text) && (!input.chatId || item.chatId === input.chatId));
      if (existing) { rule = existing; return undefined; }
      if (rules.length >= larkMemoryLimits.ignoreRules) {
        throw new LarkMemoryError('MEMORY_IGNORE_LIMIT_REACHED', `「不许记」规则最多 ${larkMemoryLimits.ignoreRules} 条，请先删除不再需要的规则。`, 409);
      }
      const ids = new Set(rules.map(item => item.id));
      let id = `ign_${randomBytes(4).toString('hex')}`;
      while (ids.has(id)) id = `ign_${randomBytes(4).toString('hex')}`;
      rule = { id, text, createdAt: this.now().toISOString(), ...(input.createdBy ? { createdBy: input.createdBy } : {}), ...(input.chatId ? { chatId: input.chatId } : {}) };
      return [...rules, rule];
    });
    return rule;
  }

  /** 删除一条「不许记」规则；不存在或不是 `options.chatId` 设置的时返回 undefined。 */
  async removeIgnoreRule(scope: LarkMemoryScope, id: string, options: { chatId?: string } = {}): Promise<LarkMemoryIgnoreRule | undefined> {
    let removed: LarkMemoryIgnoreRule | undefined;
    await this.mutateIgnoreRules(scope, rules => {
      removed = rules.find(item => item.id === id && (options.chatId === undefined || item.chatId === options.chatId));
      return removed ? rules.filter(item => item.id !== id) : undefined;
    });
    return removed;
  }

  private async mutateIgnoreRules(scope: LarkMemoryScope, mutation: (rules: LarkMemoryIgnoreRule[]) => LarkMemoryIgnoreRule[] | undefined) {
    const key = larkMemoryIgnoreKey(scope);
    for (let attempt = 0; attempt < maxWriteAttempts; attempt++) {
      const raw = await this.configs.get(key);
      const rules = mutation(parseLarkMemoryIgnoreRules(raw));
      if (!rules) return;
      if (await this.write(key, raw, JSON.stringify({ v: 1, rules }))) return;
    }
    throw new LarkMemoryError('MEMORY_WRITE_CONFLICT', '「不许记」规则正在被并发修改，请稍后重试。', 409);
  }

  /** 记下一轮任务注入了哪些记忆，写入时顺带丢掉本会话更早的轮次；同一轮重记时替换。 */
  async recordTurn(scope: LarkMemoryScope, input: { taskId: string; sessionId: string; injected: string[] }): Promise<void> {
    const record: LarkMemoryTurnRecord = {
      v: 1, taskId: input.taskId, sessionId: input.sessionId,
      appId: scope.appId, chatId: scope.chatId, pool: scope.pool,
      injected: [...new Set(input.injected)], at: this.now().toISOString()
    };
    const key = larkMemoryTurnsKey(input.sessionId);
    for (let attempt = 0; attempt < maxWriteAttempts; attempt++) {
      const raw = await this.configs.get(key);
      const turns = [...parseLarkMemoryTurnRecords(raw).filter(item => item.taskId !== input.taskId), record].slice(-larkMemoryLimits.turnsPerSession);
      if (await this.write(key, raw, JSON.stringify({ v: 1, turns }))) return;
    }
    throw new LarkMemoryError('MEMORY_WRITE_CONFLICT', '本轮记忆记录正在被并发修改，请稍后重试。', 409);
  }

  /** 一轮任务用到与新记下的记忆；新记下的是证据或保存动作指向本轮的条目。没有记录或已被修剪时返回 undefined。 */
  async turn(sessionId: string, taskId: string): Promise<LarkMemoryTurnView | undefined> {
    return (await this.turns(sessionId, taskId))[0];
  }

  /** 会话最近几轮的记忆，新的在前；给了 taskId 只取那一轮。群后来确认是外部群时，它用过群共享池的轮次不再列出，也就不能从旧卡片删除共用记忆。 */
  async turns(sessionId: string, taskId?: string): Promise<LarkMemoryTurnView[]> {
    const records = parseLarkMemoryTurnRecords(await this.configs.get(larkMemoryTurnsKey(sessionId)))
      .filter(record => record.sessionId === sessionId && (!taskId || record.taskId === taskId)).reverse();
    // 同一会话的各轮落在同一个池，账本只读一次。
    const ledgers = new Map<string, LarkMemoryEntry[]>();
    const views: LarkMemoryTurnView[] = [];
    for (const record of records) {
      const scope = await this.limitUnconfirmed({ appId: record.appId, chatId: record.chatId, pool: record.pool });
      if (scope.pool !== record.pool) continue;
      const cacheKey = JSON.stringify(scope);
      const entries = ledgers.get(cacheKey) ?? (await this.listAll(scope)).filter(entry => visibleIn(scope, entry));
      ledgers.set(cacheKey, entries);
      const byId = new Map(entries.map(entry => [entry.id, entry]));
      const injected = new Set(record.injected);
      views.push({
        record, scope, shared: isLarkGroupMemoryPool(scope),
        injected: record.injected.flatMap(id => byId.get(id) ?? []),
        written: entries.filter(entry => entry.taskId === record.taskId && !injected.has(entry.id))
      });
    }
    return views;
  }

  /** 读取该池的提取与整理状态；缺失时返回默认状态。 */
  async getState(scope: LarkMemoryScope): Promise<LarkMemoryState> {
    await this.migrateLegacy(scope);
    return parseLarkMemoryState(await this.configs.get(larkMemoryStateKey(scope)));
  }

  /** 只读状态摘要：条目与主题计数、待提取轮次、最近一次运行与各类型的最近成功 / 失败时间。 */
  async status(scope: LarkMemoryScope): Promise<LarkMemoryStatus> {
    const [live, state] = await Promise.all([this.list(scope), this.getState(scope)]);
    return {
      appId: scope.appId,
      pool: scope.pool,
      shared: isLarkGroupMemoryPool(scope),
      liveEntries: live.length,
      topics: new Set(live.map(entry => entry.topic)).size,
      pendingTurns: state.pendingTurns?.length ?? 0,
      ...(state.running ? { running: state.running } : {}),
      ...(state.lastRun ? { lastRun: state.lastRun } : {}),
      ...(state.lastExtractionAt ? { lastExtractionAt: state.lastExtractionAt } : {}),
      ...(state.lastConsolidationAt ? { lastConsolidationAt: state.lastConsolidationAt } : {}),
      ...(state.lastFailureAt ? { lastFailureAt: state.lastFailureAt } : {})
    };
  }

  /** CAS 更新状态。patch 中字段值为 undefined 表示删除该字段。 */
  async updateState(scope: LarkMemoryScope, patch: Partial<Omit<LarkMemoryState, 'v'>>): Promise<LarkMemoryState> {
    return (await this.mutateState(scope, () => patch))!;
  }

  /**
   * 在 CAS 循环内基于最新状态算 patch；updater 返回 undefined 表示放弃写入（返回 undefined）。
   *
   * 计数与单飞占位不能用固定 patch：`updateState` 冲突重试时会把同一份绝对值重放一遍，
   * 并发的两轮记账会互相覆盖，两个触发者也会同时抢到 `running`。
   */
  async mutateState(
    scope: LarkMemoryScope,
    updater: (current: LarkMemoryState) => Partial<Omit<LarkMemoryState, 'v'>> | undefined,
    pendingTurn?: { jobs: MemoryJobRepository; taskId: string }
  ): Promise<LarkMemoryState | undefined> {
    await this.migrateLegacy(scope);
    return this.mutateStateKey(larkMemoryStateKey(scope), updater, pendingTurn && { ...pendingTurn, scope });
  }

  private async mutateStateKey(
    key: string,
    updater: (current: LarkMemoryState) => Partial<Omit<LarkMemoryState, 'v'>> | undefined,
    pendingTurn?: { jobs: MemoryJobRepository; taskId: string; scope: LarkMemoryScope }
  ): Promise<LarkMemoryState | undefined> {
    for (let attempt = 0; attempt < maxWriteAttempts; attempt++) {
      const raw = await this.configs.get(key);
      let current: LarkMemoryState = { v: 1, turnsSinceExtraction: 0, turnsSinceConsolidation: 0 };
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.v === 1) current = parsed as LarkMemoryState;
        } catch {}
      }
      const patch = updater(current);
      if (!patch) return undefined;
      const next: LarkMemoryState = { ...current };
      for (const [k, value] of Object.entries(patch)) {
        if (value === undefined) {
          delete (next as any)[k];
        } else {
          (next as any)[k] = value;
        }
      }
      next.v = 1;
      if (pendingTurn) {
        const status = await pendingTurn.jobs.enqueuePendingTurn({ scope: pendingTurn.scope, taskId: pendingTurn.taskId, expectedState: raw, state: JSON.stringify(next) });
        if (status === 'consumed') return undefined;
        if (status === 'enqueued') return next;
      } else if (await this.write(key, raw, JSON.stringify(next))) return next;
    }
    throw new LarkMemoryError('MEMORY_WRITE_CONFLICT', '会话记忆状态正在被并发修改，请稍后重试。', 409);
  }

  private notifyChange(scope: LarkMemoryScope) {
    if (this.onChange) {
      try {
        void Promise.resolve(this.onChange(scope)).catch(() => undefined);
      } catch {}
    }
  }

  private async read(scope: LarkMemoryScope): Promise<{ raw: string | undefined; stored: StoredLarkMemory }> {
    await this.migrateLegacy(scope);
    return this.readKey(larkMemoryKey(scope));
  }

  private async readKey(key: string): Promise<{ raw: string | undefined; stored: StoredLarkMemory }> {
    const raw = await this.configs.get(key);
    return { raw, stored: parseLarkMemoryLedger(raw, key) };
  }

  /** 读-改-写；mutation 返回 undefined 表示无需写入。compareAndSet 冲突时重读重试。 */
  private async mutate(scope: LarkMemoryScope, mutation: (entries: LarkMemoryEntry[]) => LarkMemoryEntry[] | undefined) {
    await this.migrateLegacy(scope);
    await this.mutateKey(larkMemoryKey(scope), stored => {
      const entries = mutation(stored.entries);
      return entries && { ...stored, entries };
    });
  }

  /** 整份账本的读-改-写：条目之外的字段（migratedChats）原样带回。 */
  private async mutateKey(key: string, mutation: (stored: StoredLarkMemory) => StoredLarkMemory | undefined) {
    for (let attempt = 0; attempt < maxWriteAttempts; attempt++) {
      const { raw, stored } = await this.readKey(key);
      const next = mutation(stored);
      if (!next) return;
      if (await this.write(key, raw, JSON.stringify(next))) return;
    }
    throw new LarkMemoryError('MEMORY_WRITE_CONFLICT', '会话记忆正在被并发修改，请稍后重试。', 409);
  }

  private async write(key: string, expected: string | undefined, value: string): Promise<boolean> {
    if (!this.configs.compareAndSet) { await this.configs.set(key, value); return true; }
    return this.configs.compareAndSet(key, expected, value);
  }

  /**
   * 群池访问前，把该群旧版本按群保存的账本与状态并入群池；同一进程内每个群只做一次。
   *
   * 顺序是「先并入、再给旧键写迁移占位」。并入的结果和「该群已并入」的标记（池账本、池状态各自的
   * migratedChats）在同一次 CAS 里写入：中途崩溃后重放时，看到标记就只补写旧键占位、不再合并。
   * 不能靠按 id / taskId 去重来重放——崩溃后别的群可能已经消费了并入的轮次、删掉了并入的条目
   * 并修剪了墓碑，再合并一次会把它们找回来。配置仓库没有删除接口，旧键改写成带 migratedTo 的占位，
   * 形状仍是 v1（空账本 / 零计数），回滚到旧版本读到的是空记录而不是损坏记录。
   */
  private migrateLegacy(scope: LarkMemoryScope): Promise<void> {
    if (!isLarkGroupMemoryPool(scope) || scope.chatId === scope.pool) return Promise.resolve();
    const key = `${scope.appId}\u0000${scope.chatId}`;
    let run = this.migrations.get(key);
    if (!run) {
      const started = this.runLegacyMigration(scope);
      run = started;
      this.migrations.set(key, started);
      // 失败（冲突耗尽、旧账本损坏）不缓存，下次访问重试；错误照常抛给这次访问。
      started.catch(() => { if (this.migrations.get(key) === started) this.migrations.delete(key); });
    }
    return run;
  }

  private async runLegacyMigration(scope: LarkMemoryScope): Promise<void> {
    const legacy = { appId: scope.appId, pool: scope.chatId };
    const ledgerKey = larkMemoryKey(legacy);
    const stateKey = larkMemoryStateKey(legacy);
    for (let attempt = 0; attempt < maxWriteAttempts; attempt++) {
      const [ledgerRaw, stateRaw] = await Promise.all([this.configs.get(ledgerKey), this.configs.get(stateKey)]);
      const ledger = unmigrated(ledgerRaw);
      const state = unmigrated(stateRaw);
      if (!ledger && !state) return;
      const at = this.now().toISOString();
      if (ledger) {
        const legacyEntries = parseLarkMemoryLedger(ledger, ledgerKey).entries;
        await this.mutateKey(larkMemoryKey(scope), stored => stored.migratedChats?.[scope.chatId] ? undefined : {
          v: 1,
          entries: mergeLegacyEntries(stored.entries, legacyEntries, scope.chatId, at) ?? stored.entries,
          migratedChats: { ...stored.migratedChats, [scope.chatId]: at }
        });
      }
      if (state) {
        const legacyState = parseLarkMemoryState(state);
        await this.mutateStateKey(larkMemoryStateKey(scope), current => current.migratedChats?.[scope.chatId] ? undefined : {
          ...mergeLegacyState(current, legacyState, scope.chatId),
          migratedChats: { ...current.migratedChats, [scope.chatId]: at }
        });
      }
      const marker = { migratedTo: scope.pool, migratedAt: at };
      const ledgerMarked = !ledger || await this.write(ledgerKey, ledger, JSON.stringify({ v: 1, entries: [], ...marker }));
      const stateMarked = !state || await this.write(stateKey, state, JSON.stringify({ v: 1, turnsSinceExtraction: 0, turnsSinceConsolidation: 0, ...marker }));
      if (ledgerMarked && stateMarked) {
        if (ledger) this.notifyChange(scope);
        return;
      }
    }
    throw new LarkMemoryError('MEMORY_WRITE_CONFLICT', '旧的按群记忆正在被并发修改，尚未并入群共享记忆，请稍后重试。', 409);
  }
}
