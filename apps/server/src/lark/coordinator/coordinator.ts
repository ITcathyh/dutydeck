import type { ButtonResult, ButtonSource } from '../handlers/button-context.js';
import type { LarkAgentCommandRequest, LarkAgentViewRequest, LarkAgentSettingsRequest } from '../agent-tools/command.js';
import type { LarkInboxRecord, LarkInboxAdoption } from '../inbox/task-inbox.js';
import type { LarkLaunchOptions } from '../session/new-session.js';
import type { AgentEvent, Session, TaskRecord } from '@dutydeck/shared';
import type { StoredLarkConfig } from '../../bots/config.js';
import type { LarkAutoVerificationProgress } from './auto-verification.js';
import type { LarkMessageResource } from '../inbox/message-content.js';
import type { LarkCardElement } from '../cards/renderer-errors.js';
import type { LarkRedispatchInfo } from './turn-redispatch.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { LarkScenarioRecall } from '../scenarios/recall.js';
import { createCoordinatorParts } from './parts.js';

// 飞书消息协调器（从 listener.ts 拆分）：按群/话题串行化任务轮次、驱动 Agent 会话、
// 渲染并更新服务卡片。卡片终态对账见 reconciler.ts，会话路由见 lark/session/resolver.ts。
// 部件由 lark/coordinator/parts.ts 组装，按机器人实例共享 CoordinatorState。

