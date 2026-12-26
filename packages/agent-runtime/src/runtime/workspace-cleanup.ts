import { realpath } from 'node:fs/promises';
import { RuntimeError, runtimeStateKeys, type RepositoryBundle, type WorkspaceCleanupBlocker, type WorkspaceCleanupPreview, type WorkspaceCleanupResult } from '@dutydeck/shared';
import { owner, type Owner, type RuntimeSessionMutations } from '../ownership.js';
import type { WorkspaceManager } from '../workspace.js';
import type { DriverSupervisor } from './driver-supervisor.js';
import { isSameOrIntersectingPath } from './paths.js';
import type { Scheduler } from './scheduler.js';

interface WorkspaceCleanupDependencies {
  repos: Pick<RepositoryBundle, 'sessions' | 'config'>;
  workspaces: Pick<WorkspaceManager, 'get' | 'checkSafety' | 'removeWorktree'>;
  supervisor: Pick<DriverSupervisor, 'loadStopBlock' | 'drivers'>;
  scheduler: Pick<Scheduler, 'projected' | 'queueRuns'>;
  activeTurns: ReadonlySet<string>;
  verifyingSessions: ReadonlySet<string>;
  blockedVerificationSessions: ReadonlyMap<string, string>;
  cleaningDirs: Map<string, string>;
  preparingWorkspaces: ReadonlyMap<string, ReadonlySet<Owner>>;
  cleaningRuns: Map<string, Promise<WorkspaceCleanupResult>>;
  assertReady(): void;
  assertResources(id: string): void;
  resourceBlockers(id: string): Array<{ code: string }>;
  getDriverStopBlock(id: string): string | undefined;
  warnCaught(location: string, sessionId: string | undefined, error: unknown): void;
}

/** 已归档会话的 worktree 清理预检与执行；运行中的清理登记留在 DutydeckRuntime 上。 */
export class WorkspaceCleanup {
  constructor(private readonly mutations: RuntimeSessionMutations, private readonly deps: WorkspaceCleanupDependencies) {}

