import { type StoredLarkConfig, RuntimeError } from '@dutydeck/shared';
import type { LarkMemoryScope } from './scope.js';
import { createHash } from 'node:crypto';

export const larkMemoryEnabled = (config: Pick<StoredLarkConfig, 'memoryEnabled' | 'defaultGroupParticipation'>): boolean =>
  config.memoryEnabled ?? (config.defaultGroupParticipation === 'selective' || config.defaultGroupParticipation === 'eager');
export type LarkMemorySource = 'user' | 'agent' | 'extraction' | 'consolidation';

export interface LarkMemoryEntry {
  /** `mem_` + 8 位十六进制，用户在 /forget 与 Agent 在 memory remove 里引用它。 */
  id: string;
  /** ≤ 1000 字符，已归一化。 */
  content: string;
  /** user：用户 /remember；agent：Agent 保存；extraction：后台提取；consolidation：整理。 */
  source: LarkMemorySource;
  /** slug 规则：^[a-z0-9][a-z0-9_-]{0,31}$；默认 'general'。 */
  topic: string;
  createdAt: string;
  /** 保存者的 open_id；agent/extraction/consolidation 时为触发轮的发送人。 */
  createdBy?: string;
  /** 触发保存的飞书消息，供追溯。 */
  messageId?: string;
  /** 保存动作发生在哪个会话。 */
  sessionId?: string;
  /** extraction 的证据任务，或 Agent 保存动作所在的任务；结果卡与 Web 任务详情据此列出「本轮新记下」。 */
  taskId?: string;
  /** 来源聊天；群池里据此区分本群与其他群的条目。旧条目迁移时补上原群，跨群合并的整理条目没有。 */
  chatId?: string;
  /** 本条替换了哪些条目。 */
  supersedes?: string[];
  /** 被哪条替换（同时有 deletedAt）。 */
  supersededBy?: string;
  deletedAt?: string;
  /** open_id、'consolidation'，或迁移去重时的 'migration'。 */
  deletedBy?: string;
}

export function groupMemoryByTopic(entries: LarkMemoryEntry[]): Map<string, LarkMemoryEntry[]> {
  const groups = new Map<string, LarkMemoryEntry[]>();
  for (const entry of entries) {
    let group = groups.get(entry.topic);
    if (!group) {
      group = [];
      groups.set(entry.topic, group);
    }
    group.push(entry);
  }
  return groups;
}

export interface StoredLarkMemory {
  v: 1;
  entries: LarkMemoryEntry[];
  /** 已并入本池的旧按群账本：chatId → 并入时间。和并入的条目同一次写入，重放迁移看到它就不再合并。 */
  migratedChats?: Record<string, string>;
}

export interface LarkMemoryPendingTurn { sessionId: string; taskId: string; completedAt: string; chatId?: string; senderId?: string; senderKind?: 'human' | 'bot'; sourceMessageId?: string }

export interface LarkMemoryState {
  v: 1;
  appliedJobId?: string;
  turnsSinceExtraction: number;
  turnsSinceConsolidation: number;
  /** 待提取的已完成轮次；coordinator 每个 completed 轮次追加一条，提取消费后移除。 */
  pendingTurns?: LarkMemoryPendingTurn[];
  lastExtractionAt?: string;
  lastConsolidationAt?: string;
  lastConsolidationInputHash?: string;
  lastConsolidationHash?: string;
  indexOverBudget?: boolean;
  /** 各类型最近一次失败的时间；退避只看自己这一类，成功后清除。lastRun 只代表最近一次运行。 */
  lastFailureAt?: { extraction?: string; consolidation?: string };
  running?: { kind: 'extraction' | 'consolidation'; sessionId?: string; startedAt: string; token?: string; owner?: import('@dutydeck/storage').ProcessIdentity };
  lastRun?: {
    kind: 'extraction' | 'consolidation';
    at: string;
    ok: boolean;
    added: number;
    superseded: number;
    retired: number;
    retopiced: number;
    rejected: number;
    error?: string;
  };
  /** 已并入本池的旧按群状态：chatId → 并入时间。和并入的状态同一次写入，重放迁移看到它就不再合并。 */
  migratedChats?: Record<string, string>;
}

export const larkMemoryLimits = {
  /** 单条记忆字符上限；记忆是一句话的事实，不是文档。 */
  entryChars: 1_000,
  /** 每个记忆池的有效记忆上限；到达后 add 失败并提示先 /forget。 */
  liveEntries: 200,
  /** `pendingTurns` 队列长度，满了丢最旧。 */
  pendingTurns: 24,
  /** 保留的墓碑上限，超出后按删除时间修剪最旧的。 */
  tombstones: 100,
  /** 索引字符上限。 */
  indexChars: 3_000,
  /** 主题数上限。 */
  topics: 12,
  /** 每个主题记忆条数上限。 */
  entriesPerTopic: 30,
  /** 索引单行字符上限。 */
  indexLineChars: 160,
  /** 每个记忆池的「不许记」规则上限。 */
  ignoreRules: 20,
  /** 单条「不许记」规则的字符上限。 */
  ignoreRuleChars: 200,
  /** 每个会话保留最近几轮的记忆记录；更早的结果卡上的删除按钮失效，改用 /forget。 */
  turnsPerSession: 20
} as const;

