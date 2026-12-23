import type { DriverContext, DriverSubmission, DriverSubmissionInput, DriverResourceCapabilities, OperationPermit } from './driver-resources.js';
import type { EventType, PermissionRequestData, ToolRiskPolicy } from './session-model.js';
import type { PermissionMode } from './configuration-primitives.js';
import type { TranscriptSourceObservation } from './session-insight.js';

export type DriverTranscriptSourceObservation = Readonly<
  Omit<
    TranscriptSourceObservation,
    'sessionId' | 'activeRunId' | 'driverInstanceId' | 'sourceKey' | 'sourceSessionKey'
  >
>;

/**
 * Dutydeck 驱动契约（canonical driver contract）
 * ================================================
 * 运行时（@dutydeck/runtime）与具体 Agent 接入方式之间的唯一接缝。
 * 每个实现负责把一种 Agent 接入形态（ACP 子进程 / PTY 里的 CLI / 远程 API…）
 * 归一化成同一种事件流（NormalizedDriverEvent）。
 *
 * 已实现：
 *  - AcpxAdapter（@dutydeck/acp-client）—— ACP 协议，经 acpx 运行时
 *  - PtyCliDriver（@dutydeck/pty-driver）—— PTY 里的供应商 CLI 适配层
 *
 * 实现方注意：
 *  - 事件必须按发生顺序回调；运行时按 session 串行化消费，不要求实现方自己排队。
 *  - 一轮任务结束时必须且只能发一次 `completed` 事件（stopReason 见下）。
 *  - Pure text/thinking messages keep their original data.text without duplicate parts.
 *    Mixed/tool content retains EventContentPart[]; only non-text payloads use
 *    eventContentLimits. Unknown/oversized non-text becomes a visible placeholder.
 *  - A resource URI is only recorded evidence; it grants no file or remote read.
 *  - 任何无法解析的输出一律发 `raw_terminal`，绝不丢数据。
 *  - driver 崩溃/未处理的实例级子进程退出时调 onExit；运行时据此把会话置 failed 并取消后续队列。
 *    注意：轮次内执行失败通过所属 send 报告，驱动内部回收或迟到的非当前进程退出不调用 onExit。
 */

/** 归一化驱动事件：9+1 类，data 形态见各类型注释 */
export interface NormalizedDriverEvent {
  type: EventType;
  data: any;
  raw?: string;
  /** Stable transcript record identity, preserved when replaying after restart. */
  sourceId?: string;
}

/** Content-free prompt diagnostics carried by status/state=prompt_assembly.
 * Each stage hashes its entire named text (SHA-256 over UTF-8). chars is JS
 * string.length (UTF-16 code units), never tokens. session_context is the full
 * runtime input after sessionPrompt; pty_routing includes the marker and trailing
 * separator; pty_input is the full text passed to adapter.writeInput, excluding
 * terminal paste/control bytes. prepared proves assembly only; written proves
 * writeInput and its pending backend writes returned, not model acceptance.
 * Version identifies this measurement contract, not arbitrary prompt templates;
 * sha256 identifies the exact content revision, including dynamic context.
 */
export interface PromptAssemblyData {
  state: 'prompt_assembly';
  version: 1;
  stage: 'accepted_input' | 'session_context' | 'pty_routing' | 'pty_input';
  source: 'execution_context.agent_prompt' | 'runtime.session_prompt' | 'pty.session_context_and_marker' | 'pty.adapter_input';
  mode: 'send' | 'steer';
  phase: 'prepared' | 'written';
  chars: number;
  charUnit: 'utf16_code_units';
  sha256: string;
  operationId?: string;
  inputTaskId?: string;
  sources?: import('./index.js').PromptSourceDiagnostics;
  /** pty_input only: session-fixed blocks left out of the typed text because the live process received them as its system prompt. */
  systemPrompt?: Array<{ kind: string; chars: number; sha256: string }>;
  /** pty_input only: host material attached by the CLI's prompt hook instead of being typed. sha256 covers the parts joined by newlines. */
  hookContext?: { parts: number; chars: number; sha256: string };
}

export interface TranscriptCursor { path?: string; offset: number }
export interface DriverTurnRecovery { kind: 'pty-jsonl-v1'; turnId: string; transcript: TranscriptCursor }

/** A detached persistent turn remains running in its backend. */
export class DriverDetachedError extends Error {
  constructor() { super('Driver detached for Dutydeck daemon shutdown'); this.name = 'DriverDetachedError'; }
}

