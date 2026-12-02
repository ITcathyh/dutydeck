import {
  type StoredLarkMemory,
  LarkMemoryError,
  type LarkMemoryEntry,
  type LarkMemoryIgnoreRule,
  type LarkMemoryTurnRecord,
  type LarkMemoryState,
  larkMemoryLimits
} from './model.js';
import { normalizeLarkMemoryTopic } from './content.js';

export function parseLarkMemoryLedger(raw: string | undefined, key: string): StoredLarkMemory {
  if (!raw) return { v: 1, entries: [] };
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
  const stored = parsed as Partial<StoredLarkMemory> | undefined;
  if (!stored || stored.v !== 1 || !Array.isArray(stored.entries)) {
    // 记录损坏时不能静默清空——那会丢掉用户明确要求记住的东西。抛错让命令与注入如实报告。
    throw new LarkMemoryError('MEMORY_STORE_CORRUPT', `会话记忆记录无法解析（${key}），请在 Dutydeck 数据库中检查该键。`, 500);
  }
  // 读旧记录时若无 topic 补 'general'，读时补，不改写存储
  const entries: LarkMemoryEntry[] = stored.entries.map((item: any) => ({
    ...item,
    topic: item.topic ? normalizeLarkMemoryTopic(item.topic) : 'general'
  }));
  return { v: 1, entries, ...(stored.migratedChats ? { migratedChats: stored.migratedChats } : {}) };
}

export function parseLarkMemoryIgnoreRules(raw: string | undefined): LarkMemoryIgnoreRule[] {
  if (!raw) return [];
  let parsed: { v?: unknown; rules?: unknown } | undefined;
  try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
  if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.rules)) {
    // 与账本同理：规则是用户明确说过的「不许记」，记录损坏时不能静默当成没有规则。
    throw new LarkMemoryError('MEMORY_STORE_CORRUPT', '「不许记」规则记录无法解析，请在 Dutydeck 数据库中检查该键。', 500);
  }
  return parsed.rules as LarkMemoryIgnoreRule[];
}

/** 记忆记录只供结果卡与 Web 展示和删除入口使用：整行损坏时当作没有记录，下一轮写入时覆盖。 */
export function parseLarkMemoryTurnRecords(raw: string | undefined): LarkMemoryTurnRecord[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { v?: unknown; turns?: unknown } | null;
    if (parsed?.v === 1 && Array.isArray(parsed.turns)) {
      return (parsed.turns as Array<Partial<LarkMemoryTurnRecord> | null>).filter((item): item is LarkMemoryTurnRecord => Boolean(item && item.v === 1
        && typeof item.taskId === 'string' && typeof item.sessionId === 'string' && typeof item.appId === 'string'
        && typeof item.chatId === 'string' && typeof item.pool === 'string' && Array.isArray(item.injected)));
    }
  } catch {}
  return [];
}

export function parseLarkMemoryState(raw: string | undefined): LarkMemoryState {
  if (!raw) return { v: 1, turnsSinceExtraction: 0, turnsSinceConsolidation: 0 };
  try {
    const parsed = JSON.parse(raw) as Partial<LarkMemoryState>;
    if (parsed && parsed.v === 1 && typeof parsed.turnsSinceExtraction === 'number' && typeof parsed.turnsSinceConsolidation === 'number') {
      return {
        v: 1,
        turnsSinceExtraction: parsed.turnsSinceExtraction,
        turnsSinceConsolidation: parsed.turnsSinceConsolidation,
        ...(Array.isArray(parsed.pendingTurns) ? { pendingTurns: parsed.pendingTurns } : {}),
        ...(parsed.lastExtractionAt ? { lastExtractionAt: parsed.lastExtractionAt } : {}),
        ...(typeof parsed.lastConsolidationInputHash === 'string' ? { lastConsolidationInputHash: parsed.lastConsolidationInputHash } : {}),
        ...(typeof parsed.lastConsolidationHash === 'string' ? { lastConsolidationHash: parsed.lastConsolidationHash } : {}),
        ...(parsed.lastConsolidationAt ? { lastConsolidationAt: parsed.lastConsolidationAt } : {}),
        ...(parsed.indexOverBudget !== undefined ? { indexOverBudget: parsed.indexOverBudget } : {}),
        ...(parsed.lastFailureAt ? { lastFailureAt: parsed.lastFailureAt } : {}),
        ...(parsed.running ? { running: parsed.running } : {}),
        ...(parsed.lastRun ? { lastRun: parsed.lastRun } : {}),
        ...(parsed.migratedChats ? { migratedChats: parsed.migratedChats } : {})
      };
    }
  } catch {}
  return { v: 1, turnsSinceExtraction: 0, turnsSinceConsolidation: 0 };
}

export function pruneTombstones(entries: LarkMemoryEntry[]): LarkMemoryEntry[] {
  const tombstones = entries.filter(entry => entry.deletedAt);
  if (tombstones.length <= larkMemoryLimits.tombstones) return entries;
  const drop = new Set(tombstones
    .sort((left, right) => left.deletedAt!.localeCompare(right.deletedAt!))
    .slice(0, tombstones.length - larkMemoryLimits.tombstones)
    .map(entry => entry.id));
  return entries.filter(entry => !drop.has(entry.id));
}
