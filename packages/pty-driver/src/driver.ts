import {
  AGENT_IDLE_TIMEOUT,
  AGENT_LOGIN_REQUIRED,
  DriverDetachedError,
  DriverRecoveryError,
  PromptNotWrittenError,
  isBackgroundFollowup,
  RuntimeError,
  errorMessage,
  makeId,
  sameIdleCpuProof,
  sleep,
  warnCaught,
  type DiagnosticLog,
  type AgentConfig,
  type PermissionMode,
  type DriverPermissionDecision,
  type DriverSteeringOutcome,
  type AgentIdleTimeoutData,
  type AgentDriver,
  type DriverIdleCpuProof,
  type DriverTurnRecovery,
  type NormalizedDriverEvent,
  type PermissionRequestData,
  type PromptAssemblyData,
  type DriverSendOptions,
  type SessionPromptBlock,
  type TerminalStream,
} from '@dutydeck/shared';
import type { AdapterSessionContext, CliAdapter, PtyLike } from '@dutydeck/cli-adapters';
import { buildDutydeckRoutingBlock, getCliProfile, StartupNotReadyError } from '@dutydeck/cli-adapters';
import { ProgramStatusFramingStream, processIdentityKey, terminalScreens, PtyBackend, type PersistentSessionBackend, type SessionBackend, type ProcessProbe } from '@dutydeck/session-backends';
import { TerminalSnapshot } from './terminal-snapshot.js';
import { IdleDetector } from './idle-detector.js';
import { IdleCpuProcess } from './idle-cpu-process.js';
import { TurnCpu } from './turn-cpu.js';
import { createTranscriptTailer, type TrackedSteering, type TranscriptEventSource, type TranscriptPosition } from './transcript/index.js';
import { buildSessionMarker, resolveCliSessionId } from './session-id/index.js';
import { realpathSync, statSync } from 'node:fs';
import { claudeDataDir } from '@dutydeck/cli-adapters/paths';
import { createHash, randomUUID } from 'node:crypto';
import { promptContextScriptFile } from '@dutydeck/cli-adapters/claude-terminal';
import type { TerminalLaunchSettings, LaunchSystemPrompt, NativeSessionResolver, PromptHookOutcome, StagedPromptContext, SubmittedPromptContext } from '@dutydeck/cli-adapters';
export { claudeSafePrompt } from '@dutydeck/cli-adapters/claude-terminal';
import { TranscriptSourceTracker, freezeTranscriptSource, verifyLaunchedTranscriptAsync } from './transcript-source.js';
import type { PtyCliDriverOptions, PtyCliDriverTimings } from './driver-options.js';
import {
  DEFAULT_COLS, DEFAULT_ROWS, RAW_TERMINAL_THROTTLE_MS, isTurnOutputLine, maintenancePromptNotWritten, mergedEnv, omitDeliveredSegments,
  planPhaseDenyReason, renderSystemPrompt, screenText, sessionPermissionMode, sha256, terminalSafePrompt, type TurnEcho,
} from './driver-helpers.js';
import { planPromptContext } from './prompt-context.js';
import { beginExpandedSubmissionInput, readSubmissionScreen, type SubmissionScreenHost } from './driver-submission.js';
export type { PtyCliDriverOptions, PtyCliDriverTimings } from './driver-options.js';

/** One send(): its writes, cancellation and what is known about the final Enter. */
interface TurnSubmission {
  cancelError?: Error;
  pending?: Promise<unknown>;
  receiptAbort?: AbortController;
  businessInputStarted?: boolean;
  terminalWriteAttempted?: boolean;
  submitted?: boolean;
  /** Set right before the final Enter leaves this process: from here on the prompt may be running. */
  finalEnterIssued?: boolean;
  /** Typed into the running turn instead of starting one. */
  steering?: true;
  /** Clearing our own draft reads the screen without cursor proof: an open completion menu hides the cursor. */
  discarding?: boolean;
  /** Last check before the final Enter; throwing keeps the prompt provably unsubmitted. */
  beforeFinalEnter?: () => void;
  terminalWrites?: number;
  writeMs?: number;
  checkMs?: number;
}

/** What is typed for one prompt, and the host material its hook attaches. */
interface TurnInput { prompt: string; routingPrefix?: string; context?: string[] }

/**
 * PtyCliDriver = cli-adapters + session-backends + idle-detector + transcript
 * 四路合成 AgentDriver 事件流。
 *
 * 事件来源（三路合并，按发生顺序回调）：
 *  1. transcript tail（claude-code JSONL / codex rollout 等）→ 结构化事件，原样转发
 *  2. 屏幕流（backend.onData → TerminalSnapshot）→ raw_terminal 节流广播，超限明确提示并恢复屏幕
 *  3. idle-detector 屏幕观察 → 一轮结束时发恰好一次 completed
 *
 * 不变量：一轮 send() 恰好发一次 completed（turnActive 闩锁保证，idle 重复触发被吞掉）。
 */
export class PtyCliDriver implements AgentDriver {
  private readonly awaitingAnswer: (() => boolean) | undefined;
  private readonly agent: AgentConfig;
  private readonly adapter: CliAdapter;
  private readonly sessionId: string;
  private readonly optsNativeForkSessionId?: string;
  private readonly emitEvent: (e: NormalizedDriverEvent) => void;
  private readonly exitCallback: (code: number | null) => void;
  private readonly stoppedCallback: (() => void) | undefined;

  private backend: SessionBackend;
  private readonly cwd: string;
  private get profile() { return getCliProfile(this.adapter.id); }
  private readonly claudeSettings?: TerminalLaunchSettings;
  private readonly systemPromptSource?: PtyCliDriverOptions['systemPrompt'];
  private launchArgs(generated: string[]): string[] {
    this.generatedArgs = generated;
    return this.claudeSettings?.args(this.agent.args, generated, this.cwd, this.agent.env) ?? [...this.agent.args, ...generated];
  }
  /** CLI 启动用的权限模式；任务以 deny-all（先出计划的第一阶段）运行时它仍是会话本身的模式。 */
  private readonly spawnPermissionMode: PermissionMode;
  /** 只有能接 hook 的 Claude 家族能装计划阶段守卫。 */
  private readonly planGuardSupported: boolean;
  /** 当前任务以 deny-all 运行：守卫脚本在，写操作被 PreToolUse hook 拦下，工具确认一律拒绝。 */
  private planGuardActive: boolean;

  private started = false;
  /** 最近一次启动时适配器给出的参数（不含 agent.args），原样重启时用。 */
  private generatedArgs: string[] = [];
  /** 由本驱动启动（不是接回）的终端。 */
  private launchedBackend?: SessionBackend;
  private backendAcquisitionPossible = false;
  /** The last terminal probe gave no answer, so a surviving terminal may still belong to this session. */
  private terminalProbeInconclusive = false;
  private stopped = false;
  private stopping?: Promise<void>;
  private wiringGeneration = 0;
  private stoppedPid: number | undefined;
  private readonly processProbe: ProcessProbe | undefined;
  private readonly timings: PtyCliDriverTimings;
  /** Runtime shutdown preserves active/unknown sessions; proven idle sessions
   * may be stopped when their native context can be restored. */
  private detachOnStop = false;
  private detachedForShutdown = false;
  private exitReported = false;
  private exitDrain?: Promise<void>;
  /** 一轮任务进行中：send() 置 true，completed 发出后置 false。 */
  private turnActive = false;
  private interruptPending = false;
  private firstPromptSent = false;
  /** 本驱动全新启动（非续接、非复制）进程后的输入序号；之后有任何输入，序号就对不上了。 */
  private freshLaunchInput?: number;
  /** A new CLI process may need startup preparation even when it resumed an
   * existing conversation and therefore must not receive first-prompt context. */
  private inputPrepared = false;
  /** 本轮是否已收到 CLI 的实质性输出（text/thinking/tool）。
   *  idle 检测在 CLI 启动期（splash 屏静止）会误判为空闲，必须等至少
   *  一条实质事件后才允许 completed。 */
  private turnHasOutput = false;
  /** 判定提示词回显的依据；恢复接管的轮次不知道提示词、原生回执的 CLI 由转录结果把关，均为 undefined。 */
  private turnEcho: TurnEcho | undefined;
  private turnHasTranscriptResult = false;
  private turnInputConfirmed = false;
  private awaitingTranscriptResult = false;
  private transcriptTerminalWaitAt: number | undefined;
  /** 本轮开始时间——用于启动宽限期：CLI 初始化期间 PTY 静止，
   *  idle 检测会误判，宽限期内禁止 completed。 */
  private turnStartedAt = 0;
  private turnDeadlineTimer?: ReturnType<typeof setTimeout>;
  private lastProgressAt = 0;
  private readonly turnCpu = new TurnCpu();
  private readonly activityRecords = new Set<string>();
  private readonly humanWaits = new Set<string>();
  /** CLI 权限 hook 交来、正在等人裁决的请求。 */
  private readonly hookPermissions = new Map<string, (decision: DriverPermissionDecision) => void>();
  /** 只有能把工具确认交给 hook 的 CLI（Claude 家族）才有这两项；其它终端模式 CLI 仍在终端里确认。 */
  requestPermission?: AgentDriver['requestPermission'];
  resolvePermission?: AgentDriver['resolvePermission'];
  setPermissionMode?: AgentDriver['setPermissionMode'];
  private backgroundEvidenceUntil = 0;
  private screenProgress = '';
  /** 屏幕进展最多每 SCREEN_PROGRESS_INTERVAL_MS 计算一次：上次计算的时间和尾沿补算的定时器。 */
  private screenProgressCheckedAt = 0;
  private screenProgressTimer?: NodeJS.Timeout;
  private static readonly SCREEN_PROGRESS_INTERVAL_MS = 200;
  private refreshingScreen = false;
  private static readonly TURN_GRACE_MS = 15_000;
  private graceRetryTimer: ReturnType<typeof setTimeout> | undefined;
  /** 后台子 agent 在飞时最多推迟 completed 这么久（见 holdForBackgroundWork）。
   *  开发机 416 次真实后台 agent 从派发到回报：p90 约 49 分钟、p95 约 64 分钟。 */
  private static readonly BACKGROUND_HOLD_MS = 60 * 60_000;
  private backgroundHoldTimer: ReturnType<typeof setTimeout> | undefined;
  private backgroundHoldExpired = false;
  /** send() 的等待者：send() 必须等本轮 completed（或 driver 退出）才 resolve，
   *  与 AcpxAdapter 的语义对齐（runtime 在 send resolve 后立即判定终态）。 */
  private turnResolve: (() => void) | null = null;
  private turnReject: ((err: Error) => void) | null = null;
  /** Cancels an adapter write which is still awaiting while stop() tears the
   * backend down. The write itself cannot be cancelled, but send() must not
   * remain hung behind an adapter promise after its turn was stopped. */
  private turnWriteReject: ((err: Error) => void) | null = null;
  /** The adapter can await between paste chunks and its final Enter. Every
   * write travels through this identity-bound guard so a detached driver
   * cannot leave a delayed submit key in a surviving tmux pane. */
  private activeSubmission: TurnSubmission | undefined;
  /** A steered message from its first check until native evidence places it: the turn must not complete meanwhile. */
  private steering: AbortController | undefined;
  /** A stopped steered message is being taken out of the composer; the next prompt needs it empty. */
  private withdrawingInput = false;
  private queuedInputTimer: ReturnType<typeof setTimeout> | undefined;
  private queuedInputExpired = false;
  /** Messages steered into this turn: native digest and digest of the prompt the runtime handed over. Also kept on the terminal for recovery. */
  private steeredInputs: Array<{ digest: string; prompt: string }> = [];
  /** This turn was taken over from an earlier daemon. */
  private recoveredTurn = false;
  /** 只有原生记录能证明插话去向的适配器才有。 */
  steer?: AgentDriver['steer'];
  /** 这个进程的提交钩子出过错：之后的消息都改为全部键入。 */
  private promptContextFailed = false;
  /** 接回的轮次在重启前没来得及确认材料送到：核对完之前这一轮不能结束。 */
  private verifyingContext: { submitted: SubmittedPromptContext; controller: AbortController; outcome?: Promise<PromptHookOutcome> } | undefined;
  /** Maintenance is deliberately not a business turn. Its object identity is
   * the ownership fence across async flushes, cancellation and reconnects. */
  private maintenanceActive: {
    generation: number;
    backend: SessionBackend;
    wiringGeneration: number;
    controller: AbortController;
    cancelRequested: boolean;
    timedOut: boolean;
    sent: boolean;
    terminalWriteAttempted: boolean;
    composerWritten: boolean;
    submitted: boolean;
    terminalInterrupt?: Promise<void>;
    terminalWriteConflict?: boolean;
    cancelError?: Error;
    pending?: Promise<unknown>;
    writesSettled?: boolean;
  } | undefined;
  private maintenanceUnknownRecovery: NonNullable<PtyCliDriver['maintenanceActive']> | undefined;
  private get maintenanceUnknown(): boolean { return this.maintenanceUnknownRecovery !== undefined; }
  private maintenanceExitResolve: (() => void) | undefined;
  private readonly maintenanceExit = new Promise<false>(resolve => { this.maintenanceExitResolve = () => resolve(false); });
  private maintenanceGeneration = 0;
  private static readonly STEERING_ANSWER_MS = 25_000;
  /** A message already in Claude's own queue needs no longer wait than this; the chat holds later messages back meanwhile. */
  private static readonly STEERING_QUEUED_MS = 8_000;
  /** Claude 在输入框重绘途中会短暂读不到完整输入框，一个字都没写之前可以重试这么久。 */
  private static readonly STEERING_COMPOSER_MS = 3_000;
  /** After a failed write: how long a native record of the message may take to reach the disk. */
  private static readonly STEERING_RECEIPT_MS = 2_000;
  /** Claude dequeues within milliseconds of a turn's end; a message still queued this long after the turn went idle will not run. */
  private static readonly QUEUED_INPUT_HOLD_MS = 5_000;
  private static readonly HANDED_BACK_MS = 1_000;
  private static readonly MAINTENANCE_TIMEOUT_MS = 5 * 60_000;
  private static readonly MAINTENANCE_IDLE_GRACE_MS = 15_000;
  /** Cancellation invalidates the turn stamp after any in-flight metadata
   * operation, so a late control reply cannot make that turn recoverable again. */
  private submissionMetadata: Promise<void> = Promise.resolve();
  /** A checkpoint is prepared before writeInput. It becomes recoverable only
   * after the successful submission has been stamped on the owned tmux pane. */
  private preparedTurnId: string | undefined;
  /** A recovered screen can contain an old end-turn marker (notably while
   * Claude background agents continue). Do not settle it until the restored
   * transcript proves this turn advanced beyond its durable cursor. */
  private awaitingRecoveryTranscript = false;
  /** A rejected recovery has never attached this backend. stop() may be
   * called by runtime cleanup afterwards, but it must not destroy a pane we
   * explicitly refused to adopt. */
  private recoveryRejected = false;

  private idleDetector: IdleDetector | undefined;
  private snapshot: TerminalSnapshot | undefined;
  private transcript: TranscriptEventSource | undefined;
  private rawTerminalTimer: ReturnType<typeof setTimeout> | undefined;
  private programStatusDrainTimer: ReturnType<typeof setTimeout> | undefined;
  private programStatusNativeTerminalSeen: number | undefined;
  private programStatusBusyWatermark: TranscriptPosition | undefined;
  private programStatusRecoveryTimer: ReturnType<typeof setTimeout> | undefined;
  private renderedCompletionTimer: ReturnType<typeof setTimeout> | undefined;
  private lastRawTerminalText = '';
  /** 最近一次 PTY 输出的时间，经 submissionBackend 交给适配器判断屏幕是否静止。 */
  private lastOutputAt = 0;
  private screenRevision = 0;
  /** createTerminalStream 订阅者集合，driver 级持有，rewire 后继续生效。 */
  private readonly terminalSubscribers = new Set<(data: string) => void>();
  /** Session Insight 来源观察（design §3.1）。Driver 级持有：reattach/rewire
   *  不重建；只有真正 spawn/respawn 追加 launch。 */
  private readonly transcriptSources: TranscriptSourceTracker;
  private transcriptVerification?: { observationId: string; controller: AbortController; pending?: Promise<void> };
  /** 当前后端里 CLI 进程的进程号，按后端实例缓存：tmux 每问一次都要同步起一个 tmux 子进程。 */
  private backendPid: { backend: SessionBackend; pid: number } | undefined;

  private lastArgs: string[] = [];
  /** spawn 用的环境。start() 时算好；但 daemon 重启形态下 driver 从没 start()
   *  就直接 resume()，那条路径必须自己算——否则 respawn 出来的 CLI 环境全空
   *  （PATH 都没有），起不来。用 spawnEnv() 惰性取，不要直接读这个字段。 */
  private lastSpawnEnv: Record<string, string> | undefined;
  /** CLI 原生 session id：调用方注入的、或 resume 时从 CLI 落盘记录反查到的。
   *  一旦确定就缓存——反查要扫目录，同一会话不该反复付这个钱。 */
  private cliSessionId: string | undefined;
  private claudeResumeSource?: PtyCliDriverOptions['claudeResumeSource'];
  private readonly imported?: PtyCliDriverOptions['imported'];
  private claudeSourceConfirmed = true;
  private claudeNativeSelectionVerified = false;
  private idleRetirementArmed = false;
  private idleCpuProcess?: IdleCpuProcess;
  private idleCpuIdentity?: string;
  private idleCpuRoot?: ReturnType<ProcessProbe['identify']>;
  private idleCpuFence?: DriverIdleCpuProof;
  private inputRevision = 0;
  private terminalWrites = 0;
  private rawWriteBarrier: { outputRevision: number } | undefined;
  private lastInputAt = Date.now();
  private sampleClaudeNativeSession?: (forceDiscovery?: boolean) => import('@dutydeck/cli-adapters/claude-terminal').ClaudeNativeSession | undefined;
  private readonly log?: DiagnosticLog;

  constructor(opts: PtyCliDriverOptions) {
    this.log = opts.log;
    this.awaitingAnswer = opts.awaitingAnswer;
    this.processProbe = opts.processProbe;
    this.timings = opts.timings ?? {};
    this.transcriptSources = new TranscriptSourceTracker(this.timings.nativeObservationRetryMs);
    this.agent = opts.agent;
    this.adapter = opts.adapter;
    this.sessionId = opts.sessionId;
    this.emitEvent = event => {
      // 轮次结束时还没裁决的 hook 请求一并拒绝：等它的 hook 进程已随这一轮结束，不能留着被迟到的批准放行。
      if (event.type === 'completed' || (event.type === 'status' && event.data?.state === 'turn_timeout')) this.rejectHookPermissions('本轮任务已结束，这次操作没有执行。');
      opts.onEvent(event);
    };
    this.exitCallback = opts.onExit;
    this.stoppedCallback = opts.onStopped;
    this.backend = opts.backend ?? new PtyBackend();
    this.cwd = opts.agent.cwd ?? process.cwd();
    this.claudeSettings = this.profile?.extensions?.settings?.(this.sessionId);
    this.systemPromptSource = opts.systemPrompt;
    this.planGuardSupported = !!this.profile?.extensions?.permissions;
    this.planGuardActive = opts.agent.permissionMode === 'deny-all';
    this.spawnPermissionMode = this.planGuardActive ? sessionPermissionMode(opts.agent.env) : opts.agent.permissionMode;
    // 守卫脚本跟着任务走：上一个驱动留下的（daemon 在计划阶段之后重启）也按本次任务的模式改正。
    if (this.planGuardSupported) this.claudeSettings?.setPlanGuard(this.planGuardActive);
    this.imported = opts.imported;
    this.cliSessionId = opts.cliSessionId ?? opts.imported?.nativeSessionId;
    this.claudeResumeSource = this.profile?.extensions?.nativeSession ? opts.claudeResumeSource : undefined;
    this.optsNativeForkSessionId = opts.nativeForkSessionId;
    if (this.adapter.capabilities.midTurnInput) this.steer = prompt => this.steerTurn(prompt);
    if (this.planGuardSupported) {
      this.requestPermission = request => this.requestHookPermission(request);
      this.resolvePermission = async (id, approved, reason) => this.resolveHookPermission(id, approved, reason);
      this.setPermissionMode = mode => this.switchTaskPermission(mode);
    }
  }

  /** 把 hook 交来的权限请求作为 pending 的 permission_request 发出；只在本轮进行中受理。 */
  private requestHookPermission(request: Omit<PermissionRequestData, 'id' | 'status'>) {
    if (this.stopped || !this.turnActive) return undefined;
    const id = makeId('hook');
    if (this.planGuardActive) return { id, decision: Promise.resolve<DriverPermissionDecision>({ approved: false, reason: planPhaseDenyReason }) };
    const decision = new Promise<DriverPermissionDecision>(resolve => this.hookPermissions.set(id, resolve));
    const event: NormalizedDriverEvent = { type: 'permission_request', data: { ...request, id, status: 'pending' } };
    this.noteTurnProgress(event);
    this.emitEvent(event);
    return { id, decision };
  }

  private resolveHookPermission(id: string, approved: boolean, reason?: string) {
    if (!this.stopped) this.noteInput();
    const resolve = this.hookPermissions.get(id);
    if (!resolve) return false;
    this.hookPermissions.delete(id);
    if (this.humanWaits.delete(id)) this.lastProgressAt = Date.now();
    resolve({ approved, ...(!approved && reason ? { reason } : {}) });
    // A settled real hook disproves its OSC permission wait even when the
    // CLI's next working edge was lost. This releases evidence, not the turn.
    if (this.hookPermissions.size === 0 && this.idleDetector?.programStatusBlock()?.kind === 'permission') {
      this.idleDetector.fallbackProgramStatus('permission hook adjudicated; retiring stale OSC permission wait');
    }
    return true;
  }

  private rejectHookPermissions(reason: string) {
    for (const id of [...this.hookPermissions.keys()]) this.resolveHookPermission(id, false, reason);
  }

  /**
   * 任务级权限切换只支持一种：在会话本身的模式和 deny-all（先出计划的第一阶段）之间来回。
   * deny-all 不重启 CLI，靠写入守卫脚本生效；守卫上线前启动的终端没装这个 hook，拒绝切换。
   */
  private switchTaskPermission(mode: PermissionMode): void {
    if (mode === 'deny-all') {
      this.assertPlanGuardWired();
      this.claudeSettings?.setPlanGuard(true);
      this.planGuardActive = true;
      return;
    }
    if (mode !== this.spawnPermissionMode) throw new RuntimeError('TASK_OPTIONS_UNSUPPORTED', `PTY Agent ${this.agent.id} cannot switch to ${mode} while running`, 422);
    this.claudeSettings?.setPlanGuard(false);
    this.planGuardActive = false;
  }