/** The original turn cannot be safely identified or attached; do not replay its prompt. code 进入 reconcileReason.code。 */
export class DriverRecoveryError extends Error {
  constructor(message: string, readonly code?: string) { super(message); this.name = 'DriverRecoveryError'; }
}

/** 驱动确认 prompt 没有交给 Agent 执行就失败了（启动没就绪、停在目录信任页，或写了一半已清空、被 CLI 的钩子拦下）：运行时按未提交结算为失败、可重试，不记结果未知。 */
export const PROMPT_NOT_WRITTEN = 'PROMPT_NOT_WRITTEN';
export class PromptNotWrittenError extends Error {
  readonly code = PROMPT_NOT_WRITTEN;
  constructor(message: string) { super(message); this.name = 'PromptNotWrittenError'; }
}

/**
 * 无进展超时：一轮连续这么久没有实质输出，驱动停下了它（ACP 取消，PTY 不再等待）。不是用户中断。
 * 驱动发一条 error 事件，data 为 AgentIdleTimeoutData；取消没确认时轮次进入 reconcile_required，原因码也是它。
 */
export const AGENT_IDLE_TIMEOUT = 'AGENT_IDLE_TIMEOUT';
/** Agent 自己报告没登录（PTY 的 Claude 回「Not logged in · Please run /login」）：error 事件的 code，也是 reconcileReason.code。 */
export const AGENT_LOGIN_REQUIRED = 'AGENT_LOGIN_REQUIRED';
export interface AgentIdleTimeoutData { message: string; code: typeof AGENT_IDLE_TIMEOUT; timeoutMinutes: number; retryable: true }

/**
 * 各事件类型的 data 形态（与 acp-client 的 normalizeAcpxEvent 输出对齐）：
 *
 *  text               { text: string }                        Assistant 文本（流式分片，消费方拼接）
 *  thinking           { text: string }                        思考过程/CoT（流式分片）
 *  tool_call          { id, name, input?, status: 'pending'|'running', startedAt? }
 *  tool_result        { id, name?, output?, status: 'completed'|'failed', completedAt? }
 *  permission_request { id, toolCallId?, title, options?: {id,label,kind?}[], status: 'pending' }
 *  status             { state: string, ... }                  非消息态（compaction/usage/commands），时间线与卡片不渲染为消息
 *  error              { message: string, detail?, code?, retryable? }   code 如 AGENT_IDLE_TIMEOUT（见 AgentIdleTimeoutData）
 *  completed          { stopReason?: string }                 一轮结束；'max_tokens'|'truncated' 视为 failed
 *  task               TaskRecord                               任务记录更新（运行时内部使用，driver 不发）
 *  raw_terminal       { text: string, screen?: true }         未解析的终端输出，兜底通道；screen=true 是整屏快照，
 *                                                             新帧取代旧帧，每轮只保留最近几帧的内容
 *
 * tool_call 与 tool_result 靠 id 关联（runtime 按 id 合并）。
 */

export type DriverSteeringOutcome = 'injected' | 'startedNewTurn' | 'promptRequired' | 'unsupported';

/** Agent 驱动：一个实现 = 一种 Agent 接入形态 */
/** 驱动外部发起的权限请求最终裁决；reason 只在拒绝时出现。 */
export interface DriverPermissionDecision { approved: boolean; reason?: string }

/** A fresh, resumable, child-free owned PTY process sample. CPU excludes reaped children. */
export interface DriverIdleCpuProof {
  identity: string;
  generation: number;
  inputRevision: number;
  lastInputAt: number;
  nativeSessionId: string;
  cpuMs: number;
  sampledAt: number;
}

export function sameIdleCpuProof(a: DriverIdleCpuProof, b: DriverIdleCpuProof): boolean {
  return a.identity === b.identity && a.generation === b.generation
    && a.inputRevision === b.inputRevision && a.nativeSessionId === b.nativeSessionId;
}

/** segments slice the same prompt; a driver may leave out fixed segments its live process already received at launch,
 * and may deliver everything but the request segments through the CLI's own prompt hook. */
export interface DriverSendOptions { segments?: import('./index.js').PromptSegment[] }

