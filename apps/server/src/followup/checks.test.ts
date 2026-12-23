import { describe, expect, it } from 'vitest';
import type { FollowupItem, FollowupSignal } from '@dutydeck/shared';
import { evaluateFollowups, isDate, itemVersion, parseSourceData, plainText, scheduledAt, type FollowupSourceData } from './checks.js';

// 2026-06-10 是周三。
const now = new Date(2026, 5, 10, 10, 0).getTime(), day = 86_400_000;
const ago = (days: number) => new Date(now - days * day).toISOString();
const settings = { checks: ['stale', 'incomplete', 'recurring', 'reopened', 'closing'] as const, staleDays: 14, signalCount: 3, signalDays: 2 };
const item = (patch: Partial<FollowupItem> = {}): FollowupItem => ({ id: 'a', title: '补上重试', status: 'open', owner: { id: 'alice' }, dueDate: '2026-07-01', priority: 'P1', updatedAt: ago(1), ...patch });
const signal = (patch: Partial<FollowupSignal> = {}): FollowupSignal => ({ key: 'queue', title: '队列积压', count: 5, days: 3, lastAt: ago(1), ...patch });
const evaluate = (data: Partial<FollowupSourceData>, patch: Record<string, unknown> = {}) => evaluateFollowups({ items: [], complete: true, priorities: ['P0', 'P1', 'P2'], signals: [], ...data }, { ...settings, ...patch } as never, now);

describe('待办检查', () => {
  it('停滞按天数，过期按日期；刚好到阈值或今天到期都不算', () => {
    expect(evaluate({ items: [item(), item({ id: 'b', updatedAt: ago(14) }), item({ id: 'c', dueDate: '2026-06-10' })] })).toEqual([]);
    expect(evaluate({ items: [item({ updatedAt: ago(15) })] })).toMatchObject([{ key: 'item:a', staleForDays: 15 }]);
    expect(evaluate({ items: [item({ dueDate: '2026-06-08' })] })).toMatchObject([{ overdueDays: 2, suggested: { dueDate: '2026-06-24' } }]);
  });
  it('来源不知道更新时间时不判断停滞；已关闭的待办不提醒', () => {
    expect(evaluate({ items: [item({ updatedAt: undefined }), item({ id: 'b', status: 'done', updatedAt: ago(90), dueDate: '2026-01-01' }), item({ id: 'c', status: 'cancelled', owner: undefined })] })).toEqual([]);
  });
  it('信息不全给出缺的字段和建议；正在反复出现的按最高优先级；来源没有优先级时不提', () => {
    expect(evaluate({ items: [item({ owner: undefined, dueDate: undefined, priority: undefined })] })).toMatchObject([{ missing: ['owner', 'dueDate', 'priority'], suggested: { dueDate: '2026-06-24', priority: 'P1' } }]);
    expect(evaluate({ items: [item({ priority: undefined, dueDate: undefined, signalKeys: ['queue'] })], signals: [signal()] })).toMatchObject([{ suggested: { priority: 'P0', dueDate: '2026-06-17' } }]);
    expect(evaluate({ items: [item({ priority: undefined })], priorities: undefined })).toEqual([]);
  });
  it('反复出现要次数和天数都达到，并且没有未完成的待办', () => {
    expect(evaluate({ signals: [signal({ conclusion: '限额太低' })] })).toMatchObject([{ key: 'signal:queue', kind: 'signal', conclusion: '限额太低' }]);
    expect(evaluate({ signals: [signal({ count: 2 }), signal({ key: 'b', days: 1 })] })).toEqual([]);
    expect(evaluate({ items: [item({ signalKeys: ['queue'] })], signals: [signal()] })).toEqual([]);
    // 没有记信号、但标题相同的，进行中算已经有了，关闭后不算。
    expect(evaluate({ items: [item({ title: signal().title })], signals: [signal()] })).toEqual([]); expect(evaluate({ items: [item({ title: signal().title, status: 'done', closedAt: ago(5) })], signals: [signal()] })).toMatchObject([{ kind: 'signal' }]);
  });
  it('先按信号编号找：别的进行中待办标题相同，不影响已关闭的那条建议重新打开', () => {
    const closed = item({ status: 'done', closedAt: ago(5), signalKeys: ['queue'] }), other = item({ id: 'b', title: signal().title, signalKeys: ['orders'] });
    expect(evaluate({ items: [closed, other], signals: [signal()] })).toMatchObject([{ kind: 'reopen', key: 'item:a' }]);
  });
  it('待办和信号都到上限时，每个标题只整理一次', () => {
    const reads = { count: 0 }, counted = <T extends { title: string }>(value: T, title: string): T => Object.defineProperty({ ...value }, 'title', { enumerable: true, get: () => { reads.count++; return title; } });
    const items = Array.from({ length: 5_000 }, (_, index) => counted(item({ id: `i${index}` }), `待办 ${index}`)), signals = Array.from({ length: 2_000 }, (_, index) => counted(signal({ key: `s${index}` }), `信号 ${index}`));
    expect(evaluate({ items, signals })).toHaveLength(2_000); expect(reads.count).toBeLessThan(20_000);
  });
  it('关闭之后又出现才建议重新打开，带上原来的结论；关闭之前的不算', () => {
    const closed = item({ status: 'done', closedAt: ago(5), signalKeys: ['queue'], conclusion: '加了限流' });
    expect(evaluate({ items: [closed], signals: [signal({ count: 1, days: 1 })] })).toMatchObject([{ kind: 'reopen', key: 'item:a', conclusion: '加了限流' }]);
    expect(evaluate({ items: [closed], signals: [signal({ lastAt: ago(6) })] })).toEqual([]);
    expect(evaluate({ items: [closed, item({ id: 'b', signalKeys: ['queue'] })], signals: [signal()] })).toEqual([]);
  });
  it('没读全时不判断「没有对应的待办」和「关闭后又出现」', () => {
    expect(evaluate({ complete: false, items: [item({ status: 'done', closedAt: ago(5), signalKeys: ['b'] })], signals: [signal(), signal({ key: 'b' })] })).toEqual([]);
  });
  it('关掉的检查不报', () => {
    const data = { items: [item({ updatedAt: ago(30), priority: undefined })], signals: [signal()] };
    expect(evaluate(data, { checks: ['closing'] })).toEqual([]);
    expect(evaluate(data, { checks: ['incomplete'] })).toMatchObject([{ missing: ['priority'], key: 'item:a' }]);
    expect(evaluate(data, { checks: ['incomplete'] })[0]).not.toHaveProperty('staleForDays');
  });
});

