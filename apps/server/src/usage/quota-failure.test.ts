import { describe, expect, it } from 'vitest';
import { claudeApiError } from '@dutydeck/pty-driver';
import type { AgentEvent } from '@dutydeck/shared';
import { parseQuotaReset, quotaFailureOf, QUOTA_RESUME_MAX_WAIT_MS } from './quota-failure.js';

const at = (iso: string) => Date.parse(iso);
const parsed = (text: string, now: string, zone = 'UTC') => {
  const value = parseQuotaReset(text, at(now), zone);
  return value === undefined ? undefined : new Date(value).toISOString();
};
const claude = (text: string, error = 'rate_limit') => claudeApiError({ isApiErrorMessage: true, error, apiErrorStatus: 429, message: { content: text } })!.data;

describe('quota reset time', () => {
  it.each([
    // 写了时区就按那个时区，跨日取下一个该时刻。
    ["You've hit your session limit · resets 9:40pm (Asia/Shanghai)", '2026-12-22T10:00:00Z', '2026-12-22T13:40:00.000Z'],
    ['resets 2am (Asia/Shanghai)', '2026-12-22T15:00:00Z', '2026-12-22T18:00:00.000Z'],
    ['resets 1am (America/New_York)', '2026-12-22T23:00:00Z', '2026-12-23T06:00:00.000Z'],
    ['resets 21:40 UTC', '2026-12-22T22:00:00Z', '2026-12-23T21:40:00.000Z'],
    // 夏令时：同一个钟点在切换前后对应不同的 UTC 时间。
    ['resets Mar 14, 6pm (America/New_York)', '2027-03-10T00:00:00Z', '2027-03-14T22:00:00.000Z'],
    // 周限额带日期；跨年取最近的一次。
    ["You've hit your weekly limit · resets Dec 25, 3pm (Asia/Shanghai)", '2026-12-22T00:00:00Z', '2026-12-25T07:00:00.000Z'],
    ['resets Jan 2 at 9am (UTC)', '2026-12-30T00:00:00Z', '2027-01-02T09:00:00.000Z'],
    ['or try again at Dec 28th, 2026 3:45 PM.', '2026-12-22T00:00:00Z', '2026-12-28T15:45:00.000Z'],
    // 已过期：带日期的得到过去的时刻；只有钟点且刚过几分钟，说的就是刚才。
    ['resets Dec 20, 3pm (UTC)', '2026-12-22T00:00:00Z', '2026-12-20T15:00:00.000Z'],
    ['resets 9:40pm (UTC)', '2026-12-22T21:40:30Z', '2026-12-22T21:40:00.000Z'],
    ['resets 11:55pm (UTC)', '2026-12-23T00:02:00Z', '2026-12-22T23:55:00.000Z'],
    ['Try again in 3 days 4 hours 5 minutes.', '2026-12-22T00:00:00Z', '2026-12-25T04:05:00.000Z'],
    ['Please try again in 20s.', '2026-12-22T00:00:00Z', '2026-12-22T00:00:20.000Z'],
    ['resets at 2026-12-23T01:00:00+08:00', '2026-12-22T00:00:00Z', '2026-12-22T17:00:00.000Z'],
  ])('%s', (text, now, expected) => { expect(parsed(text, now)).toBe(expected); });

  it('没写时区时按本机时区', () => {
    expect(parsed('or try again at 3:45 PM.', '2026-12-22T00:00:00Z', 'Asia/Shanghai')).toBe('2026-12-22T07:45:00.000Z');
  });
  it.each(['resets 3', 'resets 13pm (UTC)', 'resets 9:75pm (UTC)', 'resets 9pm (Not/AZone)', 'resets Feb 31, 3pm (UTC)', 'resets soon', 'API Error: 429 Too Many Requests'])('不猜：%s', text => {
    expect(parsed(text, '2026-12-22T00:00:00Z')).toBeUndefined();
  });
});

