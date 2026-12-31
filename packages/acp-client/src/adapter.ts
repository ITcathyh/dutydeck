import { recordRiskDenial, riskRequestInvocation, secretGuardFinding } from '@dutydeck/shared/secret-guard';
import { privateSessionStore, privateWorkspaceDirectory } from './native-session-store.js';
import { createHash } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { createAcpRuntime, createAgentRegistry, type AcpPermissionDecision, type AcpPermissionRequest, type AcpRuntime, type AcpRuntimeResourceScope, type AcpRuntimeHandle, type AcpRuntimeProcessEvent, type AcpRuntimeStatus, type AcpRuntimeTurn, type AcpSessionStore } from 'acpx/runtime';
import type { AgentConfig, AgentDriver, DriverSteeringOutcome, DriverTranscriptSourceObservation, InsightClient, NormalizedDriverEvent, PermissionMode, ToolRiskPolicy, DriverSubmission, DriverSubmissionInput, NativeContextIdentity, NativeConfigurationRequest, NativeConfigurationProof, OperationPermit, ChildPermit } from '@dutydeck/shared';
import { RuntimeError, errorMessage, canApproveOperation, agentCommandApprovalReason, isAgentCommandAutoApproval, AGENT_IDLE_TIMEOUT, PromptNotWrittenError, permissionDisplayText, type AgentIdleTimeoutData } from '@dutydeck/shared';
import { warnCaught, type DiagnosticLog } from '@dutydeck/shared';
import { eventHasContent } from '@dutydeck/shared';
import { testRegexWithTimeout } from './regex-timeout.js';
import { PROCESS_CPU_MIN_WINDOW_MS, ProcessTreeCpu } from './process-cpu.js';
import { AgentProcessTree, scanProcesses } from './agent-process-tree.js';
import { agentProcessSampler } from './agent-process-sampler.js';
import { acpDataRoot, buildLaunchObservation, buildNativeObservation, inferAcpInsightClient, resolveAcpChildEnvironment } from './transcript-source.js';
import { envLauncherPath, acpxAgentEnvironment, bridgedAgentEnvFileKey, bridgedAgentEnvDigestKey, environmentBoundaryError, inheritedEnvironmentNeedsCleanup, splitAgentEnvironment, acpxPermissionMode, type AcpxAgentLaunch, acpxAgentCommand, prepareAcpxAgentLaunch, LAUNCHER_REPORTS, usesDutydeckLauncher } from './launch.js';
import { flattenRiskText, normalizeAcpxEvent, onceOption, permissionFacts } from './events.js';
import { AgentIdleTimeoutError, IDLE_DEFER_FACTOR, STUCK_AGENT_KILL_GRACE_MS, STUCK_AGENT_SETTLE_MS, MAX_TIMER_MS, stuckRetireDelay, STOP_CANCEL_TIMEOUT_MS, ACP_CANCEL_UNCONFIRMED, IDLE_CPU_WINDOW_MS, AcpxLauncherCleanupUnknownError, AcpxStoppedError } from './errors.js';

/** 调用 Agent 之前就判定不可用的配置值：原生配置没有任何改动，runtime 据此不把会话记成配置未知。 */
const configurationRejected = (message: string) => new RuntimeError('CONFIGURATION_REJECTED', message, 422);
/** The advertised select option for a model or reasoning-effort setting, if the Agent publishes one. */
function configOption(status: AcpRuntimeStatus | undefined, key: 'model' | 'reasoningEffort'): Record<string, any> | undefined {
  const options = Array.isArray(status?.details?.configOptions) ? status.details.configOptions as Array<Record<string, any>> : [];
  return key === 'model' ? options.find(option => option.id === 'model' || option.category === 'model')
    : options.find(option => option.category === 'thought_level' || option.id === 'reasoning_effort' || option.id === 'effort');
}
/** Whether the option offers this value. ACP lists values flat or in groups (SessionConfigSelectGroup); no list means no constraint. */
function offersValue(option: Record<string, any> | undefined, value: string): boolean {
  if (!Array.isArray(option?.options)) return true;
  return (option.options as any[]).flatMap(item => Array.isArray(item?.options) ? item.options : [item]).some(item => item?.value === value);
}
const unofferedMessage = (key: 'model' | 'reasoningEffort', value: string, agentId: string, model: string | undefined) =>
  key === 'model' ? `Model ${value} is not supported by Agent ${agentId}` : `Reasoning effort ${value} is not supported by model ${model ?? '(default)'}`;
function sensitiveEnvironmentValues(agentEnv: Record<string, string>): string[] {
  return Object.entries({ ...process.env, ...agentEnv })
    .filter(([key]) => /token|secret|password|api[_-]?key|authorization|cookie/i.test(key))
    .map(([, value]) => value)
    .filter((value): value is string => Boolean(value));
}

// 归一化事件类型统一从 @dutydeck/shared re-export，保证 ACP driver 与 PTY driver 用同一类型。

/**
 * Agents known to honour `_meta.steering.idleBehavior: 'promptRequired'`, by initialize `agentInfo.name`.
 * Advertising `_meta.steering.supported` is not enough and the initialize response carries no field for this:
 * codex-acp 1.12.1-preview.4 ignores idleBehavior and starts a turn of its own when none is running,
 * and that turn's output never reaches Dutydeck's records. Other agents are treated as not supporting steering.
 */
const promptRequiredSteeringAgents = new Set(['@agentclientprotocol/claude-agent-acp']);

export interface AcpxAdapterOptions { context?: import('@dutydeck/shared').DriverContext; resolveRiskPolicy?: (fallback?: ToolRiskPolicy) => Promise<ToolRiskPolicy | undefined>; sessionKey?: string; log?: DiagnosticLog; /** True while this session's Agent is waiting for a user's answer. */ awaitingAnswer?: () => boolean; onEvent(event: NormalizedDriverEvent): void; onExit?(code: number | null, signal: NodeJS.Signals | null): void }
type SessionAgentConfig = AgentConfig & { reasoningEffort?: string };

export class AcpxAdapter implements AgentDriver {
  private readonly runtime: AcpRuntime;
  private readonly sessionStore: AcpSessionStore;
  private handle?: AcpRuntimeHandle;
  private turn?: AcpRuntimeTurn;
  private readonly pendingPermissions = new Map<string, { turn: AcpRuntimeTurn | undefined; interruptVersion: number; disclosed: boolean; resolve(decision: AcpPermissionDecision): void }>();
  private readonly sessionKey: string;
  private riskPolicy?: ToolRiskPolicy;
  private permissionMode: PermissionMode;
  private launch: AcpxAgentLaunch;
  // An adapter owns one lifetime. interrupt/resume retain it; stop revokes it.
  private stopped = false;
  private readonly revocation = new AbortController();
  private stopping?: Promise<void>;
  private resourceTail: Promise<unknown> = Promise.resolve();
  private readonly resourceOperations = new Set<Promise<unknown>>();
  private readonly handles = new Set<AcpRuntimeHandle>();
  private readonly streams = new Set<Promise<void>>();
  private sending = false;
  private turnCancelling = false;
  private interruptVersion = 0;
  private compacting = false;
  private maintenanceUsage?: NormalizedDriverEvent;
  /**
   * The timed-out stream that has not closed yet. `retireAt` is the performance.now() at which retireStuckAgent fires;
   * `retired` marks that its stuck Agent was ended; `unconfirmed` marks that it did not close even then, so later turns fail at once.
   */
  private timedOut?: { stream: Promise<void>; retireAt: number; retired?: true; unconfirmed?: true };
  private readonly agentChildren = new Map<ChildProcess, AgentProcessTree>();
  /** Trees of launchers killed by a signal or reporting unproven cleanup; reports stay until the tree exits. */
  private readonly unconfirmedTrees = new Set<AgentProcessTree>();
  private launcherCleanupError?: { turn: AcpRuntimeTurn; failure: AcpxLauncherCleanupUnknownError };
  private idleWatch?: { refresh(): void; clear(): void };
  private readonly cpu = new ProcessTreeCpu();
  private stopResourcesSettled = false;
  private readonly processes = new Map<ChildProcess, () => void>();
  private nativeIdentity?: NativeContextIdentity;
  private currentConfiguration?: {model?: string; reasoningEffort?: string};
  // 会话分析来源采集（设计 §3.1）：只在内存中向订阅者发非密钥元信息，不写库、
  // 不进 AgentEvent。观察一旦发出即不可变快照，订阅时重放；stop 后不再回调。
  private readonly insightClient: InsightClient | null;
  private readonly transcriptListeners = new Set<(observation: DriverTranscriptSourceObservation) => void>();
  private readonly transcriptObservations: DriverTranscriptSourceObservation[] = [];
  // 本次 ensureHandle 在真实 spawn 边界冻结出的 launch 上下文，供 onPrepared 在
  // native.confirmed 成功后追加同一来源的身份关联。spawn 事件先于 onPrepared。
  private preparedLaunch?: { dataRoot: string; observed: boolean; launchKind: 'created' | 'attached'; cwd: string };
  get resourceCapabilities() {const strict=this.options.context?.protocol==='controlled-v1';return {observe:true,originalObjectStop:true,identityBoundStop:false,nativeContextRestore:strict,activeTurnAttach:false,configurationAck:strict,creationDefaults:strict};}
  private readonly sdkCreations = new Map<object, { promise: Promise<void>; resolve(): void }>();

