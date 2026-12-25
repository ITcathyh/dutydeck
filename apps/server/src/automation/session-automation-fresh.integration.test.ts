import { defaultDriverProviders } from '../driver-providers.js';
import { collectWatchScopes, WATCH_SCHEDULE_OVERDUE_MS } from '../lark/delivery/watch-signals.js';
import { MattersService } from '../work/matters.js';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentConfigSchema, RuntimeError, type Session, type TaskRequestV1 } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime } from '@dutydeck/runtime';
import { UsageLedger } from '../usage/ledger.js';
import { SessionAutomationService, type SessionAutomationServiceOptions } from './session-automation.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

const scheduleInput = {
  name: 'Every minute',
  prompt: 'scheduled automation prompt',
  trigger: { kind: 'interval' as const, everySeconds: 60, anchorAt: '2026-09-12T00:00:00.000Z' },
  timezone: 'UTC',
  dstPolicy: { gap: 'skip' as const, overlap: 'first' as const },
  condition: { kind: 'always' as const },
  mode: 'fresh' as const
};

/**
 * 真实 SQLite + Runtime + 本地 JSONL Agent；gate 目录没有 release 时 Agent 停在当前轮。
 * lark：来源是飞书群、计划身份是群成员；web：来源是 Web 任务、计划身份是安装者，与 Web 路由提交和取消用的身份一致。
 */
async function fixture(origin: 'lark' | 'web' = 'lark', sourceId = 'cli_app:oc_owner:root', extra: Partial<SessionAutomationServiceOptions> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'automation-fresh-integration-'));
  const gate = join(directory, 'gate');
  const sentLog = join(directory, 'sent.jsonl');
  await mkdir(gate);
  await writeFile(join(gate, 'release'), '1');
  const repos = createRepositories(join(directory, 'state.db'), { newDatabaseAuthority: 'ledger_v1' });
  const agent = agentConfigSchema.parse({
    id: 'native', name: 'Native fixture', protocol: 'jsonl', command: process.execPath,
    args: [resolve('tests/fixtures/process-driver-turn-agent.mjs')],
    cwd: directory, env: { turn_agent_submission_log: sentLog, turn_agent_gate_dir: gate },
    permissionMode: 'ask', timeout: 15, capabilities: { pause: false, resume: true }
  });
  const clock = { value: new Date('2026-09-12T00:00:30.000Z') };
  const allowed = { value: true };
  let service!: SessionAutomationService;
  // 与 compose/runtime.ts 相同的接线：计划单独开的会话按来源会话归属。
  const usage = new UsageLedger({ repositories: repos, sourceSession: session => service.sourceSessionId(session.id) });
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(),
    admitTask: (session, request) => usage.admit(session, request),
    recordUsage: (session, attempt, reading) => usage.record(session, attempt, reading),
    matterTracking: new MattersService(repos),
    workspaceRoot: join(directory, 'workspaces'), cleanupIntervalMs: 0,
    probe: () => ({ available: true, protocol: 'jsonl', pause: false, resume: true }),
    // 与 service.ts 相同：计划执行会话的执行授权先交给计划服务判断。
    authorizeExecution: async (id, actorId) => { await service.authorizeExecutionSession(id, actorId); },
    prepareTaskPrompt: async (_s, prompt) => ({ agentPrompt: prompt }),
    authorizeTask: (_session, task, phase) => service.authorizeTask(task, phase)
  });
  service = new SessionAutomationService({ repositories: repos, runtime, authorize: async () => allowed.value, clock: () => new Date(clock.value), ...extra });
  await runtime.initialize([agent]);
  const owner = origin === 'lark' ? 'ou_owner' : 'installation_owner';
  const parent: Session = await runtime.start({ agentId: 'native', cwd: directory, ...(origin === 'lark' ? { source: 'lark', sourceId } : {}), permissionMode: 'ask' });
  cleanup.push(async () => { await service.close(); await runtime.shutdown(); repos.close(); await rm(directory, { recursive: true, force: true }); });
  const sent = async () => existsSync(sentLog) ? (await readFile(sentLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string) : [];
  const occurrences = async () => (await repos.config.list('session_automation/occurrence/')).map(row => JSON.parse(row.value))
    .sort((a, b) => a.scheduledForUtc.localeCompare(b.scheduledForUtc));
  const taskStatus = (taskId: string) => repos.execution.getTaskExecution(taskId)?.task.status;

  /** 第一次触发跑完后，用户在它的会话里追加两轮：A 正在执行，B 在排队；随后第二次触发换上新会话。 */
  async function retainFirstSessionWithUserWork() {
    const created = await service.createSchedule(parent.id, scheduleInput, owner);
    await service.updateSchedule(parent.id, created.id, { expectedRevision: 1, enabled: true }, owner);
    clock.value = new Date('2026-09-12T00:01:30.000Z');
    await vi.waitFor(async () => { await service.tick(); expect((await occurrences())[0]?.runStatus).toBe('completed'); }, { timeout: 10_000, interval: 20 });
    const [first] = await occurrences();
    const firstSession = first.executionSessionId as string;
    const scheduled = repos.execution.getAcceptedTask(first.taskId)!.request!;
    const follow = (key: string, prompt: string): TaskRequestV1 => ({ ...scheduled, namespace: 'runtime', key, prompt, sources: [], sourcePayload: { agentPrompt: prompt, skills: [] } });

    await unlink(join(gate, 'release'));
    await rm(join(gate, 'entered'), { force: true });
    const running = await runtime.dispatchRequest(follow('user-a', 'user follow-up running'));
    await vi.waitFor(() => expect(existsSync(join(gate, 'entered'))).toBe(true), { timeout: 10_000, interval: 20 });
    expect(taskStatus(running.id)).toBe('running');
    const queued = await runtime.dispatchRequest(follow('user-b', 'user follow-up queued'));
    expect(queued.status).toBe('queued');

    clock.value = new Date('2026-09-12T00:02:30.000Z');
    await service.tick();
    const second = (await occurrences())[1];
    expect(second?.executionSessionId).toMatch(/^ses_schedule_[a-f0-9]{64}$/);
    expect(second.executionSessionId).not.toBe(firstSession);
    expect((await repos.sessions.get(firstSession))?.archivedAt).toBeFalsy();
    return { created, firstSession, running, queued, release: () => writeFile(join(gate, 'release'), '1') };
  }

  return { repos, runtime, usage, allowed, owner, entered: () => existsSync(join(gate, 'entered')), hold: () => rm(join(gate, 'release'), { force: true }), release: () => writeFile(join(gate, 'release'), '1'), get service() { return service; }, parent, setClock: (date: Date) => { clock.value = date; }, sent, occurrences, taskStatus, retainFirstSessionWithUserWork };
}

