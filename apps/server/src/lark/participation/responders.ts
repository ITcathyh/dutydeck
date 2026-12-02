import { larkMessageAnchor } from '../inbox/message-anchor.js';
import { RuntimeError } from '@dutydeck/shared';
import { participationLevelLabels } from '@dutydeck/shared';
import { type UpdateCollaborationDutyRequest, type CollaborationDuty, type ResponderAnnouncement } from '@dutydeck/shared';
import { jsonSha256 as digest } from '../../platform/hash.js';
import type { CollaborationScope, ParticipationLevel } from '@dutydeck/shared';
import { type StoredLarkConfig } from '../../bots/config.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { readSenderAppId } from '../api/message-sender.js';
import { observationTime } from '../context/context-bootstrap.js';
import { responderClaimText, responderReleaseText } from './group-responder.js';
import type { LarkConfirmRecord } from '../cards/confirm-cards.js';
import { activeModes } from './scenario-admin.js';
import { botName } from './intents.js';
import type { GroupParticipationOptions } from './types.js';
import type { ParticipationScenarioAdmin } from './scenario-admin.js';
import type { LarkGroupParticipation } from './engine.js';

export class ParticipationResponders {
  constructor(private readonly options: GroupParticipationOptions, private readonly calls: Pick<LarkGroupParticipation, 'level'> & {
    now: () => Date;
    scenarioAdmin: Pick<ParticipationScenarioAdmin, 'webBinding'>;
  }) {}

  /** 其他 Bot 在本 App 视角下的 open_id → 它的 app_id。实时事件只给 open_id，订阅和接话人按 app_id 记。 */
  private readonly botApps = new Map<string, string>();

  /** 机器人消息发送者的 app_id。实时事件只给本 App 视角的 open_id，按消息详情查一次后缓存。 */
  async senderAppId(config: StoredLarkConfig, event: LarkMessageEvent): Promise<string | undefined> {
    const openId = event.senderOpenId;
    if (openId?.startsWith('cli_')) return openId;
    const key = `${config.appId}:${openId ?? ''}`;
    const cached = openId ? this.botApps.get(key) : undefined;
    if (cached) return cached;
    const appId = await readSenderAppId(this.options.serviceFor(config), larkMessageAnchor(event));
    if (appId && openId) {
      this.botApps.set(key, appId);
      if (this.botApps.size > 1_000) this.botApps.delete(this.botApps.keys().next().value!);
    }
    return appId;
  }

  /** 别的 Bot 声明自己成为或不再是接话人；仓储在同一 CAS 内核对水位并应用，重复事件不推进修订。 */
  async syncResponder(scope: CollaborationScope, duty: CollaborationDuty, announcement: { kind: 'claim' | 'release'; name?: string }, appId: string, event: LarkMessageEvent) {
    const at = observationTime(event.createTime, this.calls.now().toISOString());
    await this.options.repository.updateDuty(scope, { expectedRevision: duty.revision, responderEvent: {
      appId, kind: announcement.kind, at, messageId: event.messageId, ...(announcement.name ? { name: announcement.name } : {})
    } }, `bot:${appId}`);
  }

  /** 本地操作也进入同一水位；时钟未前进时比已有声明晚 1ms，避免被自己的旧声明挡住。 */
  private localResponderEvent(duty: CollaborationDuty, appId: string, kind: 'claim' | 'release', name?: string): ResponderAnnouncement {
    const previous = [duty.responderWatermark?.at, duty.responder?.since].reduce((latest, value) => {
      const parsed = value ? Date.parse(value) : 0;
      return Number.isFinite(parsed) ? Math.max(latest, parsed) : latest;
    }, 0);
    const at = new Date(Math.max(this.calls.now().getTime(), previous + 1)).toISOString();
    return { appId, kind, at, messageId: `local:${kind}:${at}`, ...(name ? { name } : {}) };
  }

  /** 把本机器人记成接话人并在群里声明；返回声明有没有发出去。 */
  async claimResponder(scope: CollaborationScope, config: StoredLarkConfig, actorId: string, replyTo?: { messageId: string; threadId?: string }): Promise<boolean> {
    const repo = this.options.repository;
    const duty = await repo.getDuty(scope);
    await repo.updateDuty(scope, { expectedRevision: duty.revision, responderEvent: this.localResponderEvent(duty, scope.appId, 'claim', botName(config)) }, actorId);
    return this.announce(scope, config, responderClaimText(botName(config)), replyTo);
  }

