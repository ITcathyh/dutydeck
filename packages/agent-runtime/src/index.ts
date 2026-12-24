export { createAcceptPrompt, RuntimeEventBus, type ActiveTaskContext, type ExecutionPolicy, type LaunchContext, type PromptAssembler, type RuntimeEvent } from './runtime/host-ports.js';
import type { ExecutionPolicy, LaunchContext, PromptAssembler, RuntimeEventBus } from './runtime/host-ports.js';
import type { SessionKinds, NoticeFacts } from '@dutydeck/shared';
import type { AgentConfig, AgentDriver, DriverFactory, NormalizedDriverEvent, PermissionRequestData, PromptPart, PromptSegment, PromptSourceDiagnostics, PublicTaskRecord, Session, SkillDeliveryMetadata, TaskExecutionContext, TaskRecord, ToolRiskPolicy, VerificationResponse } from '@dutydeck/shared';
import type { probeAgent } from '@dutydeck/shared/execution';
import type { DiagnosticLog, DriverProvider, PtyRetirementControl } from '@dutydeck/shared';
import type { AttemptRef, DriverSteeringOutcome, ExecutionActor, TaskRequestV1 } from '@dutydeck/shared';
import type { AgentStatusCheck } from './agent-availability.js';

export { DutydeckRuntime } from './runtime.js';

// 驱动契约类型统一从 @dutydeck/shared 导出（driver.ts 是跨团队冻结契约），
// 本包不再自定义 AgentDriver / DriverFactory / NormalizedDriverEvent。
export type { AgentDriver, DriverFactory, NormalizedDriverEvent };

// 执行账本使用的规范 JSON sha256 摘要，供 server 生成同一规则的稳定 ID。
export { digest } from './ledger.js';

// 定时计划前置命令复用交付前验证的执行器与最小工具环境。
export { runIsolatedCommand, type IsolatedCommandResult } from './verification.js';

// Session Insight 来源 key 计算规则与稳定实例 ID 配置键，供 resolver (T3d) 复用同一规则。
export {
  createTranscriptSourceKeys,
  canonicalizeDataRoot,
  INSIGHT_INSTANCE_ID_CONFIG_KEY
} from './session-insight-source.js';

export type { PtyRetirementControl } from '@dutydeck/shared';
/** 见 DutydeckRuntime.prepareQuotaResume。 */
export type QuotaResumeReadiness = 'ready' | 'busy' | 'background' | 'continued' | 'superseded' | 'ended' | 'unresolved';
export interface TaskRequestMaterial {
  agentPrompt?: string;
  riskPolicy?: ToolRiskPolicy;
  idleCompactHours?: number;
  promptParts?: PromptPart[];
  /**
   * 接替同一会话里一条从未提交过的任务，沿用它的队列位置：取消旧的和受理新的在同一事务里，旧的已经开始或修订号变了就整个失败。
   * context 给出时原样采用，不再走准入和提示词准备：内容只能来自已经受理过的那一条（例如去掉其中被撤回的部分）。
   */
  inPlaceOf?: { taskId: string; expectedRevision: number; context?: TaskExecutionContext };
}

/** segments, when present, slice prompt exactly; drivers may leave out fixed segments their live process already has. */
export interface AssembledSessionPrompt { prompt: string; diagnostics?: PromptSourceDiagnostics; segments?: PromptSegment[] }

export interface RuntimeOptions {
  providers?: readonly DriverProvider[];
  executionPolicy?: ExecutionPolicy;
  launchContext?: LaunchContext;
  promptAssembler?: PromptAssembler;
  events?: RuntimeEventBus;
  beforeSettlement?: (session: Session, taskId: string) => Promise<void>;
  matterSummary?: import('@dutydeck/shared').MatterTracking['summary'];
  sessionKinds?: SessionKinds;
  renderNotice?: (facts: NoticeFacts) => string;
  /** Legacy host callbacks are adapted when the corresponding port is omitted. */
  matterTracking?: import('@dutydeck/shared').MatterTracking;
  ptyRetirement?: PtyRetirementControl;

