import type { LarkMessageEvent, ListenerLog } from '../listener/listener.js';
import type { RelayAskChoice, RelayAskQuestion } from '@dutydeck/relay';
import type { LarkPlanDecision } from '../coordinator/plan-flow.js';
import type { LarkCardElement } from '../cards/renderer-errors.js';
import type { LarkUrgentManager } from './urgent.js';
import type { PermissionRequestData } from '@dutydeck/shared';

export interface LarkInteractionContext {
  appId: string;
  sessionId: string;
  taskId: string;
  /** 与任务进度卡使用同一份标题；旧记录缺省时沿用原卡名称。 */
  taskName?: string;
  turn: number;
  event: LarkMessageEvent;
}

export interface LarkInteraction extends LarkInteractionContext {
  id: string;
  boot: string;
  /** plan：先出计划的计划卡，挂在计划轮的结果卡上；不随服务重启失效，按 24 小时上限过期。 */
  kind: 'ask' | 'permission' | 'result' | 'plan';
  nativeId: string;
  question: string;
  state: 'pending' | 'resolving' | 'answered' | 'approved' | 'rejected' | 'expired' | 'accepted' | 'needs_changes';
  cardId?: string;
  /** Ordinary durable Ask: one platform delivery attempt, including an unknown outcome. */
  relayDeliveryStartedAt?: string;
  diffDigest?: string;
  relatedCardIds?: string[];
  expiresAt?: string;
  updatedAt: string;
  handledBy?: string;
  actorId?: string;
  /** ask 渲染时是否带结构化选项（单选/多选）；缺省为自由文本问答 */
  structured?: boolean;
  /** Persisted confirmation, detached from the original relay waiter and boot. */
  deliveryAttempts?: number;
  deliveryRetryAt?: number;
  durable?: { choices: RelayAskChoice[]; snapshot: { prompt: string; cwd: string; scopeId: string }; answer?: string; selected?: string[]; questions?: RelayAskQuestion[];
    /** 一次问多题时，收卡后显示的各题选择。 */
    shownAnswer?: string };
  /** 持久确认过期时写入：过期卡带「重新发起」。升级前已过期的记录没有，不给按钮。 */
  reissuable?: boolean;
  /** 「重新发起」后新确认的 ID；有它就不能再发起第二次。 */
  reissuedAs?: string;
  /** structured=true 时是否多选；缺省/false 为单选 */
  multiple?: boolean;
  /** 已加急时间戳（ISO 字符串），每条卡片最多加急一次 */
  urgentAt?: string;
  /** 卡片创建并绑定时间戳 */
  cardCreatedAt?: string;
  /** 目标提问/审批人 openId（缺省为 context.event.senderOpenId） */
  targetUserId?: string;
  /** permission 无人处理满 30 分钟后的提醒已发出的时间戳，每条审批最多提醒一次 */
  remindedAt?: string;
  /** 群是不许响应的外部群、卡没有发进去，已私信发起人的时间戳；每张卡只说一次 */
  withheldAt?: string;
  /** permission 超过 24 小时上限仍无人处理、已自动拒绝的时间戳；expired 状态下据此区分「已过期」与「已失效」 */
  timedOutAt?: string;
  /** 审批卡顶部那句「要做什么」，由工具类别和参数确定性生成；升级前的记录没有 */
  intent?: string;
  /** 可以「本会话允许」时这条命令的精确匹配键；高危、被脱敏或被截断的命令不设，卡上也不给按钮 */
  sessionAllowKey?: string;
  /** Only present when the original card showed a complete, approvable operation. */
  permissionDigest?: string;
  /** 可以「本工作区允许此类命令」时推导出的规则；高危、非原文命令、非飞书真人发起的轮次不设，卡上也不给按钮 */
  workspaceRule?: { workspace: string; pattern: string };
  /** 拒绝时附带的说明摘要（已脱敏、单行、截断），终态卡文案据此显示 */
  rejectReason?: string;
  /** 建卡时群 @ 开关是否开启；截止前提醒据此决定要不要 @ */
  groupMention?: boolean;
  /** plan：用户在计划卡上的决定与修改意见，进入 resolving 时写入，重启后据此补完提交 */
  decision?: LarkPlanDecision;
  feedback?: string;
  /** ask 实际展示的正文、选项与全文附件提示，关闭卡复用同一份内容。 */
  askContentElements?: LarkCardElement[];
  /** 原卡的可操作元素，用于提交失败后的原位恢复。 */
  askPendingElements?: LarkCardElement[];
  /** 建卡时的显示模式，终态重绘和重启修复沿用。 */
  adhdMode?: boolean;
  /** 终态卡回执和有界重试记录，保存在已有配置记录中。 */
  closeMessage?: string;
  answerLabel?: string;
  closeAttempts?: number;
  closeRetryAt?: number;
  cardClosedAt?: string;
}
export interface LarkWorkflowUrgentOptions {
  enabled?: boolean;
  /** 卡片发出后无人处理的加急超时阈值（毫秒），默认 10 分钟 (600,000ms) */
  thresholdMs?: number;
  /** 每个群每小时最多加急次数，默认 3 次 */
  maxPerHourPerChat?: number;
  /** 免打扰时段 HH:MM-HH:MM；时段内不发加急，结束后补发。 */
  quietHours?: string;
}