  async workspaceCleanupPreview(sessionId: string): Promise<WorkspaceCleanupPreview> {
    const session = await this.mutations.wait(() => this.deps.repos.sessions.get(sessionId));
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', `Unknown session: ${sessionId}`, 404);
    this.deps.assertResources(sessionId);
    if (!session.archivedAt) throw new RuntimeError('SESSION_NOT_ARCHIVED', '仅已归档任务可清理工作目录', 409);

    const workspace = await this.mutations.wait(() => this.deps.workspaces.get(sessionId));
    if (!workspace) throw new RuntimeError('WORKSPACE_NOT_FOUND', `Workspace record not found for session: ${sessionId}`, 404);

    if (workspace.mode !== 'worktree') {
      return {
        sessionId,
        path: workspace.cwd,
        branch: workspace.branch,
        canClean: false,
        blockers: [{ code: 'SHARED_WORKSPACE', message: '共享工作目录不可清理' }],
        fingerprint: '',
        cleanedAt: undefined
      };
    }

    if (workspace.state === 'cleaned' || workspace.cleanedAt) {
      return {
        sessionId,
        path: workspace.repoRoot ?? workspace.cwd,
        branch: workspace.branch,
        canClean: false,
        blockers: [],
        fingerprint: '',
        cleanedAt: workspace.cleanedAt
      };
    }

    const runtimeBlockers: WorkspaceCleanupBlocker[] = [];
    await this.deps.supervisor.loadStopBlock(sessionId);
    const stopBlock = this.deps.getDriverStopBlock(sessionId);
    if (stopBlock) runtimeBlockers.push({ code: 'DRIVER_STOP_UNVERIFIED', message: stopBlock });
    const targetRoot = await this.mutations.wait(() => realpath(workspace.repoRoot ?? workspace.cwd).catch(() => workspace.repoRoot ?? workspace.cwd));

    for (const [cleaningDir, cleaningSessionId] of this.deps.cleaningDirs) {
      if (cleaningSessionId !== sessionId && isSameOrIntersectingPath(targetRoot, cleaningDir)) {
        runtimeBlockers.push({ code: 'WORKSPACE_BUSY', message: '工作目录正在清理中' });
      }
    }

    for (const [preparingPath, sessionSet] of this.deps.preparingWorkspaces) {
      if (sessionSet.size > 0 && isSameOrIntersectingPath(targetRoot, preparingPath)) {
        runtimeBlockers.push({ code: 'WORKSPACE_PREPARING', message: '同工作目录正在准备启动新会话' });
        break;
      }
    }

    const intersectingSessionIds = new Set<string>([sessionId]);
    try {
      const allSessions = await this.mutations.wait(() => this.deps.repos.sessions.list());
      for (const other of allSessions) {
        if (other.id === sessionId) continue;
        let otherDir = other.cwd;
        try {
          const otherWorkspace = await this.mutations.wait(() => this.deps.workspaces.get(other.id, false));
          if (otherWorkspace?.repoRoot) {
            otherDir = otherWorkspace.repoRoot;
          }
        } catch (error) {
          this.deps.warnCaught('workspaceCleanupPreview.readOtherWorkspace', other.id, error);
        }
        const otherCanonical = await this.mutations.wait(() => realpath(otherDir).catch(() => otherDir));
        if (isSameOrIntersectingPath(targetRoot, otherCanonical)) {
          intersectingSessionIds.add(other.id);
          for (const block of this.deps.resourceBlockers(other.id)) runtimeBlockers.push({ code: block.code, message: `相交会话 ${other.id}: ${block.code}` });
          await this.deps.supervisor.loadStopBlock(other.id);
          const otherStopBlock = this.deps.getDriverStopBlock(other.id);
          if (otherStopBlock) runtimeBlockers.push({ code: 'DRIVER_STOP_UNVERIFIED', message: `相交会话 ${other.id}: ${otherStopBlock}` });
          if (!other.archivedAt) {
            runtimeBlockers.push({ code: 'ACTIVE_SESSION_CONFLICT', message: `同工作目录存在未归档会话: ${other.id}` });
          }
          if (this.deps.supervisor.drivers.has(other.id)) {
            runtimeBlockers.push({ code: 'SESSION_BUSY', message: `同工作目录存在活动驱动会话: ${other.id}` });
          }
          if (this.deps.activeTurns.has(other.id) || (this.deps.scheduler.projected(other.id)?.length ?? 0) > 0 || this.deps.scheduler.queueRuns.has(other.id)) {
            runtimeBlockers.push({ code: 'SESSION_BUSY', message: `同工作目录存在排队或执行中的任务: ${other.id}` });
          }
          if (this.deps.verifyingSessions.has(other.id) || this.deps.blockedVerificationSessions.has(other.id)) {
            runtimeBlockers.push({ code: 'VERIFICATION_RUNNING', message: `同工作目录存在正在执行或未恢复的验证任务: ${other.id}` });
          }
        }
      }
    } catch (err) {
      runtimeBlockers.push({ code: 'SESSION_CHECK_FAILED', message: `检查同目录会话清单失败: ${err instanceof Error ? err.message : String(err)}` });
    }

    if (this.deps.supervisor.drivers.has(sessionId)) {
      runtimeBlockers.push({ code: 'SESSION_BUSY', message: '当前会话仍有未断开的驱动连接' });
    }
    if (this.deps.activeTurns.has(sessionId) || (this.deps.scheduler.projected(sessionId)?.length ?? 0) > 0 || this.deps.scheduler.queueRuns.has(sessionId)) {
      runtimeBlockers.push({ code: 'SESSION_BUSY', message: '当前会话仍有活跃任务' });
    }
    if (this.deps.verifyingSessions.has(sessionId) || this.deps.blockedVerificationSessions.has(sessionId)) {
      runtimeBlockers.push({ code: 'VERIFICATION_RUNNING', message: '当前会话存在正在执行或未恢复的验证任务' });
    }

    // 检查所有相交会话及存储中的持久 running verification；捕获任何未知/读取异常作为明确 blocker
    try {
      if (this.deps.repos.config.list) {
        const rawVerifications = await this.mutations.wait(() => this.deps.repos.config.list!(runtimeStateKeys.verification.prefix));
        for (const item of rawVerifications) {
          try {
            const v = JSON.parse(item.value);
            if (v.status === 'running') {
              let vDir = v.cwd;
              const vCanonical = vDir ? await this.mutations.wait(() => realpath(vDir).catch(() => vDir)) : undefined;
              if ((vCanonical && isSameOrIntersectingPath(targetRoot, vCanonical)) || intersectingSessionIds.has(v.sessionId)) {
                runtimeBlockers.push({ code: 'VERIFICATION_RUNNING', message: `工作目录存在未完成的验证任务: 会话 ${v.sessionId}` });
              }
            }
          } catch (parseErr) {
            runtimeBlockers.push({ code: 'VERIFICATION_CHECK_FAILED', message: `验证记录损坏: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}` });
          }
        }
      }
    } catch (err) {
      runtimeBlockers.push({ code: 'VERIFICATION_CHECK_FAILED', message: `读取持久化验证记录失败: ${err instanceof Error ? err.message : String(err)}` });
    }

    const safety = await this.mutations.wait(() => this.deps.workspaces.checkSafety(workspace));
    if (safety.cleanedAt) {
      return {
        sessionId,
        path: targetRoot,
        branch: workspace.branch,
        canClean: false,
        blockers: [],
        fingerprint: '',
        cleanedAt: safety.cleanedAt
      };
    }

    const allBlockers = [...runtimeBlockers, ...safety.blockers];
    return {
      sessionId,
      path: targetRoot,
      branch: workspace.branch,
      canClean: allBlockers.length === 0,
      blockers: allBlockers,
      fingerprint: safety.fingerprint,
      cleanedAt: undefined
    };
  }

