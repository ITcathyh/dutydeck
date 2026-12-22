import { isSideMessage, withoutSideMessages } from '../inbox/side-question.js';
import type { CollaborationScope, CollaborationSnapshot, ParticipationLevel } from '@dutydeck/shared';
import { type StoredLarkConfig } from '../../bots/config.js';
import type { LarkChatMessage } from '../api/client.js';
import { type ParticipationFacts } from './readonly-decider.js';
import { botNameTokens, callsBotName, stripMentionPlaceholders, type RuleFacts } from './rules.js';
import { SCENARIO_REF_PREFIX } from '../scenarios/model.js';
import { activeModes } from './scenario-admin.js';
import { talkingBots, type Members } from './intents.js';
import type { GroupParticipationOptions, Pending } from './types.js';
import { keyFor } from './types.js';
import type { LarkGroupParticipation } from './engine.js';

const MEMBER_CACHE_MS = 10 * 60_000;

/** 场景来源开的话题最多读几页（每页 50 条）看有没有别的机器人接过。 */
const THREAD_CLAIM_PAGES = 4;

/** 观察 refs 里的标记：这条消息在本机器人接手的话题里（coordinator 按话题会话判断）。 */
export const OWNED_TOPIC_REF = 'dutydeck:owned-topic';

export const botNamesOf = (config: StoredLarkConfig) => [config.name, config.displayName].filter((name): name is string => Boolean(name));

const isSelfMessage = (message: Pick<LarkChatMessage, 'sender'>, appId: string, botOpenId?: string) =>
  ['app', 'bot'].includes(message.sender.type ?? '') && Boolean(message.sender.id) && (message.sender.id === appId || message.sender.id === botOpenId);

const isBotMessage = (message: Pick<LarkChatMessage, 'sender'>) => ['app', 'bot'].includes(message.sender.type ?? '');

/** 消息读取接口把机器人发送者报成 app_id。 */
const botAppIdOf = (message: Pick<LarkChatMessage, 'sender'>) => message.sender.idType === 'app_id' || message.sender.id?.startsWith('cli_') ? message.sender.id : undefined;

/** 交给模型的事实只给群成员数和「本机器人是本群接话人」，其余规则事实只用于规则和回放。 */
export const memberFacts = (facts: Partial<RuleFacts>): ParticipationFacts | undefined => {
  const result: ParticipationFacts = { ...(facts.humans === undefined ? {} : { humans: facts.humans, bots: facts.bots ?? 0 }), ...(facts.responder === 'self' ? { responder: 'self' } : {}) };
  return Object.keys(result).length ? result : undefined;
};

export class ParticipationFactsReader {
  constructor(private readonly options: GroupParticipationOptions, private readonly calls: Pick<LarkGroupParticipation, 'scenarios'> & {
    now: () => Date;
  }) {}

  /** 群成员缓存：规则层「群里只有一个真人」「多机器人群」和接话人、场景来源的名字要用，按群缓存 10 分钟。 */
  private readonly members = new Map<string, { until: number; value?: Members }>();

