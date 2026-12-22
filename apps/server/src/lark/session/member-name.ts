import type { StoredLarkConfig } from '../../bots/config.js';
import type { LarkCardService } from '../api/client.js';
import { withLarkContextReadTimeout } from '../agent-tools/context-read-timeout.js';

/** 群成员的显示名：先用机器人配置里登记过的，再查群成员；查不到返回 undefined，不影响调用方。 */
export async function larkMemberName(service: Pick<LarkCardService, 'listChatMembers'>, config: StoredLarkConfig, chatId: string, openId: string): Promise<string | undefined> {
  const known = [...config.allowedUsers ?? [], ...config.highRiskAllowedUsers ?? []].find(user => user.openId === openId && user.name?.trim() && user.name.trim() !== openId)?.name?.trim();
  if (known) return known;
  try {
    return await withLarkContextReadTimeout((async () => {
      let pageToken: string | undefined;
      for (let page = 0; page < 5; page++) {
        const result = await service.listChatMembers({ chatId, pageSize: 100, ...(pageToken ? { pageToken } : {}) });
        const name = result.items.find(item => (item.openId ?? item.memberId) === openId)?.name?.trim();
        if (name && name !== openId) return name;
        if (!result.hasMore || !result.pageToken) return undefined;
        pageToken = result.pageToken;
      }
      return undefined;
    })(), '读取群成员姓名', 5_000);
  } catch { return undefined; }
}