describe('monthly caps on schedules that open a new session', () => {
  it('books the run in the source group and refuses the next one once the group cap is used up', async () => {
    const f = await fixture('lark', 'cli_app:oc_owner:group:thread:om_root');
    await f.usage.setCap({ scope: 'group', appId: 'cli_app', chatId: 'oc_owner', monthlyTasks: 1 });
    const created = await f.service.createSchedule(f.parent.id, scheduleInput, f.owner);
    await f.service.updateSchedule(f.parent.id, created.id, { expectedRevision: 1, enabled: true }, f.owner);
    f.setClock(new Date('2026-09-12T00:01:30.000Z'));
    await vi.waitFor(async () => { await f.service.tick(); expect((await f.occurrences())[0]?.runStatus).toBe('completed'); }, { timeout: 10_000, interval: 20 });
    expect((await f.usage.summary()).caps[0]!.used.tasks).toBe(1);
    await vi.waitFor(async () => expect((await f.repos.usage.totals({ appId: 'cli_app', chatId: 'oc_owner', actorId: f.owner })).entries).toBe(1));
    f.setClock(new Date('2026-09-12T00:02:30.000Z'));
    await vi.waitFor(async () => { await f.service.tick(); expect((await f.occurrences())[1]?.error).toContain('本群本月任务次数已达上限 1 次'); }, { timeout: 10_000, interval: 20 });
    expect(await f.sent()).toHaveLength(1);
  }, 30_000);
});

