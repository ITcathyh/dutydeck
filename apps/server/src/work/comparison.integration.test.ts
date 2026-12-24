import { execFile } from 'node:child_process';
import { cp, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { agentConfigSchema, type AgentDriver, type WorkItem } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime } from '@dutydeck/runtime';
import { defaultDriverProviders } from '../driver-providers.js';
import { readTurnDiffRecord } from '../tasks/turn-diff.js';
import { UsageLedger } from '../usage/ledger.js';
import { readCompareBaseline } from './comparison.js';
import { WorkItemService } from './work-items.js';

const run = promisify(execFile);
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
async function eventually(check: () => Promise<boolean>) {
  for (let i = 0; i < 3_000; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('Condition did not converge');
}
const exists = (path: string) => stat(path).then(() => true, () => false);

interface Call { sessionId: string; prompt: string; finish(text: string, outcome?: 'completed' | 'failed' | 'cancelled'): void }

const gitAt = (source: string) => async (...args: string[]) =>
  (await run('git', ['-C', source, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args])).stdout.trim();
let seed: string;
beforeAll(async () => {
  seed = await mkdtemp(join(tmpdir(), 'dutydeck-compare-seed-'));
  const git = gitAt(seed);
  await git('init');
  await writeFile(join(seed, 'seed.txt'), 'baseline\n');
  await writeFile(join(seed, '.gitignore'), '*.local\n');
  await git('add', '.');
  await git('commit', '-m', 'fixture');
});
afterAll(async () => { if (seed) await rm(seed, { recursive: true, force: true }); });

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'dutydeck-compare-'));
  const source = join(directory, 'repo');
  await cp(seed, source, { recursive: true });
  const git = gitAt(source);
  const repos = createRepositories(join(directory, 'test.db'), { newDatabaseAuthority: 'ledger_v1' });
  const agents = ['alpha', 'beta'].map(id => agentConfigSchema.parse({ id, name: id, command: 'fake', protocol: 'acp', cwd: source, permissionMode: 'ask' }));
  const calls: Call[] = []; const stopped: string[] = [];
  let commandAllowed = true; let botCommand: string | undefined;
  let readings = false;
  const preparing: { sessionId?: string; gate?: Promise<void> } = {};
  let service: WorkItemService; let runtime: DutydeckRuntime;
  const ledger = new UsageLedger({ repositories: repos, parentOf: session => service.parentForSession(session.id) });
  const makeRuntime = () => new DutydeckRuntime(repos, {
    admitTask: (session, request) => ledger.admit(session, request),
    providers: defaultDriverProviders(), workspaceRoot: join(directory, 'workspaces'), cleanupIntervalMs: 0,
    probe: (() => ({ available: true, protocol: 'acp', acp: true, jsonl: false, pipe: false, pty: false })) as any,
    authorizeExecution: async (id, actor) => { await service.authorizeExecution(id, actor); },
    authorizeControl: async (id, actor) => { await service.authorizeControl(id, actor); },
    authorizeTask: async (session, task, phase) => { if (session.id === preparing.sessionId) await preparing.gate; await service.authorizeTask(session, task, phase); },
    recordUsage: async (session, attempt, data) => { if (readings) await ledger.record(session, attempt, data); },
    driverFactory: (_agent, _protocol, onEvent, _onExit, sessionId) => {
      let current: (() => void) | undefined;
      return {
        start: async () => {}, resume: async () => {}, interrupt: async () => { current?.(); },
        stop: async () => { stopped.push(sessionId); current?.(); },
        isStopped: async () => stopped.includes(sessionId), isIdle: () => !current, hasBackgroundWork: () => false,
        send: (prompt: string) => new Promise<void>(resolve => {
          current = () => { current = undefined; onEvent({ type: 'completed', data: { stopReason: 'cancelled' } }); resolve(); };
          calls.push({ sessionId, prompt, finish(text, outcome = 'completed') {
            if (outcome === 'failed') onEvent({ type: 'error', data: { message: 'Synthetic failure' } });
            onEvent({ type: 'text', data: { text } });
            if (readings) onEvent({ type: 'status', data: { state: 'turn_usage', usageRef: `turn_${calls.length}_${sessionId}`, breakdown: { inputTokens: 10, outputTokens: 5 } } });
            onEvent({ type: 'completed', data: { stopReason: outcome === 'cancelled' ? 'cancelled' : 'end_turn' } });
            current = undefined; resolve();
          } });
        })
      } satisfies AgentDriver;
    }
  });
  const makeService = () => new WorkItemService({ repositories: repos, runtime,
    authorize: async (_id, actor) => ['ou_owner', 'ou_member', 'installation_owner'].includes(actor!),
    authorizeCommand: async () => commandAllowed, defaultVerificationCommand: async () => botCommand,
    admitWork: (session, workId, actor) => ledger.admitWorkItem(session, workId, actor) });
  runtime = makeRuntime(); service = makeService(); await runtime.initialize(agents);
  const parent = await runtime.start({ agentId: 'alpha', cwd: source, source: 'lark', sourceId: 'cli_app:ou_owner:root_message', permissionMode: 'ask' });
  cleanup.push(async () => { await service.close(); await runtime.shutdown(); await repos.close(); await rm(directory, { recursive: true, force: true }); });
  const get = (id: string) => service.get(parent.id, id, 'ou_owner');
  const f = {
    directory, source, git, repos, ledger, parent, calls, stopped, get,
    get service() { return service; }, get runtime() { return runtime; },
    /** 让来源会话的任务停在提交给 Agent 之前。 */
    holdParent() { let release!: () => void; preparing.sessionId = parent.id; preparing.gate = new Promise(resolve => { release = resolve; }); return release; },
    reportUsage() { readings = true; },
    denyCommand() { commandAllowed = false; }, botCommand(command: string) { botCommand = command; },
    async reboot() { await service.close(); await runtime.shutdown(); runtime = makeRuntime(); service = makeService(); await runtime.initialize(agents); },
    create: (agentIds = ['alpha', 'beta'], verificationCommand?: string, key = 'request-1') =>
      service.createComparison(parent.id, { goal: 'Add the feature', agentIds, idempotencyKey: key, ...(verificationCommand ? { verificationCommand } : {}) }, 'ou_owner'),
    confirm: async (item: WorkItem) => service.confirm(parent.id, item.id, item.revision, 'ou_owner'),
    /** 创建、确认，并等第一份尝试进到驱动里（同一仓库逐个执行）。 */
    async start(agentIds = ['alpha', 'beta'], command?: string) {
      const item = await f.confirm(await f.create(agentIds, command));
      await f.call(item.id, 1);
      return item;
    },
    /** 等到第 number 份尝试进到驱动里。 */
    async call(id: string, number: number) {
      let found: Call | undefined;
      await eventually(async () => {
        await service.tick();
        const sessionId = (await get(id)).steps[number - 1]!.attempts[0]?.sessionId;
        found = calls.find(call => call.sessionId === sessionId);
        return Boolean(found);
      });
      return found!;
    },
    async work(id: string, number: number, files: Record<string, string | Buffer>, outcome: 'completed' | 'failed' | 'cancelled' = 'completed') {
      const call = await f.call(id, number);
      const cwd = (await repos.sessions.get(call.sessionId))!.cwd;
      for (const [name, content] of Object.entries(files)) await writeFile(join(cwd, name), content);
      call.finish(`改好了。\n\n## 取舍说明\n第 ${number} 份的做法`, outcome);
      return cwd;
    },
    async until(id: string, status: WorkItem['status']) {
      await eventually(async () => { await service.tick(); return (await get(id)).status === status; });
      return get(id);
    }
  };
  return f;
}

