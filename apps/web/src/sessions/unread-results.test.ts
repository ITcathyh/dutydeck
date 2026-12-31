// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setInstance } from '../lib/instance';
import { isAttentionUnread, isResultUnread, observeAttention, observeResults, reportAttentionShown, reportResultShown, resetUnreadResults } from './unread-results';

const result = (sequence: number, second = sequence, taskId = `t${sequence}`) => ({ taskId, attemptId: `a-${taskId}`, sequence, at: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString() });
const row = (sessionId: string, value?: ReturnType<typeof result>) => ({ sessionId, taskId: 'x', prompt: 'p', status: 'completed' as const, queuedCount: 0, updatedAt: '1', ...(value ? { result: value } : {}) });

beforeEach(() => { localStorage.clear(); resetUnreadResults(); setInstance(undefined); });
afterEach(() => { vi.restoreAllMocks(); setInstance(undefined); });

describe('unread results', () => {
  it('treats everything already finished at first upgrade as read, including sessions that only show up later', () => {
    observeResults([row('a', result(5)), row('b', result(9))]);
    expect(isResultUnread('a', result(5))).toBe(false);
    expect(isResultUnread('b', result(9))).toBe(false);
    // 首次快照里没有、但结果早于基线的会话
    expect(isResultUnread('late', result(3))).toBe(false);
    expect(isResultUnread('new', result(20))).toBe(true);
    expect(isResultUnread('a', result(30))).toBe(true);
    expect(isResultUnread('a', undefined)).toBe(false);
  });

  it('uses only the final result per session to establish the baseline', () => {
    observeResults([row('a', result(20)), row('b', result(9)), row('a', result(5)), row('c', result(3))]);
    expect(isResultUnread('a', result(6))).toBe(true);
    expect(isResultUnread('late', result(9))).toBe(false);
    expect(isResultUnread('late', result(10))).toBe(true);
  });

  it('marks a result read only once it has been displayed, whichever arrives first', () => {
    observeResults([row('a', result(5))]);
    observeResults([row('a', result(12))]);
    expect(isResultUnread('a', result(12))).toBe(true);
    reportResultShown('a-t12');
    expect(isResultUnread('a', result(12))).toBe(false);
    // 先看到答复，摘要稍后才到
    reportResultShown('t15');
    observeResults([row('a', result(15, 15, 't15'))]);
    expect(isResultUnread('a', result(15, 15, 't15'))).toBe(false);
  });

  it('survives a reload', () => {
    observeResults([row('a', result(5))]);
    observeResults([row('a', result(12))]);
    resetUnreadResults();
    observeResults([row('a', result(12))]);
    expect(isResultUnread('a', result(12))).toBe(true);
  });

  it('keeps every instance separate', () => {
    observeResults([row('a', result(5))]);
    setInstance('other');
    observeResults([row('a', result(12))]);
    expect(isResultUnread('a', result(12))).toBe(false);
    setInstance(undefined);
    expect(isResultUnread('a', result(12))).toBe(true);
  });

  it('keeps working in memory when local storage is unavailable', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
    observeResults([row('a', result(5))]);
    observeResults([row('a', result(12))]);
    expect(isResultUnread('a', result(5))).toBe(false);
    expect(isResultUnread('a', result(12))).toBe(true);
    reportResultShown('a-t12');
    expect(isResultUnread('a', result(12))).toBe(false);
  });
});

describe('needs-handling ledger', () => {
  const session = (updatedAt: string, state = 'waiting_for_answer'): import('../api').Session => ({
    id: 'attention', agentId: 'codex', state, cwd: '/repo', runId: 'run-attention',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt
  });

  it('uses the first attention snapshot as a read baseline, then tracks status changes', () => {
    const initial = session('2026-01-01T00:00:00.000Z');
    observeResults([]);
    observeAttention([initial]);
    expect(isAttentionUnread('attention', initial)).toBe(false);
    const changed = session('2026-01-01T00:01:00.000Z', 'failed');
    observeAttention([changed]);
    expect(isAttentionUnread('attention', changed)).toBe(true);
    reportAttentionShown('attention');
    expect(isAttentionUnread('attention', changed)).toBe(false);
  });

  it('keeps the attention ledger in the existing localStorage record across reloads', () => {
    const initial = session('2026-01-01T00:00:00.000Z');
    observeResults([]);
    observeAttention([initial]);
    const changed = session('2026-01-01T00:02:00.000Z');
    observeAttention([changed]);
    expect(isAttentionUnread('attention', changed)).toBe(true);
    resetUnreadResults();
    observeAttention([changed]);
    expect(isAttentionUnread('attention', changed)).toBe(true);
    reportAttentionShown('attention');
    resetUnreadResults();
    observeAttention([changed]);
    expect(isAttentionUnread('attention', changed)).toBe(false);
  });

  it('reads old seen-results records without fabricating a needs-handling marker', () => {
    localStorage.setItem('dutydeck:seen-results', JSON.stringify({ since: '2026-01-01T00:00:00.000Z', seen: {} }));
    const current = session('2026-01-01T00:00:00.000Z');
    observeAttention([current]);
    expect(isAttentionUnread('attention', current)).toBe(false);
  });
});