export interface LarkWorkflowInteractionsOptions {
  log?: Pick<ListenerLog, 'warn'>;
  /** 计划卡上批准或提修改意见后，以操作人身份提交下一轮；重复调用必须幂等（重启后会补调） */
  onPlanDecision?: (record: LarkInteraction) => Promise<void>;
  onConfirmation?: (record: LarkInteraction) => Promise<void>;
  /** 发卡前问一次：群此刻是不许响应的外部群时私信发起人并返回 true，这张卡不发进群里。 */
  withhold?: (record: LarkInteraction) => Promise<boolean>;
  /** checkAccess=false 时只看本地状态（对账用），不查群成员。 */
  confirmationAvailable?: (record: LarkInteraction, checkAccess?: boolean) => Promise<boolean>;
  urgentManager?: LarkUrgentManager;
  urgent?: boolean | LarkWorkflowUrgentOptions;
  /** 发起人不能批准时，群里还有谁可能批准（被授予高风险审批的成员）；是否真能批准仍逐个走 authorize */
  approverCandidates?: (record: LarkInteraction) => Promise<string[]>;
  /** 按工作区记住的审批规则；未提供时卡上没有「本工作区允许此类命令」，也不按规则自动批准 */
  workspaceApprovals?: LarkWorkspaceApprovals;
  /** 谁能建工作区规则：机器人所有者或管理员；未提供时一律不能建 */
  authorizeWorkspaceRule?: (record: LarkInteraction, actor: string) => Promise<boolean>;
  /** 卡片回调答复后过多久收卡；缺省 1 秒，只有测试需要缩短。 */
  deferredCloseMs?: number;
}

/** 不发卡、代发起人批准的来源：发起人点过「本会话允许」，或命中了工作区规则（带命中的规则）。 */
export type LarkAutoApprovalSource = { by: 'session_allow' } | { by: 'workspace_rule'; rule: string };

/** 一条审批属于哪个会话、哪一轮、由谁发起；工作区规则只对飞书真人发起的轮次生效。 */
export interface LarkWorkspaceApprovalScope { appId: string; sessionId: string; taskId: string; requester?: string }
export interface LarkWorkspaceApprovals {
  /** 这条请求能生成的规则；不能生成返回 undefined。调用前已确认命令不高危。 */
  candidate(scope: LarkWorkspaceApprovalScope, request: PermissionRequestData): Promise<{ workspace: string; pattern: string } | undefined>;
  /** 命令每段都被本工作区规则覆盖时返回用到的规则（展示写法）；每次都查库，撤销立即生效。调用前已确认命令不高危。 */
  match(scope: LarkWorkspaceApprovalScope, request: PermissionRequestData): Promise<string | undefined>;
  remember(rule: { appId: string; workspace: string; pattern: string }, createdBy: string): Promise<void>;
}