describe('来源数据核对', () => {
  const list = (items: unknown[], rest = {}) => ({ items, complete: true, ...rest });
  it('接受合格数据', () => { expect(parseSourceData(list([item()]), { signals: [signal()] }, now)).toMatchObject({ complete: true, items: [{ id: 'a' }], signals: [{ key: 'queue' }] }); });
  it.each<[string, unknown, unknown?]>([
    ['空返回', undefined], ['没有写是否读全', { items: [] }], ['更新时间是 1970 年', list([item({ updatedAt: '1970-01-01T00:00:00Z' })])], ['更新时间在未来', list([item({ updatedAt: ago(-30) })])],
    ['预计日期是 0', list([item({ dueDate: '1970-01-01' })])], ['日期不存在', list([item({ dueDate: '2026-02-30' })])], ['编号重复', list([item(), item()])], ['未知状态', list([{ ...item(), status: 'doing' }])],
    ['没有标题', list([item({ title: ' ' })])], ['优先级不在取值里', list([item({ priority: '紧急' })], { priorities: ['P0'] })], ['链接不是网址', list([item({ url: 'javascript:alert(1)' })])],
    ['信号次数是负数', list([]), { signals: [signal({ count: -1 })] }], ['信号编号重复', list([]), { signals: [signal(), signal()] }]
  ])('%s 时整次作废', (_name, data, signals) => { expect(() => parseSourceData(data, signals, now)).toThrow(); });
});

it('日期、版本、文字和计划时刻', () => {
  expect([isDate('2026-06-10'), isDate('2026-06-31'), isDate('2026/06/10')]).toEqual([true, false, false]);
  expect(itemVersion(item({ version: '7' }))).toBe('7');
  expect(itemVersion(item())).not.toBe(itemVersion(item({ dueDate: '2026-07-02' })));
  expect(plainText('[点我](https://x.example)\n<at id=all></at> **急**')).not.toMatch(/[[\]<>*\n]/);
  // 周一 10:00：周三看到的是本周一；周一 9:59 看到的是上周一；周日用 7 表示。
  const at = (value: number) => new Date(value).toString().slice(0, 21);
  expect(at(scheduledAt({ weekday: 1, time: '10:00' }, now))).toBe('Mon Jun 08 2026 10:00');
  expect(at(scheduledAt({ weekday: 1, time: '10:00' }, new Date(2026, 5, 8, 9, 59).getTime()))).toBe('Mon Jun 01 2026 10:00');
  expect(at(scheduledAt({ weekday: 7, time: '10:00' }, now))).toBe('Sun Jun 07 2026 10:00');
});