  /**
   * 调档确认后处理接话人：卡上说了要认领、而且确认时还没有别的接话人就认领；改成不接没 @ 消息的档、本 Bot 又是接话人就卸任。
   * 返回接在卡片结果后面的一句话。
   */
  async levelResponder(record: LarkConfirmRecord, level: ParticipationLevel, operator: string): Promise<string> {
    const repo = this.options.repository;
    const duty = await repo.getDuty(record.scope);
    const self = duty.responder?.appId === record.scope.appId;
    const claim = activeModes.has(level) && record.payload.claim === true && !self;
    if (claim && duty.responder) return `发卡后「${duty.responder.name ?? duty.responder.appId}」已成为本群接话人，没 @ 的消息仍由它接。`;
    if (!claim && (activeModes.has(level) || !self)) return '';
    const config = await this.options.readConfig(record.scope.appId, record.scope.chatId);
    if (!config) throw new RuntimeError('LARK_CONFIG_NOT_FOUND', '机器人配置已不可用。', 409);
    if (claim) {
      const announced = await this.claimResponder(record.scope, config, operator, record.replyTo);
      const takeover = config.roleScope?.trim() ? '没 @ 机器人的消息由我按负责范围判断是否接，明确叫我照常处理' : '没 @ 机器人的消息由我接';
      return announced ? `${takeover}，已在群里发了接话人声明。` : `${takeover}，但群里的声明没发出去，其他机器人可能还不知道；请稍后 @我 再说一次「你负责接话」，我会重发声明。`;
    }
    await repo.updateDuty(record.scope, { expectedRevision: duty.revision, responderEvent: this.localResponderEvent(duty, record.scope.appId, 'release') }, operator);
    const announced = await this.announce(record.scope, config, responderReleaseText(botName(config)), record.replyTo);
    return announced ? '我不再接没 @ 机器人的消息，已在群里发了卸任声明。' : '我不再接没 @ 机器人的消息，但卸任声明没发出去，其他机器人可能还以为由我接；需要别的机器人接时，@它 说「你负责接话」。';
  }

  private async announce(scope: CollaborationScope, config: StoredLarkConfig, text: string, replyTo?: { messageId: string; threadId?: string }): Promise<boolean> {
    const service = this.options.serviceFor(config);
    const idempotencyKey = `responder_${digest([scope, text, this.calls.now().getTime()])}`.slice(0, 50);
    try {
      if (replyTo) await service.replyText({ messageId: replyTo.messageId, replyInThread: Boolean(replyTo.threadId), text, idempotencyKey });
      else await service.sendText({ chatId: scope.chatId, text, idempotencyKey });
      return true;
    } catch (error) {
      this.options.log?.warn({ error, scope }, '发送接话人声明失败');
      return false;
    }
  }

  /**
   * Web 群设置改分工。接话人只能设成本 Bot 或清掉：设成本 Bot 时在群里声明，本来是本 Bot 而清掉时发卸任声明，
   * 其他实例据此同步。场景包绑定按包合并，null 删掉那个绑定；确认人和包版本只能由群里的确认卡写入，这里沿用已有的。
   * direct 包从没在群里确认过的不能开启（任务要以确认过的人的名义发起），大版本过期的要先在群里重新确认。
   */
  async updateDuty(scope: CollaborationScope, patch: UpdateCollaborationDutyRequest, actorId: string): Promise<{ duty: CollaborationDuty; announced?: boolean }> {
    const repo = this.options.repository;
    const current = await repo.getDuty(scope);
    if (current.revision !== patch.expectedRevision) throw new RuntimeError('COLLABORATION_REVISION_CONFLICT', '群分工已变化，请刷新后再改。', 409);
    const config = await this.options.readConfig(scope.appId, scope.chatId);
    if (!config) throw new RuntimeError('LARK_CONFIG_NOT_FOUND', '机器人配置已不可用。', 409);
    // 当前档收不到没 @ 的消息时不能当接话人，也不在这里替人调档。
    const level = patch.responder === 'self' ? await this.calls.level(scope) : undefined;
    if (level && !activeModes.has(level)) {
      throw new RuntimeError('COLLABORATION_RESPONDER_NOT_LISTENING', `本 Bot 在这个群现在是「${participationLevelLabels[level]}」，收不到没 @ 的消息，当不了接话人。请先在上面的参与模式里选「按需参与」或「积极参与」并保存设置，再把接话人设成本 Bot。`, 409);
    }
    const wasSelf = current.responder?.appId === scope.appId;
    // Web 显式清空本来就是空的接话人仍是一次本地设置提交；外部空卸任才由仓储按无副作用事件忽略。
    const emptyLocalRelease = patch.responder === null && !current.responder;
    const responderEvent = patch.responder === undefined || emptyLocalRelease ? undefined : this.localResponderEvent(current,
      patch.responder === null ? current.responder!.appId : scope.appId,
      patch.responder === null ? 'release' : 'claim', patch.responder === null ? undefined : botName(config));
    const scenarios = patch.scenarios && Object.fromEntries(Object.entries(patch.scenarios).map(([id, value]) => [id, value && this.calls.scenarioAdmin.webBinding(scope, config, id, value, current.scenarios?.[id])]));
    const duty = await repo.updateDuty(scope, { expectedRevision: current.revision, ...(emptyLocalRelease ? { responder: null } : {}), ...(responderEvent ? { responderEvent } : {}), ...(scenarios ? { scenarios } : {}) }, actorId);
    const announced = patch.responder === 'self' && !wasSelf ? await this.announce(scope, config, responderClaimText(botName(config)))
      : patch.responder === null && wasSelf ? await this.announce(scope, config, responderReleaseText(botName(config))) : undefined;
    return { duty, ...(announced === undefined ? {} : { announced }) };
  }
}
