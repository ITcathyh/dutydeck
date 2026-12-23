/** Claude API-error lines: the displayable failure, its hint, and the usage-limit 「继续」 advice. */
import type { NormalizedDriverEvent } from '@dutydeck/shared';

const API_ERROR_RAW_LIMIT = 300;

/** First non-empty line of an API error, with credentials masked and capped at
 *  API_ERROR_RAW_LIMIT characters. Lark redacts again when it renders. */
function apiErrorRawLine(text: string): string {
  const line = (text.split('\n').map(item => item.trim()).find(Boolean) ?? '')
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
    .replace(/\bbearer\s+[^\s"',;}]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/((?:api[_-]?key|token|secret|password)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&}]+)/gi, '$1[REDACTED]');
  const chars = Array.from(line);
  return chars.length > API_ERROR_RAW_LIMIT ? `${chars.slice(0, API_ERROR_RAW_LIMIT).join('')}…` : line;
}

/** The reset time a Claude limit message names, e.g. `resets 9:40pm (Asia/Shanghai)`. */
const usageLimitReset = (text: string) => /\bresets?\s+(?:at\s+)?([^·\n]+)/i.exec(text)?.[1]?.trim().replace(/[.。]$/, '');

/** Separates the hint from the quoted original line in an API-error message. */
const RAW_QUOTE = '\n原文：';
const quotedRaw = (message: string) => {
  const index = message.indexOf(RAW_QUOTE);
  return index < 0 ? '' : message.slice(index + RAW_QUOTE.length);
};
/** Advice for a limit nobody will continue automatically: wait, then send again. */
const plainLimitHint = (reset?: string) => `Claude 上游限流或额度已用尽${reset ? `，额度约在 ${reset} 重置` : ''}。请等额度恢复后再重发，或换用其他模型。`;

/**
 * Whether an error event from claudeApiError is the claude.ai usage limit that Claude Code may continue
 * by itself after the reset: a rate limit whose quoted original names a reset time. The hint reads the
 * same quoted line, so this is true exactly when the hint advises replying 「继续」.
 */
export function claudeUsageLimitMayContinue(data: unknown): boolean {
  const value = data as { code?: unknown; message?: unknown } | null | undefined;
  return value?.code === 'claude_api_rate_limit' && typeof value.message === 'string' && usageLimitReset(quotedRaw(value.message)) !== undefined;
}

/** The same error for a session that was stopped and cannot continue: the plain advice replaces 「继续」. */
export function claudeUsageLimitWithoutContinue<T>(data: T): T {
  if (!claudeUsageLimitMayContinue(data)) return data;
  const raw = quotedRaw((data as { message: string }).message);
  return { ...data, message: `${plainLimitHint(usageLimitReset(raw))}${RAW_QUOTE}${raw}` };
}

const CONFIG_HINT = 'Claude 拒绝了这次请求，模型或请求配置有误，重试无效。请检查 Agent 配置或 /new 的 --model 参数。';

/** One actionable hint per failure the user can do something different about. */
function apiErrorHint(kind: string, status: unknown, text: string, raw: string): { hint: string; code: string; retryable: boolean } {
  // The body is consulted only for this: context overflow arrives as a plain
  // invalid_request whose remedy (a fresh session) differs from a bad config.
  if (/prompt is too long/i.test(text)) {
    return { code: 'claude_context_too_long', retryable: false,
      hint: '本会话上下文已超出模型上限，重试无效。请用 /new 开新会话（加 --handoff 可带上交接信息）。' };
  }
  const code = `claude_api_${kind}`;
  switch (kind) {
    case 'rate_limit':
    case 'billing_error': {
      // Only the quoted line counts, the same input claudeUsageLimitMayContinue reads from the event.
      const reset = usageLimitReset(raw);
      // A reset time marks a claude.ai usage limit, which Claude Code may continue by itself after the reset.
      // Gateway or API-key 429s and billing failures keep the plain advice.
      return { code, retryable: false, hint: kind === 'rate_limit' && reset
        ? `Claude 额度已用完，约在 ${reset} 重置。重置后回复「继续」让它接着做，不要重发原消息：用 claude.ai 订阅登录时，Claude Code 可能已在重置后自动继续这一轮。`
        : plainLimitHint(reset) };
    }
    case 'authentication_failed':
    case 'oauth_org_not_allowed':
    case 'account_on_hold':
    case 'verification_required':
    case 'cloud_credential_error':
      return { code, retryable: false,
        hint: 'Claude 登录或凭据已失效，重试无效。请到开发机上重新登录 Claude Code（/login），或检查网关凭据。' };
    case 'model_not_found':
    case 'invalid_request':
      return { code, retryable: false, hint: CONFIG_HINT };
    case 'max_output_tokens':
      return { code, retryable: false,
        hint: 'Claude 的回答超过了单次输出上限，自动续写几次后仍没写完，内容不完整。请回复「继续」让它接着写，或把任务拆小。' };
    default:
      // unknown / overloaded / server_error, and enum values newer than this
      // list. An unattributed 4xx other than 429 is still the request's fault.
      if (kind === 'unknown' && typeof status === 'number' && status >= 400 && status < 500 && status !== 429) {
        return { code, retryable: false, hint: CONFIG_HINT };
      }
      return { code, retryable: true,
        hint: 'Claude 上游暂时不可用（过载、服务端错误或网络中断），Claude Code 已在内部重试过。请稍后重发。' };
  }
}

/**
 * The failure an API-error line reports, as a displayable error event, or
 * undefined for every other entry. Claude Code writes one after its own
 * retries give up: `isApiErrorMessage: true`, the `error` enum, and the CLI's
 * message as a text block. Whether it becomes the turn's failure is decided by
 * the tailer (a later answer supersedes it), so mapClaudeEntry never emits it.
 */
export function claudeApiError(entry: any): NormalizedDriverEvent | undefined {
  if (!entry || typeof entry !== 'object' || entry.isSidechain === true || entry.isApiErrorMessage !== true) return undefined;
  const content = entry.message?.content;
  const text = typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter((block: any) => block?.type === 'text' && typeof block.text === 'string').map((block: any) => block.text).join('\n')
    : '';
  const raw = apiErrorRawLine(text);
  const { hint, code, retryable } = apiErrorHint(typeof entry.error === 'string' ? entry.error : 'unknown', entry.apiErrorStatus, text, raw);
  return {
    type: 'error',
    data: { message: raw ? `${hint}${RAW_QUOTE}${raw}` : hint, code, retryable },
    ...(typeof entry.uuid === 'string' && entry.uuid ? { sourceId: `claude-api-error:${entry.uuid}` } : {}),
  };
}