export type LarkGroup = {
  sessionId?: string;
  sessionConfigKey?: string;
  /** Newly created replacement for a maintenance-retired legacy context. */
  legacyUpgradeSessionId?: string;
  tail: Promise<void>;
  /**
   * 被 /new 结束的会话 id。runtime.stop 落库前会话状态仍是 idle，此刻并发到达的消息
   * 会在 listSessions 里重新命中它——记下来才能保证「/new 回执之后不再复用旧上下文」。
   */
  retiredSessionIds?: Set<string>;
  /**
   * 上下文代数，每次 /new 递增。任务在入队时记下当时的代数，runTurn 里对不上就说明
   * 这一轮已经被 /new 作废：附件下载、身份解析、runtime.start 都可能让一条旧消息在
   * /new 之后才走到派发那一步，没有这个标记它就会把旧 prompt 发进已经宣布结束的上下文。
   */
  epoch?: number;
  /** 最近一次自动更换旧启动器会话递增到的 epoch：被它作废的请求，回执写换会话原因而不是 /new。 */
  launcherSwitchEpoch?: number;
  /**
   * 正在进行的 sessionFor。/new 必须等它（建会话是短操作），才能连同这条刚建出来的
   * 会话一起停掉；但绝不能等 group.tail —— fallback 路径的 tail 要等整轮 send 结束，
   * 把它当锁会让 /new 在长任务期间永远停不下来。
   */
  pendingSession?: Promise<Session | undefined>;
};
export type LarkTaskState = 'queued' | 'running' | 'interrupting' | 'interrupted' | 'completed' | 'failed' | 'cancelled' | 'reconcile_required' | 'legacy_unresolved';
/** Empty taskId is an explicitly idle snapshot, never permission to retarget. */
export type LarkSteeringTarget = { sessionId?: string; taskId?: string; attemptId?: string };
export type LarkTask = {
  id: string;
  group: LarkGroup;
  event: LarkMessageEvent;
  prompt: string;
  /** Host confirmation replay name; never used as Agent input. */
  displayName?: string;
  resources: LarkMessageResource[];
  inbox?: LarkInboxRecord;
  matterLineage?: LarkInboxRecord['lineage'];
  resumeTask?: TaskRecord;
  retryMaterialPrompt?: string;
  launchOptions?: LarkLaunchOptions;
  restoring?: boolean;
  /** dispatch/send 已开始后，交由运行时核对，不能按未执行请求作废。 */
  submissionStarted?: boolean;
  /** /cancel（或「停」）在提交前取消了这一轮；与 submissionStarted 在同一同步段内判定，派发前每个检查点都认它。 */
  cancelRequested?: boolean;
  /** 重启恢复重放的一轮：重启前可能已经提交过，不能按「还没提交」取消。 */
  recovered?: boolean;
  /** 原消息已撤回：没有开始的按撤回收口，不走普通取消。 */
  withdrawn?: 'recalled';
  /** 这一轮从排进会话到派发收尾的整个过程；收尾后清空。 */
  run?: Promise<void>;
  /** 这一轮实际提交的内容，排队期间改原消息时在它上面换；开始执行后清空，重启后没有。 */
  dispatched?: Pick<import('@dutydeck/runtime').TaskRequestMaterial, 'promptParts' | 'riskPolicy' | 'idleCompactHours'> & { agentPrompt: string };
  /** 不再听这一轮 runtime 任务的事件。 */
  detach?: () => void;
  /** 接上的是排队中换过内容的一轮，不是服务重启。 */
  replaced?: boolean;
  /** 原消息被修改的说明，排队卡和过程卡都带。 */
  changeNote?: string;
  /** 已经开始执行后原消息被撤回的说明，只写在过程卡上。 */
  recallNote?: string;
  /** 这条已作为插话送进的那次执行（runtime 任务 id）。 */
  steeredInto?: string;
  config: StoredLarkConfig;
  state: LarkTaskState;
  events: AgentEvent[];
  lastSuccessfulElements?: LarkCardElement[];
  publishedProgress?: import('./turn-record.js').PersistedLarkCardTask['published_progress'];
  sessionId?: string;
  cardMessageId?: string;
  runtimeTaskId?: string;
  startedAt?: number;
  acknowledgement?: { reactionId?: string; clearRequested: boolean };
  contextReadAbort?: AbortController;
  /** Immutable terminal notification for the current turn. */
  finalMessageId?: string;
  /**
   * 本轮终态是怎么交付的：'delivered' = 发了结果卡；'reaction' = 只贴了完成表情
   * （completionReactionOnly，成功终态专用，此时没有 finalMessageId）；'failed' = 结果卡被平台明确拒收，对账不再补发。
   */
  finalDeliveryState?: 'delivered' | 'reaction' | 'failed';
  finalDeliveryFirstFailedAt?: number;
  finalDeliveryError?: string;
  finalAttachmentMessageId?: string;
  finalDeliveredTurn?: number;
  finalElements?: LarkCardElement[];
  /** 结果卡的整卡入参（不含 elements / 幂等键），供「运行验证」完成后原样重绘同一张卡。 */
  finalCardInput?: Record<string, unknown>;
  progressFrozen?: boolean;
  progressUnupdatable?: boolean;
  interruptRequested?: boolean;
  requestUpdate?: (state: Exclude<LarkTaskState, 'interrupting'>, completed?: boolean) => Promise<void>;
  retryable?: boolean;
  /** 本条请求最多自动换一次；只在当前进程内接着执行。 */
  fallbackAttempted?: boolean;
  quotaSwitch?: { sessionId: string; turn: number; taskId: string; attemptId: string; cancel(actor: string): Promise<ButtonResult> };
  fallbackNote?: string;
  /** 没有切换成兜底时的说明：只写在本轮结果卡上，不随重试带进下一轮，也不落库。 */
  fallbackResultNote?: string;
  /** 本轮额度兜底路径已确认停掉原会话：Claude 不会再自动续跑，本张卡不提示回复「继续」。 */
  quotaSessionStopped?: boolean;
  fallbackHasActivity?: boolean;
  launcherRecoveryAttempted?: boolean;
  launcherRecoveryPending?: boolean;
  launcherRecoveryNote?: boolean;
  /** 递增的轮次编号，用于防止上一轮的终态回调覆盖重试后的新状态。 */
  turn: number;
  /** 本条消息解析出的会话隔离 scope（与 group key 一致），sessionFor 复用。 */
  scopeId: string;
  /** 入队时所属的上下文代数；与 group.epoch 不符说明本轮已被 /new 作废。 */
  epoch: number;
  /** S3：未知命令近似匹配提示，只渲染在卡片上，绝不进入 agent prompt。 */
  commandSuggestion?: string;
  /** S8：恢复轮次已渲染过 daemon 重启注记，避免同一轮次重复落注记。 */
  replayedNote?: boolean;
  /** 服务重启切断之后的重投（来自入站记录）：Agent prompt 前附说明，卡上带注记。 */
  redispatch?: LarkRedispatchInfo;
  steer?: LarkSteeringTarget;
  busySupplement?: { taskId: string; attemptId?: string };
  /** /steer 的降级结果说明，派发后按真实发生的事写进卡面，绝不预告未发生的成功。 */
  steerNote?: string;
  /** 结果卡上自动验证的进展；验证状态行按它写说明。 */
  autoVerification?: LarkAutoVerificationProgress;
  /** 这一轮已经插话送达，没有自己的轮次：结果卡只写插话结果，不渲染输出。 */
  steered?: string;
  /** 意外新建会话（旧会话已结束或配置已变更）时的首卡注记；/new 主动开的新会话没有。 */
  newSessionNote?: string;
  quoteFailureNote?: string;
  /** 语音消息到达时还有带选项的提问在等：识别出的文字打字发出会不会被收作答案。 */
  voiceAnswers?: (text: string) => boolean;
  /** 排队时已被提到队首（/queue top、/steer 或排队卡按钮）：不再和后一条合并。 */
  promoted?: boolean;
  /** 排队卡上正显示着的那条审批（记录 id）；审批有了结果，心跳据此把排队卡改回普通说明。 */
  queuedApproval?: string;
  /** 执行卡上正标着「可能卡住」；提示出现或撤销时，心跳据此重绘同一会话的排队卡。 */
  stallNoted?: boolean;
  /** 场景包关联到的上一轮结论：注入给 Agent，过程卡顶部挂一行。 */
  scenarioRecall?: LarkScenarioRecall;
};
export type { PersistedLarkCardTask } from './turn-record.js';
export { larkTaskTitle } from './core.js';

