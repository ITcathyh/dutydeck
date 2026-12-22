import { AGENT_LOGIN_REQUIRED, type AgentEvent, type RateLimitWindow, type SessionUsageSnapshot } from '@dutydeck/shared';
import { claudeUsageLimitMayContinue } from '@dutydeck/pty-driver';

/**
 * 额度类失败能不能等一等再续：
 * - reset：报错或用量窗口给出了可信的重置时间；
 * - throttle：明确是限流，但没说什么时候恢复，只能退避重试；
 * - manual：额度耗尽且没有重置时间，或账单、鉴权问题，等多久都不会自己好。
 * selfContinues：Claude Code 可能在重置后自己续跑同一轮（订阅登录），由 Dutydeck 接手前必须先结束它的进程。
 */
export type QuotaFailure =
  | { kind: 'reset'; resetsAt: number; selfContinues: boolean }
  | { kind: 'throttle' }
  | { kind: 'manual'; reason: 'billing' | 'auth' | 'exhausted' | 'too_far' };

/** 周限额最长 7 天，留一天余量；报错给出更远的时间时不替用户等。 */
export const QUOTA_RESUME_MAX_WAIT_MS = 8 * 24 * 60 * 60_000;
/** 报错写到分钟，读到它时那一分钟可能刚过：这段时间内的钟点按「已经重置」算，不推到第二天。 */
const JUST_PASSED_MS = 15 * 60_000;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const LEAD = String.raw`\b(?:resets?|(?:try|retry) again|retry)\b(?:\s+(?:at|on|in|after))?\s+`;
const RELATIVE = new RegExp(String.raw`\b(?:resets?|(?:try|retry) again|retry)\s+(?:in|after)\s+((?:\d+(?:\.\d+)?\s*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|ms|[dhms])\b[\s,]*(?:and\s+)?)+)`, 'i');
const ISO = new RegExp(`${LEAD}${String.raw`(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))`}`, 'i');
const CLOCK = new RegExp(`${LEAD}`
  + String.raw`(?:(${MONTHS.join('|')})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?,?\s+(?:at\s+)?)?`
  + String.raw`(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?![\d:])(?:\s*\(([^)]+)\)|\s+(UTC|GMT)\b)?`, 'i');

/** 某个时区里的墙上时间对应的时刻；时区无法识别时抛出。夏令时跳过的钟点落到跳变之后。 */
function zonedInstant(timeZone: string, year: number, month: number, day: number, hour: number, minute: number): number {
  const target = Date.UTC(year, month, day, hour, minute);
  let instant = target;
  for (let i = 0; i < 3; i++) instant += target - wallClock(timeZone, instant);
  return instant;
}
/** 把某个时刻在该时区的墙上时间当作 UTC 读出来，两者相减就是时差。 */
function wallClock(timeZone: string, at: number): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
    .formatToParts(new Date(at)).map(part => [part.type, Number(part.value)]));
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!);
}

function relativeMs(text: string): number {
  let total = 0;
  for (const [, amount, unit] of text.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) {
    const name = unit!.toLowerCase();
    total += Number(amount) * (name === 'ms' ? 1 : name.startsWith('d') ? 86_400_000 : name.startsWith('h') ? 3_600_000 : name.startsWith('m') ? 60_000 : 1_000);
  }
  return total;
}

/**
 * 从报错原文读重置时间，返回时刻（毫秒）；认不出来返回 undefined。
 * 没写时区时按本机时区：这些文字由本机 CLI 按自己的时区格式化。只有钟点时取下一个该时刻；
 * 带日期没写年份时取离现在最近的那一天，所以旧报错得到的是过去的时刻，而不是一年以后。
 */
