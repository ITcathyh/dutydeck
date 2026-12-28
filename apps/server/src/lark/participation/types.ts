import type { ReplyPolish } from '../delivery/reply-polish.js';
import type { ConfigRepository } from '@dutydeck/shared';
import type { CollaborationRepository, CollaborationScope, CollaborationFollowup, CollaborationObservation, CollaborationTeamContext, CollaborationSettings, ParticipationLevel } from '@dutydeck/shared';
import { type StoredLarkConfig } from '../../bots/config.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { LarkCardService } from '../api/client.js';
import { type ParticipationDecider } from './readonly-decider.js';
import type { ScenarioRegistry } from '../../plugins/scenario-registry.js';

export interface GroupParticipationOptions {
  repository: CollaborationRepository;
  inboxStore?: ConfigRepository;
  decider: ParticipationDecider;
  polishReply?: ReplyPolish;
  authorize(scope: CollaborationScope, actorId: string | undefined, action: 'observe' | 'update' | 'deliver', followup?: CollaborationFollowup): Promise<boolean>;
  readConfig(appId: string, chatId?: string, readOnly?: boolean): Promise<StoredLarkConfig | undefined>;
  /** 群此刻是不许响应的外部群；查不到时返回 false。 */
  externalDenied?(scope: CollaborationScope): Promise<boolean>;
  readPreviewSettings?(scope: CollaborationScope): Promise<CollaborationSettings>;
  authorizePreviewObservation?(scope: CollaborationScope, settings: CollaborationSettings): Promise<boolean>;
  /** 规则层要读父消息和群成员，确认卡要发卡和刷新；缺这些能力时对应规则不触发、确认卡不可用。 */
  serviceFor(config: StoredLarkConfig): Pick<LarkCardService, 'listChatMessages' | 'sendText' | 'replyText' | 'addReaction' | 'deleteReaction' | 'listOwnReactions'>
    & Partial<Pick<LarkCardService, 'getMessage' | 'getMessageLink' | 'getBotOpenId' | 'listChatMembers' | 'reply' | 'update' | 'send'>>;
  readMemory?(scope: CollaborationScope): Promise<string>;
  readTeamContext?(scope: CollaborationScope, query: string): Promise<CollaborationTeamContext>;
  authorizeTeamContext?(scope: CollaborationScope, context: CollaborationTeamContext): Promise<boolean>;
  readGroupDescription?(scope: CollaborationScope, config: StoredLarkConfig): Promise<string>;
  withDelivery?<T>(scope: CollaborationScope, actionId: string, send: () => Promise<T>): Promise<T>;
  listScopes?(appId: string): Promise<CollaborationScope[]>;
  /** 本月成本上限已用满时返回说明；判定前调用，返回说明即不再判定、不建会话。 */
  usageRefusal?(scope: CollaborationScope): Promise<string | undefined>;
  /**
   * operator 能否处理 requester 在本群发起的请求：发起人本人能对机器人说话即可，替别人确认要本群操作员或管理员。
   * 改档短语、「为什么没回」和确认卡都按它鉴权；没接线时这些短语交给 Agent 按普通消息处理。
   */
  canOperate?(scope: CollaborationScope, operatorOpenId: string, requesterOpenId: string): Promise<boolean>;
  /** 把本群改成某个参与强度：写群级唤醒方式覆盖和群参与模式。 */
  applyLevel?(scope: CollaborationScope, level: ParticipationLevel, actorId: string): Promise<void>;
  /** 本群自 since 起判定与回复生成会话的用量：记账条数、已知费用、费用未知的条数。 */
  readParticipationUsage?(scope: CollaborationScope, since: string): Promise<{ entries: number; costUsd: number; unknown: number }>;
  /** 群名规则和外部群：一个群的说明、规则里场景包的确认。没接线时按没有规则处理。 */
  groupRules?: Pick<import('../groups/rule-scenarios.js').LarkGroupRuleScenarios, 'attachCards' | 'requestConfirmations' | 'validate' | 'overview' | 'resend'>
    & { status(scope: CollaborationScope): Promise<import('@dutydeck/shared').GroupScopeStatus | undefined>;
      /** 规则负责人此刻能不能在这个群起任务；不能时返回原因。 */
      requesterUnavailable(scope: CollaborationScope, requesterOpenId: string): Promise<string | undefined> };
  /** 其他群的历史结论；没接线时场景关联只看本群。 */
  conclusions?: Pick<import('../conclusions/service.js').LarkConclusions, 'recall' | 'stillVisible' | 'recheck'>;
  /** 已加载的场景包；不给时没有任何场景包。 */
  scenarios?: ScenarioRegistry;
  /** topic 场景包能不能在这个群看消息、发言。开包就是授权，和参与档位无关；暂停主动发言时不能发。没接线时 topic 包不生效。 */
  authorizeTopic?(scope: CollaborationScope, action: 'observe' | 'deliver', readOnly?: boolean): Promise<boolean>;
  /** topic 场景包引用的群原话；没接线时只用包自己的材料。 */
  teamTalk?(): import('../scenarios/topic.js').TopicTalk | undefined;
  /** 安静多久后才判断，测试用。 */
  topicQuietMs?: number;
  /** 读话题第一条的时限，测试用。 */
  topicRootMs?: number;
  now?: () => Date;
  debounceMs?: number;
  log?: { warn(details: unknown, message: string): void };
}

export type Pending = { event: LarkMessageEvent; config: StoredLarkConfig; observation: CollaborationObservation; botOpenId?: string };

export type ObserveInput = { explicit: boolean; botOpenId?: string; addressed?: boolean; ownedTopic?: boolean; trustedBot?: boolean };

/** merged：去抖时被后一条并掉的消息，按到达顺序排队，只跑早期规则。 */
export type Slot = { pending?: Pending; merged?: Pending[]; timer?: NodeJS.Timeout; running?: Promise<void>; stopped: boolean };

/** 把一条人类（或受信机器人）消息按显式 @ 交给执行路径；授权、领取与执行由 coordinator 负责。 */
export type ParticipationDispatcher = (event: LarkMessageEvent, config: StoredLarkConfig) => Promise<void>;

/** 按当前配置复核一个机器人发送者是否仍受信（coordinator 的 isTrustedBot 口径，含群级覆盖）。 */
export type ParticipationTrustCheck = (config: StoredLarkConfig, chatId: string, senderOpenId: string) => Promise<boolean>;

/** 一次回合门禁的结论：放行返回 undefined，拦下返回可直接落日志的理由。 */
export type BotTurnGate = string | undefined;

export const keyFor = (scope: CollaborationScope) => JSON.stringify([scope.appId, scope.chatId]);

export const teamContextTimeoutMs = 10_000;

/** 判定预算、机器人回合预算和主动发言额度都按滑动一小时统计；闸门留痕按整点小时分桶。 */
export const HOUR_MS = 3_600_000;
