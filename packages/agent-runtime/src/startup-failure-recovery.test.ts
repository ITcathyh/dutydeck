import { defaultDriverProviders } from '../../../apps/server/src/driver-providers.js';
import { PtyCliDriver } from '@dutydeck/pty-driver';
import { TmuxBackend } from '@dutydeck/session-backends';
import { afterEach, expect, it, vi } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import { runtimeStateKeys, type AgentConfig } from '@dutydeck/shared';
import { DutydeckRuntime, type AgentDriver, type SessionNotice } from './index.js';
import { LocalDriverLedger, type OwnedDriver } from './ledger.js';

const agent: AgentConfig = { id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol: 'acp', cwd: '/tmp', env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.useRealTimers(); for (const close of cleanup.splice(0).reverse()) await close(); });

// 第 1 条完成 → 空闲回收驱动 → 第 2 条在任务里重新拉起 Agent，start() 抛错。
// throwOnCreateBuild 让第 N 次 registry.create 同步抛错（fork2：create 抛错时 returned 未执行）。
async function fixture(exitedAfterFailedStart: boolean, failedDriver?: () => AgentDriver, throwOnCreateBuild?: number) {
  const configured = failedDriver ? { ...agent, protocol: 'pty-cli' as const } : agent;
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  cleanup.push(() => repos.close());
  const log = { warn: vi.fn(), info: vi.fn() }, notices: SessionNotice[] = [], drivers: AgentDriver[] = [];
  let factoryBuilds = 0;
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(),
    cleanupIntervalMs: 0, driverIdleTimeoutMs: 10, log, onSessionNotice: (_session, notice) => { notices.push(notice); },
    probe: () => ({ protocol: configured.protocol, available: true, pause: false, resume: true }),
    driverFactory: (_agent, _protocol, emit) => {
      const build = ++factoryBuilds;
      if (throwOnCreateBuild === build) throw new Error(`factory create boom #${build}`);
      const driver: AgentDriver = build === 2 && failedDriver ? failedDriver() : {
        start: vi.fn(async () => { if (build === 2) throw new Error(`start failed #${build}`); }), resume: vi.fn(async () => {}), interrupt: vi.fn(async () => {}),
        send: vi.fn(async () => { emit({ type: 'text', data: { text: 'answer' } }); emit({ type: 'completed', data: { stopReason: 'end_turn' } }); }),
        stop: vi.fn(async () => {}), isStopped: async () => build !== 2 || exitedAfterFailedStart, prepareForIdleRetirement: async () => true,
      };
      drivers.push(driver); return driver;
    },
  });
  cleanup.push(() => runtime.shutdown());
  await runtime.initialize([configured]);
  const session = await runtime.start({ agentId: agent.id });
  expect((await runtime.send(session.id, 'first')).status).toBe('completed');
  await runtime.cleanupIdleDrivers(Date.now() + 100);
  expect(runtime.getDriver(session.id)).toBeUndefined();
  // 复核计时器在第 2 条失败时排上，要在那之前接管。
  if (!exitedAfterFailedStart) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const second = await runtime.send(session.id, 'second');
  expect(second.status).toBe('failed');
  return { runtime, repos, log, notices, drivers, session, second, get factoryBuilds() { return factoryBuilds; } };
}

it('a driver whose startup failed and whose exit is proven does not block the next message', async () => {
  const h = await fixture(true);
  expect(h.runtime.getDriverStopBlock(h.session.id)).toBeUndefined();
  expect((await h.runtime.send(h.session.id, 'third')).status).toBe('completed');
  expect(h.drivers).toHaveLength(3);
  expect(h.drivers[1]!.stop).toHaveBeenCalledOnce();
});

