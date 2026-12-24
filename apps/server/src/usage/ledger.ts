import { createHash } from 'node:crypto';
import { z } from 'zod';
import { executionTaskId } from '@dutydeck/storage/helpers';
import { type UsageReportQuery, type UsageSummaryWindow, backgroundKindFor, backgroundSource, canonicalExecutionJson, errorMessage, isCapExcludedUsage, makeId, parseLarkSourceId, readUsageModelSplit, RuntimeError, type UsageBackgroundLimits, type UsageBackgroundBudget, type AttemptRef, type RepositoryBundle, type Session, type TaskRequestV1, usageCapTokens, type UsageCap, type UsageCapMetric, type UsageCapScope, type UsageCapStatus, type UsageCapTarget, type UsageCapUsage, type UsageCategory, type UsageLedgerEntry, type UsageTotals, type UsageFilter, type UsageReport, type UsageTaskPage, type UsageTokens } from '@dutydeck/shared';
import { isLarkPerGroupMemoryPool, larkMemoryScopeOfPool } from '../memory/scope.js';

export type { UsageReportQuery, UsageSummaryWindow } from '@dutydeck/shared';

const rateSchema = z.object({ inputPerMTok: z.number().nonnegative(), cachedInputPerMTok: z.number().nonnegative(), outputPerMTok: z.number().nonnegative(), cacheWritePerMTok: z.number().nonnegative().optional(), provider: z.string().trim().min(1).optional() }).strict();
const modelRateSchema = rateSchema.extend({ match: z.string().trim().min(1) }).strict();
const pricingSchema = z.object({ version: z.string().trim().min(1).optional(), default: rateSchema, models: z.array(modelRateSchema) }).strict();
/** 叠加条目与基础条目按型号名 + provider（都不分大小写，没写 provider 记为空）配对：只替换同型号、同 provider 的条目。 */
const pricingEntryKey = (entry: { match: string; provider?: string | undefined }) => `${entry.match.toLowerCase()}\u0000${entry.provider?.toLowerCase() ?? ''}`;
const extraPricingSchema = z.object({ version: z.string().trim().min(1).optional(), models: z.array(modelRateSchema) }).strict().superRefine((extra, ctx) => {
  const seen = new Set<string>();
  extra.models.forEach((entry, index) => {
    const key = pricingEntryKey(entry);
    if (seen.has(key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['models', index], message: `型号 ${entry.match}${entry.provider ? `（provider ${entry.provider}）` : ''} 重复出现` });
    seen.add(key);
  });
});
export type UsagePricing = z.infer<typeof pricingSchema> & { source?: 'builtin' | 'custom' };
/** withExtraPricing 叠加进来的条目：命中它们的用量即使基础表是内置表也记为 custom_model。不写进价格表对象，pricingVersion 的哈希不受影响。 */
const overlayEntries = new WeakSet<object>();
const backgroundLimitsSchema = z.object({ defaultMonthlyTasks: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(), bots: z.record(z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)).optional() }).strict();
export function parseUsageBackgroundLimits(json?: string): UsageBackgroundLimits {
  return json?.trim() ? backgroundLimitsSchema.parse(JSON.parse(json)) : {};
}

/**
 * 估算单价（美元 / 百万 token），只在 Agent 不报成本时使用（codex-acp、终端模式 Claude），结果一律标为估算。
 * OpenAI 部分按公开标价（https://openai.com/api/pricing ，2025 年末版本）录入，未与实际账单核对。
 * Claude 部分取自 Anthropic 官方定价页（https://platform.claude.com/docs/en/about-claude/pricing ，2026-10-13 查阅）：
 * 输入、缓存读、缓存写、输出四项；缓存写按 5 分钟档（1 小时档单价更高，账本不区分，所以含 1 小时缓存写的会被低估）。
 * 没有计入的官方加价：美国境内推理（inference_geo=us）1.1 倍、Opus 快速模式、Batch 折扣；账本读不到这些开关。
 * Haiku 5.5 的单价按单次请求的提示长度分档（10 万 token 内 / 超过），账本只有整轮合计，分不了档，所以不录入，记为未定价。
 * 匹配规则：按模型名最长前缀（型号边界）匹配，内置表不对未知型号使用 default；Claude 型号名在前缀之后只允许
 * 日期后缀（-YYYYMMDD）或 -latest，所以 claude-opus-5-6 不会落到 claude-opus-5 的价格上。
 * 自定义 default 是明确的兜底估算。token 按 ACP 适配器的口径：inputTokens 不含缓存命中，缓存命中单列在 cachedReadTokens，
 * 两者分别按 input、cachedInput 计。已安装的 codex-acp 1.12.1-preview.4 在 dist/index.js 的 toTokenCount 里把
 * inputTokens 换算成 inputTokens - cachedInputTokens，toPromptUsage 再把 cachedInputTokens 报成 cachedReadTokens；
 * claude-agent-acp 沿用 Anthropic 的 input_tokens，本来就不含缓存。
 * 部署时可用 DUTYDECK_USAGE_PRICING_JSON 整表覆盖，或用 DUTYDECK_USAGE_PRICING_EXTRA_JSON 只给个别型号叠加单价（见 withExtraPricing）。
 */
const claudeRate = (inputPerMTok: number, cacheWritePerMTok: number, cachedInputPerMTok: number, outputPerMTok: number) => ({ inputPerMTok, cachedInputPerMTok, outputPerMTok, cacheWritePerMTok });
export const defaultUsagePricing: UsagePricing = {
  source: 'builtin', version: 'public-2026-10-v2',
  default: { inputPerMTok: 1.25, cachedInputPerMTok: 0.125, outputPerMTok: 10 },
  models: [
    { match: 'gpt-5.2', inputPerMTok: 1.75, cachedInputPerMTok: 0.175, outputPerMTok: 14 },
    { match: 'gpt-5.1-codex-mini', inputPerMTok: 0.25, cachedInputPerMTok: 0.025, outputPerMTok: 2 },
    { match: 'gpt-5-mini', inputPerMTok: 0.25, cachedInputPerMTok: 0.025, outputPerMTok: 2 },
    { match: 'gpt-5-nano', inputPerMTok: 0.05, cachedInputPerMTok: 0.005, outputPerMTok: 0.4 },
    { match: 'gpt-5', inputPerMTok: 1.25, cachedInputPerMTok: 0.125, outputPerMTok: 10 },
    { match: 'claude-fable-5-1', ...claudeRate(10, 12.5, 0.25, 50) },
    { match: 'claude-fable-5', ...claudeRate(10, 12.5, 1, 50) },
    { match: 'claude-opus-5-5', ...claudeRate(4, 5, 0.2, 20) },
    { match: 'claude-opus-5', ...claudeRate(5, 6.25, 0.5, 25) },
    { match: 'claude-opus-4-8', ...claudeRate(5, 6.25, 0.5, 25) },
    { match: 'claude-opus-4-7', ...claudeRate(5, 6.25, 0.5, 25) },
    { match: 'claude-opus-4-6', ...claudeRate(5, 6.25, 0.5, 25) },
    { match: 'claude-opus-4-5', ...claudeRate(5, 6.25, 0.5, 25) },
    { match: 'claude-sonnet-5-5', ...claudeRate(2, 2.5, 0.1, 10) },
    { match: 'claude-sonnet-5', ...claudeRate(2, 2.5, 0.2, 10) },
    { match: 'claude-sonnet-4-6', ...claudeRate(3, 3.75, 0.3, 15) },
    { match: 'claude-sonnet-4-5', ...claudeRate(3, 3.75, 0.3, 15) },
    { match: 'claude-haiku-4-5', ...claudeRate(1, 1.25, 0.1, 5) }
  ]
};
export function parseUsagePricing(json?: string): UsagePricing {
  return json?.trim() ? { ...pricingSchema.parse(JSON.parse(json)), source: 'custom' } : defaultUsagePricing;
}
/**
 * 在基础表上按型号叠加单价：叠加条目排在前面，基础表里 match 与 provider 都相同（不分大小写）的条目被替换，source 沿用基础表，
 * 所以内置表叠加后仍不对未知型号套 default。没设变量时原样返回 base，pricingVersion 不变。
 */
