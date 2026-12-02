import { realpath } from 'node:fs/promises';
import { RuntimeError, type AgentDriver, type RepositoryBundle, type ResourceCheckRef, type Session, type VerificationCommandInput, type VerificationResponse } from '@dutydeck/shared';
import type { RuntimeSessionMutations } from '../ownership.js';
import type { SessionGate } from '../session-gate.js';
import type { VerificationManager } from '../verification.js';
import type { WorkspaceManager } from '../workspace.js';
import type { DriverRegistry } from './driver-registry.js';
import type { DriverSupervisor } from './driver-supervisor.js';
import type { RuntimeHost } from './host-ports.js';
import { isSameOrIntersectingPath } from './paths.js';
import type { Scheduler } from './scheduler.js';

interface VerificationAdmissionDependencies {
  registry: Pick<DriverRegistry, 'method'>;
  repos: Pick<RepositoryBundle, 'sessions' | 'tasks' | 'execution'>;
  options: Pick<RuntimeHost, 'events'>;
  gate: Pick<SessionGate, 'stops'>;
  supervisor: Pick<DriverSupervisor, 'drivers' | 'stopRuns' | 'retiringDrivers' | 'driverOperations'>;
  scheduler: Pick<Scheduler, 'projected' | 'queueRuns' | 'scheduleQueue' | 'wakeResourceQueues' | 'idleResourceChecks'>;
  workspaces: Pick<WorkspaceManager, 'get' | 'validate'>;
  verifications: Pick<VerificationManager, 'run'>;
  activeTurns: ReadonlySet<string>;
  verifyingSessions: Set<string>;
  /** Canonical directory each admitted verification holds until its command has ended. */
  verificationHolds: Map<string, string>;
  verificationDeferredTasks: Map<string, Set<string>>;
  blockedVerificationSessions: Map<string, string>;
  scoped<T>(id: string, operation: () => Promise<T>): Promise<T>;
  active(id: string): Promise<{ session: Session; driver?: AgentDriver }>;
  authorize(id: string, actorId?: string): Promise<void>;
  resourceBlockers(id: string, reuseOwned?: boolean): Array<{ code: string; resourceId?: string }>;
}

/** 交付前验证的准入与目录占用；占用登记留在 DutydeckRuntime 上。 */
export class VerificationAdmission {
  constructor(private readonly mutations: RuntimeSessionMutations, private readonly deps: VerificationAdmissionDependencies) {}

  assertVerificationRecoverySafe(sessionId: string) {
    const reason = this.deps.blockedVerificationSessions.get(sessionId);
    if (reason) {
      throw new RuntimeError(
        'VERIFICATION_RECOVERY_BLOCKED',
        `Verification recovery is unresolved; restart the Dutydeck service after the process is safely reaped: ${reason}`,
        409
      );
    }
  }

