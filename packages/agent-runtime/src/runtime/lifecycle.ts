import { errorMessage, RuntimeError, makeId, now, type AgentConfig, type AgentDriver, type BoundExecutionRepository, type CommitResult, type ExecutionActor, type RepositoryBundle, type Session, type SessionFence, type WorkspaceResponse } from '@dutydeck/shared';
import type { DutydeckRuntime } from '../index.js';
import type { DriverConfigurationLedger, LocalDriverLedger } from '../ledger.js';
import { owner, type Owner, type RevocationReason, type RuntimeSessionMutations } from '../ownership.js';
import type { WorkspaceManager } from '../workspace.js';
import type { DriverRegistry } from './driver-registry.js';
import type { DriverSupervisor } from './driver-supervisor.js';
import type { RuntimeHost } from './host-ports.js';
import type { RecoveryService } from './recovery-service.js';
import type { Scheduler } from './scheduler.js';
import type { TurnRunner } from './turn-runner.js';

interface SessionLifecycleDependencies {
  registry: Pick<DriverRegistry, 'supports'>;
  repos: Pick<RepositoryBundle, 'agents' | 'sessions' | 'execution'>;
  options: Pick<RuntimeHost, 'policy'>;
  supervisor: Pick<DriverSupervisor, 'drivers' | 'assertReplaceable' | 'reconnect' | 'discardUnacquiredStart' | 'driverOperation' | 'loadStopBlock' | 'revokeSession'>;
  scheduler: Pick<Scheduler, 'projectQueue' | 'unblockQueue' | 'scheduleQueue' | 'queuedTasks'>;
  runner: Pick<TurnRunner, 'changeDriverConfiguration'>;
  recovery: Pick<RecoveryService, 'persistTerminalReceipt' | 'requireRecoveryOwner'>;
  configurations: Pick<DriverConfigurationLedger, 'assertClear'>;
  localResources: Pick<LocalDriverLedger, 'get' | 'ready'>;
  workspaces: Pick<WorkspaceManager, 'get'>;
  lifecycles: Map<string, Owner>;
  assertReady(): void;
  assertVerificationRecoverySafe(sessionId: string): void;
  scoped<T>(id: string, operation: () => Promise<T>): Promise<T>;
  active(id: string): Promise<{ session: Session; driver?: AgentDriver }>;
  lifecycle(id: string): Owner;
  transition(id: string, reason?: RevocationReason): Owner;
  agentForSessionProtocol(agent: AgentConfig, session: Session): AgentConfig;
  saveState(session: Session, state: Session['state'], error?: string): Promise<void>;
  patchSession(id: string, patch: Partial<Session>): Promise<Session>;
  withSessionMetadata(session: Session): Promise<Session>;
  flushInsightSources(driver: AgentDriver): void;
  bound(): BoundExecutionRepository;
  fence(session: Session): SessionFence;
  wake<T extends CommitResult>(result: T): T;
  clearSessionTaskReports(sessionId: string): Promise<void>;
  resourceBlockers(id: string, reuseOwned?: boolean): Array<{ resourceId?: string }>;
  recoveryInFlight(id: string): boolean;
  prepareWorkspace(sessionId: string, sourceCwd: string, workspaceMode: WorkspaceResponse['mode']): Promise<WorkspaceResponse>;
  finalizeWorkspace(session: Session): Promise<Session>;
  interrupt: DutydeckRuntime['interrupt'];
  inspectExecutionRecovery: DutydeckRuntime['inspectExecutionRecovery'];
}

/** 会话的暂停、恢复、停止、归档与重启；生命周期令牌留在 DutydeckRuntime 上。 */
export class SessionLifecycle {
  /** 恢复时没能确认终端是否还在的驱动：原样留着，再次恢复时用它重新核对，不另起一个。 */
  private readonly unverified = new WeakSet<AgentDriver>();
  constructor(private readonly mutations: RuntimeSessionMutations, private readonly deps: SessionLifecycleDependencies) {}

  /** 会话上只剩这个待核对的驱动时交给恢复流程继续用；同时点两次恢复只有一次能拿到，没核对出结果再放回来。 */
  private async takeUnverified(id: string): Promise<AgentDriver | undefined> {
    const driver = this.deps.supervisor.drivers.get(id);
    if (!driver || !this.unverified.delete(driver)) return undefined;
    try {
      await this.deps.supervisor.loadStopBlock(id);
      this.deps.supervisor.assertReplaceable(id);
      const own = this.deps.localResources.get(driver)!;
      if (this.deps.resourceBlockers(id).every(({ resourceId }) => resourceId === own.resourceId || resourceId === own.operationId)) return driver;
    } catch (error) { this.unverified.add(driver); throw error; }
    this.unverified.add(driver);
    return undefined;
  }