export function withExtraPricing(base: UsagePricing, json?: string): UsagePricing {
  if (!json?.trim()) return base;
  let extra: z.infer<typeof extraPricingSchema>;
  try { extra = extraPricingSchema.parse(JSON.parse(json)); } catch (error) {
    throw new Error(`DUTYDECK_USAGE_PRICING_EXTRA_JSON 无效：${errorMessage(error)}`);
  }
  const replaced = new Set(extra.models.map(pricingEntryKey));
  for (const entry of extra.models) overlayEntries.add(entry);
  return {
    ...base,
    version: extra.version ?? base.version,
    models: [...extra.models, ...base.models.filter(entry => !replaced.has(pricingEntryKey(entry)))]
  };
}

/** Claude Code 会在型号后加 [1m]；Bedrock / Vertex 的型号带区域与厂商前缀、-v1:0 / @日期 后缀。统一成官方 API 型号名再匹配。 */
function normalizeModelName(model: string | undefined) {
  const name = (model ?? '').trim().toLowerCase().replace(/\[[^\]]*\]$/, '');
  const claude = name.replace(/^(?:[a-z]{2,6}\.)?anthropic\./, '');
  return claude.startsWith('claude-') ? claude.replace(/-v\d+(?::\d+)?$/, '').replace(/@(\d{8})$/, '-$1') : name;
}
function matchesModel(name: string, prefix: string, strictModel = false) {
  if (name === prefix) return true;
  if (!name.startsWith(`${prefix}-`)) return false;
  const suffix = name.slice(prefix.length);
  if (prefix.startsWith('claude-')) return /^-(?:\d{8}|latest)$/.test(suffix);
  return !strictModel || /^-\d{4}-\d{2}-\d{2}$/.test(suffix);
}
function priceSelection(pricing: UsagePricing, model: string | undefined, provider = 'unknown', strictModel = false) {
  const name = normalizeModelName(model);
  const matchesProvider = (rate: z.infer<typeof rateSchema>) => !rate.provider || rate.provider.toLowerCase() === provider.toLowerCase();
  const matched = pricing.models.filter(entry => matchesProvider(entry) && matchesModel(name, entry.match.toLowerCase(), strictModel)).sort((a, b) => b.match.length - a.match.length)[0];
  const builtin = pricing.source === 'builtin';
  const rate = matched ?? (!strictModel && !builtin && matchesProvider(pricing.default) ? pricing.default : undefined);
  const pricingSource: UsageLedgerEntry['pricingSource'] = matched ? (builtin && !overlayEntries.has(matched) ? 'builtin_model' : 'custom_model') : rate ? 'custom_default' : 'unmatched';
  // Include the actual table in the hash: editing prices without a version bump
  // still leaves a distinct durable provenance key.
  const pricingVersion = `${pricing.version ?? (builtin ? 'builtin' : 'custom')}:${createHash('sha256').update(JSON.stringify(pricing)).digest('hex').slice(0, 32)}`;
  return { rate, pricingSource, pricingVersion, ...(matched ? { pricingMatch: matched.match } : {}) };
}

/** 价格表是否覆盖这个型号（不看 Agent 提供方）。内置表只认列出的型号，自定义表还有 default 兜底。 */
export function modelHasPrice(pricing: UsagePricing, model: string): boolean {
  const name = normalizeModelName(model);
  return pricing.source !== 'builtin' || pricing.models.some(entry => matchesModel(name, entry.match.toLowerCase()));
}

/**
 * 型号名是不是交给 CLI 运行时解析的别名（opus、sonnet[1m]、default 这类不带版本号的纯字母名）。
 * 账本计价优先用运行时上报的完整型号，别名实际按哪个型号计价要看运行时，单看配置判断不了有没有价。
 */
export function isRuntimeModelAlias(model: string): boolean {
  return /^[a-z]+$/.test(normalizeModelName(model));
}

function costAtRate(rate: UsagePricing['default'] | undefined, tokens: UsageTokens): number | undefined {
  if (!rate || (tokens.cacheWriteTokens ?? 0) > 0 && rate.cacheWritePerMTok === undefined) return undefined;
  return ((tokens.inputTokens ?? 0) * rate.inputPerMTok + (tokens.cacheReadTokens ?? 0) * rate.cachedInputPerMTok
    + (tokens.outputTokens ?? 0) * rate.outputPerMTok + (tokens.cacheWriteTokens ?? 0) * (rate.cacheWritePerMTok ?? 0)) / 1_000_000;
}
export function estimateCostUsd(pricing: UsagePricing, model: string | undefined, tokens: UsageTokens, provider?: string): number | undefined {
  return costAtRate(priceSelection(pricing, model, provider).rate, tokens);
}

/** 会话累计读数与上一次求差；读数变小说明 Agent 进程重启、累计从零开始，本次读数整体就是增量。 */
export function cumulativeDelta(previous: number | undefined, current: number): number {
  return previous === undefined || current < previous ? current : current - previous;
}

const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
/** ACP 驱动 turn_usage 事件的读数：usageRef/breakdown 是本轮 token（增量），cost 是会话累计成本。 */
export interface UsageReading {
  provider?: unknown; model?: unknown;
  /** ACP Agent 自己报告的当前型号（会话状态里的 currentModelId，如 codex 的 gpt-x[xhigh]）；任务、会话、Agent 都没配型号时才采用。 */
  runtimeModel?: unknown;
  usageRef?: unknown; breakdown?: Record<string, unknown>; cost?: { amount?: unknown; currency?: unknown };
  /** 终端模式 Claude：原生数据按型号拆分的 token 读数，须与 breakdown 总量核对。 */
  byModel?: unknown;
  /** 终端模式 Claude：本轮有部分用量读不到（子代理文件读失败或格式不认识），已读到的 token 只是下限，费用记为未知。 */
  partial?: unknown;
}
type Measured = Pick<UsageLedgerEntry, keyof UsageTokens | 'costUsd' | 'costEstimated' | 'dataStatus' | 'cumulativeCostUsd' | 'usageRef' | 'pricingSource' | 'pricingVersion' | 'pricingMatch' | 'unpricedReason'>;

