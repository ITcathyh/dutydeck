import { parseCardActionForwarding } from './card-action-forwarding-config.js';
import { LarkServiceError } from '../bots/errors.js';
import { larkEventTypes, type CardActionForwarding, type LarkEventHandler, type LarkEventType } from '@dutydeck/shared';

export function parseLarkEventHandlers(value: unknown, current: LarkEventHandler[] = []): LarkEventHandler[] | undefined {
  if (value === undefined || value === null) return undefined;
  const invalid = (message: string) => new LarkServiceError('INVALID_LARK_CONFIG', `eventHandlers ${message}`, 400);
  if (!Array.isArray(value)) throw invalid('必须为处理器数组或 null。');
  const ids = new Set<string>();
  return value.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid('处理器必须为对象。');
    const input = entry as Record<string, unknown>;
    if (typeof input.id !== 'string' || !/^[a-zA-Z0-9_.-]{1,64}$/.test(input.id) || ids.has(input.id)) throw invalid('id 必须唯一，且为 1–64 位字母、数字、点、下划线或连字符。');
    ids.add(input.id);
    if (!Array.isArray(input.eventTypes) || !input.eventTypes.length || input.eventTypes.some(type => !larkEventTypes.includes(type as LarkEventType))) throw invalid('eventTypes 只允许 card.action.trigger 和 im.message.receive_v1。');
    if (input.owner !== undefined && (typeof input.owner !== 'string' || !input.owner.trim())) throw invalid('owner 必须为非空字符串。');
    if (input.eventTypes.includes('im.message.receive_v1') && (input.owner !== undefined || input.legacyActions !== undefined)) throw invalid('消息处理器不能配置卡片 owner 或 legacyActions。');
    const previous = current.find(handler => handler.id === input.id);
    if (input.token === undefined && previous && input.url !== previous.url) {
      let sameUrl = false;
      try { sameUrl = new URL(String(input.url)).toString() === previous.url; } catch {}
      if (!sameUrl) throw invalid('修改 URL 时必须显式提供 token。');
    }
    const destination = parseCardActionForwarding({ owner: input.owner ?? input.id, url: input.url,
      token: input.token === undefined ? previous?.token : input.token, legacyActions: input.legacyActions })!;
    return { id: input.id, eventTypes: [...new Set(input.eventTypes)] as LarkEventType[], url: destination.url, token: destination.token,
      ...(input.owner !== undefined ? { owner: destination.owner } : {}),
      ...(destination.legacyActions !== undefined ? { legacyActions: destination.legacyActions } : {}) };
  });
}

export function validateLarkEventConfiguration(config: { eventHandlers?: LarkEventHandler[]; cardActionForwarding?: CardActionForwarding }) {
  if (config.eventHandlers?.length && config.cardActionForwarding) throw new LarkServiceError('INVALID_LARK_CONFIG', 'eventHandlers 与 cardActionForwarding 不能同时启用；迁移时请同时提交 cardActionForwarding:null。', 400);
}
