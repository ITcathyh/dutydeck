import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { RuntimeError, errorMessage, makeId, now, sessionConfigOf, workspaceModes, type AgentCapabilities, type AgentConfig, type BoundExecutionRepository, type EventType, type ExecutionActor, type RepositoryBundle, type Session, type SessionFence, type SessionKindSpec, type StartSessionInput, type WorkspaceResponse } from '@dutydeck/shared';
import { commandExists } from '@dutydeck/shared/execution';
import { eventJson } from '../ledger.js';
import { owner, RevokedOperation, type Owner, type RuntimeSessionMutations } from '../ownership.js';
import { isNonGitWorkspace, uncommittedWorkspacePart, type WorkspaceManager } from '../workspace.js';
import type { DriverRegistry } from './driver-registry.js';
import type { DriverSupervisor } from './driver-supervisor.js';
import type { RuntimeHost } from './host-ports.js';
import { isSameOrIntersectingPath } from './paths.js';

interface SessionStarterDependencies {
  registry: Pick<DriverRegistry, 'capabilities'>;
  repos: Pick<RepositoryBundle, 'agents' | 'sessions' | 'artifacts' | 'execution'>;
  options: Pick<RuntimeHost, 'sessionKinds' | 'launch'>;
  supervisor: Pick<DriverSupervisor, 'reconnect' | 'drivers' | 'stopDriver' | 'deferStart'>;
  workspaces: Pick<WorkspaceManager, 'root' | 'prepare'>;
  cleaningDirs: ReadonlyMap<string, string>;
  preparingWorkspaces: Map<string, Set<Owner>>;
  workspacePreparations: Set<Promise<WorkspaceResponse>>;
  startingWorkSessions: Set<string>;
  /** The caller must persist the delegation admission before creating this session. */
  backgroundStarts: Map<string, Promise<Session>>;
  assertReady(): void;
  scoped<T>(id: string, operation: () => Promise<T>): Promise<T>;
  bound(): BoundExecutionRepository;
  fence(session: Session): SessionFence;
  finalizeWorkspace(session: Session): Promise<Session>;
  saveState(session: Session, state: Session['state'], error?: string): Promise<void>;
  patchSession(id: string, patch: Partial<Session>): Promise<Session>;
  artifact(method: 'saveError', ...args: Parameters<RepositoryBundle['artifacts']['saveError']>): Promise<unknown>;
  emit(sessionId: string, type: EventType, data: unknown): Promise<unknown>;
  withSessionMetadata(session: Session): Promise<Session>;
  resourceBlockers(id: string): unknown[];
  warnCaught(location: string, sessionId: string | undefined, error: unknown): void;
  kindForSource(source: Session['source']): SessionKindSpec | undefined;
  probe(agent: AgentConfig): ReturnType<DriverRegistry['probe']>;
  commandSwapWindow(): Promise<void>;
  /** Public entry points re-entered after waiting for a concurrent start of the same identity. */
  startBackgroundSession(input: StartSessionInput, stableSessionId: string, beforeStart: () => Promise<void>): Promise<Session>;
  startMemorySession(input: StartSessionInput, stableSessionId: string, beforeStart: () => Promise<void>): Promise<Session>;
  startScheduleSession(input: StartSessionInput, stableSessionId: string, beforeStart: () => Promise<void>): Promise<Session>;
  startImportedSession(input: StartSessionInput, stableSessionId: string): Promise<Session>;
  stop(id: string, actor?: ExecutionActor): Promise<void>;
}

/** 会话出生路径：校验、工作区准备、驱动启动；进行中的登记留在 DutydeckRuntime 上。 */
export class SessionStarter {
  constructor(private readonly mutations: RuntimeSessionMutations, private readonly deps: SessionStarterDependencies) {}

  async start(input: StartSessionInput, startWithTask = false): Promise<Session> {
    this.deps.assertReady();
    const refusal = this.deps.kindForSource(input?.source)?.publicStartError?.();
    if (refusal) throw refusal;
    return this.startSession(input, undefined, startWithTask);
  }

  private validateKind(spec: SessionKindSpec, id: string, input: StartSessionInput) {
    if (id.search(spec.idPattern) < 0) throw spec.invalidIdentity();
    spec.validate(undefined, input);
  }

