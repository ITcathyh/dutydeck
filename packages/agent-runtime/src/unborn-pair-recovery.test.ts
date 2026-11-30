import { defaultDriverProviders } from '../../../apps/server/src/driver-providers.js';
import { captureBoundExecution } from '../../../tests/support/bound-execution.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepositories } from '@dutydeck/storage';
import { RuntimeError, runtimeStateKeys, type AgentConfig, type AgentDriver, type DriverFactory, type PtyRetirementControl } from '@dutydeck/shared';
import { DutydeckRuntime, type RuntimeOptions } from './index.js';
import { digest } from './digest.js';

const owner = { kind: 'installation_owner', id: 'installation_owner' } as const;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { vi.useRealTimers(); for (const close of cleanups.splice(0).reverse()) await close(); });

// 占位 ID：与生产中「启动被拒留下的未出生对」同形，不使用真实会话/资源标识。
const SESSION_ID = 'ses_unborn_pair_fixture';
const RUN_ID = 'run_unborn_pair_fixture';
const PARENT_ID = 'driver_operation_00000000-0000-4000-8000-000000000001';
const CHILD_ID = 'driver_resource_00000000-0000-4000-8000-000000000002';
const IDENTITY_ID = 'driver_identity_00000000-0000-4000-8000-000000000003';
const SYNTHETIC_LOCATOR = { owner: 'runtime-adapter' };

function absenceControl(absence: unknown) {
  const capture = vi.fn(() => {
    throw new RuntimeError('PTY_RETIREMENT_IDENTITY_UNAVAILABLE', 'capture() fallback is unsafe for a never-born pending pair', 409);
  });
  const stop = vi.fn(async () => { throw new Error('an absence proof must never stop a terminal'); });
  const verify = vi.fn((_session: unknown, snapshot: { absent?: boolean }) => snapshot?.absent === true);
  const captureAbsence = vi.fn(async () => absence);
  const control: PtyRetirementControl = { capture, stop, verify, captureAbsence };
  return { control, capture, stop, verify, captureAbsence };
}
const ABSENCE_PROOF = { absent: true, socket: 'fixture' };

async function fixture(options: RuntimeOptions = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'unborn-pair-runtime-'));
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  const bound = captureBoundExecution(repos);
  const sent: string[] = [];
  const factory: DriverFactory = (_agent, _protocol, emit) => ({
    start: async () => {}, resume: async () => {}, interrupt: async () => {}, stop: async () => {}, isStopped: async () => true,
    send: async input => {
      const prompt = typeof input === 'string' ? input : input.prompt;
      sent.push(prompt);
      emit({ type: 'text', data: { text: 'done' } });
      emit({ type: 'completed', data: { stopReason: 'end_turn' } });
    },
  });
  const agent: AgentConfig = { id: 'fixture', name: 'Fixture', command: 'fake', args: [], cwd, env: {}, protocol: 'pty-cli', permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
  const warn = vi.fn();
  const open = (extra: RuntimeOptions = {}) => new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(), driverFactory: factory, cleanupIntervalMs: 0,
    probe: () => ({ available: true, protocol: 'pty-cli' as const, pause: false, resume: true }),
    log: { warn, info: () => {} }, onSessionNotice: () => {}, ...options, ...extra,
  });
  let runtime = open();
  cleanups.push(async () => { await runtime.shutdown(); repos.close(); await rm(cwd, { recursive: true, force: true }); });
  await runtime.initialize([agent]);
  return {
    repos, bound, cwd, sent, warn,
    get runtime() { return runtime; },
    reopen: async (extra: RuntimeOptions = {}) => { await runtime.shutdown(); runtime = open(extra); await runtime.initialize([agent]); },
  };
}

async function createIdleSession(h: Awaited<ReturnType<typeof fixture>>) {
  await h.bound().createSession({
    id: SESSION_ID, cwd: h.cwd, runId: RUN_ID, agentId: 'fixture', state: 'idle',
    createdAt: '2026-11-30T02:00:00.000Z', updatedAt: '2026-11-30T02:00:00.000Z',
    protocol: 'pty-cli', terminalBackend: 'tmux', permissionMode: 'ask',
  } as never);
}

/** 按生产中实测的未出生对形状造「有合成身份的 pending 双行」并写活停止块。 */
async function plantUnbornPair(h: Awaited<ReturnType<typeof fixture>>, bound = h.bound()) {
  const fence = { sessionId: SESSION_ID, runId: RUN_ID };
  bound.beforeCreate(fence, { resourceId: PARENT_ID, kind: 'operation' });
  bound.beforeCreate(fence, { resourceId: CHILD_ID, parentResourceId: PARENT_ID, kind: 'local_only' });
  bound.spawned(fence, CHILD_ID, 1, { identityId: IDENTITY_ID, kind: 'local_only', locator: SYNTHETIC_LOCATOR });
  await h.repos.config.set(runtimeStateKeys.driverStopBlock.key(SESSION_ID),
    JSON.stringify({ sessionId: SESSION_ID, runId: RUN_ID, reason: 'Driver physical resource exit is unverified' }));
}