  constructor(readonly agent: SessionAgentConfig, private readonly options: AcpxAdapterOptions) {
    const cwd = agent.cwd ?? process.cwd(); this.sessionKey = options.context?.native?.sessionKey ?? options.sessionKey ?? `dutydeck-${agent.id}`;
    this.permissionMode = agent.permissionMode;
    this.sessionStore = privateSessionStore(cwd);
    this.launch = prepareAcpxAgentLaunch(agent, { workspace: cwd, sessionKey: this.sessionKey });
    this.insightClient = inferAcpInsightClient(agent);
    const registry = createAgentRegistry({ overrides: { [agent.id]: this.launch.command } });
    this.runtime = createAcpRuntime({
      cwd,
      agentEnvironment: () => ({ ...acpxAgentEnvironment(agent), ...this.launcherReportEnvironment() }),
      onProcess: event => this.observeProcess(event),
      sessionStore: this.sessionStore,
      agentRegistry: { ...registry, resolve: name => name === agent.id ? this.launch.command : registry.resolve(name) },
      // `ask` must not silently auto-approve direct read capabilities. ACP
      // permission requests still flow through onPermissionRequest below;
      // capabilities the host cannot intercept fail closed.
      permissionMode: acpxPermissionMode(agent.permissionMode),
      nonInteractivePermissions: 'fail', timeoutMs: Math.round(agent.timeout * 1000),
      onPermissionRequest: request => this.permissionDecision(request)
    });
  }

  /** acpx answers a throwing host callback from the permission mode, which approves everything in full-trust: any failure rejects. */
  private permissionActive(turn: AcpRuntimeTurn | undefined, interruptVersion: number) {
    return !this.stopped && !this.turnCancelling && this.turn === turn && this.interruptVersion === interruptVersion;
  }
  private warnCaught(location: string, error: unknown) {
    const sessionId = this.options.context?.sessionId ?? this.options.sessionKey ?? this.agent.env.dutydeck_session_id;
    warnCaught(this.options.log, 'AcpxAdapter', location, sessionId, error);
  }
  private async permissionDecision(request: AcpPermissionRequest): Promise<AcpPermissionDecision> {
    const turn = this.turn, interruptVersion = this.interruptVersion;
    // The same tool can request permission more than once in a single attempt. Each RPC owns its own decision.
    const id = `permission-${crypto.randomUUID()}`;
    let reject: string | undefined;
    try {
      reject = onceOption(request.raw?.options, 'reject_once');
      const allow = onceOption(request.raw?.options, 'allow_once');
      const decision = await this.decidePermission(request, turn, interruptVersion, id, allow);
      if (decision.outcome === 'allow_once' && allow && onceOption(request.raw?.options, 'allow_once') === allow) return decision;
    } catch (error) {
      if (this.permissionActive(turn, interruptVersion)) {
        try {
          const toolCallId = (request.raw as any)?.toolCall?.toolCallId;
          this.options.onEvent({ type: 'permission_request', data: { id, toolCallId, title: `权限检查异常，已拒绝操作：${errorMessage(error)}`, options: [], status: 'rejected' } });
        } catch (failure) { this.warnCaught('permissionDecision.publishRejection', failure); }
      }
    }
    // Never let an invalid native request throw into acpx's configured default policy.
    try { if (reject && onceOption(request.raw?.options, 'reject_once') === reject) return { outcome: 'reject_once' }; }
    catch (error) { this.warnCaught('permissionDecision.reject', error); }
    return { outcome: 'cancel' };
  }
  private async decidePermission(request: AcpPermissionRequest, turn: AcpRuntimeTurn | undefined, interruptVersion: number, id: string, allow: string | undefined): Promise<AcpPermissionDecision> {
    const active = () => this.permissionActive(turn, interruptVersion);
    if (!active()) return { outcome: 'reject_once' };
    const raw = request.raw as any;
    const secrets = sensitiveEnvironmentValues(this.agent.env);
    const facts = permissionFacts(raw.toolCall, secrets, !!allow);
    const candidate = flattenRiskText({ title: raw.toolCall?.title, input: raw.toolCall?.rawInput ?? raw.toolCall?.input ?? raw });
    let riskPolicy = this.riskPolicy;
    if (this.options.resolveRiskPolicy) {
      try { riskPolicy = await this.whileActive(() => this.options.resolveRiskPolicy!(riskPolicy)); }
      catch (error) { this.warnCaught('decidePermission.resolveRiskPolicy', error); return { outcome: 'reject_once' }; }
    }
    if (!active()) return { outcome: 'reject_once' };
    const riskEvent = { tool_name: raw.toolCall?.kind === 'execute' ? 'Bash' : raw.toolCall?.title, tool_input: raw.toolCall?.rawInput ?? raw.toolCall?.input, cwd: this.agent.cwd };
    if (riskPolicy?.enabled && !riskPolicy.authorized && riskPolicy.approvedAttempt) {
      const protectedInput = flattenRiskText(raw.toolCall);
      if (protectedInput === undefined || secretGuardFinding(riskEvent) ||
        secretGuardFinding({ tool_name: 'Bash', tool_input: { command: protectedInput }, cwd: this.agent.cwd })) return { outcome: 'reject_once' };
    }
    if (riskPolicy?.enabled && !riskPolicy.authorized && !riskPolicy.approvedAttempt && !riskRequestInvocation(riskEvent, riskPolicy.requestPrefix)) {
      if (candidate === undefined) {
        this.options.onEvent({ type: 'permission_request', data: { id, toolCallId: raw.toolCall?.toolCallId, title: `操作参数嵌套过深或过大，无法做高危检查，已拒绝：${facts.title}`, options: [], status: 'rejected' } });
        return { outcome: 'reject_once' };
      }
      try {
        const matches = await this.whileActive(() => testRegexWithTimeout(riskPolicy!.pattern, candidate));
        if (!active()) return { outcome: 'reject_once' };
        if (matches) {
          recordRiskDenial(this.agent.cwd ?? process.cwd(), this.options.context?.sessionId ?? this.agent.env.dutydeck_session_id, riskPolicy, riskEvent);
          this.options.onEvent({ type: 'permission_request', data: { id, toolCallId: raw.toolCall?.toolCallId, title: `高危操作已被 Dutydeck 拦截：${facts.title}`, options: [], status: 'rejected' } });
          return { outcome: 'reject_once' };
        }
      } catch (error) {
        if (!active()) return { outcome: 'reject_once' };
        this.options.onEvent({ type: 'permission_request', data: { id, toolCallId: raw.toolCall?.toolCallId, title: `安全正则匹配异常，已拒绝操作：${errorMessage(error)}`, options: [], status: 'rejected' } });
        return { outcome: 'reject_once' };
      }
    }
    if (this.permissionMode === 'full-trust') return { outcome: allow ? 'allow_once' : 'reject_once' };
    if (this.permissionMode === 'deny-all') return { outcome: 'reject_once' };
    const input = raw.toolCall?.rawInput ?? raw.toolCall?.input;
    const disclosed = canApproveOperation(facts.operation);
    if (disclosed && facts.operation.commandExact && isAgentCommandAutoApproval({ permissionMode: this.permissionMode, kind: raw.toolCall?.kind,
      command: input?.command ?? input?.cmd, env: this.agent.env })) {
      this.options.onEvent({ type: 'permission_request', data: { id, toolCallId: raw.toolCall?.toolCallId,
        ...facts, title: `${agentCommandApprovalReason}：${facts.title}`, options: [], status: 'approved' } });
      return { outcome: 'allow_once' };
    }
    // 只读判定从严，只认执行端自己声明的 read / search：acpx 在缺 kind 时按标题首词猜（「Read and delete」也会猜成 read），
    // fetch 会把内容带到外部地址，都不算只读，照常审批。
    if (disclosed && this.permissionMode === 'approve-reads' && ['read', 'search'].includes(String(raw.toolCall?.kind ?? ''))) return { outcome: 'allow_once' };
    return new Promise<AcpPermissionDecision>(resolve => {
      if (!active()) { resolve({ outcome: 'reject_once' }); return; }
      const pending = { turn, interruptVersion, disclosed, resolve };
      this.pendingPermissions.set(id, pending);
      this.idleWatch?.refresh();
      try {
        this.options.onEvent({ type: 'permission_request', data: { id, toolCallId: raw.toolCall?.toolCallId, ...facts, options: (raw.options ?? []).map((option: any) => ({ id: option.optionId, label: permissionDisplayText(option.name, secrets, 100), kind: option.kind })), status: 'pending' } });
      } catch (error) {
        this.warnCaught('decidePermission.publishRequest', error);
        if (this.pendingPermissions.get(id) === pending) this.pendingPermissions.delete(id);
        this.idleWatch?.refresh();
        resolve({ outcome: 'reject_once' });
      }
    });
  }

