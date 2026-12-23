import type { LarkCardLink, PermissionMode } from '@dutydeck/shared';
import type { FinalCardBody } from '../cards/final-card.js';
import type { LarkCardCapabilities } from '../../bots/card/card-actions.js';
import type { LarkScenarioRecallLine } from '../scenarios/recall.js';

export const larkCardStates = ['queued', 'running', 'completed', 'failed', 'interrupted', 'cancelled', 'reconcile_required', 'legacy_unresolved'] as const;

export type LarkCardState = (typeof larkCardStates)[number];
export const larkReceiveIdTypes = ['open_id', 'union_id', 'user_id', 'email', 'chat_id'] as const;
export type LarkReceiveIdType = (typeof larkReceiveIdTypes)[number];
export type LarkWriteGuard = () => void | Promise<void>;

export interface LarkResultImages {
  /** 正文里写的图片目标 → 飞书图片编号。 */
  keys: Record<string, string>;
  /** Agent 直接返回的图片，显示在正文之后。 */
  agent: string[];
  /** 没能显示的张数。 */
  missing: number;
}

export interface LarkCardInput {
  cardLinks?: LarkCardLink[];
  /** Observe every failed provider attempt, including failures hidden by retries. */
  onDeliveryFailure?: (error: unknown) => void;
  /** Validated static custom final body; execution header and completion decorations remain host-owned. */
  cardBody?: FinalCardBody;
  /** Local authority check, repeated after token/quota waits before every provider attempt. */
  beforeSend?: LarkWriteGuard;
  sideQuestionHelp?: boolean;
  cardKind?: 'process' | 'result';
  adhdMode?: boolean;
  agentName?: string;
  showAgentName?: boolean;
  workspace?: string;
  state?: LarkCardState;
  taskName?: string;
  taskId?: string;
  sessionId?: string;
  webBaseUrl?: string;
  elapsedSeconds?: number;
  /** 排队第几位（从 1 起）：排队中的卡把它写在副标题里。 */
  queuePosition?: number;
  /**
   * 任务停下来的时刻（卡住、排队受阻、待核对）。这类状态不再显示一直累加的「已运行」，
   * 改写「停在 HH:MM」；没有这个时刻就什么都不写。
   */
  stoppedAt?: string | number;
  markdown?: string;
  elements?: Array<Record<string, unknown>>;
  /** 结论「需要你」行点名、且已核对在群里的人的 open_id：卡上渲染成真正的 @，不在名单里的只显示姓名。 */
  needsYouMentions?: string[];
  /** 结论里的本地图片和 Agent 返回的图片已上传到飞书的编号；只影响卡面，elements 仍是原文。 */
  resultImages?: LarkResultImages;
  /** 带图片或表格组件的卡被飞书拒收过：这份结果只用纯 Markdown 显示。 */
  plainResult?: boolean;
  retryable?: boolean;
  loadingImageKey?: string;
  idempotencyKey?: string;
  readOnly?: boolean;
  permissionMode?: PermissionMode;
  /** Override the lifecycle label without changing the machine state. */
  statusLabel?: string;
  /**
   * 这张卡正停下来等人（等审批、等回答）。任务卡由 trace 里的 risk_alert_pending_* 自证，
   * 而 workflow 的审批/提问卡自己拼 elements、没有那个 element_id，只能显式声明。
   * 声明后卡片转成橙色色带，从执行中的蓝色里区分出来。
   */
  awaitingHuman?: boolean;
  /**
   * 当任务有待回答的提问时为 true。
   * 状态标签显示为「等待回答」，样式与等待审批一致。
   */
  awaitingAnswer?: boolean;
  /**
   * 操作按钮能力声明（card-actions.ts 的唯一事实源入参）。
   * 由 coordinator 按 runtime 实际能力 + 任务当前状态注入；未注入时按保守默认推导，
   * 保证既有调用点行为不变。任一能力为 false 时对应按钮不渲染，而不是渲染死按钮。
   */
  capabilities?: LarkCardCapabilities;
  /**
   * Web 要求登录：「查看详情」渲染成回调按钮（同 capabilities.detailLogin）。给首帧、对账这类
   * 不注入整张能力表的重绘用，其余按钮照旧；卡上没有 sessionId 时不生效，仍是直链。
   */
  detailLogin?: boolean;
  /**
   * 轮次编号，写入 callback value 以便 daemon 重启后仍能解释这次点击。
   * 卡片状态机之外的信息一律放进 value，不依赖内存。
   */
  turn?: number;
  /**
   * 按钮状态覆写：卡片视觉状态只有 5 种（LarkCardState），但任务状态机多一个
   * interrupting。需要按 interrupting 收敛按钮时用它，不改变卡片配色与标题。
   */
  actionState?: LarkCardState | 'interrupting';
  /**
   * 过程卡完成后收成一行回执时，是否写「结果见下条」。只有调用方确认会另发结果消息时才传 true：
   * 只贴表情的模式下没有下一条。
   */
  resultFollows?: boolean;
  /** 过程卡顶部场景关联的那一行；执行中和收成回执后都显示。 */
  scenarioRecall?: LarkScenarioRecallLine;
}

