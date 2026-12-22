import { isBotSenderType } from '../../bots/card-mentions.js';
import type { AutomationInboundMessage } from '../../automation/waits.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { parsePrompt } from '../session/resolver.js';

/** 飞书消息换成等待能比对的样子；推送与补查共用，同一条消息的编号与时间因此一致。 */
export async function inboundMessage(appId: string, event: LarkMessageEvent, botOpenId?: string): Promise<AutomationInboundMessage> {
  const at = Number(event.createTime);
  const text = await parsePrompt(event, botOpenId).then(result => result.prompt, () => '');
  return { appId, chatId: event.chatId, messageId: event.messageId, ...(event.rootId ? { rootId: event.rootId } : {}), ...(event.parentId ? { parentId: event.parentId } : {}), ...(event.threadId ? { threadId: event.threadId } : {}),
    ...(event.senderOpenId ? { senderOpenId: event.senderOpenId } : {}), bot: isBotSenderType(event.senderType), self: event.senderOpenId === appId || Boolean(botOpenId) && event.senderOpenId === botOpenId,
    at: new Date(at > 0 ? at : Date.now()).toISOString(), text: text || `（${event.messageType} 消息，没有可读的文字）` };
}
