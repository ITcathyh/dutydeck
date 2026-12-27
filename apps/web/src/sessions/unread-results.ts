import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { RunSummary } from '../api';
import { viewPreferenceKey } from '../lib/view-preferences';

/*
  「哪些结果还没看过」只存在当前浏览器，按实例隔离。
  每个会话记看过的最后结果序号；没记过的会话按基线时间判断，首次升级时已有的历史不会变成未读。
*/
type Result = NonNullable<RunSummary['result']>;
type SeenState = { since: string; seen: Record<string, number> };

const storageKey = () => viewPreferenceKey('seen-results');
const memory = new Map<string, SeenState>();
const results = new Map<string, Map<string, Result>>();
/** 本次打开页面后实际显示过的答复（按执行轮次或任务编号）。 */
const shown = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;

const emit = () => { version++; listeners.forEach(listener => listener()); };

function load(key: string): SeenState | undefined {
  const cached = memory.get(key);
  if (cached) return cached;
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null') as SeenState | null;
    if (value && typeof value.since === 'string' && value.seen && typeof value.seen === 'object') { memory.set(key, value); return value; }
  } catch { /* 存储不可用或内容损坏：本页内存里重新建立基线。 */ }
}

function save(key: string, state: SeenState) {
  memory.set(key, state);
  try { localStorage.setItem(key, JSON.stringify(state)); } catch { /* 只在本页内生效。 */ }
}

function markShown(key: string) {
  const state = load(key);
  if (!state) return false;
  let changed = false;
  for (const [sessionId, result] of results.get(key) ?? []) {
    if (!shown.has(result.attemptId ?? result.taskId) && !shown.has(result.taskId)) continue;
    if ((state.seen[sessionId] ?? -1) >= result.sequence) continue;
    state.seen[sessionId] = result.sequence;
    changed = true;
  }
  if (changed) save(key, state);
  return changed;
}

/** 每次拿到服务端运行摘要时调用。 */
export function observeResults(summaries: RunSummary[]) {
  const key = storageKey();
  const latest = new Map(summaries.flatMap(summary => summary.result ? [[summary.sessionId, summary.result] as const] : []));
  results.set(key, latest);
  if (!load(key)) {
    let since: string | undefined;
    for (const { at } of latest.values()) {
      if (since === undefined || at > since) since = at;
    }
    save(key, { since: since ?? new Date().toISOString(), seen: Object.fromEntries([...latest].map(([id, result]) => [id, result.sequence])) });
    emit();
  }
  if (markShown(key)) emit();
}

export function reportResultShown(id: string) {
  if (shown.has(id)) return;
  shown.add(id);
  if (markShown(storageKey())) emit();
}

export function isResultUnread(sessionId: string, result: Result | undefined): boolean {
  if (!result) return false;
  const state = load(storageKey());
  if (!state) return false;
  const seen = state.seen[sessionId];
  return seen === undefined ? result.at > state.since : result.sequence > seen;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  // 另一个标签页看过结果后同步。
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== storageKey()) return;
    memory.delete(storageKey());
    emit();
  };
  window.addEventListener('storage', onStorage);
  return () => { listeners.delete(listener); window.removeEventListener('storage', onStorage); };
}

export function useUnreadResults() {
  useSyncExternalStore(subscribe, () => version, () => 0);
  return isResultUnread;
}

/** 挂在最终答复上：它进入可见区域且页面在前台时才算看过。 */
export function useResultShownRef<T extends Element>(id: string | undefined) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const element = ref.current;
    if (!id || !element) return;
    let intersecting = typeof IntersectionObserver === 'undefined';
    const report = () => { if (intersecting && document.visibilityState !== 'hidden') reportResultShown(id); };
    const observer = typeof IntersectionObserver === 'undefined' ? undefined
      : new IntersectionObserver(entries => { intersecting = entries.some(entry => entry.isIntersecting); report(); });
    observer?.observe(element);
    document.addEventListener('visibilitychange', report);
    report();
    return () => { observer?.disconnect(); document.removeEventListener('visibilitychange', report); };
  }, [id]);
  return ref;
}

export function resetUnreadResults() {
  memory.clear();
  results.clear();
  shown.clear();
  emit();
}