  /** Internal orchestration entry: mapping and authority must be durable before birth. */
  async startWorkItemSession(input: StartSessionInput, stableSessionId: string, beforeStart: () => Promise<void>): Promise<Session> {
    const spec = this.deps.options.sessionKinds.workItem;
    this.validateKind(spec, stableSessionId, input);
    return this.deps.scoped(stableSessionId, async () => {
    await this.mutations.wait(() => beforeStart());
    const existing = await this.mutations.wait(() => this.deps.repos.sessions.get(stableSessionId));
    if (existing) {
      spec.validate(existing, input);
      return existing;
    }
    if (this.deps.startingWorkSessions.has(stableSessionId)) throw new RuntimeError('WORK_SESSION_STARTING', 'Work session start is already in progress', 409);
    this.deps.startingWorkSessions.add(stableSessionId);
    try { return await this.startSession(input, { id: stableSessionId, beforeStart }); }
    finally { this.deps.startingWorkSessions.delete(stableSessionId); }
    });
  }

  async startBackgroundSession(input: StartSessionInput, stableSessionId: string, beforeStart: () => Promise<void>): Promise<Session> {
    this.deps.assertReady();
    const spec = this.deps.options.sessionKinds.collaboration;
    this.validateKind(spec, stableSessionId, input);
    return this.startStable(input, stableSessionId, beforeStart, 'Background', async (existing, agent) => {
      spec.validate(existing, input, agent);
      return existing;
    }, () => this.deps.startBackgroundSession(input, stableSessionId, beforeStart));
  }

  /**
   * Shared birth path for stable-identity sessions: reuse an existing session after `reuse` checks its frozen
   * configuration, otherwise reserve the identity in `backgroundStarts` and start it. `retry` re-enters the
   * public entry point (re-validating) after waiting for a concurrent start of the same identity.
   */
  private async startStable(input: StartSessionInput, stableSessionId: string, beforeStart: () => Promise<void>, label: string,
    reuse: (existing: Session, agent: AgentConfig) => Promise<Session>, retry: () => Promise<Session>, deferStart = false): Promise<Session> {
    await beforeStart();
    const pending = this.deps.backgroundStarts.get(stableSessionId);
    if (pending) { await pending; return retry(); }
    const agent = await this.deps.repos.agents.get(input.agentId);
    if (!agent) throw new RuntimeError('AGENT_NOT_FOUND', `${label} Agent not found`, 404);
    const existing = await this.deps.repos.sessions.get(stableSessionId);
    if (existing) return reuse(existing, agent);
    // Recheck after the asynchronous reads before reserving the stable identity.
    const raced = this.deps.backgroundStarts.get(stableSessionId);
    if (raced) { await raced; return retry(); }
    const start = this.startSession(input, { id: stableSessionId, beforeStart, deferStart });
    this.deps.backgroundStarts.set(stableSessionId, start);
    try { return await start; } finally { if (this.deps.backgroundStarts.get(stableSessionId) === start) this.deps.backgroundStarts.delete(stableSessionId); }
  }

  private sessionCapability(agent: AgentConfig, input: StartSessionInput) {
    const configured = { ...agent, ...sessionConfigOf(agent, input) };
    return { configured, capability: this.deps.probe(configured) };
  }

  /** For a new session a missing command gets one more probe after the swap window. */
  private async newSessionCapability(agent: AgentConfig, input: StartSessionInput) {
    const result = this.sessionCapability(agent, input);
    if (result.capability.available || commandExists(result.configured.command)) return result;
    await this.deps.commandSwapWindow();
    return commandExists(result.configured.command) ? this.sessionCapability(agent, input) : result;
  }

  /** Resolve auto transport before the memory job freezes its permission posture. */
  async resolveMemorySessionInput(input: StartSessionInput): Promise<StartSessionInput & { protocol: AgentCapabilities['protocol'] }> {
    this.deps.assertReady();
    this.deps.options.sessionKinds.memory.validateScope(input);
    const agent = await this.deps.repos.agents.get(input.agentId);
    if (!agent) throw new RuntimeError('AGENT_NOT_FOUND', 'Memory Agent not found', 404);
    const { configured, capability } = await this.newSessionCapability(agent, input);
    if (!capability.available) throw new RuntimeError('AGENT_UNAVAILABLE', capability.detail ?? 'Agent unavailable', 503);
    if (this.deps.registry.capabilities(capability.protocol)?.permissionPosture === false) throw new RuntimeError('MEMORY_AGENT_UNSUPPORTED', 'Legacy PTY cannot enforce memory permissions', 422);
    return { ...input, protocol: capability.protocol, cwd: configured.cwd, model: configured.model, reasoningEffort: configured.reasoningEffort, permissionMode: this.deps.registry.capabilities(capability.protocol)?.persistentTerminal ? 'ask' : 'deny-all' };
  }