describe('fresh schedule sessions kept for unfinished user work (real runtime and SQLite)', () => {
  it('runs the queued user turn in the previous session after the next occurrence switched sessions', async () => {
    const f = await fixture();
    const kept = await f.retainFirstSessionWithUserWork();
    await kept.release();
    await vi.waitFor(async () => {
      await f.service.tick();
      expect(f.taskStatus(kept.running.id)).toBe('completed');
      expect(f.taskStatus(kept.queued.id)).toBe('completed');
      expect((await f.occurrences())[1]?.runStatus).toBe('completed');
    }, { timeout: 10_000, interval: 20 });
    expect(await f.sent()).toEqual(expect.arrayContaining(['user follow-up running', 'user follow-up queued']));
    // 用户工作结算后，下一次触发照常归档这个旧会话。
    f.setClock(new Date('2026-09-12T00:03:30.000Z'));
    await f.service.tick();
    expect((await f.repos.sessions.get(kept.firstSession))?.archivedAt).toBeTruthy();
  }, 30_000);

  it('still refuses the queued user turn once the owner loses access, without touching the running turn', async () => {
    const f = await fixture();
    const kept = await f.retainFirstSessionWithUserWork();
    f.allowed.value = false;
    await kept.release();
    await vi.waitFor(() => {
      expect(f.taskStatus(kept.running.id)).toBe('completed');
      expect(['queued', 'running']).not.toContain(f.taskStatus(kept.queued.id));
    }, { timeout: 10_000, interval: 20 });
    expect(f.taskStatus(kept.queued.id)).toBe('failed');
    expect(f.repos.execution.getTaskExecution(kept.queued.id)!.attempts.map(attempt => attempt.settlement))
      .toEqual([expect.objectContaining({ kind: 'not_submitted', outcome: 'failed', reason: 'Session automation access was denied' })]);
    expect(await f.sent()).not.toContain('user follow-up queued');
  }, 30_000);

  it('still refuses the queued user turn after the schedule is deleted', async () => {
    const f = await fixture();
    const kept = await f.retainFirstSessionWithUserWork();
    const current = await f.service.getScheduleDefinition(f.parent.id, kept.created.id, f.owner);
    await f.service.deleteSchedule(f.parent.id, kept.created.id, { expectedRevision: current.revision }, f.owner);
    await kept.release();
    await vi.waitFor(() => {
      expect(f.taskStatus(kept.running.id)).toBe('completed');
      expect(['queued', 'running']).not.toContain(f.taskStatus(kept.queued.id));
    }, { timeout: 10_000, interval: 20 });
    expect(f.taskStatus(kept.queued.id)).toBe('failed');
    expect(f.repos.execution.getTaskExecution(kept.queued.id)!.attempts.map(attempt => attempt.settlement))
      .toEqual([expect.objectContaining({ kind: 'not_submitted', outcome: 'failed', reason: 'Independent schedule execution authority is unavailable' })]);
    expect(await f.sent()).not.toContain('user follow-up queued');
  }, 30_000);

  // 与 Web 路由相同的入口和身份：app.ts 以安装者身份调用 dispatch 与 cancelQueued。
  it('accepts a new Web message and cancels a queued one in the previous session while it is kept', async () => {
    const f = await fixture('web');
    const kept = await f.retainFirstSessionWithUserWork();
    const added = await f.runtime.dispatch(kept.firstSession, 'user follow-up new', 'queue', 'user follow-up new', undefined, 'installation_owner');
    expect(added.status).toBe('queued');
    expect((await f.runtime.cancelQueued(kept.firstSession, kept.queued.id, 'installation_owner')).status).toBe('cancelled');
    await kept.release();
    await vi.waitFor(async () => {
      await f.service.tick();
      expect(f.taskStatus(kept.running.id)).toBe('completed');
      expect(f.taskStatus(added.id)).toBe('completed');
      expect((await f.occurrences())[1]?.runStatus).toBe('completed');
    }, { timeout: 10_000, interval: 20 });
    expect(f.taskStatus(kept.queued.id)).toBe('cancelled');
    const sent = await f.sent();
    expect(sent).toEqual(expect.arrayContaining(['user follow-up running', 'user follow-up new']));
    expect(sent).not.toContain('user follow-up queued');
  }, 30_000);

  it('refuses new Web messages and queue control in the previous session after revocation or deletion', async () => {
    const f = await fixture('web');
    const kept = await f.retainFirstSessionWithUserWork();
    const add = () => f.runtime.dispatch(kept.firstSession, 'user follow-up new', 'queue', 'user follow-up new', undefined, 'installation_owner');
    f.allowed.value = false;
    await expect(add()).rejects.toMatchObject({ code: 'SESSION_AUTOMATION_FORBIDDEN' });
    await expect(f.runtime.cancelQueued(kept.firstSession, kept.queued.id, 'installation_owner')).rejects.toMatchObject({ code: 'SESSION_AUTOMATION_FORBIDDEN' });
    f.allowed.value = true;
    const current = await f.service.getScheduleDefinition(f.parent.id, kept.created.id, f.owner);
    await f.service.deleteSchedule(f.parent.id, kept.created.id, { expectedRevision: current.revision }, f.owner);
    // 删除后接单先被存储层拒绝，取消先被计划授权拒绝：两层都不再承认这个旧会话。
    await expect(add()).rejects.toMatchObject({ code: 'SCHEDULE_EXECUTION_SCOPE_INVALID' });
    await expect(f.runtime.cancelQueued(kept.firstSession, kept.queued.id, 'installation_owner')).rejects.toMatchObject({ code: 'INDEPENDENT_SCHEDULE_REVOKED' });
    expect(f.taskStatus(kept.queued.id)).toBe('queued');
    await kept.release();
    await vi.waitFor(() => expect(f.taskStatus(kept.running.id)).toBe('completed'), { timeout: 10_000, interval: 20 });
    expect(await f.sent()).not.toContain('user follow-up new');
  }, 30_000);
});


