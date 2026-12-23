import { defaultDriverProviders } from '../../../apps/server/src/driver-providers.js';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { createRepositories } from '@dutydeck/storage';
import type { AgentConfig, AgentDriver, DriverFactory, Session, TaskRequestV1, VerificationRecord } from '@dutydeck/shared';
import { RuntimeError } from '@dutydeck/shared';
import { lazyBundleForTest } from '../../../tests/support/bundle-for-test.js';
import '../../../tests/support/wait-for-defaults.js';
import { DutydeckRuntime, type RuntimeOptions } from './index.js';
import { repositoryFingerprint } from './verification.js';
import { WorkspaceManager } from './workspace.js';

const verificationCrash = lazyBundleForTest('verification-crash', join(process.cwd(), 'packages/agent-runtime/tests/fixtures/verification-crash.mts'));
afterAll(() => verificationCrash.cleanup());
const agent: AgentConfig = { id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol: 'acp', cwd: '/tmp', env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
const cleanup: string[] = [];
const runtimes: DutydeckRuntime[] = [];
const repositories: ReturnType<typeof createRepositories>[] = [];

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.shutdown();
  for (const repos of repositories.splice(0)) repos.close();
  for (const directory of cleanup.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function temporary(prefix: string) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(directory);
  return directory;
}

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

// One committed template per shape: each test copies it instead of paying five git spawns.
const repositoryTemplates = new Map<boolean, string>();
function repositoryTemplate(subdirectory: boolean) {
  let root = repositoryTemplates.get(subdirectory);
  if (root) return root;
  root = mkdtempSync(join(tmpdir(), 'dutydeck-git-template-'));
  repositoryTemplates.set(subdirectory, root);
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Dutydeck Test');
  writeFileSync(join(root, 'tracked.txt'), 'baseline\n');
  if (subdirectory) {
    mkdirSync(join(root, 'nested'));
    writeFileSync(join(root, 'nested', 'code.txt'), 'nested\n');
  }
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'baseline');
  return root;
}
afterAll(() => { for (const root of repositoryTemplates.values()) rmSync(root, { recursive: true, force: true }); });

function repository(subdirectory = false) {
  const root = temporary('dutydeck-git-');
  cpSync(repositoryTemplate(subdirectory), root, { recursive: true });
  return root;
}

function driverFactory(sent: string[] = [], start = vi.fn(async () => {})): DriverFactory {
  return (_agent, _protocol, emit) => ({
    start,
    send: vi.fn(async prompt => {
      sent.push(prompt);
      emit({ type: 'text', data: { text: 'done' } });
      emit({ type: 'completed', data: { stopReason: 'end_turn' } });
    }),
    interrupt: vi.fn(async () => {}), resume: vi.fn(async () => {}), isStopped: async () => true, stop: vi.fn(async () => {})
  });
}

function open(database: string, options: RuntimeOptions = {}, sent: string[] = []) {
  const repos = createRepositories(database, { newDatabaseAuthority: 'ledger_v1' });
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(),
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
    driverFactory: driverFactory(sent), driverIdleTimeoutMs: 0, ...options
  });
  repositories.push(repos); runtimes.push(runtime);
  return { repos, runtime };
}

async function close(handle: ReturnType<typeof open>) {
  await handle.runtime.shutdown(); handle.repos.close();
  runtimes.splice(runtimes.indexOf(handle.runtime), 1);
  repositories.splice(repositories.indexOf(handle.repos), 1);
}