  async startMemorySession(input: StartSessionInput, stableSessionId: string, beforeStart: () => Promise<void>): Promise<Session> {
    this.deps.assertReady();
    const spec = this.deps.options.sessionKinds.memory;
    this.validateKind(spec, stableSessionId, input);
    return this.startStable(input, stableSessionId, beforeStart, 'Memory', async (existing, agent) => {
      const { capability } = this.sessionCapability(agent, input);
      spec.validate(existing, input, agent, capability.protocol);
      return existing;
    }, () => this.deps.startMemorySession(input, stableSessionId, beforeStart));
  }

  /** The schedule admission and frozen configuration must be durable before session birth. */
  async startScheduleSession(input: StartSessionInput, stableSessionId: string, beforeStart: () => Promise<void>): Promise<Session> {
    this.deps.assertReady();
    // independent 计划用受管 worktree；fresh 计划每次触发一个新会话，沿用来源会话的共享目录。
    const spec = this.deps.options.sessionKinds.schedule;
    this.validateKind(spec, stableSessionId, input);
    return this.startStable(input, stableSessionId, beforeStart, 'Schedule', async (existing, agent) => {
      const current = await this.deps.withSessionMetadata(existing);
      const { capability } = this.sessionCapability(agent, input);
      spec.validate(current, input, agent, capability.protocol);
      // Reusing a schedule session re-runs the admission hook against the existing identity.
      await beforeStart();
      return current;
    }, () => this.deps.startScheduleSession(input, stableSessionId, beforeStart));
  }

  /** The caller has bound this identity to a native session. The Agent starts with the first task, not here. */
  async startImportedSession(input: StartSessionInput, stableSessionId: string): Promise<Session> {
    this.deps.assertReady();
    if (!/^ses_import_[a-f0-9]{64}$/.test(stableSessionId)) throw new RuntimeError('INVALID_SESSION_INPUT', 'Invalid imported session identity', 400);
    return this.startStable(input, stableSessionId, async () => {}, 'Imported', existing => this.deps.withSessionMetadata(existing),
      () => this.deps.startImportedSession(input, stableSessionId), true);
  }

  /** A persisted stopped flag alone is not evidence that a previous process stopped. */
  async stopWorkItemSession(sessionId: string, actor: ExecutionActor): Promise<boolean> {
    this.deps.assertReady();
    const session = await this.deps.repos.sessions.get(sessionId);
    if (session?.source !== this.deps.options.sessionKinds.workItem.source) throw new RuntimeError('INVALID_WORK_SESSION', 'Not a work-item session', 409);
    const startupPending = this.deps.startingWorkSessions.has(sessionId);
    await this.deps.stop(sessionId, actor);
    if (!actor || actor.kind === 'unspecified') throw new RuntimeError('ACTOR_REQUIRED', 'Work-item cancellation requires its recorded actor', 403);
    return !startupPending && this.deps.resourceBlockers(sessionId).length === 0;
  }