export function parseQuotaReset(text: string, now: number, localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone): number | undefined {
  const iso = ISO.exec(text);
  if (iso) { const at = Date.parse(iso[1]!); return Number.isFinite(at) ? at : undefined; }
  const relative = RELATIVE.exec(text);
  if (relative) return now + relativeMs(relative[1]!);
  const match = CLOCK.exec(text);
  if (!match) return undefined;
  const [, monthName, dayText, yearText, hourText, minuteText, meridiem, namedZone, zone] = match;
  // 光有一个数字（「resets 3」）说不清是几点。
  if (!minuteText && !meridiem) return undefined;
  let hour = Number(hourText);
  const minute = Number(minuteText ?? 0);
  if (minute > 59 || (meridiem ? hour < 1 || hour > 12 : hour > 23)) return undefined;
  if (meridiem) hour = hour % 12 + (meridiem.toLowerCase() === 'pm' ? 12 : 0);
  const timeZone = (namedZone ?? zone)?.trim() || localTimeZone;
  try {
    const today = new Date(wallClock(timeZone, now));
    if (monthName) {
      const month = MONTHS.indexOf(monthName.toLowerCase()), day = Number(dayText);
      const years = yearText ? [Number(yearText)] : [-1, 0, 1].map(offset => today.getUTCFullYear() + offset);
      const candidates = years.filter(year => new Date(Date.UTC(year, month, day)).getUTCMonth() === month && day > 0)
        .map(year => zonedInstant(timeZone, year, month, day, hour, minute));
      return candidates.sort((a, b) => Math.abs(a - now) - Math.abs(b - now))[0];
    }
    const at = (offset: number) => zonedInstant(timeZone, today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + offset, hour, minute);
    // 前一天也要看：刚过零点时读到「23:55」，说的是几分钟前。
    return [at(-1), at(0), at(1)].find(instant => instant > now - JUST_PASSED_MS);
  } catch { return undefined; }
}

/** 这一轮里读到的已用满、还没重置的窗口中最晚的重置时间。每个窗口只看最后一次读数。 */
function exhaustedWindowReset(events: readonly AgentEvent[], now: number): number | undefined {
  const latest: Record<string, RateLimitWindow | undefined> = {};
  for (const event of events) {
    const data = event.data as { state?: unknown; rateLimits?: SessionUsageSnapshot['rateLimits'] } | undefined;
    if (event.type === 'status' && data?.state === 'usage') Object.assign(latest, data.rateLimits);
  }
  const resets = Object.values(latest).filter(window => window && window.usedPercent >= 100 && window.resetsAt * 1000 > now).map(window => window!.resetsAt * 1000);
  return resets.length ? Math.max(...resets) : undefined;
}

const AUTH = /^(?:claude_api_(?:authentication_failed|oauth_org_not_allowed|account_on_hold|verification_required|cloud_credential_error)$|(?:access|auth)(?:$|[:_]))/;
const EXHAUSTED = /insufficient[_ -]?quota|out of credits|credit balance|billing|payment|exceeded your current quota|余额|欠费|额度(?:已|不足|用)/i;

/**
 * 这一轮最后一条额度、限流、账单或鉴权失败属于哪一种；没有这类失败时返回 undefined。
 * 报错里的钟点以报错产生的时间为准，不以读到它的时间为准。
 */
export function quotaFailureOf(events: readonly AgentEvent[], localTimeZone?: string): QuotaFailure | undefined {
  for (const event of [...events].reverse()) {
    const failure = event.type === 'error' ? classify(event, events, localTimeZone) : undefined;
    if (failure) return failure;
  }
  return undefined;
}

function classify(event: AgentEvent, events: readonly AgentEvent[], localTimeZone?: string): QuotaFailure | undefined {
  const value = event.data as { code?: unknown; detailCode?: unknown; message?: unknown } | null | undefined;
  const observedAt = Date.parse(event.timestamp);
  const code = String((value?.code === 'ACP_PROVIDER_TERMINAL_ERROR' ? value.detailCode : value?.code) ?? '');
  if (AUTH.test(code) || code === AGENT_LOGIN_REQUIRED) return { kind: 'manual', reason: 'auth' };
  if (code === 'claude_api_billing_error') return { kind: 'manual', reason: 'billing' };
  if (!/^(?:claude_api_rate_limit|usage_limit_exceeded|rate_limit)(?:$|[:_])/.test(code)) return undefined;
  // Claude 的报错前面有 Dutydeck 加的中文提示，只读引用的原文。
  const text = String(value?.message ?? '').split('\n原文：').at(-1)!;
  const resetsAt = exhaustedWindowReset(events, observedAt) ?? parseQuotaReset(text, observedAt, localTimeZone);
  if (resetsAt !== undefined && resetsAt > observedAt - JUST_PASSED_MS) {
    return resetsAt - observedAt > QUOTA_RESUME_MAX_WAIT_MS ? { kind: 'manual', reason: 'too_far' }
      : { kind: 'reset', resetsAt, selfContinues: claudeUsageLimitMayContinue(value) };
  }
  // 提到了重置却读不出可信的时间、额度耗尽：退避重试只会反复撞同一堵墙。
  if (code.startsWith('usage_limit_exceeded') || EXHAUSTED.test(text) || /\bresets?\b/i.test(text)) return { kind: 'manual', reason: 'exhausted' };
  return { kind: 'throttle' };
}
