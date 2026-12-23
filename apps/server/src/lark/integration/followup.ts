// 待办巡检接到飞书：发卡、改卡、核对人在不在群里、现在能不能对外发。
import type { RepositoryBundle, StoredLarkConfig, CollaborationScope } from '@dutydeck/shared';
import { RuntimeError } from '@dutydeck/shared';
import { confirmedInternal, externalGroupDeniedReason, readChatFacts } from '../../bots/group-facts.js';
import { larkExecutionConfirmed, readLarkConfig, readLarkConfigs } from '../../bots/config.js';
import { larkQuietHoursEndAt } from '../../bots/notify-tier.js';
import { FollowupSendError, type FollowupChannel } from '../../followup/patrol.js';
import type { FollowupCard } from '../../followup/store.js';
import type { LarkCardService } from '../api/client.js';
import { LarkServiceError } from '../../bots/errors.js';
import { buildLarkCard } from '../cards/layout.js';
import { followupCardInput } from '../cards/followup-card.js';
import type { LarkGroupManager } from '../groups/management.js';
import { readTopicMute } from '../session/topic-mute.js';

export interface FollowupChannelOptions {
  repositories: Pick<RepositoryBundle, 'config' | 'collaboration'>;
  groups: Pick<LarkGroupManager, 'externalStatus'>;
  client(config: StoredLarkConfig): LarkCardService;
  /** 归群计划用的同一个判断：这个人此刻能不能在本群使用机器人。查不到时抛错。 */
  authorizeMember(scope: CollaborationScope, openId: string): Promise<boolean>;
  usageRefusal(scope: CollaborationScope): Promise<string | undefined>;
  /** 本进程只服务一个机器人时的 App ID。 */
  onlyApp?: string;
}
/** 飞书给出业务码就是明确拒收；没有业务码（超时、断线）或服务端出错时可能已经送达。 */
const definite = (error: unknown) => error instanceof LarkServiceError && (Number.isFinite(error.upstreamCode) && !(Number(error.details?.upstreamHttpStatus) >= 500) || error.code === 'LARK_CARD_BUDGET_EXCEEDED');

export function createFollowupChannel(options: FollowupChannelOptions): FollowupChannel {
  const { repositories: repos, groups, client } = options;
  const bot = async (appId: string) => {
    const config = await readLarkConfig(repos.config, appId);
    if (!config?.listening) throw new RuntimeError('FOLLOWUP_BOT_UNAVAILABLE', '机器人已停用或没有在监听。', 409);
    return config;
  };
  const externalDenied = async (config: StoredLarkConfig, chatId: string) => (await groups.externalStatus(config, chatId)).denied;
  const authorized = async (scope: CollaborationScope, openId: string) =>
    !await externalDenied(await bot(scope.appId), scope.chatId) && await options.authorizeMember(scope, openId);
  const render = (card: FollowupCard) => {
    const input = followupCardInput(card);
    // 渲染器超出卡片大小时会丢掉正文，这里先核对每个元素都还在，不在就换成精简版。
    const drawn = JSON.stringify(buildLarkCard(input));
    return input.elements!.every(element => typeof element.element_id !== 'string' || drawn.includes(`"${element.element_id}"`)) ? input : followupCardInput(card, true);
  };
  return {
    apps: async () => (await readLarkConfigs(repos.config)).filter(config => config.listening && (!options.onlyApp || config.appId === options.onlyApp)).map(config => config.appId),
    gate: async (scope, responsible) => {
      const config = await readLarkConfig(repos.config, scope.appId);
      if (!config?.listening || !larkExecutionConfirmed(config)) return { state: 'blocked', message: '机器人已停用、没有在监听，或执行权限还没有确认。' };
      if (await externalDenied(config, scope.chatId)) return { state: 'blocked', message: `本群是外部群，${externalGroupDeniedReason}` };
      if ((await repos.collaboration.getSettings(scope)).notificationsPaused) return { state: 'blocked', message: '本群暂停了主动通知，恢复后自动继续。' };
      const refusal = await options.usageRefusal(scope);
      if (refusal) return { state: 'blocked', message: refusal };
      let allowed: boolean;
      try { allowed = await options.authorizeMember(scope, responsible); }
      catch { return { state: 'blocked', message: '暂时查不到负责人在本群的权限，稍后自动重试。' }; }
      return allowed ? { state: 'ok' } : { state: 'lost', message: '负责人已不在本群，或不能在本群使用机器人。' };
    },
    quietUntil: async (appId, now) => larkQuietHoursEndAt((await readLarkConfig(repos.config, appId))?.notifyQuietHours, now),
    authorized,
    open: async scope => !await externalDenied(await bot(scope.appId), scope.chatId),
    internal: async scope => {
      await groups.externalStatus(await bot(scope.appId), scope.chatId);
      return confirmedInternal(await readChatFacts(repos.config, scope.appId, scope.chatId), new Date());
    },
    topicMuted: async (scope, topicId) => Boolean(await readTopicMute(repos.config, scope.appId, scope.chatId, [topicId])),
    chatName: async scope => (await client(await bot(scope.appId)).getChatPreflightInfo(scope.chatId)).name,
    personName: async (appId, openId) => (await client(await bot(appId)).getContactUser(openId, 'open_id', { sharedCircuit: false }))?.name,
    send: async card => {
      try {
        const service = client(await bot(card.scope.appId)), input = { ...render(card), idempotencyKey: card.id };
        const sent = 'openId' in card.to ? await service.send({ ...input, receiveId: card.to.openId, receiveIdType: 'open_id' })
          : card.to.replyTo ? await service.reply({ ...input, messageId: card.to.replyTo, replyInThread: true })
          : await service.send({ ...input, chatId: card.to.chatId });
        return { messageId: sent.messageId };
      } catch (error) { throw new FollowupSendError(error instanceof Error ? error.message : '发送失败', definite(error)); }
    },
    update: async card => { await client(await bot(card.scope.appId)).update({ ...render(card), messageId: card.messageId! }); },
    text: async (appId, to, text, idempotencyKey) => {
      const service = client(await bot(appId));
      if ('openId' in to) await service.sendDirectText({ openId: to.openId, text, idempotencyKey });
      else await service.sendText({ chatId: to.chatId, text, idempotencyKey });
    }
  };
}