it.each(['stop', 'archive'] as const)('keeps a matter schedule running in a new session after the source %s', async action => {
  const f = await fixture();
  const created = await f.service.createSchedule(f.parent.id, { ...scheduleInput, mode: 'session' }, f.owner);
  await f.service.updateSchedule(f.parent.id, created.id, { expectedRevision: created.revision, enabled: true }, f.owner);
  if (action === 'stop') await f.runtime.stop(f.parent.id, { kind: 'channel', id: f.owner, appId: 'cli_app' });
  else await f.runtime.archive(f.parent.id);
  f.setClock(new Date('2026-09-12T00:01:30.000Z'));
  await vi.waitFor(async () => { await f.service.tick(); expect((await f.occurrences())[0]?.runStatus).toBe('completed'); }, { timeout: 10_000, interval: 20 });
  const [occurrence] = await f.occurrences();
  expect(occurrence.executionSessionId).not.toBe(f.parent.id);
  const matter = f.repos.matters!.find('session', f.parent.id)!;
  expect(f.repos.matters!.find('session', occurrence.executionSessionId)?.id).toBe(matter.id);
  expect(f.repos.matters!.find('task', occurrence.taskId)?.id).toBe(matter.id);
  expect((await f.service.getScheduleDefinition(f.parent.id, created.id, f.owner)).enabled).toBe(true);
  expect(await f.sent()).toEqual([scheduleInput.prompt]);
}, 20_000);


it('runs an archived source schedule manually in a fresh session and replays the same idempotency key', async () => {
  const f = await fixture('web');
  const created = await f.service.createSchedule(f.parent.id, { ...scheduleInput, mode: 'session' }, f.owner);
  await f.runtime.archive(f.parent.id);
  const run = await f.service.runSchedule(f.parent.id, created.id, { expectedRevision: created.revision, idempotencyKey: 'manual-after-archive' }, f.owner);
  expect(run.executionSessionId).not.toBe(f.parent.id);
  const replayed = await f.service.runSchedule(f.parent.id, created.id, { expectedRevision: created.revision, idempotencyKey: 'manual-after-archive' }, f.owner);
  expect(replayed.id).toBe(run.id);
  await vi.waitFor(async () => { await f.service.tick(); expect((await f.occurrences())[0]?.runStatus).toBe('completed'); }, { timeout: 10_000, interval: 20 });
  expect(await f.sent()).toEqual([scheduleInput.prompt]);
}, 20_000);