  authorizeExecution?: (sessionId: string, actorId?: string) => Promise<void | (() => Promise<void>)>;
  /** Stopping an owned resource remains permitted after its execution authority is revoked. */
  authorizeControl?: (sessionId: string, actor: ExecutionActor, action: 'stop') => Promise<void>;
  /** Revalidate the accepted task's external authority immediately before execution. */
  authorizeTask?: (session: Session, task: TaskRecord, phase: 'prepare' | 'submit') => Promise<void>;
  /** 新任务接收前的准入检查（如月度成本上限），抛错即拒绝；按幂等键重放已接收的任务不经过这里。 */
  admitTask?: (session: Session, request: TaskRequestV1) => Promise<void>;
  /** admitTask 开始之后、任务写入账本之前失败时调用，撤销准入时的占用；不应抛错。 */
  releaseTask?: (request: TaskRequestV1) => Promise<void>;
  /**
   * 一轮的用量读数：ACP 驱动的 status/turn_usage 事件带读数，completed 事件不带（没有读数的驱动据此记为无数据）。
   * 在事件落库之后调用，失败不影响本轮；求差、估算、归类都由宿主负责。
   */
  recordUsage?: (session: Session, attempt: AttemptRef, reading?: Record<string, unknown>) => Promise<void>;
  /**
   * 一轮交给驱动之前（start）和驱动返回之后（end）各调一次，宿主据此记下这一轮的改动范围。
   * 失败不影响本轮；时限由宿主负责。重启后接上的一轮没有 start，也就不调 end。
   */
  observeTurn?: (session: Session, taskId: string, phase: 'start' | 'end') => Promise<void>;
  resolveRiskPolicy?: (sessionId: string, fallback?: ToolRiskPolicy) => Promise<ToolRiskPolicy | undefined>;
  acpxCommand?: string;
  driverFactory?: DriverFactory;
  /**
   * pty-cli 协议驱动工厂（PTY 适配器驱动栈，由 @dutydeck/pty-driver 提供）。
   * 仅在未注入自定义 driverFactory 时生效：agent.protocol === 'pty-cli' 的会话路由到它。
   * 未提供时创建 pty-cli 会话会抛 DRIVER_UNAVAILABLE。
   */
  ptyDriverFactory?: DriverFactory;
  /** Selected once for a newly created PTY CLI session; existing sessions keep their backend. */
  terminalBackend?: () => Promise<'tmux' | 'herdr'>;
  probe?: typeof probeAgent;
  driverIdleTimeoutMs?: number;
  driverIdleCpuAction?: 'off' | 'diagnose' | 'retire';
  cleanupIntervalMs?: number;
  configureAgent?: (agent: AgentConfig, session: Session) => Promise<AgentConfig>;
  sessionEnvironment?: (session: Session) => Record<string, string>;
  selectPromptPolicy?: (session: Session, request: TaskRequestV1) => Promise<{ version: 'legacy-v1' | 'optimized-v1'; diagnosticReason?: string }>;
  sessionPrompt?: (session: Session, prompt: string, context?: TaskExecutionContext) => string | AssembledSessionPrompt | Promise<string | AssembledSessionPrompt>;
  workspaceRoot?: string;
  prepareTaskPrompt?: (session: Session, prompt: string, skillRequests?: string[], context?: Pick<TaskExecutionContext, 'promptPolicyVersion' | 'promptParts'>) => Promise<{
    agentPrompt: string;
    skillDeliveries?: SkillDeliveryMetadata[];
    promptParts?: PromptPart[];
    promptDiagnostics?: PromptSourceDiagnostics;
  }>;
  /** Diagnostics only, e.g. a steering reply that arrives after its timeout. */
  log?: DiagnosticLog;
  /** 会话里有 Agent 的提问在等人回答（relay ask）：与待审批一样是人工等待，这期间不判这一轮可能卡住。 */
  awaitingAnswer?: (sessionId: string) => boolean;
  /** 不调模型的登录状态检查，缺省见 agent-availability.ts。只在 checkAgentAvailability 里调用。 */
  agentStatusCheck?: AgentStatusCheck;
  /**
   * 待审批的工具调用在进入人工审批前先交给宿主（插件 hook）判定：allow/deny 直接代为决定、不再出审批，
   * 其他返回值照常进入人工审批。抛错按未判定处理。
   */
  reviewPermission?: (session: Session, request: PermissionRequestData) => Promise<'allow' | 'deny' | undefined>;
  /** 一轮执行结算后（completed/failed/interrupted/cancelled）通知宿主；不阻塞队列，异常忽略。 */
  onTaskSettled?: (session: Session, task: PublicTaskRecord) => void | Promise<void>;
  /** 一次验证跑完后通知宿主；不影响验证结果，异常忽略。 */
  onVerificationCompleted?: (session: Session, result: VerificationResponse) => void | Promise<void>;
  /** 会话提醒（排队受阻、结果未知久未处理或已自动结案、空闲回收后终端退出未核实）已写进会话后交给宿主投递，比如转到飞书原话题；同一提醒只调一次，异常只记日志。 */
  onSessionNotice?: (session: Session, notice: SessionNotice) => void | Promise<void>;
}

/** 运行时留在会话里的提醒（status 事件 state=notice）。id 稳定：同一件事只提醒一次，宿主可直接当幂等键。 */
export interface SessionNotice {
  id: string;
  kind: 'workspace_blocked' | 'unknown_task_overdue' | 'unknown_task_abandoned' | 'queue_expired' | 'stop_unverified';
  taskId: string;
  /** 结果未知提醒对应的执行，用于沿用宿主已有的提醒。 */
  attemptId?: string;
  /** 给人看的纯文本，段落之间空一行。 */
  message: string;
  /** 能处理这件事的会话（Web 详情入口）。 */
  sessionIds: string[];
}
/** 已确认投递的任务完成；明确未投递才回队列，failed 保留未知状态等待恢复。 */
export type SteeringOutcome = DriverSteeringOutcome | 'incompatible' | 'failed';
export interface SteeringResult {
  task: PublicTaskRecord;
  outcome: SteeringOutcome;
  error?: string;
  /** 持久化 steering operation 的真实投递目标；未建立 operation 时不伪造。 */
  target?: AttemptRef;
}
export interface TurnStall { taskId: string; silentMs: number; queued: number; cpu: 'inactive' | 'unknown' }
