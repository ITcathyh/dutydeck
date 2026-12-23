// 巡检的四类检查。只用读到的字段按固定规则判断，不调用模型；没有把握判断的一律不报。
import type { FollowupItem, FollowupPatrolSettings, FollowupSignal } from '@dutydeck/shared';
import { z } from 'zod';

const dayMs = 24 * 60 * 60_000;
export type FollowupMissing = 'owner' | 'dueDate' | 'priority';
export interface FollowupFinding {
  /** 同一条事项跨周保持不变。 */
  key: string;
  kind: 'item' | 'reopen' | 'signal';
  title: string;
  url?: string;
  item?: FollowupItem;
  signal?: FollowupSignal;
  staleForDays?: number;
  overdueDays?: number;
  missing: FollowupMissing[];
  suggested: { dueDate?: string; priority?: string };
  conclusion?: string;
}
export interface FollowupSourceData { items: FollowupItem[]; complete: boolean; priorities?: string[]; signals: FollowupSignal[] }

export const localDate = (at: number) => { const date = new Date(at); return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`; };
export const isDate = (value: string) => { const at = Date.parse(`${value}T00:00:00Z`); return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(at) && new Date(at).toISOString().startsWith(value); };
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / dayMs);
/** 几天之后的工作日；落在周末时顺延到周一。 */
export function suggestDate(now: number, days: number): string {
  const date = new Date(now);
  date.setDate(date.getDate() + days);
  while (date.getDay() === 0 || date.getDay() === 6) date.setDate(date.getDate() + 1);
  return localDate(date.getTime());
}

/** 放进卡片正文的外部文字：压成一行、去掉会被当成链接、标签或格式的字符。 */
export function plainText(value: string, limit = 120): string {
  const flat = value.replace(/\s+/gu, ' ').trim().replace(/[[\]<>*_~`]/gu, char => ({ '[': '［', ']': '］', '<': '＜', '>': '＞' })[char] ?? '');
  const characters = Array.from(flat);
  return characters.length <= limit ? flat : `${characters.slice(0, limit - 1).join('')}…`;
}
/** 卡片和新待办用的标题；同名比较也按它，两边截法一致。 */
export const shortTitle = (value: string) => Array.from(value.replace(/\s+/gu, ' ').trim()).slice(0, 200).join('');
export const normalized = (title: string) => shortTitle(title).replace(/\s+/g, '').toLowerCase();

const text = (max: number) => z.string().trim().min(1).max(max);
const url = z.string().max(2000).regex(/^https?:\/\/[^\s<>()[\]]+$/);
/** 2000 年以前或未来的更新时间是坏数据（例如按 0 解析的时间），不能当成「很久没更新」。 */
const pastTime = (now: number) => z.string().refine(value => { const at = Date.parse(value); return at >= Date.UTC(2000, 0, 1) && at <= now + dayMs; }, '时间不合理');
const day = z.string().refine(value => isDate(value) && value >= '2000-01-01' && value < '2200-01-01', '日期不合理');
const itemSchema = (now: number) => z.object({
  id: text(256), title: text(2000), status: z.enum(['open', 'done', 'cancelled']), url: url.optional(),
  owner: z.object({ id: text(256), name: text(256).optional(), openId: z.string().max(128).optional() }).optional(),
  dueDate: day.optional(), priority: text(64).optional(), updatedAt: pastTime(now).optional(), closedAt: pastTime(now).optional(),
  version: text(256).optional(), signalKeys: z.array(text(256)).max(100).optional(), conclusion: z.string().max(20_000).optional()
});
const signalSchema = (now: number) => z.object({
  key: text(256), title: text(2000), count: z.number().int().min(0), days: z.number().int().min(0), lastAt: pastTime(now), url: url.optional(), conclusion: z.string().max(20_000).optional()
});
const unique = (values: string[]) => new Set(values).size === values.length;
/** 核对提供方返回的数据；有一条不合格式就整次作废，不拿残缺数据去提醒人。 */
export function parseSourceData(list: unknown, signals: unknown, now: number): FollowupSourceData {
  const parsed = z.object({ items: z.array(itemSchema(now)).max(5000), complete: z.boolean(), priorities: z.array(text(64)).min(1).max(20).optional() }).parse(list);
  const found = z.object({ signals: z.array(signalSchema(now)).max(2000) }).parse(signals ?? { signals: [] }).signals;
  if (!unique(parsed.items.map(item => item.id)) || !unique(found.map(item => item.key))) throw new Error('编号重复');
  if (parsed.items.some(item => item.priority && parsed.priorities && !parsed.priorities.includes(item.priority))) throw new Error('优先级不在声明的取值里');
  return { ...parsed, signals: found };
}
export const parseSourceItem = (item: unknown, now: number): FollowupItem => itemSchema(now).parse(item);

/** 判断「有没有人动过」用的版本；提供方没给版本号时按内容算。 */
export const itemVersion = (item: FollowupItem) => item.version ?? JSON.stringify([item.title, item.status, item.owner?.id, item.dueDate, item.priority, item.updatedAt, item.closedAt]);

