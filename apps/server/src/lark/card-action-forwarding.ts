import { parseLarkCardActionValue } from './card-actions.js';
import { parseCardActionValue } from './card-elements.js';
import { LarkServiceError } from './service.js';

import type { CardActionForwarding } from '@dutydeck/shared';
export type { CardActionForwarding };

/** Validate at both the save and load boundaries; never accept remote plaintext credentials. */
export function parseCardActionForwarding(value: unknown): CardActionForwarding | undefined {
  if (value === undefined || value === null) return undefined;
  const invalid = () => new LarkServiceError('INVALID_LARK_CONFIG', 'cardActionForwarding 需要 owner、URL 和 token；URL 仅允许 HTTPS 或本机 HTTP，旧动作不能包含内置按钮。', 400);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const input = value as Record<string, unknown>;
  if (typeof input.owner !== 'string' || !input.owner.trim() || typeof input.url !== 'string'
    || typeof input.token !== 'string' || !input.token.trim() || /[\r\n]/.test(input.token)) throw invalid();
  let url: URL;
  try { url = new URL(input.url); } catch { throw invalid(); }
  if (url.username || url.password || url.hash || !(url.protocol === 'https:'
    || url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) throw invalid();
  const legacy = input.legacyActions;
  if (legacy !== undefined && (!Array.isArray(legacy) || legacy.some(action => typeof action !== 'string' || !action.trim()
    || action.trim().startsWith('dutydeck_') || parseLarkCardActionValue({ action, task_id: 'reserved' })))) throw invalid();
  return { owner: input.owner.trim(), url: url.toString(), token: input.token,
    ...(legacy !== undefined ? { legacyActions: [...new Set((legacy as string[]).map(action => action.trim()))] } : {}) };
}

/** One normalized SDK callback for classification, forwarding, deduplication and execution. */
export function normalizeCardCallback(raw: any) {
  const event = raw?.event && typeof raw.event === 'object' ? raw.event : raw ?? {};
  const action = event.action && typeof event.action === 'object' ? event.action : {};
  // An explicitly malformed value must not select a different behavior instead.
  // 显式 value 键存在即终态：键在 action.value 或 behaviors[].value 上时，无论解析成功
  // 还是坏 JSON/null（parsed 为 undefined），都不再回退顶层扁平 action_value（compat I-5）。
  const explicitBehavior = action.behaviors?.find((item: any) => item && Object.hasOwn(item, 'value'));
  const hasExplicitValue = Object.hasOwn(action, 'value') || explicitBehavior !== undefined;
  const explicitSource = Object.hasOwn(action, 'value') ? action.value : explicitBehavior?.value;
  // 旧版 Card 1.0 扁平信封把动作值放在顶层 action_value：event 可能就是 raw（无 event 包装），
  // 也可能是 raw.event；两处依次尝试，parseCardActionValue 对坏 JSON 返回 undefined 且不抛。
  const parsed = hasExplicitValue
    ? parseCardActionValue(explicitSource)
    : parseCardActionValue(event.action_value) ?? parseCardActionValue(raw?.action_value);
  const form = parseCardActionValue(action.form_value);
  return { ...event, event_id: event.event_id ?? raw?.header?.event_id,
    action: { ...action, value: parsed ? { ...parsed, ...(form ? { form_value: form } : {}) } : undefined } };
}

/** dutydeck 内置按钮标记：命中的动作只能走内置处理，任何外部接收方都不得接管。 */
export const isBuiltinCardAction = (value?: Record<string, unknown>): boolean =>
  Boolean(value && Object.keys(value).some(key => key === 'risk_request' || key === 'task_id' || key === 'taskId' || key.startsWith('dutydeck_') || key === 'dockmux_workflow'));

/** 外部处理器认领规则：声明了 owner 或 legacyActions 的处理器只认领对应卡片；都未声明时是兜底处理器。 */
export const cardActionMatchesHandler = (handler: { owner?: string; legacyActions?: string[] }, value?: Record<string, unknown>): boolean => {
  if (handler.owner === undefined && handler.legacyActions === undefined) return true;
  if (!value) return false;
  if (Object.hasOwn(value, 'owner')) return handler.owner !== undefined && value.owner === handler.owner;
  return typeof value.action === 'string' && handler.legacyActions?.includes(value.action) === true;
};

type CardActionRoute = 'builtin' | 'forward' | 'unknown' | 'conflict';
export function cardActionRoute(raw: unknown, forwarding?: CardActionForwarding): CardActionRoute {
  if (!forwarding) return 'builtin';
  const value = parseCardActionValue(raw);
  if (!value) return 'builtin';
  if (Object.hasOwn(value, 'owner')) {
    if (isBuiltinCardAction(value)) return 'conflict';
    return value.owner === forwarding.owner ? 'forward' : 'unknown';
  }
  if (isBuiltinCardAction(value)) return 'builtin';
  return typeof value.action === 'string' && forwarding.legacyActions?.includes(value.action) ? 'forward' : 'builtin';
}

/** A receipt means the receiver has persisted this exact event; the caller owns the shared deadline and event_id check. */
export async function forwardCardAction(config: CardActionForwarding, appId: string, event: any, fetcher: typeof globalThis.fetch, signal: AbortSignal) {
  try {
    const response = await fetcher(config.url, {
      method: 'POST', redirect: 'error', signal,
      headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 1, app_id: appId, event })
    });
    if (response.status !== 202 && response.status !== 200) {
      return { type: 'error', content: `卡片操作转发失败（HTTP ${response.status}），请联系接收服务管理员。` };
    }
    const receipt = await response.json();
    if (!receipt || typeof receipt !== 'object' || receipt.event_id !== event.event_id
      || !(response.status === 202 && receipt.status === 'accepted' || response.status === 200 && receipt.status === 'duplicate')) {
      return { type: 'error', content: '接收服务未返回有效回执，操作结果待确认。' };
    }
    return { type: 'success', content: receipt.status === 'accepted' ? '已受理。' : '已接收，请勿重复操作。' };
  } catch {
    return signal.aborted
      ? { type: 'warning', content: '卡片操作转发超时，结果待确认，请查询接收服务。' }
      : { type: 'error', content: '卡片操作转发失败，结果待确认，请联系接收服务管理员。' };
  }
}