it('a failed startup whose exit cannot be proven rejects new messages with the reason and recovers once a recheck proves exit', async () => {
  const h = await fixture(false);
  await expect(h.runtime.dispatch(h.session.id, 'third')).rejects.toMatchObject({ code: 'DRIVER_STOP_UNVERIFIED', message: expect.stringContaining('自动恢复') });
  expect((await h.runtime.getTasks(h.session.id)).map(task => task.status)).toEqual(['completed', 'failed']);
  await vi.advanceTimersByTimeAsync(46_000);
  expect(h.notices).toEqual([expect.objectContaining({ kind: 'stop_unverified', sessionIds: [h.session.id], message: expect.stringContaining('启动') })]);
  h.drivers[1]!.isStopped = async () => true;
  await vi.advanceTimersByTimeAsync(90_000);
  vi.useRealTimers();
  expect(h.runtime.getDriverStopBlock(h.session.id)).toBeUndefined();
  expect((await h.runtime.send(h.session.id, 'after recovery')).status).toBe('completed');
  expect(h.drivers).toHaveLength(3);
});

it.each(['preflight', 'probe', 'spawn', 'reattach'] as const)('handles a PTY startup rejection during %s', async phase => {
  const backend = new TmuxBackend('test-startup');
  const probe = vi.spyOn(backend, 'canAttach').mockResolvedValue(phase === 'reattach');
  if (phase === 'probe') probe.mockRejectedValue(new Error('terminal state unknown'));
  vi.spyOn(backend, 'attachmentTarget').mockReturnValue(backend);
  const spawn = vi.spyOn(backend, 'spawn').mockRejectedValue(new Error('spawn interrupted'));
  const reattach = vi.spyOn(backend, 'reattach').mockRejectedValue(new Error('attachment interrupted'));
  const metadata = vi.spyOn(backend, 'setMetadata').mockResolvedValue(undefined);
  const stop = vi.spyOn(backend, 'stopAttached').mockResolvedValue(undefined);
  const exitVerified = vi.spyOn(backend, 'attachedExitVerified').mockResolvedValue(false);
  const h = await fixture(false, () => new PtyCliDriver({
    agent, backend, onEvent() {}, onExit() {}, sessionId: 'test-startup',
    adapter: { id: 'mock', capabilities: {}, buildArgs() {
      if (phase === 'preflight') throw new Error('startup rejected');
      return [];
    }, writeInput() {} },
  }));
  vi.useRealTimers();
  expect(spawn).toHaveBeenCalledTimes(phase === 'spawn' ? 1 : 0);
  expect(reattach).toHaveBeenCalledTimes(phase === 'reattach' ? 1 : 0);
  const failed = (await h.runtime.getTasks(h.session.id)).find(task => task.status === 'failed')!;
  expect(h.repos.execution.getTaskExecution(failed.id)?.attempts).toEqual([
    expect.objectContaining({ state: 'settled', submissionState: 'not_submitted' }),
  ]);
  if (phase !== 'preflight') {
    expect(h.runtime.getDriverStopBlock(h.session.id)).toBeDefined();
    expect(stop).toHaveBeenCalled();
    expect(exitVerified).toHaveBeenCalled();
    return;
  }
  expect(h.runtime.getDriverStopBlock(h.session.id)).toBeUndefined();
  expect(stop).not.toHaveBeenCalled();
  expect(metadata).not.toHaveBeenCalled();
  expect(exitVerified).not.toHaveBeenCalled();
  const rows = h.repos.execution.getResources(h.session.id);
  expect(rows.slice(-2)).toMatchObject([
    { kind: 'operation', stage: 'not_created' },
    { kind: 'local_only', stage: 'created', observations: [{ state: 'gone', evidenceRef: 'driver-start-rejected-before-acquisition' }] },
  ]);
  expect(h.repos.execution.getSessionResourceBlockers(h.session.id)).toEqual([]);
  expect((await h.runtime.send(h.session.id, 'third')).status).toBe('completed');
  await h.runtime.archive(h.session.id, { kind: 'installation_owner', id: 'installation_owner' });
  expect((await h.repos.sessions.get(h.session.id))?.archivedAt).toBeTruthy();
});

