import { type LarkMemoryEntry, type LarkMemoryState, larkMemoryLimits } from './model.js';
import { larkMemoryDedupeKey } from './content.js';
import { pruneTombstones } from './codec.js';

/** 旧键的原始值；已经写过迁移占位（或不存在）时返回 undefined。 */
export function unmigrated(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as { migratedTo?: unknown } | null;
    if (parsed && typeof parsed.migratedTo === 'string') return undefined;
  } catch {}
  return raw;
}

/**
 * 旧账本并入池：保留原 id 与墓碑，补上来源群；与池里有效条目归一化后完全相同的，
 * 以墓碑形式留下（supersededBy 指向池里那条）。池里已有的 id 跳过，保证编号在池内唯一。
 * 不按上限截断：迁移不丢用户记下的东西，超限由后续整理收缩。
 */
export function mergeLegacyEntries(pool: LarkMemoryEntry[], legacy: LarkMemoryEntry[], chatId: string, at: string): LarkMemoryEntry[] | undefined {
  const ids = new Set(pool.map(entry => entry.id));
  const live = new Map(pool.filter(entry => !entry.deletedAt).map(entry => [larkMemoryDedupeKey(entry.content), entry]));
  const added: LarkMemoryEntry[] = [];
  for (const entry of legacy) {
    if (ids.has(entry.id)) continue;
    ids.add(entry.id);
    const item: LarkMemoryEntry = { ...entry, chatId: entry.chatId ?? chatId };
    const duplicate = item.deletedAt ? undefined : live.get(larkMemoryDedupeKey(item.content));
    if (duplicate) {
      added.push({ ...item, supersededBy: duplicate.id, deletedAt: at, deletedBy: 'migration' });
      continue;
    }
    if (!item.deletedAt) live.set(larkMemoryDedupeKey(item.content), item);
    added.push(item);
  }
  if (!added.length) return undefined;
  return pruneTombstones([...pool, ...added].sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
}

/** 旧状态并入池状态：待提取轮次按 taskId 合并并标上来源群，计数取较大值，时间取较晚者。 */
export function mergeLegacyState(current: LarkMemoryState, legacy: LarkMemoryState, chatId: string): Partial<Omit<LarkMemoryState, 'v'>> {
  const known = new Set((current.pendingTurns ?? []).map(turn => turn.taskId));
  const pendingTurns = [
    ...(current.pendingTurns ?? []),
    ...(legacy.pendingTurns ?? []).filter(turn => !known.has(turn.taskId)).map(turn => ({ ...turn, chatId: turn.chatId ?? chatId }))
  ].sort((left, right) => left.completedAt.localeCompare(right.completedAt)).slice(-larkMemoryLimits.pendingTurns);
  const later = (left?: string, right?: string) => (!left ? right : !right || left >= right ? left : right);
  const extractionFailure = later(current.lastFailureAt?.extraction, legacy.lastFailureAt?.extraction);
  const consolidationFailure = later(current.lastFailureAt?.consolidation, legacy.lastFailureAt?.consolidation);
  return {
    turnsSinceExtraction: Math.max(current.turnsSinceExtraction, legacy.turnsSinceExtraction),
    turnsSinceConsolidation: Math.max(current.turnsSinceConsolidation, legacy.turnsSinceConsolidation),
    pendingTurns: pendingTurns.length ? pendingTurns : undefined,
    lastExtractionAt: later(current.lastExtractionAt, legacy.lastExtractionAt),
    lastConsolidationAt: later(current.lastConsolidationAt, legacy.lastConsolidationAt),
    lastRun: !legacy.lastRun || (current.lastRun && current.lastRun.at >= legacy.lastRun.at) ? current.lastRun : legacy.lastRun,
    lastFailureAt: extractionFailure || consolidationFailure
      ? { ...(extractionFailure ? { extraction: extractionFailure } : {}), ...(consolidationFailure ? { consolidation: consolidationFailure } : {}) }
      : undefined,
    ...(legacy.indexOverBudget ? { indexOverBudget: true } : {})
  };
}