export const larkMemoryKey = (scope: Pick<LarkMemoryScope, 'appId' | 'pool'>) => `lark.memory.${scope.appId}.${scope.pool}`;

export const larkMemoryStateKey = (scope: Pick<LarkMemoryScope, 'appId' | 'pool'>) => `lark.memory.state.${scope.appId}.${scope.pool}`;
export const larkMemoryIgnoreKey = (scope: Pick<LarkMemoryScope, 'appId' | 'pool'>) => `lark.memory.ignore.${scope.appId}.${scope.pool}`;
export const larkMemoryTurnsKey = (sessionId: string) => `lark.memory.turns.${sessionId}`;
/** 「不许记」规则：群成员用 /memory ignore 按记忆池设置；后台提取把它们写进约束，写入前再按规则过滤一次。 */
export interface LarkMemoryIgnoreRule {
  /** `ign_` + 8 位十六进制，/memory ignore remove 引用它。 */
  id: string;
  /** 一句话描述什么不许记，已归一化。 */
  text: string;
  createdAt: string;
  createdBy?: string;
  /** 设置规则的聊天；群共享池里的规则对本机器人所在的各群都生效。 */
  chatId?: string;
}

/**
 * 一轮任务注入了哪些记忆：派发时写一次。本轮新记下的记忆不在这里记，按条目的 taskId 反查。
 * 同一会话的记录存在一行里，只留最近 turnsPerSession 轮：configs 表只增不删，每轮一行会随任务数一直涨。
 */
export interface LarkMemoryTurnRecord {
  v: 1;
  taskId: string;
  sessionId: string;
  appId: string;
  chatId: string;
  pool: string;
  injected: string[];
  at: string;
}

/** 结果卡与 Web 任务详情读的一轮记忆：注入与新记下的条目都含已删除的，修剪掉的墓碑不再列出。 */
export interface LarkMemoryTurnView {
  record: LarkMemoryTurnRecord;
  scope: LarkMemoryScope;
  shared: boolean;
  injected: LarkMemoryEntry[];
  written: LarkMemoryEntry[];
}

/** 只读状态摘要，供 /memory 回执与后台页面使用。 */
export interface LarkMemoryStatus {
  appId: string;
  /** 池标识：群共享池为 larkGroupMemoryPool，按群独立池为 group_<chatId>，私聊为 chatId。 */
  pool: string;
  /** 群共享池（各群共用）；按群独立池和私聊为 false。 */
  shared: boolean;
  liveEntries: number;
  topics: number;
  pendingTurns: number;
  running?: NonNullable<LarkMemoryState['running']>;
  lastRun?: NonNullable<LarkMemoryState['lastRun']>;
  lastExtractionAt?: string;
  lastConsolidationAt?: string;
  lastFailureAt?: NonNullable<LarkMemoryState['lastFailureAt']>;
}

export class LarkMemoryError extends RuntimeError {
  constructor(code: string, message: string, statusCode = 400) {
    super(code, message, statusCode);
    this.name = 'LarkMemoryError';
  }
}

export interface AddLarkMemoryInput {
  content: string;
  source: LarkMemorySource;
  topic?: string;
  createdBy?: string;
  messageId?: string;
  sessionId?: string;
  taskId?: string;
  /** 来源聊天，由调用方显式给出；不从 scope 推断，跨群合并的整理条目不写。 */
  chatId?: string;
  supersedes?: string[];
}

export type LarkMemoryBatchStep =
  | { op: 'add'; input: AddLarkMemoryInput }
  | { op: 'remove'; id: string; deletedBy?: string }
  | { op: 'retopic'; id: string; topic: string };

export interface LarkMemoryBatchResult { added: LarkMemoryEntry[]; removed: number; retopiced: number; fingerprint?: string }

/** Stable across list order; tombstones are not part of the consolidation input. */
export function larkMemoryFingerprint(entries: LarkMemoryEntry[]): string {
  return createHash('sha256').update(JSON.stringify(entries.filter(entry => !entry.deletedAt).slice().sort((a, b) => a.id.localeCompare(b.id)))).digest('hex');
}

export interface LarkMemoryStoreOptions {
  now?: () => Date;
  newId?: () => string;
  onChange?: (scope: LarkMemoryScope) => unknown;
  /** 群的内外部记录过期时向飞书重新核实一次，最多等几秒；没过期时马上返回。不给就只看本地记录。 */
  refreshGroup?: (appId: string, chatId: string) => Promise<unknown>;
}