const retirementInput = (decisionId = 'retire-unborn-pair-fixture') => ({
  runId: RUN_ID, resourceId: CHILD_ID, expectedRevision: 2, decisionId, evidenceRefs: ['operator:recovery-inspect-fixture'],
});

describe('manual retire-pty for a pending synthetic resource pair', () => {
  it('closes the pair with a verified absence proof, replays the same decision and releases the queue', async () => {
    const absence = absenceControl(ABSENCE_PROOF);
    const h = await fixture({ ptyRetirement: absence.control });
    await createIdleSession(h);
    const firstBound = h.bound();
    await plantUnbornPair(h, firstBound);
    // 模拟部署新代码后的重启：同一仓储 control 束内轮换 runtime claim（reopen 重建 runtime）；
    // 「跨 control/accessId、旧 access 行已修剪」的生产形状由 storage 层 unborn-pair-recovery 双 bundle 用例承担。
    await h.reopen();

    const input = retirementInput();
    const first = await h.runtime.retirePtyExecution(SESSION_ID, input, owner);
    expect(first.replayed).toBe(false);

    const child = h.repos.execution.getResources(SESSION_ID).find(r => r.resourceId === CHILD_ID)!;
    const parent = h.repos.execution.getResources(SESSION_ID).find(r => r.resourceId === PARENT_ID)!;
    const expectedObservationId = `pty_retirement_${digest({ sessionId: SESSION_ID, ...input })}`;
    expect(child).toMatchObject({ kind: 'local_only', stage: 'created', revision: 4 });
    expect(child.observations).toHaveLength(1);
    expect(child.observations[0]).toMatchObject({ observationId: expectedObservationId, state: 'gone', identityId: IDENTITY_ID });
    expect(parent).toMatchObject({ kind: 'operation', stage: 'not_created', revision: 2 });
    expect(parent.creationClosure).toBeUndefined();

    const receiptKey = runtimeStateKeys.ptyRetirement.key(SESSION_ID, input.decisionId);
    const receipt = JSON.parse((await h.repos.config.get(receiptKey))!) as { pairClosed?: boolean };
    expect(receipt.pairClosed).toBe(true);
    expect(child.observations[0]!.evidenceRef).toBe(`pty-retirement:${digest(receipt)}`);

    // 人工 retire 成功后编排层走 clearVerifiedStopBlock：空串墓碑（键保留、值为 ''）是既有持久化契约。
    expect(await h.repos.config.get(runtimeStateKeys.driverStopBlock.key(SESSION_ID))).toBe('');
    expect(h.runtime.getDriverStopBlock(SESSION_ID)).toBeUndefined();
    expect(h.repos.execution.getSessionResourceBlockers(SESSION_ID)).toEqual([]);
    expect(absence.verify).toHaveBeenCalled();

    // 同一决策 JSON 第二次执行：回放成功，不重复写观察。
    const replay = await h.runtime.retirePtyExecution(SESSION_ID, input, owner);
    expect(replay.replayed).toBe(true);
    expect(h.repos.execution.getResources(SESSION_ID).find(r => r.resourceId === CHILD_ID)!.observations).toHaveLength(1);
    expect(absence.captureAbsence).toHaveBeenCalledTimes(1);

    // 队列恢复后同一会话的下一条消息正常跑通。
    const next = await h.runtime.send(SESSION_ID, 'after pair closed');
    expect(next.status).toBe('completed');
    expect(h.sent).toEqual(['after pair closed']);
  });

  it('refuses the pending pair when the backend cannot give an absence proof and never falls back to capture', async () => {
    const absence = absenceControl(undefined);
    const h = await fixture({ ptyRetirement: absence.control });
    await createIdleSession(h);
    await plantUnbornPair(h);

    await expect(h.runtime.retirePtyExecution(SESSION_ID, retirementInput('retire-no-absence'), owner))
      .rejects.toMatchObject({ code: 'PTY_RETIREMENT_IDENTITY_UNAVAILABLE', statusCode: 409 });
    expect(absence.captureAbsence).toHaveBeenCalledOnce();
    expect(absence.capture).not.toHaveBeenCalled();

    const child = h.repos.execution.getResources(SESSION_ID).find(r => r.resourceId === CHILD_ID)!;
    const parent = h.repos.execution.getResources(SESSION_ID).find(r => r.resourceId === PARENT_ID)!;
    expect(child).toMatchObject({ stage: 'pending', revision: 2 });
    expect(child.observations).toEqual([]);
    expect(parent).toMatchObject({ stage: 'pending', revision: 1 });
    // 持久化停止块原样保留（内存停止态由 supervisor 加载路径维护，墓碑清除另由专用用例覆盖）。
    expect(await h.repos.config.get(runtimeStateKeys.driverStopBlock.key(SESSION_ID))).toBeTruthy();
  });

  it('rejects when a third unfinished local_only resource makes the retirement ambiguous', async () => {
    const absence = absenceControl(ABSENCE_PROOF);
    const h = await fixture({ ptyRetirement: absence.control });
    await createIdleSession(h);
    const bound = h.bound();
    const fence = { sessionId: SESSION_ID, runId: RUN_ID };
    // 先造一个已出生、仍 live 的第三资源（与目标对无关）。
    let third = bound.beforeCreate(fence, { resourceId: 'driver_resource_third_live', kind: 'local_only' });
    third = bound.spawned(fence, third.resourceId, third.revision, { identityId: 'driver_identity_third', kind: 'local_only', locator: SYNTHETIC_LOCATOR });
    third = bound.creationFinished(fence, third.resourceId, third.revision, 'created');
    bound.observed(fence, third.resourceId, third.revision, { observationId: 'third-live', state: 'live', identityId: 'driver_identity_third', evidenceRef: 'third-start', observedAt: '2026-11-30T02:01:00.000Z' });
    // 再种目标 pending 对。
    await plantUnbornPair(h, bound);

    await expect(h.runtime.retirePtyExecution(SESSION_ID, retirementInput('retire-ambiguous'), owner))
      .rejects.toMatchObject({ code: 'PTY_RETIREMENT_RESOURCE_AMBIGUOUS' });
    expect(absence.captureAbsence).not.toHaveBeenCalled();
    const child = h.repos.execution.getResources(SESSION_ID).find(r => r.resourceId === CHILD_ID)!;
    expect(child.stage).toBe('pending');
    expect(child.observations).toEqual([]);
  });
});