/**
 * 读数换算成一条记录的用量：token 只在这个 usageRef 第一次出现时计入（本轮增量直接累加）；
 * 成本优先用 Agent 报的会话累计值与基线求差，没有就按单价表估算，两样都没有记为无数据。
 */
export function measureUsage(input: { reading?: UsageReading; freshTokens: boolean; baselineCostUsd?: number; model?: string; provider?: string; pricing: UsagePricing }): Measured {
  const { reading } = input;
  const usageRef = typeof reading?.usageRef === 'string' ? reading.usageRef : undefined;
  const breakdown = input.freshTokens && usageRef && reading?.breakdown && typeof reading.breakdown === 'object' ? reading.breakdown : undefined;
  const split = breakdown && reading?.byModel !== undefined ? readUsageModelSplit(breakdown, reading.byModel) : undefined;
  const count = (value: unknown) => split && !Number.isSafeInteger(value) ? undefined : finite(value);
  const tokens: UsageTokens = breakdown ? {
    inputTokens: count(breakdown.inputTokens), outputTokens: count(breakdown.outputTokens),
    cacheReadTokens: count(breakdown.cachedReadTokens), cacheWriteTokens: count(breakdown.cachedWriteTokens)
  } : {};
  const hasTokens = Object.values(tokens).some(value => value !== undefined);
  const currency = typeof reading?.cost?.currency === 'string' ? reading.cost.currency.toUpperCase() : 'USD';
  const cumulative = currency === 'USD' ? finite(reading?.cost?.amount) : undefined;
  const counted = hasTokens ? { ...tokens, usageRef } : {};
  if (cumulative !== undefined) return { ...counted, costUsd: cumulativeDelta(input.baselineCostUsd, cumulative), costEstimated: false, dataStatus: 'reported', cumulativeCostUsd: cumulative, pricingSource: 'reported' };
  if (hasTokens) {
    if (split && !split.matchesTotal) return { ...counted, pricingSource: 'none', costEstimated: false, dataStatus: 'unpriced', unpricedReason: 'usage_incomplete' };
    // 原生分组只使用明确匹配的型号费率，任一组缺价时整轮费用未知。
    const parts = (split?.groups ?? [{ ...tokens, model: input.model }]).map(group => {
      const selected = priceSelection(input.pricing, group.model, input.provider, Boolean(split));
      return { ...selected, cost: costAtRate(selected.rate, group) };
    });
    const unpriced = parts.find(part => part.cost === undefined);
    const { rate, cost: _cost, ...selected } = unpriced ?? parts[0]!;
    const matches = [...new Set(parts.flatMap(part => part.pricingMatch ?? []))];
    const provenance = { ...selected, ...(matches.length ? { pricingMatch: matches.join(' + ') } : {}) };
    if (reading?.partial === true) return { ...counted, ...provenance, costEstimated: false, dataStatus: 'unpriced', unpricedReason: 'usage_incomplete' };
    return unpriced
      ? { ...counted, ...provenance, costEstimated: false, dataStatus: 'unpriced', unpricedReason: rate ? 'cache_write_rate_missing' : 'unknown_model' }
      : { ...counted, ...provenance, costUsd: parts.reduce((total, part) => total + part.cost!, 0), costEstimated: true, dataStatus: 'estimated' };
  }
  return { costEstimated: false, dataStatus: 'unavailable', pricingSource: 'none' };
}

/** 从会话来源解析 Bot 与群/会话；子步骤等不带这些信息的会话返回空，由根任务补齐。 */
export function usageScopeOf(session: Pick<Session, 'source' | 'sourceId'>): { appId?: string; chatId?: string; chatType?: string } {
  if (!session.sourceId) return {};
  const { appId, chatId, chatType: kind } = parseLarkSourceId(session.sourceId);
  if (!appId || !chatId) return {};
  if (session.source === 'lark') return { appId, chatId, chatType: kind };
  if (session.source === backgroundSource.replyPolish) return { appId, chatId };
  if ([backgroundSource.decision, backgroundSource.response, backgroundSource.teamMemory].some(source => source === session.source)) return { appId, chatId, chatType: 'group' };
  // 记忆会话按池划分：群聊共用 groups 池，按群独立的池归到那个群，私聊一人一池（池名即会话 id）。
  if (session.source === backgroundSource.memory) {
    if (chatId === 'groups') return { appId };
    const pool = larkMemoryScopeOfPool({ appId, pool: chatId });
    return isLarkPerGroupMemoryPool(pool) ? { appId, chatId: pool.chatId, chatType: 'group' } : { appId, chatId, chatType: 'p2p' };
  }
  return {};
}

/** 按任务请求与会话来源归类；子步骤（work_item、lark-leader）的类别由调用方沿用根任务。 */
export function classifyUsage(session: Pick<Session, 'source' | 'sourceId'>, request: TaskRequestV1 | undefined, proactive: boolean): { category: UsageCategory; origin: string } {
  if (request?.namespace === 'schedule') return { category: 'scheduled', origin: parseLarkSourceId(session.sourceId).scope[0] === 'collaboration' ? 'mandate' : 'schedule' };
  if (request?.namespace === 'automation') return { category: 'scheduled', origin: 'ci' };
  const background = backgroundKindFor(session.source);
  if (background) return { category: 'background', origin: background.usageOrigin };
  if (session.source === 'work_item') return { category: 'background', origin: 'work_item' };
  if (request?.actor.kind === 'installation_owner' || !session.source) return { category: 'explicit', origin: 'web' };
  if (session.source === 'lark') {
    if (proactive) return { category: 'proactive', origin: 'participation' };
    return { category: 'explicit', origin: usageScopeOf(session).chatType === 'p2p' ? 'lark_p2p' : 'lark_group' };
  }
  return { category: 'background', origin: session.source.slice(0, 64) };
}

/**
 * 群参与判定（lark-decision）和回复生成（lark-response）会话的用量，给 /status 的参与行用。
 * PTY 等拿不到成本的会话只有条数，费用记为未知，不能当 0 加总。
 */
export async function participationUsage(repo: Pick<RepositoryBundle['usage'], 'listEntries'>, scope: { appId: string; chatId: string }, since: string) {
  const entries = (await repo.listEntries({ since, appId: scope.appId, chatId: scope.chatId })).filter(entry => entry.origin === 'decision' || entry.origin === 'response');
  return { entries: entries.length, costUsd: entries.reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0), unknown: entries.filter(entry => entry.costUsd === undefined).length };
}

