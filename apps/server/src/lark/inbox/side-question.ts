import type { ConfigRepository } from '@dutydeck/shared';
import type { LarkChatMessage } from '../api/client.js';
import { unwrapEditedTextContent } from './edited-message.js';

export const sideReplyPrefix = '【旁问】';
export const sideUsage = '在原话题发送 /btw 做到哪了、在等谁、还有多少、后台在做什么，或问已公开的计划理由。群里按原规则 @ 机器人。';

/** The side-query lifecycle is independent from the task timeline. */
export type SideQuestionStatus = 'querying' | 'no_facts' | 'answered' | 'failed';
export const sideQuestionStatusLabels: Record<SideQuestionStatus, string> = {
  querying: '查询中', no_facts: '无可核对事实', answered: '已回答', failed: '查询失败'
};

/** Stable rendering for integrations that want to expose the lifecycle state. */
export function sideQuestionReply(status: SideQuestionStatus, text: string) {
  return `${sideReplyPrefix}[${sideQuestionStatusLabels[status]}] ${text}`;
}

/** Read both the new tagged form and the legacy plain-text receipts. */
export function sideQuestionReplyStatus(text: string): SideQuestionStatus | undefined {
  const value = text.trim().replace(/^【旁问】\s*/, '');
  const tagged = /^\[(查询中|无可核对事实|已回答|查询失败)\]/.exec(value)?.[1];
  if (tagged === '查询中' || /^正在核对/.test(value)) return 'querying';
  if (tagged === '无可核对事实' || /^(?:这轮尚无可核对|本轮暂无可核对|当前进度没有说明原因|无法确认你发起的当前轮次)/.test(value)) return 'no_facts';
  if (tagged === '查询失败') return 'failed';
  if (tagged === '已回答' || value.length > 0) return 'answered';
}

export function sideQuestionText(text: string, hasResources: boolean) {
  return (hasResources ? /^\/btw(?=\s|$|\[)/i : /^\/btw(?=\s|$)/i).test(text) ? text.slice(4).trim() : undefined;
}

type Message = Pick<LarkChatMessage, 'messageId' | 'messageType' | 'rawContent'>;

/** 这条消息被列为同事的建议：不论采纳与否，原消息都不进任务上下文；采纳的内容由发起人的请求带入。 */
export async function isSuggestionMessage(messageId: string, appId: string, store: Pick<ConfigRepository, 'get'>) {
  const raw = await store.get(`lark.inbox.${appId}.${messageId}`);
  if (!raw?.includes('"suggestion":')) return false;
  const { suggestion } = JSON.parse(raw);
  return Boolean(suggestion && !suggestion.run);
}

/** 旁问和同事的建议都不进任务上下文。回执落库前也可能读到历史；此时按保留的命令和答复前缀排除。 */
export async function isSideMessage(message: Message, appId?: string, store?: ConfigRepository) {
  if (appId && store && await isSuggestionMessage(message.messageId, appId, store)) return true;
  return isSideQuestionMessage(message, appId, store);
}

export async function isSideQuestionMessage(message: Message, appId?: string, store?: ConfigRepository) {
  if (appId && store) {
    const raw = await store.get(`lark.inbox.${appId}.${message.messageId}`);
    if (raw?.includes('"sideQuestion":') && JSON.parse(raw).sideQuestion) return true;
  }
  if (!['text', 'post', 'rich_text'].includes(message.messageType)) return false;
  const { parseLarkMessageContent } = await import('./message-content.js');
  const content = message.messageType === 'text' ? unwrapEditedTextContent(message.rawContent) : message.rawContent;
  const parsed = await parseLarkMessageContent(message.messageType, content);
  const text = (parsed.commandPrefix ?? parsed.text).trim();
  return text.startsWith(sideReplyPrefix) || sideQuestionText(text.replace(/^@[^/\n]*?\s*(?=\/btw)/i, ''), Boolean(parsed.resources.length)) !== undefined;
}

export async function withoutSideMessages(items: LarkChatMessage[], appId?: string, store?: ConfigRepository) {
  const excluded = await Promise.all(items.map(item => isSideMessage(item, appId, store)));
  return items.filter((_, index) => !excluded[index]);
}