it('switches an explicitly replaced but retained source plan to a fresh session', async () => {
  const f = await fixture();
  const created = await f.service.createSchedule(f.parent.id, { ...scheduleInput, mode: 'session' }, f.owner);
  await f.service.updateSchedule(f.parent.id, created.id, { expectedRevision: created.revision, enabled: true }, f.owner);
  const replacement = await f.runtime.start({ agentId: f.parent.agentId, cwd: f.parent.cwd, permissionMode: 'ask' });
  await new MattersService(f.repos).session(replacement.id, { sourceSessionId: f.parent.id, relation: 'handoff' });
  expect((await f.runtime.getSession(f.parent.id))?.state).toBe('idle');
  f.setClock(new Date('2026-09-12T00:01:30.000Z'));
  await vi.waitFor(async () => { await f.service.tick(); expect((await f.occurrences())[0]?.runStatus).toBe('completed'); }, { timeout: 10_000, interval: 20 });
  const [occurrence] = await f.occurrences();
  expect(occurrence.executionSessionId).not.toBe(f.parent.id);
  expect(await f.runtime.getTasks(f.parent.id)).toEqual([]);
  expect(f.repos.matters!.find('session', occurrence.executionSessionId)?.id).toBe(f.repos.matters!.find('session', f.parent.id)?.id);
}, 20_000);

it('watch reads a real stopped-origin fallback and its actual running execution task without mutation', async () => {
  const f = await fixture();
  const created = await f.service.createSchedule(f.parent.id, { ...scheduleInput, mode: 'session' }, f.owner);
  await f.service.updateSchedule(f.parent.id, created.id, { expectedRevision: created.revision, enabled: true }, f.owner);
  await f.runtime.stop(f.parent.id, { kind: 'channel', id: f.owner, appId: 'cli_app' });
  await f.hold();
  const watch = () => collectWatchScopes(f.repos, [{ appId: 'cli_app', allowedUsers: [], listening: false, memoryEnabled: false } as any],
    { now: new Date('2026-09-12T00:12:30.000Z'), appId: 'cli_app' });
  const dispatch = f.runtime.dispatchRequest.bind(f.runtime);
  let pendingChecked = false;
  vi.spyOn(f.runtime, 'dispatchRequest').mockImplementationOnce(async request => {
    const snapshot = await f.repos.config.list!('');
    expect((await watch()).flatMap(scope => scope.signals).filter(signal => signal.kind === 'schedule_overdue'))
      .toEqual([expect.objectContaining({ objectId: created.id })]);
    expect(await f.repos.config.list!('')).toEqual(snapshot);
    pendingChecked = true;
    return dispatch(request);
  });
  f.setClock(new Date('2026-09-12T00:01:30.000Z'));
  await vi.waitFor(async () => { await f.service.tick(); const [occ] = await f.occurrences(); expect(occ?.taskId && f.taskStatus(occ.taskId)).toBe('running'); }, { timeout: 10_000, interval: 20 });
  await f.service.tick();
  const [occurrence] = await f.occurrences();
  const stored = JSON.parse((await f.repos.config.get(`session_automation/schedule/${created.id}`))!);
  expect(pendingChecked).toBe(true);
  expect(stored.mode).toBe('fresh');
  expect(stored.executionContext).toBeTruthy();
  expect(stored.executionSessionId).toBe(occurrence.executionSessionId);
  expect(occurrence.executionSessionId).not.toBe(f.parent.id);
  expect((await f.repos.tasks.get!(occurrence.taskId))?.sessionId).toBe(occurrence.executionSessionId);
  expect((await f.repos.sessions.get(f.parent.id))?.state).toBe('stopped');
  const before = await f.repos.config.list!('');
  const scopes = await collectWatchScopes(f.repos, [{ appId: 'cli_app', allowedUsers: [], listening: false, memoryEnabled: false } as any],
    { now: new Date('2026-09-12T00:12:30.000Z'), appId: 'cli_app' });
  expect(scopes.flatMap(scope => scope.signals).filter(signal => signal.kind === 'schedule_overdue')).toEqual([]);
  expect(await f.repos.config.list!('')).toEqual(before);
  await f.release();
  await vi.waitFor(async () => { await f.service.tick(); expect((await f.occurrences())[0]?.runStatus).toBe('completed'); }, { timeout: 10_000, interval: 20 });
}, 20_000);