  async cleanWorkspace(sessionId: string, fingerprint: string): Promise<WorkspaceCleanupResult> {
    this.deps.assertReady();
    const existingRun = this.deps.cleaningRuns.get(sessionId);
    if (existingRun) return existingRun;

    const cleanupOwner = owner(sessionId);
    let targetRoot: string | undefined;
    let run!: Promise<WorkspaceCleanupResult>;
    run = this.mutations.run(cleanupOwner, () => Promise.resolve().then(async () => {
      const session = await this.mutations.wait(() => this.deps.repos.sessions.get(sessionId));
      if (!session) throw new RuntimeError('SESSION_NOT_FOUND', `Unknown session: ${sessionId}`, 404);
      if (!session.archivedAt) throw new RuntimeError('SESSION_NOT_ARCHIVED', '仅已归档任务可清理工作目录', 409);

      const workspace = await this.mutations.wait(() => this.deps.workspaces.get(sessionId));
      if (!workspace) throw new RuntimeError('WORKSPACE_NOT_FOUND', `Workspace record not found for session: ${sessionId}`, 404);
      if (workspace.mode !== 'worktree') throw new RuntimeError('CANNOT_CLEAN_SHARED', '共享工作目录不可清理', 409);

      if (workspace.state === 'cleaned' || workspace.cleanedAt) {
        return {
          ok: true,
          sessionId,
          path: workspace.repoRoot ?? workspace.cwd,
          cleanedAt: workspace.cleanedAt!
        };
      }

      const preview = await this.workspaceCleanupPreview(sessionId);
      if (preview.cleanedAt) {
        return {
          ok: true,
          sessionId,
          path: preview.path,
          cleanedAt: preview.cleanedAt
        };
      }
      if (preview.fingerprint !== fingerprint) {
        throw new RuntimeError('WORKSPACE_FINGERPRINT_MISMATCH', '工作目录状态已变化，请重新检查', 409);
      }
      if (!preview.canClean) {
        const first = preview.blockers[0];
        throw new RuntimeError(first?.code ?? 'CANNOT_CLEAN', first?.message ?? '工作目录当前无法安全清理', 409);
      }

      targetRoot = await this.mutations.wait(() => realpath(workspace.repoRoot ?? workspace.cwd).catch(() => workspace.repoRoot ?? workspace.cwd));
      this.mutations.check();
      this.deps.cleaningDirs.set(targetRoot, sessionId);

      const finalPreview = await this.workspaceCleanupPreview(sessionId);
      if (finalPreview.cleanedAt) {
        return {
          ok: true,
          sessionId,
          path: finalPreview.path,
          cleanedAt: finalPreview.cleanedAt
        };
      }
      if (!finalPreview.canClean || finalPreview.fingerprint !== fingerprint) {
        throw new RuntimeError('WORKSPACE_FINGERPRINT_MISMATCH', '工作目录状态已变化，请重新检查', 409);
      }

      const cleaned = await this.deps.workspaces.removeWorktree(workspace, workspace.revision, fingerprint);
      return {
        ok: true,
        sessionId,
        path: cleaned.repoRoot ?? cleaned.cwd,
        cleanedAt: cleaned.cleanedAt!
      };
    })).finally(() => {
      cleanupOwner.revoke({ code: 'workspace_cleanup_finished', by: 'DutydeckRuntime.cleanWorkspace' });
      if (this.deps.cleaningRuns.get(sessionId) === run && targetRoot && this.deps.cleaningDirs.get(targetRoot) === sessionId) {
        this.deps.cleaningDirs.delete(targetRoot);
      }
      if (this.deps.cleaningRuns.get(sessionId) === run) {
        this.deps.cleaningRuns.delete(sessionId);
      }
    });

    this.deps.cleaningRuns.set(sessionId, run);
    return run;
  }
}