describe('quota failure classification', () => {
  const event = (type: AgentEvent['type'], data: unknown) => ({ id: type, sessionId: 's', sequence: 1, type, data, timestamp: '2026-12-22T10:00:00Z' }) as AgentEvent;
  const classify = (data: unknown, ...windows: unknown[]) => quotaFailureOf([...windows.map(rateLimits => event('status', { state: 'usage', rateLimits })), event('error', data)], 'UTC');

  it('有可信重置时间的到点续；Claude 订阅额度另标明它可能自己续', () => {
    expect(classify(claude("You've hit your session limit · resets 9:40pm (Asia/Shanghai)"))).toEqual({ kind: 'reset', resetsAt: at('2026-12-22T13:40:00Z'), selfContinues: true });
    expect(classify({ code: 'usage_limit_exceeded', message: "You've hit your usage limit. Purchase more credits or try again at 3:45 PM." }))
      .toEqual({ kind: 'reset', resetsAt: at('2026-12-22T15:45:00Z'), selfContinues: false });
    expect(classify({ code: 'ACP_PROVIDER_TERMINAL_ERROR', detailCode: 'usage_limit_exceeded', message: 'try again at 3:45 PM' })).toMatchObject({ kind: 'reset' });
  });
  it('报错没写时间时用本轮读到的已用满窗口，多个窗口取最晚的', () => {
    const window = (usedPercent: number, resetsAt: string) => ({ usedPercent, resetsAt: at(resetsAt) / 1000, observedAt: '2026-12-22T09:59:00Z' });
    const failure = { code: 'usage_limit_exceeded', message: 'usage limit reached' };
    const noon = '2026-12-22T12:00:00Z', week = '2026-12-26T00:00:00Z';
    expect(classify(failure, { fiveHour: window(100, noon), sevenDay: window(40, week) })).toMatchObject({ resetsAt: at(noon) });
    expect(classify(failure, { fiveHour: window(100, noon) }, { sevenDay: window(100, week) })).toMatchObject({ resetsAt: at(week) });
    // 没用满、已过重置、或后来又读到没用满，都不能当依据。
    for (const windows of [[{ fiveHour: window(99, noon) }], [{ fiveHour: window(100, '2026-12-22T09:00:00Z') }], [{ fiveHour: window(100, noon) }, { fiveHour: window(3, noon) }]]) {
      expect(classify(failure, ...windows)).toEqual({ kind: 'manual', reason: 'exhausted' });
    }
  });
  it('限流但没有时间的退避', () => {
    expect(classify(claude('API Error: 429 Too Many Requests'))).toEqual({ kind: 'throttle' });
    expect(classify({ code: 'rate_limit', message: '429' })).toEqual({ kind: 'throttle' });
  });
  it('额度耗尽没有时间、账单、鉴权、时间太远或已过期的都要人处理', () => {
    expect(classify({ code: 'usage_limit_exceeded', message: 'Your workspace is out of credits.' })).toEqual({ kind: 'manual', reason: 'exhausted' });
    expect(classify(claude('API Error: 429 insufficient_quota'))).toEqual({ kind: 'manual', reason: 'exhausted' });
    expect(classify(claude('limit reached · resets soon'))).toEqual({ kind: 'manual', reason: 'exhausted' });
    expect(classify(claude('limit reached · resets Dec 20, 3pm (UTC)'))).toEqual({ kind: 'manual', reason: 'exhausted' });
    expect(classify(claude('Credit balance is too low · resets 9pm (UTC)', 'billing_error'))).toEqual({ kind: 'manual', reason: 'billing' });
    expect(classify(claude('Please run /login', 'authentication_failed'))).toEqual({ kind: 'manual', reason: 'auth' });
    expect(classify({ code: 'usage_limit_exceeded', message: 'try again in 30 days' })).toEqual({ kind: 'manual', reason: 'too_far' });
    expect(QUOTA_RESUME_MAX_WAIT_MS).toBeGreaterThan(7 * 86_400_000);
  });
  it.each(['codex_capacity', 'claude_api_overloaded', 'claude_api_server_error', 'native_task_failed', 'claude_context_too_long'])('其他失败不归这里管：%s', code => {
    expect(classify({ code, message: 'resets 9pm (UTC)' })).toBeUndefined();
  });
});
