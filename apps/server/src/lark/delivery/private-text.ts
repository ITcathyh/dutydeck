import type { LarkCardService } from '../api/client.js';

/** 机器人给一个人发私信文本，idempotencyKey 最长 50 个字符；对方从没和机器人私聊过、或不在应用可用范围时飞书会报错。 */
export async function sendLarkPrivateText(service: Pick<LarkCardService, 'callOpenApi'>, openId: string, text: string, idempotencyKey: string): Promise<void> {
  const response = await service.callOpenApi('/open-apis/im/v1/messages?receive_id_type=open_id', {
    method: 'POST', body: { receive_id: openId, msg_type: 'text', content: JSON.stringify({ text }), uuid: idempotencyKey } });
  if (!response.data?.message_id) throw new Error('飞书没有返回私信的 message_id');
}