  async prepareWorkspace(sessionId: string, sourceCwd: string, workspaceMode: WorkspaceResponse['mode'], beforePrepare?: () => Promise<void>, baseline?: string): Promise<WorkspaceResponse> {
    const canonicalSource = await this.mutations.wait(() => realpath(sourceCwd).catch(() => sourceCwd));
    const canonicalWorkspaceRoot = await this.mutations.wait(() => realpath(this.deps.workspaces.root).catch(() => this.deps.workspaces.root));
    this.mutations.check();
    const canonicalTarget = workspaceMode === 'worktree' ? join(canonicalWorkspaceRoot, sessionId) : canonicalSource;
    const pathsToProtect = canonicalTarget === canonicalSource ? [canonicalSource] : [canonicalSource, canonicalTarget];

    for (const [cleaningDir] of this.deps.cleaningDirs) {
      for (const p of pathsToProtect) {
        if (isSameOrIntersectingPath(cleaningDir, p)) {
          throw new RuntimeError('WORKSPACE_CONFLICT', '工作区目录正在清理中，无法启动会话', 409);
        }
      }
    }

    const preparationOwner = owner(sessionId, this.mutations.current());
    let preparation: Promise<WorkspaceResponse> | undefined;
    for (const p of pathsToProtect) {
      let set = this.deps.preparingWorkspaces.get(p);
      if (!set) {
        set = new Set();
        this.deps.preparingWorkspaces.set(p, set);
      }
      set.add(preparationOwner);
    }
    try {
      await this.mutations.wait(() => beforePrepare?.() ?? Promise.resolve());
      this.mutations.check();
      preparation = this.mutations.run(preparationOwner, () => this.deps.workspaces.prepare(sessionId, sourceCwd, workspaceMode, baseline));
      this.deps.workspacePreparations.add(preparation);
      return await this.mutations.wait(preparation);
    } finally {
      const release = () => {
        preparationOwner.revoke({ code: 'workspace_preparation_finished', by: 'DutydeckRuntime.prepareWorkspace' });
        if (preparation) this.deps.workspacePreparations.delete(preparation);
        for (const p of pathsToProtect) {
          const set = this.deps.preparingWorkspaces.get(p);
          if (set) { set.delete(preparationOwner); if (!set.size) this.deps.preparingWorkspaces.delete(p); }
        }
      };
      if (preparation) void preparation.then(release, release); else release();
    }
  }