  /**
   * 订阅会话分析来源观察（可选驱动能力，设计 §3.1）。订阅时先同步重放已有
   * 不可变快照；返回的取消函数调用后该 listener 不再收到任何回调。listener
   * 抛错只影响自身，绝不影响 driver 执行或其他订阅者。
   */
  subscribeTranscriptSource(listener: (observation: DriverTranscriptSourceObservation) => void): () => void {
    if (typeof listener !== 'function') throw new Error('TRANSCRIPT_LISTENER_REQUIRED');
    // 历史快照不可变且为私有元信息，late subscriber 一律完整重放；即使 driver
    // 已 stop，重放只读快照也是安全的。
    for (const observation of this.transcriptObservations) {
      try { listener(observation); } catch { /* listener 自身故障不影响 driver */ }
    }
    if (this.stopped) return () => undefined;
    this.transcriptListeners.add(listener);
    return () => { this.transcriptListeners.delete(listener); };
  }

  private emitTranscriptObservation(observation: DriverTranscriptSourceObservation) {
    if (this.stopped) return;
    this.transcriptObservations.push(observation);
    for (const listener of this.transcriptListeners) {
      try { listener(observation); } catch { /* listener 异常不得影响 driver 执行 */ }
    }
  }

  /**
   * 在 acpx 真实 spawn 事件边界，用与实际启动路径同构的最终环境确定性冻结非密钥
   * dataRoot（不扫描宿主 /proc）。create 在真实 spawn 边界给 launch_observed；
   * attach 恒为 inferred，不替历史 launch 环境背书。
   */
  private emitLaunchObservation(launchKind: 'created' | 'attached') {
    if (!this.insightClient) return;
    const cwd = this.agent.cwd ?? process.cwd();
    try {
      const childEnv = resolveAcpChildEnvironment(this.agent, this.launch, envLauncherPath());
      const dataRoot = acpDataRoot(this.insightClient, childEnv);
      const observed = launchKind === 'created';
      const observation = buildLaunchObservation({ client: this.insightClient, launchKind, observed, dataRoot, cwd });
      this.preparedLaunch = { dataRoot, observed, launchKind, cwd };
      this.emitTranscriptObservation(observation);
    } catch { /* 来源采集失败只静默降级，不改变启动/任务结算 */ }
  }