export class LarkMessageCoordinator {
  protected readonly components: ReturnType<typeof createCoordinatorParts>;

  constructor(...args: Parameters<typeof createCoordinatorParts>) {
    this.components = createCoordinatorParts(...args);
  }

  repairClosedCards(appId: string) {
    return this.components.core.repairClosedCards(appId);
  }

  endDurableConfirmations(appId: string) {
    return this.components.core.endDurableConfirmations(appId);
  }

  stop() {
    return this.components.core.stop();
  }

  reconcile(config: StoredLarkConfig) {
    return this.components.reconcile.reconcile(config);
  }

  startReconciliation(config: StoredLarkConfig, intervalMs = 5_000) {
    return this.components.reconcile.startReconciliation(config, intervalMs);
  }

  initializeWorkflows(config: StoredLarkConfig) {
    return this.components.intake.initializeWorkflows(config);
  }

  pollLarkTaskDispatches(config: StoredLarkConfig): Promise<number> {
    return this.components.intake.pollLarkTaskDispatches(config);
  }

  handleTaskAssigneesUpdate(config: StoredLarkConfig): void {
    return this.components.intake.handleTaskAssigneesUpdate(config);
  }

  canConfirmParticipation(scope: { appId: string; chatId: string }, actor: string): Promise<boolean> {
    return this.components.intake.canConfirmParticipation(scope, actor);
  }

  trustsBotSender(config: StoredLarkConfig, chatId: string, senderOpenId: string): Promise<boolean> {
    return this.components.intake.trustsBotSender(config, chatId, senderOpenId);
  }

  adopt(event: LarkMessageEvent, config: StoredLarkConfig) {
    return this.components.intake.adopt(event, config);
  }

  receive(event: LarkMessageEvent, config: StoredLarkConfig, trustedReplyMessageId?: string) {
    return this.components.intake.receive(event, config, trustedReplyMessageId);
  }

  handleEdited(event: LarkMessageEvent, config: StoredLarkConfig, change?: { version?: string; mentioned?: boolean }) {
    return this.components.intake.handleEdited(event, config, change);
  }

  /** 原消息被撤回（本人、群主或管理员）。只认平台事件里的编号，查不到入站记录就不处理。 */
  recalled(message: { messageId: string; chatId?: string }, config: StoredLarkConfig) {
    return this.components.intake.changes.recalled(message, config);
  }

  /** 这条消息的请求还没开始执行：没有 @ 的修改也要交给 handleEdited。 */
  awaitsEdit(messageId: string, appId: string) {
    return this.components.intake.changes.awaitsEdit(messageId, appId);
  }

  handleReaction(messageId: string, emoji: string, actor: string, config: StoredLarkConfig) {
    return this.components.intake.handleReaction(messageId, emoji, actor, config);
  }

  handle(event: LarkMessageEvent, config: StoredLarkConfig, recovering = false, adopted = false, retrying?: LarkTask, captured?: LarkInboxRecord, adoption?: LarkInboxAdoption) {
    return this.components.intake.handle(event, config, recovering, adopted, retrying, captured, adoption);
  }

  requestRiskApproval(request: import('../agent-tools/command.js').LarkRiskRequest) {
    return this.components.intake.requestRiskApproval(request);
  }

  agentCommand(request: LarkAgentCommandRequest): Promise<Record<string, unknown>> {
    return this.components.intake.agentCommand(request);
  }

  agentView(request: LarkAgentViewRequest): Promise<Record<string, unknown>> {
    return this.components.intake.agentView(request);
  }

  agentSettings(request: LarkAgentSettingsRequest): Promise<Record<string, unknown>> {
    return this.components.intake.agentSettings(request);
  }

  handleAction(value: unknown, operatorOpenId?: string, context?: ButtonSource): Promise<ButtonResult> {
    return this.components.intake.handleAction(value, operatorOpenId, context);
  }
}