describe('multiple independent attempts', () => {
  it('compares what finished when a restart leaves the next attempt unknown, and leaves the rest unstarted', async () => {
    const f = await fixture();
    const item = await f.start(['alpha', 'beta', 'alpha']);
    await f.work(item.id, 1, { 'feature.txt': 'ok\n' });
    await f.call(item.id, 2);
    await f.reboot();
    const ready = await f.until(item.id, 'waiting');
    expect(ready.steps.map(step => [step.status, step.attempts.length])).toEqual([['completed', 1], ['blocked', 1], ['skipped', 0]]);
    expect(Object.values(ready.compare!.results).map(result => result.outcome)).toEqual(['completed', 'unknown', 'not_started']);
    expect(ready.compare!.recommendation).toMatchObject({ stepId: 'attempt_1' });
    expect(f.calls).toHaveLength(2);
  });

  it('waits for a person when the unknown attempt is the only one that ran', async () => {
    const f = await fixture();
    const item = await f.start();
    await f.reboot();
    await eventually(async () => { await f.service.tick(); return Boolean((await f.get(item.id)).error); });
    const held = await f.get(item.id);
    expect(held).toMatchObject({ status: 'running', error: expect.stringContaining('结果未知') });
    expect(held.steps.map(step => step.status)).toEqual(['blocked', 'pending']);
    await f.service.tick(); await f.service.tick();
    expect((await f.get(item.id)).revision).toBe(held.revision);
    expect(f.calls).toHaveLength(1);
    await expect(f.service.cancel(f.parent.id, item.id, held.revision, 'ou_owner')).resolves.toMatchObject({ status: expect.stringMatching(/cancelled|blocked/) });
  });

  it('starts every attempt from the pinned commit in its own worktree without seeing the others', async () => {
    const f = await fixture();
    const baseline = await f.git('rev-parse', 'HEAD');
    await writeFile(join(f.source, 'draft.txt'), 'uncommitted\n');
    const preview = await f.create(['alpha', 'beta', 'alpha']);
    expect(preview).toMatchObject({ status: 'awaiting_confirmation', compare: { baselineCommit: baseline, uncommittedFiles: 1 } });
    expect(preview.plan.steps.map(step => step.agentId)).toEqual(['alpha', 'beta', 'alpha']);
    await f.service.tick();
    expect(f.calls).toHaveLength(0);
    // 确认前源目录又有了新提交：各份仍从发起时固定的提交开始。
    await f.git('commit', '--allow-empty', '-m', 'moved');
    await f.confirm(preview);
    await f.call(preview.id, 1);
    await f.work(preview.id, 1, { 'first.txt': 'secret of attempt one\n' });
    await f.call(preview.id, 2);
    await f.work(preview.id, 2, {});
    await f.call(preview.id, 3);
    const sessions = await Promise.all(f.calls.map(call => f.repos.sessions.get(call.sessionId)));
    const workspaces = await Promise.all(f.calls.map(call => f.runtime.getWorkspace(call.sessionId)));
    expect(new Set(sessions.map(session => session!.cwd)).size).toBe(3);
    expect(workspaces.map(workspace => workspace!.baselineCommit)).toEqual([baseline, baseline, baseline]);
    for (const session of sessions) expect(await exists(join(session!.cwd, 'draft.txt'))).toBe(false);
    for (const call of f.calls) {
      expect(call.prompt).toContain('Add the feature');
      expect(call.prompt).not.toContain('secret of attempt one');
      for (const other of sessions.filter(session => session!.id !== call.sessionId)) expect(call.prompt).not.toContain(other!.cwd);
    }
    // 同一请求重投拿到同一个目标，源目录已经往前走也不冲突。
    await expect(f.create(['alpha', 'beta', 'alpha'])).resolves.toMatchObject({ id: preview.id });
  });

  it('verifies every attempt with the same command, recommends the smallest passing one and applies only what the owner picks', async () => {
    const f = await fixture();
    const item = await f.start(['alpha', 'beta', 'alpha'], 'test "$(cat feature.txt)" = ok');
    await f.work(item.id, 1, { 'feature.txt': 'ok\n', 'extra.txt': 'a\nb\nc\n' });
    await f.work(item.id, 2, { 'feature.txt': 'ok\n' });
    await f.work(item.id, 3, { 'feature.txt': 'no\n' });
    const ready = await f.until(item.id, 'waiting');
    const results = ready.compare!.results;
    expect(Object.values(results).map(result => result.verification)).toEqual(['passed', 'passed', 'failed']);
    expect(results.attempt_1!.summary).toEqual({ files: 2, additions: 4, deletions: 0 });
    expect(results.attempt_2).toMatchObject({ outcome: 'completed', tradeoffs: '第 2 份的做法', files: ['feature.txt'] });
    expect(results.attempt_2!.durationMs).toBeGreaterThanOrEqual(0);
    expect(results.attempt_2!.usage).toBeUndefined();
    expect(ready.compare!.recommendation).toMatchObject({ stepId: 'attempt_2' });
    const diff = results.attempt_2!.diff!;
    await expect(readTurnDiffRecord(f.repos.config, diff.sessionId, diff.taskId)).resolves.toMatchObject({ summary: { files: 1, additions: 1 } });
    // 出结果本身不改源目录。
    expect(await exists(join(f.source, 'feature.txt'))).toBe(false);

    // 只有发起人能选；同群里能发指令的其他人不行。
    const choose = { expectedRevision: ready.revision, stepId: 'attempt_2', mode: 'apply' as const };
    await expect(f.service.chooseComparison(f.parent.id, item.id, choose, 'ou_member')).rejects.toMatchObject({ code: 'WORK_ITEM_FORBIDDEN' });
    await expect(f.service.chooseComparison(f.parent.id, item.id, choose, 'ou_stranger')).rejects.toMatchObject({ code: 'WORK_ITEM_FORBIDDEN' });
    await expect(f.service.cleanupComparison(f.parent.id, item.id, ready.revision, 'ou_member')).rejects.toMatchObject({ code: 'WORK_ITEM_FORBIDDEN' });
    await expect(f.service.cleanupComparison(f.parent.id, item.id, ready.revision, 'ou_owner')).rejects.toMatchObject({ code: 'WORK_ITEM_NOT_CLEANABLE' });
    expect(await exists(join(f.source, 'feature.txt'))).toBe(false);

    const done = await f.service.chooseComparison(f.parent.id, item.id, choose, 'ou_owner');
    expect(done).toMatchObject({ status: 'completed', compare: { choice: { stepId: 'attempt_2', mode: 'apply', applied: true } } });
    expect(await readFile(join(f.source, 'feature.txt'), 'utf8')).toBe('ok\n');
    expect(await f.git('status', '--porcelain', '--', 'feature.txt')).toBe('?? feature.txt');
    await expect(f.service.chooseComparison(f.parent.id, item.id, { ...choose, expectedRevision: done.revision }, 'ou_owner')).rejects.toMatchObject({ code: 'WORK_ITEM_ALREADY_CHOSEN' });
  });

  it('keeps comparing when one attempt fails and another has an unknown outcome, without rerunning either', async () => {
    const f = await fixture();
    f.botCommand('test -f feature.txt');
    const item = await f.start(['alpha', 'beta', 'alpha']);
    await f.work(item.id, 1, { 'partial.txt': 'x\n' }, 'failed');
    await f.work(item.id, 2, {}, 'cancelled');
    await f.call(item.id, 3);
    // 一份失败、一份未知都不连带停掉第三份。
    const running = await f.get(item.id);
    expect(running.status).toBe('running');
    expect(running.steps.map(step => step.status)).toEqual(['failed', 'blocked', 'running']);
    await f.work(item.id, 3, { 'feature.txt': 'ok\n' });
    const ready = await f.until(item.id, 'waiting');
    expect(Object.values(ready.compare!.results).map(result => [result.outcome, result.verification])).toEqual([['failed', 'not_run'], ['unknown', 'not_run'], ['completed', 'passed']]);
    expect(ready.compare!.recommendation).toMatchObject({ stepId: 'attempt_3', reason: '只有它通过了验证' });
    expect(ready.steps.map(step => step.attempts.length)).toEqual([1, 1, 1]);
    expect(f.calls).toHaveLength(3);
    for (const stepId of ['attempt_1', 'attempt_2']) {
      await expect(f.service.chooseComparison(f.parent.id, item.id, { expectedRevision: ready.revision, stepId, mode: 'branch' }, 'ou_owner')).rejects.toMatchObject({ code: 'WORK_ITEM_NOT_CHOOSABLE' });
    }
    await expect(f.service.retryStep(f.parent.id, item.id, 'attempt_1', ready.revision, 'ou_owner')).rejects.toMatchObject({ code: 'WORK_ITEM_RETRY_UNSAFE' });
    await expect(f.service.revise(f.parent.id, item.id, { expectedRevision: ready.revision, plan: { title: 'x', outputStepId: 'attempt_1', steps: [ready.plan.steps[0]!] } }, 'ou_owner')).rejects.toMatchObject({ code: 'WORK_ITEM_REVISION_UNSAFE' });
    await expect(f.service.saveTemplate(f.parent.id, item.id, 'keep', 'ou_owner')).rejects.toMatchObject({ code: 'WORK_TEMPLATE_UNSUPPORTED' });
  });

  it('ends as failed when nothing can be picked', async () => {
    const f = await fixture();
    const item = await f.start();
    await f.work(item.id, 1, {});
    await f.work(item.id, 2, {}, 'failed');
    const done = await f.until(item.id, 'failed');
    expect(done.compare!.recommendation).toEqual({ reason: '没有可以选用的尝试（失败、结果未知或没有任何改动）' });
    expect(Object.values(done.compare!.results).map(result => result.verification)).toEqual(['not_configured', 'not_configured']);
  });

  it('stops every attempt on cancel and never verifies them', async () => {
    const f = await fixture();
    const marker = join(f.directory, 'verified');
    const item = await f.start(['alpha', 'beta'], `echo x >> ${marker}`);
    await f.work(item.id, 1, { 'feature.txt': 'ok\n' });
    await f.call(item.id, 2);
    const current = await f.get(item.id);
    const cancelled = await f.service.cancel(f.parent.id, item.id, current.revision, 'ou_owner');
    expect(cancelled.status).toBe('cancelled');
    for (const step of cancelled.steps) expect(f.stopped).toContain(step.attempts[0]!.sessionId);
    await f.service.tick(); await f.service.tick();
    expect(await exists(marker)).toBe(false);
    expect((await f.get(item.id)).status).toBe('cancelled');
  });

  it('aborts a running verification when cancelled', async () => {
    const f = await fixture();
    const marker = join(f.directory, 'verified');
    const item = await f.start(['alpha', 'beta'], `echo x >> ${marker}; sleep 60`);
    await f.work(item.id, 1, { 'feature.txt': 'ok\n' });
    await f.work(item.id, 2, { 'feature.txt': 'ok\n' });
    await eventually(async () => { await f.service.tick(); return exists(marker); });
    const cancelled = await f.service.cancel(f.parent.id, item.id, (await f.get(item.id)).revision, 'ou_owner');
    expect(cancelled.status).toBe('cancelled');
    const sessionId = cancelled.steps[0]!.attempts[0]!.sessionId!;
    await eventually(async () => (await f.runtime.getVerifications(sessionId))[0]?.status === 'interrupted');
    await f.service.tick();
    expect((await readFile(marker, 'utf8')).trim()).toBe('x');
    expect((await f.get(item.id)).status).toBe('cancelled');
  });

  it('keeps state across restarts, does not resubmit finished attempts and does not rerun an interrupted verification', async () => {
    const f = await fixture();
    const marker = join(f.directory, 'verified');
    const item = await f.start(['alpha', 'beta'], `echo x >> ${marker}; test -f quick.txt || sleep 60`);
    await f.work(item.id, 1, { 'slow.txt': 'ok\n' });
    await f.work(item.id, 2, { 'quick.txt': 'ok\n' });
    await eventually(async () => { await f.service.tick(); return exists(marker); });
    await f.reboot();
    const ready = await f.until(item.id, 'waiting');
    expect(f.calls).toHaveLength(2);
    expect(ready.compare!.results.attempt_1).toMatchObject({ verification: 'unknown' });
    expect(ready.compare!.results.attempt_2).toMatchObject({ verification: 'passed' });
    expect((await readFile(marker, 'utf8')).trim().split('\n')).toEqual(['x', 'x']);
    await f.reboot();
    await f.service.tick(); await f.service.tick();
    expect((await f.get(item.id)).compare).toEqual(ready.compare);
    expect((await readFile(marker, 'utf8')).trim().split('\n')).toEqual(['x', 'x']);
  });

  it('rechecks the permission for a hand written command before running it', async () => {
    const f = await fixture();
    f.denyCommand();
    await expect(f.create(['alpha', 'beta'], 'true')).rejects.toMatchObject({ code: 'WORK_ITEM_COMMAND_FORBIDDEN' });
    // 机器人配置的命令不要求终端权限。
    f.botCommand('true');
    await expect(f.create()).resolves.toMatchObject({ compare: { verificationCommand: 'true' } });
  });

  it('does not run a hand written command after the permission is revoked', async () => {
    const f = await fixture();
    const marker = join(f.directory, 'verified');
    const item = await f.start(['alpha', 'beta'], `echo x >> ${marker}`);
    f.denyCommand();
    await f.work(item.id, 1, { 'feature.txt': 'ok\n' });
    await f.work(item.id, 2, { 'feature.txt': 'ok\n' });
    const ready = await f.until(item.id, 'waiting');
    expect(Object.values(ready.compare!.results).map(result => result.verification)).toEqual(['unknown', 'unknown']);
    expect(ready.compare!.recommendation!.stepId).toBeUndefined();
    expect(await exists(marker)).toBe(false);
  });

  it.each(['a new commit', 'an edited file'] as const)('refuses to apply after %s in the source directory and can still keep a branch', async change => {
    const f = await fixture();
    const item = await f.start();
    await f.work(item.id, 1, { 'seed.txt': 'changed by attempt\n' });
    await f.work(item.id, 2, { 'other.txt': 'x\n' });
    const ready = await f.until(item.id, 'waiting');
    if (change === 'a new commit') await f.git('commit', '--allow-empty', '-m', 'moved');
    else await writeFile(join(f.source, 'seed.txt'), 'edited by user\n');
    const before = await readFile(join(f.source, 'seed.txt'), 'utf8');
    const input = { expectedRevision: ready.revision, stepId: 'attempt_1', mode: 'apply' as const };
    await expect(f.service.chooseComparison(f.parent.id, item.id, input, 'ou_owner')).rejects.toMatchObject({ code: 'COMPARE_SOURCE_CHANGED' });
    expect(await readFile(join(f.source, 'seed.txt'), 'utf8')).toBe(before);
    const waiting = await f.get(item.id);
    expect(waiting.status).toBe('waiting');
    expect(waiting.compare!.choice).toBeUndefined();
    const kept = await f.service.chooseComparison(f.parent.id, item.id, { ...input, expectedRevision: waiting.revision, mode: 'branch' }, 'ou_owner');
    const branch = kept.compare!.choice!.branch!;
    expect(await f.git('show', `${branch}:seed.txt`)).toBe('changed by attempt');
    expect(await f.git('rev-parse', `${branch}^`)).toBe(ready.compare!.baselineCommit);
    expect(await readFile(join(f.source, 'seed.txt'), 'utf8')).toBe(before);
  });

  it.each(['after it started', 'before it was confirmed'] as const)('refuses to apply when the source switched to another branch on the same commit %s', async when => {
    const f = await fixture();
    const preview = await f.create();
    if (when === 'before it was confirmed') await f.git('switch', '-c', 'other');
    await f.confirm(preview);
    await f.work(preview.id, 1, { 'feature.txt': 'ok\n' });
    await f.work(preview.id, 2, {});
    const ready = await f.until(preview.id, 'waiting');
    if (when === 'after it started') await f.git('switch', '-c', 'other');
    const input = { expectedRevision: ready.revision, stepId: 'attempt_1', mode: 'apply' as const };
    await expect(f.service.chooseComparison(f.parent.id, preview.id, input, 'ou_owner')).rejects.toMatchObject({ code: 'COMPARE_SOURCE_CHANGED', message: expect.stringContaining('当前分支变了') });
    expect(await exists(join(f.source, 'feature.txt'))).toBe(false);
    const waiting = await f.get(preview.id);
    await expect(f.service.chooseComparison(f.parent.id, preview.id, { ...input, expectedRevision: waiting.revision, mode: 'branch' }, 'ou_owner')).resolves.toMatchObject({ status: 'completed' });
  });

  it('tells apart branches whose names differ only in a trailing wide space', async () => {
    const f = await fixture();
    await f.git('switch', '-c', 'topic');
    const item = await f.start();
    await f.git('switch', '-c', 'topic\u3000');
    await f.work(item.id, 1, { 'feature.txt': 'ok\n' });
    await f.work(item.id, 2, {});
    const ready = await f.until(item.id, 'waiting');
    await expect(f.service.chooseComparison(f.parent.id, item.id, { expectedRevision: ready.revision, stepId: 'attempt_1', mode: 'apply' }, 'ou_owner')).rejects.toMatchObject({ code: 'COMPARE_SOURCE_CHANGED', message: expect.stringContaining('当前分支变了') });
    expect(await exists(join(f.source, 'feature.txt'))).toBe(false);
  });

  it('reads the baseline of a repository whose directory name ends in a wide space', async () => {
    const f = await fixture(), renamed = `${f.source}\u3000`;
    await rename(f.source, renamed);
    cleanup.push(() => rename(renamed, f.source));
    await expect(readCompareBaseline(renamed)).resolves.toMatchObject({ uncommittedFiles: 0, ref: expect.stringMatching(/^refs\/heads\//) });
  });

  it('applies a picked change from a detached HEAD that did not move', async () => {
    const f = await fixture();
    await f.git('switch', '--detach');
    const item = await f.start();
    await f.work(item.id, 1, { 'feature.txt': 'ok\n' });
    await f.work(item.id, 2, {});
    const ready = await f.until(item.id, 'waiting');
    await f.service.chooseComparison(f.parent.id, item.id, { expectedRevision: ready.revision, stepId: 'attempt_1', mode: 'apply' }, 'ou_owner');
    expect(await readFile(join(f.source, 'feature.txt'), 'utf8')).toBe('ok\n');
  });

  it('applies text that is not UTF-8 byte for byte', async () => {
    const f = await fixture();
    const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
    await writeFile(join(f.source, 'old.txt'), latin1);
    await f.git('add', '.'); await f.git('commit', '-m', 'latin1');
    const changed = Buffer.concat([latin1, Buffer.from([0xfc, 0x62, 0x65, 0x72, 0x0a])]);
    const item = await f.start();
    await f.work(item.id, 1, { 'new.txt': latin1, 'old.txt': changed });
    await f.work(item.id, 2, {});
    const ready = await f.until(item.id, 'waiting');
    await f.service.chooseComparison(f.parent.id, item.id, { expectedRevision: ready.revision, stepId: 'attempt_1', mode: 'apply' }, 'ou_owner');
    expect((await readFile(join(f.source, 'new.txt'))).toString('hex')).toBe(latin1.toString('hex'));
    expect((await readFile(join(f.source, 'old.txt'))).toString('hex')).toBe(changed.toString('hex'));
  });

  it('takes one monthly slot for the whole comparison when it is confirmed, and does not start once the cap is used up', async () => {
    const f = await fixture();
    await f.ledger.setCap({ scope: 'bot', appId: 'cli_app', monthlyTasks: 1 });
    const used = async () => (await f.ledger.summary()).caps[0]!.used.tasks;
    const [first, second] = [await f.create(), await f.create(['alpha', 'beta'], undefined, 'request-2')];
    expect(await used()).toBe(0);
    await f.confirm(first);
    expect(await used()).toBe(1);
    await expect(f.confirm(second)).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED' });
    expect(await f.get(second.id)).toMatchObject({ status: 'awaiting_confirmation', revision: second.revision });
    await f.work(first.id, 1, { 'feature.txt': 'ok\n' });
    await f.work(first.id, 2, { 'feature.txt': 'ok too\n' });
    await f.until(first.id, 'waiting');
    expect(await used()).toBe(1);
    expect(f.calls).toHaveLength(2);
  });

  it('shares the slot of the running task the comparison was started from', async () => {
    const f = await fixture();
    await f.ledger.setCap({ scope: 'bot', appId: 'cli_app', monthlyTasks: 1 });
    const root = await f.runtime.dispatch(f.parent.id, 'look around first', 'queue', 'look around first', undefined, 'ou_owner', 'root');
    await eventually(async () => f.calls.length === 1);
    const item = await f.create();
    f.calls[0]!.finish('done');
    await eventually(async () => f.repos.execution.getTaskExecution(root.id)!.task.status === 'completed');
    await f.confirm(item);
    expect((await f.ledger.summary()).caps[0]!.used.tasks).toBe(1);
  });

  it('takes its own slot when the task it was started from never reached the agent', async () => {
    const f = await fixture();
    await f.ledger.setCap({ scope: 'bot', appId: 'cli_app', monthlyTasks: 1 });
    const release = f.holdParent();
    const root = await f.runtime.dispatch(f.parent.id, 'look around first', 'queue', 'look around first', undefined, 'ou_owner', 'root');
    await eventually(async () => Boolean(f.runtime.getActiveTaskContext(f.parent.id)?.taskId));
    const item = await f.create();
    const interrupted = f.runtime.interrupt(f.parent.id, root.id, 'ou_owner', 'stop-root');
    release();
    await interrupted;
    await eventually(async () => f.repos.execution.getTaskExecution(root.id)!.task.status === 'cancelled');
    const used = async () => (await f.ledger.summary()).caps[0]!.used.tasks;
    expect(await used()).toBe(0);
    await f.confirm(item);
    expect(await used()).toBe(1);
    await expect(f.confirm(await f.create(['alpha', 'beta'], undefined, 'request-2'))).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED' });
  });

  it('books tokens to the person who started the comparison, not to whoever owns the running task', async () => {
    const f = await fixture();
    f.reportUsage();
    await f.runtime.dispatch(f.parent.id, 'someone else is busy', 'queue', 'someone else is busy', undefined, 'ou_member', 'root');
    await eventually(async () => f.calls.length === 1);
    const item = await f.create();
    f.calls[0]!.finish('done');
    await f.confirm(item);
    await f.work(item.id, 1, { 'feature.txt': 'ok\n' });
    await f.work(item.id, 2, { 'feature.txt': 'ok too\n' });
    await f.until(item.id, 'waiting');
    const tokens = Object.fromEntries((await f.repos.usage.summarize('actorId', { appId: 'cli_app' })).map(row => [row.actorId, row.inputTokens]));
    expect(tokens).toEqual({ ou_member: 10, ou_owner: 20 });
  });

  it('refuses to apply when the source moved on before the comparison was confirmed', async () => {
    const f = await fixture();
    const preview = await f.create();
    await f.git('commit', '--allow-empty', '-m', 'moved');
    await f.confirm(preview);
    await f.call(preview.id, 1);
    await f.work(preview.id, 1, { 'feature.txt': 'ok\n' });
    await f.call(preview.id, 2);
    await f.work(preview.id, 2, {});
    const ready = await f.until(preview.id, 'waiting');
    await expect(f.service.chooseComparison(f.parent.id, preview.id, { expectedRevision: ready.revision, stepId: 'attempt_1', mode: 'apply' }, 'ou_owner')).rejects.toMatchObject({ code: 'COMPARE_SOURCE_CHANGED' });
    expect(await exists(join(f.source, 'feature.txt'))).toBe(false);
  });

  it('stops without writing anything when the patch cannot apply', async () => {
    const f = await fixture();
    // 源目录里有一个被忽略的同名文件：状态核对看不出来，由 git apply 拒绝。
    await writeFile(join(f.source, 'config.local'), 'mine\n');
    const item = await f.start();
    await f.work(item.id, 1, { '.gitignore': '', 'config.local': 'theirs\n' });
    await f.work(item.id, 2, {});
    const ready = await f.until(item.id, 'waiting');
    await expect(f.service.chooseComparison(f.parent.id, item.id, { expectedRevision: ready.revision, stepId: 'attempt_1', mode: 'apply' }, 'ou_owner')).rejects.toMatchObject({ code: 'COMPARE_APPLY_CONFLICT' });
    expect(await readFile(join(f.source, 'config.local'), 'utf8')).toBe('mine\n');
    expect(await readFile(join(f.source, '.gitignore'), 'utf8')).toBe('*.local\n');
    expect((await f.get(item.id)).compare!.choice).toBeUndefined();
  });

  it('never applies twice after an interrupted apply', async () => {
    const f = await fixture();
    const item = await f.start();
    await f.work(item.id, 1, { 'feature.txt': 'ok\n' });
    await f.work(item.id, 2, {});
    await f.until(item.id, 'waiting');
    const record = JSON.parse((await f.repos.config.get('work_item:' + item.id))!);
    record.item.compare.choice = { stepId: 'attempt_1', mode: 'apply', applied: false };
    await f.repos.config.set('work_item:' + item.id, JSON.stringify(record));
    await expect(f.service.chooseComparison(f.parent.id, item.id, { expectedRevision: record.item.revision, stepId: 'attempt_1', mode: 'apply' }, 'ou_owner')).rejects.toMatchObject({ code: 'WORK_ITEM_ALREADY_CHOSEN' });
    expect(await exists(join(f.source, 'feature.txt'))).toBe(false);
  });

  it('cleans only unpicked worktrees that hold nothing uncommitted', async () => {
    const f = await fixture();
    const item = await f.start(['alpha', 'beta', 'alpha']);
    const picked = await f.work(item.id, 1, { 'feature.txt': 'ok\n' });
    const dirty = await f.work(item.id, 2, { 'unpicked.txt': 'keep me\n' });
    const empty = await f.work(item.id, 3, {});
    const ready = await f.until(item.id, 'waiting');
    const done = await f.service.chooseComparison(f.parent.id, item.id, { expectedRevision: ready.revision, stepId: 'attempt_1', mode: 'branch' }, 'ou_owner');
    // 选定本身不删任何东西。
    for (const path of [picked, dirty, empty]) expect(await exists(path)).toBe(true);
    const cleaned = await f.service.cleanupComparison(f.parent.id, item.id, done.revision, 'ou_owner');
    expect(cleaned.compare!.cleanup).toEqual([
      expect.objectContaining({ stepId: 'attempt_2', removed: false, reason: expect.stringContaining('未跟踪的文件') }),
      expect.objectContaining({ stepId: 'attempt_3', removed: true })
    ]);
    expect(await exists(picked)).toBe(true);
    expect(await readFile(join(dirty, 'unpicked.txt'), 'utf8')).toBe('keep me\n');
    expect(await exists(empty)).toBe(false);
  });

  it('refuses a directory that is not a git repository', async () => {
    const f = await fixture();
    await rm(join(f.source, '.git'), { recursive: true, force: true });
    await expect(f.create()).rejects.toMatchObject({ code: 'COMPARE_REQUIRES_GIT' });
  });
});
