import type { StoredLarkConfig } from '../../bots/config.js';
import { larkNotice } from '../../bots/notify-tier.js';
import type { LarkCardService } from '../api/client.js';
import { needsYouOpenIds } from '../cards/needs-you.js';

/** 一张卡最多点名几个人，避免变相 @ 全群。 */
const maxMentions = 5;

/**
 * 结论「需要你」行点名的人里，这张卡可以真正 @ 的 open_id：要求提醒开关打开，且对方当前就在本群。
 * 查不到群成员时不 @，结果照常投递。
 */
export async function resolveNeedsYouMentions(
  service: Pick<LarkCardService, 'listChatMembers'>, config: StoredLarkConfig,
  event: { chatId: string; chatType?: string; senderType?: string }, text: unknown,
  log?: { warn(details: unknown, message: string): void }
): Promise<string[]> {
  if (typeof text !== 'string' || !larkNotice('result_action', config, event).mentionAllowed) return [];
  const named = needsYouOpenIds(text).slice(0, maxMentions);
  if (!named.length) return [];
  const present = new Set<string>();
  try {
    let pageToken: string | undefined;
    for (let page = 0; page < 20; page++) {
      const members = await service.listChatMembers({ chatId: event.chatId, memberTypes: ['user'], pageSize: 100, ...(pageToken ? { pageToken } : {}) });
      for (const member of members.items) if (named.includes(member.openId ?? member.memberId)) present.add(member.openId ?? member.memberId);
      if (present.size === named.length || !members.hasMore || !members.pageToken) break;
      pageToken = members.pageToken;
    }
  } catch (error) {
    log?.warn({ error, chatId: event.chatId }, '核对「需要你」点名的群成员失败，本次不 @');
  }
  return named.filter(id => present.has(id));
}