  async pause(id: string, actorId?: string) {
    return this.deps.scoped(id, async () => {
      const { session } = await this.deps.active(id);
      const agent = await this.mutations.wait(() => this.deps.repos.agents.get(session.agentId));
      if (!agent || !this.deps.agentForSessionProtocol(agent, session).capabilities.pause) throw new RuntimeError('UNSUPPORTED_CAPABILITY', 'Agent does not support pause', 422);
      this.mutations.check();
      return this.deps.interrupt(id, undefined, actorId);
    });
  }
  async resume(id: string) {
    this.deps.assertReady();
    if (this.deps.lifecycle(id).revoked) {
      this.mutations.run(undefined, () => this.deps.supervisor.assertReplaceable(id));
      const transition = this.deps.transition(id);
      this.deps.lifecycles.set(id, owner(id, transition));
    }
    return this.deps.scoped(id, async () => {
      const { session } = await this.deps.active(id);
      const agent = await this.mutations.wait(() => this.deps.repos.agents.get(session.agentId));
      if (!agent || !this.deps.agentForSessionProtocol(agent, session).capabilities.resume) throw new RuntimeError('UNSUPPORTED_CAPABILITY', 'Agent does not support resume', 422);
      await this.mutations.wait(() => this.deps.configurations.assertClear(id));
      const { state, error: stateError } = session;
      const unverified = await this.takeUnverified(id);
      // 终端存活未知时账本不允许改成「启动中」，核对出结果之前保持原状态。
      if (!unverified) await this.deps.saveState(session, 'starting');
      const driver = unverified ?? await this.deps.supervisor.reconnect(session, false).catch(async error => {
        if (this.mutations.valid() && (await this.deps.repos.sessions.get(id))?.state === 'starting') await this.deps.saveState(session, state, stateError ?? undefined);
        throw error;
      });
      const owned=this.deps.localResources.get(driver),token=this.mutations.current();
      await this.deps.supervisor.driverOperation(driver, async () => {
        const operation=owned?.controlled?.beginResume(()=>this.mutations.valid(token));
        try { await driver.resume(operation); }
        finally { if(operation)owned!.controlled!.endPreparation(operation); }
      }).catch(async error => {
        const released = await this.deps.supervisor.discardUnacquiredStart(id, driver);
        if (!this.mutations.valid()) throw error;
        // 终端是否还在没核对出来：不停止也不释放它，记为失败并写明原因，可以再次恢复。
        const pending = !released && this.deps.resourceBlockers(id, true).length > 0;
        if (pending) this.unverified.add(driver);
        // 其余情况回到原来的状态，不停在「启动中」；期间已记为失败或停止的不改。
        if ((await this.deps.repos.sessions.get(id))?.state === 'starting') await (pending ? this.deps.saveState(session, 'failed', errorMessage(error)) : this.deps.saveState(session, state, stateError ?? undefined));
        throw error;
      });
      this.deps.localResources.ready(driver);
      await this.deps.recovery.persistTerminalReceipt(session, driver);
      // resume 复用既有 native 资源，ready 后 flush 启动期 pending 观察。
      this.deps.flushInsightSources(driver);
      const target=owned?.options;
      if(owned?.controlled&&target&&this.deps.registry.supports(driver, 'nativeConfiguration')){owned.options={permissionMode:target.permissionMode,...driver.nativeConfiguration()};await this.deps.runner.changeDriverConfiguration(session,driver,()=>target,undefined,true);}
      // 上一次恢复失败的原因到此作废，否则会话一直被当成待恢复。
      if (session.error) { delete session.error; await this.deps.patchSession(id, { state: 'idle', error: undefined }); }
      await this.deps.saveState(session, 'idle');
      await this.deps.scheduler.projectQueue(id); this.deps.scheduler.unblockQueue(id); this.deps.scheduler.scheduleQueue(id);
      return this.deps.withSessionMetadata(session);
    });
  }
  private async stopTransition(id: string, token: Owner, reason: RevocationReason, actor?: ExecutionActor) {
    const session = await this.deps.repos.sessions.get(id);
    this.mutations.check(token);
    await this.mutations.run(token, () => this.deps.supervisor.loadStopBlock(id));
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', `Unknown session: ${id}`, 404);
    // Validate every fallible identity check before signalling a process. A
    // rejected /new must not leave the current task stopped and its queue alive.
    if ((await this.deps.scheduler.queuedTasks(id)).length && (!actor || actor.kind === 'unspecified')) {
      throw new RuntimeError('ACTOR_REQUIRED', 'A named actor is required to stop a session with queued tasks', 403);
    }
    if (actor && actor.kind !== 'unspecified') {
      this.deps.bound().authorizeNativeContextControl(this.deps.fence(session), actor);
      if (actor.kind !== 'installation_owner') {
        await this.deps.options.policy.authorize({ phase: 'control', sessionId: id, actor, action: 'stop' });
      }
    }
    await this.deps.supervisor.revokeSession(id, reason, true, 'stopped', false, false, undefined, actor);
    await this.deps.clearSessionTaskReports(id);
    this.mutations.check(token);
    if (this.deps.resourceBlockers(id).length) throw new RuntimeError('SESSION_RESOURCE_BLOCKED', '原执行进程尚未确认安全停止；请联系管理员核对，当前会话未安全结束。', 409);
  }
  async stop(id: string, actor?: ExecutionActor) {
    this.deps.assertReady();
    const reason = { code: 'session_stop', by: 'DutydeckRuntime.stop' };
    const token = this.deps.transition(id, reason);
    return this.stopTransition(id, token, reason, actor);
  }
  async archive(id: string, actor?: ExecutionActor) {
    this.deps.assertReady();
    const reason = { code: 'archive', by: 'DutydeckRuntime.archive' };
    const token = this.deps.transition(id, reason);
    const running = this.mutations.attempts.get(id);
    const ref = running && this.mutations.attemptRefs.get(running);
    await this.stopTransition(id, token, reason, actor);
    const session = await this.mutations.run(token, async () => {
      const attempt = ref && this.deps.repos.execution.getTaskExecution(ref.taskId)?.currentAttempt;
      // A verified stop ends execution, not proof of its external effects. Record
      // the owner's abandonment of this turn while retaining its unknown result.
      if (ref && attempt?.attemptId === ref.attemptId && attempt.state === 'reconcile_required') {
        if (!actor) throw new RuntimeError('RECOVERY_OWNER_REQUIRED', 'Installation owner authorization is required', 403);
        this.deps.recovery.requireRecoveryOwner(actor);
        if (this.deps.recoveryInFlight(id)) throw new RuntimeError('RECOVERY_EXECUTION_ACTIVE', 'Original execution still has an in-flight owner', 409);
        const recovery = await this.deps.inspectExecutionRecovery(id, actor);
        this.mutations.check(token);
        await this.mutations.write(id, async () => {
          const decisionId = makeId('archive');
          this.deps.wake(this.deps.bound().confirmAttemptRecovery({ ...ref, expectedRevision: attempt.revision }, `archive:${decisionId}`, {
            kind: 'manual', outcome: 'unknown', decision: { decisionId, actor, action: 'confirm_result',
              evidenceRefs: ['session_archive_after_verified_stop'], resourceChecks: recovery.resourceChecks }
          }));
        });
        await this.deps.saveState((await this.deps.repos.sessions.get(id))!, 'stopped');
      }
      return this.deps.patchSession(id, { archivedAt: now() });
    });
    return this.deps.withSessionMetadata(session);
  }
  async restart(id: string, actor?: ExecutionActor) {
    this.deps.assertReady();
    this.deps.assertVerificationRecoverySafe(id);
    const reason = { code: 'restart', by: 'DutydeckRuntime.restart' };
    const transition = this.deps.transition(id, reason);
    await this.stopTransition(id, transition, reason, actor);
    this.mutations.check(transition);
    this.deps.lifecycles.get(id)?.revoke(reason);
    const token = owner(id, transition); this.deps.lifecycles.set(id, token);
    return this.mutations.run(token, async () => {
      const { session } = await this.deps.active(id);
      await this.mutations.wait(() => this.deps.configurations.assertClear(id));
      this.deps.supervisor.assertReplaceable(id);
      const workspace = await this.mutations.wait(() => this.deps.workspaces.get(id));
      if (workspace) {
        await this.deps.prepareWorkspace(id, workspace.sourceCwd, workspace.mode);
        Object.assign(session, await this.deps.finalizeWorkspace(session));
      }
      const resources = this.deps.repos.execution.getResources(id).filter(resource => resource.kind !== 'operation' && resource.purpose !== 'acp_native_context' && resource.stage !== 'not_created');
      Object.assign(session, this.deps.bound().replaceSessionRun(this.deps.fence(session), makeId('run'), resources.map(resource => ({ resourceId: resource.resourceId, expectedRevision: resource.revision, observationId: resource.observations.at(-1)!.observationId }))));
      await this.deps.supervisor.reconnect(session);
      await this.deps.saveState(session, 'idle'); return this.deps.withSessionMetadata(session);
    });
  }
}
