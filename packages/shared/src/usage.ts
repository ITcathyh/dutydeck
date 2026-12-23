/**
 * 用量账本：每轮 Agent 执行（一个 attempt）记一条，按 Bot、群、触发人、来源汇总，
 * 并据此执行每个 Bot / 每个群 / 某人在某 Bot 的月度上限（金额、token、任务次数）。
 */
export const usageCategories = ['explicit', 'proactive', 'scheduled', 'background'] as const;
/** explicit：群、私聊、Web 里人发起；proactive：群参与主动介入；scheduled：定时任务、持续委托；background：判定、记忆提取、回复生成等。 */
export type UsageCategory = (typeof usageCategories)[number];
/** reported：Agent 报了成本；estimated：费率完整；unpriced：有 token 但无法完整计价；unavailable：无用量。 */
export type UsageDataStatus = 'reported' | 'estimated' | 'unpriced' | 'unavailable';

export interface UsageLedgerEntry {
  id: string;
  recordedAt: string;
  appId?: string;
  chatId?: string;
  sessionId: string;
  taskId: string;
  attemptId: string;
  /** 编排子步骤、Leader/Worker 归到发起它的根任务；根任务自身不填。 */
  rootTaskId?: string;
  rootSessionId?: string;
  actorId?: string;
  category: UsageCategory;
  /** 细分来源，例如 lark_group、lark_p2p、web、decision、memory、work_item。 */
  origin: string;
  agentId: string;
  model?: string;
  /** 实际服务商只采用读数明确提供的证据；不能从 Agent 名称推断。 */
  provider?: string;
  modelSource?: 'reading' | 'task' | 'session' | 'agent' | 'runtime' | 'unknown' | 'legacy_unknown';
  pricingSource?: 'reported' | 'builtin_model' | 'custom_model' | 'custom_default' | 'unmatched' | 'none' | 'legacy_unknown';
  pricingVersion?: string;
  pricingMatch?: string;
  unpricedReason?: 'unknown_model' | 'cache_write_rate_missing' | 'legacy_cache_write_rate_unknown' | 'usage_incomplete';
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  costEstimated: boolean;
  dataStatus: UsageDataStatus;
  /** Agent 报的会话累计成本读数，下一轮求差的基线。 */
  cumulativeCostUsd?: number;
  /** 本轮 token 取自的 ACPX 按请求用量键；同一会话里同一个键只计一次。 */
  usageRef?: string;
}

export type UsageTokens = Pick<UsageLedgerEntry, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>;
export type UsageModelTokens = UsageTokens & { model?: string };

const tokenFields = {
  inputTokens: 'inputTokens', outputTokens: 'outputTokens',
  cacheReadTokens: 'cachedReadTokens', cacheWriteTokens: 'cachedWriteTokens'
} as const;
const tokenKeys = Object.keys(tokenFields) as Array<keyof UsageTokens>;
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** A native split is usable only when every group has valid counts and all four token sums match the turn. */
export function readUsageModelSplit(breakdown: unknown, byModel: unknown): { groups: UsageModelTokens[]; matchesTotal: boolean } {
  const readTokens = (value: unknown): UsageTokens | undefined => {
    const source = record(value);
    if (!source) return undefined;
    const tokens: UsageTokens = {};
    for (const key of tokenKeys) {
      const count = source[tokenFields[key]];
      if (count === undefined) continue;
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return undefined;
      tokens[key] = count;
    }
    return Object.keys(tokens).length ? tokens : undefined;
  };
  const total = readTokens(breakdown);
  const groups: UsageModelTokens[] = [];
  for (const value of Array.isArray(byModel) ? byModel : []) {
    const group = record(value);
    const tokens = readTokens(group?.breakdown);
    if (!tokens) continue;
    const model = typeof group?.model === 'string' ? group.model.trim() : '';
    groups.push({ ...tokens, ...(model ? { model } : {}) });
  }
  const matchesTotal = Boolean(total && Array.isArray(byModel) && groups.length > 0 && groups.length === byModel.length
    && tokenKeys.every(key => groups.reduce((sum, group) => sum + (group[key] ?? 0), 0) === (total[key] ?? 0)));
  return { groups, matchesTotal };
}

/** Native turn evidence for one counted attempt. The amount, when present, is the persisted turn total. */
export interface UsageTurnModelBreakdown {
  attemptId: string;
  groups: UsageModelTokens[];
  matchesTotal: boolean;
  partial: boolean;
  costUsd?: number;
  costEstimated: boolean;
}