  private async startSession(input: StartSessionInput, owned?: { id: string; beforeStart: () => Promise<void>; deferStart?: boolean }, startWithTask = false): Promise<Session> {
    if (!input || typeof input !== 'object' || typeof input.agentId !== 'string' || !input.agentId.trim()) {
      throw new RuntimeError('INVALID_SESSION_INPUT', 'agentId must be a non-empty string', 400);
    }
    if (input.cwd !== undefined && (typeof input.cwd !== 'string' || !input.cwd.trim())) {
      throw new RuntimeError('INVALID_WORKSPACE_SOURCE', 'cwd must be a non-empty string', 400);
    }
    if (input.workspaceMode !== undefined && !(workspaceModes as readonly unknown[]).includes(input.workspaceMode)) {
      throw new RuntimeError('INVALID_WORKSPACE_MODE', 'workspaceMode must be shared or worktree', 400);
    }
    const agent = await this.deps.repos.agents.get(input.agentId);
    if (!agent) throw new RuntimeError('AGENT_NOT_FOUND', `Unknown agent: ${input.agentId}`, 404);
    const sourceCwd = input.cwd ?? agent.cwd ?? process.cwd();
    const { configured: initialConfigured, capability } = await this.newSessionCapability(agent, input);
    if (!capability.available) throw new RuntimeError('AGENT_UNAVAILABLE', capability.detail ?? 'Agent unavailable', 503);
    const capabilities = this.deps.registry.capabilities(capability.protocol, initialConfigured);
    if (!capabilities) throw new RuntimeError('DRIVER_UNAVAILABLE', `No driver provider for ${capability.protocol}`, 503);
    if (!capabilities.permissionPosture) {
      throw new RuntimeError('PERMISSION_MODE_UNSUPPORTED', 'Legacy PTY transport cannot enforce a permission posture or expose interactive approval; use an ACP or PTY CLI Agent', 422);
    }
    if (capabilities.persistentTerminal && initialConfigured.permissionMode !== 'ask' && initialConfigured.permissionMode !== 'full-trust'
      && !(initialConfigured.permissionMode === 'approve-reads' && capabilities.remoteApproval)) {
      throw new RuntimeError('PERMISSION_MODE_UNSUPPORTED', 'PTY Agent only supports ask (approve in the terminal) or explicit full-trust mode; approve-reads requires a Claude Code family CLI', 422);
    }
    if (input.nativeForkSessionId && !capabilities.nativeFork) {
      throw new RuntimeError('FORK_UNSUPPORTED', 'This Agent does not support native session copying', 422);
    }
    // Decide before writing the session or workspace intent so fallback uses a single identity.
    const requestedMode = input.workspaceMode ?? 'shared';
    const workspaceMode = !owned && requestedMode === 'worktree' && input.fallbackToShared === true && await isNonGitWorkspace(sourceCwd)
      ? 'shared' : requestedMode;
    // A failed preparation keeps its record and blocks every session in the repository.
    const uncommitted = !owned && workspaceMode === 'worktree' ? await uncommittedWorkspacePart(sourceCwd) : undefined;
    if (uncommitted) {
      throw new RuntimeError('WORKSPACE_PREPARATION_FAILED', uncommitted === 'repository'
        ? `任务没有创建：「${sourceCwd}」所在的 Git 仓库还没有任何提交，建不出独立工作目录（worktree）。请先提交一次，或选择直接使用所选目录。`
        : `任务没有创建：「${sourceCwd}」还没有提交到 Git，独立工作目录（worktree）里不会有它。请先提交这个目录，或选择直接使用所选目录。`, 422);
    }
    const terminalBackend = capabilities.persistentTerminal ? await this.deps.options.launch.terminalBackend?.() ?? 'tmux' : undefined;
    const session: Session = { terminalBackend, id: owned?.id ?? makeId('ses'), agentId: agent.id, state: 'created', cwd: sourceCwd, workspaceMode, model: initialConfigured.model, codexProfile: initialConfigured.codexProfile, reasoningEffort: initialConfigured.reasoningEffort, permissionMode: initialConfigured.permissionMode, source: input.source, sourceId: input.sourceId, protocol: capability.protocol, runId: makeId('run'), createdAt: now(), updatedAt: now(), systemPrompt: agent.systemPrompt };
    return this.deps.scoped(session.id, async () => {
    await this.mutations.write(session.id, async () => this.deps.bound().createSession(eventJson(session) as unknown as Session));

    let workspace: WorkspaceResponse;
    try {
      workspace = await this.prepareWorkspace(session.id, sourceCwd, workspaceMode, owned?.beforeStart, owned ? input.workspaceBaseline : undefined);
      Object.assign(session, await this.deps.finalizeWorkspace(session));
      session.workspaceSourceCwd = workspace.sourceCwd;
      await this.mutations.write(session.id, () => this.deps.repos.artifacts.ensureLocalProject(session.cwd));

    } catch (error) {
      if (error instanceof RevokedOperation || error instanceof RuntimeError && error.code === 'WORKSPACE_CONFLICT') throw error;
      const message = errorMessage(error);
      session.state = 'failed'; session.error = message; session.updatedAt = now();
      await this.deps.saveState(session, 'failed', message);
      await this.deps.artifact('saveError', session.id, message);
      throw new RuntimeError('WORKSPACE_PREPARATION_FAILED', `Session ${session.id}: ${message}`, 422);
    }
    await this.mutations.wait(() => owned?.beforeStart() ?? Promise.resolve());
    const launch = this.deps.options.launch;
    if (owned?.deferStart || startWithTask && capabilities.launchSystemPrompt && !input.nativeForkSessionId && !launch.driverFactory && !launch.ptyDriverFactory) {
      // The first accepted task provides the fixed prompt and current authority at launch.
      await this.deps.saveState(session, 'idle');
      this.deps.supervisor.deferStart(session.id);
      return this.deps.withSessionMetadata(session);
    }
    await this.deps.saveState(session, 'starting');
    try {
      await this.deps.supervisor.reconnect(session, true, undefined, false, input.nativeForkSessionId, true);
      await this.mutations.wait(() => owned?.beforeStart() ?? Promise.resolve());
      await this.deps.saveState(session, 'idle'); return this.deps.withSessionMetadata(session);
    } catch (error) {
      if (error instanceof RevokedOperation) throw error;
      const message = errorMessage(error);
      const driver = this.deps.supervisor.drivers.get(session.id);
      try { if (driver) await this.deps.supervisor.stopDriver(session.id, driver, true); } catch (failure) { this.deps.warnCaught('startSession.stopFailedDriver', session.id, failure); }
      await this.deps.artifact('saveError', session.id, message);
      if (!this.deps.resourceBlockers(session.id).length&&!this.deps.repos.execution.getNativeContext(session.id)) Object.assign(session, await this.deps.patchSession(session.id, { archivedAt: now() }));
      await this.deps.saveState(session, 'failed', message);
      await this.deps.emit(session.id, 'error', { message });
      if (error instanceof RuntimeError && error.code === 'DRIVER_UNAVAILABLE') throw error;
      throw new RuntimeError('START_FAILED', message, 503);
    }
    });
  }
}