describe('managed Session workspaces', () => {
  it('allocates isolated worktrees from an explicit baseline without touching dirty source content', async () => {
    const source = repository(true);
    writeFileSync(join(source, 'tracked.txt'), 'dirty source\n');
    writeFileSync(join(source, 'untracked.txt'), 'keep me\n');
    const workspaceRoot = temporary('dutydeck-workspaces-');
    const startedCwds: string[] = [];
    const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
    const runtime = new DutydeckRuntime(repos, {
      providers: defaultDriverProviders(),
      workspaceRoot, driverIdleTimeoutMs: 0,
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: configured => {
        startedCwds.push(configured.cwd!);
        return { start: vi.fn(async () => {}), send: vi.fn(async () => {}), interrupt: vi.fn(async () => {}), resume: vi.fn(async () => {}), isStopped: async () => true, stop: vi.fn(async () => {}) };
      }
    });
    repositories.push(repos); runtimes.push(runtime);
    await runtime.initialize([agent]);
    const first = await runtime.start({ agentId: agent.id, cwd: join(source, 'nested'), workspaceMode: 'worktree' });
    const second = await runtime.start({ agentId: agent.id, cwd: join(source, 'nested'), workspaceMode: 'worktree' });

    expect(first.cwd).not.toBe(second.cwd);
    expect(startedCwds).toEqual([first.cwd, second.cwd]);
    expect(first.cwd.endsWith('/nested')).toBe(true);
    expect(readFileSync(join(source, 'tracked.txt'), 'utf8')).toBe('dirty source\n');
    expect(readFileSync(join(source, 'untracked.txt'), 'utf8')).toBe('keep me\n');
    expect(readFileSync(join(dirname(first.cwd), 'tracked.txt'), 'utf8')).toBe('baseline\n');
    const workspace = await runtime.getWorkspace(first.id);
    expect(workspace).toMatchObject({ mode: 'worktree', state: 'ready', sourceCwd: join(source, 'nested'), cwd: first.cwd, baselineCommit: git(source, 'rev-parse', 'HEAD') });
    expect((await runtime.getSession(first.id))?.workspaceSourceCwd).toBe(join(source, 'nested'));
  });

  it('runs no repository hooks, so none sees service credentials, during Git worktree checkout', async () => {
    const source = repository(); const workspaceRoot = temporary('dutydeck-workspaces-');
    const markerFile = join(temporary('dutydeck-hook-'), 'observed.txt');
    const hook = join(source, '.git', 'hooks', 'post-checkout');
    mkdirSync(dirname(hook), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\nprintf '%s' "\${DUTYDECK_SERVICE_TOKEN-unset}" > ${JSON.stringify(markerFile)}\n`);
    chmodSync(hook, 0o755);
    const previous = process.env.DUTYDECK_SERVICE_TOKEN;
    process.env.DUTYDECK_SERVICE_TOKEN = 'service-hook-secret-0123456789';
    const h = open(':memory:', { workspaceRoot }); await h.runtime.initialize([agent]);
    try {
      const session = await h.runtime.start({ agentId: agent.id, cwd: source, workspaceMode: 'worktree' });
      expect(readFileSync(join(session.cwd, 'tracked.txt'), 'utf8')).toBe('baseline\n');
      expect(existsSync(markerFile)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.DUTYDECK_SERVICE_TOKEN;
      else process.env.DUTYDECK_SERVICE_TOKEN = previous;
    }
  });

  it('persists a failed preparation, starts no driver, and stays blocked from automatic restart', async () => {
    const source = temporary('dutydeck-late-git-');
    const workspaceRoot = temporary('dutydeck-workspaces-');
    const start = vi.fn(async () => {});
    const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
    const runtime = new DutydeckRuntime(repos, {
      providers: defaultDriverProviders(),
      workspaceRoot, driverIdleTimeoutMs: 0,
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: driverFactory([], start)
    });
    repositories.push(repos); runtimes.push(runtime);
    await runtime.initialize([agent]);
    await expect(runtime.start({ agentId: agent.id, cwd: source, workspaceMode: 'worktree' })).rejects.toMatchObject({ code: 'WORKSPACE_PREPARATION_FAILED' });
    const [failed] = await runtime.listSessions();
    expect(failed).toMatchObject({ state: 'failed', workspaceMode: 'worktree', workspaceSourceCwd: source });
    expect(await runtime.getWorkspace(failed!.id)).toMatchObject({ state: 'failed', sourceCwd: source });
    expect(start).not.toHaveBeenCalled();

    // Even after the underlying source becomes a valid repository, the frozen
    // ledger treats the failed workspace as a persistent recovery blocker: a
    // restart does not transparently re-prepare it and no driver is spawned.
    // A safe re-prepare entry point is a later recovery unit (see report).
    git(source, 'init', '-q'); git(source, 'config', 'user.email', 'test@example.com'); git(source, 'config', 'user.name', 'Dutydeck Test');
    writeFileSync(join(source, 'code.txt'), 'ready\n'); git(source, 'add', '.'); git(source, 'commit', '-qm', 'baseline');
    await expect(runtime.restart(failed!.id)).rejects.toMatchObject({ code: 'SESSION_RESOURCE_BLOCKED' });
    expect(await runtime.getSession(failed!.id)).toMatchObject({ state: 'failed' });
    expect(start).not.toHaveBeenCalled();
  });

  it.each([false, true])('uses one shared session in a non-Git directory with fallback enabled (explicit cwd: %s)', async explicitCwd => {
    const source = temporary('dutydeck-non-git-');
    const workspaceRoot = temporary('dutydeck-workspaces-');
    const start = vi.fn(async () => {});
    const { runtime } = open(':memory:', { workspaceRoot, driverFactory: driverFactory([], start) });
    await runtime.initialize([{ ...agent, cwd: source }]);

    const session = await runtime.start({ agentId: agent.id, workspaceMode: 'worktree', fallbackToShared: true, ...(explicitCwd ? { cwd: source } : {}) });
    expect(session).toMatchObject({ state: 'idle', cwd: source, workspaceMode: 'shared', workspaceSourceCwd: source, permissionMode: 'ask' });
    expect(await runtime.listSessions()).toEqual([expect.objectContaining({ id: session.id, workspaceMode: 'shared' })]);
    expect(await runtime.getWorkspace(session.id)).toMatchObject({ state: 'ready', mode: 'shared', cwd: source });
    expect(start).toHaveBeenCalledOnce();
    expect(readdirSync(workspaceRoot)).toEqual([]);
  });

  it('keeps worktree isolation for a Git directory and reports Git preparation errors', async () => {
    const { runtime } = open(':memory:', { workspaceRoot: temporary('dutydeck-workspaces-') });
    await runtime.initialize([agent]);
    const input = { agentId: agent.id, workspaceMode: 'worktree', fallbackToShared: true } as const;
    const source = repository(true);
    const session = await runtime.start({ ...input, cwd: join(source, 'nested') });
    expect(session).toMatchObject({ workspaceMode: 'worktree', workspaceSourceCwd: join(source, 'nested') });
    expect(session.cwd).not.toBe(join(source, 'nested'));

    const brokenRepo = temporary('dutydeck-broken-gitdir-');
    writeFileSync(join(brokenRepo, '.git'), 'gitdir: ./missing-git-dir\n');
    await expect(runtime.start({ ...input, cwd: brokenRepo })).rejects.toMatchObject({ code: 'WORKSPACE_PREPARATION_FAILED' });
    expect((await runtime.listSessions()).find(item => item.workspaceSourceCwd === brokenRepo)).toMatchObject({ state: 'failed', workspaceMode: 'worktree' });
  });

  it.each([true, undefined])('refuses a subdirectory missing from the starting commit without blocking its repository (fallback: %s)', async fallbackToShared => {
    const sent: string[] = [];
    const { runtime } = open(':memory:', { workspaceRoot: temporary('dutydeck-workspaces-') }, sent);
    await runtime.initialize([agent]);
    const source = repository(true), scratch = join(source, 'scratch');
    mkdirSync(scratch);
    writeFileSync(join(scratch, 'draft.txt'), 'not committed\n');
    const input = { agentId: agent.id, workspaceMode: 'worktree', ...(fallbackToShared ? { fallbackToShared } : {}) } as const;

    await expect(runtime.start({ ...input, cwd: scratch })).rejects.toMatchObject({ code: 'WORKSPACE_PREPARATION_FAILED', statusCode: 422, message: expect.stringContaining('还没有提交到 Git') });
    expect(await runtime.listSessions()).toEqual([]);

    const root = await runtime.start({ agentId: agent.id, cwd: source });
    expect(await runtime.send(root.id, 'work in the same repository')).toMatchObject({ status: 'completed' });
    const nested = await runtime.start({ ...input, cwd: join(source, 'nested') });
    expect(nested).toMatchObject({ workspaceMode: 'worktree', state: 'idle' });
    expect(sent).toEqual(['work in the same repository']);
  });

  it('refuses a repository without any commit without blocking it, and treats special directory names literally', async () => {
    const { runtime } = open(':memory:', { workspaceRoot: temporary('dutydeck-workspaces-') });
    await runtime.initialize([agent]);
    const input = { agentId: agent.id, workspaceMode: 'worktree', fallbackToShared: true } as const;
    const empty = temporary('dutydeck-git-');
    git(empty, 'init', '-q');
    mkdirSync(join(empty, 'app'));
    for (const cwd of [empty, join(empty, 'app')]) {
      await expect(runtime.start({ ...input, cwd })).rejects.toMatchObject({ code: 'WORKSPACE_PREPARATION_FAILED', statusCode: 422, message: expect.stringContaining('还没有任何提交') });
    }
    const source = repository(true), lookalike = join(source, ':nested');
    mkdirSync(lookalike);
    await expect(runtime.start({ ...input, cwd: lookalike })).rejects.toMatchObject({ statusCode: 422, message: expect.stringContaining('还没有提交到 Git') });
    expect(await runtime.listSessions()).toEqual([]);

    const shared = await runtime.start({ agentId: agent.id, cwd: empty });
    expect(await runtime.send(shared.id, 'work after the failed attempts')).toMatchObject({ status: 'completed' });
  });

  it('still opens a worktree in a submodule directory that has not been checked out', async () => {
    const { runtime } = open(':memory:', { workspaceRoot: temporary('dutydeck-workspaces-') });
    await runtime.initialize([agent]);
    const source = repository(), library = join(source, 'library');
    git(source, 'update-index', '--add', '--cacheinfo', `160000,${git(source, 'rev-parse', 'HEAD')},library`);
    git(source, 'commit', '-qm', 'add submodule entry');
    mkdirSync(library);
    expect(await runtime.start({ agentId: agent.id, cwd: library, workspaceMode: 'worktree' })).toMatchObject({ workspaceMode: 'worktree', workspaceSourceCwd: library, state: 'idle' });
  });

  it('rejects reopen when a persisted worktree branch identity changed and retains the worktree', async () => {
    const source = repository();
    const database = join(temporary('dutydeck-db-'), 'runtime.db');
    const workspaceRoot = temporary('dutydeck-workspaces-');
    const first = open(database, { workspaceRoot });
    await first.runtime.initialize([agent]);
    const session = await first.runtime.start({ agentId: agent.id, cwd: source, workspaceMode: 'worktree' });
    const workspace = (await first.runtime.getWorkspace(session.id))!;
    await first.runtime.stop(session.id);
    expect(existsSync(workspace.repoRoot!)).toBe(true);
    await close(first);
    git(workspace.repoRoot!, 'checkout', '--detach', '-q');
    const second = open(database, { workspaceRoot });
    // Reopen proves the worktree identity before attaching the Session; a branch
    // drift is a hard failure rather than a silently rewritten workspace.
    await expect(second.runtime.initialize([agent])).rejects.toMatchObject({ code: 'WORKSPACE_OWNERSHIP_MISMATCH' });
    expect(existsSync(workspace.repoRoot!)).toBe(true);
    await second.runtime.shutdown().catch(() => {});
    second.repos.close();
  });

  it('persists fixed worktree intent before Git mutation and reuses it after source HEAD advances', async () => {
    const source = repository(); const workspaceRoot = temporary('dutydeck-workspaces-');
    const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' }); repositories.push(repos);
    const compareAndSet = repos.config.compareAndSet!.bind(repos.config);
    let simulateCrash = true;
    repos.config.compareAndSet = async (key, expected, value) => {
      const state = (JSON.parse(value) as { state?: string }).state;
      if (simulateCrash && (state === 'ready' || state === 'failed')) throw new Error('simulated crash after git worktree add');
      return compareAndSet(key, expected, value);
    };
    const manager = new WorkspaceManager(repos.config, workspaceRoot);
    await expect(manager.prepare('ses_crash', source, 'worktree')).rejects.toThrow('simulated crash');
    const intent = JSON.parse((await repos.config.get('runtime_workspace:ses_crash'))!);
    expect(intent).toMatchObject({ state: 'preparing', baselineCommit: git(source, 'rev-parse', 'HEAD'), branch: 'dutydeck/session/ses_crash' });
    expect(existsSync(intent.repoRoot)).toBe(true);

    writeFileSync(join(source, 'later.txt'), 'later\n'); git(source, 'add', '.'); git(source, 'commit', '-qm', 'later source head');
    simulateCrash = false;
    const recovered = await manager.prepare('ses_crash', source, 'worktree');
    expect(recovered.baselineCommit).toBe(intent.baselineCommit);
    expect(git(recovered.repoRoot!, 'rev-parse', 'HEAD')).toBe(intent.baselineCommit);
    await expect(manager.prepare('ses_crash', temporary('dutydeck-other-source-'), 'worktree')).rejects.toMatchObject({ code: 'WORKSPACE_OWNERSHIP_MISMATCH' });
  });

  it('blocks unrecovered preparing workspace on Runtime initialization without archiving the Session, preserving intent and baseline', async () => {
    const source = repository(); const workspaceRoot = temporary('dutydeck-workspaces-');
    const database = join(temporary('dutydeck-db-'), 'runtime.db');
    const seeded = createRepositories(database, { newDatabaseAuthority: 'ledger_v1' });
    const timestamp = new Date().toISOString();
    const claim = seeded.control.attachRuntime('seed');
    const bound = seeded.execution.bind(claim);
    bound.createSession({ id: 'ses_runtime_crash', agentId: agent.id, state: 'created', cwd: source, protocol: 'acp', runId: 'run_crash', createdAt: timestamp, updatedAt: timestamp });
    claim.release();
    const compareAndSet = seeded.config.compareAndSet!.bind(seeded.config);
    seeded.config.compareAndSet = async (key, expected, value) => {
      const state = (JSON.parse(value) as { state?: string }).state;
      if (state === 'ready' || state === 'failed') throw new Error('simulated daemon crash after worktree add');
      return compareAndSet(key, expected, value);
    };
    const manager = new WorkspaceManager(seeded.config, workspaceRoot);
    await expect(manager.prepare('ses_runtime_crash', source, 'worktree')).rejects.toThrow('simulated daemon crash');
    const fixedBaseline = (await manager.get('ses_runtime_crash'))!.baselineCommit;
    seeded.close();
    writeFileSync(join(source, 'new-head.txt'), 'new head\n'); git(source, 'add', '.'); git(source, 'commit', '-qm', 'advance source');

    const recovered = open(database, { workspaceRoot }); await recovered.runtime.initialize([agent]);
    const blockers = (await recovered.runtime.inspectExecutionRecovery('ses_runtime_crash', { kind: 'installation_owner', id: 'installation_owner' })).blockers;
    expect(blockers.some((b: any) => b.code === 'WORKSPACE_RECOVERY_REQUIRED')).toBe(true);
    expect(await recovered.runtime.getSession('ses_runtime_crash')).toMatchObject({ state: 'created', archivedAt: null });
    // Assert the persisted preparing intent and its fixed baseline commit remain untouched.
    const intentAfter = await recovered.runtime.getWorkspace('ses_runtime_crash');
    expect(intentAfter?.state).toBe('preparing');
    expect(intentAfter?.baselineCommit).toBe(fixedBaseline);
    expect(existsSync(intentAfter!.repoRoot!)).toBe(true);
  });
});

describe('user-command verification evidence', () => {
  it('reaps redirected background commands before accepting verification evidence', async () => {
    const source = repository(); const h = open(':memory:'); await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: agent.id, cwd: source });
    const result = await h.runtime.runVerification(session.id, { command: '(sleep 0.1; echo escaped >> tracked.txt) >/dev/null 2>&1 &' });
    expect(result).toMatchObject({ status: 'passed', stale: false });
    await h.runtime.stop(session.id);
    // Wait well past the backgrounded command's own delay: a reaping failure would let its echo land here.
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(readFileSync(join(source, 'tracked.txt'), 'utf8')).toBe('baseline\n');
  });

  it('retains a running record and blocks queued work when process-group cleanup fails', async () => {
    const source = repository(); const sent: string[] = [];
    const h = open(':memory:', {}, sent); await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: agent.id, cwd: source });
    const kill = process.kill.bind(process);
    const denied = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid < 0 && signal === 'SIGKILL') throw Object.assign(new Error('fixture cleanup denied'), { code: 'EPERM' });
      return kill(pid, signal);
    });
    try {
      await expect(h.runtime.runVerification(session.id, { command: 'sleep 30 >/dev/null 2>&1 &' })).rejects.toMatchObject({ code: 'VERIFICATION_RECOVERY_BLOCKED' });
      expect(await h.runtime.getVerifications(session.id)).toEqual([expect.objectContaining({ status: 'running', error: 'Verification process group did not exit; Session remains blocked' })]);
      const task = await h.runtime.dispatch(session.id, 'must stay queued');
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(sent).toEqual([]);
      expect((await h.runtime.getTasks(session.id)).find(item => item.id === task.id)?.status).toBe('queued');
      await expect(h.runtime.runVerification(session.id, { command: 'true' })).rejects.toMatchObject({ code: 'VERIFICATION_RECOVERY_BLOCKED' });
    } finally {
      denied.mockRestore();
      const rows = await h.repos.config.list!(`runtime_verification:${session.id}:`);
      for (const row of rows) {
        const group = JSON.parse(row.value).processIdentity?.processGroupId;
        if (group) { try { kill(-group, 'SIGKILL'); } catch { /* Already stopped. */ } }
      }
    }
  }, 10_000);

  it('records success, failure, timeout, truncation, task linkage, and later staleness', async () => {
    const source = repository();
    const h = open(':memory:');
    await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: agent.id, cwd: source });
    const task = await h.runtime.send(session.id, 'make a task');
    const passed = await h.runtime.runVerification(session.id, { command: `${process.execPath} -e "process.stdout.write('ok')"` }, 'owner');
    expect(passed).toMatchObject({ status: 'passed', exitCode: 0, output: 'ok', stale: false, taskId: task.id, actorId: 'owner' });
    expect(await h.runtime.runVerification(session.id, { command: `${process.execPath} -e "process.exit(7)"` })).toMatchObject({ status: 'failed', exitCode: 7 });
    expect(await h.runtime.runVerification(session.id, { command: `${process.execPath} -e "setTimeout(()=>{},2000)"`, timeoutSeconds: 1 })).toMatchObject({ status: 'timed_out' });
    const truncated = await h.runtime.runVerification(session.id, { command: `${process.execPath} -e "process.stdout.write('x'.repeat(140000))"` });
    expect(truncated.status).toBe('passed'); expect(truncated.outputTruncated).toBe(true); expect(Buffer.byteLength(truncated.output)).toBeLessThanOrEqual(128 * 1024);

    await writeFile(join(source, 'tracked.txt'), 'changed later\n');
    const listed = await h.runtime.getVerifications(session.id);
    expect(listed[0]!.startedAt >= listed.at(-1)!.startedAt).toBe(true);
    expect(listed.find(item => item.id === passed.id)).toMatchObject({ stale: true, staleReason: 'code_changed' });
  });

  it('keeps missing and unreadable fingerprints stale without asserting that code changed', async () => {
    const source = repository(); const h = open(':memory:'); await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: agent.id, cwd: source });
    expect(await h.runtime.getVerifications(session.id)).toEqual([]);
    await expect(h.runtime.getVerifications('ses_missing')).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND', statusCode: 404 });
    const passed = await h.runtime.runVerification(session.id, { command: 'true' });
    const storageKey = `runtime_verification:${session.id}:${passed.id}`;
    const stored = JSON.parse((await h.repos.config.get(storageKey))!);
    delete stored.beforeFingerprint;
    await h.repos.config.set(storageKey, JSON.stringify(stored));
    expect(await h.runtime.getVerifications(session.id)).toEqual([expect.objectContaining({ status: 'passed', stale: true, staleReason: 'record_fingerprint_missing' })]);
    rmSync(join(source, '.git'), { recursive: true, force: true });
    expect(await h.runtime.getVerifications(session.id)).toEqual([expect.objectContaining({ status: 'passed', stale: true, staleReason: 'current_fingerprint_unavailable' })]);
  });

  it('does not inherit service credentials and redacts retained output across chunks and the cap boundary', async () => {
    const source = repository(); const h = open(':memory:'); await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: agent.id, cwd: source });
    const marker = 'service-token-cross-chunk-0123456789-SECRET';
    const previous = process.env.DUTYDECK_SERVICE_TOKEN;
    process.env.DUTYDECK_SERVICE_TOKEN = marker;
    const script = join(source, 'credential-output.mjs');
    const firstPrefixBytes = Buffer.byteLength('inherited=\n') + Buffer.byteLength(marker) + 1;
    const fillerBytes = 128 * 1024 - firstPrefixBytes - 4;
    writeFileSync(script, `
const marker = process.env.EXPLICIT_MARKER;
process.stdout.write('inherited=' + (process.env.DUTYDECK_SERVICE_TOKEN ?? '') + '\\n');
process.stdout.write(marker.slice(0, 9));
await new Promise(resolve => setTimeout(resolve, 10));
process.stdout.write(marker.slice(9) + '\\n');
process.stdout.write('x'.repeat(${fillerBytes}));
process.stdout.write(marker.slice(0, 4));
await new Promise(resolve => setTimeout(resolve, 10));
process.stdout.write(marker.slice(4));
    `);
    try {
      const result = await h.runtime.runVerification(session.id, { command: `EXPLICIT_MARKER=${JSON.stringify(marker)} ${process.execPath} ${JSON.stringify(script)}` });
      expect(result).toMatchObject({ status: 'passed', outputTruncated: true });
      expect(result.command).toContain('[REDACTED]');
      expect(result.command).not.toContain(marker);
      expect(result.output).toContain('inherited=\n');
      expect(result.output.match(/\[REDACTED\]/g)?.length).toBe(2);
      expect(result.output).not.toContain(marker);
      expect(result.output).not.toContain(marker.slice(0, 9));
      expect((await h.repos.config.list!(`runtime_verification:${session.id}:`))[0]!.value).not.toContain(marker);
    } finally {
      if (previous === undefined) delete process.env.DUTYDECK_SERVICE_TOKEN;
      else process.env.DUTYDECK_SERVICE_TOKEN = previous;
    }
  });

  it('fingerprints command changes, ignores Dutydeck artifacts, and rejects non-repositories', async () => {
    const source = repository();
    const h = open(':memory:'); await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: agent.id, cwd: source });
    const changed = await h.runtime.runVerification(session.id, { command: `${process.execPath} -e "require('fs').appendFileSync('tracked.txt','command change\\n')"` });
    expect(changed).toMatchObject({ status: 'unverified', stale: true, staleReason: 'changed_during_run', error: 'Repository content changed during verification' });
    expect(changed.beforeFingerprint).not.toBe(changed.afterFingerprint);
    mkdirSync(join(source, '.dutydeck'), { recursive: true }); writeFileSync(join(source, '.dutydeck', 'generated'), 'ignored');
    expect((await h.runtime.getVerifications(session.id)).find(item => item.id === changed.id)?.stale).toBe(true);

    const plain = temporary('dutydeck-nonrepo-');
    const other = await h.runtime.start({ agentId: agent.id, cwd: plain });
    await expect(h.runtime.runVerification(other.id, { command: 'true' })).rejects.toMatchObject({ code: 'VERIFICATION_NOT_GIT' });
  });

  it('fingerprints tracked deletions and dirty submodule content without false-current evidence', async () => {
    const source = repository(); const child = repository();
    git(source, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', child, 'deps/child');
    git(source, 'commit', '-qam', 'add submodule');
    const h = open(':memory:'); await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: agent.id, cwd: source });
    const initial = await h.runtime.runVerification(session.id, { command: 'true' });
    expect(initial).toMatchObject({ status: 'passed', stale: false });

    rmSync(join(source, 'tracked.txt'));
    const deletion = await h.runtime.runVerification(session.id, { command: 'true' });
    expect(deletion).toMatchObject({ status: 'passed', stale: false });
    writeFileSync(join(source, 'deps/child/tracked.txt'), 'dirty submodule\n');
    const evidence = await h.runtime.getVerifications(session.id);
    expect(evidence.find(item => item.id === deletion.id)?.stale).toBe(true);
  });

  it('verifies checkouts with uninitialized submodules by their recorded commit and still rejects real recursion', async () => {
    const source = repository(); const child = repository();
    git(source, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', child, 'deps/child');
    git(source, 'commit', '-qam', 'add submodule');
    const clone = join(temporary('dutydeck-clone-'), 'clone');
    execFileSync('git', ['clone', '-q', source, clone]);
    const deinit = join(temporary('dutydeck-deinit-'), 'deinit');
    execFileSync('git', ['-c', 'protocol.file.allow=always', 'clone', '-q', '--recurse-submodules', source, deinit]);
    git(deinit, 'submodule', '--quiet', 'deinit', '-f', 'deps/child');
    const h = open(':memory:', { workspaceRoot: temporary('dutydeck-workspaces-') }); await h.runtime.initialize([agent]);
    const worktree = await h.runtime.start({ agentId: agent.id, cwd: source, workspaceMode: 'worktree' });
    for (const cwd of [clone, deinit, worktree.cwd]) {
      expect(readdirSync(join(cwd, 'deps/child'))).toEqual([]);
      expect(git(cwd, 'status', '--porcelain')).toBe('');
      const session = cwd === worktree.cwd ? worktree : await h.runtime.start({ agentId: agent.id, cwd });
      expect(await h.runtime.runVerification(session.id, { command: 'true' })).toMatchObject({ status: 'passed', stale: false });
    }

    // The parent's recorded gitlink commit is the uninitialized submodule's code state.
    const before = await h.runtime.getCodeFingerprint((await h.runtime.start({ agentId: agent.id, cwd: clone })).id);
    git(clone, 'update-index', '--cacheinfo', `160000,${git(source, 'rev-parse', 'HEAD')},deps/child`);
    expect(await repositoryFingerprint(clone)).not.toBe(before);

    // Content Git cannot see and a gitlink whose worktree loops back stay unverifiable.
    writeFileSync(join(deinit, 'deps/child/unmanaged.txt'), 'hidden\n');
    await expect(repositoryFingerprint(deinit)).rejects.toMatchObject({ code: 'VERIFICATION_FINGERPRINT_FAILED', message: expect.stringContaining('Recursive Git repository detected') });
    const loop = temporary('dutydeck-loop-');
    git(loop, 'init', '-q'); git(loop, 'config', 'core.worktree', clone);
    writeFileSync(join(clone, 'deps/child/.git'), `gitdir: ${join(loop, '.git')}\n`);
    await expect(repositoryFingerprint(clone)).rejects.toMatchObject({ code: 'VERIFICATION_FINGERPRINT_FAILED', message: expect.stringContaining('Recursive Git repository detected') });
  });

  it('returns 400 for malformed verification and workspace inputs', async () => {
    const source = repository(); const h = open(':memory:'); await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: agent.id, cwd: source });
    await expect(h.runtime.runVerification(session.id, null as any)).rejects.toMatchObject({ statusCode: 400, code: 'VERIFICATION_COMMAND_REQUIRED' });
    await expect(h.runtime.runVerification(session.id, { command: null } as any)).rejects.toMatchObject({ statusCode: 400, code: 'VERIFICATION_COMMAND_REQUIRED' });
    await expect(h.runtime.start({ agentId: agent.id, cwd: null as any })).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_WORKSPACE_SOURCE' });
    await expect(h.runtime.start({ agentId: agent.id, cwd: source, workspaceMode: 'isolated' as any })).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_WORKSPACE_MODE' });
  });

  it('keeps verification mutually exclusive with active and queued Agent work and rechecks authorization', async () => {
    const source = repository(); const sent: string[] = []; const authorize = vi.fn(async (_session?: unknown, actorId?: string) => { void _session; void actorId; });
    const h = open(':memory:', { authorizeExecution: authorize }, sent); await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: agent.id, cwd: source });
    const releaseFile = join(temporary('dutydeck-release-'), 'release');
    const verifying = h.runtime.runVerification(session.id, { command: `while [ ! -f ${releaseFile} ]; do sleep 0.02; done` }, 'owner');
    await vi.waitFor(async () => expect((await h.runtime.getVerifications(session.id))[0]?.status).toBe('running'));
    const queued = await h.runtime.dispatch(session.id, 'after verification');
    expect(sent).toEqual([]); expect(queued.status).toBe('queued');
    writeFileSync(releaseFile, '');
    await verifying;
    await vi.waitFor(() => expect(sent).toEqual(['after verification']));
    expect(authorize.mock.calls.filter(call => call[1] === 'owner')).toHaveLength(2);

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const busyDriver: AgentDriver = { start: async () => {}, send: () => gate, interrupt: async () => {}, resume: async () => {}, stop: async () => { release(); } };
    const busyRepos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
    const busy = new DutydeckRuntime(busyRepos, { providers: defaultDriverProviders(), driverIdleTimeoutMs: 0, probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }), driverFactory: () => busyDriver });
    repositories.push(busyRepos); runtimes.push(busy);
    await busy.initialize([agent]); const busySession = await busy.start({ agentId: agent.id, cwd: source });
    void busy.dispatch(busySession.id, 'busy'); await vi.waitFor(async () => expect((await busy.getTasks(busySession.id))[0]?.status).toBe('running'));
    await expect(busy.runVerification(busySession.id, { command: 'true' })).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    release();
  });

  it.each([false, true])('fences admission and links evidence only to earlier work (prior task: %s)', async withPriorTask => {
    const source = repository(); const sent: string[] = [];
    let releaseAuthorization!: () => void;
    const authorization = new Promise<void>(resolve => { releaseAuthorization = resolve; });
    let blockAuthorization = false;
    // Only the verification's entry authorization is held. The frozen ledger
    // also authorizes at Task acceptance (and again before its command), so
    // those later calls must pass rather than dead-locking the admitted queue.
    let entryHeld = false;
    const authorize = vi.fn(async () => { if (blockAuthorization && !entryHeld) { entryHeld = true; await authorization; } });
    const h = open(':memory:', { authorizeExecution: authorize }, sent); await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: agent.id, cwd: source });
    const priorTask = withPriorTask ? await h.runtime.send(session.id, 'earlier completed work') : undefined;
    sent.splice(0); authorize.mockClear(); blockAuthorization = true;
    const verification = h.runtime.runVerification(session.id, { command: `${process.execPath} -e "setTimeout(()=>{},100)"` });
    await vi.waitFor(() => expect(authorize).toHaveBeenCalledOnce());
    await expect(h.runtime.runVerification(session.id, { command: 'true' })).rejects.toMatchObject({ code: 'VERIFICATION_IN_PROGRESS' });
    const accepted = await h.runtime.dispatch(session.id, 'accepted behind verification');
    expect(accepted.status).toBe('queued'); expect(sent).toEqual([]);
    releaseAuthorization();
    const evidence = await verification;
    expect(evidence.status).toBe('passed');
    expect(evidence.taskId).toBe(priorTask?.id);
    expect(evidence.taskId).not.toBe(accepted.id);
    await vi.waitFor(() => expect(sent).toEqual(['accepted behind verification']));
    expect((await h.runtime.getTasks(session.id)).find(task => task.id === accepted.id)?.status).toBe('completed');
  });

  function admissionRuntime(options: RuntimeOptions = {}) {
    const sent: string[] = [], gates = new Map<string, () => void>(), lost = new Set<string>(), background = new Set<string>();
    const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
    const runtime = new DutydeckRuntime(repos, {
      providers: defaultDriverProviders(),
      driverIdleTimeoutMs: 0, probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }), ...options,
      driverFactory: (_agent, _protocol, emit, _exit, sessionId) => ({
        start: async () => {}, interrupt: async () => {}, resume: async () => {}, isStopped: async () => true,
        stop: async () => { gates.get(sessionId!)?.(); }, hasBackgroundWork: () => background.has(sessionId!), isIdle: () => true,
        send: async prompt => {
          sent.push(prompt);
          if (lost.has(sessionId!)) throw new Error('remote reply lost');
          if (prompt.startsWith('hold')) await new Promise<void>(resolve => gates.set(sessionId!, resolve));
          if (prompt.startsWith('background')) background.add(sessionId!);
          emit({ type: 'text', data: { text: 'done' } }); emit({ type: 'completed', data: { stopReason: 'end_turn' } });
        }
      })
    });
    repositories.push(repos); runtimes.push(runtime);
    return { repos, runtime, sent, gates, lost, background };
  }
  function unprovenStopRuntime(options: RuntimeOptions = {}) {
    let stopConfirmed = false, stopCalls = 0, releaseStop = () => {};
    let stopGate: Promise<void> | undefined;
    const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
    const runtime = new DutydeckRuntime(repos, {
      providers: defaultDriverProviders(),
      driverIdleTimeoutMs: 0, probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }), ...options,
      driverFactory: (_agent, _protocol, emit) => ({
        start: async () => {}, interrupt: async () => {}, resume: async () => {}, stop: async () => { stopCalls++; await stopGate; },
        isStopped: async () => stopConfirmed, isIdle: () => true, hasBackgroundWork: () => false,
        send: async () => { emit({ type: 'text', data: { text: 'done' } }); emit({ type: 'completed', data: { stopReason: 'end_turn' } }); }
      })
    });
    repositories.push(repos); runtimes.push(runtime);
    return { repos, runtime, confirmStop: () => { stopConfirmed = true; }, holdStop: () => { stopGate = new Promise<void>(resolve => { releaseStop = resolve; }); }, releaseStop: () => releaseStop(), stopCalls: () => stopCalls };
  }
  /** A command that records its own start outside the repository, then waits for an optional release file. */
  function marked(marker: string, release?: string, exitCode = 0) {
    return `touch ${marker}${release ? `; while [ ! -f ${release} ]; do sleep 0.05; done` : ''}; exit ${exitCode}`;
  }

  it('rejects verification while the Session has an unknown execution result, without running the command', async () => {
    const source = repository(); const h = admissionRuntime(); await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: agent.id, cwd: source });
    h.lost.add(session.id);
    expect((await h.runtime.send(session.id, 'reply lost')).status).toBe('reconcile_required');
    await expect(h.runtime.runVerification(session.id, { command: 'touch executed' })).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    expect(existsSync(join(source, 'executed'))).toBe(false);
    expect(await h.runtime.getVerifications(session.id)).toEqual([]);
  });

  it.each(['passed', 'failed', 'stopped'] as const)('keeps verification and other Sessions in the same directory from overlapping (verification %s)', async ending => {
    const source = repository(); const h = admissionRuntime({ driverIdleTimeoutMs: 1 }); await h.runtime.initialize([agent]);
    const a = await h.runtime.start({ agentId: agent.id, cwd: source }), b = await h.runtime.start({ agentId: agent.id, cwd: join(source, '.') });
    const running = await h.runtime.dispatch(a.id, 'hold A');
    await vi.waitFor(() => expect(h.gates.has(a.id)).toBe(true));
    await expect(h.runtime.runVerification(b.id, { command: 'touch overlapped' })).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    expect(existsSync(join(source, 'overlapped'))).toBe(false);
    const elsewhere = await h.runtime.start({ agentId: agent.id, cwd: repository() });
    expect(await h.runtime.runVerification(elsewhere.id, { command: 'true' })).toMatchObject({ status: 'passed' });
    h.gates.get(a.id)!();
    await vi.waitFor(async () => expect((await h.runtime.getTasks(a.id)).find(task => task.id === running.id)?.status).toBe('completed'));

    // A running verification holds the directory until it ends, whatever the ending, even without a live verifier driver.
    await h.runtime.cleanupIdleDrivers(Date.now() + 1_000);
    expect(h.runtime.getDriver(b.id)).toBeUndefined();
    const release = join(temporary('dutydeck-release-'), 'release');
    const verifying = h.runtime.runVerification(b.id, { command: `while [ ! -f ${release} ]; do sleep 0.05; done; exit ${ending === 'failed' ? 1 : 0}` });
    await vi.waitFor(async () => expect((await h.runtime.getVerifications(b.id))[0]?.status).toBe('running'));
    const waiting = await h.runtime.dispatch(a.id, 'A after verification');
    // 等调度器完成评估并把目录资源门 blocker 落账，再断言任务未被投递；
    // 这比固定浸泡更确定，且直接证明「队列尝试过但被挡住」。
    await vi.waitFor(() => expect(h.repos.execution.getTaskExecution(waiting.id)?.blockers).toContainEqual(
      expect.objectContaining({ code: 'VERIFICATION_RESOURCE_UNKNOWN', sessionId: b.id })
    ));
    expect(h.sent).not.toContain('A after verification');
    expect((await h.runtime.getTasks(a.id)).find(task => task.id === waiting.id)?.status).toBe('queued');
    if (ending === 'stopped') await h.runtime.stop(b.id); else writeFileSync(release, '');
    expect(await verifying).toMatchObject({ status: ending === 'stopped' ? 'interrupted' : ending });
    await vi.waitFor(() => expect(h.sent).toContain('A after verification'));
  });

  it('blocks shell verification behind an unverified-stop sibling but admits proven idle and disjoint work', async () => {
    const source = repository(); const h = unprovenStopRuntime();
    try {
      await h.runtime.initialize([agent]);
      const original = await h.runtime.start({ agentId: agent.id, cwd: source });
      const verifier = await h.runtime.start({ agentId: agent.id, cwd: source });
      expect(await h.runtime.runVerification(verifier.id, { command: 'true' })).toMatchObject({ status: 'passed' });
      await expect(h.runtime.stop(original.id, { kind: 'installation_owner', id: 'installation_owner' })).rejects.toMatchObject({ code: 'DRIVER_STOP_UNVERIFIED' });

      await expect(h.runtime.runVerification(verifier.id, { command: 'printf blocked > verification-proof.txt' })).rejects.toMatchObject({ code: 'SESSION_BUSY' });
      expect(existsSync(join(source, 'verification-proof.txt'))).toBe(false);
      const elsewhere = await h.runtime.start({ agentId: agent.id, cwd: repository() });
      expect(await h.runtime.runVerification(elsewhere.id, { command: 'true' })).toMatchObject({ status: 'passed' });

      const queued = await h.runtime.dispatch(verifier.id, 'ordinary work waits for the same resource');
      await vi.waitFor(() => expect(h.repos.execution.getTaskExecution(queued.id)?.blockers).toContainEqual(expect.objectContaining({ code: 'WORKSPACE_PHYSICAL_RESOURCE_UNSAFE', sessionId: original.id })));
      expect(h.repos.execution.getTaskExecution(queued.id)).toMatchObject({ task: { status: 'queued' }, attempts: [] });
      h.confirmStop();
      await expect(h.runtime.stop(original.id, { kind: 'installation_owner', id: 'installation_owner' })).resolves.toBeUndefined();
      await vi.waitFor(() => expect(h.repos.execution.getTaskExecution(queued.id)?.task.status).toBe('completed'));
      expect(await h.runtime.runVerification(verifier.id, { command: 'true' })).toMatchObject({ status: 'passed' });
    } finally { h.confirmStop(); }
  });

  it('applies the same unverified-stop resource gate at the second verification admission', async () => {
    const source = repository(); let original = '', verifier = '', checks = 0, stopError: unknown;
    let stopping: Promise<void> | undefined;
    const h = unprovenStopRuntime({ authorizeExecution: async sessionId => {
      if (sessionId !== verifier || ++checks !== 2) return;
      stopping = h.runtime.stop(original, { kind: 'installation_owner', id: 'installation_owner' }).catch(error => { stopError = error; });
      await vi.waitFor(() => expect(h.stopCalls()).toBe(1));
    } });
    try {
      await h.runtime.initialize([agent]);
      original = (await h.runtime.start({ agentId: agent.id, cwd: source })).id;
      verifier = (await h.runtime.start({ agentId: agent.id, cwd: source })).id;
      h.holdStop();
      await expect(h.runtime.runVerification(verifier, { command: 'printf blocked > second-admission-proof.txt' })).rejects.toMatchObject({ code: 'SESSION_BUSY' });
      // The command was rejected while stop was still in flight, before it had
      // either succeeded or produced the later unverified-stop block.
      expect(stopError).toBeUndefined();
      expect(checks).toBe(2);
      expect(existsSync(join(source, 'second-admission-proof.txt'))).toBe(false);
      expect((await h.runtime.getVerifications(verifier)).map(record => record.status)).toEqual(['interrupted']);
      h.releaseStop(); await stopping;
      expect(stopError).toMatchObject({ code: 'DRIVER_STOP_UNVERIFIED' });
    } finally { h.releaseStop(); h.confirmStop(); await stopping; }
  });

  it('rechecks other Sessions after its record holds the directory and never runs over admitted work', async () => {
    const source = repository(); let other = '';
    const h = admissionRuntime({ driverIdleTimeoutMs: 1, authorizeExecution: async sessionId => {
      // The second verification authorization runs after fingerprinting, just before the record is written.
      if (sessionId === verifier && ++verificationChecks === 2) {
        await h.runtime.dispatch(other, 'hold A');
        await vi.waitFor(() => expect(h.gates.has(other)).toBe(true));
      }
    } });
    let verifier = '', verificationChecks = 0;
    await h.runtime.initialize([agent]);
    other = (await h.runtime.start({ agentId: agent.id, cwd: source })).id;
    verifier = (await h.runtime.start({ agentId: agent.id, cwd: source })).id;
    // Without a live verifier driver only durable admission facts can hold the directory.
    await h.runtime.cleanupIdleDrivers(Date.now() + 1_000);
    expect(h.runtime.getDriver(verifier)).toBeUndefined();
    await expect(h.runtime.runVerification(verifier, { command: 'touch overlapped' })).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    expect(existsSync(join(source, 'overlapped'))).toBe(false);
    expect((await h.runtime.getVerifications(verifier)).map(record => record.status)).toEqual(['interrupted']);
    h.gates.get(other)!();
  });

  it.each(['own', 'other'] as const)('refuses verification while %s native background work holds the directory and admits it afterwards', async holder => {
    const source = repository(); const h = admissionRuntime(); await h.runtime.initialize([agent]);
    const other = await h.runtime.start({ agentId: agent.id, cwd: source }), verifier = await h.runtime.start({ agentId: agent.id, cwd: source });
    const working = holder === 'own' ? verifier : other;
    expect((await h.runtime.send(working.id, 'background watcher')).status).toBe('completed');
    expect(h.runtime.getRunningTaskCount()).toBe(1);
    const marker = join(temporary('dutydeck-marker-'), 'ran');
    await expect(h.runtime.runVerification(verifier.id, { command: marked(marker) })).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    expect(existsSync(marker)).toBe(false);
    expect(await h.runtime.getVerifications(verifier.id)).toEqual([]);
    h.background.delete(working.id);
    expect(await h.runtime.runVerification(verifier.id, { command: marked(marker) })).toMatchObject({ status: 'passed' });
    expect(existsSync(marker)).toBe(true);
  });

  it.each(['passed', 'failed', 'timed_out', 'stopped'] as const)('admits only one of two concurrent verifications in a directory and lets the other retry after it %s', async ending => {
    const source = repository(); const h = admissionRuntime(); await h.runtime.initialize([agent]);
    const sessions = [await h.runtime.start({ agentId: agent.id, cwd: source }), await h.runtime.start({ agentId: agent.id, cwd: join(source, '.') })];
    const scratch = temporary('dutydeck-marker-'), release = join(scratch, 'release');
    const markers = sessions.map(session => join(scratch, session.id));
    const refused: number[] = [];
    const runs = sessions.map((session, index) => h.runtime.runVerification(session.id, { command: marked(markers[index]!, release, ending === 'failed' ? 1 : 0), timeoutSeconds: ending === 'timed_out' ? 2 : 30 }));
    runs.forEach((run, index) => run.catch(error => { expect(error).toMatchObject({ code: 'SESSION_BUSY' }); refused.push(index); }));
    await vi.waitFor(() => expect(refused.length + markers.filter(marker => existsSync(marker)).length).toBe(2));
    expect(refused).toHaveLength(1);
    const settled = refused[0]!, loser = sessions[settled]!, winner = sessions[1 - settled]!;
    expect(existsSync(markers[1 - settled]!)).toBe(true);
    expect(existsSync(markers[settled]!)).toBe(false);
    // A later request is refused for as long as the admitted verification holds the directory.
    await expect(h.runtime.runVerification(loser.id, { command: marked(markers[settled]!) })).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    expect(existsSync(markers[settled]!)).toBe(false);
    if (ending === 'stopped') await h.runtime.stop(winner.id); else if (ending !== 'timed_out') writeFileSync(release, '');
    expect(await runs[1 - settled]).toMatchObject({ status: ending === 'stopped' ? 'interrupted' : ending });
    expect(await h.runtime.runVerification(loser.id, { command: marked(markers[settled]!) })).toMatchObject({ status: 'passed' });
    expect(existsSync(markers[settled]!)).toBe(true);
  }, 30_000);

  it('holds the directory between saving its running record and starting the command', async () => {
    const source = repository(); const h = admissionRuntime(); await h.runtime.initialize([agent]);
    const first = await h.runtime.start({ agentId: agent.id, cwd: source }), second = await h.runtime.start({ agentId: agent.id, cwd: source });
    const scratch = temporary('dutydeck-marker-');
    // Pause the first verification in its admission recheck, which runs after the record is saved.
    let lists = 0; let resume!: () => void; const paused = new Promise<void>(resolve => { resume = resolve; });
    const list = h.repos.sessions.list.bind(h.repos.sessions);
    vi.spyOn(h.repos.sessions, 'list').mockImplementation(async () => { if (++lists === 2) await paused; return list(); });
    const running = h.runtime.runVerification(first.id, { command: marked(join(scratch, 'first')) });
    await vi.waitFor(async () => expect((await h.runtime.getVerifications(first.id))[0]?.status).toBe('running'));
    expect(existsSync(join(scratch, 'first'))).toBe(false);
    await expect(h.runtime.runVerification(second.id, { command: marked(join(scratch, 'second')) })).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    expect(existsSync(join(scratch, 'second'))).toBe(false);
    resume();
    expect(await running).toMatchObject({ status: 'passed' });
    expect(existsSync(join(scratch, 'first'))).toBe(true);
  });

  it('turns a persisted running verification into interrupted evidence on restart', async () => {
    const source = repository(); const database = join(temporary('dutydeck-db-'), 'runtime.db');
    const first = open(database); await first.runtime.initialize([agent]);
    const session = await first.runtime.start({ agentId: agent.id, cwd: source });
    const startedAt = new Date().toISOString();
    const record: VerificationRecord = { schemaVersion: 1, revision: 1, id: 'verification_orphan', sessionId: session.id, command: 'long command', cwd: source, status: 'running', startedAt, output: '', outputTruncated: false };
    await first.repos.config.set(`runtime_verification:${session.id}:${record.id}`, JSON.stringify({ ...record, processStage: 'awaiting_process' }));
    await close(first);
    const second = open(database); await second.runtime.initialize([agent]);
    expect(await second.runtime.getVerifications(session.id)).toEqual([expect.objectContaining({ id: record.id, status: 'interrupted', revision: 2, stale: true })]);
  });

  it('keeps a Session execution-blocked when persisted verification process identity cannot be recovered', async () => {
    const source = repository(); const database = join(temporary('dutydeck-db-'), 'runtime.db');
    const owner = { kind: 'installation_owner' as const, id: 'installation_owner' as const };
    const first = open(database); await first.runtime.initialize([agent]);
    const session = await first.runtime.start({ agentId: agent.id, cwd: source });
    // Establish a real accepted queued Task instead of writing a raw task row.
    const queued = await first.runtime.dispatch(session.id, 'deferred work');
    expect(queued.status).toBe('queued');
    const record: VerificationRecord = {
      schemaVersion: 1, revision: 1, id: 'verification_unknown_process', sessionId: session.id,
      command: 'unknown legacy command', cwd: source, status: 'running', startedAt: new Date().toISOString(),
      output: '', outputTruncated: false
    };
    await first.repos.config.set(`runtime_verification:${session.id}:${record.id}`, JSON.stringify({ ...record, processStage: 'command_started' }));
    await close(first);

    const factory = vi.fn(driverFactory());
    const second = open(database, { driverFactory: factory });
    await second.runtime.initialize([agent]);
    // The unresolved process is a resource blocker; the Session is not falsely
    // declared failed/stopped and the workspace stays ready.
    expect(await second.runtime.getSession(session.id)).toMatchObject({ state: 'idle', error: null });
    expect(await second.runtime.getWorkspace(session.id)).toMatchObject({ state: 'ready' });
    expect(await second.runtime.getVerifications(session.id)).toEqual([expect.objectContaining({ id: record.id, status: 'running' })]);

    const restartBlocked = { code: 'VERIFICATION_RECOVERY_BLOCKED', statusCode: 409 };

    // New work is still admitted (resource blockers never reject acceptance)
    // but stays queued and never reaches a driver while the blocker is present.
    // Assert this before restart/resume/archive, whose failed transitions revoke
    // the live session lifecycle token.
    const admitted = await second.runtime.dispatch(session.id, 'must not run');
    expect(admitted.status).toBe('queued');
    await new Promise(resolve => setTimeout(resolve, 120));
    expect(factory).not.toHaveBeenCalled();
    expect(await second.runtime.getTasks(session.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: queued.id, status: 'queued' }),
      expect.objectContaining({ id: admitted.id, status: 'queued' })
    ]));

    await expect(second.runtime.restart(session.id)).rejects.toMatchObject(restartBlocked);
    await expect(second.runtime.getTerminalDriver(session.id)).rejects.toMatchObject(restartBlocked);
    await expect(second.runtime.runVerification(session.id, { command: 'true' })).rejects.toMatchObject(restartBlocked);
    await expect(second.runtime.resume(session.id)).rejects.toMatchObject({ code: 'SESSION_RESOURCE_BLOCKED' });
    await expect(second.runtime.archive(session.id, owner)).rejects.toMatchObject({ code: 'SESSION_RESOURCE_BLOCKED' });
    expect(second.runtime.getDriver(session.id)).toBeUndefined();
    expect(factory).not.toHaveBeenCalled();

    // Stopping with a real owner cancels the queued Tasks, but the unresolved
    // verification resource still blocks the Session lifecycle transition.
    await expect(second.runtime.stop(session.id, owner)).rejects.toMatchObject({ code: 'SESSION_RESOURCE_BLOCKED' });
    expect(await second.runtime.getSession(session.id)).toMatchObject({ state: 'idle' });
    expect(await second.runtime.getTasks(session.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: queued.id, status: 'cancelled' }),
      expect.objectContaining({ id: admitted.id, status: 'cancelled' })
    ]));
    expect(await second.runtime.getVerifications(session.id)).toHaveLength(1);
  });

  it('kills an identified verification process group after an abrupt daemon crash before unlocking the Session', async () => {
    if (process.platform !== 'linux') return;
    const source = repository(); const directory = temporary('dutydeck-crash-verification-');
    const database = join(directory, 'runtime.db'); const marker = join(directory, 'writes.log');
    // Pre-create the database with the frozen ledger authority so the spawned
    // legacy-opener fixture attaches to an existing ledger_v1 database.
    createRepositories(database, { newDatabaseAuthority: 'ledger_v1' }).close();
    const writer = join(source, 'verification-writer.mjs');
    writeFileSync(writer, `import { appendFileSync } from 'node:fs';\nconst file=process.argv[2];\nsetInterval(()=>appendFileSync(file,'x'),20);\n`);
    const child = spawn(process.execPath, [await verificationCrash.path(), database, source, marker, writer], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
    let sessionId = '';
    try {
      sessionId = await new Promise<string>((resolve, reject) => {
        let output = '';
        let errorOutput = '';
        child.stderr!.on('data', chunk => { errorOutput += chunk.toString(); });
        child.stdout!.on('data', chunk => {
          output += chunk.toString();
          const match = output.match(/READY (ses_[^\s]+)/);
          if (match) resolve(match[1]!);
        });
        child.once('error', reject);
        child.once('exit', code => { if (!sessionId) reject(new Error(`crash fixture exited early: ${code}: ${errorOutput}`)); });
      });
      await vi.waitFor(() => expect(existsSync(marker) && readFileSync(marker).length > 0).toBe(true));
      child.kill('SIGKILL');
      await new Promise(resolve => child.once('exit', resolve));
      const sizeAfterKill = readFileSync(marker).length;
      await vi.waitFor(() => expect(readFileSync(marker).length).toBeGreaterThan(sizeAfterKill), { timeout: 5_000, interval: 20 });

      const recovered = open(database); await recovered.runtime.initialize([agent]);
      const stoppedSize = readFileSync(marker).length;
      // 残留 writer 每 20ms 写一次；恢复已在 initialize 内 SIGKILL 进程组，
      // 这里留 4 个写入间隔的采样窗口确认尺寸不再增长。
      await new Promise(resolve => setTimeout(resolve, 80));
      expect(readFileSync(marker).length).toBe(stoppedSize);
      expect((await recovered.runtime.getVerifications(sessionId))[0]).toMatchObject({ status: 'interrupted' });
      expect(await recovered.runtime.getSession(sessionId)).not.toMatchObject({ state: 'failed' });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      if (sessionId && existsSync(database)) {
        const cleanupRepos = createRepositories(database);
        try {
          const raw = (await cleanupRepos.config.list!(`runtime_verification:${sessionId}:`))[0]?.value;
          const processGroupId = raw && JSON.parse(raw).processIdentity?.processGroupId;
          if (processGroupId) { try { process.kill(-processGroupId, 'SIGKILL'); } catch { /* Already recovered. */ } }
        } finally { cleanupRepos.close(); }
      }
    }
  }, 20_000);

  it('kills and settles a verification during graceful shutdown', async () => {
    const source = repository(); const h = open(':memory:'); await h.runtime.initialize([agent]);
    const session = await h.runtime.start({ agentId: agent.id, cwd: source });
    const running = h.runtime.runVerification(session.id, { command: `${process.execPath} -e "setTimeout(()=>{},5000)"` });
    await vi.waitFor(async () => expect((await h.runtime.getVerifications(session.id))[0]?.status).toBe('running'));
    await h.runtime.shutdown();
    await expect(running).resolves.toMatchObject({ status: 'interrupted' });
    expect(await h.runtime.getVerifications(session.id)).toEqual([expect.objectContaining({ status: 'interrupted' })]);
  });
});

describe('immutable task prompt preparation', () => {
  it.each(['acp', 'pty-cli'] as const)('delivers prepared prompt content through the %s driver', async protocol => {
    const source = repository(); const sent: string[] = [];
    const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
    const runtime = new DutydeckRuntime(repos, {
      providers: defaultDriverProviders(),
      driverIdleTimeoutMs: 0,
      probe: () => ({ protocol, available: true, pause: false, resume: true }),
      driverFactory: driverFactory(sent),
      prepareTaskPrompt: async (_session, prompt) => ({ agentPrompt: `${prompt}\nresolved skill body` })
    });
    repositories.push(repos); runtimes.push(runtime);
    await runtime.initialize([agent]); const session = await runtime.start({ agentId: agent.id, cwd: source });
    await runtime.send(session.id, 'visible prompt');
    expect(sent).toEqual(['visible prompt\nresolved skill body']);
  });

  it('snapshots accepted queued prompts, exposes metadata only, and does not resolve idempotent replay again', async () => {
    const source = repository(); const database = join(temporary('dutydeck-db-'), 'runtime.db');
    const skill = join(source, 'SKILL.md'); writeFileSync(skill, 'version one');
    let allow!: () => void; const gate = new Promise<void>(resolve => { allow = resolve; });
    const prepare = vi.fn(async (_session: Session, prompt: string, requests?: string[]) => {
      const content = await readFile(skill, 'utf8');
      return { agentPrompt: `${prompt}\n[skill]\n${content}`, skillDeliveries: requests?.map(name => ({ name, path: skill, source: 'workspace' as const, digest: createHash('sha256').update(content).digest('hex'), mode: 'prompt' as const })) };
    });
    // Acceptance authorizes once so the Task is admitted and its prompt snapshot
    // is frozen; execution-time authorization then holds the claimed Attempt so
    // the queued work survives shutdown and is replayed from the frozen input.
    let acceptanceAuthorized = false;
    const authorizeExecution = vi.fn(async () => { if (!acceptanceAuthorized) { acceptanceAuthorized = true; return; } await gate; });
    const first = open(database, { prepareTaskPrompt: prepare, authorizeExecution, sessionPrompt: (_session, prompt) => `[run]\n${prompt}` });
    await first.runtime.initialize([agent]); const session = await first.runtime.start({ agentId: agent.id, cwd: source });
    const envelope: TaskRequestV1 = { version: 1, namespace: 'runtime', sessionId: session.id, key: 'delivery-1', prompt: 'do work', mode: 'queue', actor: { kind: 'installation_owner', id: 'installation_owner' }, skills: ['skill-a'], options: {}, sources: [], sourcePayload: { agentPrompt: 'channel prompt', skills: ['skill-a'] } };
    const accepted = await first.runtime.dispatchRequest(envelope, { agentPrompt: 'channel prompt' });
    // The redelivered request reuses the accepted Task by its immutable envelope
    // even though the caller now passes freshly downloaded prompt bytes; the
    // frozen snapshot wins and prepare is not re-run.
    const replay = await first.runtime.dispatchRequest(envelope, { agentPrompt: 'channel prompt changed but ignored by replay' });
    expect(replay).toMatchObject({ id: accepted.id, replayed: true }); expect(prepare).toHaveBeenCalledOnce();
    expect(accepted.skillDeliveries).toEqual([expect.objectContaining({ name: 'skill-a', path: skill, mode: 'prompt' })]);
    expect(accepted).not.toHaveProperty('executionContext');
    writeFileSync(skill, 'version two');
    const stopping = first.runtime.shutdown(); allow(); await stopping;
    first.repos.close(); runtimes.splice(runtimes.indexOf(first.runtime), 1); repositories.splice(repositories.indexOf(first.repos), 1);

    const sent: string[] = []; const second = open(database, { prepareTaskPrompt: prepare, sessionPrompt: (_session, prompt) => `[run]\n${prompt}` }, sent);
    await second.runtime.initialize([agent]);
    await vi.waitFor(() => expect(sent).toEqual(['[run]\nchannel prompt\n[skill]\nversion one']));
    expect(prepare).toHaveBeenCalledOnce();
    const persisted = (await second.repos.tasks.listBySession(session.id))[0]!;
    expect(persisted.executionContext?.agentPrompt).toContain('version one');
    expect(persisted.executionContext?.agentPrompt).not.toContain('version two');
    expect((await second.runtime.getTasks(session.id))[0]).not.toHaveProperty('executionContext');
  });

  it('prepares direct sends and rejects explicit Skill requests without a resolver', async () => {
    const source = repository(); const sent: string[] = [];
    const h = open(':memory:', { prepareTaskPrompt: async (_session, prompt) => ({ agentPrompt: `snapshot:${prompt}` }) }, sent);
    await h.runtime.initialize([agent]); const session = await h.runtime.start({ agentId: agent.id, cwd: source });
    await h.runtime.send(session.id, 'visible', 'agent', undefined, undefined, ['skill-a']);
    expect(sent).toEqual(['snapshot:agent']);
    const without = open(':memory:'); await without.runtime.initialize([agent]); const other = await without.runtime.start({ agentId: agent.id, cwd: source });
    await expect(without.runtime.dispatch(other.id, 'work', 'queue', 'work', undefined, undefined, undefined, ['skill-a'])).rejects.toMatchObject({ code: 'SKILL_DELIVERY_UNAVAILABLE' });
  });

  it('revalidates a queued task immediately before reconnecting its driver', async () => {
    const source = repository(); const order: string[] = [];
    const h = open(':memory:', {
      authorizeExecution: async () => { order.push('execution'); },
      authorizeTask: async (_session, _task, phase) => { order.push(`task:${phase}`); },
      driverFactory: () => ({ start: async () => { order.push('start'); }, send: async () => { order.push('send'); }, interrupt: async () => {}, resume: async () => {}, stop: async () => {} })
    });
    await h.runtime.initialize([agent]); const session = await h.runtime.start({ agentId: agent.id, cwd: source });
    order.length = 0;
    await h.runtime.dispatch(session.id, 'work');
    await vi.waitFor(() => expect(order).toContain('send'));
    // Authorization runs at acceptance, again immediately before prepare, and a
    // third time before submission; task authority gates prepare and submit.
    expect(order).toEqual(['execution', 'execution', 'task:prepare', 'execution', 'task:submit', 'send']);
  });

  it('rechecks task authority after asynchronous prompt preparation and does not submit when revoked', async () => {
    const source = repository(); const sent: string[] = [];
    let releasePrompt!: () => void;
    const promptGate = new Promise<void>(resolve => { releasePrompt = resolve; });
    let promptStarted!: () => void;
    const started = new Promise<void>(resolve => { promptStarted = resolve; });
    let revoked = false;
    const h = open(':memory:', {
      sessionPrompt: async (_session, prompt) => { promptStarted(); await promptGate; return prompt; },
      authorizeTask: async (_session, _task, phase) => {
        if (phase === 'submit' && revoked) throw new RuntimeError('SESSION_AUTOMATION_TASK_STALE_HEAD', 'HEAD changed', 409);
      }
    }, sent);
    await h.runtime.initialize([agent]); const session = await h.runtime.start({ agentId: agent.id, cwd: source });
    const task = await h.runtime.dispatchRequest({ version: 1, namespace: 'runtime', sessionId: session.id, key: 'revoked', prompt: 'will be revoked', mode: 'queue', actor: { kind: 'installation_owner', id: 'installation_owner' }, skills: [], options: {}, sources: [], sourcePayload: {} });
    await started; revoked = true; releasePrompt();
    // A stale-HEAD authorization rejection happens before submission, so the
    // frozen ledger settles the unsubmitted Attempt as cancelled (not interrupted).
    await vi.waitFor(async () => expect((await h.runtime.getTasks(session.id)).find(item => item.id === task.id)?.status).toBe('cancelled'));
    expect(sent).toEqual([]);
    expect((await h.runtime.getEvents(session.id)).some(event => event.type === 'error')).toBe(false);
  });
});