export function evaluateFollowups(data: FollowupSourceData, settings: Pick<FollowupPatrolSettings, 'checks' | 'staleDays' | 'signalCount' | 'signalDays'>, now: number): FollowupFinding[] {
  const today = localDate(now), on = (check: FollowupPatrolSettings['checks'][number]) => settings.checks.includes(check);
  const findings: FollowupFinding[] = [];
  const middle = data.priorities?.[Math.floor((data.priorities.length - 1) / 2)];
  for (const item of data.items) {
    if (item.status !== 'open') continue;
    const idle = item.updatedAt ? Math.floor((now - Date.parse(item.updatedAt)) / dayMs) : 0;
    const overdue = item.dueDate ? daysBetween(item.dueDate, today) : 0;
    const staleForDays = on('stale') && idle > settings.staleDays ? idle : undefined;
    const overdueDays = on('stale') && overdue > 0 ? overdue : undefined;
    const missing: FollowupMissing[] = on('incomplete') ? [...!item.owner ? ['owner' as const] : [], ...!item.dueDate ? ['dueDate' as const] : [], ...data.priorities && !item.priority ? ['priority' as const] : []] : [];
    if (staleForDays === undefined && overdueDays === undefined && !missing.length) continue;
    // 正在反复出现的事建议按最高优先级，其余取中间一档；日期跟着优先级走。
    const active = data.signals.some(signal => item.signalKeys?.includes(signal.key) && signal.count >= settings.signalCount);
    const priority = missing.includes('priority') ? active ? data.priorities![0] : middle : undefined;
    const urgent = data.priorities?.[0] !== undefined && (item.priority ?? priority) === data.priorities[0];
    findings.push({ key: `item:${item.id}`, kind: 'item', title: shortTitle(item.title), ...(item.url ? { url: item.url } : {}), item, missing,
      ...(staleForDays === undefined ? {} : { staleForDays }), ...(overdueDays === undefined ? {} : { overdueDays }),
      suggested: { ...(missing.includes('dueDate') || overdueDays !== undefined ? { dueDate: suggestDate(now, urgent ? 7 : 14) } : {}), ...(priority ? { priority } : {}) } });
  }
  // 两边都可能有几千条，先建索引，不逐对比较。
  const bySignal = new Map<string, FollowupItem[]>(), openTitles = new Set<string>();
  for (const item of data.items) {
    if (item.status === 'open') openTitles.add(normalized(item.title));
    for (const key of item.signalKeys ?? []) { const linked = bySignal.get(key); if (linked) linked.push(item); else bySignal.set(key, [item]); }
  }
  // 没读全时，「没有对应的待办」不成立，这两类都不判断。
  if (data.complete) for (const signal of data.signals) {
    const linked = bySignal.get(signal.key) ?? [];
    if (linked.some(item => item.status === 'open')) continue;
    // 关闭时间不知道就用更新时间：它不会早于关闭时间，只会少报，不会误报。
    const closed = linked.filter(item => item.closedAt ?? item.updatedAt).sort((a, b) => Date.parse(b.closedAt ?? b.updatedAt!) - Date.parse(a.closedAt ?? a.updatedAt!))[0];
    if (linked.length) {
      if (!on('reopened') || !closed || Date.parse(signal.lastAt) <= Date.parse(closed.closedAt ?? closed.updatedAt!)) continue;
      const conclusion = closed.conclusion ?? signal.conclusion;
      findings.push({ key: `item:${closed.id}`, kind: 'reopen', title: shortTitle(closed.title), ...(closed.url ? { url: closed.url } : {}), item: closed, signal, missing: [], suggested: { dueDate: suggestDate(now, 7) }, ...(conclusion ? { conclusion } : {}) });
    // 没有对应的待办、但有标题相同且进行中的，也算已经有了，和新增前查重的规则一致。
    } else if (on('recurring') && signal.count >= settings.signalCount && signal.days >= settings.signalDays && !openTitles.has(normalized(signal.title))) {
      findings.push({ key: `signal:${signal.key}`, kind: 'signal', title: shortTitle(signal.title), ...(signal.url ? { url: signal.url } : {}), signal, missing: [],
        suggested: { dueDate: suggestDate(now, 7), ...(data.priorities ? { priority: middle } : {}) }, ...(signal.conclusion ? { conclusion: signal.conclusion } : {}) });
    }
  }
  // 同一条待办可能被两类信号同时要求重新打开，只留一条；最久的排前面。
  const seen = new Set<string>();
  return findings.filter(finding => !seen.has(finding.key) && seen.add(finding.key))
    .sort((a, b) => (b.overdueDays ?? 0) - (a.overdueDays ?? 0) || (b.staleForDays ?? 0) - (a.staleForDays ?? 0) || (b.signal?.count ?? 0) - (a.signal?.count ?? 0));
}

/** 每周的计划时刻：不晚于 now 的最近一次。 */
export function scheduledAt(settings: Pick<FollowupPatrolSettings, 'weekday' | 'time'>, now: number): number {
  const [hour, minute] = settings.time.split(':').map(Number);
  const date = new Date(now);
  date.setHours(hour!, minute!, 0, 0);
  date.setDate(date.getDate() - (date.getDay() - settings.weekday % 7 + 7) % 7);
  if (date.getTime() > now) date.setDate(date.getDate() - 7);
  return date.getTime();
}