  private assertPlanGuardWired(failureBlockRequired = this.claudeSettings?.launchGuardWiring()?.failureBlock ?? false) {
    if (!this.started || this.claudeSettings?.launchGuardWiring()?.planGuard) return;
    if (failureBlockRequired) throw new RuntimeError('PLAN_GUARD_UNAVAILABLE', '这个终端会话的计划守卫缺少 onFailure:"block"。请开新会话（飞书里发 /new）再用先出计划。', 409);
    throw new RuntimeError('PLAN_GUARD_UNAVAILABLE', '这个终端会话启动时还没有计划阶段拦截，没法保证计划阶段不改文件。请开新会话（飞书里发 /new）后再用先出计划。', 409);
  }

  private secretGuardRequired(): boolean {
    return this.profile?.extensions?.permissions?.secretGuardActive({
      root: this.cwd, sessionId: this.agent.env.dutydeck_session_id ?? this.sessionId,
    }) ?? false;
  }

  /** 受保护轮次只核对真实启动时记录的设置与能力，不重新探测可能已经升级的磁盘 CLI。 */
  private assertGuardWiring(secretActive: boolean): void {
    const launch = this.claudeSettings?.launchGuardWiring();
    const failureBlockRequired = launch?.failureBlock ?? false;
    if (this.planGuardActive) this.assertPlanGuardWired(failureBlockRequired);
    if (secretActive && (!this.started || !launch?.secretGuard)) {
      throw new PromptNotWrittenError(failureBlockRequired
        ? '当前终端的凭据守卫缺少 onFailure:"block"，无法在守卫失败时保证阻断。请重开会话后再发，本轮消息尚未写入。'
        : '当前终端没有完整的凭据守卫接线。请重开会话后再发，本轮消息尚未写入。');
    }
  }

  /** resume 会拆掉接线（截止计时、原生回执、转录跟踪）：轮次或提交进行中时拒绝，交给运行时等本轮结束。 */
  private assertNoActiveTurn() {
    if (this.turnActive || this.activeSubmission || this.maintenanceActive || this.maintenanceUnknown) {
      throw new RuntimeError('TURN_IN_PROGRESS', 'Wait for the current response before resuming this session', 409);
    }
  }

  private assertPermissionModeSupported() {
    if (this.planGuardActive && !this.planGuardSupported) throw new Error(`PTY Agent ${this.agent.id} does not support permission mode deny-all`);
    const mode = this.spawnPermissionMode;
    // approve-reads 由权限 hook 在服务端放行读取与搜索，只有能接 hook 的 CLI 支持。
    if (mode !== 'ask' && mode !== 'full-trust' && !(mode === 'approve-reads' && this.requestPermission)) {
      throw new Error(`PTY Agent ${this.agent.id} does not support permission mode ${mode}; use ask or full-trust`);
    }
  }

  /** 导入的会话每次重新启动客户端前：原终端必须已退出，原会话记录必须还在。接回自己的终端不经过这里。 */
  private async assertImportedLaunch(imported: NonNullable<PtyCliDriverOptions['imported']>): Promise<void> {
    // 会话可能已在终端里切换过，占用检查要针对这次实际续接的那个。
    const nativeSessionId = this.resumableNativeSession();
    if (!nativeSessionId) {
      throw new RuntimeError('NATIVE_SESSION_MISSING', '导入的原会话记录已不存在，或已无法确认，没有启动 Agent，以免丢掉之前的上下文。', 409);
    }
    await imported.beforeLaunch(nativeSessionId);
  }

  canDiscardUnacquiredStart(): boolean { return !this.backendAcquisitionPossible && !this.terminalProbeInconclusive; }

  private async canAttach(backend: PersistentSessionBackend, purpose: 'start' | 'resume', check?: () => void): Promise<boolean> {
    this.terminalProbeInconclusive = true;
    const attachable = await backend.canAttach(purpose, check);
    this.terminalProbeInconclusive = false;
    return attachable;
  }

  async start(): Promise<void> {
    if (this.stopped) throw new Error('Driver stopped');
    if (this.started) return;
    const startingBackend = this.backend, generation = this.wiringGeneration;
    const check = () => { if (this.superseded(startingBackend, generation)) throw new Error('PTY startup cancelled by lifecycle change'); };
    this.assertPermissionModeSupported();

    // Runtime reconnects a persisted Dutydeck session by constructing a fresh
    // driver and calling start(), not resume(). A production-injected tmux
    // backend therefore has to attach here when its owned pane survived the
    // daemon, otherwise spawn() would collide with the live session.
    const persistent = this.persistentBackend();
    if (persistent && await this.canAttach(persistent, 'start', check)) {
      await this.reattach(persistent, false);
      await this.markReattached();
      return;
    }
    if (this.imported) {
      await this.assertImportedLaunch(this.imported);
      check();
    }
    const nativeSessionId = persistent || this.imported ? this.resumableNativeSession() : undefined;
    if (persistent && this.claudeResumeSource && !nativeSessionId && !this.canStartEmptyClaudeSession()) {
      throw new DriverRecoveryError('The current Claude session has no verified resumable conversation; refusing to resume an older context');
    }
    if (persistent && !nativeSessionId && this.hasPinnedNativeSession()) {
      throw new DriverRecoveryError('Pinned Claude session exists without a verified session marker; refusing to reuse its id for a fresh launch');
    }
    await this.prepareLaunch();
    check();
    const resumeFragment = nativeSessionId && this.adapter.buildResumeCommand?.(nativeSessionId);
    if (nativeSessionId && resumeFragment) {
      this.cliSessionId = nativeSessionId;
      const systemPrompt = await this.prepareSystemPrompt(true);
      check();
      this.lastArgs = this.launchArgs([...this.buildResumeArgs(nativeSessionId, resumeFragment), ...systemPrompt?.args ?? []]);
      const spawnEnv = this.spawnEnv();
      await this.spawnBackend(this.backend, spawnEnv);
      this.claudeSettings?.recordLaunch(this.lastArgs, this.cwd, this.adapter.guardFailureBlock?.() ?? false, systemPrompt?.blocks);
      check();
      this.recordTranscriptLaunch(spawnEnv);
      (await this.wire(this.backend));
      (await this.markResumed());
      return;
    }

    const systemPrompt = await this.prepareSystemPrompt(Boolean(this.optsNativeForkSessionId));
    check();
    this.lastArgs = this.launchArgs([...this.adapter.buildArgs({
      sessionId: this.sessionId,
      command: this.agent.command,
      ...(this.optsNativeForkSessionId ? { nativeForkSessionId: this.optsNativeForkSessionId } : {}),
      cwd: this.agent.cwd,
      model: this.agent.model,
      codexProfile: this.agent.codexProfile,
      reasoningEffort: this.agent.reasoningEffort,
      permissionMode: this.spawnPermissionMode,
      env: this.agent.env,
      ...(this.planGuardSupported ? { planGuardCommand: this.claudeSettings?.planGuardCommand(), promptContextCommands: this.claudeSettings?.promptContextCommands() } : {}),
    }), ...systemPrompt?.args ?? []]);
    this.started = true;
    const spawnEnv = this.spawnEnv();
    try {
      await this.spawnBackend(this.backend, spawnEnv);
    } catch (error) {
      this.started = false;
      throw error;
    }
    this.claudeSettings?.recordLaunch(this.lastArgs, this.cwd, this.adapter.guardFailureBlock?.() ?? false, systemPrompt?.blocks);
    check();
    this.recordTranscriptLaunch(spawnEnv);
    (await this.wire(this.backend));
    if (!this.optsNativeForkSessionId) this.freshLaunchInput = this.inputRevision;
  }

  /**
   * 进程全新启动后还没收过任何输入（对话为空），而现在算出的会话固定说明里有启动时没交付的块。
   * 会话常在首个任务登记之前启动，那时宿主拿不到任务上下文，只交付了与任务无关的部分。
   */
  async systemPromptOutdated(): Promise<boolean> {
    const delivered = this.claudeSettings?.launchGuardWiring()?.systemPrompt;
    if (this.stopped || this.firstPromptSent || this.freshLaunchInput !== this.inputRevision || !delivered || !this.systemPromptSource) return false;
    try {
      const missing = (await this.systemPromptSource() ?? []).filter(block => !delivered.some(entry => entry.digest === block.digest));
      if (!missing.length || this.freshLaunchInput !== this.inputRevision) return false;
      this.log?.info?.({ sessionId: this.sessionId, adapter: this.adapter.id, missing: missing.map(({ kind, content }) => ({ kind, chars: content.length })) },
        '启动时的系统提示缺少本轮固定说明，首轮提交前重新启动进程');
      return true;
    } catch (error) {
      this.warnCaught('systemPromptOutdated', error);
      return false;
    }
  }

  /**
   * Freeze the transcript data root at a REAL spawn/respawn boundary, from
   * the exact final env handed to the child (same object passed to
   * backend.spawn). Never called on constructor/attach/resume/reattach: a new
   * driver's current env says nothing about an adopted old process. Emission
   * failures are diagnostic only and never break the launch.
   */
  private recordTranscriptLaunch(env: Record<string, string>): void {
    try {
      const binding = freezeTranscriptSource(this.adapter.id, env);
      if (!binding) return;
      const launch = this.transcriptSources.recordLaunch(binding, this.cwd);
      this.transcriptVerification?.controller.abort();
      this.transcriptVerification = { observationId: launch.observationId, controller: new AbortController() };
      // A resumed CLI already has its transcript on disk; verify immediately.
      // A fresh launch verifies again once prompt #1 is persisted (see the
      // post-flush check in wire()'s idle path).
      void this.verifyTranscriptLaunch(launch.observationId, binding.client, binding.dataRoot);
    } catch {
      // Insight collection must never interrupt a task.
    }
  }

  /** Append content-verified native identity for the current launch. Reading
   *  files here never throws into the driver. */
  private async verifyTranscriptLaunch(
    launchObservationId: string,
    client: import('@dutydeck/shared').InsightClient,
    dataRoot: string,
  ): Promise<void> {
    const work = this.transcriptVerification;
    if (!work || work.observationId !== launchObservationId || work.controller.signal.aborted || this.stopped) return;
    if (work.pending) {
      await work.pending;
      // Prompt #1 can land after this scan passed its file. Re-check after
      // its finally cleared pending, including requests at the settlement edge.
      if (this.transcriptSources.pendingLaunches().some(launch => launch.observationId === launchObservationId)) {
        await this.verifyTranscriptLaunch(launchObservationId, client, dataRoot);
      }
      return;
    }
    work.pending = verifyLaunchedTranscriptAsync(client, dataRoot, {
      sessionId: this.sessionId, cwd: this.cwd,
    }, work.controller.signal).then(verified => {
      if (this.stopped || work.controller.signal.aborted || this.transcriptVerification !== work) return;
      if (verified) this.transcriptSources.recordIdentity(launchObservationId, verified);
    }).catch(() => {
      // Best-effort content verification; an unreadable tree stays unverified.
    }).finally(() => { work.pending = undefined; });
    await work.pending;
  }

  /** Re-check the current launch after a transcript flush — by then prompt
   *  #1 (with the marker) is persisted for a fresh spawn. */
  private async verifyPendingTranscriptLaunches(): Promise<void> {
    for (const pending of this.transcriptSources.pendingLaunches()) {
      await this.verifyTranscriptLaunch(pending.observationId, pending.client, pending.dataRoot);
    }
  }

  /** 首轮拼在提示前的路由块；空串表示没有。 */
  private routingBlock(): string {
    return this.adapter.injectSessionContext
      ? this.adapter.injectSessionContext(this.sessionContext()) ?? ''
      : buildDutydeckRoutingBlock(this.sessionContext().locale, this.agent.env);
  }

  /**
   * 本次启动作为系统提示交付的会话固定说明：路由块加宿主给的固定块，写进会话私有目录，由适配器给出启动参数。
   * 适配器或 CLI 版本不支持、宿主没给或任何一步出错时返回 undefined，进程照旧启动，所有内容照旧键入。
   */
  private async prepareSystemPrompt(continued: boolean): Promise<{ args: string[]; blocks: LaunchSystemPrompt } | undefined> {
    const settings = this.claudeSettings;
    const args = settings && this.systemPromptSource ? this.adapter.systemPromptArgs?.(continued) : undefined;
    if (!settings || !args) return undefined;
    try {
      const routing = this.routingBlock();
      const blocks: SessionPromptBlock[] = [
        ...(routing ? [{ kind: 'dutydeck_routing', digest: sha256(routing), content: routing }] : []),
        ...(await this.systemPromptSource!() ?? []),
      ];
      if (!blocks.length) return undefined;
      const delivered = blocks.map(({ kind, digest, content }) => ({ kind, digest, chars: content.length }));
      const file = settings.writeSystemPrompt(renderSystemPrompt(blocks));
      this.log?.info?.({ sessionId: this.sessionId, adapter: this.adapter.id, continued, blocks: delivered.map(({ kind, chars }) => ({ kind, chars })) },
        '会话固定说明作为系统提示交付');
      return { args: args(file), blocks: delivered };
    } catch (error) {
      this.warnCaught('prepareSystemPrompt', error);
      return undefined;
    }
  }

  /** buildArgs 之前的异步准备（如 Kimi 探测 `--auto`），用即将启动 CLI 的同一份清洗后环境；不阻塞事件循环。 */
  private async prepareLaunch(): Promise<void> {
    this.noteInput();
    await this.adapter.prepareLaunch?.(this.sessionContext(), this.spawnEnv());
  }

  /** spawn 环境，首次调用时算好并缓存。resume-without-start 也走这里。 */
  private warnCaught(location: string, error: unknown) {
    warnCaught(this.log, 'PtyCliDriver', location, this.sessionId, error);
  }

  private spawnEnv(): Record<string, string> {
    return (this.lastSpawnEnv ??= mergedEnv(this.profile?.extensions?.spawnEnv?.(this.agent.env) ?? this.agent.env));
  }

  async send(prompt: string, options?: DriverSendOptions): Promise<void> {
    this.noteInput();
    if (this.stopped) throw new Error('PtyCliDriver: send() called after stop()');
    if (this.maintenanceActive) throw new PromptNotWrittenError(maintenancePromptNotWritten);
    if (this.maintenanceUnknown) await this.recoverUnknownMaintenance();
    if (this.maintenanceActive || this.maintenanceUnknown) {
      throw new PromptNotWrittenError(maintenancePromptNotWritten);
    }
    if (!this.started) await this.start();
    if (this.maintenanceActive || this.maintenanceUnknown) {
      throw new PromptNotWrittenError(maintenancePromptNotWritten);
    }
    if (this.stopped) throw new Error('Driver stopped');
    const secretActive = this.secretGuardRequired();
    if (this.planGuardActive || secretActive) this.assertGuardWiring(secretActive);

    // 进程启动时已作为系统提示交付、内容没变的固定块不再键入；回执和记录都以实际键入的文本为准。
    const delivered = this.claudeSettings?.launchGuardWiring()?.systemPrompt;
    const typed = omitDeliveredSegments(prompt, options?.segments, delivered);
    const isFirstPrompt = !this.firstPromptSent;
    // 首轮 prompt 前注入路由块：适配器有定制 injectSessionContext 时优先使用，
    // 否则用默认 DUTYDECK_SHELL_HINTS 块——教 CLI 自己正跑在无人值守桥接会话里。
    // 启动时已交付同样内容的路由块只留会话指纹。
    let routing = isFirstPrompt ? this.routingBlock() : '';
    if (routing && delivered?.some(entry => entry.digest === sha256(routing))) {
      typed.omitted.unshift({ kind: 'dutydeck_routing', chars: routing.length, sha256: sha256(routing) });
      routing = '';
    }
    const clean = (text: string, original: string) => {
      const safe = terminalSafePrompt(text);
      return this.profile?.extensions?.cleanPrompt?.(safe, original) ?? safe;
    };
    const compose = (body: string, block: string): TurnInput => {
      const prompt = clean(body, body);
      if (!isFirstPrompt) return { prompt };
      // 会话指纹：CLI 会把提交的 prompt 文本落盘（claude jsonl / codex
      // history.jsonl / grok prompt_history.jsonl / opencode part 表），
      // 这个标记因此成为「dutydeck 会话 ↔ CLI 原生 session id」的反查锚点。
      // 必须在首轮就注入，resume 时才有东西可查。见 session-id/marker.ts。
      const marker = buildSessionMarker(this.sessionId);
      const routingPrefix = clean(`${block ? `${block.replace(/\n$/, '')}\n${marker}` : marker}\n`, '');
      return { prompt: `${routingPrefix}${prompt}`, routingPrefix };
    };
    // 全部内容都键入的写法：没有提交钩子的旧进程、其他 CLI，以及钩子出错后的重发都用它。
    const complete = compose(typed.text, routing);
    const withContext = (): TurnInput | undefined => {
      const plan = typed.segments && planPromptContext([...(routing ? [{ text: `${routing}\n\n` }] : []), ...typed.segments], text => clean(text, ''));
      return plan && { ...compose(plan.body, ''), context: plan.parts };
    };
    let rejectWrite!: (error: Error) => void;
    const writeCancelled = new Promise<never>((_, reject) => {
      this.turnWriteReject = rejectWrite = reject;
    });
    const submission: TurnSubmission = {};
    this.activeSubmission = submission;
    let inputBackend = this.backend, generation = this.wiringGeneration;
    const check = () => {
      if (submission.cancelError) throw submission.cancelError;
      if (this.stopped || this.activeSubmission !== submission || this.backend !== inputBackend || this.wiringGeneration !== generation) throw new Error('PTY submission cancelled by lifecycle change');
    };
    let completion: Promise<void> | undefined;
    let rejectTurn: ((error: Error) => void) | undefined;
    let receiptPending = false;
    let receiptTimer: ReturnType<typeof setTimeout> | undefined;
    let staged: StagedPromptContext | undefined;
    try {
      // Startup confirmation is outside a turn: a static confirmation menu
      // must never be mistaken for an idle, completed agent response.
      if (!this.inputPrepared) {
        if (this.adapter.prepareInput) {
          await this.prepareStartup(submission, writeCancelled);
          inputBackend = this.backend; generation = this.wiringGeneration;
        }
        check();
        this.inputPrepared = true;
      }
      check();
      if (this.processProbe && this.profile?.extensions?.nativeSession) {
        await Promise.race([this.transcript?.flush(), writeCancelled]);
        check();
      }
      this.turnActive = true;
      this.interruptPending = false;
      this.turnHasOutput = false;
      // 原生回执的 CLI 完成前必须等到转录结果，回显不会让它提前完成。
      this.turnEcho = this.adapter.capabilities.nativeInputReceipt ? undefined
        : { seen: new Set(this.snapshot?.viewportText().split('\n').map(screenText)), prompt: screenText(complete.prompt) };
      this.clearGraceRetry();
      this.turnHasTranscriptResult = false;
      this.turnInputConfirmed = false;
      this.awaitingTranscriptResult = false;
      this.transcriptTerminalWaitAt = undefined;
      this.turnStartedAt = Date.now();
      this.startTurnDeadline();
      this.awaitingRecoveryTranscript = false;
      this.clearRenderedCompletion();
      this.clearProgramStatusDrain();
      this.clearQueuedInputHold();
      this.steeredInputs = []; this.recoveredTurn = false;
      this.clearBackgroundHold();
      this.transcript?.resetBackgroundWork?.();
      // An earlier turn's unreported error must not fail this one.
      this.transcript?.takeTurnError?.();
      this.idleDetector?.reset();
      this.idleDetector?.beginProgramStatusTurn();
      completion = new Promise<void>((resolve, reject) => {
        this.turnResolve = resolve;
        this.turnReject = rejectTurn = reject;
      });
      // send() normally returns this promise after writeInput settles. If the
      // write itself rejects first, though, send() throws that write error and
      // no caller can yet hold `completion`; consume that parallel rejection so
      // it never becomes an unhandled process-level rejection.
      // best-effort: observe rejection while the turn owns the completion result.
      void completion.catch(() => {});
      let contextUnavailable = false, retyped = false;
      for (;;) {
        // Nothing to wait for on processes without the hook: they start typing at once, as before.
        const usable = !contextUnavailable && typed.segments ? this.promptContextReady() : false;
        const contextual = (typeof usable === 'boolean' ? usable : await Promise.race([usable, writeCancelled])) ? withContext() : undefined;
        check();
        staged = contextual && this.stagePromptContext(contextual.prompt, contextual.context!);
        const input = staged ? contextual! : complete;
        const finalPrompt = input.prompt;
        let receipt: Promise<void> | undefined;
        let hooks: Promise<PromptHookOutcome> | undefined;
        let inputsBefore: number | undefined;
        if (this.adapter.capabilities.nativeInputReceipt) {
          const transcript = this.transcript;
          if (!transcript?.waitForInput) throw new DriverRecoveryError('Native input receipt is unavailable; original process preserved');
          await Promise.race([transcript.flush(), writeCancelled]);
          check();
          inputsBefore = transcript.submittedInputs?.();
          submission.receiptAbort = new AbortController();
          receipt = transcript.waitForInput(finalPrompt, submission.receiptAbort.signal);
          hooks = transcript.waitForPromptHooks?.({ prompt: finalPrompt, context: staged ? input.context! : [] }, submission.receiptAbort.signal);
          // best-effort: observe rejection before a caller starts waiting for the receipt.
          void receipt.catch(() => {}); void hooks?.catch(() => {});
        }
        // Register the completion waiter before writeInput: an in-memory/mock
        // backend may synchronously emit a completion marker from write().
        submission.businessInputStarted = true;
        submission.beforeFinalEnter = staged && (() => {
          if (!staged!.intact()) {
            contextUnavailable = true;
            throw new DriverRecoveryError('随消息附带的材料文件对不上，提交前已停下', 'DRIVER_INPUT_UNCONFIRMED');
          }
          // 记不下来只影响重启后的核对，不拦消息。
          try { if (this.preparedTurnId) staged!.submitted(this.preparedTurnId); } catch (error) { this.warnCaught('submit.contextRecord', error); }
        });
        submission.terminalWrites = submission.writeMs = submission.checkMs = 0;
        const writeStartedAt = Date.now();
        try {
          await Promise.race([this.adapter.writeInput(this.submissionBackend(submission), finalPrompt), writeCancelled]);
          await Promise.race([submission.pending, writeCancelled]);
        } catch (error) {
          check();
          // 最后一次 Enter 没有发出，消息就没有执行：清掉自己的草稿重写一次；认不准或清不掉时仍按结果未知处理。
          if (!submission.terminalWriteAttempted || submission.finalEnterIssued || !(error instanceof DriverRecoveryError)
            || !await Promise.race([this.discardOwnDraft(submission, finalPrompt, inputsBefore), writeCancelled])) throw error;
          check();
          this.log?.warn({ sessionId: this.sessionId, adapter: this.adapter.id, bytes: Buffer.byteLength(finalPrompt, 'utf8'), writes: submission.terminalWrites, retry: !retyped, reason: error.message },
            '终端提示词没有写完，已清空输入框，消息没有提交');
          submission.receiptAbort?.abort(new Error('Prompt was not submitted'));
          staged?.release(); staged = undefined;
          if (retyped) throw new PromptNotWrittenError('消息两次都没能完整写进 Claude 的输入框，已清空，Claude 没有收到。可以直接重发；一直这样请发 /new 开新会话。');
          retyped = true;
          continue;
        }
        submission.submitted = true;
        check();
        const durationMs = Date.now() - writeStartedAt, writeMs = submission.writeMs, checkMs = submission.checkMs;
        const contextText = staged ? input.context!.join('\n') : undefined;
        this.log?.info?.({
          sessionId: this.sessionId, adapter: this.adapter.id, bytes: Buffer.byteLength(finalPrompt, 'utf8'), lines: finalPrompt.split('\n').length,
          writes: submission.terminalWrites, durationMs, waitMs: Math.max(0, durationMs - writeMs - checkMs), checkMs, writeMs,
          ...(contextText === undefined ? {} : { contextBytes: Buffer.byteLength(contextText, 'utf8'), contextParts: input.context!.length }),
          ...(retyped || contextUnavailable ? { retyped: true } : {}),
          ...(typed.omitted.length ? { systemPromptBlocks: typed.omitted.length, systemPromptChars: typed.omitted.reduce((sum, block) => sum + block.chars, 0) } : {}),
        }, '终端提示词已写入');
        if (input.routingPrefix !== undefined) this.recordPrompt(input.routingPrefix, 'pty_routing');
        this.recordPrompt(finalPrompt, 'pty_input', typed.omitted, contextText === undefined ? undefined
          : { parts: input.context!.length, chars: contextText.length, sha256: sha256(contextText) });
        if (!receipt) break;
        receiptPending = true;
        this.emitEvent({ type: 'status', data: { state: 'input_receipt', phase: 'pending' } });
        receiptTimer = setTimeout(() => {
          if (this.activeSubmission !== submission) return;
          // 没登录的 Claude 不写用户记录、只在屏幕上回一句 Not logged in，原因码改成 AGENT_LOGIN_REQUIRED，运行时据此标记 Agent 不可用。
          const loggedOut = this.adapter.screenLoginRequiredPattern?.test(this.snapshot?.viewportText() ?? '');
          const reviewMessage = this.profile?.extensions?.heldInputMessage?.(this.snapshot?.viewportText() ?? '');
          if (loggedOut) this.emitEvent({ type: 'error', data: { message: 'Agent 未登录，没有处理这条消息', code: AGENT_LOGIN_REQUIRED, retryable: false } });
          const message = reviewMessage ?? 'Native input receipt was not observed within 90 seconds; submission remains unknown and original process is preserved';
          const error = new DriverRecoveryError(message, loggedOut ? AGENT_LOGIN_REQUIRED : 'DRIVER_INPUT_UNCONFIRMED');
          this.cancelSubmission(submission, error); this.turnWriteReject?.(error);
        }, 90_000);
        receiptTimer.unref();
        // 回执确认消息被受理，hooks 确认材料真的附上；被钩子拦下的消息不会有回执。
        const outcome = await Promise.race([hooks ? hooks.then(async result => { if (result.state !== 'blocked') await receipt; return result; }) : receipt.then(() => undefined), writeCancelled]);
        check();
        clearTimeout(receiptTimer);
        receiptPending = false;
        if (outcome?.state === 'blocked') {
          const ours = staged !== undefined && outcome.reason.includes(promptContextScriptFile);
          submission.receiptAbort?.abort(new Error('Prompt was blocked by a hook'));
          staged?.release(); staged = undefined;
          submission.submitted = submission.finalEnterIssued = false;
          const cleared = await Promise.race([this.discardOwnDraft(submission, finalPrompt, inputsBefore), writeCancelled]);
          check();
          this.log?.warn({ sessionId: this.sessionId, adapter: this.adapter.id, ours, cleared }, 'Claude 的提交钩子拦下了消息，没有执行');
          this.promptContextFailed ||= ours;
          if (ours && cleared) { contextUnavailable = true; continue; }
          submission.terminalWriteAttempted = false;
          throw new PromptNotWrittenError(ours ? '附带材料没能送达，Claude 没有执行这条消息；输入框没能自动清空，请在终端里清空后重发。'
            : `Claude 的 UserPromptSubmit 钩子拦下了这条消息，没有执行。${cleared ? '' : '草稿还留在终端输入框里，重发前请先清空。'}`);
        }
        if (staged && (outcome?.state === 'missing' || outcome?.state === 'mixed')) {
          // Claude 已经带着不对的材料开始执行：停下它，按结果未知交给人核对，这个进程之后不再用钩子送材料。
          this.promptContextFailed = true;
          staged.release(); staged = undefined;
          await inputBackend.interrupt();
          throw this.wrongContext(outcome.state);
        }
        this.emitEvent({ type: 'status', data: { state: 'input_receipt', phase: 'confirmed' } });
        this.turnInputConfirmed = true;
        this.completeInputError();
        break;
      }
      // 轮次标记写好之前保留提交记录：这中间服务退出，重启后还能靠它认出这一轮。
      // Claude 按顺序处理输入，这一条送到了，之前被打断或没有结果的消息就不会再来取材料，一起清掉。
      const delivered = () => { if (staged) this.claudeSettings?.discardPromptContext(); staged = undefined; };
      const persistent = this.persistentBackend();
      if (isFirstPrompt && persistent) {
        this.submissionMetadata = this.submissionMetadata.then(() => persistent.setMetadata('first_prompt_sent', 'true')).catch(error => this.warnCaught('submit.firstPromptMetadata', error));
        await Promise.race([this.submissionMetadata, writeCancelled, completion]);
        check();
        if (!this.turnActive) { delivered(); this.firstPromptSent = true; return completion!; }
      }
      if (this.preparedTurnId && persistent) {
        const turnId = this.preparedTurnId;
        this.submissionMetadata = this.submissionMetadata.then(() => persistent.setMetadata('turn_id', turnId)).catch(error => {
          this.warnCaught('submit.turnMetadata', error);
          if (this.activeSubmission === submission) this.preparedTurnId = undefined;
        });
        await Promise.race([this.submissionMetadata, writeCancelled, completion]);
        check();
        if (!this.turnActive) { delivered(); this.firstPromptSent = true; return completion!; }
      }
      delivered();
      this.firstPromptSent = true;
    } catch (caught) {
      const err = submission.businessInputStarted && submission.terminalWriteAttempted && caught instanceof PromptNotWrittenError
        ? new DriverRecoveryError('Claude 输入框在首个业务字节写入后无法复核；提交结果未知，原进程已保留，未自动重发', 'DRIVER_INPUT_UNCONFIRMED')
        : caught;
      // 只在什么都没键入、或草稿已确认清空时删材料。其余情况 Claude 可能已经收到消息、正要取材料（服务退出、打断都会走到这里），
      // 草稿也可能还停在输入框里等人按 Enter：文件留到过期或终端结束。
      if (submission.terminalWriteAttempted) staged?.abandon(); else staged?.release();
      // 只有服务退出时这一轮才留给重启后接回；其他情况已经有了结论。
      if (!(err instanceof DriverDetachedError)) this.claudeSettings?.forgetSubmittedPromptContext();
      const codexPasteUnknown = this.adapter.id === 'codex' && submission.terminalWriteAttempted
        && err instanceof DriverRecoveryError && err.code === 'DRIVER_INPUT_UNCONFIRMED';
      if ((receiptPending || codexPasteUnknown) && this.wiringGeneration === generation && this.activeSubmission === submission) {
        this.emitEvent({ type: 'status', data: { state: 'input_receipt', phase: 'unknown' } });
      }
      if (this.activeSubmission === submission || (rejectTurn && this.turnReject === rejectTurn)) this.preparedTurnId = undefined;
      this.cancelSubmission(submission, err instanceof Error ? err : new Error(String(err)));
      if (this.turnReject === rejectTurn && this.wiringGeneration === generation && this.turnActive) {
        this.turnActive = false;
        this.clearTurnDeadline();
        this.turnReject?.(err instanceof Error ? err : new Error(String(err)));
        this.turnResolve = null;
        this.turnReject = null;
      }
      throw err;
    } finally {
      if (receiptTimer) clearTimeout(receiptTimer);
      submission.receiptAbort?.abort(new Error('Native input receipt watcher retired'));
      if (this.turnWriteReject === rejectWrite) this.turnWriteReject = null;
      if (this.activeSubmission === submission) this.activeSubmission = undefined;
    }
    // A CLI can paint its final screen before persisting the user receipt.
    this.redriveCompletion();

    // 与 AcpxAdapter 语义对齐：send() 等本轮结束（completed）才 resolve，
    // runtime 在 send resolve 后立即判定终态。driver 退出则 reject。
    return completion!;
  }