export function usageMonthStart(now: Date) { return new Date(now.getFullYear(), now.getMonth(), 1); }
const monthKey = (now: Date) => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
const usd = (value: number) => `$${value.toFixed(2)}`;
const capLabel = (scope: UsageCapScope) => scope === 'group' ? '本群' : scope === 'user' ? '你在本机器人' : '本机器人';
/** 从最具体的范围查起：个人、群、机器人。 */
const capOrder: Record<UsageCapScope, number> = { user: 0, group: 1, bot: 2 };
const count = (value: number) => value.toLocaleString('en-US');
const metrics: Record<UsageCapMetric, { name: string; limit(cap: UsageCap): number | undefined; used(usage: UsageCapUsage): number; format(value: number): string }> = {
  cost: { name: '成本', limit: cap => cap.monthlyCostUsd, used: usage => usage.costUsd, format: usd },
  tokens: { name: 'token 用量', limit: cap => cap.monthlyTokens, used: usage => usage.tokens, format: count },
  tasks: { name: '任务次数', limit: cap => cap.monthlyTasks, used: usage => usage.tasks, format: value => `${count(value)} 次` }
};
const allMetrics = Object.keys(metrics) as UsageCapMetric[];
// 成本是多轮求差累加的浮点数，取整前留一点余量，避免 81% 显示成 80%。
const percent = (spent: number, cap: number) => Math.floor(spent / cap * 100 + 1e-6);
export const usageAlertThresholds = [75, 95] as const;
/** 「已用满」通知的认领档位：与 75/95 共用认领表，每个上限的每个指标每月第一次拒绝新任务时发一次。 */
const usedUpThreshold = 100;
const digestKey = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
const alertKey = (cap: UsageCap, month: string, metric: UsageCapMetric, threshold: number) => `usage_alert_${digestKey([cap.scope, cap.appId, cap.chatId ?? '', cap.actorId ?? '', month, metric, threshold])}`;

/** 本月有费用算不出来的记录（终端模式 Claude 读不到 token、模型没有单价）时，上限只覆盖了已知部分。 */
export function unknownUsageNote(totals: Pick<UsageTotals, 'unknownCostEntries' | 'unavailable' | 'unpriced'>) {
  return totals.unknownCostEntries > 0
    ? `注意：部分用量未知，上限可能不准（${totals.unknownCostEntries} 次任务的费用未知：${totals.unpriced} 次缺单价、${totals.unavailable} 次无用量数据，未计入已用金额）。`
    : '';
}
/** 读不到 token 的轮次不按 0 放过，在说明里讲清楚。 */
export function unknownTokenNote({ unknownTokenEntries, partialTokenEntries }: Pick<UsageCapUsage, 'unknownTokenEntries' | 'partialTokenEntries'>) {
  const parts = [...(unknownTokenEntries ? [`有 ${unknownTokenEntries} 次任务没有用量数据`] : []), ...(partialTokenEntries ? [`有 ${partialTokenEntries} 次任务只读到部分 token`] : [])];
  return parts.length ? `注意：${parts.join('，')}，token 上限只按读到的数量计算，可能偏低。` : '';
}
const capNotes = (cap: UsageCap, usage: UsageCapUsage) => (cap.monthlyCostUsd !== undefined ? unknownUsageNote(usage) : '') + (cap.monthlyTokens !== undefined ? unknownTokenNote(usage) : '');
export const unpricedCostCapWarning = '金额上限目前拦不住这些型号，建议改设次数或 token。';
/** 判断「近期用量全部未定价」的时间窗口。 */
const recentUsageMs = 30 * 86_400_000;

/** 被上限拒绝时的说明：哪个范围的哪一项、已用多少、何时重置、谁能在哪里调高。 */
export function capRefusal(cap: UsageCap, usage: UsageCapUsage, exhausted: UsageCapMetric[]) {
  const items = exhausted.map(metric => `${metrics[metric].name}已达上限 ${metrics[metric].format(metrics[metric].limit(cap)!)}（已用 ${metrics[metric].format(metrics[metric].used(usage))}）`);
  return `${capLabel(cap.scope)}本月${items.join('，')}，新任务不再执行，正在执行的任务不受影响。安装管理员可在 Dutydeck Web 的「用量与成本」里调高上限，否则下月 1 日起重新计算。${capNotes(cap, usage)}`;
}

/** 个人上限的数字包含本人在别的聊天里的用量，群里只说没有执行，详情私信本人。 */
export const personalCapNotice = '本次任务没有执行，原因已私信给你。';
export const personalCapUndelivered = '本次任务没有执行。原因需要私信给你，但私信没有发出去；请私聊本机器人再发一次任务查看。';
/** 拒绝说明给谁看：本人的私聊；群或别的能被他人看到的地方；不对外展示的内部任务。 */
type RefusalAudience = 'private' | 'shared' | 'internal';
type RefusedRequest = Pick<TaskRequestV1, 'namespace' | 'key' | 'actor'>;

/** 设置上限的请求：没给的指标保持原值，null 清除。 */
export interface UsageCapInput extends UsageCapTarget { monthlyCostUsd?: number | null; monthlyTokens?: number | null; monthlyTasks?: number | null }
export type UsageNoticeTarget = { appId: string; chatId: string } | { appId: string; openId: string };
/** 个人上限只私信本人；群上限发到该群；机器人上限发到这次用量所在的群或私聊。 */
function noticeTarget(cap: UsageCap, chatId: string | undefined): UsageNoticeTarget | undefined {
  if (cap.scope === 'user') return cap.actorId?.startsWith('ou_') ? { appId: cap.appId, openId: cap.actorId } : undefined;
  const target = cap.scope === 'group' ? cap.chatId : chatId;
  return target?.startsWith('oc_') ? { appId: cap.appId, chatId: target } : undefined;
}

interface Attribution { appId?: string; chatId?: string; actorId?: string; category: UsageCategory; origin: string; rootTaskId?: string; rootSessionId?: string }
export interface UsageParent { parentSessionId: string; parentTaskId?: string }
export interface UsageLedgerOptions {
  repositories: Pick<RepositoryBundle, 'usage' | 'sessions' | 'execution' | 'agents'>;
  pricing?: UsagePricing;
  backgroundLimits?: UsageBackgroundLimits;
  /** 编排子步骤、Leader 规划会话的发起方。 */
  parentOf?: (session: Session) => Promise<UsageParent | undefined>;
  /** 定时计划单独开的执行会话对应的来源会话；用量和上限按来源会话的聊天算。 */
  sourceSession?: (session: Session) => Promise<string | undefined>;
  /** 群参与判定为 act 后代为派发的消息。 */
  isProactive?: (appId: string, chatId: string, messageId: string) => Promise<boolean>;
  /** actorId 是触发这条提醒的飞书用户；群里不能发时改为私信给他。 */
  notify?: (target: UsageNoticeTarget, text: string, idempotencyKey: string, actorId?: string) => Promise<void>;
  log?: { warn(object: unknown, message: string): void };
  now?: () => Date;
}
const dayText = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
function parseDay(value: string, label: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const date = match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : undefined;
  if (!date || dayText(date) !== value) throw new RuntimeError('USAGE_RANGE_INVALID', `${label} 需要是 YYYY-MM-DD 格式的日期`, 400);
  return date;
}
/** 缺省为含今天在内的最近 30 天。结束日含当天：until 取次日本地零点（不含）。 */
export function resolveUsageRange(query: Pick<UsageReportQuery, 'from' | 'to'>, now: Date) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const to = query.to ? parseDay(query.to, 'to') : today;
  const from = query.from ? parseDay(query.from, 'from') : new Date(to.getFullYear(), to.getMonth(), to.getDate() - 29);
  if (from > to) throw new RuntimeError('USAGE_RANGE_INVALID', 'from 不能晚于 to', 400);
  const until = new Date(to.getFullYear(), to.getMonth(), to.getDate() + 1);
  return { from: dayText(from), to: dayText(to), since: from.toISOString(), until: until.toISOString() };
}