it('closes the identity-less double pending pair when registry.create throws synchronously and keeps the original error', async () => {
  // build 2 的 factory 同步抛错：begin() 已建无身份双 pending 行，returned 未执行、Map 无条目。
  const h = await fixture(true, undefined, 2);
  expect(h.second.status).toBe('failed');
  // 窄收尾成功，不应走 warn 分支。
  expect(h.log.warn.mock.calls.some(([data]) => (data as { location?: string })?.location === 'reconnect.finishCreateRejected')).toBe(false);

  const forkPair = h.repos.execution.getResources(h.session.id).slice(-2);
  expect(forkPair).toHaveLength(2);
  expect(forkPair.map(row => [row.kind, row.stage, row.revision, row.identity ?? null])).toEqual([
    ['operation', 'not_created', 2, null],
    ['local_only', 'not_created', 2, null],
  ]);
  expect(forkPair[1]!.parentResourceId).toBe(forkPair[0]!.resourceId);
  expect(h.runtime.getDriverStopBlock(h.session.id)).toBeUndefined();
  expect(await h.repos.config.get(runtimeStateKeys.driverStopBlock.key(h.session.id))).toBeUndefined();
  expect(h.repos.execution.getSessionResourceBlockers(h.session.id)).toEqual([]);

  // 原工厂错误照常上抛并把第二条任务结算为失败；下一次工厂构建（build 3）成功，同会话恢复。
  expect(h.factoryBuilds).toBe(2);
  expect((await h.runtime.send(h.session.id, 'third after create rejection')).status).toBe('completed');
  expect(h.factoryBuilds).toBe(3);
  expect(h.drivers).toHaveLength(2);
});

it('finishCreateRejected closes the identity-less pair in the caller transaction and rejects mismatched shapes', () => {
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  cleanup.push(() => repos.close());
  const claim = repos.control.attachRuntime('fork2-unit');
  cleanup.push(() => { try { claim.release(); } catch { /* released */ } });
  const bound = repos.execution.bind(claim);
  const fence = { sessionId: 'ses-fork2-unit', runId: 'run-fork2-unit' };
  bound.createSession({ id: fence.sessionId, runId: fence.runId, agentId: 'mock', state: 'idle', cwd: '/tmp', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  const local = new LocalDriverLedger(() => bound, repos.execution);
  const operationId = 'driver_operation_fork2';
  const resourceId = 'driver_resource_fork2';
  const record = { fence, operationId, resourceId, identityId: 'driver_identity_fork2', options: { permissionMode: 'ask' }, creationSettled: false } as OwnedDriver;

  // 行不存在：形状不符返回 false，不写。
  expect(repos.transaction(() => local.finishCreateRejected(record))).toBe(false);

  bound.beforeCreate(fence, { resourceId: operationId, kind: 'operation' });
  bound.beforeCreate(fence, { resourceId, parentResourceId: operationId, kind: 'local_only' });
  expect(repos.transaction(() => local.finishCreateRejected(record))).toBe(true);
  expect(repos.execution.getResources(fence.sessionId).map(row => [row.resourceId, row.stage, row.revision])).toEqual([
    [operationId, 'not_created', 2],
    [resourceId, 'not_created', 2],
  ]);
  // 终态后再调：形状守卫返回 false，不重复写。
  expect(repos.transaction(() => local.finishCreateRejected(record))).toBe(false);
});

it('supervisor warns when the fork2 shape guard returns false so a residual pair is never silent', async () => {
  // fork2 端到端夹具：build 2 同步抛错且真实形状被窄收尾成功（上面的用例已守护成功路径不 warn）。
  const h = await fixture(true, undefined, 2);
  h.log.warn.mockClear();
  const supervisor = (h.runtime as unknown as {
    supervisor: { finishCreateRejected: (id: string, record: OwnedDriver) => boolean };
  }).supervisor;
  // 不存在的资源对：ledger 形状守卫返回 false（不抛），包装必须补一条可观测 warn。
  const record = {
    fence: { sessionId: h.session.id, runId: h.session.runId },
    operationId: 'driver_operation_missing_guard',
    resourceId: 'driver_resource_missing_guard',
    identityId: 'driver_identity_missing_guard',
    options: { permissionMode: 'ask' },
    creationSettled: false,
  } as OwnedDriver;
  expect(supervisor.finishCreateRejected(h.session.id, record)).toBe(false);
  expect(h.log.warn.mock.calls.some(([data]) => (data as { location?: string })?.location === 'reconnect.finishCreateRejected')).toBe(true);
});