  /** 第一轮规则要的事实：消息类型、引用的是谁的消息、话题根是不是本机器人发的、群成员数。查不到的不填。 */
  async ruleFacts(scope: CollaborationScope, pending: Pending, config: StoredLarkConfig, level: ParticipationLevel): Promise<RuleFacts> {
    const { event } = pending;
    const service = this.options.serviceFor(config);
    const facts: RuleFacts = { level, messageType: event.messageType };
    const read = async (messageId: string) => {
      if (!service.getMessage) return undefined;
      try {
        const message = await service.getMessage(messageId);
        return message.chatId && message.chatId !== event.chatId || await isSideMessage(message, config.appId, this.options.inboxStore) ? undefined : message;
      } catch (error) { this.options.log?.warn({ error, scope, messageId }, '读取被回复的消息失败'); return undefined; }
    };
    // 话题里的消息默认挂在根消息下，引用了话题内另一条消息才算回复。
    const quoted = event.parentId && (!event.threadId || event.rootId && event.parentId !== event.rootId) ? event.parentId : undefined;
    const parent = quoted ? await read(quoted) : undefined;
    if (parent) facts.parent = isSelfMessage(parent, config.appId, pending.botOpenId) ? 'self' : parent.sender.id && parent.sender.id === event.senderOpenId ? 'sender' : 'other';
    const members = await this.memberCounts(config, event.chatId);
    const duty = await this.options.repository.getDuty(scope);
    const bots = members && talkingBots(members, this.calls.scenarios.sourceAppIds(duty));
    if (members?.complete) { facts.humans = members.humans; facts.bots = bots!.length; }
    else if (members) facts.membersUnknown = true;
    const crowded = Boolean(members) && (!members!.complete || bots!.length > 1);
    let sourceTopic = false;
    if (event.threadId && event.rootId && event.rootId !== event.messageId) {
      const root = await read(event.rootId);
      const rootApp = root && isBotMessage(root) ? botAppIdOf(root) : undefined;
      if (root && isSelfMessage(root, config.appId, pending.botOpenId)) facts.threadRootSelf = true;
      // 场景来源开的话题（包声明 sourceTopics: neutral）不算别人的话题，改看话题里有没有别的机器人接过。
      else if (root && crowded && rootApp && this.calls.scenarios.neutralSourceAppIds(duty).has(rootApp)) sourceTopic = true;
      // 多机器人群里，话题根是别的机器人发的、或 @ 的是别人，这个话题就不归本机器人。
      else if (root && crowded && (isBotMessage(root) || root.mentions.some(mention => mention.id !== pending.botOpenId && mention.id !== config.appId))) facts.threadRootOther = true;
    }
    if (pending.observation.refs.includes(OWNED_TOPIC_REF)) facts.ownedTopic = true;
    // 名字片段也算叫别人：「bdev」同时是两个机器人的片段时两边都让路。自己的片段不算；名单里认不出自己时宁可让路。
    const others = bots?.filter(item => item.appId !== config.appId && !(item.openId && item.openId === pending.botOpenId)) ?? [];
    if (crowded && callsBotName(stripMentionPlaceholders(pending.observation.text), botNameTokens(others.map(item => item.name)))) facts.callsOther = true;
    if (duty.responder) facts.responder = duty.responder.appId === config.appId ? 'self' : 'other';
    const scenario = pending.observation.refs.find(ref => ref.startsWith(SCENARIO_REF_PREFIX))?.slice(SCENARIO_REF_PREFIX.length);
    if (scenario && activeModes.has(level) && this.calls.scenarios.model(config, duty).some(item => item.entry.pack.id === scenario)) facts.scenarioMatched = scenario;
    // 来源话题读不读回复：只在规则结论可能取决于它时读。接手的话题、引用了消息的，前面的规则已经定了；
    // 不是接话人、没负责范围也没命中场景包的，多机器人群里没 @ 的消息本来就不接（no_responder / not_responder）。
    if (sourceTopic && !facts.parent && !facts.ownedTopic && (facts.responder === 'self' || config.roleScope?.trim() || facts.scenarioMatched)) {
      Object.assign(facts, await this.threadClaim(config, event.threadId!, pending.botOpenId, this.calls.scenarios.sourceAppIds(duty)));
    }
    return facts;
  }

  /**
   * 场景来源开的话题有没有被别的机器人接过：按时间顺序每页读 50 条、最多 4 页，来源机器人和本机器人以外的机器人发过言就算接过。
   * 读满 4 页还有、或任何一页读失败，也按接过算（capped / unavailable）。不保证两个实例互斥：同时读到空话题时可能都接。
   */
  private async threadClaim(config: StoredLarkConfig, threadId: string, botOpenId: string | undefined, sources: ReadonlySet<string>): Promise<Pick<RuleFacts, 'threadClaimedByOther' | 'threadClaimEvidence'>> {
    const service = this.options.serviceFor(config);
    let pageToken: string | undefined;
    try {
      for (let page = 0; page < THREAD_CLAIM_PAGES; page++) {
        const result = await service.listChatMessages({ threadId, order: 'asc', pageSize: 50, ...(pageToken ? { pageToken } : {}) });
        if ((await withoutSideMessages(result.items, config.appId, this.options.inboxStore)).some(item => !item.deleted && isBotMessage(item) && !isSelfMessage(item, config.appId, botOpenId) && !sources.has(item.sender.id ?? ''))) {
          return { threadClaimedByOther: true, threadClaimEvidence: 'complete' };
        }
        if (!result.hasMore) return { threadClaimedByOther: false, threadClaimEvidence: 'complete' };
        if (!result.pageToken) return { threadClaimedByOther: true, threadClaimEvidence: 'unavailable' };
        pageToken = result.pageToken;
      }
    } catch (error) {
      this.options.log?.warn({ error, threadId }, '读取来源话题的消息失败，按已被别的机器人接过处理');
      return { threadClaimedByOther: true, threadClaimEvidence: 'unavailable' };
    }
    return { threadClaimedByOther: true, threadClaimEvidence: 'capped' };
  }

