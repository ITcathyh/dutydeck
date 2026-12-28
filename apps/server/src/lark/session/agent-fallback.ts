import { AGENT_LOGIN_REQUIRED, type AgentEvent } from '@dutydeck/shared';

export const upstreamTimeout = {
  pattern: /^stream disconnected before completion: the upstream did not respond in time \(timeout\) and the upstream attempt budget is exhausted$/,
  reason: '模型服务响应超时，重试次数已用完'
};

const unavailableCodes = new Set([
  AGENT_LOGIN_REQUIRED, 'AGENT_NOT_FOUND', 'LARK_AGENT_NOT_FOUND', 'AGENT_UNAVAILABLE', 'DRIVER_UNAVAILABLE', 'START_FAILED',
  'claude_api_authentication_failed', 'claude_api_oauth_org_not_allowed', 'claude_api_account_on_hold',
  'claude_api_verification_required', 'claude_api_cloud_credential_error', 'claude_api_rate_limit', 'claude_api_billing_error',
  'claude_api_overloaded', 'claude_api_server_error', 'usage_limit_exceeded', 'rate_limit', 'codex_capacity'
]);

/** Only provider/startup failures qualify; ordinary task errors and refusals do not. */
export function larkAgentUnavailableReason(failure: unknown): string | undefined {
  if (!failure || typeof failure !== 'object') return undefined;
  const value = failure as { code?: unknown; detailCode?: unknown; message?: unknown; retryable?: unknown; nativeTerminal?: unknown; nativeTurnId?: unknown };
  // 只有绑定到本轮输入的失败回执能触发切换。断流提示本身不能证明这一轮已经结束。
  if (value.code === 'native_task_failed' && value.nativeTerminal === true && typeof value.nativeTurnId === 'string' && value.nativeTurnId.trim()
    && typeof value.message === 'string' && upstreamTimeout.pattern.test(value.message.trim())) return upstreamTimeout.reason;
  if (unavailableCodes.has(String(value.code)) || value.code === 'claude_api_unknown' && value.retryable === true || value.code === 'ACP_PROVIDER_TERMINAL_ERROR'
    && /^(?:access|auth|usage_limit_exceeded|rate_limit|codex_capacity|server_error|overloaded)(?:$|[:_])/i.test(String(value.detailCode))) {
    return typeof value.message === 'string' ? value.message : String(value.code);
  }
  return undefined;
}

/** Monotonic for the whole turn, including activity that leaves the bounded event buffer. */
export const larkFallbackHasActivity = (event: AgentEvent) => (event.type === 'status'
  && (event.data as { programState?: string; kind?: string })?.programState === 'blocked' && (event.data as { kind?: string }).kind === 'permission') || !['status', 'task', 'error', 'usage', 'commands', 'completed', 'raw_terminal'].includes(event.type)
  && !(event.type === 'text' && (event.data as { role?: string })?.role === 'user');

export const larkFallbackNoteElements = (note?: string) =>
  note ? [{ tag: 'markdown', element_id: 'agent_fallback_note', content: note, text_size: 'notation' }] : [];

/** Stored fallback notes may include the original provider or startup error. */
export function larkFallbackNoteForChat(note: string | undefined, chatType: string): string | undefined {
  if (!note || chatType !== 'group') return note;
  const switched = /^(Agent [\w.-]+ 不可用，已切换到兜底 Agent [\w.-]+|已切换到兜底 Agent [\w.-]+|主 Agent 不可用，自动切换到兜底 Agent [\w.-]+)(?=[（。])/.exec(note)?.[1];
  if (switched) {
    const timeoutNote = `${switched}（${upstreamTimeout.reason}）。`;
    return note.startsWith(timeoutNote) ? timeoutNote : `${switched}。`;
  }
  const failed = /^兜底 Agent ([\w.-]+) 启动失败(?=[：。]|$)/.exec(note)?.[1];
  return failed ? `兜底 Agent ${failed} 启动失败，请联系管理员处理。`
    : '已处理 Agent 切换。需要了解原因，请联系管理员。';
}