  /**
   * A Dutydeck launcher writes the Agent group it detaches into this directory, so the group stays provable and
   * signalable when ACPX kills the launcher before the first process-tree sample. Never persisted in session options.
   */
  private launcherReportEnvironment(): Record<string, string> {
    if (!usesDutydeckLauncher(this.launch.command)) return {};
    return { dutydeck_launcher_report: privateWorkspaceDirectory(this.agent.cwd ?? process.cwd(), LAUNCHER_REPORTS) };
  }
  private observeProcess(event: AcpRuntimeProcessEvent) {
    if (event.phase === 'creation-started') {
      let resolve!: () => void;
      const promise = new Promise<void>(done => { resolve = done; });
      this.sdkCreations.set(event.creation, { promise, resolve });
      return;
    }
    if (event.phase === 'creation-finished') {
      this.sdkCreations.get(event.creation)?.resolve();
      this.sdkCreations.delete(event.creation);
      return;
    }
    const child = event.child;
    if (this.processes.has(child)) return;
    const launcher = event.kind === 'agent' && !!child.spawnargs && usesDutydeckLauncher(child.spawnargs);
    const tree = event.kind === 'agent' ? new AgentProcessTree(child.pid, launcher ? join(this.agent.cwd ?? process.cwd(), '.dutydeck', LAUNCHER_REPORTS) : undefined) : undefined;
    let cancelSampling: (() => void) | undefined;
    const exited = () => {
      cancelSampling?.();
      const cleanupUnknown = !!launcher && !!tree && tree.hasCleanupUnknownReport(child.exitCode);
      if (launcher && tree && (child.signalCode || cleanupUnknown)) { tree.refresh(); this.unconfirmedTrees.add(tree); }
      else tree?.discardReport();
      this.processes.delete(child); this.agentChildren.delete(child);
      child.off('exit', exited); child.off('error', failed);
      if (cleanupUnknown) {
        const failure = new AcpxLauncherCleanupUnknownError();
        if (this.turn) this.launcherCleanupError ??= { turn: this.turn, failure };
        if (!this.stopped) {
          try { this.options.onEvent({ type: 'error', data: { message: failure.message, code: failure.code } }); }
          catch { /* The thrown request error remains machine-readable. */ }
        }
      }
    };
    const failed = () => { if (child.pid == null) exited(); };
    this.processes.set(child, exited);
    if (tree) this.agentChildren.set(child, tree);
    if (child.exitCode != null || child.signalCode != null) { exited(); return; }
    child.once('exit', exited); child.on('error', failed);
    if (launcher && tree) {
      // Record the Agent the launcher detaches into its own process group, so its exit can still be proven if the
      // launcher itself is killed (ACPX SIGKILLs it on a failed start).
      cancelSampling = agentProcessSampler.register(tree);
    }
    // acpx 真实 spawn 出 agent 进程（含 env-launcher 包装层）的边界：此刻用同构
    // 最终环境冻结非密钥 dataRoot。该事件先于 strict onPrepared 触发。
    if (event.kind === 'agent') {
      this.emitLaunchObservation(this.options.context?.mode === 'attach' ? 'attached' : 'created');
    }
  }
  async isStopped(): Promise<boolean> {
    // Only SDK-direct agent/probe and host-terminal children are covered. This
    // does not establish containment of arbitrary detached agent descendants.
    for (const [child, exited] of this.processes) if (child.exitCode != null || child.signalCode != null) exited();
    if (this.unconfirmedTrees.size) {
      const table = scanProcesses();
      for (const tree of this.unconfirmedTrees) if (tree.exited(table) === true) { tree.discardReport(); this.unconfirmedTrees.delete(tree); }
    }
    return this.stopped && !this.unconfirmedTrees.size && this.stopResourcesSettled && this.resourceOperations.size === 0 && this.streams.size === 0 && this.sdkCreations.size === 0 && this.processes.size === 0;
  }
  /** A killed launcher's Agent can never be proven gone here: no /proc, or its Agent was never observed. */
  stopUnverifiable() {
    if (!this.unconfirmedTrees.size) return false;
    const table = scanProcesses();
    return [...this.unconfirmedTrees].some(tree => tree.exited(table) === undefined);
  }
  private assertActive() { if (this.stopped) throw new AcpxStoppedError(); }
  private async whileActive<T>(operation: () => Promise<T>): Promise<T> {
    this.assertActive();
    let onStop!: () => void;
    const revoked = new Promise<never>((_resolve, reject) => {
      onStop = () => reject(new AcpxStoppedError());
      this.revocation.signal.addEventListener('abort', onStop, { once: true });
    });
    try { return await Promise.race([operation(), revoked]); }
    finally { this.revocation.signal.removeEventListener('abort', onStop); }
  }
  private resourceOperation<T>(operation: () => Promise<T>): Promise<T> {
    if (this.stopped) return Promise.reject(new AcpxStoppedError());
    const pending = this.resourceTail.then(() => { this.assertActive(); return operation(); });
    this.resourceOperations.add(pending);
    this.resourceTail = pending.then(() => { this.resourceOperations.delete(pending); }, () => { this.resourceOperations.delete(pending); });
    return pending;
  }
  private sessionInput() { return { sessionKey: this.sessionKey, agent: this.agent.id, mode: 'persistent' as const, cwd: this.agent.cwd, sessionOptions: this.launch.sessionOptions }; }
  private async resetPersistentState(discardOnStop = false) {
    const record = await this.sessionStore.load(this.sessionKey);
    if (!discardOnStop) this.assertActive();
    if (!record) return;
    record.acpx = { ...record.acpx, reset_on_next_ensure: true };
    await this.sessionStore.save(record);
  }
  private async resetWhenScopedEnvironmentChanged() {
    const desired = this.launch.sessionOptions.env ?? {};
    const scopedKeys = [
      'dutydeck_group_tools_url', 'dutydeck_group_tools_token',
      'dutydeck_relay_url', 'dutydeck_relay_token', 'dutydeck_relay_command',
      'dutydeck_herdr_session', 'dutydeck_herdr_command',
      bridgedAgentEnvDigestKey
    ] as const;
    const record = await this.sessionStore.load(this.sessionKey);
    this.assertActive();
    if (!record) return;
    if (this.launch.command[1] === envLauncherPath()
      && JSON.stringify(record.agentArgv) === JSON.stringify(acpxAgentCommand(this.agent))) {
      // ACPX would otherwise silently create a new native session on argv
      // mismatch. Keep the old context intact until the ambient environment is clean.
      throw environmentBoundaryError();
    }
    const stored = record.acpx?.session_options?.env ?? {};
    if (scopedKeys.every(key => stored[key] === desired[key])) {
      // 其余变量（如 dutydeck_claude_auto_memory）不换原生会话，但 ACPX 按存档的 env 拉起已有会话，写回存档后这次拉起才用上当前值。
      if (JSON.stringify(stored) === JSON.stringify(desired)) return;
      record.acpx = { ...record.acpx, session_options: { ...record.acpx?.session_options, env: desired } };
      await this.sessionStore.save(record);
      return;
    }
    record.acpx = { ...record.acpx, reset_on_next_ensure: true };
    await this.sessionStore.save(record);
  }
  private async applyReasoningEffort() {
    if (!this.handle || !this.agent.reasoningEffort) return;
    await this.applyOption('reasoningEffort', this.agent.reasoningEffort, `Agent ${this.agent.id} does not support reasoning effort configuration`, message => new Error(message));
  }
  /** Check `value` against the option the Agent advertises for `key` and write it; `reject` builds the error when the option is missing or does not offer the value. */
  private async applyOption(key: 'model' | 'reasoningEffort', value: string, missing: string, reject: (message: string) => Error) {
    const status = await this.runtime.getStatus?.({ handle: this.handle! });
    this.assertActive();
    const option = configOption(status, key);
    if (!option || typeof option.id !== 'string') throw reject(missing);
    if (!offersValue(option, value)) throw reject(unofferedMessage(key, value, this.agent.id, this.agent.model));
    await this.runtime.setConfigOption?.({ handle: this.handle!, key: option.id, value });
  }
  private scope(operation: OperationPermit): AcpRuntimeResourceScope {
    const context=this.options.context!;
    const permits=new Map<object,ChildPermit>();
    return {
      begin:()=>this.scope(context.resources.beginOperation(operation)),
      cleanup:()=>this.scope(context.resources.beginCleanup()),
      beforeSpawn:()=>{ const permit=context.resources.beforeCreate(operation,'process'); context.resources.assertCreation(permit); const token=Object.freeze({});permits.set(token,permit);return token; },
      spawned:(token,child)=>{ const permit=permits.get(token);if(!permit)throw new Error('RESOURCE_PERMIT_INVALID');this.observeProcess({phase:'spawned',kind:'agent',child});context.resources.spawned(permit,child); },
      notCreated:token=>{const permit=permits.get(token);if(!permit)throw new Error('RESOURCE_PERMIT_INVALID');context.resources.creationFinished(permit,'not_created');},
      finish:()=>context.resources.creationFinished(operation,'created')
    };
  }
  prepareSubmission(input: DriverSubmissionInput) {
    this.assertActive();
    if(!this.options.context||!this.nativeIdentity)throw new Error('NATIVE_CONTEXT_PROOF_REQUIRED');
    return this.options.context.prepareSubmission(input);
  }
  nativeConfiguration() { return this.currentConfiguration ? {...this.currentConfiguration} : {}; }
  async configureNative(request:NativeConfigurationRequest):Promise<NativeConfigurationProof> {
    return this.resourceOperation(async()=>{
      this.assertActive();
      const native=this.nativeIdentity,context=this.options.context;
      if(!native||!context||!this.handle||!this.runtime.setStrictConfigOption)throw new Error('NATIVE_CONTEXT_PROOF_REQUIRED');
      const evidence: Array<{configId:string;value:string}>=[];
      const target={model:request.target.model??native.defaults.model,reasoningEffort:request.target.reasoningEffort??native.defaults.reasoningEffort};
      // 任何写入之前先对照 Agent 公布的可选值：不在列表里就明确拒绝，原生配置确定没动。
      // 模型一起变时，思考强度的可选值随新模型而变，不能对照旧模型的列表预检，交给写入后的回执判定。
      const changing=(['model','reasoningEffort'] as const).filter(key=>target[key]!==undefined&&target[key]!==this.currentConfiguration?.[key]);
      const prechecked=changing.includes('model')?(['model'] as const):changing;
      if(prechecked.length&&this.runtime.getStatus) {
        const status=await this.runtime.getStatus({handle:this.handle});
        this.assertActive();
        for(const key of prechecked) {
          if(!offersValue(configOption(status,key),target[key]!))
            throw configurationRejected(unofferedMessage(key,target[key]!,this.agent.id,target.model));
        }
      }
      for(const key of ['model','reasoningEffort'] as const) {
        const value=target[key];
        if(value===undefined) {if(this.currentConfiguration?.[key]!==undefined)throw new Error('NATIVE_DEFAULT_UNVERIFIABLE');continue;}
        if(value===this.currentConfiguration?.[key]){evidence.push({configId:key,value});continue;}
        const previous=this.currentConfiguration;this.currentConfiguration=undefined;
        const result=await this.runtime.setStrictConfigOption({handle:this.handle,key:key==='model'?'model':'reasoning_effort',value});
        this.assertActive();this.currentConfiguration={...previous,[key]:value};evidence.push({configId:result.configId,value:result.value});
      }
      this.currentConfiguration={...target};
      const prepared=context.prepareSubmission({taskId:'configuration',attemptId:'configuration',submissionId:request.operationId,prompt:'',executionOptions:{permissionMode:this.permissionMode}});
      if(!prepared.nativeContextRef)throw new Error('NATIVE_CONTEXT_PROOF_REQUIRED');
      return {context:prepared.nativeContextRef,driverInstanceId:context.driverInstanceId,operationId:request.operationId,target:request.target,evidence};
    });
  }
  private async ensureHandle() {
    this.assertActive();
    if (!this.handle) {
      const record = await this.sessionStore.load(this.sessionKey);
      this.assertActive();
      const wrapped = [process.execPath, envLauncherPath(), ...acpxAgentCommand(this.agent)];
      const digest = createHash('sha256').update(JSON.stringify(splitAgentEnvironment(this.agent.env).bridged)).digest('hex');
      const savedEnv = record?.acpx?.session_options?.env;
      if (typeof savedEnv?.[bridgedAgentEnvFileKey] === 'string' && typeof savedEnv?.[bridgedAgentEnvDigestKey] === 'string'
        && /(?:^|[\\/])env-launcher\.mjs$/.test(record?.agentArgv?.[1] ?? '')
        && JSON.stringify(record?.agentArgv) !== JSON.stringify(wrapped)) {
        // Transport markers identify a prior Dutydeck bridge, but never grant
        // authority to execute an unverified launcher from another release.
        throw new Error('ACP_LAUNCHER_VERSION_CHANGED: 旧会话启动器版本变化，无法自动核验；原会话记录已保留，发 /new 开新会话后重试。');
      }
      // A prior empty bridge remains a bridge after ambient cleanup. Only
      // recognize this exact installed launcher/agent argv and account digest.
      if (this.launch.command[1] !== envLauncherPath() && JSON.stringify(record?.agentArgv) === JSON.stringify(wrapped)
        && record?.acpx?.session_options?.env?.[bridgedAgentEnvDigestKey] === digest) {
        this.launch.cleanup();
        this.launch = prepareAcpxAgentLaunch(this.agent, { workspace: this.agent.cwd ?? process.cwd(), sessionKey: this.sessionKey, forceLauncher: true });
      }
    }
    // ACPX reads process.env at spawn time. Recheck direct launches before each
    // operation as well, including a prompt that may reconnect a saved handle.
    if (this.launch.command[1] !== envLauncherPath() && inheritedEnvironmentNeedsCleanup()) throw environmentBoundaryError();
    if (this.handle) return this.handle;
    const context=this.options.context;
    let handle:AcpRuntimeHandle;
    if(context?.protocol==='controlled-v1') {
      const native=context.native;
      if(!native||!this.runtime.createStrictSession||!this.runtime.restoreStrictSession)throw new Error('NATIVE_CONTEXT_PROTOCOL_UNSUPPORTED');
      const onPrepared=(identity:NativeContextIdentity,configuration:{model?:string;reasoningEffort?:string})=>{
        this.assertActive();
        // native.confirmed 必须先成功；它抛错时不得追加任何 native 关联观察，
        // 错误继续传播使本次 prepare 失败（设计 §3.1）。
        native.confirmed(identity);
        this.nativeIdentity=identity;this.currentConfiguration={...configuration};
        // 只在身份确认成功后，基于本次 spawn 的 prepared launch 上下文追加同一来源。
        try {
          const preparedContext = this.preparedLaunch;
          const client = this.insightClient;
          if (preparedContext && client) {
            // 经与 configureNative 同一受控接口取本次确认的 nativeContextRef；取不到
            // （非受控或 prepare 拒绝）时省略，绝不伪造。
            let nativeContextRef: unknown;
            try {
              nativeContextRef = context.prepareSubmission({
                taskId: 'transcript_source', attemptId: 'transcript_source',
                submissionId: identity.nativeCreationId, prompt: '',
                executionOptions: { permissionMode: this.permissionMode }
              }).nativeContextRef;
            } catch { nativeContextRef = undefined; }
            // 只有 ACP _meta 显式给出的 agentSessionId 才是 CLI/日志 session ID；
            // acpxRecordId / backendSessionId 都不能顶替（设计 §3.1）。
            this.emitTranscriptObservation(buildNativeObservation({
              client,
              launchKind: preparedContext.launchKind,
              observed: preparedContext.observed,
              dataRoot: preparedContext.dataRoot,
              cwd: preparedContext.cwd,
              ...(nativeContextRef !== undefined ? { nativeContextRef } : {}),
              ...(identity.agentSessionId ? { agentSessionId: identity.agentSessionId } : {})
            }));
          }
        } catch { /* 观察失败不影响 native.confirmed 结果与任务结算 */ }
      };
      const input={...this.sessionInput(),resourceScope:this.scope(context.rootOperation),onPrepared};
      if(native.expected)handle=await this.runtime.restoreStrictSession({...input,expected:native.expected});
      else {
        const creation={nativeCreationId:crypto.randomUUID(),sessionKey:this.sessionKey,agent:this.agent.id,command:this.launch.command,cwd:this.agent.cwd??process.cwd(),executionDomain:context.executionDomain};
        native.reserve(creation);handle=await this.runtime.createStrictSession({...input,creation});
      }
    } else {
      await this.resetWhenScopedEnvironmentChanged();this.assertActive();
      handle=await this.runtime.ensureSession(this.sessionInput());
    }
    // Even a revoked creation belongs to this instance until stop closes it.
    this.handles.add(handle);
    this.assertActive();
    this.handle = handle;
    if(context?.protocol!=='controlled-v1')await this.applyReasoningEffort();
    this.assertActive();
    return handle;
  }
  async start() { await this.resourceOperation(async () => { await this.ensureHandle(); }); }
  private async sendTurn(prompt: string, submission?:DriverSubmission, maintenance = false) {
    let compactFailed = false;
    let compactCancelled = false;
    const interruptVersion = this.interruptVersion;
    const assertUninterrupted = () => { this.assertActive(); if (this.interruptVersion !== interruptVersion) throw new Error('ACP turn interrupted before submission'); };
    const { completion } = await this.resourceOperation(async () => {
      const handle = await this.ensureHandle();
      this.assertActive();
      assertUninterrupted();
      if (this.turn) throw new Error('ACP turn already in progress');
      if(submission)this.options.context!.assertSubmission(submission);
      const turn = this.runtime.startTurn({ handle, text: prompt, mode: 'prompt', requestId: maintenance ? `compact-${crypto.randomUUID()}` : submission?.submissionId??`req-${crypto.randomUUID()}`, timeoutMs: 0,...(submission?{resourceScope:this.scope(submission.operation),beforePrompt:()=>{assertUninterrupted();this.options.context!.assertSubmission(submission);}}:{}) });
      this.turn = turn;
      this.turnCancelling = false;
      // result can reject before its event stream closes. Observe it immediately.
      const result = turn.result;
      // best-effort: observe rejection before the turn result is awaited.
      void result.catch(() => undefined);
      const idleTimeoutMs = Math.round(this.agent.timeout * 1_000);
      // 时限不到两个最短采样窗口时不看 CPU，照旧到点取消。
      const cpuWindowMs = Math.min(IDLE_CPU_WINDOW_MS, Math.max(1, Math.floor(idleTimeoutMs / 2)));
      const deferLimitMs = idleTimeoutMs * IDLE_DEFER_FACTOR;
      let silentMs = idleTimeoutMs;
      let timer: NodeJS.Timeout | undefined;
      let timedOut = false;
      let finished = false;
      let interrupting = false;
      const toolProgress = new Map<string, string>();
      let cancellationExpired = false;
      let cancellationDeadline: NodeJS.Timeout | undefined;
      let retireTimer: NodeJS.Timeout | undefined;
      let rejectIdle!: (error: Error) => void;
      const idle = new Promise<never>((_resolve, reject) => { rejectIdle = reject; });
      const clearIdle = () => { if (timer) clearTimeout(timer); timer = undefined; };
      // 无进展超时不是用户中断：先发带分钟数的 error（原因码 AGENT_IDLE_TIMEOUT），取消确认后这一轮按失败结束。
      const reportIdleTimeout = () => {
        if (maintenance || this.stopped) return;
        const timeoutMinutes = Math.max(1, Math.round(silentMs / 60_000));
        const data: AgentIdleTimeoutData = { message: `${timeoutMinutes} 分钟没有任何输出，已停止`, code: AGENT_IDLE_TIMEOUT, timeoutMinutes, retryable: true };
        this.options.onEvent({ type: 'error', data });
      };
      const expire = () => {
        timedOut = true;
        this.turnCancelling = true;
        const retireDelay = stuckRetireDelay(idleTimeoutMs);
        this.timedOut = { stream, retireAt: performance.now() + retireDelay };
        const error = new AgentIdleTimeoutError(silentMs);
        // Keep consuming the same stream: ACPX finalizes resources before it
        // closes the iterator, but after it resolves turn.result.
        void this.resourceOperation(() => turn.cancel({ reason: error.message })).catch(failure => this.warnCaught('sendTurn.cancelTimedOutTurn', failure));
        // A cancel RPC only requests termination. Give the original stream a
        // bounded chance to return an authoritative cancelled prompt result.
        cancellationDeadline = setTimeout(() => {
          cancellationExpired = true;
          try { reportIdleTimeout(); } catch (failure) { this.warnCaught('sendTurn.publishIdleTimeout', failure); }
          rejectIdle(error);
        }, 2_000);
        // An Agent that never answers the cancel keeps this stream, the session's idle state and every later
        // message waiting. End its process instead; the next turn reconnects through the persisted session key.
        retireTimer = setTimeout(() => this.retireStuckAgent(stream), retireDelay);
      };
      const deferWhileAwaitingAnswer = () => {
        if (!this.options.awaitingAnswer?.()) return false;
        resetIdle();
        return true;
      };
      const expireUnlessWaiting = () => {
        if (deferWhileAwaitingAnswer()) return;
        expire();
      };
      const expireUnlessBusy = () => {
        if (deferWhileAwaitingAnswer()) return;
        if (this.cpu.sample(this.processIds()) !== 'active' || silentMs >= deferLimitMs) { expire(); return; }
        const next = Math.min(cpuWindowMs, deferLimitMs - silentMs);
        silentMs += next;
        timer = setTimeout(expireUnlessBusy, next);
      };
      const resetIdle = () => {
        clearIdle();
        if (timedOut || finished || interrupting || this.stopped || this.pendingPermissions.size) return;
        silentMs = idleTimeoutMs;
        if (cpuWindowMs < PROCESS_CPU_MIN_WINDOW_MS) { timer = setTimeout(expireUnlessWaiting, idleTimeoutMs); return; }
        // 提前一个窗口取对照样本，到点时才看得出这段时间有没有在用 CPU。
        this.cpu.reset();
        timer = setTimeout(() => { this.cpu.sample(this.processIds()); timer = setTimeout(expireUnlessBusy, cpuWindowMs); }, idleTimeoutMs - cpuWindowMs);
      };
      const idleWatch = { refresh: resetIdle, clear: () => {
        interrupting = true;
        clearIdle();
        if (cancellationDeadline) clearTimeout(cancellationDeadline);
        if (this.stopped || retireTimer) return;
        retireTimer = setTimeout(() => {
          if (this.stopped || this.turn !== turn) return;
          cancellationExpired = true;
          rejectIdle(Object.assign(new Error('Agent 未确认中断，本轮结果未知'), { code: ACP_CANCEL_UNCONFIRMED }));
          this.endAgentProcesses();
        }, STOP_CANCEL_TIMEOUT_MS);
        // ACPX can still be draining events and usage after the prompt result.
        void result.then(() => clearTimeout(retireTimer), () => {});
      } };
      this.idleWatch = idleWatch;
      resetIdle();
      const stream = (async () => {
        let deliveryError: unknown;
        try {
          for await (const event of turn.events) {
            const normalized = normalizeAcpxEvent(event);
            if (maintenance && (normalized?.type === 'error' || normalized?.data?.state === 'compaction' && normalized.data.phase === 'failed')) compactFailed = true;
            if (normalized?.type === 'tool_call' || normalized?.type === 'tool_result') {
              const key = String(normalized.data.id ?? 'tool');
              const progress = JSON.stringify(normalized.data);
              if (toolProgress.get(key) !== progress) { toolProgress.set(key, progress); resetIdle(); }
            } else if ((normalized?.type === 'text' || normalized?.type === 'thinking')
              && eventHasContent(normalized.data)) resetIdle();
            if (!this.stopped && !timedOut && !deliveryError) {
              if (normalized && (!maintenance || normalized.type === 'status' || normalized.type === 'permission_request')) {
                try { this.options.onEvent(normalized); }
                catch (error) { deliveryError ??= error; }
              }
            }
          }
          const outcome = await result;
          if(!maintenance&&outcome.status!=='failed'&&submission)submission.onAccepted({submissionId:submission.submissionId,kind:'provider_accepted',provider:'acp',receiptRef:`prompt-result:${submission.submissionId}`,digest:submission.inputDigest});
          if (!maintenance && !this.stopped && !cancellationExpired && !deliveryError) {
            const usage = await this.turnUsage(handle);
            if (usage && !this.stopped && !cancellationExpired) {
              try { this.options.onEvent(usage); }
              catch (error) { deliveryError ??= error; }
            }
          }
          if (deliveryError) throw deliveryError;
          if (outcome.status === 'failed') {
            // This code is reserved by our ACPX patch for typed metadata on the
            // current prompt response, not a transport error or assistant text.
            if (!maintenance && !this.stopped && !cancellationExpired && outcome.error.code === 'ACP_PROVIDER_TERMINAL_ERROR') {
              const secrets = sensitiveEnvironmentValues(this.agent.env);
              this.options.onEvent({ type: 'error', data: { message: permissionDisplayText(outcome.error.message, secrets), code: outcome.error.code, detailCode: outcome.error.detailCode } });
              this.options.onEvent({ type: 'completed', data: { stopReason: 'end_turn' } });
              return;
            }
            throw new Error(outcome.error.message);
          }
          if (timedOut && outcome.status !== 'cancelled' && outcome.stopReason !== 'cancelled') {
            if (!cancellationExpired) reportIdleTimeout();
            throw new AgentIdleTimeoutError(silentMs);
          }
          if (maintenance) {
            this.assertActive();
            if (timedOut || cancellationExpired) throw new Error('Context compaction cancellation was not confirmed');
            compactCancelled = outcome.status === 'cancelled' || outcome.stopReason === 'cancelled';
            if (!compactCancelled && outcome.stopReason && outcome.stopReason !== 'end_turn') throw new Error(`Context compaction ended without success: ${outcome.stopReason}`);
          } else if (!this.stopped && !cancellationExpired) {
            if (timedOut) reportIdleTimeout();
            this.options.onEvent({ type: 'completed', data: { stopReason: timedOut ? 'idle_timeout' : outcome.stopReason ?? outcome.status } });
          }
        } catch (error) {
          if (this.launcherCleanupError?.turn === turn) throw this.launcherCleanupError.failure;
          throw error;
        } finally {
          if (this.launcherCleanupError?.turn === turn) this.launcherCleanupError = undefined;
          finished = true;
          for (const pending of this.pendingPermissions.values()) pending.resolve({ outcome: 'reject_once' });
          this.pendingPermissions.clear();
          clearIdle();
          if (cancellationDeadline) clearTimeout(cancellationDeadline);
          if (retireTimer) clearTimeout(retireTimer);
          if (this.idleWatch === idleWatch) this.idleWatch = undefined;
          if (this.turn === turn) this.turn = undefined;
        }
      })();
      this.streams.add(stream);
      const releaseStream = () => {
        this.streams.delete(stream);
        if (this.timedOut?.stream === stream) this.timedOut = undefined;
      };
      void stream.then(releaseStream, releaseStream);
      return { completion: Promise.race([stream, idle]) };
    });
    await completion;
    return compactCancelled ? 'cancelled' as const : compactFailed ? 'failed' as const : 'completed' as const;
  }
  /**
   * PromptResponse.usage 只落在 ACPX 会话记录里（按用户消息 id 存），turn.result 不带，轮次结束后读一次。
   * 取最新一条按请求用量和会话累计成本上报；主动压缩的用量并入随后真实任务。重复的键由宿主去重、求差。
   */
  private async turnUsage(handle: AcpRuntimeHandle, includeMaintenance = true): Promise<NormalizedDriverEvent | undefined> {
    let usage: AcpRuntimeStatus['usage'];
    let runtimeModel: string | undefined;
    try {
      const status = await this.runtime.getStatus?.({ handle });
      usage = status?.usage;
      runtimeModel = status?.models?.currentModelId?.trim() || undefined;
    } catch (error) { this.warnCaught('turnUsage', error); return; }
    const latest = Object.entries(usage?.perRequest ?? {}).at(-1);
    const cost = usage?.cost?.amount;
    if (!latest && cost === undefined && !runtimeModel) return;
    const breakdown = latest ? { ...latest[1] } : undefined;
    const maintenance = includeMaintenance ? this.maintenanceUsage?.data : undefined;
    if (breakdown && maintenance?.breakdown && maintenance.usageRef !== latest?.[0]) {
      for (const key of ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens', 'thoughtTokens', 'totalTokens'] as const) {
        const value = maintenance.breakdown[key];
        if (typeof value === 'number') breakdown[key] = (breakdown[key] ?? 0) + value;
      }
    }
    if (includeMaintenance) this.maintenanceUsage = undefined;
    return { type: 'status', data: { state: 'turn_usage', ...(latest ? { usageRef: latest[0], breakdown } : {}), ...(cost !== undefined ? { cost: usage!.cost } : {}), ...(runtimeModel ? { runtimeModel } : {}) } };
  }
  /**
   * End this adapter's Agent processes when a timed-out turn never confirmed cancellation. Only children spawned by
   * this adapter's own runtime are signalled. The old turn stays result-unknown and nothing is resent.
   */
  private retireStuckAgent(stream: Promise<void>) {
    // stop() ends the processes itself once its own cancellation wait expires.
    const timedOut = this.timedOut;
    if (this.stopped || timedOut?.stream !== stream) return;
    timedOut.retired = true;
    this.endAgentProcesses();
  }
  /**
   * SIGTERM this adapter's Agent processes, then SIGKILL what still runs after a grace period. An Agent child that
   * leads its own process group is signalled as a group; otherwise its descendants are signalled one by one, so an
   * Agent started through a wrapper (npx, a shell) cannot survive as an orphan holding the stream open.
   */
  private endAgentProcesses() {
    const children = [...this.agentChildren], orphaned = [...this.unconfirmedTrees];
    const signal = (name: NodeJS.Signals) => {
      if (!children.length && !orphaned.length) return;
      const table = scanProcesses();
      for (const [child, tree] of children) tree.signal(name, () => { if (child.exitCode == null && child.signalCode == null) { try { child.kill(name); } catch { /* Already gone. */ } } }, table);
      for (const tree of orphaned) tree.signal(name, () => {}, table);
    };
    signal('SIGTERM');
    setTimeout(() => signal('SIGKILL'), STUCK_AGENT_KILL_GRACE_MS).unref?.();
  }
  /**
   * A timed-out public send has ended, but its SDK cleanup can still be in progress. Wait without occupying the
   * resource lane or resending its input. The wait is bounded by retireStuckAgent, which ends a stuck Agent; a
   * prompt that waited for that is rejected unsent, and the next one reconnects normally.
   */
  private async settlePreviousTurn() {
    const previous = this.timedOut;
    if (!previous) return;
    const unconfirmed = (message: string) => Object.assign(new PromptNotWrittenError(message), { detailCode: ACP_CANCEL_UNCONFIRMED });
    if (!previous.unconfirmed) {
      const remaining = Math.min(MAX_TIMER_MS, Math.max(0, previous.retireAt + STUCK_AGENT_SETTLE_MS - performance.now()));
      let timer: NodeJS.Timeout | undefined;
      const settled = await this.whileActive(() => Promise.race([
        previous.stream.then(() => true, () => true),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), remaining); }),
      ])).finally(() => clearTimeout(timer));
      if (settled && !previous.retired) return;
      if (settled) throw unconfirmed('上一轮超时后 Agent 一直没有确认取消，这条消息没有发出。系统已结束卡住的 Agent，下一条消息会自动重新连接原会话，直接重发即可。');
      previous.unconfirmed = true;
    }
    throw unconfirmed('上一轮超时后 Agent 一直没有确认取消，系统也没能结束它，这条消息没有发出。请停止会话后再发。');
  }
  async send(input: string|DriverSubmission) {
    const submission=typeof input==='string'?undefined:input;
    const prompt=typeof input==='string'?input:input.prompt;
    if(this.options.context?.protocol==='controlled-v1'&&!submission)throw new Error('DRIVER_SUBMISSION_REQUIRED');
    this.assertActive();
    if (this.sending) throw new Error('ACP turn already in progress');
    this.sending = true;
    try {
      await this.settlePreviousTurn();
      await this.sendTurn(prompt,submission);
    } finally { this.sending = false; }
  }
  async compact(submission?: DriverSubmission): Promise<'completed' | 'failed' | 'unsupported' | 'cancelled'> {
    this.assertActive();
    if (this.options.context?.protocol === 'controlled-v1' && !submission) throw new Error('DRIVER_SUBMISSION_REQUIRED');
    if (this.sending) throw new Error('ACP turn already in progress');
    this.sending = true;
    this.compacting = true;
    const interruptVersion = this.interruptVersion;
    try {
      await this.settlePreviousTurn();
      const supported = await this.resourceOperation(async () => {
        const handle = await this.ensureHandle();
        const status = await this.runtime.getStatus?.({ handle });
        this.assertActive();
        return status?.availableCommands?.some(command => command.name.replace(/^\//, '') === 'compact') === true;
      });
      if (this.interruptVersion !== interruptVersion) throw new Error('Context compaction was interrupted');
      if (!supported) {
        this.options.onEvent({ type: 'status', data: { state: 'compaction', phase: 'unsupported', proactive: true } });
        return 'unsupported';
      }
      const previousUsage = await this.turnUsage(this.handle!, false);
      if (this.interruptVersion !== interruptVersion) throw new Error('Context compaction was interrupted');
      this.options.onEvent({ type: 'status', data: { state: 'compaction', phase: 'start', proactive: true } });
      try {
        const phase = await this.sendTurn('/compact', submission, true);
        const usage = await this.turnUsage(this.handle!, false);
        if (usage?.data.usageRef && usage.data.usageRef !== previousUsage?.data.usageRef) {
          if (phase === 'cancelled') this.options.onEvent(usage);
          else this.maintenanceUsage = usage;
        }
        this.options.onEvent({ type: 'status', data: { state: 'compaction', phase, proactive: true } });
        return phase;
      } catch (error) {
        if (!this.stopped) this.options.onEvent({ type: 'status', data: { state: 'compaction', phase: 'failed', proactive: true } });
        throw error;
      }
    } finally { this.sending = false; this.compacting = false; }
  }
  /** Inject into the prompt in flight through `_session/steering`; only agents that advertise it and honour promptRequired get the request. */
  async steer(prompt: string): Promise<DriverSteeringOutcome> {
    // Only issuing the request joins the resource sequence: an agent that never answers must not hold up interrupt or the next turn.
    const request = await this.resourceOperation(async () => {
      const handle = this.handle;
      if (this.compacting || !this.turn || !handle || this.turnCancelling) return 'promptRequired' as const;
      if (!this.runtime.requestActiveTurnExtension) return 'unsupported' as const;
      return { reply: this.runtime.requestActiveTurnExtension({
        handle, method: '_session/steering',
        // Opt into promptRequired: an idle agent must return the content instead of starting a turn Dutydeck does not own.
        params: { prompt: [{ type: 'text', text: prompt }], _meta: { steering: { idleBehavior: 'promptRequired' } } },
        supported: agent => (agent?._meta?.steering as { supported?: unknown } | undefined)?.supported === true && promptRequiredSteeringAgents.has(agent?.agentInfo?.name ?? '')
      }) };
    });
    if (typeof request === 'string') return request;
    const result = await request.reply;
    if (!result.active) return 'promptRequired';
    if (!result.supported) return 'unsupported';
    const outcome = (result.response as { outcome?: unknown } | undefined)?.outcome;
    if (outcome === 'injected') this.idleWatch?.refresh();
    if (outcome === 'injected' || outcome === 'startedNewTurn' || outcome === 'promptRequired') return outcome;
    throw new Error(`Agent ${this.agent.id} did not accept the steering message (${String(outcome)})`);
  }
  /** 没有在途、在收尾或在压缩的 prompt。 */
  isIdle() { return !this.stopped && !this.sending && !this.turn && !this.timedOut && !this.compacting; }
  async interrupt() {
    this.interruptVersion++;
    this.turnCancelling = true;
    this.idleWatch?.clear();
    for (const pending of this.pendingPermissions.values()) pending.resolve({ outcome: 'reject_once' });
    this.pendingPermissions.clear();
    await this.resourceOperation(async () => {
      const turn = this.turn;
      if (turn) await turn.cancel({ reason: 'Dutydeck interrupt' });
      else if (this.handle) await this.runtime.cancel({ handle: this.handle, reason: 'Dutydeck interrupt' });
    });
  }
  async resume() { await this.start(); }
  stop(options: { discardSession?: boolean } = {}): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopped = true;
    // 取消后不再向任何订阅者回调（历史快照仍可被新订阅者只读重放）。
    this.transcriptListeners.clear();
    this.idleWatch?.clear();
    this.revocation.abort();
    for (const pending of this.pendingPermissions.values()) pending.resolve({ outcome: 'reject_once' });
    this.pendingPermissions.clear();
    const turn = this.turn;
    const resources = [...this.resourceOperations];
    const streams = [...this.streams];
    let resolveStop!: () => void;
    let rejectStop!: (error: unknown) => void;
    this.stopping = new Promise<void>((resolve, reject) => { resolveStop = resolve; rejectStop = reject; });
    // This task continues after a public stop rejection. It owns late resources
    // and SDK cleanup; the public promise only reports their success or first error.
    // An Agent that never answers the cancel keeps cancel, close and its streams pending: end it after a bound.
    const forced = setTimeout(() => this.endAgentProcesses(), STOP_CANCEL_TIMEOUT_MS);
    forced.unref?.();
    void (async () => {
      const errors: unknown[] = [];
      const observe = async (operation: () => Promise<unknown>) => {
        try { await operation(); }
        catch (error) {
          if (!(error instanceof AcpxStoppedError)) {
            errors.push(error);
            rejectStop(new AggregateError(errors, errors.map(error => error instanceof Error ? error.message : String(error)).join('; ')));
          }
        }
      };
      // Cancel and resource creation are observed independently. Neither failure
      // skips closing handles that were produced by another pending operation.
      const cancelling = observe(async () => { if (turn) await turn.cancel({ reason: 'Dutydeck stop' }); });
      const closeHandles = async (handles = [...this.handles]) => {
        await Promise.all(handles.map(handle => observe(() => this.runtime.close({ handle, reason: 'Dutydeck stop' }))));
      };
      // An entered RPC can require connection closure to finish. Close known
      // handles immediately, then fence its writes and any late-created handle.
      const closingKnownHandles = closeHandles();
      await Promise.all([closingKnownHandles, ...resources.map(pending => observe(() => pending))]);
      if (resources.length) await closeHandles();
      await cancelling;
      await Promise.allSettled(streams);
      // ACPX's timeout can reject before its actual start continuation finishes.
      while (this.sdkCreations.size) await Promise.all([...this.sdkCreations.values()].map(creation => creation.promise));
      // A turn may retain its client during finalization after the first close.
      if (streams.length) await closeHandles();
      this.handle = undefined;
      if (options.discardSession && this.options.context?.protocol!=='controlled-v1' && !errors.length) await observe(() => this.resetPersistentState(true));
      // Failed resource cleanup must remain visible, and its env file must remain
      // available for diagnosis/recovery. No replacement instance is authorized.
      if (errors.length) return;
      this.handles.clear();
      if (this.processes.size === 0) this.launch.cleanup();
    })().finally(() => { clearTimeout(forced); this.stopResourcesSettled = true; }).then(resolveStop, rejectStop);
    return this.stopping;
  }
  async resolvePermission(id: string, approved: boolean) {
    const pending = this.pendingPermissions.get(id);
    if (this.stopped || !pending || approved && !pending.disclosed) return false;
    if (!this.permissionActive(pending.turn, pending.interruptVersion)) {
      if (this.pendingPermissions.get(id) === pending) this.pendingPermissions.delete(id);
      this.idleWatch?.refresh();
      return false;
    }
    this.pendingPermissions.delete(id); this.idleWatch?.refresh(); pending.resolve({ outcome: approved ? 'allow_once' : 'reject_once' }); return true;
  }
  async setModel(model: string) { await this.setRuntimeOption('model', model, `Agent ${this.agent.id} does not support runtime model switching`); }
  async setReasoningEffort(reasoningEffort: string) { await this.setRuntimeOption('reasoningEffort', reasoningEffort, `Agent ${this.agent.id} does not support runtime reasoning effort switching`); }
  private async setRuntimeOption(key: 'model' | 'reasoningEffort', value: string, missing: string) {
    if(this.options.context?.protocol==='controlled-v1')throw new Error('NATIVE_CONFIGURATION_INTENT_REQUIRED');
    await this.resourceOperation(async () => {
      await this.ensureHandle();
      this.assertActive();
      await this.applyOption(key, value, missing, configurationRejected);
      this.assertActive();
      this.agent[key] = value;
    });
  }
  setRiskPolicy(policy?: ToolRiskPolicy) { this.riskPolicy = policy; }
  /** 本实例直接拉起、仍在运行的进程（Agent 与宿主终端），它们的后代构成受管进程树。 */
  processIds() { return [...this.processes.keys()].flatMap(child => child.pid ? [child.pid] : []); }
  killActive() { void this.interrupt().catch(error => this.warnCaught('killActive.interrupt', error)); }
}
