// 团队记忆接到飞书：认出哪些消息能收、查群成员名字、读收件记录回填、给管理员发每周确认卡。
import type { RepositoryBundle, StoredLarkConfig } from '@dutydeck/shared';
import { readLarkConfig, readLarkConfigs } from '../../bots/config.js';
import { isBotSenderType, isGroupChat } from '../../bots/card-mentions.js';
import { larkQuietHoursEndAt } from '../../bots/notify-tier.js';
import type { TeamMemoryDigestChannel, TeamMemoryDigests } from '../../team-memory/digest.js';
import type { TeamMemory, TeamMemoryChannel, TeamMemoryIncoming } from '../../team-memory/service.js';
import type { LarkCardService } from '../api/client.js';
import { teamMemoryCardInput } from '../cards/team-memory-card.js';
import { parseSlashCommand } from '../commands/commands.js';
import type { LarkGroupManager } from '../groups/management.js';
import type { LarkInboxRecord } from '../inbox/task-inbox.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { parsePrompt } from '../session/resolver.js';

/** 飞书侧用到的团队记忆入口：收消息、撤回、注入和卡片按钮。 */
export interface LarkTeamMemory { memory: Pick<TeamMemory, 'collect' | 'recall' | 'inject'>; digests: Pick<TeamMemoryDigests, 'act'> }

const textTypes = new Set(['text', 'post', 'rich_text']);
/** 群里真人发的、有文字的消息；机器人、/ 命令和宿主合成的请求返回 undefined。 */
export async function teamMemoryMessage(event: LarkMessageEvent, botOpenId?: string): Promise<TeamMemoryIncoming | undefined> {
  if (!isGroupChat(event.chatType) || !event.senderOpenId || isBotSenderType(event.senderType) || event.scenario || !event.messageId.startsWith('om_') || !textTypes.has(event.messageType)) return undefined;
  const text = (await parsePrompt(event, botOpenId)).prompt.trim();
  let command = text;
  // 回填时不知道机器人自己的 open_id，@ 还留在正文开头。
  for (const { name } of event.mentions) if (command.startsWith(`@${name}`)) command = command.slice(name.length + 1).trimStart();
  if (!command || parseSlashCommand(command)) return undefined;
  const { chatId, messageId, senderOpenId, rootId, threadId, senderTenantKey, tenantKey } = event;
  return { chatId, messageId, senderId: senderOpenId, text, ...(rootId ? { rootId } : {}), ...(threadId ? { threadId } : {}), sentAt: Number(event.createTime) || Date.now(),
    ...(senderTenantKey || tenantKey ? { actor: { ...(senderTenantKey ? { senderTenantKey } : {}), ...(tenantKey ? { tenantKey } : {}) } } : {}) };
}

export interface TeamMemoryChannelOptions {
  repositories: Pick<RepositoryBundle, 'config'>;
  groups: Pick<LarkGroupManager, 'externalStatus' | 'botAdmin' | 'admins'>;
  client(config: StoredLarkConfig): LarkCardService;
  /** 本进程只服务一个机器人时的 App ID。 */
  onlyApp?: string;
}
export function createTeamMemoryChannel({ repositories: { config: store }, groups, client, onlyApp }: TeamMemoryChannelOptions): TeamMemoryChannel & TeamMemoryDigestChannel {
  /** 说话的多半是同一批人，查到过的名字留在内存里。 */
  const names = new Map<string, Map<string, string>>();
  return {
    bots: async () => (await readLarkConfigs(store)).filter(config => config.listening && (!onlyApp || config.appId === onlyApp)),
    bot: async appId => await readLarkConfig(store, appId) ?? undefined,
    refresh: (config, chatId, options) => groups.externalStatus(config, chatId, options),
    isAdmin: async (appId, openId) => await groups.botAdmin(appId, openId) === true,
    async names(config, people) {
      const service = client(config), known = names.get(config.appId) ?? new Map<string, string>();
      names.set(config.appId, known);
      for (const { chatId, openIds } of people) {
        if (openIds.every(openId => known.has(openId))) continue;
        // 群可能已经解散：读不到成员时下面再按人查。
        try {
          let pageToken: string | undefined;
          for (let page = 0; page < 5; page++) {
            const result = await service.listChatMembers({ chatId, memberTypes: ['user'], pageSize: 100, ...(pageToken ? { pageToken } : {}) }, { sharedCircuit: false });
            for (const { openId, memberId, name } of result.items) if (name.trim()) known.set(openId ?? memberId, name.trim());
            if (!result.hasMore || !result.pageToken) break;
            pageToken = result.pageToken;
          }
        } catch { /* 见上 */ }
      }
      const wanted = [...new Set(people.flatMap(person => person.openIds))];
      for (const openId of wanted.filter(openId => !known.has(openId))) {
        const name = await service.getContactUser(openId, 'open_id', { sharedCircuit: false }).then(user => user?.name?.trim(), () => undefined);
        if (name) known.set(openId, name);
      }
      return Object.fromEntries(wanted.flatMap(openId => { const name = known.get(openId); return name ? [[openId, name]] : []; }));
    },
    async history(config, since) {
      const found: TeamMemoryIncoming[] = [];
      for (const { value } of await store.list?.(`lark.inbox.${config.appId}.`) ?? []) {
        // 一条记录读不懂不影响其他的。
        try {
          const record = JSON.parse(value) as LarkInboxRecord, event = record.originalEvent ?? record.event;
          if (record.recalledAt) continue;
          const message = await teamMemoryMessage({ ...event, createTime: event.createTime ?? String(Date.parse(record.receivedAt ?? '')) });
          if (message && message.sentAt >= since) found.push(message);
        } catch { /* 跳过 */ }
      }
      return found.sort((a, b) => a.sentAt - b.sentAt);
    },
    admins: async appId => (await groups.admins.list(appId)).admins.flatMap(admin => admin.openId ?? []),
    quietUntil: (config, now) => larkQuietHoursEndAt(config.notifyQuietHours, now),
    send: async (config, openId, card) => (await client(config).send({ ...teamMemoryCardInput(card), receiveId: openId, receiveIdType: 'open_id', idempotencyKey: card.id })).messageId,
    update: async (config, messageId, card) => { await client(config).update({ ...teamMemoryCardInput(card), messageId }); },
    name: async (config, openId) => (await client(config).getContactUser(openId, 'open_id', { sharedCircuit: false }))?.name
  };
}