  /**
   * 群里真人数和机器人名单，读全时按群缓存 10 分钟；没有读成员的能力时返回 undefined，「只有一个真人」「多机器人群」规则不触发。
   * 读失败、没权限或被安全策略截断时返回 complete: false，规则按可能有多个机器人处理，不当作「没有别的机器人」。
   */
  async memberCounts(config: StoredLarkConfig, chatId: string): Promise<Members | undefined> {
    const key = keyFor({ appId: config.appId, chatId });
    const now = this.calls.now().getTime();
    const cached = this.members.get(key);
    if (cached && cached.until > now) return cached.value;
    const service = this.options.serviceFor(config);
    if (!service.listChatMembers) return undefined;
    const lastKnown = cached?.value?.botList ?? [];
    let value: Members;
    try {
      const page = await service.listChatMembers({ chatId, memberTypes: ['user', 'bot'], pageSize: 100 });
      const botList = page.items.filter(item => item.memberType === 'bot').map(item => ({ name: item.name, ...(item.appId ? { appId: item.appId } : {}), ...(item.openId ? { openId: item.openId } : {}) }));
      if (page.securityLimited) this.options.log?.warn({ chatId }, '群成员名单被安全策略截断，按可能有多个机器人处理');
      value = page.securityLimited ? { complete: false, botList: botList.length ? botList : lastKnown }
        : { complete: true, humans: page.items.filter(item => item.memberType === 'user').length + (page.hasMore ? 1 : 0), botList };
    } catch (error) {
      this.options.log?.warn({ error, chatId }, '读取群成员失败，按可能有多个机器人处理');
      value = { complete: false, botList: lastKnown };
    }
    // 读不全只缓存 1 分钟，恢复后尽快按实际成员判断。
    this.members.set(key, { until: now + (value.complete ? MEMBER_CACHE_MS : 60_000), value });
    if (this.members.size > 1_000) this.members.delete(this.members.keys().next().value!);
    return value;
  }

  /** 第二轮规则要的事实：本机器人在这里最近一次发言距当前消息多久、之后有没有别人说话、发送者是不是它最近的交互对象。 */
  async recentFacts(config: StoredLarkConfig, pending: Pending, snapshot: CollaborationSnapshot): Promise<Partial<RuleFacts>> {
    const { event, observation } = pending;
    let items: LarkChatMessage[];
    try {
      items = (await this.options.serviceFor(config).listChatMessages({ ...(event.threadId ? { threadId: event.threadId } : { chatId: event.chatId }), order: 'desc', pageSize: 20 })).items;
      items = await withoutSideMessages(items, config.appId, this.options.inboxStore);
    } catch (error) { this.options.log?.warn({ error, chatId: event.chatId }, '读取最近消息失败'); return {}; }
    const occurred = Date.parse(observation.occurredAt);
    const at = occurred > 0 ? occurred : Date.parse(observation.receivedAt);
    const before = items.filter(item => item.messageId !== event.messageId && !item.deleted && Number(item.createTime) <= at)
      .sort((left, right) => Number(right.createTime) - Number(left.createTime));
    const self = (item: LarkChatMessage) => isSelfMessage(item, config.appId, pending.botOpenId);
    const index = before.findIndex(self);
    if (index < 0) return {};
    // 交互对象：本机器人回复过的人、在这里 @ 过它的人、生效委托的发起人。
    const partners = new Set(snapshot.mandates.filter(item => item.status === 'active').map(item => item.requesterId));
    for (const item of before) {
      if (self(item)) {
        const parent = item.parentId ? before.find(other => other.messageId === item.parentId) : undefined;
        if (parent?.sender.type === 'user' && parent.sender.id) partners.add(parent.sender.id);
      } else if (item.sender.type === 'user' && item.sender.id && item.mentions.some(mention => mention.id === pending.botOpenId || mention.id === config.appId)) partners.add(item.sender.id);
    }
    return { lastSelfAgoMs: Math.max(0, at - Number(before[index]!.createTime)),
      humanBetween: before.slice(0, index).some(item => item.sender.type === 'user' && item.sender.id !== event.senderOpenId),
      partner: Boolean(event.senderOpenId && partners.has(event.senderOpenId)) };
  }
}