export interface UsageTotals {
  entries: number;
  /** Records reporting tokens; cost-only records are not token zeroes. */
  tokenEntries?: number;
  partialTokenEntries?: number;
  costUsd: number;
  estimatedCostUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** 没有用量数据的记录数（PTY 等）。 */
  unavailable: number;
  unpriced: number;
  pricedEntries: number;
  unknownCostEntries: number;
  /** 已计价记录 / 总记录；没有记录时为 null，不代表免费。 */
  costCoverage: number | null;
  /** costUsd 里不计入月度上限的部分（终端模式 Codex 的估算）。 */
  capExcludedCostUsd?: number;
}
/**
 * 终端模式 Codex 读数的 usageRef 前缀（pty-driver 的 codex-turn-usage.ts）。这些记录入账、出现在用量报表里，
 * 但暂不计入月度上限、75%/95% 提醒和 /status 的已用比例（是否计入待定），上限口径与入账前一致。
 */
export const codexTerminalUsageRefPrefix = 'codex-pty:';
/** 这条记录不计入月度上限（按 codexTerminalUsageRefPrefix 判断）。 */
export const isCapExcludedUsage = (usageRef: string | undefined) => usageRef?.startsWith(codexTerminalUsageRefPrefix) === true;
/** model 筛选里表示「没有记下型号」的记录。 */
export const usageUnknownModel = '__unknown__';
/** since 含、until 不含（ISO 时刻）；model 可取 usageUnknownModel。 */
export interface UsageFilter { since?: string; until?: string; appId?: string; chatId?: string; actorId?: string; sessionId?: string; rootSessionId?: string; model?: string; agentId?: string; origin?: string;
  /** 按月度上限口径汇总：不计入上限的记录（见 codexTerminalUsageRefPrefix）费用按未知、无用量数据算。只作用于 totals。 */
  capCounted?: boolean }
/** day 按 daemon 本地时区的日历日分组（YYYY-MM-DD），升序；其余按成本降序。 */
export type UsageDimension = 'appId' | 'chatId' | 'actorId' | 'category' | 'model' | 'agentId' | 'origin' | 'day';
/** 缺 model（或 appId 等）的分组表示该维度未知，不并入任何已知值。 */
export interface UsageGroup extends UsageTotals { appId?: string; chatId?: string; actorId?: string; category?: UsageCategory; model?: string; agentId?: string; origin?: string; day?: string }
/**
 * 一个根任务名下的用量：根任务自身与归到它的编排子步骤各记一次，合并成一行，不重复计数。
 * sessionId 是任务详情所在的会话（子步骤指向发起它的根会话）。
 */
export interface UsageTaskRow extends UsageTotals {
  taskId: string;
  sessionId: string;
  appId?: string;
  chatId?: string;
  agentId: string;
  origin: string;
  models: string[];
  firstRecordedAt: string;
  lastRecordedAt: string;
  /** 其中来自子步骤的记录数。 */
  subStepEntries: number;
  modelBreakdowns?: UsageTurnModelBreakdown[];
}
/** 明细查询里的精确匹配筛选；model 可取 usageUnknownModel。 */
export interface UsageReportFilter { model?: string; agentId?: string; appId?: string; origin?: string }
export interface UsageReport {
  /** 日历日按这个时区切分；offsetMinutes 是现在的 UTC 偏移（东八区为 480）。 */
  timezone: { name: string; offsetMinutes: number };
  /** from / to 是含首尾的本地日历日；since 含、until 不含（ISO 时刻）。 */
  range: { from: string; to: string; since: string; until: string };
  filter: UsageReportFilter;
  totals: UsageTotals;
  /** 范围内每个有记录的日历日，升序；没有记录的日子不出现，由界面补零。 */
  daily: UsageGroup[];
  models: UsageGroup[];
  agents: UsageGroup[];
  bots: UsageGroup[];
  origins: UsageGroup[];
  /** 筛选下拉的候选：只受时间范围限制，不受其它筛选影响；models 里的 null 表示有记录没有记下型号。 */
  options: { models: Array<string | null>; agentIds: string[]; appIds: string[]; origins: string[] };
}
export interface UsageTaskPage { total: number; tasks: UsageTaskRow[] }

/** user：某人在某个机器人上（actorId 是该机器人视角的 open_id）。 */
export type UsageCapScope = 'bot' | 'group' | 'user';
export type UsageCapMetric = 'cost' | 'tokens' | 'tasks';
export interface UsageCapTarget { scope: UsageCapScope; appId: string; chatId?: string; actorId?: string }
/** 金额、token、任务次数至少设一项，任一项用满即拒绝新任务。 */
export interface UsageCap extends UsageCapTarget { monthlyCostUsd?: number; monthlyTokens?: number; monthlyTasks?: number; updatedAt: string }
/** 本月按上限口径的已用量。unknownTokenEntries 是没有任何用量数据的轮次，partialTokenEntries 是只读到部分 token 的轮次。 */
export interface UsageCapUsage { costUsd: number; tokens: number; tasks: number; unknownCostEntries: number; unpriced: number; unavailable: number; unknownTokenEntries: number; partialTokenEntries: number }
export interface UsageCapStatus extends UsageCap { used: UsageCapUsage; warnings: string[] }
/** token 上限的口径：输入（不含缓存命中）+ 缓存写入 + 输出；缓存读取不计。 */
export const usageCapTokens = (totals: Pick<UsageTotals, 'inputTokens' | 'cacheWriteTokens' | 'outputTokens'>) => totals.inputTokens + totals.cacheWriteTokens + totals.outputTokens;
/** 一个已派发的根任务占用的次数名额。slot 相同的任务只计一次（同一条飞书消息的自动换会话、兜底重试等）。独立发起的多份对比没有根任务，taskId 是工作项编号。 */
export interface UsageTaskClaim { appId: string; month: string; taskId: string; slot: string; chatId?: string; actorId?: string }
export interface UsageTaskCountFilter { appId: string; month: string; chatId?: string; actorId?: string }