it('新会话重跑受阻时巡检报逾期，到期结案后只补一次，保留旧会话的后台任务', async () => {
  const f = await fixture('web');
  const created = await f.service.createSchedule(f.parent.id, { ...scheduleInput, mode: 'session' }, f.owner);
  await f.service.updateSchedule(f.parent.id, created.id, { expectedRevision: 1, enabled: true }, f.owner);
  vi.spyOn(f.runtime, 'dispatchRequest').mockRejectedValueOnce(new RuntimeError('SESSION_STOPPING', '会话正在停止', 409));
  await f.hold();
  f.setClock(new Date('2026-09-12T00:01:00Z'));
  await f.service.tick();
  await vi.waitFor(() => expect(f.entered()).toBe(true), { timeout: 10_000 });
  const retry = (await f.occurrences()).find(item => item.id.startsWith('occ_retry_'));
  expect(retry).toMatchObject({ runStatus: 'accepted', taskStartedAt: expect.any(String) });
  const nextDueAt = '2026-09-12T00:02:00.000Z';
  const overdue = async (ms: number) => (await collectWatchScopes(f.repos, [], { now: new Date(Date.parse(nextDueAt) + ms) }))
    .flatMap(scope => scope.signals).filter(signal => signal.kind === 'schedule_overdue');
  expect(await overdue(WATCH_SCHEDULE_OVERDUE_MS + 1)).toEqual([]);
  await f.runtime.stop(retry.executionSessionId);
  await f.service.tick();
  expect((await f.occurrences()).find(item => item.id === retry.id)).toMatchObject({ runStatus: 'blocked', blockReason: 'reconcile_required' });
  expect(await overdue(WATCH_SCHEDULE_OVERDUE_MS)).toEqual([]);
  expect(await overdue(WATCH_SCHEDULE_OVERDUE_MS + 1)).toEqual([
    expect.objectContaining({ objectId: created.id, title: expect.stringContaining('上一次触发'), since: nextDueAt })
  ]);
  f.setClock(new Date('2026-09-20T00:01:30Z'));
  await f.service.tick();
  expect(await f.sent()).toHaveLength(1);
  const attempt = () => f.repos.execution.getTaskExecutionState(retry.taskId)!.currentAttempt!;
  await f.runtime.cleanupIdleDrivers(Date.parse(attempt().createdAt) + 8 * 86400_000);
  expect(attempt()).toMatchObject({ state: 'settled', outcome: 'unknown', settlementId: expect.stringMatching(/^recovery:unknown_task_expired:/) });
  await f.release();
  await f.runtime.resume(retry.executionSessionId);
  const driver = f.runtime.getDriver(retry.executionSessionId)!;
  driver.hasBackgroundWork = () => true;
  expect(f.runtime.getRunningTaskCount()).toBe(1);
  await f.service.tick();
  const history = await f.occurrences();
  expect(history).toHaveLength(3);
  expect(history.find(item => item.id === retry.id)).toMatchObject({ runStatus: 'interrupted', error: '结果未知（已结案）', taskId: retry.taskId, runtimeAttemptId: attempt().attemptId });
  expect(history[2]).toMatchObject({ scheduledForUtc: nextDueAt, misfire: { reason: 'missed_times_coalesced' }, sessionId: f.parent.id });
  expect(history[2].executionSessionId).toBeUndefined();
  expect((await f.repos.sessions.get(retry.executionSessionId))?.archivedAt).toBeFalsy();
  expect(f.runtime.getDriver(retry.executionSessionId)).toBe(driver);
  await vi.waitFor(async () => { await f.service.tick(); expect((await f.occurrences())[2].runStatus).toBe('completed'); }, { timeout: 10_000 });
  expect(await f.sent()).toHaveLength(2);
  expect(await f.service.getScheduleDefinition(f.parent.id, created.id, f.owner)).toMatchObject({ mode: 'session', nextDueAt: '2026-09-20T00:02:00.000Z' });
}, 30_000);

it.each(['find', 'links'] as const)('keeps runnable and stopped-origin schedules dispatching when matters.%s fails', async method => {
  for (const stopped of [false, true]) {
    const f = await fixture();
    const created = await f.service.createSchedule(f.parent.id, { ...scheduleInput, mode: 'session' }, f.owner);
    await f.service.updateSchedule(f.parent.id, created.id, { expectedRevision: created.revision, enabled: true }, f.owner);
    if (stopped) await f.runtime.stop(f.parent.id, { kind: 'channel', id: f.owner, appId: 'cli_app' });
    vi.spyOn(f.repos.matters!, method).mockImplementation(() => { throw new Error('injected matter lookup failure'); });
    f.setClock(new Date('2026-09-12T00:01:30.000Z'));
    await vi.waitFor(async () => { await f.service.tick(); expect((await f.occurrences())[0]?.runStatus).toBe('completed'); }, { timeout: 10_000, interval: 20 });
    const [occ] = await f.occurrences();
    if (stopped) expect(occ.executionSessionId).not.toBe(f.parent.id);
    else expect(occ.executionSessionId ?? occ.sessionId).toBe(f.parent.id);
    expect(await f.sent()).toEqual([scheduleInput.prompt]);
  }
}, 20_000);