export interface AgentDriver {
  /** Runtime chooses whether uncertain execution must remain attached to its persistent session. */
  /** Refuse automatic idle retirement until the latest native source is durable. */
  prepareForIdleRetirement?(): Promise<boolean>;
  idleCpuProof?(): DriverIdleCpuProof | undefined;
  /** Synchronously revalidate the proof and fence all new input before runtime revocation. */
  beginIdleCpuRetirement?(expected: DriverIdleCpuProof): boolean;
  prepareForDaemonShutdown?(preserveSession: boolean): void | Promise<void>;
  /** 启动/确保会话就绪（ACP ensureSession / PTY spawn CLI）。失败必须抛错。 */
  start(): Promise<void>;
  /** After start rejects, true proves this driver never attempted to spawn or attach and can be stopped locally. */
  canDiscardUnacquiredStart?(): boolean;
  /**
   * 发送一轮 prompt 并等待该轮次结束。
   * 实现必须在确认该轮提交成功且收到明确归一化的 completed 事件后才完成 Promise，
   * 且必须先向运行时投递本轮全部事件再完成 Promise。轮次失败（提交失败/超时/异常退出）必须 reject。
   */
  send(prompt: string | DriverSubmission, options?: DriverSendOptions): Promise<void>;
  /** Native advertised compaction; no user-turn completion event. Unknown execution must reject. */
  compact?(submission?: DriverSubmission): Promise<'completed' | 'failed' | 'unsupported' | 'cancelled'>;
  /** Finish all asynchronous turn preparation before the durable submission intent. */
  prepareTurn?(input: DriverSubmissionInput, operation: OperationPermit): Promise<void>;
  prepareSubmission?(input: DriverSubmissionInput): Omit<DriverSubmission, 'operation' | 'onAccepted'>;
  resourceCapabilities?: DriverResourceCapabilities;
  /**
   * 可选：把一条消息送进正在执行的轮次（ACP 扩展 `_session/steering`）。
   * injected：已并入当前轮次；startedNewTurn：Agent 用它另起了一轮；
   * promptRequired：没有可插入的轮次，内容未送出；unsupported：Agent 未声明支持插话。
   */
  steer?(prompt: string): Promise<DriverSteeringOutcome>;
  /** 中断当前轮次（保留会话，可再 send）。 */
  interrupt(): Promise<void>;
  /**
   * 可选：此刻确认没有在执行的轮次（ACP 没有在途 prompt；PTY 屏幕回到空输入框）。拿不准返回 false。
   * 结果未知的一轮靠它判断 Agent 是否已经停下。
   */
  isIdle?(): boolean;
  /** Positive native evidence that background work has finished. Missing evidence cannot open an approval. */
  backgroundWorkCleared?(): boolean;
  /** Positive idle or activity evidence, or why the driver cannot tell. */
  quiescence?(): { state: 'idle' | 'busy' | 'unknown'; evidence: string };
  /** Native background work can outlive the submitted main turn. */
  hasBackgroundWork?(): boolean;
  /** 重连/恢复持久会话；受控驱动的新增资源使用本次显式许可。 */
  resume(operation?: OperationPermit): Promise<void>;
  /** Capture the output boundary before submitting a new turn, if recoverable. */
  checkpoint?(): DriverTurnRecovery | undefined | Promise<DriverTurnRecovery | undefined>;
  /** Read-only proof that this submitted turn can survive a daemon restart. Never prepare a new checkpoint. */
  canRecoverTurn?(state: DriverTurnRecovery): Promise<boolean>;
  /** Attach to the original live backend and await this turn without resending its prompt. */
  recover?(state: DriverTurnRecovery, onAttached?: () => Promise<void>): Promise<void>;
  /** Local attachment closed for daemon shutdown; the persistent resource remains live. */
  isDetachedForShutdown?(): boolean;
  /** Already accepted output for the current backend's exit, including its final event emission. Undefined when no exit was observed. */
  drainExitedOutput?(): Promise<void> | undefined;
  /** 停止驱动并清理子进程。discardSession 同时清除持久化状态；unacquiredStart 仅在确认启动未取得后端后释放本地状态。 */
  stop(options?: { discardSession?: boolean; unacquiredStart?: boolean }): Promise<void>;
  /** Authoritative post-stop resource probe. True means this driver's owned
   * execution resource is gone; a resolved stop(), detach, or rejected adoption
   * alone is not proof. Unsupported drivers must omit this or return false. */
  isStopped?(): Promise<boolean>;
  /** True when isStopped() can never become true without a person checking the processes (exit cannot be observed). */
  stopUnverifiable?(): boolean;
  /** 裁决一个挂起的权限请求。返回是否成功兑现。reason 是拒绝时交给 Agent 的原因（如超时），支持的驱动会转告。 */
  resolvePermission?(id: string, approved: boolean, reason?: string): Promise<boolean>;
  /**
   * 可选：由驱动外部（如 CLI 的权限 hook）发起一条待审批请求。驱动把它作为 pending 的 permission_request 事件发出，
   * 之后与 ACP 权限请求一样经 resolvePermission 裁决。没有进行中的轮次时返回 undefined，调用方保留 CLI 原生确认。
   */
  requestPermission?(request: Omit<PermissionRequestData, 'id' | 'status'>): { id: string; decision: Promise<DriverPermissionDecision> } | undefined;
  /** 切换模型（不支持的实现可不实现）。 */
  setModel?(model: string): Promise<void>;
  configureNative?(request: import('./driver-resources.js').NativeConfigurationRequest): Promise<import('./driver-resources.js').NativeConfigurationProof>;
  nativeConfiguration?(): { model?: string; reasoningEffort?: string };
  /** 切换推理强度。 */
  setReasoningEffort?(reasoningEffort: string): Promise<void>;
  /** 设置高危工具风险策略（full-trust 之外的门禁由实现强制执行）。 */
  setRiskPolicy?(policy?: ToolRiskPolicy): void;
  /** 切换权限模式。 */
  setPermissionMode?(mode: PermissionMode): void;
  /**
   * 可选：进程启动后还没收过任何输入，而按当前任务算出的会话固定说明里有启动时没作为系统提示交付的块。
   * 会话往往先于首个任务启动（如飞书新会话），那时还没有任务上下文；Runtime 据此在首轮提交前换一个进程。
   */
  systemPromptOutdated?(): Promise<boolean>;
  /** 可选：受管进程树的根进程号，运行时据此尽力判断这一轮是否还在占用 CPU。拿不到时返回空数组。 */
  processIds?(): number[];
  /**
   * 可选：暴露原始终端流（PTY 形态的 driver 实现，ACP driver 不实现）。
   * 供 Web xterm 终端视图与 /api/terminal WS 代理使用。
   * 每次调用返回一个新的订阅；dispose 后不得再回调。
   */
  createTerminalStream?(): TerminalStream;
  /** Attach only to an existing owned terminal; never launch or submit a task. */
  /** Trusted checkpoint of an idle persistent terminal, bound to its original resource at shutdown. */
  persistentTerminalIdentity?(): unknown;
  attachTerminal?(identity?: unknown): boolean | Promise<boolean>;
  /**
   * 可选：订阅底层日志来源观察（TranscriptSourceObservation 的 driver 侧非密钥元信息）。
   * 驱动只上报不可变的非密钥元信息，不负责写数据库；订阅时重放已有观察，后续原生身份或日志路径确认时再发追加观察。
   * 返回取消订阅回调。
   */
  subscribeTranscriptSource?(listener: (observation: DriverTranscriptSourceObservation) => void): () => void;
  /** Host acknowledgement after the fenced source observation transaction commits. */
  confirmTranscriptSource?(observationId: string): void;
}