describe('supervisor stop-block tombstone deletion', () => {
  const acpAgent: AgentConfig = { id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol: 'acp', cwd: '/tmp', env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };

  async function stopRecheckFixture() {
    const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
    captureBoundExecution(repos);
    const log = { warn: vi.fn(), info: vi.fn() };
    const drivers: AgentDriver[] = [];
    const state = { exited: false };
    const runtime = new DutydeckRuntime(repos, {
      providers: defaultDriverProviders(), cleanupIntervalMs: 0, driverIdleTimeoutMs: 10, log,
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_agent, _protocol, emit) => {
        const build = drivers.length + 1;
        const driver: AgentDriver = {
          start: vi.fn(async () => {}), resume: vi.fn(async () => {}), interrupt: vi.fn(async () => {}),
          send: vi.fn(async () => { emit({ type: 'text', data: { text: 'answer' } }); emit({ type: 'completed', data: { stopReason: 'end_turn' } }); }),
          stop: vi.fn(async () => {}), isStopped: vi.fn(async () => state.exited), prepareForIdleRetirement: async () => true,
        };
        drivers.push(driver);
        return driver;
      },
    });
    cleanups.push(async () => { await runtime.shutdown(); repos.close(); });
    await runtime.initialize([acpAgent]);
    const session = await runtime.start({ agentId: acpAgent.id });
    expect((await runtime.send(session.id, 'first')).status).toBe('completed');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await runtime.cleanupIdleDrivers(Date.now() + 100);
    expect(runtime.getDriverStopBlock(session.id)).toBeDefined();
    const key = runtimeStateKeys.driverStopBlock.key(session.id);
    expect(await repos.config.get(key)).toBeTruthy();
    return { runtime, repos, drivers, state, session, key };
  }

  it('writes the empty-string stop-block tombstone and clears memory when a recheck proves exit, without re-entering retirement', async () => {
    const h = await stopRecheckFixture();
    h.state.exited = true;
    await vi.advanceTimersByTimeAsync(46_000);
    expect(await h.repos.config.get(h.key)).toBe('');
    expect(h.runtime.getDriverStopBlock(h.session.id)).toBeUndefined();
    const goneCount = () => h.repos.execution.getResources(h.session.id)
      .filter(r => r.kind === 'local_only').flatMap(r => r.observations).filter(o => o.state === 'gone').length;
    expect(goneCount()).toBe(1);
    expect(h.drivers[0]!.stop).toHaveBeenCalledOnce();
    // 空串墓碑清除后内存 block 已失效，复核链不应按退避再次 retire；再推进两个退避周期不应产生第二条 gone。
    await vi.advanceTimersByTimeAsync(120_000);
    expect(goneCount()).toBe(1);
    expect(h.drivers[0]!.stop).toHaveBeenCalledOnce();
    vi.useRealTimers();
    expect((await h.runtime.send(h.session.id, 'after tombstone')).status).toBe('completed');
  });
});