it.each(['find', 'links'] as const)('does not reopen or re-dispatch an accepted unknown occurrence when matters.%s fails', async method => {
  const f = await fixture();
  const created = await f.service.createSchedule(f.parent.id, { ...scheduleInput, mode: 'session' }, f.owner);
  await f.service.updateSchedule(f.parent.id, created.id, { expectedRevision: created.revision, enabled: true }, f.owner);
  await f.hold(); f.setClock(new Date('2026-09-12T00:01:30.000Z'));
  await vi.waitFor(async () => { await f.service.tick(); const [occ] = await f.occurrences(); expect(occ?.taskId && f.taskStatus(occ.taskId)).toBe('running'); }, { timeout: 10_000, interval: 20 });
  await vi.waitFor(() => expect(f.entered()).toBe(true), { timeout: 10_000, interval: 20 });
  await f.service.tick();
  const [before] = await f.occurrences();
  await f.runtime.stop(f.parent.id, { kind: 'channel', id: f.owner, appId: 'cli_app' });
  expect(f.taskStatus(before.taskId)).toBe('reconcile_required');
  const start = vi.spyOn(f.runtime, 'startScheduleSession');
  vi.spyOn(f.repos.matters!, method).mockImplementation(() => { throw new Error('injected matter lookup failure'); });
  await f.service.tick(); await f.service.tick();
  const [after] = await f.occurrences();
  expect(after).toMatchObject({ taskId: before.taskId, runStatus: 'blocked', blockReason: 'reconcile_required' });
  expect(after.admission).toEqual(before.admission);
  expect(start).not.toHaveBeenCalled();
  expect(await f.repos.tasks.listBySession(f.parent.id)).toHaveLength(1);
  expect(await f.sent()).toEqual([scheduleInput.prompt]);
}, 20_000);

it('runs a group-owned wait in a new session when its executor cannot continue the original task', async () => {
  const f = await fixture('lark', 'cli_app:oc_chat:group:thread:om_root', {
    // 来源任务只有创建人能接着说；本群成员都能操作归群的计划。
    authorize: async (_sessionId, actorId) => actorId === 'ou_owner',
    authorizeGroup: async () => true
  });
  const { mode: _mode, trigger: _trigger, ...rest } = scheduleInput;
  const created = await f.service.createSchedule(f.parent.id, { ...rest, mode: 'session', trigger: { kind: 'at', localDateTime: '2026-09-12T08:00:00' }, wait: { kind: 'reply' }, ownership: { scope: 'group' } }, 'ou_owner');
  const target = { key: `automation.delivery-target.${created.id}`, expected: '{}' };
  await f.repos.config.set(target.key, target.expected);
  await f.service.confirmScheduleEnable(f.parent.id, created.id, 1, 'ou_member', { check: target, receiptKey: 'lark.schedule_enable.cli_app.member' });
  await f.service.observeMessage({ appId: 'cli_app', chatId: 'oc_chat', messageId: 'om_answer', rootId: 'om_root', senderOpenId: 'ou_third', bot: false, self: false, at: '2026-09-12T00:00:40.000Z', text: '同意' });
  await vi.waitFor(async () => { await f.service.tick(); expect((await f.occurrences())[0]?.runStatus).toBe('completed'); }, { timeout: 10_000, interval: 20 });
  const [occurrence] = await f.occurrences();
  expect(occurrence.executionSessionId).toMatch(/^ses_schedule_/);
  expect(occurrence.actor).toMatchObject({ id: 'ou_member' });
  expect((await f.sent()).join('')).toContain('同意');
  expect((await f.repos.tasks.listBySession(f.parent.id))).toHaveLength(0);
});
