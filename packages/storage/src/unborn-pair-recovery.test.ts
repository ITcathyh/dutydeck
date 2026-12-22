import { afterEach, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalExecutionJson, type BoundExecutionRepository, type DriverResource, type ExecutionController, type RepositoryBundle, type ResourceObservation, type RuntimeControlClaim } from '@dutydeck/shared';
import { createRepositories } from './index.js';
import { currentProcessIdentity } from './process-identity.js';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); });

const sha256 = (value: unknown) => createHash('sha256').update(canonicalExecutionJson(value)).digest('hex');
const NOW = '2026-11-30T02:00:00.000Z';
// 与 packages/agent-runtime/src/ledger.ts 的 localDriverLocator 同形；storage 不依赖 agent-runtime。
const SYNTHETIC_LOCATOR = { owner: 'runtime-adapter' };
// 占位 ID：与生产中「启动被拒留下的未出生对」同构，但不使用任何真实会话/资源标识。
const SESSION_ID = 'ses_00000000-0000-4000-8000-000000000010';
const RUN_ID = 'run_00000000-0000-4000-8000-000000000011';
const PARENT_ID = 'driver_operation_00000000-0000-4000-8000-000000000001';
const CHILD_ID = 'driver_resource_00000000-0000-4000-8000-000000000002';
const IDENTITY_ID = 'driver_identity_00000000-0000-4000-8000-000000000003';

interface PairFixture {
  root: string;
  path: string;
  repos: RepositoryBundle;
  f: { sessionId: string; runId: string };
  parentId: string;
  childId: string;
  identityId: string;
  parentController: ExecutionController;
  reattach: () => BoundExecutionRepository;
  x: () => BoundExecutionRepository;
  observation: (overrides?: Partial<ResourceObservation>) => ResourceObservation;
}

function openDb(path: string): Database.Database {
  const db = new Database(path);
  cleanups.push(() => { try { db.close(); } catch { /* already closed */ } });
  return db;
}

/** 在父行上写入自洽（或故意不自洽）的 creationClosure，模拟 closeAbandonedCreation 后的形状。 */
function installParentClosure(path: string, parentId: string, controller: ExecutionController, mode: 'valid' | 'invalid') {
  const db = openDb(path);
  const row = db.prepare('SELECT json FROM driver_resources WHERE id=?').get(parentId) as { json: string };
  const parent = JSON.parse(row.json) as DriverResource;
  const creator = { host: 'dead-host', boot: 'dead-boot', namespace: 'test-ns', pid: 999_999, start: '2026-01-01T00:00:00.000Z' };
  const provenance = { protocol: 'dutydeck_driver_resources_v1' as const, databaseEntity: 'test-db-entity', controller, creator, driverInstanceId: 'driver-inst-1' };
  parent.creationProvenance = provenance;
  parent.creationClosure = {
    closureId: 'creation_close_test',
    provenanceDigest: sha256(provenance),
    // 合法 closure 对应父行已被 closeAbandonedCreation 增到 rev2（expectedRevision=1）；
    // 非法例保持父行 rev1，使 revision !== closure.expectedRevision + 1。
    expectedRevision: 1,
    validator: controller,
    evidence: { version: 1 as const, state: 'dead' as const, creator, observer: currentProcessIdentity(), observedAt: NOW },
  };
  if (mode === 'valid') parent.revision = 2;
  db.prepare('UPDATE driver_resources SET json=?, revision=? WHERE id=?').run(JSON.stringify(parent), parent.revision, parentId);
}

