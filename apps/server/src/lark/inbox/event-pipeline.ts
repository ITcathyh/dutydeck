import { normalizeCardCallback, cardActionMatchesHandler, cardActionRoute, forwardCardAction, isBuiltinCardAction, type CardActionForwarding } from './card-action-forwarding.js';
import { parseCardActionValue } from '../../bots/card/card-elements.js';
import { LarkServiceError } from '../api/client.js';

import { larkEventTypes, type LarkEventHandler, type LarkEventType } from '@dutydeck/shared';
export { larkEventTypes, type LarkEventHandler, type LarkEventType };
export type LarkEventToast = { type: 'success' | 'info' | 'warning' | 'error'; content: string };
export type LarkEventDecision = { decision: 'continue' | 'stop'; toast?: LarkEventToast };

const validToast = (toast: unknown): toast is LarkEventToast => {
  if (!toast || typeof toast !== 'object' || Array.isArray(toast)) return false;
  const value = toast as Record<string, unknown>;
  return typeof value.type === 'string' && ['success', 'info', 'warning', 'error'].includes(value.type) && typeof value.content === 'string' && Boolean(value.content.trim());
};

/** External receivers own persistent deduplication; the whole chain shares one deadline. */
export async function runLarkEventPipeline(config: { appId: string; eventHandlers?: LarkEventHandler[]; cardActionForwarding?: CardActionForwarding },
  eventType: LarkEventType, event: any, fetcher: typeof globalThis.fetch,
  log: { info(details: unknown, message?: string): void }): Promise<LarkEventDecision> {
  const card = eventType === 'card.action.trigger';
  if (card) event = normalizeCardCallback(event);
  const handlers = config.eventHandlers ?? [];
  const legacy = card ? config.cardActionForwarding : undefined;
  const registered = handlers.filter(handler => handler.eventTypes.includes(eventType));
  if (!registered.length && !legacy) return { decision: 'continue' };
  const value = card ? parseCardActionValue(event.action?.value) : undefined;
  const reject = (content: string): LarkEventDecision => ({ decision: 'stop', toast: { type: 'error', content } });
  if (card && isBuiltinCardAction(value)) {
    return value && Object.hasOwn(value, 'owner') ? reject('卡片操作同时包含外部与内置标记，已拒绝。') : { decision: 'continue' };
  }
  const matching = registered.filter(handler => !card || cardActionMatchesHandler(handler, value));
  // legacy 转发与 eventHandlers 互斥（parse 边界 validateLarkEventConfiguration 已保证），两套路由不会同时存在。
  let routeLegacy = false;
  if (legacy) {
    const route = cardActionRoute(event.action?.value, legacy);
    if (route === 'unknown') return reject('未配置此卡片的接收服务。');
    if (route !== 'forward') return { decision: 'continue' };
    routeLegacy = true;
  } else if (!matching.length) {
    return card && value && Object.hasOwn(value, 'owner') ? reject('未配置此卡片的接收服务。') : { decision: 'continue' };
  }
  const deadline = new AbortController();
  const signal = deadline.signal;
  const timer = setTimeout(() => deadline.abort(), 2_000);
  let rejectDeadline!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => { rejectDeadline = () => reject(new Error('Event pipeline deadline exceeded')); });
  signal.addEventListener('abort', rejectDeadline, { once: true });
  const eventId = typeof event.event_id === 'string' ? event.event_id : undefined;
  const audit = (handlerId: string, result: string) => log.info({ eventType, handlerId, eventId, result }, '飞书外部事件处理');
  let handlerId = routeLegacy ? 'legacy-card-action' : matching[0]!.id;
  try {
    if (!eventId) throw new Error('Event is missing event_id');
    if (routeLegacy) {
      // forwardCardAction 自身兜底网络错误；仍要与 aborted 竞速，使响应头已返回但回执 body 卡住时受同一 2 秒死线约束。
      const toast = await Promise.race([forwardCardAction(legacy!, config.appId, event, fetcher, signal), aborted]);
      audit(handlerId, toast.type === 'success' ? 'stop' : 'error');
      return { decision: 'stop', toast: toast as LarkEventToast };
    }
    for (const handler of matching) {
      handlerId = handler.id;
      const receipt = await Promise.race([(async () => {
        const response = await fetcher(handler.url, { method: 'POST', redirect: 'error', signal,
          headers: { Authorization: `Bearer ${handler.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ version: 1, app_id: config.appId, handler_id: handler.id, event_type: eventType, event }) });
        if (response.status !== 200 && response.status !== 202) throw new Error('Invalid event receipt status');
        const receipt = await response.json();
        if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || receipt.event_id !== eventId
          || !['continue', 'stop'].includes(receipt.decision) || receipt.toast !== undefined && !validToast(receipt.toast)) throw new Error('Invalid event receipt');
        return receipt as LarkEventDecision;
      })(), aborted]);
      audit(handler.id, receipt.decision);
      if (receipt.decision === 'stop') return { decision: 'stop', ...(card && receipt.toast ? { toast: { type: receipt.toast.type, content: receipt.toast.content } } : {}) };
    }
    return { decision: 'continue' };
  } catch {
    audit(handlerId, signal.aborted ? 'timeout' : 'error');
    if (!card) throw new LarkServiceError('LARK_EVENT_HANDLER_FAILED', signal.aborted ? '外部消息处理超时，结果待确认。' : '外部消息处理失败或回执无效，结果待确认。', 502);
    return { decision: 'stop', toast: { type: signal.aborted ? 'warning' : 'error', content: !eventId ? '卡片事件缺少 event_id，无法转发。'
      : signal.aborted ? '卡片操作转发超时，结果待确认，请查询接收服务。' : '卡片操作转发失败或回执无效，结果待确认，请联系接收服务管理员。' } };
  } finally { clearTimeout(timer); signal.removeEventListener('abort', rejectDeadline); }
}