export class UsageLedger {
  private readonly pricing: UsagePricing;
  constructor(private readonly options: UsageLedgerOptions) { this.pricing = options.pricing ?? defaultUsagePricing; }
  private get repos() { return this.options.repositories; }
  private now() { return this.options.now?.() ?? new Date(); }

  private async scopeOf(session: Session): Promise<ReturnType<typeof usageScopeOf>> {
    if (session.source !== 'schedule') return usageScopeOf(session);
    const sourceId = await this.options.sourceSession?.(session).catch(error => {
      this.options.log?.warn({ error, sessionId: session.id }, '读不到定时计划的来源会话，这次用量没有归到群');
      return undefined;
    });
    return usageScopeOf(sourceId && await this.repos.sessions.get(sourceId) || session);
  }

  private async attribute(session: Session, taskId: string | undefined, depth = 0): Promise<Attribution> {
    const request = taskId ? this.repos.execution.getAcceptedTask(taskId)?.request : undefined;
    const actorId = request && request.actor.kind !== 'unspecified' ? request.actor.id : undefined;
    if (depth < 4 && (session.source === 'work_item' || session.source === backgroundSource.leader)) {
      const parent = await this.options.parentOf?.(session);
      const parentSession = parent ? await this.repos.sessions.get(parent.parentSessionId) : undefined;
      if (parent && parentSession) {
        // 工作项可以在别人的任务执行期间发起：这时来源会话只用来确定群和机器人，用量记在工作项发起人名下，不并进别人的任务。
        const rootRequest = parent.parentTaskId ? this.repos.execution.getAcceptedTask(parent.parentTaskId)?.request : undefined;
        const shared = !(session.source === 'work_item' && request && rootRequest && canonicalExecutionJson(request.actor) !== canonicalExecutionJson(rootRequest.actor));
        const parentTaskId = shared ? parent.parentTaskId : undefined;
        const root = await this.attribute(parentSession, parentTaskId, depth + 1);
        return { ...root, actorId: root.actorId ?? actorId, origin: session.source === 'work_item' ? 'work_item' : 'leader',
          rootTaskId: root.rootTaskId ?? parentTaskId, rootSessionId: root.rootSessionId ?? parentSession.id };
      }
    }
    const scope = await this.scopeOf(session);
    const appId = scope.appId ?? (request?.actor.kind === 'channel' ? request.actor.appId : undefined);
    let proactive = false;
    if (session.source === 'lark' && scope.chatType === 'group' && scope.appId && request?.key.startsWith('lark:') && this.options.isProactive) {
      // 飞书任务的幂等键是 lark:<appId>:<messageId>:<turn>。
      const messageId = request.key.split(':').slice(2, -1).join(':');
      proactive = await this.options.isProactive(scope.appId, scope.chatId!, messageId).catch(() => false);
    }
    return { appId, chatId: scope.chatId, actorId, ...classifyUsage(session, request, proactive) };
  }