/** 未配置即关闭；启用后约束所有自动根任务的准入次数，不是美元预留。 */
export interface UsageBackgroundLimits { defaultMonthlyTasks?: number; bots?: Record<string, number> }
export interface UsageBackgroundUsage { appId: string; tasks: number }
export interface UsageBackgroundBudget extends UsageBackgroundLimits { month: string; usage: UsageBackgroundUsage[] }

export interface UsageLedgerRepository {
  /** 同一 attempt 只记一条；已记过返回 false。 */
  append(entry: UsageLedgerEntry): Promise<boolean>;
  hasAttempt(attemptId: string): Promise<boolean>;
  /** 按 taskId 幂等、按 Bot/月原子认领；失败返回 false。计次口径：已接受的任务，加上刚认领、还在接收中的。 */
  claimBackgroundTask(appId: string, month: string, taskId: string, limit: number, now?: Date): Promise<boolean>;
  backgroundTaskCounts(month: string, now?: Date): Promise<UsageBackgroundUsage[]>;
  /** 退还这个任务占用的普通次数和自动任务次数；任务已被接收时什么都不做。 */
  releaseTask(taskId: string): Promise<void>;
  hasUsageRef(sessionId: string, usageRef: string): Promise<boolean>;
  /** 上一次记下的会话累计成本；账本里没有时取事件表里其他轮次最后一次上报的累计成本。 */
  lastCumulativeCost(sessionId: string, excludeAttemptId?: string): Promise<number | undefined>;
  /** Read-only entries for authorized offline analysis; does not change billing aggregation. */
  listEntries(filter: UsageFilter, taskIds?: string[]): Promise<UsageLedgerEntry[]>;
  totals(filter: UsageFilter): Promise<UsageTotals>;
  summarize(dimension: UsageDimension, filter: UsageFilter): Promise<UsageGroup[]>;
  /** Distinct filter choices without token/cost aggregation. */
  listOptions(filter: UsageFilter): Promise<UsageReport['options']>;
  /** 按根任务合并后的分页列表，最近的在前；各行合计等于同一筛选下的 totals。 */
  listTasks(filter: UsageFilter, page: { limit: number; offset: number }): Promise<UsageTaskPage>;
  listCaps(): Promise<UsageCap[]>;
  /** 整行覆盖：没给的指标即清除。 */
  setCap(cap: Omit<UsageCap, 'updatedAt'>): Promise<UsageCap>;
  deleteCap(target: UsageCapTarget): Promise<boolean>;
  /**
   * 原子占用一次根任务名额：limits 里任一范围已满就不占用并返回那个范围；slot 已占过的直接通过。
   * 不设上限时也照常记录，月中新设次数上限时能算上本月已派发的任务。
   * 给了 automaticLimit 时在同一事务里再占一次自动任务名额，两边都有余量才一起占用。
   */
  claimTask(claim: UsageTaskClaim, limits: Array<{ scope: UsageCapScope; limit: number }>, now: Date, automaticLimit?: number): Promise<{ claimed: true } | { claimed: false; scope: UsageCapScope; used: number } | { claimed: false; scope: 'automatic' }>;
  hasTaskSlot(appId: string, month: string, slot: string, now: Date): Promise<boolean>;
  /** 计次口径（按 slot 去重）：已接受的任务和已开始的工作项（从未提交给执行端就取消的退还），加上刚占用、还在接收中的。 */
  taskCount(filter: UsageTaskCountFilter, now: Date): Promise<number>;
  /** 每个上限、每个月、每个指标、每个阈值只认领成功一次；发送失败时 release 让下一次重试。 */
  claimAlert(target: UsageCapTarget, month: string, metric: UsageCapMetric, threshold: number): Promise<boolean>;
  releaseAlert(target: UsageCapTarget, month: string, metric: UsageCapMetric, threshold: number): Promise<void>;
}

/** 明细查询：from / to 是 daemon 本地时区的日历日（YYYY-MM-DD，含首尾两天），其余是精确匹配的筛选。 */
export type UsageReportQuery = UsageReportFilter & { from?: string; to?: string };
export interface UsageSummaryWindow<Totals = UsageTotals, Group = UsageGroup> { since: string; totals: Totals; bots: Group[]; chats: Group[]; actors: Group[]; categories: Group[] }