export interface TerminalScreen {
  data: string;
  cols: number;
  rows: number;
}

/** 原始终端流：屏幕输出 + 输入注入 + 尺寸调整 */
export interface TerminalStream {
  /** 可选恢复当前屏幕，然后按顺序订阅后续 PTY 输出。 */
  onData(callback: (data: string) => void, onSnapshot?: (screen: TerminalScreen) => void): void;
  /** 向终端注入输入（键盘字节） */
  write(data: string): void | Promise<void>;
  /** 调整终端尺寸 */
  resize(cols: number, rows: number): void | Promise<void>;
  /** 结束订阅（不杀 PTY 进程） */
  dispose(): void;
}

/**
 * 驱动工厂签名（运行时按 agent.protocol 路由到具体工厂）。
 * protocol: 'acp' | 'jsonl' | 'pipe' | 'pty' | 'pty-cli'（pty-cli 使用 Dutydeck PTY 适配层）
 */
export type DriverFactory = ((
  agent: import('./index.js').AgentConfig,
  protocol: string,
  onEvent: (event: NormalizedDriverEvent) => void,
  onExit: (code: number | null) => void,
  sessionId: string,
  context: DriverContext
) => AgentDriver) & { controlledResources?: (protocol: string) => boolean };

/** 驱动能力描述（用于 /api/agents 展示与会话创建时的协议选择） */
export interface DriverDescriptor {
  /** 协议标识 */
  protocol: string;
  /** 该驱动能接入的 agent id 列表（内置发现或配置注入） */
  agentIds(): string[];
  /** 探测某 agent 在本机是否可用（CLI 是否安装等） */
  available(agentId: string): boolean;
  /** 创建驱动实例 */
  create: DriverFactory;
}