export interface LarkSendInput extends LarkCardInput { receiveId?: string; receiveIdType?: LarkReceiveIdType; chatId?: string }
export interface LarkReplyInput extends LarkCardInput { retry?: boolean; messageId: string; replyInThread?: boolean; replyRootId?: string }
export interface PublishedProgress { phase?: string; step?: string; background?: string }
export interface LarkUpdateInput extends LarkCardInput {
  messageId: string;
  onPublishedProgress?: (progress: PublishedProgress, repaired?: boolean) => void;
}
export interface LarkMessageResult { messageId: string; chatId?: string }
export interface LarkReactionResult { messageId: string; reactionId: string; emojiType: string }
export type LarkUrgentUserIdType = 'open_id' | 'union_id' | 'user_id';
export interface LarkUrgentAppInput {
  messageId: string;
  userIdList: string[];
  userIdType?: LarkUrgentUserIdType;
}
export interface LarkUrgentResult {
  invalidUserIdList: string[];
}
export interface LarkPinResult {
  messageId: string;
  chatId?: string;
}
export interface LarkPinItem {
  messageId: string;
  chatId?: string;
  operatorId?: string;
  operatorIdType?: string;
  createTime?: string;
}
export interface LarkPinsResult {
  items: LarkPinItem[];
  hasMore: boolean;
  pageToken?: string;
}
export interface LarkBotInfo { appName: string; openId: string; avatarUrl?: string; activateStatus?: number }
export interface LarkApplicationIdentityCheck { verified: true; reportedAppId?: string; tenantKey?: string }
/** 一条原生斜杠命令：command 不带前导斜杠，应用内唯一。 */
export interface LarkSlashCommandDefinition { command: string; description: string }
export interface LarkSlashCommandSyncResult { created: string[]; updated: string[] }
export interface LarkChatPreflightInfo { chatMode?: string; chatStatus?: string; name?: string; description?: string; external?: boolean }
export interface LarkIdentityResolutionCheck { verified: true; sampleOpenId: string; sampleEmails: string[] }
export interface LarkMessageResourceResult { data: Uint8Array; contentType?: string }
export type LarkChatMemberType = 'user' | 'bot';
export interface LarkChatMember {
  memberId: string;
  memberIdType?: string;
  memberType: LarkChatMemberType;
  name: string;
  tenantKey?: string;
  appId?: string;
  openId?: string;
}
export interface LarkChatMembersInput {
  chatId: string;
  memberTypes?: LarkChatMemberType[];
  pageSize?: number;
  pageToken?: string;
}
export interface LarkChatMembersResult {
  items: LarkChatMember[];
  hasMore: boolean;
  pageToken?: string;
  memberTotal?: number;
  securityLimit?: number;
  securityLimited: boolean;
}
export interface LarkChat {
  chatId: string;
  name: string;
  description?: string;
  ownerId?: string;
  /** 平台没返回时缺省，不当作内部群。 */
  external?: boolean;
  chatMode?: string;
  chatStatus?: string;
}
export type LarkChatSortType = 'ByActiveTimeDesc' | 'ByCreateTimeAsc';
export interface LarkChatsResult {
  items: LarkChat[];
  hasMore: boolean;
  pageToken?: string;
}
export interface LarkResolvedUser { openId: string; name: string }
export interface LarkChatMessageSender { id?: string; idType?: string; type?: string; tenantKey?: string; name?: string }
export interface LarkChatMessageMention { id?: string; idType?: string; key?: string; name?: string; tenantKey?: string }
export interface LarkChatMessage {
  messageId: string;
  chatId?: string;
  messageType: string;
  createTime: string;
  updateTime?: string;
  sender: LarkChatMessageSender;
  rawContent: string;
  mentions: LarkChatMessageMention[];
  deleted: boolean;
  updated: boolean;
  threadId?: string;
  /** 话题根消息 ID（REST 详情字段 root_id，与 thread_id 独立）。 */
  rootId?: string;
  /** 上一条被回复消息 ID（REST 详情字段 parent_id）。 */
  parentId?: string;
  /** 合并转发消息中，上一层级的消息 ID，仅在合并转发场景会有返回值。 */
  upperMessageId?: string;
}
export interface LarkChatMessagesInput {
  chatId?: string;
  /** 传入 threadId 时按话题拉取消息（container_id_type=thread），否则按群拉取。 */
  threadId?: string;
  order?: 'asc' | 'desc';
  pageSize?: number;
  pageToken?: string;
  startTime?: number;
  endTime?: number;
}
export interface LarkChatMessagesResult { items: LarkChatMessage[]; hasMore: boolean; pageToken?: string }
export interface LarkTextMessageInput { retry?: boolean; beforeSend?: LarkWriteGuard; text: string; idempotencyKey?: string }
export interface LarkSendTextInput extends LarkTextMessageInput { chatId: string }
export interface LarkReplyTextInput extends LarkTextMessageInput { messageId: string; replyInThread?: boolean }
export interface LarkUploadInput { beforeSend?: LarkWriteGuard; data: Uint8Array; filename: string; idempotencyKey: string }
export interface LarkMediaSendInput { beforeSend?: LarkWriteGuard; chatId: string; fileKey?: string; imageKey?: string; idempotencyKey: string }
export interface LarkMediaReplyInput { retry?: boolean; beforeSend?: LarkWriteGuard; messageId: string; replyInThread?: boolean; fileKey?: string; imageKey?: string; idempotencyKey: string }
export interface LarkBotConfig {
  appId: string;
  appSecret: string;
  defaultReceiveId?: string;
  defaultReceiveIdType: LarkReceiveIdType;
  defaultAgentName: string;
  showAgentName?: boolean;
  /** Listener-owned live preference; avoids reconnecting when presentation changes. */
  resolveShowAgentName?: () => boolean;
  baseUrl: string;
  /**
   * 构造本 service 时使用的 env，转交给 api-gate 读取限流/退避/熔断配置。
   * 不透传的话网关只会读 process.env，测试无法在不污染全局的前提下调参，
   * 多租户部署也无法给不同 app 配不同 QPS。
   */
  env?: NodeJS.ProcessEnv;
}

export interface LarkBotConfigInput {
  brand?: 'feishu' | 'lark';
  appId?: string;
  appSecret?: string;
  receiveId?: string;
  chatId?: string;
  receiveIdType?: LarkReceiveIdType;
  agentName?: string;
  showAgentName?: boolean;
  /** Listener-owned live preference; avoids reconnecting when presentation changes. */
  resolveShowAgentName?: () => boolean;
  baseUrl?: string;
}
export interface LarkConfigurationStatus {
  configured: boolean;
  listening: false;
  missing: string[];
  defaultReceiveIdConfigured: boolean;
  defaultReceiveIdType: LarkReceiveIdType;
  defaultAgentName: string;
  baseUrl: string;
}