function pairFixture(options: { locator?: unknown; parentClosure?: 'valid' | 'invalid' } = {}): PairFixture {
  const root = mkdtempSync(join(tmpdir(), 'unborn-pair-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'state.db');
  const repos = createRepositories(path, { newDatabaseAuthority: 'ledger_v1' });
  let claim: RuntimeControlClaim = repos.control.attachRuntime('runtime-1');
  cleanups.push(() => { try { claim.release(); } catch { /* released */ } try { repos.close(); } catch { /* closed */ } });
  let x = repos.execution.bind(claim);
  const f = { sessionId: SESSION_ID, runId: RUN_ID };
  x.createSession({ id: f.sessionId, cwd: root, runId: f.runId, agentId: 'fixture', state: 'idle', createdAt: NOW, updatedAt: NOW });
  const parent = x.beforeCreate(f, { resourceId: PARENT_ID, kind: 'operation' });
  x.beforeCreate(f, { resourceId: CHILD_ID, parentResourceId: PARENT_ID, kind: 'local_only' });
  x.spawned(f, CHILD_ID, 1, { identityId: IDENTITY_ID, kind: 'local_only', locator: options.locator ?? SYNTHETIC_LOCATOR });
  if (options.parentClosure) installParentClosure(path, PARENT_ID, parent.controller, options.parentClosure);
  const observation = (overrides: Partial<ResourceObservation> = {}): ResourceObservation => ({
    observationId: 'obs_close_unborn_1', state: 'gone', identityId: IDENTITY_ID,
    evidenceRef: `pty-retirement:${'a'.repeat(64)}`, observedAt: NOW, ...overrides,
  });
  return {
    root, path, repos, f, parentId: PARENT_ID, childId: CHILD_ID, identityId: IDENTITY_ID, parentController: parent.controller,
    x: () => x,
    reattach: () => { claim.release(); claim = repos.control.attachRuntime('runtime-2'); x = repos.execution.bind(claim); return x; },
    observation,
  };
}

const closeInput = (h: PairFixture, overrides: Partial<Parameters<BoundExecutionRepository['closeUnbornLocalPair']>[1]> = {}) => ({
  childResourceId: h.childId,
  expectedChildRevision: 2,
  parentResourceId: h.parentId,
  expectedParentRevision: 1,
  observation: h.observation(),
  ...overrides,
});

it('closes the placeholder-shaped unborn pair after a same-process claim rotation with +2/+1 revisions and a replayable command envelope', () => {
  const h = pairFixture();
  const x = h.reattach();
  const input = closeInput(h);
  const result = x.closeUnbornLocalPair(h.f, input);
  expect(result.child).toMatchObject({ resourceId: h.childId, kind: 'local_only', stage: 'created', revision: 4 });
  expect(result.child.observations).toHaveLength(1);
  expect(result.child.observations[0]).toMatchObject({
    observationId: 'obs_close_unborn_1', state: 'gone', identityId: h.identityId,
    evidenceRef: `pty-retirement:${'a'.repeat(64)}`,
  });
  expect(result.parent).toMatchObject({ resourceId: h.parentId, kind: 'operation', stage: 'not_created', revision: 2 });
  expect(result.parent.creationClosure).toBeUndefined();

  const rows = h.repos.execution.getResources(h.f.sessionId);
  const child = rows.find(r => r.resourceId === h.childId)!;
  const parent = rows.find(r => r.resourceId === h.parentId)!;
  expect(child).toMatchObject({ stage: 'created', revision: 4 });
  expect(parent).toMatchObject({ stage: 'not_created', revision: 2 });
  expect(h.repos.execution.getSessionResourceBlockers(h.f.sessionId)).toEqual([]);

  const commandRow = openDb(h.path).prepare('SELECT payload,result FROM task_execution_commands WHERE id=?').get('close_unborn_pair:obs_close_unborn_1') as { payload: string; result: string };
  expect(commandRow).toBeTruthy();
  expect(JSON.parse(commandRow.result)).toMatchObject({ child: { revision: 4 }, parent: { revision: 2 } });

  // Same observationId + payload replays the envelope: no second observation, same revisions.
  const replay = x.closeUnbornLocalPair(h.f, input);
  expect(replay.child.revision).toBe(4);
  expect(replay.parent.revision).toBe(2);
  const afterReplay = h.repos.execution.getResources(h.f.sessionId).find(r => r.resourceId === h.childId)!;
  expect(afterReplay.observations).toHaveLength(1);
});

it('closes the pair across two independent controls and claims after the old control closed and pruned its access row', () => {
  const root = mkdtempSync(join(tmpdir(), 'unborn-cross-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'state.db');
  const f = { sessionId: SESSION_ID, runId: RUN_ID };

  const oldRepos = createRepositories(path, { newDatabaseAuthority: 'ledger_v1' });
  const oldClaim = oldRepos.control.attachRuntime('old-runtime');
  const oldX = oldRepos.execution.bind(oldClaim);
  oldX.createSession({ id: f.sessionId, cwd: root, runId: f.runId, agentId: 'fixture', state: 'idle', createdAt: NOW, updatedAt: NOW });
  oldX.beforeCreate(f, { resourceId: PARENT_ID, kind: 'operation' });
  oldX.beforeCreate(f, { resourceId: CHILD_ID, parentResourceId: PARENT_ID, kind: 'local_only' });
  oldX.spawned(f, CHILD_ID, 1, { identityId: IDENTITY_ID, kind: 'local_only', locator: SYNTHETIC_LOCATOR });
  const oldAccessId = oldRepos.control.accessId;
  oldClaim.release();
  oldRepos.close();

  const check = openDb(path);
  expect((check.prepare('SELECT COUNT(*) AS n FROM dutydeck_access WHERE id=?').get(oldAccessId) as { n: number }).n).toBe(0);

  const newRepos = createRepositories(path, { newDatabaseAuthority: 'ledger_v1' });
  cleanups.push(() => { try { newRepos.close(); } catch { /* closed */ } });
  const newClaim = newRepos.control.attachRuntime('new-runtime');
  const newX = newRepos.execution.bind(newClaim);
  const observation: ResourceObservation = {
    observationId: 'obs_cross_control_close', state: 'gone', identityId: IDENTITY_ID,
    evidenceRef: `pty-retirement:${'c'.repeat(64)}`, observedAt: NOW,
  };
  const result = newX.closeUnbornLocalPair(f, {
    childResourceId: CHILD_ID, expectedChildRevision: 2,
    parentResourceId: PARENT_ID, expectedParentRevision: 1, observation,
  });
  expect(result.child).toMatchObject({ stage: 'created', revision: 4 });
  expect(result.child.observations[0]).toMatchObject({ state: 'gone', observationId: 'obs_cross_control_close' });
  expect(result.parent).toMatchObject({ stage: 'not_created', revision: 2 });
  expect(newRepos.execution.getSessionResourceBlockers(f.sessionId)).toEqual([]);
});

it('rejects the pair while the current claim still owns it as the un-exited runtime', () => {
  const h = pairFixture();
  expect(() => h.x().closeUnbornLocalPair(h.f, closeInput(h))).toThrow(expect.objectContaining({ code: 'RESOURCE_OWNER_NOT_PROVEN_EXITED' }));
  const child = h.repos.execution.getResources(h.f.sessionId).find(r => r.resourceId === h.childId)!;
  expect(child).toMatchObject({ stage: 'pending', revision: 2 });
  expect(child.observations).toEqual([]);
});

it('rejects when a foreign owner access row is still registered', () => {
  const h = pairFixture();
  const x = h.reattach();
  const db = openDb(h.path);
  const row = db.prepare('SELECT json FROM driver_resources WHERE id=?').get(h.childId) as { json: string };
  const forged = JSON.parse(row.json) as DriverResource;
  forged.controller = { accessId: 'old-access-still-alive', instanceId: 'old-runtime', generation: 140 };
  db.prepare('UPDATE driver_resources SET json=? WHERE id=?').run(JSON.stringify(forged), h.childId);
  db.prepare('INSERT INTO dutydeck_access VALUES (?,?)').run('old-access-still-alive', JSON.stringify(currentProcessIdentity()));
  expect(() => x.closeUnbornLocalPair(h.f, closeInput(h))).toThrow(expect.objectContaining({ code: 'RESOURCE_OWNER_NOT_PROVEN_EXITED' }));
  const child = h.repos.execution.getResources(h.f.sessionId).find(r => r.resourceId === h.childId)!;
  expect(child.stage).toBe('pending');
  expect(child.observations).toEqual([]);
});

it('rejects a child that already carries an observation', () => {
  const h = pairFixture();
  h.x().observed(h.f, h.childId, 2, { observationId: 'live-before-close', state: 'live', identityId: h.identityId, evidenceRef: 'original-start', observedAt: NOW });
  expect(() => h.x().closeUnbornLocalPair(h.f, closeInput(h, { expectedChildRevision: 3 }))).toThrow(expect.objectContaining({ code: 'RESOURCE_SCOPE_CONFLICT' }));
  const child = h.repos.execution.getResources(h.f.sessionId).find(r => r.resourceId === h.childId)!;
  expect(child.revision).toBe(3);
  expect(child.observations.map(o => o.observationId)).toEqual(['live-before-close']);
});

it('rejects a child whose locator is not the runtime-adapter synthetic locator', () => {
  const h = pairFixture({ locator: { owner: 'previous-adapter' } });
  expect(() => h.x().closeUnbornLocalPair(h.f, closeInput(h))).toThrow(expect.objectContaining({ code: 'RESOURCE_SCOPE_CONFLICT' }));
  const child = h.repos.execution.getResources(h.f.sessionId).find(r => r.resourceId === h.childId)!;
  expect(child.stage).toBe('pending');
  expect(child.revision).toBe(2);
});

it('rejects a runId that does not match the session', () => {
  const h = pairFixture();
  expect(() => h.x().closeUnbornLocalPair({ sessionId: h.f.sessionId, runId: 'run-other' }, closeInput(h))).toThrow(expect.objectContaining({ code: 'SESSION_RUN_CONFLICT' }));
});

it('rejects stale child or parent expected revisions', () => {
  const h = pairFixture();
  expect(() => h.x().closeUnbornLocalPair(h.f, closeInput(h, { expectedChildRevision: 99 }))).toThrow(expect.objectContaining({ code: 'RESOURCE_REVISION_CONFLICT' }));
  expect(() => h.x().closeUnbornLocalPair(h.f, closeInput(h, { expectedParentRevision: 99 }))).toThrow(expect.objectContaining({ code: 'RESOURCE_REVISION_CONFLICT' }));
  const rows = h.repos.execution.getResources(h.f.sessionId);
  expect(rows.find(r => r.resourceId === h.childId)).toMatchObject({ stage: 'pending', revision: 2 });
  expect(rows.find(r => r.resourceId === h.parentId)).toMatchObject({ stage: 'pending', revision: 1 });
});

it('rejects a non-gone observation or an identityId that does not match the child', () => {
  const h = pairFixture();
  expect(() => h.x().closeUnbornLocalPair(h.f, closeInput(h, { observation: h.observation({ state: 'live' }) }))).toThrow(expect.objectContaining({ code: 'RESOURCE_OBSERVATION_CONFLICT' }));
  expect(() => h.x().closeUnbornLocalPair(h.f, closeInput(h, { observation: h.observation({ identityId: 'driver_identity_other' }) }))).toThrow(expect.objectContaining({ code: 'RESOURCE_OBSERVATION_CONFLICT' }));
  const child = h.repos.execution.getResources(h.f.sessionId).find(r => r.resourceId === h.childId)!;
  expect(child.observations).toEqual([]);
});

it('atomically removes a self-consistent creationClosure when the parent reaches not_created', () => {
  const h = pairFixture({ parentClosure: 'valid' });
  const x = h.reattach();
  const result = x.closeUnbornLocalPair(h.f, closeInput(h, { expectedParentRevision: 2 }));
  expect(result.parent.stage).toBe('not_created');
  expect(result.parent.revision).toBe(3);
  expect(result.parent.creationClosure).toBeUndefined();
  expect(result.parent.creationProvenance).toBeDefined();
  expect(result.child).toMatchObject({ stage: 'created', revision: 4 });

  // The stored JSON must pass the resource read validation and leave no blockers.
  const db = openDb(h.path);
  const parentRow = db.prepare('SELECT json FROM driver_resources WHERE id=?').get(h.parentId) as { json: string };
  const storedParent = JSON.parse(parentRow.json) as DriverResource;
  expect(storedParent.creationClosure).toBeUndefined();
  expect(storedParent.creationProvenance).toBeDefined();
  const rows = h.repos.execution.getResources(h.f.sessionId);
  expect(rows.find(r => r.resourceId === h.parentId)?.stage).toBe('not_created');
  expect(h.repos.execution.getSessionResourceBlockers(h.f.sessionId)).toEqual([]);
});

it('rejects an inconsistent creationClosure without writing either row', () => {
  const h = pairFixture({ parentClosure: 'invalid' });
  const x = h.reattach();
  expect(() => x.closeUnbornLocalPair(h.f, closeInput(h, { expectedParentRevision: 1 }))).toThrow(expect.objectContaining({ code: 'RESOURCE_CREATION_CLOSURE_INVALID' }));
  // 非法 closure 会让资源读校验整体抛错（B3 的损坏态），这里直接读裸行确认窄命令没有写入。
  const db = openDb(h.path);
  const parentRow = db.prepare('SELECT json,revision FROM driver_resources WHERE id=?').get(h.parentId) as { json: string; revision: number };
  const storedParent = JSON.parse(parentRow.json) as DriverResource;
  expect(parentRow.revision).toBe(1);
  expect(storedParent.stage).toBe('pending');
  expect(storedParent.creationClosure).toBeTruthy();
  const childRow = db.prepare('SELECT json,revision FROM driver_resources WHERE id=?').get(h.childId) as { json: string; revision: number };
  const storedChild = JSON.parse(childRow.json) as DriverResource;
  expect(childRow.revision).toBe(2);
  expect(storedChild.stage).toBe('pending');
  expect(storedChild.observations).toEqual([]);
});