  async runVerification(id: string, input: VerificationCommandInput, actorId?: string): Promise<VerificationResponse> {
    return this.deps.scoped(id, async () => {
    this.assertVerificationRecoverySafe(id);
    if (this.deps.verifyingSessions.has(id)) throw new RuntimeError('VERIFICATION_IN_PROGRESS', 'Verification is already running', 409);
    this.deps.verifyingSessions.add(id);
    const deferredTasks = new Set<string>();
    this.deps.verificationDeferredTasks.set(id, deferredTasks);
    try {
      const { session } = await this.deps.active(id);
      if (['stopped', 'failed'].includes(session.state)) throw new RuntimeError('INVALID_STATE', `Cannot verify while session is ${session.state}`, 409);
      await this.deps.authorize(id, actorId);
      const persistedTasks = await this.mutations.wait(() => this.deps.repos.tasks.listBySession(id));
      const eligibleTasks = persistedTasks.filter(task => !deferredTasks.has(task.id));
      const preexistingQueue = (this.deps.scheduler.projected(id) ?? []).some(task => !deferredTasks.has(task.id));
      if (this.deps.activeTurns.has(id) || this.deps.scheduler.queueRuns.has(id) || preexistingQueue
        || eligibleTasks.some(task => task.status === 'running' || task.status === 'queued')) {
        throw new RuntimeError('SESSION_BUSY', 'Wait for Agent execution and its queue to finish before verification', 409);
      }
      await this.assertVerificationAdmission(session);
      const workspace = await this.mutations.wait(() => this.deps.workspaces.get(id));
      if (workspace) await this.mutations.wait(() => this.deps.workspaces.validate(workspace));
      const token = this.mutations.current();
      this.mutations.check();
      const result = await this.mutations.run(undefined, () => this.deps.verifications.run(
        id, session.cwd, input, actorId, eligibleTasks.at(-1)?.id,
        () => this.mutations.run(token, () => this.deps.authorize(id, actorId)),
        () => this.mutations.run(token, () => this.assertVerificationAdmission(session))
      ));
      // best-effort: verification is already settled before this notification.
      if (this.deps.options.events.observed) void Promise.resolve().then(() => this.deps.options.events.publish({ type: 'verification.completed', session, result })).catch(() => {});
      return result;
    } catch (error) {
      if (error instanceof RuntimeError && error.code === 'VERIFICATION_RECOVERY_BLOCKED') this.deps.blockedVerificationSessions.set(id, error.message);
      throw error;
    } finally {
      if (this.deps.verificationDeferredTasks.get(id) === deferredTasks) {
        this.deps.verifyingSessions.delete(id); this.deps.verificationDeferredTasks.delete(id); this.deps.verificationHolds.delete(id);
        this.mutations.run(undefined, () => this.deps.scheduler.scheduleQueue(id));
        // Other Sessions in this directory waited on the running record; it has settled now.
        this.deps.scheduler.wakeResourceQueues();
      }
    }
    });
  }
  private verificationResourceBlock(id: string, own: boolean, idleChecks: ResourceCheckRef[]): string | undefined {
    if (this.deps.gate.stops.block(id) || this.deps.gate.stops.driver(id)) return 'DRIVER_STOP_BLOCKED';
    if (this.deps.supervisor.stopRuns.has(id) || this.deps.supervisor.retiringDrivers.has(id)) return 'DRIVER_OPERATION_BUSY';
    const driver = this.deps.supervisor.drivers.get(id) ?? this.deps.gate.stops.driver(id)?.driver;
    if (driver && this.deps.supervisor.driverOperations.get(driver)?.size) return 'DRIVER_OPERATION_BUSY';
    const blockers = this.deps.resourceBlockers(id, own);
    // The second admission runs after this verification's own running record
    // exists. That record is the hold being rechecked, not a competing run.
    if (own) return blockers.find(block => block.code !== 'VERIFICATION_RESOURCE_UNKNOWN')?.code;
    const resources = this.deps.repos.execution.getResources(id);
    const proven = new Set(idleChecks.filter(check => {
      const resource = resources.find(value => value.resourceId === check.resourceId);
      const last = resource?.observations.at(-1);
      const parent = resources.find(value => value.resourceId === resource?.parentResourceId);
      return resource && resource.revision === check.expectedRevision && last?.observationId === check.observationId && last.state === 'live'
        && (resource.kind === 'local_only' || resource.kind === 'process' && parent?.stage === 'created'
          && ['lifecycle', 'strict-context-restore'].includes(parent.operationScope?.kind ?? ''));
    }).map(check => check.resourceId));
    return blockers.find(block => block.code !== 'DRIVER_RESOURCE_UNSAFE' || !block.resourceId || !proven.has(block.resourceId))?.code;
  }

  /** Verification admission follows task admission: unknown results, Agent work including native background work, and other verifications hold the directory. */
  private async assertVerificationAdmission(session: Session) {
    const root = await this.mutations.wait(() => realpath(session.cwd).catch(() => session.cwd));
    const shared: string[] = [];
    for (const other of await this.mutations.wait(() => this.deps.repos.sessions.list())) {
      if (other.id === session.id) continue;
      const otherRoot = await this.mutations.wait(() => realpath(other.cwd).catch(() => other.cwd));
      if (isSameOrIntersectingPath(root, otherRoot)) shared.push(other.id);
    }
    // No await below: the checks and taking the hold are one step against a concurrent verification.
    if (this.deps.repos.execution.getUnresolvedTasks(session.id).length) {
      throw new RuntimeError('SESSION_BUSY', 'The previous Agent execution result is unknown; resolve it before verification', 409);
    }
    if (this.deps.registry.method(this.deps.supervisor.drivers.get(session.id), 'hasBackgroundWork')?.()) {
      throw new RuntimeError('SESSION_BUSY', 'Native background work of this Session is still running; wait for it before verification', 409);
    }
    const idleChecks = this.deps.scheduler.idleResourceChecks();
    const ownResourceBlock = this.verificationResourceBlock(session.id, true, idleChecks);
    if (ownResourceBlock) {
      throw new RuntimeError('SESSION_BUSY', `This Session has unconfirmed driver or workspace resources: ${ownResourceBlock}`, 409);
    }
    const verifying = (id: string) => new RuntimeError('SESSION_BUSY', `Another verification is running in this workspace: ${id}`, 409);
    for (const id of shared) {
      if (this.deps.repos.execution.getUnresolvedTasks(id).length || this.deps.registry.method(this.deps.supervisor.drivers.get(id), 'hasBackgroundWork')?.()) {
        throw new RuntimeError('SESSION_BUSY', `Another Session is executing in this workspace: ${id}`, 409);
      }
      const resourceBlock = this.verificationResourceBlock(id, false, idleChecks);
      if (resourceBlock) {
        throw new RuntimeError('SESSION_BUSY', `Another Session has unconfirmed driver or workspace resources in this workspace: ${id}: ${resourceBlock}`, 409);
      }
      if (this.deps.blockedVerificationSessions.has(id)) throw verifying(id);
    }
    for (const [id, held] of this.deps.verificationHolds) if (id !== session.id && isSameOrIntersectingPath(root, held)) throw verifying(id);
    this.deps.verificationHolds.set(session.id, root);
  }
}