  /**
   * 首轮写入前等 CLI 就绪。启动确认还没写 prompt：它自己失败（没就绪、停在目录信任页）按未写入报给运行时；打断与生命周期取消仍是原错误。
   * 画面空白、停在加载或认不出时，换一个终端再试一次：只换本驱动启动的、没收过人工输入的终端，这时一个业务字节都没写过。
   */
  private async prepareStartup(submission: { cancelError?: Error }, cancelled: Promise<never>): Promise<void> {
    const prepare = () => Promise.race([
      Promise.resolve().then(() => this.adapter.prepareInput!(this.submissionBackend(submission), this.sessionContext())), cancelled,
    ]);
    let restarted = false;
    try {
      try { await prepare(); }
      catch (error) {
        if (submission.cancelError || this.stopped || !(error instanceof StartupNotReadyError) || !error.restartable
          || this.launchedBackend !== this.backend || this.rawWriteBarrier) throw error;
        this.log?.warn({ sessionId: this.sessionId, adapter: this.adapter.id, reason: error.message }, '终端启动后没有就绪，还没有写入任何内容，自动重启终端再试一次');
        restarted = true;
        await this.respawn(this.generatedArgs).catch(failure => {
          // 旧终端已经收掉、新终端没起来：下一次发送重新启动。
          this.started = false;
          throw failure;
        });
        if (submission.cancelError) throw submission.cancelError;
        await prepare();
      }
    } catch (error) {
      if (submission.cancelError || this.stopped) throw error;
      throw new PromptNotWrittenError(`${errorMessage(error)}${restarted ? '（已自动重启终端再试过一次）' : ''}`);
    }
  }

  /** Re-check completion after releasing a hold, even if there are no more PTY bytes. All current-screen/busy guards still apply. */
  private redriveCompletion(): void {
    this.recoverProgramStatusFromTranscript();
    this.checkRenderedCompletion();
    if (this.idleDetector?.programStatusTerminal()) this.idleDetector.fireIdle();
  }

  /** The running turn accepts more input: nothing on screen, in a hook or in this driver is waiting for a person or for another write. */
  private acceptsSteering(): boolean {
    return !this.stopped && this.turnActive && !this.interruptPending && !this.maintenanceActive && !this.maintenanceUnknown
      && (this.turnInputConfirmed || this.transcript?.hasRecoveredInput?.() === true) && this.transcript?.hasOpenInput?.() !== false
      && !this.verifyingContext && this.terminalWrites === 0 && this.hookPermissions.size === 0 && this.humanWaits.size === 0 && !this.awaitingAnswer?.()
      && !this.idleDetector?.programStatusBlock() && !this.screenWaitsForHuman();
  }