  /** runtime 的 recordUsage 钩子：ACP 按 turn_usage 读数记一条，没有读数的驱动在 completed 时记一条无数据。 */
  async record(session: Session, attempt: AttemptRef, data?: Record<string, unknown>): Promise<void> {
    const reading = data as UsageReading | undefined;
    try {
      const usage = this.repos.usage;
      if (!reading && await usage.hasAttempt(attempt.attemptId)) return;
      const current = await this.repos.sessions.get(session.id) ?? session;
      const attribution = await this.attribute(current, attempt.taskId);
      const accepted = this.repos.execution.getAcceptedTask(attempt.taskId);
      const frozenModel = accepted?.input?.version === 2 ? accepted.input.executionOptions.model : undefined;
      const reportedModel = typeof reading?.model === 'string' && reading.model.trim() ? reading.model.trim() : undefined;
      const configuredModel = reportedModel ?? frozenModel ?? current.model ?? (await this.repos.agents.get(current.agentId))?.model;
      // 去掉 [推理强度] 之类的后缀，同一型号不因强度分成多组。
      const runtimeModel = typeof reading?.runtimeModel === 'string' ? reading.runtimeModel.replace(/\[[^\]]*\]$/, '').trim() || undefined : undefined;
      const model = configuredModel ?? runtimeModel;
      const modelSource: UsageLedgerEntry['modelSource'] = reportedModel ? 'reading' : frozenModel ? 'task' : current.model ? 'session' : configuredModel ? 'agent' : runtimeModel ? 'runtime' : 'unknown';
      const provider = typeof reading?.provider === 'string' && reading.provider.trim() ? reading.provider.trim() : 'unknown';
      const usageRef = typeof reading?.usageRef === 'string' ? reading.usageRef : undefined;
      const freshTokens = usageRef ? !await usage.hasUsageRef(current.id, usageRef) : false;
      const baselineCostUsd = reading?.cost ? await usage.lastCumulativeCost(current.id, attempt.attemptId) : undefined;
      const entry: UsageLedgerEntry = {
        id: makeId('usage'), recordedAt: this.now().toISOString(), sessionId: current.id, taskId: attempt.taskId, attemptId: attempt.attemptId,
        ...attribution, agentId: current.agentId, provider, modelSource, ...(model ? { model } : {}),
        ...measureUsage({ reading, freshTokens, baselineCostUsd, model, provider, pricing: this.pricing })
      };
      if (await usage.append(entry) && entry.appId) {
        this.alertLater({ appId: entry.appId, chatId: entry.chatId, actorId: entry.actorId }, [
          ...(entry.costUsd && !isCapExcludedUsage(entry.usageRef) ? ['cost' as const] : []),
          ...(usageCapTokens({ inputTokens: entry.inputTokens ?? 0, cacheWriteTokens: entry.cacheWriteTokens ?? 0, outputTokens: entry.outputTokens ?? 0 }) > 0 ? ['tokens' as const] : [])
        ]);
      }
    } catch (error) {
      this.options.log?.warn({ error, sessionId: session.id, taskId: attempt.taskId }, '用量记账失败');
    }
  }

  private async capsFor(appId: string, chatId?: string, actorId?: string): Promise<UsageCap[]> {
    return (await this.repos.usage.listCaps())
      .filter(cap => cap.appId === appId && (cap.scope === 'bot' || (cap.scope === 'group' ? cap.chatId === chatId : cap.actorId === actorId)))
      .sort((a, b) => capOrder[a.scope] - capOrder[b.scope]);
  }
  /** 上限判定、75%/95% 提醒与 /status 共用的本月已用量：capCounted 让终端模式 Codex 的估算不计入金额上限，见 codexTerminalUsageRefPrefix。 */
  private async used(target: UsageCapTarget): Promise<UsageCapUsage> {
    const now = this.now();
    const subject = { appId: target.appId, ...(target.scope === 'group' ? { chatId: target.chatId } : {}), ...(target.scope === 'user' ? { actorId: target.actorId } : {}) };
    const [totals, tasks] = await Promise.all([this.repos.usage.totals({ since: usageMonthStart(now).toISOString(), ...subject, capCounted: true }),
      this.repos.usage.taskCount({ ...subject, month: monthKey(now) }, now)]);
    return { costUsd: totals.costUsd, tokens: usageCapTokens(totals), tasks, unknownCostEntries: totals.unknownCostEntries, unpriced: totals.unpriced, unavailable: totals.unavailable,
      unknownTokenEntries: totals.entries - (totals.tokenEntries ?? 0), partialTokenEntries: totals.partialTokenEntries ?? 0 };
  }

  /** runtime 的 admitTask 钩子：任一范围的上限用满时拒绝新任务。子步骤属于已派发的根任务，不在这里拦也不计次。 */
  async admit(session: Session, request: TaskRequestV1): Promise<void> {
    if (request.namespace === 'work_item' || session.source === 'work_item' || session.source === backgroundSource.leader) return;
    const scope = await this.scopeOf(session);
    const appId = scope.appId ?? (request.actor.kind === 'channel' ? request.actor.appId : undefined);
    if (!appId) return;
    // 判定、记忆提取等内部任务受金额与 token 上限约束，但不占任务次数。
    const countsTask = classifyUsage(session, request, false).category !== 'background';
    const taskId = executionTaskId(request.namespace, request.sessionId, request.key);
    // 飞书任务的幂等键是 lark:<appId>:<messageId>:<turn>：同一条消息的自动换会话、兜底与重试只计一次。
    const slot = request.key.startsWith('lark:') ? request.key.slice(0, request.key.lastIndexOf(':')) : taskId;
    let automaticLimit = this.options.backgroundLimits?.bots?.[appId] ?? this.options.backgroundLimits?.defaultMonthlyTasks;
    if (automaticLimit !== undefined) {
      let proactive = false;
      if (session.source === 'lark' && scope.chatType === 'group' && request.key.startsWith('lark:')) {
        proactive = await this.options.isProactive?.(appId, scope.chatId!, request.key.split(':').slice(2, -1).join(':')) ?? false;
      }
      if (classifyUsage(session, request, proactive).category === 'explicit') automaticLimit = undefined;
    }
    // 群里主动介入的回复会把拒绝说明原样发出来，按群里可见处理。
    const audience = scope.chatType === 'p2p' ? 'private' : countsTask || session.source === backgroundSource.response ? 'shared' : 'internal';
    await this.reserve(appId, scope.chatId, { taskId, slot }, request, { countsTask, audience, automaticLimit });
  }

  /** runtime 的 releaseTask 钩子：通过了准入却没有被接收的任务立即退还次数。已有任务记录的不受影响；没来得及退还的（进程退出）按计次口径过期。 */
  async release(request: TaskRequestV1): Promise<void> {
    await this.repos.usage.releaseTask(executionTaskId(request.namespace, request.sessionId, request.key))
      .catch(error => this.options.log?.warn({ error, sessionId: request.sessionId }, '退还任务次数失败'));
  }

  /** 不共用根任务次数的工作项（独立发起的多份对比）开始执行前：按工作项编号占用一次，各份共用。 */
  async admitWorkItem(session: Session, workId: string, actor: TaskRequestV1['actor']): Promise<void> {
    const scope = await this.scopeOf(session);
    if (!scope.appId) return;
    await this.reserve(scope.appId, scope.chatId, { taskId: workId, slot: workId }, { namespace: 'work_item', key: workId, actor },
      { countsTask: true, audience: scope.chatType === 'p2p' ? 'private' : 'shared' });
  }

  private async reserve(appId: string, chatId: string | undefined, ids: { taskId: string; slot: string }, request: RefusedRequest,
    { countsTask, audience, automaticLimit }: { countsTask: boolean; audience: RefusalAudience; automaticLimit?: number }) {
    const held = countsTask && await this.repos.usage.hasTaskSlot(appId, monthKey(this.now()), ids.slot, this.now());
    const reason = await this.refusal(appId, chatId, request, countsTask && !held, audience);
    if (reason) throw new RuntimeError('USAGE_CAP_EXCEEDED', reason, 429);
    if (countsTask) await this.claimTask(appId, chatId, ids, request, audience, automaticLimit);
    else if (automaticLimit !== undefined && !await this.repos.usage.claimBackgroundTask(appId, monthKey(this.now()), ids.taskId, automaticLimit, this.now())) throw this.automaticCapError(automaticLimit);
  }

  /** 次数名额（自动任务连同自动任务名额）在一个事务里核对并占用，并发派发也超不过上限，被拒时两边都不占。 */
  private async claimTask(appId: string, chatId: string | undefined, ids: { taskId: string; slot: string }, request: RefusedRequest, audience: RefusalAudience, automaticLimit: number | undefined) {
    const actorId = request.actor.kind === 'channel' ? request.actor.id : undefined;
    const caps = (await this.capsFor(appId, chatId, actorId)).filter(cap => cap.monthlyTasks !== undefined);
    const claim = await this.repos.usage.claimTask({ appId, month: monthKey(this.now()), ...ids, chatId, actorId }, caps.map(cap => ({ scope: cap.scope, limit: cap.monthlyTasks! })), this.now(), automaticLimit);
    if (!claim.claimed) {
      if (claim.scope === 'automatic') throw this.automaticCapError(automaticLimit!);
      const cap = caps.find(item => item.scope === claim.scope)!;
      throw new RuntimeError('USAGE_CAP_EXCEEDED', await this.refuse(cap, { ...await this.used(cap), tasks: claim.used }, ['tasks'], chatId, audience, request), 429);
    }
    if (caps.length) this.alertLater({ appId, chatId, actorId }, ['tasks']);
  }

  /** Read-only early gate; admit still atomically claims the task allowance. */
  async automaticRefusal(appId: string): Promise<string | undefined> {
    const limit = this.options.backgroundLimits?.bots?.[appId] ?? this.options.backgroundLimits?.defaultMonthlyTasks;
    if (limit === undefined) return undefined;
    const used = (await this.repos.usage.backgroundTaskCounts(monthKey(this.now()), this.now())).find(row => row.appId === appId)?.tasks ?? 0;
    return used >= limit ? this.automaticCapMessage(limit) : undefined;
  }

  /** 派发后台任务之前的只读检查，口径和 admit 一致：不看普通任务次数。 */
  async backgroundRefusal(appId: string): Promise<string | undefined> {
    return await this.refusal(appId, undefined, undefined, false, 'internal') ?? await this.automaticRefusal(appId);
  }

  private automaticCapError(limit: number) { return new RuntimeError('USAGE_BACKGROUND_CAP_EXCEEDED', this.automaticCapMessage(limit), 429); }
  private automaticCapMessage(limit: number) {
    return `本机器人本月自动任务已达 ${limit} 次上限，新的后台、主动介入和定时任务暂停。显式请求与在途任务不受影响；安装管理员可调整自动任务月度次数配置。`;
  }

  /**
   * 本月已用满时返回拒绝说明，没用满返回空；依次查个人、群、机器人上限。没有请求人的调用（群参与判定前）只受群和机器人上限约束。
   * countsTask 为 false 的内部任务不看次数。
   */
  async refusal(appId: string, chatId?: string, request?: RefusedRequest, countsTask = true, audience: RefusalAudience = 'shared'): Promise<string | undefined> {
    const actorId = request?.actor.kind === 'channel' ? request.actor.id : undefined;
    for (const cap of await this.capsFor(appId, chatId, actorId)) {
      const usage = await this.used(cap);
      const exhausted = allMetrics.filter(metric => {
        const limit = metrics[metric].limit(cap);
        return limit !== undefined && metrics[metric].used(usage) >= limit && (metric !== 'tasks' || countsTask);
      });
      if (exhausted.length) return this.refuse(cap, usage, exhausted, chatId, audience, request);
    }
    return undefined;
  }

  private async refuse(cap: UsageCap, usage: UsageCapUsage, exhausted: UsageCapMetric[], chatId: string | undefined, audience: RefusalAudience, request?: RefusedRequest) {
    const reason = capRefusal(cap, usage, exhausted);
    const personal = cap.scope === 'user' && audience !== 'private';
    const explained = this.explain(cap, exhausted, chatId, reason, request, personal && audience === 'shared')
      .catch(error => { this.options.log?.warn({ error, appId: cap.appId }, '用量上限说明发送失败'); return false; });
    if (!personal) return reason;
    return audience === 'internal' || await explained ? personalCapNotice : personalCapUndelivered;
  }

  /**
   * 通知发往哪里见 noticeTarget，返回是否已发出。每个上限的每个指标每月第一次拒绝时发一条「已用满」通知；
   * 之后定时任务（schedule / automation）每次被拒再说一次本次未执行，因为它本该回报结果；
   * everyTime 是个人上限在群里拒绝时，群里不带原因，所以每次都私信。其余请求由各自的入口说明。
   */
  private async explain(cap: UsageCap, exhausted: UsageCapMetric[], chatId: string | undefined, reason: string, request: RefusedRequest | undefined, everyTime: boolean): Promise<boolean> {
    const target = noticeTarget(cap, chatId);
    if (!target || !this.options.notify) return false;
    const month = monthKey(this.now()), actorId = request?.actor.kind === 'channel' ? request.actor.id : undefined;
    const claimed: UsageCapMetric[] = [];
    for (const metric of exhausted) if (await this.repos.usage.claimAlert(cap, month, metric, usedUpThreshold)) claimed.push(metric);
    if (claimed.length) {
      try { await this.options.notify(target, `用量提醒：${reason}`, alertKey(cap, month, claimed[0]!, usedUpThreshold), actorId); }
      catch (error) {
        for (const metric of claimed) await this.repos.usage.releaseAlert(cap, month, metric, usedUpThreshold);
        throw error;
      }
      return true;
    }
    const scheduled = request?.namespace === 'schedule' || request?.namespace === 'automation';
    if (!request || !scheduled && !everyTime) return false;
    await this.options.notify(target, `${scheduled ? '定时任务本次未执行' : '本次任务没有执行'}：${reason}`, `usage_blocked_${digestKey([cap.scope, request.key])}`, actorId);
    return true;
  }

  private alertLater(origin: { appId: string; chatId?: string; actorId?: string }, changed: UsageCapMetric[]) {
    if (changed.length) void this.alert(origin, changed).catch(error => this.options.log?.warn({ error, appId: origin.appId }, '用量上限提醒发送失败'));
  }

  /** 每个指标用到上限的 75%、95% 各提醒一次。 */
  private async alert(origin: { appId: string; chatId?: string; actorId?: string }, changed: UsageCapMetric[]) {
    if (!this.options.notify) return;
    const month = monthKey(this.now());
    for (const cap of await this.capsFor(origin.appId, origin.chatId, origin.actorId)) {
      const target = noticeTarget(cap, origin.chatId);
      const watched = changed.filter(metric => metrics[metric].limit(cap) !== undefined);
      if (!target || !watched.length) continue;
      const usage = await this.used(cap);
      for (const metric of watched) {
        const { name, format } = metrics[metric];
        const limit = metrics[metric].limit(cap)!, value = metrics[metric].used(usage);
        const claimed: number[] = [];
        for (const threshold of usageAlertThresholds) {
          if (value >= limit * threshold / 100 && await this.repos.usage.claimAlert(cap, month, metric, threshold)) claimed.push(threshold);
        }
        if (!claimed.length) continue;
        const note = metric === 'cost' ? unknownUsageNote(usage) : metric === 'tokens' ? unknownTokenNote(usage) : '';
        const text = `用量提醒：${capLabel(cap.scope)}本月${name}已用 ${format(value)}，达到月度上限 ${format(limit)} 的 ${percent(value, limit)}%。用满上限后新任务会被拒绝，正在执行的任务不受影响。${note}`;
        try { await this.options.notify(target, text, alertKey(cap, month, metric, claimed.at(-1)!), origin.actorId); }
        catch (error) {
          for (const threshold of claimed) await this.repos.usage.releaseAlert(cap, month, metric, threshold);
          throw error;
        }
      }
    }
  }

  /** 上限加上本月已用量和设置处要提示的问题。 */
  private async capStatus(cap: UsageCap): Promise<UsageCapStatus> {
    const used = await this.used(cap);
    const warnings: string[] = [];
    if (cap.monthlyCostUsd !== undefined) {
      const recent = await this.repos.usage.totals({ since: new Date(this.now().getTime() - recentUsageMs).toISOString(), appId: cap.appId,
        ...(cap.scope === 'group' ? { chatId: cap.chatId } : {}), ...(cap.scope === 'user' ? { actorId: cap.actorId } : {}), capCounted: true });
      if (recent.entries > 0 && !recent.pricedEntries) warnings.push(unpricedCostCapWarning);
    }
    if (cap.monthlyTokens !== undefined && unknownTokenNote(used)) warnings.push(unknownTokenNote(used));
    return { ...cap, used, warnings };
  }

  async summary(): Promise<{ month: UsageSummaryWindow; week: UsageSummaryWindow; caps: UsageCapStatus[]; backgroundBudget: UsageBackgroundBudget }> {
    const now = this.now();
    const window = async (since: Date): Promise<UsageSummaryWindow> => {
      const filter = { since: since.toISOString() };
      const [totals, bots, chats, actors, categories] = await Promise.all([this.repos.usage.totals(filter), this.repos.usage.summarize('appId', filter),
        this.repos.usage.summarize('chatId', filter), this.repos.usage.summarize('actorId', filter), this.repos.usage.summarize('category', filter)]);
      return { since: filter.since, totals, bots, chats, actors, categories };
    };
    return { month: await window(usageMonthStart(now)), week: await window(new Date(now.getTime() - 7 * 86_400_000)), caps: await Promise.all((await this.repos.usage.listCaps()).map(cap => this.capStatus(cap))), backgroundBudget: { ...this.options.backgroundLimits, month: monthKey(now), usage: await this.repos.usage.backgroundTaskCounts(monthKey(now), now) } };
  }

  /** 用量明细：日趋势与按型号 / agent / 机器人 / 来源的分布，同一时间范围与筛选下各部分合计一致。 */
  async report(query: UsageReportQuery): Promise<UsageReport> {
    const range = resolveUsageRange(query, this.now());
    const rangeFilter: UsageFilter = { since: range.since, until: range.until };
    const filter = this.usageFilter(query, range);
    const usage = this.repos.usage;
    const [totals, daily, models, agents, bots, origins] = await Promise.all([
      usage.totals(filter), usage.summarize('day', filter), usage.summarize('model', filter), usage.summarize('agentId', filter), usage.summarize('appId', filter), usage.summarize('origin', filter)
    ]);
    // With no dimension filters the distributions already contain every choice.
    const options = Object.keys(filter).length === Object.keys(rangeFilter).length ? undefined : await usage.listOptions(rangeFilter);
    const known = <T>(values: Array<T | undefined>) => values.filter((value): value is T => value !== undefined).sort();
    return {
      timezone: { name: Intl.DateTimeFormat().resolvedOptions().timeZone, offsetMinutes: -this.now().getTimezoneOffset() },
      range, filter: { ...(query.model ? { model: query.model } : {}), ...(query.agentId ? { agentId: query.agentId } : {}), ...(query.appId ? { appId: query.appId } : {}), ...(query.origin ? { origin: query.origin } : {}) },
      totals, daily, models, agents, bots, origins,
      options: options ?? { models: [...known(models.map(group => group.model)), ...(models.some(group => group.model === undefined) ? [null] : [])], agentIds: known(agents.map(group => group.agentId)), appIds: known(bots.map(group => group.appId)), origins: known(origins.map(group => group.origin)) }
    };
  }

  /** 同一时间范围与筛选下按根任务合并的分页列表（子步骤并入根任务，不重复计数）。 */
  tasks(query: UsageReportQuery, page: { limit: number; offset: number }): Promise<UsageTaskPage> {
    return this.repos.usage.listTasks(this.usageFilter(query, resolveUsageRange(query, this.now())), page);
  }

  private usageFilter(query: UsageReportQuery, range: { since: string; until: string }): UsageFilter {
    return { since: range.since, until: range.until, ...(query.model ? { model: query.model } : {}), ...(query.agentId ? { agentId: query.agentId } : {}), ...(query.appId ? { appId: query.appId } : {}), ...(query.origin ? { origin: query.origin } : {}) };
  }

  /** 任务详情：本会话自身的用量，加上归到它名下的编排子步骤。 */
  async sessionUsage(sessionId: string): Promise<{ own: UsageTotals; subSteps: UsageTotals }> {
    const [own, subSteps] = await Promise.all([this.repos.usage.totals({ sessionId }), this.repos.usage.totals({ rootSessionId: sessionId })]);
    return { own, subSteps };
  }

  /** 飞书 /status 里的一行：当前 Bot 与当前群的本月用量和上限。群里看得到，所以不列个人上限。 */
  async describe(appId: string, chatId?: string): Promise<string> {
    const since = usageMonthStart(this.now());
    const caps = await this.capsFor(appId, chatId);
    const part = async (scope: 'bot' | 'group') => {
      const totals = await this.repos.usage.totals({ since: since.toISOString(), appId, ...(scope === 'group' ? { chatId } : {}), capCounted: true });
      const cap = caps.find(item => item.scope === scope);
      const estimated = totals.estimatedCostUsd > 0 ? `，含估算 ${usd(totals.estimatedCostUsd)}` : '';
      const limit = cap?.monthlyCostUsd !== undefined ? `上限 ${usd(cap.monthlyCostUsd)}，已用 ${percent(totals.costUsd, cap.monthlyCostUsd)}%` : cap ? '未设金额上限' : '未设上限';
      const unknown = totals.unknownCostEntries ? `；另有 ${totals.unknownCostEntries} 次费用未知（${totals.unpriced} 次缺费率、${totals.unavailable} 次无用量），美元上限不覆盖这部分` : '';
      let others = '';
      if (cap && (cap.monthlyTokens !== undefined || cap.monthlyTasks !== undefined)) {
        const usage = await this.used(cap);
        for (const metric of ['tokens', 'tasks'] as const) {
          const max = metrics[metric].limit(cap);
          if (max !== undefined) others += `；${metrics[metric].name} ${metrics[metric].format(metrics[metric].used(usage))}，上限 ${metrics[metric].format(max)}，已用 ${percent(metrics[metric].used(usage), max)}%`;
        }
        if (cap.monthlyTokens !== undefined && usage.unknownTokenEntries) others += `；有 ${usage.unknownTokenEntries} 次任务没有用量数据`;
      }
      return `${capLabel(scope)} ${usd(totals.costUsd)}（${limit}${estimated}）${unknown}${others}`;
    };
    return `**本月用量**：${[...(chatId ? [await part('group')] : []), await part('bot')].join(' · ')}`;
  }

  /** 按范围合并指标后保存；一项都不剩时要求改用删除。 */
  async setCap(input: UsageCapInput): Promise<UsageCapStatus> {
    const target: UsageCapTarget = { scope: input.scope, appId: input.appId, ...(input.scope === 'group' ? { chatId: input.chatId } : {}), ...(input.scope === 'user' ? { actorId: input.actorId } : {}) };
    const current = (await this.repos.usage.listCaps()).find(cap => cap.scope === target.scope && cap.appId === target.appId && cap.chatId === target.chatId && cap.actorId === target.actorId);
    const next: Omit<UsageCap, 'updatedAt'> = { ...target };
    for (const field of ['monthlyCostUsd', 'monthlyTokens', 'monthlyTasks'] as const) {
      const value = input[field] === undefined ? current?.[field] : input[field];
      if (value !== undefined && value !== null) next[field] = value;
    }
    if (next.monthlyCostUsd === undefined && next.monthlyTokens === undefined && next.monthlyTasks === undefined) {
      throw new RuntimeError('USAGE_CAP_EMPTY', '金额、token、任务次数至少保留一项；要取消整个上限请删除它。', 400);
    }
    return this.capStatus(await this.repos.usage.setCap(next));
  }
  listCaps() { return this.repos.usage.listCaps(); }
  deleteCap(target: UsageCapTarget) { return this.repos.usage.deleteCap(target); }
}