  /**
   * 把一条消息键入正在执行的轮次。Claude 先放进自己的队列，再并入当前轮；当前轮刚好结束时它自己接着执行，
   * 这时本轮延续到新的原生输入上（见 onInputContinued）。只有原生记录能证明送达。
   * promptRequired 会让消息重新排队再执行一次，所以只在一个字没写，或亲手删掉了自己的草稿且原生记录里没有任何输入时返回；
   * 其余没有证据的按结果未知抛出，不重发。
   */
  private async steerTurn(prompt: string): Promise<DriverSteeringOutcome> {
    const transcript = this.transcript;
    if (!transcript?.trackSteering) return 'unsupported';
    let text = terminalSafePrompt(prompt);
    if (this.steering || this.activeSubmission || !this.acceptsSteering()) return 'promptRequired';
    try {
      text = this.profile?.extensions?.cleanPrompt?.(text, prompt) ?? text;
      const secretActive = this.secretGuardRequired();
      if (this.planGuardActive || secretActive) this.assertGuardWiring(secretActive);
    } catch (error) { this.warnCaught('steer.precheck', error); return 'promptRequired'; }
    // Claude runs these as a command or a shell line; they are never read as a message.
    if (/^\s*[/!]/.test(text)) return 'promptRequired';
    this.noteInput();
    const startedAt = Date.now(), controller = new AbortController(), backend = this.backend;
    const submission: TurnSubmission = { receiptAbort: controller, businessInputStarted: true, steering: true };
    this.steering = controller;
    this.activeSubmission = submission;
    let typed = '';
    let tracked: TrackedSteering | undefined, writeFailed = false;
    try {
      await transcript.flush();
      tracked = transcript.trackSteering(text, controller.signal);
      // best-effort: observe rejection until the wait below consumes it.
      void tracked.joined.catch(() => {});
      this.steeredInputs.push({ digest: tracked.digest, prompt: sha256(prompt).slice(0, 16) });
      await this.saveSteeredInputs();
      // A working CLI repaints all the time, so there is no quiet screen to wait for: every key is checked against the composer instead.
      const { lastOutputAt: _, ...terminal } = this.submissionBackend(submission);
      const write = terminal.sendText ?? terminal.write;
      const target: PtyLike = { ...terminal, sendText: data => { typed += data; return write(data); },
        sendSpecialKeys: (...keys) => { typed += '\n'; return terminal.sendSpecialKeys ? terminal.sendSpecialKeys(...keys) : terminal.write('\r'); } };
      for (;;) {
        try { await this.adapter.writeInput(target, text); break; }
        catch (error) {
          if (submission.cancelError || submission.terminalWriteAttempted || Date.now() - startedAt >= PtyCliDriver.STEERING_COMPOSER_MS) throw error;
          // Nothing was typed yet: until the next try, the same words typed by hand are not this message.
          tracked.forget();
          await sleep(100);
          tracked = transcript.trackSteering(text, controller.signal);
          void tracked.joined.catch(() => {});
        }
      }
      this.recordPrompt(text, 'pty_input', undefined, undefined, 'steer');
    } catch (error) {
      this.warnCaught('steer.write', error);
      writeFailed = submission.terminalWriteAttempted === true;
      const erased = writeFailed && !submission.finalEnterIssued && await this.eraseSteeringDraft(backend, typed);
      // Somebody at the terminal may have submitted the draft: an empty composer alone proves nothing, Claude's own records decide.
      if (writeFailed && !this.stopped) {
        await sleep(PtyCliDriver.STEERING_RECEIPT_MS);
        await transcript.flush().catch(flushError => this.warnCaught('steer.receipt', flushError));
      }
      if (!tracked || !writeFailed || erased && !tracked.received && !this.stopped) {
        if (tracked) { tracked.forget(); this.steeredInputs.pop(); await this.saveSteeredInputs().catch(saveError => this.warnCaught('steer.metadata', saveError)); }
        // The completion check below ignores the turn while a submission is open, and its done signal may already be spent.
        if (this.activeSubmission === submission) this.activeSubmission = undefined;
        this.endSteering(controller);
        return 'promptRequired';
      }
    } finally { if (this.activeSubmission === submission) this.activeSubmission = undefined; }
    // Typing a long message may use up the budget; its queue record still needs a moment to reach the disk.
    const remaining = writeFailed ? PtyCliDriver.STEERING_RECEIPT_MS
      : Math.max(2_000, startedAt + (this.timings.steeringAnswerMs ?? PtyCliDriver.STEERING_ANSWER_MS) - Date.now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const { joined: joining } = tracked;
    const within = (ms: number) => Promise.race([joining, new Promise<void>(resolve => { clearTimeout(timer); timer = setTimeout(resolve, ms); timer.unref(); })]);
    try {
      let joined = false;
      void joining.then(() => { joined = true; }, () => {});
      const settling = Math.min(remaining, PtyCliDriver.STEERING_QUEUED_MS);
      await within(settling);
      if (!joined && !tracked.queued) await within(remaining - settling);
      // Once queued, Claude either merges the message into this turn or runs it next, and this turn follows it either way.
      if (joined || tracked.queued) return 'injected';
      throw new DriverRecoveryError(writeFailed ? '插话写入终端后无法确认是否提交；结果未知，原轮继续执行，未自动重发'
        : '插话已写入终端，但 Claude 的会话记录里没有对应的接收记录；结果未知，原轮继续执行，未自动重发', 'DRIVER_INPUT_UNCONFIRMED');
    } finally {
      clearTimeout(timer);
      this.endSteering(controller);
    }
  }

  private endSteering(controller: AbortController): void {
    if (this.steering !== controller) return;
    this.steering = undefined;
    if (!this.turnActive || this.stopped) return;
    if (!this.completeInputError()) this.redriveCompletion();
  }

  /** Recorded on the terminal before the first key: a daemon taking over must recognize this message even if Claude never queued it. */
  private async saveSteeredInputs(): Promise<void> {
    const persistent = this.persistentBackend(), turnId = persistent && await persistent.getMetadata('turn_id');
    if (turnId) await persistent!.setMetadata('steered_inputs', `${turnId} ${this.steeredInputs.map(input => `${input.digest}:${input.prompt}`).join(',')}`);
  }

  private async loadSteeredInputs(turnId: string): Promise<void> {
    const [owner, inputs = ''] = (await this.persistentBackend()!.getMetadata('steered_inputs') ?? '').split(' ');
    this.steeredInputs = owner !== turnId ? [] : inputs.split(',').flatMap(input => {
      const [digest, prompt] = input.split(':');
      return digest && prompt ? [{ digest, prompt }] : [];
    });
  }

  /** Messages reported as delivered while Claude still queued them, and never used by the end of the turn: the runtime tells the sender. */
  private reportUnusedSteering(): void {
    for (const digest of this.transcript?.unusedSteering?.() ?? []) {
      const index = this.steeredInputs.findIndex(input => input.digest === digest);
      const [input] = index < 0 ? [] : this.steeredInputs.splice(index, 1);
      if (input) this.emitEvent({ type: 'status', data: { state: 'steering_unused', sha256: input.prompt } });
    }
  }

  /** 接管的轮次被一条认不出的输入取代，而有一条插话还没有下落：那条输入可能就是它，不能把已有的半份回答当成结果。 */
  private failLostSteering(): boolean {
    if (!this.recoveredTurn || !this.turnActive || !this.transcript?.steeringLost?.()) return false;
    this.failTurn(new DriverRecoveryError('服务重启期间，终端里开始了另一条输入，无法确认它是不是插进来的那条消息；这一轮的结果未知，未自动重发', 'DRIVER_INPUT_UNCONFIRMED'));
    return true;
  }

  /**
   * 插话草稿留在输入框里会挡住后面的消息：只在输入框仍是自己的内容时逐行删掉。
   * 返回 true 表示确实由这里删净：看到过自己的草稿，且 Claude 显示了删除文字后的提示；只看到空输入框不算。
   * appearMs：草稿可能过一会儿才出现（Claude 把刚停下的消息退回输入框），空输入框要保持这么久才算数。
   */
  private async eraseSteeringDraft(backend: SessionBackend, draft: string, appearMs = 0): Promise<boolean> {
    const target = backend as SessionBackend & Partial<PtyLike>, extensions = this.profile?.extensions;
    if (!extensions?.ownsDraft || !extensions.draftViewport) return false;
    let restore: (() => Promise<void>) | undefined;
    try {
      const { columns, rows } = extensions.draftViewport(draft);
      if (terminalScreens[target.kind].paneGeometry && target.getPaneSize) restore = await this.beginExpandedSubmissionInput(target, columns, rows);
      let emptyUntil = Date.now() + appearMs, deleting = false;
      const deadline = emptyUntil + 3_000 + draft.split('\n').length * 300;
      while (Date.now() < deadline) {
        if (this.stopped || this.backend !== backend || this.terminalWrites > 0) return false;
        const screen = await this.readSubmissionScreen(target, true);
        if (this.adapter.isIdleScreen?.(screen)) {
          if (deleting && extensions.draftDeleted?.(screen)) return true;
          if (Date.now() >= emptyUntil) return false;
        } else if (await extensions.ownsDraft(screen, draft)) { deleting = true; emptyUntil = Date.now() + 1_000; await target.write('\x15'); }
        await sleep(100);
      }
    } catch (error) { this.warnCaught('steer.eraseDraft', error); }
    finally { await restore?.().catch(error => this.warnCaught('steer.restoreViewport', error)); }
    return false;
  }

  /** Claude answered queued input with its own native turn: this turn now waits for that input's result, usage and end marker. */
  private continueTurn(steered: string): void {
    if (!this.turnActive) return;
    this.turnHasTranscriptResult = false;
    this.awaitingTranscriptResult = false;
    this.transcriptTerminalWaitAt = undefined;
    this.lastProgressAt = Date.now();
    this.clearRenderedCompletion(); this.clearProgramStatusRecovery(); this.clearProgramStatusDrain(); this.clearQueuedInputHold();
    // An interrupt stops only the native turn it hits; Claude then runs its queue at once. The stop covers that input too.
    if (this.interruptPending) void this.stopContinuedInput(steered).catch(error => this.warnCaught('continueTurn.interrupt', error));
  }

  /** Claude hands a message back to the composer when it is stopped before any answer: take it out again. */
  private async stopContinuedInput(steered: string): Promise<void> {
    const backend = this.backend;
    this.withdrawingInput = true;
    try {
      await backend.interrupt();
      await this.eraseSteeringDraft(backend, steered, PtyCliDriver.HANDED_BACK_MS);
    } finally {
      this.withdrawingInput = false;
      if (this.turnActive && !this.stopped) this.redriveCompletion();
    }
  }

  /** The turn's end marker can precede the queued message Claude is about to run. */
  private holdForQueuedInput(): boolean {
    if (this.queuedInputExpired || !this.transcript?.hasQueuedInput?.()) return false;
    if (!this.queuedInputTimer) {
      this.queuedInputTimer = setTimeout(() => {
        this.queuedInputTimer = undefined;
        this.queuedInputExpired = true;
        this.idleDetector?.reset();
        this.idleDetector?.fireIdle();
      }, PtyCliDriver.QUEUED_INPUT_HOLD_MS);
      this.queuedInputTimer.unref();
    }
    return true;
  }

  private clearQueuedInputHold(): void {
    if (this.queuedInputTimer) clearTimeout(this.queuedInputTimer);
    this.queuedInputTimer = undefined;
    this.queuedInputExpired = false;
  }

  async compact(): Promise<'completed' | 'failed' | 'unsupported' | 'cancelled'> {
    this.noteInput();
    if (!this.profile?.extensions?.compact) {
      this.emitEvent({ type: 'status', data: { state: 'compaction', phase: 'unsupported', proactive: true } });
      return 'unsupported';
    }
    if (this.maintenanceActive) throw new PromptNotWrittenError(maintenancePromptNotWritten);
    if (this.maintenanceUnknown) await this.recoverUnknownMaintenance();
    if (this.maintenanceActive || this.maintenanceUnknown) throw new PromptNotWrittenError(maintenancePromptNotWritten);
    if (this.turnActive || this.activeSubmission) {
      throw new PromptNotWrittenError('Another terminal submission or an unreconciled compaction still owns this session');
    }
    const maintenance: NonNullable<PtyCliDriver['maintenanceActive']> = {
      generation: ++this.maintenanceGeneration,
      backend: this.backend,
      wiringGeneration: this.wiringGeneration,
      controller: new AbortController(),
      cancelRequested: false,
      timedOut: false,
      sent: false,
      terminalWriteAttempted: false,
      composerWritten: false,
      submitted: false,
    };
    this.maintenanceActive = maintenance;
    const cancelled = new Promise<never>((_, reject) => {
      const abort = () => reject(maintenance.controller.signal.reason instanceof Error ? maintenance.controller.signal.reason : new Error('Compaction maintenance cancelled'));
      if (maintenance.controller.signal.aborted) abort();
      else maintenance.controller.signal.addEventListener('abort', abort, { once: true });
    });
    // best-effort: observe rejection before the submission races against cancellation.
    void cancelled.catch(() => {});
    const race = <T>(operation: Promise<T> | undefined): Promise<T> => Promise.race([operation, cancelled]) as Promise<T>;
    const finish = (outcome: 'completed' | 'failed' | 'cancelled') => {
      if (!this.stopped) this.emitEvent({ type: 'status', data: { state: 'compaction', phase: outcome, proactive: true, maintenanceGeneration: maintenance.generation } });
      return outcome;
    };
    const unknown = (): PromptNotWrittenError => {
      this.maintenanceUnknownRecovery = maintenance;
      return new PromptNotWrittenError(maintenancePromptNotWritten);
    };
    const failBeforeWrite = async () => {
      const recovered = await race(this.waitForMaintenanceRecovery(maintenance, this.timings.maintenanceIdleGraceMs ?? PtyCliDriver.MAINTENANCE_IDLE_GRACE_MS));
      if (!recovered) throw unknown();
      return finish('failed');
    };
    const timeout = setTimeout(() => {
      const error = new Error('Context compaction timed out');
      maintenance.timedOut = true;
      maintenance.cancelError ??= error;
      maintenance.controller.abort(error);
    }, this.timings.maintenanceTimeoutMs ?? PtyCliDriver.MAINTENANCE_TIMEOUT_MS);
    timeout.unref();
    try {
      if (!await race(this.waitForMaintenanceRawWrites(maintenance))) {
        maintenance.terminalWriteConflict = true;
        throw new Error('Existing terminal input did not settle before compaction');
      }
      if (!this.started) {
        const starting = this.start();
        // Cancellation may win the race while a reattach-start is still wiring.
        // Refresh only this maintenance's ownership when that exact start later
        // succeeds; an external resume is rejected by assertNoActiveTurn().
        void starting.then(() => {
          const owned = this.maintenanceActive === maintenance || !this.maintenanceActive
            && this.maintenanceUnknown && this.maintenanceUnknownRecovery === maintenance;
          if (this.stopped || !owned) return;
          maintenance.backend = this.backend;
          maintenance.wiringGeneration = this.wiringGeneration;
        }, () => {});
        await race(starting);
      }
      if (this.stopped) throw unknown();
      maintenance.backend = this.backend;
      maintenance.wiringGeneration = this.wiringGeneration;
      this.emitEvent({ type: 'status', data: { state: 'compaction', phase: 'start', proactive: true, maintenanceGeneration: maintenance.generation } });
      if (!this.maintenanceReady(maintenance)) return await failBeforeWrite();
      const transcript = this.transcript;
      if (!transcript?.waitForCompaction || !transcript.captureWatermark || !transcript.compactionNativeSession) return finish('failed');
      await race(transcript.flush());
      if (!this.maintenanceReady(maintenance)) return await failBeforeWrite();
      const position = transcript.captureWatermark();
      const nativeSessionId = transcript.compactionNativeSession();
      if (!position || !nativeSessionId) return finish('failed');
      const observation = transcript.waitForCompaction({
        nativeSessionId, position, generation: maintenance.generation, signal: maintenance.controller.signal,
        submitted: () => maintenance.submitted,
      });
      // best-effort: observe rejection until the maintenance wait consumes it.
      void observation.catch(() => {});
      // Arming the observer does not grant write authority: background work,
      // approvals, answers and human waits are checked again at the final key.
      if (!this.maintenanceReady(maintenance)) return await failBeforeWrite();
      maintenance.sent = true;
      await race(Promise.resolve().then(() => this.adapter.writeInput(this.submissionBackend(maintenance, 'maintenance'), '/compact')));
      await race(maintenance.pending);
      // An adapter without per-key methods still counts a fulfilled writer as
      // submitted. Real Claude writers mark the final Enter inside the guard.
      maintenance.composerWritten = true;
      maintenance.submitted = true;
      const outcome = await race(observation);
      let recovered = await race(this.recoverCompletedMaintenance(maintenance));
      if (!recovered || maintenance.cancelRequested || maintenance.timedOut) {
        recovered = await race(this.recoverInterruptedMaintenance(maintenance));
      }
      if (!recovered) throw unknown();
      if (maintenance.cancelRequested) return finish('cancelled');
      if (maintenance.timedOut) return finish('failed');
      return finish(outcome);
    } catch (error) {
      if (maintenance.terminalWriteConflict) throw unknown();
      if (this.maintenanceUnknown) throw error;
      // stop() owns teardown and has already made recovery impossible. Do not
      // spend another grace period before preserving the unknown submission.
      if (this.stopped) throw unknown();
      const interruptionRequested = maintenance.cancelRequested || maintenance.timedOut;
      // Once Enter was attempted (or the whole adapter writer fulfilled), an
      // idle screen cannot turn missing transcript evidence into safe failure.
      if (maintenance.submitted && !interruptionRequested) {
        throw unknown();
      }
      let interruptedRecovery = interruptionRequested;
      let recovered = interruptedRecovery
        ? await this.recoverInterruptedMaintenance(maintenance)
        : await this.recoverCompletedMaintenance(maintenance);
      if (!recovered && maintenance.sent && !interruptedRecovery) {
        interruptedRecovery = true;
        recovered = await this.recoverInterruptedMaintenance(maintenance);
      }
      if ((maintenance.cancelRequested || maintenance.timedOut) && !interruptedRecovery) {
        recovered = await this.recoverInterruptedMaintenance(maintenance);
      }
      if (!recovered) throw unknown();
      return finish(maintenance.cancelRequested ? 'cancelled' : 'failed');
    } finally {
      clearTimeout(timeout);
      maintenance.controller.abort(new Error('Compaction maintenance generation retired'));
      if (this.maintenanceActive === maintenance) this.maintenanceActive = undefined;
    }
  }

  private maintenanceReady(maintenance: NonNullable<PtyCliDriver['maintenanceActive']>): boolean {
    return this.maintenanceTerminalRecovered(maintenance) && this.maintenanceSafetyClear();
  }

  private rawInputRecovered(): boolean {
    const barrier = this.rawWriteBarrier;
    return !barrier || this.screenRevision > barrier.outputRevision && Date.now() - this.lastOutputAt >= 500;
  }

  private maintenanceSafetyClear(): boolean {
    return this.terminalWrites === 0 && this.rawInputRecovered() && !this.hasBackgroundWork() && this.hookPermissions.size === 0 && this.humanWaits.size === 0 && !this.awaitingAnswer?.();
  }

  private maintenanceTerminalRecovered(maintenance: NonNullable<PtyCliDriver['maintenanceActive']>): boolean {
    return this.maintenanceActive === maintenance && !this.stopped && this.backend === maintenance.backend
      && this.wiringGeneration === maintenance.wiringGeneration && this.terminalWrites === 0 && this.rawInputRecovered() && this.terminalIsIdle();
  }

  private maintenanceInterruptedTerminalRecovered(maintenance: NonNullable<PtyCliDriver['maintenanceActive']>, freshScreen?: string): boolean {
    const screen = freshScreen ?? this.snapshot?.viewportText({ preserveStructure: true, joinWrapped: true, includeScrollback: true });
    if (!screen || this.maintenanceActive !== maintenance || this.stopped || this.backend !== maintenance.backend
      || this.wiringGeneration !== maintenance.wiringGeneration || this.turnActive || this.activeSubmission || this.terminalWrites > 0 || !this.rawInputRecovered()) return false;
    // Background/hook/answer/human waits are pre-write gates only. Compaction
    // activity is different: Enter has been sent, so the composer is not safe
    // until Claude has actually left that activity and shown an empty composer.
    const lines = screen.replace(/\r/g, '').split('\n').map(line => line.trim()).filter(Boolean);
    if (this.profile?.extensions?.compact?.statusBlocks(this.adapter, lines, true)) return false;
    return this.adapter.isIdleScreen?.(screen) === true;
  }

  /** Recovery and cleanup use the same composer parser as the real writer. */
  private maintenanceComposerIsOwned(maintenance: NonNullable<PtyCliDriver['maintenanceActive']>, interrupted = false, freshScreen?: string): boolean {
    if (!maintenance.composerWritten || this.maintenanceActive !== maintenance || this.backend !== maintenance.backend
      || this.wiringGeneration !== maintenance.wiringGeneration) return false;
    const screen = freshScreen ?? this.snapshot?.viewportText({ preserveStructure: true, joinWrapped: true, includeScrollback: true }) ?? '';
    if (!this.profile?.extensions?.compact?.ownsComposer(screen, '/compact', true)) return false;
    const lines = screen.replace(/\r/g, '').split('\n').map(line => line.trim()).filter(Boolean);
    if (this.profile?.extensions?.compact?.statusBlocks(this.adapter, lines, interrupted)) return false;
    return interrupted || !this.screenWaitsForHuman();
  }

  private async assertMaintenanceWrite(maintenance: NonNullable<PtyCliDriver['maintenanceActive']>, finalEnter: boolean): Promise<void> {
    if (!this.maintenanceSafetyClear()) throw new Error('Compaction submission blocked by new terminal work or a human wait');
    if (finalEnter) {
      const screen = await this.readSubmissionScreen(maintenance.backend as SessionBackend & Partial<PtyLike>, true, true);
      const lines = screen.replace(/\r/g, '').split('\n').map(line => line.trim()).filter(Boolean);
      if (!this.profile?.extensions?.compact?.ownsComposer(screen, '/compact', true) || this.profile?.extensions?.compact?.statusBlocks(this.adapter, lines, false) || this.screenWaitsForHuman()) {
        throw new Error('Compaction final Enter blocked: the current composer is not the owned /compact draft');
      }
      return;
    }
    if (maintenance.composerWritten) {
      if (!this.maintenanceComposerIsOwned(maintenance)) throw new Error('Compaction input blocked: the owned composer changed');
    } else if (!this.maintenanceTerminalRecovered(maintenance)) {
      throw new Error('Compaction input blocked: the terminal is not writable');
    }
  }

  private async waitForMaintenanceRawWrites(maintenance: NonNullable<PtyCliDriver['maintenanceActive']>, checkCancellation = true): Promise<boolean> {
    const deadline = Date.now() + (this.timings.maintenanceIdleGraceMs ?? PtyCliDriver.MAINTENANCE_IDLE_GRACE_MS);
    for (;;) {
      if (checkCancellation && maintenance.controller.signal.aborted) {
        const reason = maintenance.controller.signal.reason;
        throw reason instanceof Error ? reason : new Error('Compaction maintenance cancelled');
      }
      if (this.maintenanceActive !== maintenance || this.stopped || this.backend !== maintenance.backend
        || this.wiringGeneration !== maintenance.wiringGeneration) return false;
      if (this.terminalWrites === 0 && this.rawInputRecovered()) {
        this.rawWriteBarrier = undefined;
        return true;
      }
      const remaining = deadline - Date.now();
      // An unresolved backend write retains its bounded wait. Once it has
      // settled, fresh output plus quiet is bounded by maintenance's own
      // deadline; an earlier raw-idle deadline must not discard that evidence.
      if (remaining <= 0) return false;
      await new Promise<void>(resolve => { const timer = setTimeout(resolve, Math.min(25, Math.max(1, remaining))); timer.unref(); });
    }
  }

  private async settleMaintenanceWrites(maintenance: NonNullable<PtyCliDriver['maintenanceActive']>): Promise<boolean> {
    const pending = maintenance.pending;
    if (!pending || maintenance.writesSettled) return true;
    const graceMs = this.timings.maintenanceIdleGraceMs ?? PtyCliDriver.MAINTENANCE_IDLE_GRACE_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const expired = new Promise<false>(resolve => {
        timer = setTimeout(() => resolve(false), graceMs);
        timer.unref();
      });
      return await Promise.race([pending.then(() => true, () => true), expired, this.maintenanceExit]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async recoverCompletedMaintenance(maintenance: NonNullable<PtyCliDriver['maintenanceActive']>): Promise<boolean> {
    if (!await this.settleMaintenanceWrites(maintenance)) return false;
    return this.waitForMaintenanceRecovery(maintenance, this.timings.maintenanceIdleGraceMs ?? PtyCliDriver.MAINTENANCE_IDLE_GRACE_MS);
  }

  private async waitForMaintenanceRecovery(maintenance: NonNullable<PtyCliDriver['maintenanceActive']>, graceMs: number, interrupted = false): Promise<boolean> {
    const deadline = Date.now() + graceMs;
    for (;;) {
      const recovered = interrupted ? this.maintenanceInterruptedTerminalRecovered(maintenance) : this.maintenanceTerminalRecovered(maintenance);
      if (recovered) return true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await Promise.race([new Promise<void>(resolve => { const timer = setTimeout(resolve, Math.min(50, remaining)); timer.unref(); }), this.maintenanceExit]);
      if (this.stopped) return false;
    }
  }

  private async recoverInterruptedMaintenance(maintenance: NonNullable<PtyCliDriver['maintenanceActive']>, interrupt = true): Promise<boolean> {
    const graceMs = this.timings.maintenanceIdleGraceMs ?? PtyCliDriver.MAINTENANCE_IDLE_GRACE_MS;
    const interrupting = interrupt ? this.requestMaintenanceInterrupt(maintenance) : Promise.resolve();
    if (!await this.settleMaintenanceWrites(maintenance)) {
      await Promise.race([interrupting, this.maintenanceExit]);
      return false;
    }
    await Promise.race([interrupting, this.maintenanceExit]);
    if (!await this.waitForMaintenanceRawWrites(maintenance, false)) return false;
    if (this.stopped) return false;
    const deadline = Date.now() + graceMs;
    let cleanupAttempted = false;
    for (;;) {
      let screen = '';
      try { screen = await this.readSubmissionScreen(maintenance.backend as SessionBackend & Partial<PtyLike>, true); }
      catch (error) { this.warnCaught('recoverInterruptedMaintenance.capture', error); }
      if (this.maintenanceInterruptedTerminalRecovered(maintenance, screen)) return true;
      // Polling continues while compaction is active. Ctrl-U is considered
      // only after that activity clears, and is revalidated by the write guard.
      if (!cleanupAttempted && this.maintenanceComposerIsOwned(maintenance, true, screen)) {
        cleanupAttempted = true;
        try { await Promise.race([this.submissionBackend(maintenance, 'maintenance-cleanup').write('\x15'), this.maintenanceExit]); } catch (error) { this.warnCaught('recoverInterruptedMaintenance.clearDraft', error); }
        if (this.stopped) return false;
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await Promise.race([new Promise<void>(resolve => { const timer = setTimeout(resolve, Math.min(50, remaining)); timer.unref(); }), this.maintenanceExit]);
      if (this.stopped) return false;
    }
  }

  private async recoverUnknownMaintenance(): Promise<boolean> {
    const maintenance = this.maintenanceUnknownRecovery;
    if (!this.maintenanceUnknown || !maintenance || this.maintenanceActive || this.stopped || this.turnActive || this.activeSubmission) return false;
    this.maintenanceActive = maintenance;
    try {
      // The old generation remains unknown. Reuse only its terminal ownership
      // and write-settlement evidence; never emit a late outcome for it or
      // send another Ctrl-C into a terminal that may already have recovered.
      const recovered = await this.recoverInterruptedMaintenance(maintenance, false);
      if (!recovered || this.maintenanceUnknownRecovery !== maintenance || this.maintenanceActive !== maintenance
        || this.turnActive || this.activeSubmission) return false;
      this.maintenanceUnknownRecovery = undefined;
      return true;
    } finally {
      if (this.maintenanceActive === maintenance) this.maintenanceActive = undefined;
    }
  }

  private recoverUnknownMaintenanceSync(): boolean {
    const maintenance = this.maintenanceUnknownRecovery;
    if (!this.maintenanceUnknown || !maintenance || this.maintenanceActive || this.stopped || this.turnActive || this.activeSubmission
      || (maintenance.pending && !maintenance.writesSettled)) return false;
    this.maintenanceActive = maintenance;
    const recovered = this.maintenanceInterruptedTerminalRecovered(maintenance);
    if (this.maintenanceActive === maintenance) this.maintenanceActive = undefined;
    if (!recovered) return false;
    this.maintenanceUnknownRecovery = undefined;
    return true;
  }

  private async requestMaintenanceInterrupt(maintenance: NonNullable<PtyCliDriver['maintenanceActive']>): Promise<void> {
    if (!maintenance.terminalWriteAttempted || this.stopped) return;
    maintenance.terminalInterrupt ??= Promise.resolve()
      .then(() => {
        if (this.stopped) return;
        return maintenance.backend.interrupt();
      })
      .catch(error => this.warnCaught('requestMaintenanceInterrupt', error));
    await Promise.race([maintenance.terminalInterrupt, this.maintenanceExit]);
  }

  /** 当前进程能不能靠提交钩子收材料：启动时挂了钩子，且 SessionStart 证明钩子确实会跑（用户或组织设置可能整体关掉）。 */
  private promptContextReady(): boolean | Promise<boolean> {
    const settings = this.claudeSettings;
    const state = this.promptContextFailed ? 'unwired' : settings?.promptContextState() ?? 'unwired';
    return state === 'wired' ? this.waitForPromptContextHook(settings!) : state === 'ready';
  }

  /** SessionStart 和输入框就绪几乎同时发生，差一点时等一等。 */
  private async waitForPromptContextHook(settings: TerminalLaunchSettings): Promise<boolean> {
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      await sleep(50);
      if (settings.promptContextState() === 'ready') return true;
    }
    this.promptContextFailed = true;
    this.log?.warn({ sessionId: this.sessionId, adapter: this.adapter.id }, 'Claude 没有执行 Dutydeck 的钩子（可能被设置关掉），附带材料改为逐字键入');
    return false;
  }

  /** 把本轮材料交给提交钩子，只在 Claude 提交 prompt 这条正文时附上。写不成返回 undefined，调用方改为全部键入。 */
  private stagePromptContext(prompt: string, parts: readonly string[]): StagedPromptContext | undefined {
    try { return this.claudeSettings?.stagePromptContext(prompt, parts); }
    catch (error) { this.warnCaught('stagePromptContext', error); return undefined; }
  }

  /** 清掉停在输入框里的自己的草稿。前后都核对转录里没有多出用户输入：多出来就说明有内容已经被提交。 */
  private async discardOwnDraft(submission: TurnSubmission, prompt: string, inputsBefore: number | undefined): Promise<boolean> {
    if (!this.adapter.discardDraft || inputsBefore === undefined) return false;
    const unsubmitted = async () => { await this.transcript?.flush(); return this.transcript?.submittedInputs?.() === inputsBefore; };
    // The rejected write must not poison the queue the cleanup keys go through.
    submission.pending = submission.pending?.catch(() => {});
    submission.discarding = true;
    try {
      const busy = (screen: string) => this.profile?.extensions?.compact?.statusBlocks(this.adapter, screen.split('\n').map(line => line.trimEnd()), false) ?? true;
      if (!await unsubmitted() || !await this.adapter.discardDraft(this.submissionBackend(submission), prompt, busy) || !await unsubmitted()) return false;
      submission.terminalWriteAttempted = false;
      return true;
    } catch (error) {
      this.warnCaught('discardOwnDraft', error);
      return false;
    } finally { submission.discarding = false; }
  }

  private wrongContext(state: 'missing' | 'mixed'): DriverRecoveryError {
    return new DriverRecoveryError(state === 'missing' ? 'Claude 收到了消息，但没有收到随消息附带的材料，已请求中断；这一轮的结果未知'
      : 'Claude 收到的附带材料里混进了别的消息的材料，已请求中断；这一轮的结果未知', 'DRIVER_INPUT_UNCONFIRMED');
  }

  /** 接回的轮次在重启前已按下 Enter、没来得及确认材料：按会话记录补上确认，不对时与正常发送同样处理。 */
  private async verifyRecoveredContext(turnId: string): Promise<void> {
    const verifying = this.verifyingContext!, backend = this.backend;
    const timer = setTimeout(() => verifying.controller.abort(new DriverRecoveryError('重启后 90 秒内没有看到 Claude 收到这条消息；这一轮的结果未知，原进程已保留', 'DRIVER_INPUT_UNCONFIRMED')), 90_000);
    timer.unref();
    try {
      const outcome = await (verifying.outcome ?? Promise.reject(new DriverRecoveryError('Native input receipt is unavailable; original process preserved', 'DRIVER_INPUT_UNCONFIRMED')));
      if (outcome.state === 'missing' || outcome.state === 'mixed') {
        this.promptContextFailed = true;
        // 已经答完的不用再停，空输入框里的 Ctrl-C 只会留下退出提示。
        if (!this.transcript?.hasTurnTerminal?.()) await backend.interrupt();
        throw this.wrongContext(outcome.state);
      }
      if (outcome.state === 'blocked') throw new DriverRecoveryError('Claude 的 UserPromptSubmit 钩子拦下了这条消息，没有执行；草稿还留在终端输入框里，重发前请先清空。', 'DRIVER_INPUT_UNCONFIRMED');
      await backend.persistent?.setMetadata('first_prompt_sent', 'true');
      await backend.persistent?.setMetadata('turn_id', turnId);
      if (this.verifyingContext !== verifying) return;
      this.claudeSettings?.discardPromptContext();
      this.firstPromptSent = this.inputPrepared = this.turnInputConfirmed = true;
      this.verifyingContext = undefined;
      this.emitEvent({ type: 'status', data: { state: 'input_receipt', phase: 'confirmed' } });
      if (!this.completeInputError()) this.redriveCompletion();
    } catch (error) {
      // 打断、停止和进程退出各自收尾；这里只结束仍归本次核对的轮次。
      if (this.verifyingContext !== verifying) return;
      this.claudeSettings?.forgetSubmittedPromptContext();
      this.clearTurnDeadline();
      this.failTurn(error instanceof Error ? error : new Error(String(error)));
    } finally { clearTimeout(timer); }
  }

  private recordPrompt(prompt: string, stage: 'pty_routing' | 'pty_input', systemPrompt?: PromptAssemblyData['systemPrompt'], hookContext?: PromptAssemblyData['hookContext'], mode: PromptAssemblyData['mode'] = 'send') {
    const data: PromptAssemblyData = {
      state: 'prompt_assembly', version: 1, stage,
      source: stage === 'pty_routing' ? 'pty.session_context_and_marker' : 'pty.adapter_input',
      mode, phase: 'written', chars: prompt.length, charUnit: 'utf16_code_units',
      sha256: createHash('sha256').update(prompt, 'utf8').digest('hex'),
      ...(systemPrompt?.length ? { systemPrompt } : {}),
      ...(hookContext ? { hookContext } : {})
    };
    // A diagnostic callback cannot turn a completed adapter write into failure.
    try { this.emitEvent({ type: 'status', data }); } catch { /* best-effort: this event is diagnostic and submission continues. */ }
  }

  async checkpoint(): Promise<DriverTurnRecovery | undefined> {
    // A cursor alone is insufficient: only an owned persistent tmux pane can
    // prove that it is still executing the exact prompt at this boundary.
    if (!this.persistentBackend() || !this.persistentBackend()!.ownerId || !this.transcript) return undefined;
    const backend = this.persistentBackend()!;
    const transcript = this.transcript;
    const generation = this.wiringGeneration;
    await transcript.flush();
    if (this.superseded(backend, generation)) return undefined;
    const turnId = randomUUID();
    this.preparedTurnId = turnId;
    return { kind: 'pty-jsonl-v1', turnId, transcript: transcript.checkpoint() };
  }

  async canRecoverTurn(state: DriverTurnRecovery): Promise<boolean> {
    const backend = this.backend, generation = this.wiringGeneration;
    if (!backend.persistent?.recoveryOwnerError || !backend.persistent.ownerId || !this.started || this.stopped || !this.turnActive
      || this.spawnPermissionMode !== 'full-trust' || this.planGuardActive || this.hookPermissions.size || this.activeSubmission || this.awaitingAnswer?.()
      || this.idleDetector?.programStatusBlock()?.kind === 'permission'
      || !state || state.kind !== 'pty-jsonl-v1' || !state.turnId || !state.transcript?.path
      || !Number.isSafeInteger(state.transcript.offset) || state.transcript.offset < 0) return false;
    try {
      if (this.transcript?.checkpoint().path !== state.transcript.path || statSync(state.transcript.path).size < state.transcript.offset) return false;
      if (await backend.persistent.recoveryOwnerError() || await backend.persistent.getMetadata('turn_id') !== state.turnId) return false;
      return this.backend === backend && this.wiringGeneration === generation && !this.stopped && this.turnActive
        && !this.planGuardActive && !this.activeSubmission && !this.awaitingAnswer?.()
        && this.hookPermissions.size === 0 && this.idleDetector?.programStatusBlock()?.kind !== 'permission';
    } catch (error) { this.warnCaught('canRecoverTurn', error); return false; }
  }

  async recover(state: DriverTurnRecovery, onAttached?: () => Promise<void>): Promise<void> {
    if (this.started || this.stopped) {
      throw this.rejectRecovery('PTY turn recovery requires a fresh driver');
    }
    if (!state || state.kind !== 'pty-jsonl-v1' || typeof state.turnId !== 'string' || state.turnId.length === 0
      || !state.transcript || !Number.isSafeInteger(state.transcript.offset) || state.transcript.offset < 0) {
      throw this.rejectRecovery('Invalid PTY turn recovery state');
    }
    const persistent = this.persistentBackend();
    if (!persistent?.ownerId) throw this.rejectRecovery('PTY turn recovery requires an owned persistent backend');
    const ownerError = await persistent.recoveryOwnerError?.();
    if (ownerError) throw this.rejectRecovery(ownerError);
    // The metadata belongs to the original backend and is checked before any
    // attach side effect. Missing, stale, or foreign turns are all unsafe.
    let turnId: string | undefined;
    try { turnId = await this.persistentBackend()!.getMetadata('turn_id'); }
    catch (error) { throw this.rejectRecovery(String(error)); }
    // 轮次标记在确认送到之后才写；服务在那之前退出时，按下 Enter 前留下的提交记录同样能认出这一轮。
    const submitted = turnId === state.turnId ? undefined : this.claudeSettings?.submittedPromptContext();
    if (turnId !== state.turnId && submitted?.turnId !== state.turnId) {
      throw this.rejectRecovery('Original tmux turn id does not match');
    }
    await this.loadSteeredInputs(state.turnId);
    this.verifyingContext = submitted && { submitted, controller: new AbortController() };

    this.turnActive = true;
    this.turnHasOutput = false;
    this.turnEcho = undefined;
    this.turnHasTranscriptResult = false;
    this.awaitingTranscriptResult = false;
    this.transcriptTerminalWaitAt = undefined;
    this.turnStartedAt = 0;
    this.startTurnDeadline();
    this.awaitingRecoveryTranscript = true;
    const completion = new Promise<void>((resolve, reject) => {
      this.turnResolve = resolve;
      this.turnReject = reject;
    });
    // best-effort: observe rejection while attaching the recovered turn.
    void completion.catch(() => {});
    const originalBackend = this.backend;
    let attachedBackend: SessionBackend | undefined;
    let generation = this.wiringGeneration;
    const rejectCompletion = this.turnReject;
    try {
      await this.reattach(persistent, false, state.transcript);
      attachedBackend = this.backend;
      generation = this.wiringGeneration;
      await this.transcript?.flush();
      if (this.superseded(attachedBackend, generation)) {
        throw new Error('PTY recovery cancelled by lifecycle change');
      }
      (await this.markReattached());
      await onAttached?.();
      this.startTurnDeadline();
      this.recoveredTurn = true;
      this.failLostSteering();
      if (this.verifyingContext) void this.verifyRecoveredContext(state.turnId);
    } catch (err) {
      this.endContextCheck(err instanceof Error ? err : new Error(String(err)));
      // A stopped/replaced attachment no longer owns the driver's waiters or
      // wiring. In particular, never detach a newer backend from this catch.
      if (attachedBackend && this.superseded(attachedBackend, generation)) {
        rejectCompletion?.(err instanceof Error ? err : new Error(String(err)));
        throw err;
      }
      this.turnActive = false;
      this.awaitingRecoveryTranscript = false;
      this.turnReject?.(err instanceof Error ? err : new Error(String(err)));
      this.turnResolve = null;
      this.turnReject = null;
      // `reattach` assigns the newly-created backend before attach/wire.
      // A transcript restore can therefore fail after pipe-pane, socket capture and the
      // exit watcher are live. Tear down that temporary attachment only; the
      // original tmux pane continues and is never killed by a bad cursor.
      if (this.backend !== originalBackend || this.backend.persistent?.onDisconnect) {
        this.teardownWiring();
        try { await this.backend.detach?.(); } catch { /* best-effort: the failed recovery already reports the attachment error. */ }
      }
      throw this.rejectRecovery(`Could not reattach original PTY turn: ${err instanceof Error ? err.message : String(err)}`);
    }
    return completion;
  }

  /**
   * 没有在执行的轮次：不在提交或等结果，最新状态行不是进行中或后台等待，状态栏不忙，屏幕底部是空输入框。
   * 适配器认不出空输入框时返回 false。
   */
  isIdle(): boolean {
    return this.quiescence().state === 'idle';
  }

  quiescence(): ReturnType<NonNullable<AgentDriver['quiescence']>> {
    if (this.maintenanceActive) return { state: 'busy', evidence: 'maintenance_active' };
    if (this.hasBackgroundWork()) return { state: 'busy', evidence: 'background_work' };
    if (this.maintenanceUnknown) this.recoverUnknownMaintenanceSync();
    const terminal = this.terminalQuiescence();
    return terminal.state === 'idle' && this.maintenanceUnknown ? { state: 'unknown', evidence: 'maintenance_unconfirmed' } : terminal;
  }

  private terminalIsIdle(requireRawRecovery = true): boolean {
    return this.terminalQuiescence(requireRawRecovery).state === 'idle';
  }

  private terminalQuiescence(requireRawRecovery = true): ReturnType<NonNullable<AgentDriver['quiescence']>> {
    if (this.turnActive) return { state: 'busy', evidence: 'turn_active' };
    if (this.activeSubmission) return { state: 'busy', evidence: 'submission_active' };
    const screen = this.snapshot?.viewportText({ preserveStructure: true });
    if (screen && this.adapter.isBusyScreen?.(screen)) return { state: 'busy', evidence: 'adapter_busy_screen' };
    const detected = this.idleDetector?.busyEvidence();
    if (detected) return { state: 'busy', evidence: detected };
    if (!screen) return { state: 'unknown', evidence: 'no_snapshot' };
    const { screenActivityPattern: activity, backgroundWaitPattern: background, completionPattern: completion, screenCancelledPattern: cancelled } = this.adapter;
    const lines = screen.split('\n');
    const footer = lines.slice(-6).join('\n');
    const statusLine = lines.reverse().find(line => activity?.test(line) || background?.test(line) || completion?.test(line) || cancelled?.test(line));
    if (statusLine && activity?.test(statusLine)) return { state: 'busy', evidence: 'status_activity' };
    if (statusLine && background?.test(statusLine)) return { state: 'busy', evidence: 'background_wait' };
    if (this.adapter.screenBusyPattern?.test(footer)) return { state: 'busy', evidence: 'screen_busy' };
    if (this.screenWaitsForHuman()) return { state: 'busy', evidence: 'human_prompt' };
    if (this.stopped) return { state: 'unknown', evidence: 'driver_stopped' };
    if (requireRawRecovery && !this.rawInputRecovered()) return { state: 'unknown', evidence: 'raw_input_unconfirmed' };
    if (!this.adapter.isIdleScreen) return { state: 'unknown', evidence: 'no_idle_screen_matcher' };
    return this.adapter.isIdleScreen(screen) ? { state: 'idle', evidence: 'idle_composer' } : { state: 'unknown', evidence: 'composer_not_recognized' };
  }

  backgroundWorkCleared(): boolean { return this.transcript?.backgroundWorkCleared?.() === true; }

  hasBackgroundWork(): boolean {
    return !this.stopped && (this.transcript?.pendingBackgroundWork?.() ?? 0) > 0;
  }

  async interrupt(): Promise<void> {
    if (this.stopped) return;
    const backend = this.backend, generation = this.wiringGeneration;
    const turn = this.turnReject;
    // prepareInput and delayed writeInput steps run before send() begins
    // waiting for turn completion. Fence that submission before signalling the
    // backend so a late poll or delayed Enter cannot submit after interrupt.
    const interruptError = new Error('Driver interrupted');
    if (this.maintenanceActive) {
      const maintenance = this.maintenanceActive;
      maintenance.cancelRequested = true;
      maintenance.cancelError ??= interruptError;
      maintenance.controller.abort(interruptError);
      await this.requestMaintenanceInterrupt(maintenance);
      return;
    }
    // A steered message Claude already took is stopped with the turn it belongs to, not abandoned here.
    this.cancelActiveSubmission(interruptError, false);
    // 用户打断的这一轮不再接回；材料留着，Claude 可能正要取。
    this.claudeSettings?.forgetSubmittedPromptContext();
    await this.submissionMetadata;
    if (this.superseded(backend, generation) || (this.turnReject && this.turnReject !== turn)) return;
    if (this.persistentBackend()) {
      try { await this.persistentBackend()!.setMetadata('turn_id', 'interrupted'); } catch (error) { this.warnCaught('interrupt.turnMetadata', error); }
    }
    this.interruptPending = this.turnActive;
    if (this.superseded(backend, generation) || (this.turnReject && this.turnReject !== turn)) return;
    await backend.interrupt();
    // Ctrl-C only requests cancellation. Keep send() and Runtime's attempt open
    // until idle detection observes the prompt; a busy or silent pane is not proof.
    this.emitEvent({ type: 'status', data: { state: 'interrupting' } });
  }

  async resume(): Promise<void> {
    this.noteInput();
    if (this.stopped) return;
    const backend = this.backend;
    const generation = this.wiringGeneration;
    this.assertPermissionModeSupported();
    this.assertNoActiveTurn();
    const persistent = this.persistentBackend();
    if (persistent && await this.canAttach(persistent, 'resume')) {
      await this.transcript?.flush();
      if (this.superseded(backend, generation)) return;
      this.assertNoActiveTurn();
      await this.reattach(persistent, this.started);
      await this.markReattached();
      return;
    }
    // 路径 2：适配器支持 CLI 级 resume → kill 旧后端，带 resume 参数重 spawn。
    if (!this.adapter.buildResumeCommand) return;   // 无 resume 能力 → no-op
    if (this.imported) {
      await this.assertImportedLaunch(this.imported);
      if (this.superseded(backend, generation)) return;
    }
    await this.prepareLaunch();
    if (this.superseded(backend, generation)) return;
    const plan = this.planResume();
    await this.transcript?.flush();
    if (this.superseded(backend, generation)) return;
    this.assertNoActiveTurn();
    const systemPrompt = await this.prepareSystemPrompt(plan.kind === 'resume');
    if (this.superseded(backend, generation)) return;
    await this.respawn([...plan.args, ...systemPrompt?.args ?? []], systemPrompt?.blocks);
    if (plan.kind === 'resume') {
      (await this.markResumed());
      return;
    }
    // 降级为全新会话：后端是活的（不该再 spawn），但 CLI 里什么上下文都没有。
    // 必须重新走首轮注入——路由块要重发，而且会话指纹是「dutydeck 会话 ↔ CLI
    // 原生 id」反查的唯一锚点，新会话不重新打标，下一次 resume 同样反查不到。
    this.started = true;
    this.firstPromptSent = false;
    // 旧的 CLI id（若有）指向的会话已经不是当前这个了，清掉免得污染下次反查。
    this.cliSessionId = undefined;
    this.emitResumeDegraded(plan.attemptedSessionId);
  }

  /**
   * resume 决策：续接既有会话，还是放弃 resume 改起新会话。
   *
   * `buildResumeCommand` 在这里有双重身份：既是 resume 能力的声明位，也是
   * 「这个 id 能不能用」的裁决者。返回 null = 适配器认定该 id 对它的 CLI 无效
   * （最典型的是反查失败后退回来的 dutydeck sessionId），此时带着这个 id 启动
   * 必然失败——`opencode -s <不存在的id>` 立刻 exit 1，会话随即被判 failed。
   * 与其起一个注定崩掉的进程，不如起一个干净会话：丢上下文是降级，起不来是故障。
   *
   * 真正的 argv 仍然走 `buildArgs`（见下），buildResumeCommand 只出裁决与定位。
   */
  private planResume():
    | { kind: 'resume'; args: string[] }
    | { kind: 'fresh'; args: string[]; attemptedSessionId: string } {
    const resumeSessionId = this.resolveResumeSessionId();
    const fragment = this.adapter.buildResumeCommand?.(resumeSessionId) ?? null;
    if (fragment === null) {
      // 适配器否决了这个 id：起全新会话，argv 走 fresh 分支（不带任何 resume 定位）。
      return {
        kind: 'fresh',
        args: this.adapter.buildArgs(this.sessionContext()),
        attemptedSessionId: resumeSessionId,
      };
    }
    return { kind: 'resume', args: this.buildResumeArgs(resumeSessionId, fragment) };
  }

  /**
   * resume 重 spawn 的完整 argv。
   *
   * 不能直接用 `adapter.buildResumeCommand()` 当 argv——它只产出**续接定位**
   * 那几个参数（claude 是 `--resume <uuid>`），不含权限姿态、settings、
   * disallowed-tools 等通用启动参数。拿它当完整 argv 会丢掉会话配置，
   * 甚至使 CLI 在启动交互处 exit 1（真实环境实测：resume 返回 200，
   * 2 秒后 state=failed，之后 send 全部 409）。
   *
   * 正解是走 `buildArgs({ resume: true, resumeSessionId })`：适配器在那里把
   * 「续接定位 + 常规启动参数」拼成一套完整 argv。传进来的 fragment 只在
   * 「适配器没在 buildArgs 里实现 resume 分支」时兜底。
   */
  private buildResumeArgs(resumeSessionId: string, fragment: string[]): string[] {
    const args = this.adapter.buildArgs({
      ...this.sessionContext(),
      ...(this.planGuardSupported ? { promptContextCommands: this.claudeSettings?.promptContextCommands() } : {}),
      resume: true,
      resumeSessionId,
    });
    if (args.length > 0) return args;
    // 适配器没在 buildArgs 里实现 resume 分支时，退回续接片段（聊胜于无）。
    return fragment;
  }

  /**
   * 告诉用户「resume 降级成新会话了」。
   *
   * 发两条，各有各的受众：
   *  - `status`：结构化、机器可读，时间线与卡片不渲染，供 runtime/relay 判读。
   *  - `text`：人读的一句话。降级是**静默丢上下文**——CLI 好端端地起来了，用户
   *    看不出任何异样，直到发现 agent 不记得刚才聊过什么。这条必须可见。
   *
   * 刻意不发 `error`：runtime 对轮次之外的 error 的处置是把会话打成 failed
   * （见 agent-runtime 的 onDriverEvent），而这里新进程明明已经正常起来了，
   * 打成 failed 会让后续 send 全部 409 —— 那才是真故障。
   */
  private emitResumeDegraded(attemptedSessionId: string): void {
    this.emitEvent({
      type: 'status',
      data: {
        state: 'resume_degraded',
        reason: 'unusable_cli_session_id',
        adapterId: this.adapter.id,
        attemptedSessionId,
      },
    });
    this.emitEvent({
      type: 'text',
      data: {
        role: 'assistant',
        text: `⚠️ 无法恢复原会话（${this.adapter.id} 认不出会话 id `
          + `\`${attemptedSessionId}\`），已改为**新起一个干净会话**。`
          + `之前的上下文不会带过来，需要的话请重新交代背景。`,
      },
    });
  }

  /** CLI-level resume 之后 driver 已有一个接好线的活后端：start() 不该再 spawn，
   *  首轮注入也不该重来（会话上下文已经带着它了）。 */
  private async markResumed(): Promise<void> {
    this.started = true;
    this.inputPrepared = false;
    // 导入的会话还没收过 Dutydeck 的消息，上下文里没有路由块和会话指纹，下一条照首轮注入。
    if (this.imported && !this.imported.introduced && !this.firstPromptSent) return;
    this.firstPromptSent = true;
    if (this.persistentBackend()) await this.persistentBackend()!.setMetadata('first_prompt_sent', 'true');
  }

  /** tmux reattach restores the exact first-prompt state saved on the owned
   * session. This also handles a daemon restart between session start and the
   * first user prompt without silently losing the routing/session marker. */
  private async markReattached(): Promise<void> {
    this.started = true;
    this.firstPromptSent = !!this.persistentBackend()
      && await this.persistentBackend()!.getMetadata('first_prompt_sent') === 'true';
    this.inputPrepared = this.firstPromptSent;
  }

  /**
   * resume 要传给适配器的 session id。
   *
   * 旧行为直接传 dutydeck 的 sessionId，这只有在「dutydeck 亲自把 id 钉给 CLI」
   * 时才成立（claude `--session-id`、grok `--session-id`）。大多数 CLI 自己
   * 生成 id 且从不告诉我们，那些 resume 于是静默起了个全新会话，或者对
   * `codex resume <id>` 这类形态直接失败。
   *
   * 三级优先：
   *  1. 调用方注入/上次反查缓存的 cliSessionId —— 最可靠，不碰磁盘。
   *  2. 从 CLI 自己的落盘记录反查（按首轮 prompt 里的会话指纹匹配）。
   *  3. 反查不到 → 退回 dutydeck sessionId（旧行为）。绝不抛错、绝不卡住：
   *     对钉过 id 的 CLI 这本来就是对的，对其余 CLI 它至少能起一个新会话，
   *     而 resume 失败绝不该让整个会话不可用。
   */
  private resolveResumeSessionId(): string {
    if (this.claudeResumeSource) {
      const id = this.profile?.extensions?.nativeSession?.resume(this.claudeResumeSource, this.cwd, this.spawnEnv());
      if (!id) throw new DriverRecoveryError('The current Claude session has no verified resumable conversation; original process preserved');
      return id;
    }
    if (this.cliSessionId) return this.cliSessionId;
    const found = resolveCliSessionId(this.adapter.id, {
      sessionId: this.sessionId,
      cwd: this.cwd,
      // The CLI recorded its id under the data root ITS env named — see the
      // note on spawnEnv() and cli-paths.ts.
      env: this.spawnEnv(),
    });
    if (found) {
      this.cliSessionId = found;
      return found;
    }
    return this.sessionId;
  }

  /** 已确定的 CLI 原生 session id（未确定则 undefined）。调用方可持久化它，
   *  下次构造 driver 时经 `cliSessionId` 传回来，省掉一次目录扫描。 */
  getCliSessionId(): string | undefined {
    return this.cliSessionId;
  }

  /**
   * Runtime shutdown chooses preserve for active/unknown work and permits
   * retirement for verified idle work. Explicit user stop does not set this.
   */
  confirmTranscriptSource(observationId: string): void {
    if (!this.stopped && observationId === this.claudeResumeSource?.observationId) {
      this.claudeSourceConfirmed = true;
      this.transcriptSources.confirmNativeSession(observationId);
    }
  }

  private noteInput(): void {
    if (this.idleCpuFence) throw new DriverDetachedError();
    this.inputRevision++;
    this.lastInputAt = Date.now();
    this.idleRetirementArmed = false;
  }

  idleCpuProof(): DriverIdleCpuProof | undefined {
    if (process.platform !== 'linux' || this.stopped || this.detachedForShutdown || this.detachOnStop
      || !this.idleCpuProcess || !this.idleCpuIdentity || !this.idleCpuRoot || !this.processProbe
      || this.terminalWrites > 0 || this.maintenanceActive || this.maintenanceUnknown || !this.terminalIsIdle(false) || this.hasBackgroundWork() || this.hookPermissions.size || this.humanWaits.size
      || this.awaitingAnswer?.() || this.backendPid?.backend !== this.backend) return undefined;
    if (this.processProbe.observe(this.idleCpuRoot) !== 'alive') return undefined;
    if (this.backend.persistent?.idleProcessesVerified?.(this.idleCpuIdentity, this.processProbe) === false) return undefined;
    if (this.profile?.extensions?.nativeSession) {
      const source = this.sampleClaudeNativeSession?.(true);
      if (!source || !this.claudeSourceConfirmed || !this.claudeNativeSelectionVerified
        || source.identityProof !== this.claudeResumeSource?.identityProof) return undefined;
    }
    const nativeSessionId = this.resumableNativeSession();
    if (!nativeSessionId) return undefined;
    const cpuMs = this.idleCpuProcess.sample();
    if (cpuMs === undefined || this.processProbe.observe(this.idleCpuRoot) !== 'alive') return undefined;
    return { identity: this.idleCpuIdentity, generation: this.wiringGeneration,
      inputRevision: this.inputRevision, lastInputAt: this.lastInputAt, nativeSessionId, cpuMs, sampledAt: Date.now() };
  }

  beginIdleCpuRetirement(expected: DriverIdleCpuProof): boolean {
    const current = this.idleCpuProof();
    if (!this.idleRetirementArmed || !current || !sameIdleCpuProof(expected, current)) return false;
    // This is the synchronous retirement entry: no input can cross the later
    // runtime ledger/stop awaits. A stale candidate makes no lifecycle change.
    this.idleCpuFence = expected;
    return true;
  }

  async prepareForIdleRetirement(): Promise<boolean> {
    if (process.platform === 'linux' && this.processProbe && this.profile?.extensions?.nativeSession) {
      // Retirement must not inherit the idle discovery backoff. A missing PID
      // record may be a startup/partial-write window, not a proven old dialect.
      if (!this.sampleClaudeNativeSession?.(true)) return false;
      try { await this.transcript?.flush(); } catch (error) { this.warnCaught('prepareForIdleRetirement.flushTranscript', error); return false; }
      if (!this.claudeResumeSource || !this.claudeNativeSelectionVerified || !this.claudeSourceConfirmed) return false;
    }
    this.idleRetirementArmed = true;
    return true;
  }

  async prepareForDaemonShutdown(preserveSession = true): Promise<void> {
    if (!preserveSession && !await this.prepareForIdleRetirement()) { this.detachOnStop = true; return; }
    // Runtime alone may authorize idle retirement. If native history cannot
    // be resumed with actual on-disk evidence, keep the persistent pane.
    this.detachOnStop = this.backend.persistent?.preserveOnShutdown === true || preserveSession || !this.claudeSourceConfirmed || ((this.firstPromptSent || this.hasPinnedNativeSession()) && !this.resumableNativeSession());
  }

  private canStartEmptyClaudeSession(): boolean {
    const source = this.claudeResumeSource;
    if (!source?.emptyInitialLaunch || this.optsNativeForkSessionId) return false;
    try {
      return source.cwd === realpathSync.native(this.cwd) && source.dataRoot === realpathSync.native(claudeDataDir(this.spawnEnv()));
    } catch { return false; }
  }

  private hasPinnedNativeSession(): boolean {
    return this.profile?.extensions?.nativeSession?.pinned({
      sessionId: this.sessionId, cwd: this.cwd, env: this.spawnEnv(),
    }) ?? false;
  }

  private resumableNativeSession(): string | undefined {
    if (this.claudeResumeSource) {
      return this.profile?.extensions?.nativeSession?.resume(this.claudeResumeSource, this.cwd, this.spawnEnv());
    }
    if (this.imported && !this.profile?.extensions?.nativeSession) return this.imported.nativeSessionId;
    if (!this.adapter.buildResumeCommand || !this.profile?.automaticResume) return undefined;
    const found = resolveCliSessionId(this.adapter.id, {
      sessionId: this.sessionId, cwd: this.cwd, env: this.spawnEnv(), requireMarker: true,
    });
    return found && this.adapter.buildResumeCommand(found) !== null ? found : undefined;
  }

  /** The current backend's complete exit tail, retained after settlement so Runtime can flush its event queue before revocation. */
  drainExitedOutput(): Promise<void> | undefined { return this.exitDrain; }

  stop(options: { discardSession?: boolean; unacquiredStart?: boolean } = {}): Promise<void> {
    if (this.stopping) return this.stopping;
    if (this.idleCpuFence && !this.stopped) {
      const current = this.idleCpuProof();
      if (!current || !sameIdleCpuProof(this.idleCpuFence, current)) {
        throw new DriverRecoveryError('Idle CPU retirement proof changed; original process preserved');
      }
    }
    const alreadyStopped = this.stopped;
    if (!alreadyStopped && this.idleRetirementArmed && this.claudeResumeSource) {
      // No await before stopped: a native switch during receipt persistence or
      // shutdown preparation may only upgrade retirement to preservation.
      const source = this.sampleClaudeNativeSession?.();
      if (!source || source.identityProof !== this.claudeResumeSource.identityProof
        || (source.resumable ? source.nativeSessionId : null) !== this.claudeResumeSource.nativeSessionId
        || !this.claudeSourceConfirmed) this.detachOnStop = true;
    }
    this.stopped = true;
    this.transcriptVerification?.controller.abort();
    const run = this.stopOnce(options, alreadyStopped);
    this.stopping = run;
    const release = () => { if (this.stopping === run) this.stopping = undefined; };
    void run.then(release, release);
    return run;
  }

  private async stopOnce(options: { discardSession?: boolean; unacquiredStart?: boolean }, alreadyStopped: boolean): Promise<void> {
    if (options.unacquiredStart && this.canDiscardUnacquiredStart()) {
      this.terminalSubscribers.clear();
      if (!alreadyStopped) this.stoppedCallback?.();
      return;
    }
    if (this.detachedForShutdown) return;
    if (alreadyStopped && await this.isStopped()) {
      // 上次停止时还没能确认退出，会话私有文件留到了现在。
      this.claudeSettings?.cleanup();
      return;
    }
    this.rejectHookPermissions('会话已停止，这次操作没有执行。');
    if (this.backend instanceof PtyBackend) this.stoppedPid ??= this.backend.getPid() ?? undefined;
    const tmuxBackend = this.persistentBackend();
    const preservePersistentSession = this.detachOnStop
      && !options.discardSession
      && tmuxBackend !== undefined;
    const stopReason = preservePersistentSession ? new DriverDetachedError() : new Error('Driver stopped');
    if (this.maintenanceActive) {
      this.maintenanceActive.cancelRequested = true;
      this.maintenanceActive.cancelError ??= stopReason;
      this.maintenanceActive.controller.abort(stopReason);
    }
    this.cancelActiveSubmission(stopReason);
    await this.submissionMetadata;
    if (!preservePersistentSession && !this.recoveryRejected) this.claudeSettings?.forgetSubmittedPromptContext();
    if (!preservePersistentSession && !this.recoveryRejected && tmuxBackend) {
      try { await tmuxBackend.setMetadata('turn_id', 'stopped'); } catch (error) { this.warnCaught('stop.turnMetadata', error); }
    }
    if (this.turnActive) {
      this.failTurn(stopReason);
    }
    // A synchronous backend completion can clear turnActive while an adapter
    // still awaits its write promise. stop() must release that send() too.
    this.cancelActiveSubmission(stopReason);
    this.turnWriteReject = null;
    await this.backend.persistent?.cancelPending();
    await this.transcript?.flush().catch(error => this.warnCaught('stop.flushTranscript', error));
    this.teardownWiring();
    this.terminalSubscribers.clear();
    let stopError: unknown;
    try {
      if (this.recoveryRejected) {
        // Nothing was attached: this is a foreign/mismatched live pane which
        // recovery deliberately left untouched.
      } else if (preservePersistentSession) {
        (await tmuxBackend.detach());
        this.detachedForShutdown = true;
      }
      else if (tmuxBackend) await tmuxBackend.stopAttached(this.processProbe);
      else await this.backend.kill();
    } catch (error) {
      if ((error as { code?: string }).code === 'PTY_TMUX_STOP_FAILED') stopError = error;
    } finally {
      this.stoppedCallback?.();
    }
    if (!preservePersistentSession && !this.recoveryRejected && await this.isStopped()) this.claudeSettings?.cleanup();
    // A tmux stop that never killed or never captured its target is not "exit pending": report the real cause so the
    // caller's stop block names it and a later stop() retries the kill.
    else if (stopError !== undefined) throw stopError;
    // onExit 由 backend 的 exit 事件驱动（kill 会触发）；若后端已自行退出，
    // handleExit 早已回调过，exitReported 保证恰好一次。
  }

  isDetachedForShutdown(): boolean { return this.detachedForShutdown; }

  /** CLI 进程（tmux 下是 pane 进程）；它的后代构成受管进程树。 */
  processIds(): number[] {
    if (this.stopped) return [];
    return this.backendPid ? [this.backendPid.pid] : [];
  }

  async isStopped(): Promise<boolean> {
    if (!this.stopped || this.recoveryRejected || this.detachedForShutdown) return false;
    const persistent = this.backend.persistent;
    if (persistent) return persistent.attachedExitVerified(this.processProbe, this.backendPid?.pid, this.detachOnStop);
    if (this.detachOnStop) return false;
    if (!(this.backend instanceof PtyBackend) || this.stoppedPid === undefined) return false;
    try { process.kill(this.stoppedPid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  }

  /** Subscribe to non-secret transcript-source observations (design §3.1).
   *  Replays past observations to late subscribers; the returned function
   *  unsubscribes. The driver fills no session/run/driver/key ids — the
   *  runtime does. Listener errors are isolated. */
  subscribeTranscriptSource(listener: (observation: import('@dutydeck/shared').DriverTranscriptSourceObservation) => void): () => void {
    return this.transcriptSources.subscribe(listener);
  }

  createTerminalStream(): TerminalStream {
    const local = new Set<(data: string) => void>();
    return {
      onData: (cb, onSnapshot) => {
        let ready = !onSnapshot || !this.snapshot;
        const pending: string[] = [];
        let pendingBytes = 0, retrySnapshot = false;
        const forward = (data: string) => {
          if (ready) cb(data);
          else if (!retrySnapshot) {
            pendingBytes += Buffer.byteLength(data);
            if (pendingBytes > 256 * 1024) { pending.length = 0; pendingBytes = 0; retrySnapshot = true; }
            else pending.push(data);
          }
        };
        local.add(forward);
        this.terminalSubscribers.add(forward);
        const capture = () => {
          const snapshot = this.snapshot;
          if (!snapshot || !onSnapshot) return;
          snapshot.capture(screen => {
            if (!local.has(forward) || !this.terminalSubscribers.has(forward)) return;
            if (snapshot !== this.snapshot || retrySnapshot) { pending.length = 0; pendingBytes = 0; retrySnapshot = false; capture(); return; }
            // These bytes were produced at the snapshot dimensions. Restore
            // them in the same write before the browser fits its viewport.
            const data = screen.data + pending.join('');
            pending.length = 0;
            ready = true;
            onSnapshot({ ...screen, data });
          });
        };
        if (!ready) capture();
      },
      write: async data => {
        this.noteInput();
        const backend = this.backend;
        if (this.stopped) throw new DriverDetachedError();
        if (this.maintenanceActive || this.maintenanceUnknown) throw new PromptNotWrittenError(maintenancePromptNotWritten);
        if (this.activeSubmission && !this.activeSubmission.submitted) {
          throw new PromptNotWrittenError('Another terminal submission owns the input window until its final Enter');
        }
        const outputRevision = this.screenRevision;
        this.rawWriteBarrier = { outputRevision: Math.max(this.rawWriteBarrier?.outputRevision ?? 0, outputRevision) };
        this.terminalWrites++;
        try {
          const result = await backend.write(data);
          if (this.stopped || this.backend !== backend) throw new DriverDetachedError();
          if (result === false) throw new DriverRecoveryError('Terminal input was not confirmed');
        } finally { this.terminalWrites--; }
      },
      resize: async (cols, rows) => {
        const backend = this.backend;
        if (this.stopped) throw new DriverDetachedError();
        await backend.resize(cols, rows);
        if (!this.stopped && this.backend === backend) this.snapshot?.resize(cols, rows);
      },
      dispose: () => {
        for (const cb of local) this.terminalSubscribers.delete(cb);
        local.clear();
      },
    };
  }

  /**
   * 终端和进程的身份，供服务重启后认出原来的空闲终端。只要终端活着就记：被 kill -9 时没有机会补记，
   * 是否空闲由重启后的驱动按当时的画面重新核对（见 adoptableTerminal）。
   */
  async persistentTerminalIdentity(): Promise<unknown> {
    const identity = await this.backend.persistent?.adoptionIdentity(this.processProbe, this.backendPid?.pid);
    // 旧版本只接回带这个标记的 tmux 终端；部署失败切回旧代码时照旧可用。
    return identity && this.backend.kind === 'tmux' && !this.claudeSourceConfirmed && this.claudeResumeSource && this.spawnPermissionMode === 'full-trust' && this.adoptableTerminal()
      ? { ...identity as object, reason: 'unconfirmed_claude_source' } : identity;
  }

  /** 没有空闲画面判据的 CLI 只要求看不出在忙，写入前仍会核对输入框。 */
  private adoptableTerminal(): boolean {
    const { state, evidence } = this.quiescence();
    return (state === 'idle' || evidence === 'no_idle_screen_matcher') && !this.planGuardActive
      && !this.hookPermissions.size && !this.humanWaits.size && !this.awaitingAnswer?.();
  }

  async attachTerminal(identity?: unknown): Promise<boolean> {
    if (this.started) return !this.stopped;
    const original = this.persistentBackend();
    this.recoveryRejected = true;
    if (!original || !await original.canAttach('view')) return false;
    if (identity !== undefined) await original.assertOwnedIdentity?.(identity);
    try {
      await this.reattach(original, false);
      if (identity !== undefined) {
        if (!original.assertOwnedIdentity) await this.transcript?.flush();
        await this.backend.persistent!.verifyAdoption(identity, () => this.adoptableTerminal(), this.processProbe, this.backendPid?.pid);
      }
      (await this.markReattached());
      this.recoveryRejected = false;
      return true;
    } catch (error) {
      if (!original.assertOwnedIdentity) {
        this.teardownWiring();
        if (this.backend.persistent?.initialScreen) await this.backend.persistent.detach();
      }
      throw error;
    }
  }

  private get usesProgramStatus(): boolean {
    // Herdr's control API streams rendered screen updates, stripping OSC frames.
    return this.adapter.capabilities.programStatus === true && !terminalScreens[this.backend.kind].renderedFrames;
  }

  /** 把一个后端接线进事件流（start / reattach / respawn 共用）。 */
  private async wire(backend: SessionBackend, restoreTranscript?: DriverTurnRecovery['transcript']): Promise<void> {
    const generation = this.wiringGeneration;
    const check = () => { if (this.superseded(backend, generation)) throw new Error('PTY wiring cancelled by lifecycle change'); };
    const pid = await backend.getPid?.();
    check();
    // Freeze the owned backend birth identity before any asynchronous startup
    // can replace its PID. Native state is accepted only from this process tree.
    let nativeResolver: NativeSessionResolver | undefined;
    let rootIdentity: ReturnType<ProcessProbe['identify']> | undefined;
    if (pid && this.processProbe) {
      try { rootIdentity = this.processProbe.identify(pid); } catch { /* Unsupported platform retains marker resolution. */ }
    }
    this.backendPid = pid ? { backend, pid } : undefined;
    this.idleCpuRoot = rootIdentity;
    this.idleCpuIdentity = rootIdentity && processIdentityKey(rootIdentity);
    this.idleCpuProcess = rootIdentity && new IdleCpuProcess(rootIdentity.pid, rootIdentity.start);
    try { await backend.persistent?.rememberIdentity?.(this.processProbe); } catch (error) { this.warnCaught('wire.captureTmuxIdentity', error); }
    check();
    const initial = backend.persistent?.initialScreen;
    this.snapshot = new TerminalSnapshot(initial?.cols ?? DEFAULT_COLS, initial?.rows ?? DEFAULT_ROWS);
    this.idleDetector = new IdleDetector({
      completionPattern: this.adapter.completionPattern,
      idleToBusyPattern: this.adapter.idleToBusyPattern,
      staticBusyPattern: this.adapter.staticBusyPattern,
      staticBusyClearPattern: this.adapter.staticBusyClearPattern,
      readyPattern: this.adapter.readyPattern,
    }, this.timings, id => this.transcript?.isBackgroundShell?.(id) === true);
    let completing = false, idleAgain = false;
    this.programStatusNativeTerminalSeen = undefined;
    this.programStatusBusyWatermark = undefined;
    if (this.usesProgramStatus) {
      this.idleDetector.enableProgramStatus((mode, reason) => {
        if (mode === 'screen') {
          this.humanWaits.delete('osc7501');
          if (this.turnActive) this.emitEvent({ type: 'status', data: { state: 'program_status_fallback', source: 'osc7501', reason } });
        }
        console.info(`[dutydeck] session=${this.sessionId} detector=${mode} reason=${reason}`);
      });
    } else console.info(`[dutydeck] session=${this.sessionId} detector=screen reason=${terminalScreens[backend.kind].renderedFrames ? 'Herdr control stream renders screens and drops OSC status frames' : 'adapter does not advertise OSC 7501'}`);
    this.idleDetector.onIdle(source => {
      if (completing) { idleAgain = true; return; }
      completing = true;
      void (async () => {
        if (!this.turnActive || this.stopped || !this.idleDetector?.programStatusAllowsIdle()) return;
        if (this.awaitingRecoveryTranscript && !this.interruptPending) return;
        // Streaming can pause with an old prompt still on screen. Only the
        // current footer counts; earlier busy text may remain in the answer.
        const footer = this.snapshot?.lastLine() ?? '';
        // Claude can hide its interrupt footer behind a paste hint. Its latest
        // status line still shows activity below the previous turn's duration.
        const activity = this.adapter.screenActivityPattern;
        const statusLine = activity ? this.snapshot?.viewportText().split('\n').reverse()
          .find(line => activity.test(line) || this.adapter.backgroundWaitPattern?.test(line) || this.adapter.completionPattern?.test(line)
            || this.adapter.screenCancelledPattern?.test(line)) : undefined;
        if (this.activeSubmission || (source !== 'program-status' && (this.adapter.isBusyScreen?.(this.snapshot?.viewportText() ?? '') || this.adapter.screenBusyPattern?.test(footer) || (statusLine && activity?.test(statusLine))))) {
          // Keep checking even if the next redraw only clears the footer.
          this.idleDetector?.reset();
          this.idleDetector?.seedReadyEvidence();
          return;
        }
        // 已有实质输出（CLI 在干活）→ 不受宽限期限制，idle 即完成。
        // 尚无实质输出 → 可能还在启动期（splash 屏静止），宽限期内禁止 completed，期满再判一次。
        if (source !== 'program-status' && !this.turnHasOutput) {
          const graceLeft = this.turnStartedAt + (this.timings.turnGraceMs ?? PtyCliDriver.TURN_GRACE_MS) - Date.now();
          if (graceLeft > 0) { this.retryIdleAfterGrace(graceLeft); return; }
        }
        // Publish the final JSONL record before Runtime closes the turn, even
        // when it was written between the tailer's polling ticks.
        const resolve = this.turnResolve;
        const outputAt = this.lastOutputAt;
        await this.transcript?.flush();
        if (backend !== this.backend || this.stopped || !this.turnActive || this.turnResolve !== resolve) return;
        // Preserve identity-before-completion ordering while large diagnostic
        // scans yield to output, timers and other sessions.
        await this.verifyPendingTranscriptLaunches();
        if (backend !== this.backend || this.stopped || !this.turnActive || this.turnResolve !== resolve) return;
        if (!this.idleDetector?.programStatusAllowsIdle()) return;
        // A message can enter the turn while the checks above are awaiting.
        if (this.steering || this.activeSubmission || this.verifyingContext || this.withdrawingInput || this.holdForQueuedInput()) {
          this.idleDetector.reset();
          this.idleDetector.seedReadyEvidence();
          return;
        }
        // A fallback during flush retires the old OSC completion and its
        // screen exemptions. The fallback's screen timer owns the next check.
        if (source === 'program-status' && !this.idleDetector.programStatusTerminal()) return;
        if (source !== 'program-status' && outputAt !== this.lastOutputAt) {
          this.idleDetector?.reset();
          this.idleDetector?.seedReadyEvidence();
          return;
        }
        if (this.holdForBackgroundWork(source === 'program-status' ? undefined : statusLine)) {
          this.idleDetector?.reset();
          this.idleDetector?.seedReadyEvidence();
          return;
        }
        const programError = this.idleDetector?.programStatusError();
        const turnError = this.transcript?.takeTurnError?.() ?? (programError ? { type: 'error' as const, data: { message: programError, code: 'CLI_PROGRAM_STATUS_ERROR' } } : undefined);
        const nativeCancelled = this.transcript?.takeInputCancellation?.() ?? false;
        // A native user receipt proves submission, while a PTY redraw only
        // proves screen activity. Keep the turn open if its assistant record
        // has not reached the transcript yet, even after a completion marker.
        if (this.adapter.capabilities.nativeInputReceipt && !this.turnHasTranscriptResult && !turnError && !nativeCancelled && !this.interruptPending
          && !this.adapter.screenCancelledPattern?.test(statusLine ?? '')) {
          this.awaitingTranscriptResult = true;
          return;
        }
        if (this.adapter.capabilities.nativeInputReceipt && this.transcript?.hasTurnTerminal
          && !this.transcript.hasTurnTerminal() && !turnError && !nativeCancelled && !this.interruptPending && !this.backgroundHoldExpired
          && !this.adapter.screenCancelledPattern?.test(statusLine ?? '')) {
          this.transcriptTerminalWaitAt ??= Date.now();
          const terminalDrainMs = this.timings.terminalDrainMs ?? 2_000;
          // Legacy Claude dialects omit terminal markers. After a bounded
          // drain window retain the existing output + completion-screen
          // contract; elapsed time is not an observed native terminal.
          if (this.transcript.requiresTurnTerminal || Date.now() - this.transcriptTerminalWaitAt < terminalDrainMs) {
            this.awaitingTranscriptResult = true;
            this.idleDetector?.reset(); this.idleDetector?.seedReadyEvidence();
            if (source === 'program-status' && !this.transcript.requiresTurnTerminal && !this.programStatusDrainTimer) {
              this.programStatusDrainTimer = setTimeout(() => {
                this.programStatusDrainTimer = undefined;
                if (backend !== this.backend || this.stopped || !this.turnActive || this.turnResolve !== resolve || !this.idleDetector?.programStatusTerminal()) return;
                this.idleDetector.reset();
                this.idleDetector.fireIdle();
              }, Math.max(1, terminalDrainMs - (Date.now() - this.transcriptTerminalWaitAt)));
              this.programStatusDrainTimer.unref();
            }
            this.checkRenderedCompletion();
            return;
          }
        }
        this.clearBackgroundHold();
        this.clearProgramStatusDrain();
        this.clearQueuedInputHold();
        this.turnActive = false;
        this.clearTurnDeadline();
        // The runtime fails a turn whose last step is not text but has no
        // reason to show; the CLI's own error record is that reason.
        if (turnError && !this.interruptPending) this.emitEvent(turnError);
        this.emitTurnUsage();
        this.reportUnusedSteering();
        this.emitEvent({ type: 'completed', data: { stopReason: this.interruptPending || nativeCancelled ? 'cancelled' : 'end_turn' } });
        this.interruptPending = false;
        this.turnResolve?.();
        this.turnResolve = null;
        this.turnReject = null;
      })().catch(error => {
        if (backend !== this.backend || !this.turnActive) return;
        this.failTurn(error instanceof Error ? error : new Error(String(error)));
      }).finally(() => {
        completing = false;
        if (idleAgain && this.turnActive && this.idleDetector?.programStatusTerminal()) {
          idleAgain = false;
          this.idleDetector.reset();
          this.idleDetector.fireIdle();
        } else idleAgain = false;
      });
    });

    // Backends retain bounded post-snapshot increments until this subscription.
    if (initial) await this.feedRecoveredScreen(initial.data);
    check();
    let parsingBytes = 0, refreshPendingBytes = 0, retryRefresh = false;
    const refreshPending: string[] = [];
    const notice = '\r\n[DutyDeck: terminal output exceeded its buffer; restoring the current screen.]\r\n';
    const refreshAfterGap = (droppedBytes: number) => {
      if (this.superseded(backend, generation)) return;
      this.idleDetector?.fallbackProgramStatus('terminal output gap may have lost status frames');
      this.emitEvent({ type: 'status', data: { state: 'terminal_output_gap', droppedBytes, message: 'At least this many terminal bytes were dropped; restoring the current screen.' } });
      if (this.refreshingScreen) { retryRefresh = true; return; }
      for (const cb of this.terminalSubscribers) cb(notice);
      this.refreshingScreen = true;
      const capture = async (): Promise<void> => {
        do {
          retryRefresh = false; refreshPending.length = 0; refreshPendingBytes = 0;
          const screen = await (backend.resyncOutput ? backend.resyncOutput(() => { refreshPending.length = 0; refreshPendingBytes = 0; retryRefresh = false; }) : backend.captureCurrentScreen?.());
          if (this.superseded(backend, generation)) return;
          if (retryRefresh) continue;
          if (screen === undefined || screen === null) return;
          // Keep the refresh single-flight through xterm parsing. Only one
          // bounded snapshot and one delta batch can be queued at a time.
          await this.feedRecoveredScreen('\x1bc' + screen);
          while (!retryRefresh && refreshPending.length && !this.superseded(backend, generation)) {
            const delta = refreshPending.join('');
            refreshPending.length = 0; refreshPendingBytes = 0;
            await this.feedRecoveredScreen(delta);
          }
          if (retryRefresh) continue;
          return;
        } while (!this.superseded(backend, generation));
      };
      void capture().catch(() => { /* The visible notice remains if recovery fails. */ }).finally(() => {
        if (!this.superseded(backend, generation)) this.refreshingScreen = false;
        refreshPending.length = 0; refreshPendingBytes = 0;
      });
    };
    backend.onOutputGap?.(refreshAfterGap);
    // The tailer must resolve the CLI's data dir from the environment the CLI
    // CHILD got, never the daemon's: mergedEnv strips CLAUDE_* from the child,
    // and agent.env may relocate CODEX_HOME / CLAUDE_CONFIG_DIR / HOME. Reading
    // the daemon's env instead watches a tree the CLI never writes to, and the
    // turn is then reported as "no final output" while the screen shows a
    // perfectly good answer.
    const native = this.profile?.extensions?.nativeSession;
    this.sampleClaudeNativeSession = native && rootIdentity && this.processProbe ? forceDiscovery => {
        if (this.superseded(backend, generation)) return;
        try {
          nativeResolver ??= native.createResolver(rootIdentity!, this.cwd, this.spawnEnv(), this.processProbe!, this.timings.nativeDiscoveryRetryMs);
          const source = nativeResolver.resolve(forceDiscovery);
          this.claudeNativeSelectionVerified = !!source;
          return source;
        } catch { this.claudeNativeSelectionVerified = false; return undefined; }
      } : undefined;
    this.transcript = createTranscriptTailer(this.adapter.id, {
      cwd: this.cwd,
      nativeSessionId: this.imported?.nativeSessionId,
      nativeSessionPath: this.claudeResumeSource && this.profile?.extensions?.nativeSession?.resume(this.claudeResumeSource, this.cwd, this.spawnEnv()) ? this.claudeResumeSource.verifiedPath ?? undefined : undefined,
      nativeSession: this.sampleClaudeNativeSession,
      onNativeSession: source => {
        if (this.superseded(backend, generation)) return;
        this.cliSessionId = source.resumable ? source.nativeSessionId : undefined;
        const observation = this.transcriptSources.recordNativeSession(source);
        if (observation.observationId !== this.claudeResumeSource?.observationId) this.claudeSourceConfirmed = false;
        this.claudeResumeSource = observation;
      },
      onNativeSessionSwitch: () => {
        if (this.superseded(backend, generation)) return;
        const error = new DriverRecoveryError('Claude changed its native session during this attempt; its outcome remains unknown and input was not resent');
        if (this.turnActive) {
          this.cancelActiveSubmission(error);
          this.turnActive = false; this.preparedTurnId = undefined;
          this.clearTurnDeadline(); this.clearRenderedCompletion(); this.clearBackgroundHold(); this.clearProgramStatusDrain();
          this.turnReject?.(error); this.turnResolve = null; this.turnReject = null;
        }
        this.emitEvent({ type: 'status', data: { state: 'native_session_changed', message: 'Claude switched its native session. The previous attempt was not replayed.' } });
      },
      env: this.spawnEnv(),
      // Claude keys its transcript directory by cwd ALONE, so two dutydeck
      // sessions in one repo share it. Without the session id the tailer
      // resolves by recency and picks up a sibling's transcript — the timeline
      // then shows another session's answer, or the turn is failed as "no
      // final output" while our own transcript sits on disk, correct and
      // unread. Sources that cannot be session-scoped ignore this.
      sessionId: this.sessionId,
    });
    if (restoreTranscript) this.transcript?.restore(restoreTranscript, this.steeredInputs.map(input => input.digest));
    if (restoreTranscript && this.verifyingContext) {
      // Armed before the first read: Claude may have recorded everything while no driver was attached.
      const { submitted, controller } = this.verifyingContext;
      this.verifyingContext.outcome = this.transcript?.waitForPromptHooks?.(submitted, controller.signal);
      // best-effort: observe rejection until verifyRecoveredContext consumes it.
      void this.verifyingContext.outcome?.catch(() => {});
    }

    const programStatusParser = this.usesProgramStatus ? new ProgramStatusFramingStream() : undefined;
    backend.onData(data => {
      if (backend !== this.backend || this.stopped) return;
      if (programStatusParser) {
        const parts = programStatusParser.feed(data);
        // Update authority before any screen timer or asynchronous renderer sees this batch.
        for (const part of parts) {
          if (part.type !== 'status') continue;
          const event = part.event;
          if (event.app !== 'claude-code') continue;
          if (this.turnActive) this.turnHasOutput = true;
          console.info(`[dutydeck] session=${this.sessionId} OSC7501 state=${event.state} kind=${event.kind ?? '-'} at=${Date.now()}`);
          this.clearProgramStatusRecovery();
          // Snapshot disk bytes synchronously: a final already written before
          // this busy edge must not overturn it when a later poll reads it.
          if (event.state === 'working' || event.state === 'blocked') {
            this.programStatusBusyWatermark = this.transcript?.captureWatermark?.();
            this.programStatusNativeTerminalSeen = this.transcript?.turnTerminalRevision?.()
              ?? (this.transcript?.hasTurnTerminal?.() ? 0 : undefined);
          }
          this.idleDetector?.observeProgramStatus(event);
          if (this.turnActive && this.idleDetector?.programStatusActive()) {
            const block = this.idleDetector.programStatusBlock();
            const waiting = block !== undefined;
            if (waiting) this.humanWaits.add('osc7501');
            else { if (this.humanWaits.delete('osc7501')) this.lastProgressAt = Date.now(); }
            // Hooks remain the only producer of actionable approval items.
            this.emitEvent({ type: 'status', data: { state: 'program_status', source: 'osc7501', programState: block ? 'blocked' : event.state, kind: block?.kind ?? event.kind, message: block?.msg ?? event.msg } });
          }
        }
        data = parts.filter(part => part.type === 'data').map(part => part.text).join('');
        if (!data) return;
      }
      const bytes = Buffer.byteLength(data);
      if (this.refreshingScreen) {
        if (retryRefresh) return;
        refreshPendingBytes += bytes;
        if (refreshPendingBytes > 256 * 1024) {
          refreshPending.length = 0; refreshPendingBytes = 0;
          refreshAfterGap(bytes);
        } else refreshPending.push(data);
        return;
      }
      // xterm parses asynchronously: bound its in-flight write queue as well.
      if (parsingBytes + bytes > 256 * 1024) { refreshAfterGap(bytes); return; }
      this.lastOutputAt = Date.now();
      this.screenRevision++;
      this.feedIdleDetector(data);
      const snapshot = this.snapshot;
      if (snapshot) {
        parsingBytes += bytes;
        // 输出判定要在这一块刚解析完时做：promise 兑现时同批后面的块已经解析，CLI 很快重绘回输入框就看不到这块输出了。
        let output = false;
        void snapshot.writeAndFlush(data, () => {
          if (this.snapshot === snapshot && this.backend === backend) output = this.detectTurnOutput();
        }).then(() => {
          if (this.snapshot === snapshot && this.backend === backend) { if (output) this.checkRenderedCompletion(); this.noteScreenProgress(); }
        }).catch(() => { /* A disposed renderer belongs to an old attachment. */ }).finally(() => { parsingBytes -= bytes; });
      }
      for (const cb of this.terminalSubscribers) cb(data);
      this.scheduleRawTerminal();
      // 自己提交的轮次由 noteTurnOutput 按渲染后的屏幕判定：提示词回显和重绘不算输出。
      if (this.turnActive && !this.turnEcho) this.turnHasOutput = true;
    });
    backend.onExit(code => {
      const alreadyReported = this.exitReported;
      const draining = this.handleExit(code, backend);
      if (!alreadyReported && backend === this.backend) this.exitDrain = draining;
    });
    backend.persistent?.onDisconnect?.(error => {
      if (backend !== this.backend || this.stopped) return;
      this.cancelActiveSubmission(error);
      this.turnWriteReject = null;
      if (this.turnActive) {
        this.failTurn(new DriverRecoveryError(error.message));
      }
      this.teardownWiring();
      this.emitEvent({ type: 'status', data: { state: 'terminal_disconnected', message: error.message } });
    });
    check();

    if (this.transcript) {
      this.transcript.onEvent(e => {
        // Proactive maintenance finishes only after terminal recovery; its
        // transcript boundary is evidence, not a second completion event.
        if (this.maintenanceActive && e.type === 'status' && e.data?.state === 'compaction' && e.data.phase === 'completed') return;
        // Only an active, submitted input or the recovered input receipt can
        // attribute a transcript snapshot to this execution. Idle scans are session facts.
        if (e.type === 'status' && e.data?.state === 'background_work') {
          if (!this.turnActive || this.activeSubmission && !this.activeSubmission.businessInputStarted) {
            const { receiptInputId: _, ...data } = e.data;
            this.emitEvent({ ...e, data });
          } else this.emitEvent(e);
          return;
        }
        // A background follow-up neither proves nor answers the active turn.
        if (isBackgroundFollowup(e)) { this.emitEvent(e); return; }
        this.noteTurnProgress(e);
        // 标记本轮已有实质输出或结构化失败，解除 idle 闸门。
        if (e.type === 'text' || e.type === 'thinking' || e.type === 'tool_call' || e.type === 'tool_result' || e.type === 'error') {
          this.turnHasOutput = true;
          if (this.turnActive) {
            this.turnHasTranscriptResult = e.type === 'text' || e.type === 'error';
            this.transcriptTerminalWaitAt = undefined;
          }
          this.awaitingRecoveryTranscript = false;
        }
        this.emitEvent(e);
        // The idle callback may have flushed an empty transcript before this
        // poll. Publish the event first, then retry existing screen evidence;
        // no additional PTY redraw is required and the original turn owns it.
        if (this.turnActive && this.awaitingTranscriptResult && this.turnHasTranscriptResult) {
          this.awaitingTranscriptResult = false;
          this.retryIdleFromTranscript();
        }
      });
      this.transcript.onProgress?.(() => {
        if (backend !== this.backend || this.stopped || !this.turnActive || this.failLostSteering()) return;
        const nativeTerminal = this.transcript?.requiresTurnTerminal && this.transcript.hasTurnTerminal?.();
        if (!this.transcript?.turnTerminalRevision && !this.transcript?.hasTurnTerminal?.()) this.programStatusNativeTerminalSeen = undefined;
        this.recoverProgramStatusFromTranscript();
        if (this.completeInputError() || (!this.awaitingTranscriptResult && !nativeTerminal && !this.idleDetector?.programStatusTerminal())) return;
        // Claude's API errors are held until completion rather than emitted
        // as model output. A newly read error must retry the same idle guard.
        this.retryIdleFromTranscript();
      });
      this.transcript.onInputContinued?.(steered => { if (backend === this.backend && !this.stopped) this.continueTurn(steered); });
      this.transcript.start();
    }
  }

  /** Re-run the idle guard after new transcript evidence, keeping a prompt the PTY already showed. */
  private retryIdleFromTranscript(): void {
    // The renderer parses asynchronously, so the viewport can still lag the
    // final prompt the idle detector has seen. Dropping that evidence would
    // leave a CLI that prints nothing more stuck in this turn forever.
    const ready = this.idleDetector?.hasReadyEvidence() === true;
    this.idleDetector?.reset();
    this.checkRenderedCompletion();
    if (this.idleDetector?.programStatusTerminal()) this.idleDetector.fireIdle();
    if (!this.adapter.completionPattern && (ready || this.adapter.readyPattern?.test(this.snapshot?.viewportText() ?? ''))) {
      this.idleDetector?.seedReadyEvidence();
    }
  }

  private recoverProgramStatusFromTranscript(): void {
    // Only a terminal bound to this exact native input can replace a lost OSC
    // edge. Drain time and silence are not terminal evidence. Allow the normal
    // OSC terminal to arrive first; any new frame cancels this recovery.
    const eligible = () => this.turnActive && (this.turnInputConfirmed || this.transcript?.hasRecoveredInput?.() === true) && !this.activeSubmission
      && this.programStatusBusyWatermark !== undefined
      && this.transcript?.hasTurnTerminalAfter?.(this.programStatusBusyWatermark) === true
      && this.programStatusNativeTerminalSeen !== (this.transcript.turnTerminalRevision?.() ?? 0)
      && this.hookPermissions.size === 0 && !this.awaitingAnswer?.()
      && ![...this.humanWaits].some(id => id !== 'osc7501')
      && !this.transcript.pendingBackgroundWork?.()
      && this.idleDetector?.programStatusActive() && !this.idleDetector.programStatusAllowsIdle();
    if (this.programStatusRecoveryTimer || !eligible()) return;
    const backend = this.backend, resolve = this.turnResolve;
    this.programStatusRecoveryTimer = setTimeout(() => {
      this.programStatusRecoveryTimer = undefined;
      if (this.stopped || this.backend !== backend || this.turnResolve !== resolve || !eligible()) return;
      // Consume this proof once. A newer busy edge must not be overturned by
      // the same terminal on a later metadata poll or across an async flush.
      this.programStatusNativeTerminalSeen = this.transcript?.turnTerminalRevision?.() ?? 0;
      this.idleDetector!.fallbackProgramStatus('current native transcript terminal recovered a missing OSC terminal edge');
      this.idleDetector!.fireIdle();
    }, 1_000);
    this.programStatusRecoveryTimer.unref();
  }

  private clearProgramStatusRecovery(): void {
    if (this.programStatusRecoveryTimer) clearTimeout(this.programStatusRecoveryTimer);
    this.programStatusRecoveryTimer = undefined;
  }

  /** Token usage the transcript recorded for this turn; ahead of `completed`, as the ACP driver does. */
  private emitTurnUsage(): void {
    const usage = this.transcript?.takeTurnUsage?.();
    if (usage) this.emitEvent(usage);
  }

  private completeInputError(): boolean {
    if (!this.idleDetector?.programStatusAllowsIdle() || this.steering || this.verifyingContext || this.transcript?.hasQueuedInput?.()) return false;
    if (!this.turnActive || !(this.turnInputConfirmed || this.transcript?.hasRecoveredInput?.()) || this.interruptPending) return false;
    const error = this.transcript?.takeInputError?.();
    const cancelled = this.transcript?.takeInputCancellation?.() ?? false;
    if (!error && !cancelled) return false;
    this.turnActive = false;
    this.preparedTurnId = undefined;
    this.clearTurnDeadline(); this.clearRenderedCompletion(); this.clearBackgroundHold();
    if (error && !cancelled) this.emitEvent(error);
    this.emitTurnUsage();
    this.reportUnusedSteering();
    this.emitEvent({ type: 'completed', data: { stopReason: cancelled ? 'cancelled' : 'end_turn' } });
    this.turnResolve?.();
    this.turnResolve = null; this.turnReject = null;
    return true;
  }

  private startTurnDeadline(): void {
    this.clearTurnDeadline();
    this.lastProgressAt = Date.now();
    this.activityRecords.clear(); this.humanWaits.clear();
    this.backgroundEvidenceUntil = this.lastProgressAt + PtyCliDriver.BACKGROUND_HOLD_MS;
    this.screenProgress = '';
    void this.turnCpu.active(this.processIds());
    this.scheduleTurnDeadline();
  }

  private clearTurnDeadline(): void {
    this.clearProgramStatusRecovery();
    if (this.turnDeadlineTimer) clearTimeout(this.turnDeadlineTimer);
    this.turnDeadlineTimer = undefined;
  }

  private scheduleTurnDeadline(): void {
    const timeout = Math.round(this.agent.timeout * 1000);
    if (!Number.isFinite(timeout) || timeout <= 0) return;
    // Rescheduling inactivity is not a turn boundary: preserve an independent
    // native-terminal recovery which may be waiting for its OSC grace period.
    if (this.turnDeadlineTimer) clearTimeout(this.turnDeadlineTimer);
    this.turnDeadlineTimer = undefined;
    const waiting = this.awaitingAnswer?.() || this.humanWaits.size > 0 || this.screenWaitsForHuman();
    const remaining = waiting ? timeout : Math.max(1, this.lastProgressAt + timeout - Date.now());
    this.turnDeadlineTimer = setTimeout(() => {
      this.turnDeadlineTimer = undefined;
      if (!this.turnActive || this.stopped) return;
      const waiter = this.turnReject;
      void (async () => {
        if (this.awaitingAnswer?.() || this.humanWaits.size || this.screenWaitsForHuman()
          || (!this.backgroundHoldExpired && (this.backgroundHoldTimer !== undefined
            || (Date.now() < this.backgroundEvidenceUntil && (this.transcript?.pendingBackgroundWork?.() ?? 0) > 0)))
          || await this.turnCpu.active(this.processIds())) this.lastProgressAt = Date.now();
        if (!this.turnActive || this.stopped || this.turnReject !== waiter) return;
        if (Date.now() < this.lastProgressAt + timeout) { this.scheduleTurnDeadline(); return; }
        const error = new DriverRecoveryError(`PTY turn has no verified activity for ${this.agent.timeout} seconds; original process preserved for recovery`, AGENT_IDLE_TIMEOUT);
        // 和 ACP 的无进展超时同一个原因码：带分钟数的 error 先于本轮结束投递。
        const timeoutMinutes = Math.max(1, Math.round(this.agent.timeout / 60));
        const idle: AgentIdleTimeoutData = { message: `${timeoutMinutes} 分钟没有任何输出，已停止`, code: AGENT_IDLE_TIMEOUT, timeoutMinutes, retryable: true };
        this.emitEvent({ type: 'error', data: idle });
        this.turnActive = false;
        this.cancelActiveSubmission(error);
        this.turnReject?.(error); this.turnReject = null; this.turnResolve = null;
        this.emitEvent({ type: 'status', data: { state: 'turn_timeout', timeoutSeconds: this.agent.timeout, message: error.message } });
      })().catch(error => {
        if (!this.turnActive || this.turnReject !== waiter) return;
        this.turnActive = false;
        this.turnReject?.(new DriverRecoveryError(String(error))); this.turnReject = null; this.turnResolve = null;
      });
    }, remaining);
    this.turnDeadlineTimer.unref();
  }

  private screenWaitsForHuman(): boolean {
    const footer = this.snapshot?.viewportText().split('\n').slice(-12).join('\n') ?? '';
    return /(?:Permission required|Do you want to (?:proceed|allow)|Waiting for (?:your|user) (?:answer|response)|Answer the question|Enter to select)/i.test(footer)
      && /[❯›]|(?:yes|allow|deny|answer|waiting)/i.test(footer);
  }

  /** Idle detection is advisory: a detector failure stays busy and must never discard the underlying terminal bytes. */
  private feedIdleDetector(data: string): void {
    try { this.idleDetector?.feed(data); }
    catch { this.idleDetector?.dispose(); this.idleDetector = undefined; }
  }

  /** 输出块很密而整屏转文本较贵，这里只服务分钟级的卡住检测：标脏后最多每 200ms 算一次，间隔内的变化由尾沿补算。 */
  private noteScreenProgress(): void {
    if (!this.turnActive || this.screenProgressTimer) return;
    const wait = this.screenProgressCheckedAt + PtyCliDriver.SCREEN_PROGRESS_INTERVAL_MS - Date.now();
    if (wait <= 0) { this.checkScreenProgress(); return; }
    this.screenProgressTimer = setTimeout(() => { this.screenProgressTimer = undefined; this.checkScreenProgress(); }, wait);
    this.screenProgressTimer.unref();
  }

  private noteTurnOutput(): void {
    if (this.detectTurnOutput()) this.checkRenderedCompletion();
  }

  /** 逐块判定而不节流：转瞬即逝的状态行也算输出；找到输出后不再判定。 */
  private detectTurnOutput(): boolean {
    const echo = this.turnEcho;
    if (!this.turnActive || this.turnHasOutput || !echo) return false;
    if (!(this.snapshot?.viewportText().split('\n') ?? []).some(line => isTurnOutputLine(line, echo, this.adapter.readyPattern))) return false;
    this.turnHasOutput = true;
    return true;
  }

  private checkScreenProgress(): void {
    this.screenProgressCheckedAt = Date.now();
    if (!this.turnActive) return;
    // Animation, spinner counters and footer time changes are not progress.
    const lines = this.snapshot?.viewportText().split('\n').map(line => line.trim()) ?? [];
    const text = lines.filter(line => line && !/[✻✽✶✳⏺⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]|esc to interrupt|\b(?:thinking|working|running|loading|tokens?|seconds?)\b|[\d.]+s\b/i.test(line)).join('\n');
    if (text && text !== this.screenProgress) { this.screenProgress = text; this.lastProgressAt = Date.now(); }
  }

  private noteTurnProgress(event: NormalizedDriverEvent): void {
    if (!this.turnActive) return;
    const data = event.data;
    if (event.type === 'permission_request') {
      if ((data.status ?? 'pending') === 'pending') this.humanWaits.add(String(data.id));
      else if (this.humanWaits.delete(String(data.id))) this.lastProgressAt = Date.now();
    }
    if (event.type === 'tool_call' && (data.name === 'AskUserQuestion' || /dutydeck.*relay.*ask/.test(String(data.input?.command ?? '')))) this.humanWaits.add(String(data.id));
    if (event.type === 'tool_result') this.humanWaits.delete(String(data.id));
    if (event.type === 'text' || event.type === 'thinking') {
      if (typeof data.text === 'string' && data.text.trim()) this.lastProgressAt = Date.now();
      return;
    }
    if (event.type !== 'tool_call' && event.type !== 'tool_result') return;
    const key = createHash('sha256').update(JSON.stringify([event.type, data.id, data.name, data.input, data.status, data.output])).digest('hex');
    if (this.activityRecords.has(key)) return;
    if (this.activityRecords.size >= 1000) this.activityRecords.delete(this.activityRecords.values().next().value!);
    this.activityRecords.add(key); this.lastProgressAt = Date.now();
  }

  private teardownWiring(): void {
    this.clearProgramStatusRecovery();
    this.clearProgramStatusDrain();
    this.clearTurnDeadline();
    this.wiringGeneration++;
    this.refreshingScreen = false;
    if (this.idleDetector) {
      this.idleDetector.dispose();
      this.idleDetector = undefined;
    }
    if (this.transcript) {
      this.transcript.stop();
      this.transcript = undefined;
    }
    if (this.rawTerminalTimer) {
      clearTimeout(this.rawTerminalTimer);
      this.rawTerminalTimer = undefined;
    }
    this.clearRenderedCompletion();
    this.clearQueuedInputHold();
    this.clearBackgroundHold();
    this.clearGraceRetry();
  }

  private async handleExit(code: number | null, source?: SessionBackend): Promise<void> {
    // 只认「当前后端」的退出。respawn 会 kill 旧后端再换新的，被 kill 的旧后端
    // 的 exit 是我们自己造成的退场，不是 agent 崩溃——上报它会让 runtime 把会话
    // 打成 failed（真实环境实测：resume 返回 200 后立刻 status=failed /
    // "Agent exited with code 129"（SIGHUP），之后 send 全部 409 INVALID_STATE），
    // 而此时新进程其实已经正常起来了。
    //
    // 按「事件来自哪个后端实例」判断，而不是时间窗：kill() 只发信号，exit 由
    // node-pty 在后续 tick 才回调，任何时长的窗口都是猜。后端实例是确定性依据。
    if (source !== undefined && source !== this.backend) return;
    if (this.exitReported) return;
    this.exitReported = true;
    this.stopped = true;
    const exitError = new Error(`Agent exited with code ${code}`);
    this.maintenanceExitResolve?.();
    if (this.maintenanceActive) {
      this.maintenanceActive.cancelError ??= exitError;
      this.maintenanceActive.controller.abort(exitError);
    }
    this.transcriptVerification?.controller.abort();
    // Exit is already a fact: release turn/receipt waiters before the tail
    // barriers. The renderer drain below still owns final persistence and the
    // public exit callback, but must not hold cancellation behind fake timers,
    // backpressure, or a slow transcript.
    if (this.turnActive) {
      this.reportUnusedSteering();
      this.turnActive = false;
      this.awaitingRecoveryTranscript = false;
      this.turnReject?.(exitError);
      this.turnResolve = null;
      this.turnReject = null;
    }
    this.cancelActiveSubmission(exitError);
    this.turnWriteReject = null;
    const exitingBackend = this.backend;
    const exitingSnapshot = this.snapshot;
    await this.transcript?.flush().catch(error => this.warnCaught('handleExit.flushTranscript', error));
    // xterm parses asynchronously. Drain every write accepted from this
    // backend, then persist the final changed screen before teardown cancels
    // the trailing timer. A replacement backend owns its own exit and screen.
    await exitingSnapshot?.writeAndFlush('').catch(error => this.warnCaught('handleExit.flushSnapshot', error));
    if (this.backend !== exitingBackend || this.snapshot !== exitingSnapshot) return;
    this.flushRawTerminal(exitingSnapshot);
    this.teardownWiring();
    if (!this.backend.persistent || await this.backend.persistent.exitedAfterDisconnect()) {
      this.claudeSettings?.cleanup();
    }
    this.exitCallback(code);
  }

  /** trailing-edge 节流：200ms 窗口内只发一次，且屏幕文本没变就不发。 */
  private scheduleRawTerminal(): void {
    if (this.rawTerminalTimer) return;
    const timer = setTimeout(() => {
      this.rawTerminalTimer = undefined;
      this.flushRawTerminal();
      this.checkRenderedCompletion();
    }, RAW_TERMINAL_THROTTLE_MS);
    timer.unref();
    this.rawTerminalTimer = timer;
  }

  private flushRawTerminal(snapshot = this.snapshot): void {
    if (this.rawTerminalTimer) {
      clearTimeout(this.rawTerminalTimer);
      this.rawTerminalTimer = undefined;
    }
    const text = snapshot?.text() ?? '';
    if (text === this.lastRawTerminalText) return;
    this.lastRawTerminalText = text;
    // screen：整屏快照，新帧取代旧帧；账本只保留每轮最近几帧的内容。
    this.emitEvent({ type: 'raw_terminal', data: { text, screen: true } });
  }

  private clearGraceRetry(): void {
    if (this.graceRetryTimer) clearTimeout(this.graceRetryTimer);
    this.graceRetryTimer = undefined;
  }

  /** 宽限期内压下的空闲：之后没有新输出时空闲检测不会再触发，期满按同一屏幕再判一次。 */
  private retryIdleAfterGrace(delay: number): void {
    this.clearGraceRetry();
    const detector = this.idleDetector, resolve = this.turnResolve, outputAt = this.lastOutputAt;
    this.graceRetryTimer = setTimeout(() => {
      this.graceRetryTimer = undefined;
      // 期间有新输出时由空闲检测自己重新判定。
      if (this.stopped || !this.turnActive || this.turnResolve !== resolve || this.idleDetector !== detector || this.lastOutputAt !== outputAt) return;
      detector?.reset();
      detector?.fireIdle();
    }, delay);
    this.graceRetryTimer.unref();
  }

  private clearProgramStatusDrain(): void {
    if (this.programStatusDrainTimer) clearTimeout(this.programStatusDrainTimer);
    this.programStatusDrainTimer = undefined;
  }

  private clearRenderedCompletion(): void {
    if (this.renderedCompletionTimer) {
      clearTimeout(this.renderedCompletionTimer);
      this.renderedCompletionTimer = undefined;
    }
  }

  private hasRenderedCompletionEvidence(): boolean {
    if (!this.turnActive || this.awaitingRecoveryTranscript || this.activeSubmission) return false;
    if (!this.turnHasOutput) return false;
    const completion = this.adapter.completionPattern;
    if (!completion) return false;
    const activity = this.adapter.screenActivityPattern;
    const lines = (this.snapshot?.viewportText() ?? '').split('\n').reverse();
    const statusLine = activity
      ? lines.find(line => activity.test(line) || this.adapter.backgroundWaitPattern?.test(line) || completion.test(line))
      : lines.find(line => completion.test(line));
    if (!statusLine || !completion.test(statusLine) || (activity && activity.test(statusLine))) return false;
    const footer = this.snapshot?.lastLine() ?? '';
    if (this.adapter.isBusyScreen?.(this.snapshot?.viewportText() ?? '') || this.adapter.screenBusyPattern?.test(footer)) return false;
    return true;
  }

  /** 当增量 ANSI 重绘导致原始 chunk 未包含完整完成标记时，从已重构的当前视口探测完成证据。 */
  private checkRenderedCompletion(): void {
    if (!this.hasRenderedCompletionEvidence()) {
      this.clearRenderedCompletion();
      return;
    }
    if (!this.renderedCompletionTimer) {
      const timer = setTimeout(() => {
        this.renderedCompletionTimer = undefined;
        this.checkRenderedCompletionFinal();
      }, 500);
      timer.unref();
      this.renderedCompletionTimer = timer;
    }
  }

  private checkRenderedCompletionFinal(): void {
    if (!this.hasRenderedCompletionEvidence()) return;
    this.idleDetector?.fireIdle();
  }

  /**
   * Claude 在后台子 agent 回报前就结束主轮：屏幕最下面的状态行是
   * `✻ Waiting for 1 background agent to finish`，transcript 的 turn_duration
   * 记录带 pendingBackgroundAgentCount。回报到达后 CLI 自己再开一轮续写结果，
   * 所以这期间的空闲不是本轮结束。两路任一仍在等就推迟 completed，直到续写
   * 那一轮结束；中断不等，BACKGROUND_HOLD_MS 后也不再等。
   */
  private holdForBackgroundWork(statusLine: string | undefined): boolean {
    if (this.interruptPending || this.backgroundHoldExpired) return false;
    const screenWaiting = statusLine !== undefined && this.adapter.backgroundWaitPattern?.test(statusLine) === true;
    if (!screenWaiting && this.transcript?.hasIndependentBackgroundWork?.()) return false;
    if (!screenWaiting && !this.transcript?.pendingBackgroundWork?.()) return false;
    if (!this.backgroundHoldTimer) {
      const timer = setTimeout(() => {
        this.backgroundHoldExpired = true;
        this.idleDetector?.fireIdle();
      }, PtyCliDriver.BACKGROUND_HOLD_MS);
      timer.unref();
      this.backgroundHoldTimer = timer;
    }
    return true;
  }

  private clearBackgroundHold(): void {
    if (this.backgroundHoldTimer) {
      clearTimeout(this.backgroundHoldTimer);
      this.backgroundHoldTimer = undefined;
    }
    this.backgroundHoldExpired = false;
  }

  private sessionContext(): AdapterSessionContext {
    return {
      sessionId: this.sessionId,
      command: this.agent.command,
      cwd: this.cwd,
      model: this.agent.model,
      codexProfile: this.agent.codexProfile,
      reasoningEffort: this.agent.reasoningEffort,
      permissionMode: this.spawnPermissionMode,
      ...(this.imported?.pinPermissionMode ? { pinPermissionMode: true } : {}),
      env: this.agent.env,
      ...(this.planGuardSupported ? { planGuardCommand: this.claudeSettings?.planGuardCommand() } : {}),
    };
  }

  private persistentBackend(): PersistentSessionBackend | undefined { return this.backend.persistent; }

  private async reattach(original: PersistentSessionBackend, detachCurrent: boolean, restoreTranscript?: DriverTurnRecovery['transcript']) {
    this.backendAcquisitionPossible = true;
    this.teardownWiring();
    const backend = original.attachmentTarget(this.log);
    if (backend !== original && detachCurrent) await original.detach();
    this.backend = backend;
    const generation = this.wiringGeneration;
    await backend.reattach({ cols: DEFAULT_COLS, rows: DEFAULT_ROWS });
    if (this.superseded(backend, generation)) throw new Error('PTY recovery cancelled by lifecycle change');
    await this.wire(backend, restoreTranscript);
  }

  /** Feed a point-in-time tmux capture through the same snapshot and idle
   * machinery as pipe-pane bytes, without treating it as new PTY output. */
  private async feedRecoveredScreen(screen: string): Promise<void> {
    const snapshot = this.snapshot;
    this.feedIdleDetector(screen);
    for (const cb of this.terminalSubscribers) cb(screen);
    await snapshot?.writeAndFlush(screen);
    if (this.snapshot !== snapshot || this.stopped) return;
    this.noteTurnOutput();
    this.noteScreenProgress();
    this.scheduleRawTerminal();
  }

  /** readSubmissionScreen / beginExpandedSubmissionInput 读到的驱动实时状态。 */
  private get submissionScreenHost(): SubmissionScreenHost {
    const driver = this;
    return {
      get profile() { return driver.profile; },
      get adapterId() { return driver.adapter.id; },
      get backend() { return driver.backend; },
      get snapshot() { return driver.snapshot; },
      get screenRevision() { return driver.screenRevision; },
      get wiringGeneration() { return driver.wiringGeneration; },
      get log() { return driver.log; },
      get sessionId() { return driver.sessionId; },
    };
  }

  private readSubmissionScreen(target: SessionBackend & Partial<PtyLike>, requireInputCursor = false, allowCompactHiddenCursor = false, onCursor?: (row: number) => void): Promise<string> {
    return readSubmissionScreen(this.submissionScreenHost, target, requireInputCursor, allowCompactHiddenCursor, onCursor);
  }

  private beginExpandedSubmissionInput(target: SessionBackend & Partial<PtyLike>, requestedColumns: number, requestedRows: number): Promise<() => Promise<void>> {
    return beginExpandedSubmissionInput(this.submissionScreenHost, target, requestedColumns, requestedRows);
  }

  /** Wrap the intentionally-small adapter PTY surface per submission. The
   * real Claude adapter awaits between its keyed chunks and Enter, so
   * checking only before writeInput is insufficient after daemon detach. */
  private submissionBackend(submission: { cancelError?: Error; pending?: Promise<unknown>; writesSettled?: boolean; wiringGeneration?: number; composerWritten?: boolean; submitted?: boolean } & TurnSubmission, owner: 'turn' | 'maintenance' | 'maintenance-cleanup' = 'turn'): PtyLike {
    const target = this.backend as SessionBackend & Partial<PtyLike>;
    const check = () => {
      if (owner !== 'maintenance-cleanup' && submission.cancelError) throw submission.cancelError;
      if (this.stopped) throw new Error('Driver stopped');
      const active = owner === 'turn' ? this.activeSubmission === submission : this.maintenanceActive === submission;
      if (!active || this.backend !== target || owner !== 'turn' && this.wiringGeneration !== submission.wiringGeneration) throw new Error('PtyCliDriver: submission is no longer active');
    };
    const guarded = <T>(write: () => T | Promise<T>, maintenanceInput?: 'text' | 'enter', terminalInput = false, finalEnter = false): Promise<T> => {
      this.noteInput();
      check();
      const previous = submission.pending ?? Promise.resolve();
      // Cleanup is a new, separately guarded operation. It must wait for the
      // cancelled paste to settle without inheriting that paste's rejection.
      const predecessor = owner === 'maintenance-cleanup' ? previous.catch(() => {}) : previous;
      const operation = predecessor.then(async () => {
        check();
        if (owner === 'maintenance-cleanup') {
          let screen = '';
          try { screen = await this.readSubmissionScreen(target, true); }
          catch (error) { this.warnCaught('submissionBackend.captureCleanupScreen', error); }
          if (!this.maintenanceComposerIsOwned(submission as NonNullable<PtyCliDriver['maintenanceActive']>, true, screen)) {
            throw new Error('Compaction cleanup blocked: the current composer is no longer the owned /compact draft');
          }
        }
        if (owner === 'maintenance' && maintenanceInput) {
          const maintenance = submission as NonNullable<PtyCliDriver['maintenanceActive']>;
          if (maintenanceInput === 'enter' && !await this.waitForMaintenanceRawWrites(maintenance)) {
            maintenance.terminalWriteConflict = true;
            throw new Error('Terminal input remained in flight before the compaction Enter');
          }
          await this.assertMaintenanceWrite(maintenance, maintenanceInput === 'enter');
          if (maintenanceInput === 'enter') maintenance.submitted = true;
          else maintenance.composerWritten = true;
          // Safety checks have passed and the next await can put bytes in the
          // terminal. Only this point authorizes a later maintenance Ctrl-C.
          maintenance.terminalWriteAttempted = true;
        }
        // The turn can end, or start waiting for a person, between two keys.
        if (submission.steering && terminalInput && !this.acceptsSteering()) throw new Error('The running turn no longer accepts this steered message');
        if (owner === 'turn' && finalEnter) {
          submission.beforeFinalEnter?.();
          submission.finalEnterIssued = true;
        }
        const typing = owner === 'turn' && terminalInput && submission.businessInputStarted;
        if (typing) {
          submission.terminalWriteAttempted = true;
          submission.terminalWrites = (submission.terminalWrites ?? 0) + 1;
        }
        const writeStartedAt = Date.now();
        const result = await write();
        if (typing) submission.writeMs = (submission.writeMs ?? 0) + Date.now() - writeStartedAt;
        check();
        if (result === false) throw new DriverRecoveryError('PTY backend rejected input; original process preserved', 'DRIVER_RESULT_UNKNOWN');
        if (owner === 'turn' && finalEnter) submission.submitted = true;
        return result;
      });
      submission.pending = operation;
      if (owner !== 'turn') {
        submission.writesSettled = false;
        const settled = () => { if (submission.pending === operation) submission.writesSettled = true; };
        void operation.then(settled, settled);
      }
      // best-effort: observe rejection if the adapter does not await its write.
      void operation.catch(() => {});
      return operation;
    };
    const proxy: PtyLike = {
      write: data => guarded(() => target.write(data), owner === 'maintenance' ? data === '\r' ? 'enter' : 'text' : undefined, true),
      submitInput: () => guarded(() => target.sendSpecialKeys ? target.sendSpecialKeys!('Enter') : target.write('\r'), owner === 'maintenance' ? 'enter' : undefined, true, owner === 'turn'),
      lastOutputAt: () => { check(); return this.lastOutputAt; },
      processKey: target,
      noteCheck: ms => { submission.checkMs = (submission.checkMs ?? 0) + ms; },
      // Input authorization always uses a fresh management read where the
      // backend offers one. Herdr ANSI is rendered before parsing, never
      // replaced by the asynchronous mirror.
      readScreen: onCursor => guarded(() => {
        if (this.adapter.id === 'codex' && (this.terminalWrites > 0 || !this.rawInputRecovered())) return '';
        return this.readSubmissionScreen(target,
          owner === 'maintenance-cleanup' || Boolean((submission.terminalWriteAttempted || submission.composerWritten) && !submission.discarding),
          owner === 'maintenance', owner === 'turn' ? onCursor : undefined);
      }),
    };
    if (terminalScreens[target.kind].paneGeometry && target.getPaneSize) {
      proxy.beginExpandedInput = (columns, rows) => guarded(() => this.beginExpandedSubmissionInput(target, columns, rows));
    }
    if (target.readCursorRow) proxy.readCursorRow = () => guarded(() => target.readCursorRow!());
    proxy.note = (message, details) => this.log?.info?.({ sessionId: this.sessionId, adapter: this.adapter.id, ...details }, message);
    if (target.sendText) proxy.sendText = text => guarded(() => target.sendText!(text), owner === 'maintenance' ? 'text' : undefined, true);
    if (target.sendSpecialKeys) proxy.sendSpecialKeys = (...keys) => guarded(() => target.sendSpecialKeys!(...keys), owner === 'maintenance' ? keys.includes('Enter') ? 'enter' : 'text' : undefined, true);
    if (target.pasteText) proxy.pasteText = text => guarded(() => target.pasteText!(text), owner === 'maintenance' ? 'text' : undefined, true);
    // The adapters own business composer checks. Compact keeps its more
    // specific activity, ownership and cleanup guards in this driver.
    return Object.assign(proxy, { dutydeckInputKind: owner === 'turn' ? 'business' : 'maintenance' });
  }

  /** The driver stopped, or the backend/wiring this async step started on was replaced. */
  private superseded(backend: SessionBackend, generation: number): boolean {
    return this.stopped || this.backend !== backend || this.wiringGeneration !== generation;
  }

  private endContextCheck(error: Error): void {
    const verifying = this.verifyingContext;
    this.verifyingContext = undefined;
    verifying?.controller.abort(error);
  }

  private failTurn(error: Error): void {
    // A detached or unknown turn may still be running: the daemon that takes it over reports at its real end.
    if (this.turnActive && !(error instanceof DriverDetachedError || error instanceof DriverRecoveryError)) this.reportUnusedSteering();
    this.endContextCheck(error);
    this.turnActive = false;
    this.turnReject?.(error);
    this.turnResolve = null;
    this.turnReject = null;
  }

  private cancelActiveSubmission(error: Error, abandonSteering = true): void {
    if (abandonSteering) this.steering?.abort(error);
    this.endContextCheck(error);
    if (this.activeSubmission) {
      this.cancelSubmission(this.activeSubmission, error);
      this.activeSubmission = undefined;
    }
    this.turnWriteReject?.(error);
  }

  private cancelSubmission(submission: { cancelError?: Error; receiptAbort?: AbortController }, error: Error): void {
    submission.cancelError ??= error;
    submission.receiptAbort?.abort(error);
  }

  private rejectRecovery(message: string): DriverRecoveryError {
    this.recoveryRejected = true;
    return new DriverRecoveryError(message);
  }

  private spawnBackend(backend: SessionBackend, env: Record<string, string>) {
    this.backendAcquisitionPossible = true;
    this.launchedBackend = backend;
    this.promptContextFailed = false;
    return backend.spawn(this.agent.command, this.lastArgs, {
      cwd: this.cwd, cols: DEFAULT_COLS, rows: DEFAULT_ROWS, env, programStatus: this.usesProgramStatus,
    });
  }

  private async respawn(args: string[], systemPrompt?: LaunchSystemPrompt): Promise<void> {
    const launchArgs = this.launchArgs(args);
    this.transcriptVerification?.controller.abort();
    this.teardownWiring();
    this.inputPrepared = false;
    const generation = this.wiringGeneration;
    const previousBackend = this.backend;
    await previousBackend.persistent?.prepareReplacement?.();
    if (this.superseded(previousBackend, generation)) throw new Error('PTY respawn cancelled by lifecycle change');
    try {
      await previousBackend.kill();
    } catch (error) {
      this.warnCaught('respawn.killPreviousBackend', error);
    }
    const backend: SessionBackend = previousBackend.persistent?.replacement(this.sessionId, this.log) ?? new PtyBackend();
    this.backend = backend;
    this.lastArgs = launchArgs;
    const respawnEnv = this.spawnEnv();
    try {
      await this.spawnBackend(backend, respawnEnv);
      this.claudeSettings?.recordLaunch(this.lastArgs, this.cwd, this.adapter.guardFailureBlock?.() ?? false, systemPrompt);
      if (this.superseded(backend, generation)) throw new Error('PTY respawn cancelled by lifecycle change');
    } catch (error) {
      if (backend.persistent?.prepareReplacement && this.superseded(backend, generation)) {
        await backend.persistent.cancelPending();
        try { await backend.persistent.prepareReplacement(); } catch (failure) { this.warnCaught('respawn.stopSupersededHerdr', failure); }
      }
      throw error;
    }
    this.recordTranscriptLaunch(respawnEnv);
    (await this.wire(backend));
  }
}

export function createPtyCliDriver(opts: PtyCliDriverOptions): PtyCliDriver {
  return new PtyCliDriver(opts);
}
