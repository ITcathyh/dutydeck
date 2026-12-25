import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonicalExecutionJson, type BoundExecutionRepository, type RuntimeControlClaim, type TaskAttempt, type TaskRequestV1 } from '@dutydeck/shared';
import * as storage from '@dutydeck/storage';
import { observeAdmittedTask, readAttemptResult, readTaskAttemptResult, readWorkAttemptResult } from './results.js';

const directories: string[] = [];
const opened: Array<{ repos: ReturnType<typeof storage.createRepositories>; claim: RuntimeControlClaim; path: string }> = [];
afterEach(() => { for (const e of opened.splice(0).reverse()) { e.claim.release(); e.repos.close(); } for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const at = '2026-09-14T00:00:00.000Z';
const fence = { sessionId: 'session', runId: 'run' };
const stableHash = (value: unknown) => createHash('sha256').update(canonicalExecutionJson(value)).digest('hex');
const utf8Digest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const ownerActor = { kind: 'installation_owner', id: 'installation_owner' } as const;
const request = (key = 'one'): TaskRequestV1 =>
  ({ version: 1, namespace: 'work_item', key, sessionId: fence.sessionId, actor: ownerActor, prompt: 'hello', mode: 'queue', skills: [], options: { permissionMode: 'ask' }, sources: [], sourcePayload: { agentPrompt: 'hello' } });
const v2Input = () => { const content = { version: 2 as const, prompt: 'hello', executionContext: { agentPrompt: 'hello', actorId: 'installation_owner' }, contentSources: [], executionOptions: { permissionMode: 'ask' as const } }; return { ...content, digest: stableHash(content) }; };
const af = (a: TaskAttempt) => ({ sessionId: a.sessionId, runId: a.runId, taskId: a.taskId, attemptId: a.attemptId, expectedRevision: a.revision });

function open() {
  const dir = mkdtempSync(join(tmpdir(), 'task-results-')); directories.push(dir);
  const path = join(dir, 'test.sqlite');
  const repos = storage.createRepositories(path);
  repos.execution.upgradeLegacy();
  const claim = repos.control.attachRuntime('results-test');
  const x: BoundExecutionRepository = repos.execution.bind(claim);
  x.createSession({ id: fence.sessionId, runId: fence.runId, agentId: 'agent', cwd: dir, state: 'created', source: 'work_item', createdAt: at, updatedAt: at });
  opened.push({ repos, claim, path });
  return { repos, x, path };
}
function current(repos: ReturnType<typeof storage.createRepositories>, taskId: string) { return repos.execution.getTaskExecution(taskId)!.currentAttempt!; }
function accepted(x: BoundExecutionRepository, key = 'one') { return x.acceptTask(fence, request(key), v2Input(), 'back').task!; }
function claimed(repos: ReturnType<typeof storage.createRepositories>, x: BoundExecutionRepository, key = 'one') {
  accepted(x, key);
  const next = x.claimNext(fence);
  if (!next?.attempt) throw new Error('claimNext failed');
  return next.attempt;
}
function textEvents(x: BoundExecutionRepository, attempt: TaskAttempt, chunks: string[]) {
  chunks.forEach((text, index) => x.appendEvent(af(attempt), { id: `out:${attempt.attemptId}:${index}`, type: 'text', data: { text } }));
}
function settleDriver(repos: ReturnType<typeof storage.createRepositories>, x: BoundExecutionRepository, taskId: string, outputDigest: string, outcome: 'completed' | 'failed' | 'interrupted' = 'completed') {
  const preparing = current(repos, taskId);
  const submissionId = `submission:${taskId}:${preparing.attemptId}`;
  x.markSubmissionPending(af(preparing), { submissionId, inputDigest: stableHash('turn'), resourceRefs: [], authorizationRefs: [] });
  const active = current(repos, taskId);
  return x.settleAttempt(af(active), `settlement:${submissionId}`, { kind: 'driver_result', submissionId, outcome, outputDigest, stopReason: 'end_turn', complete: true }).attempt!;
}
function capacityRetry(repos: ReturnType<typeof storage.createRepositories>, x: BoundExecutionRepository, path: string, preparing: TaskAttempt) {
  const submissionId = `capacity-submission:${preparing.attemptId}`;
  x.markSubmissionPending(af(preparing), { submissionId, inputDigest: stableHash('turn'), resourceRefs: [], authorizationRefs: [] });
  const active = current(repos, preparing.taskId);
  x.appendEvent(af(active), { id: `capacity-error:${active.attemptId}`, type: 'error', data: { code: 'codex_capacity', nativeSource: 'codex', nativeTerminal: true, capacityReason: 'selected_model_capacity', nativeTurnId: 'turn' } });
  const next = x.settleCapacityRetry(af(active), `capacity-settlement:${active.attemptId}`, { kind: 'driver_result', submissionId, outcome: 'failed', outputDigest: utf8Digest(''), stopReason: 'end_turn', complete: true }).attempt!;
  const sql = new Database(path);
  try { sql.prepare("UPDATE task_attempts SET json=json_set(json, '$.automaticRetry.dueAt', '2000-01-01T00:00:00.000Z') WHERE id=?").run(next.attemptId); }
  finally { sql.close(); }
  return current(repos, preparing.taskId);
}
const thrown = (fn: () => unknown) => { try { fn(); } catch (error) { return error; } throw new Error('Expected the function to throw'); };

describe('observeAdmittedTask against the real execution ledger', () => {
  it('distinguishes waiting, cancellation before claim, an active attempt and its verified result', () => {
    const { repos, x } = open();
    const task = accepted(x);
    const observe = (attemptId?: string) => observeAdmittedTask(repos.execution, fence.sessionId, task.id, attemptId, { kind: 'request', request: request() });
    expect(observe()).toEqual({ status: 'not_claimed' });
    const first = x.claimNext(fence)!.attempt!;
    expect(observe()).toEqual({ status: 'in_progress', firstAttemptId: first.attemptId });
    expect(observe('different')).toEqual({ status: 'contradiction', reason: 'first_attempt_changed' });
    textEvents(x, first, ['hello']);
    const settled = settleDriver(repos, x, task.id, utf8Digest('hello'));
    expect(observe(first.attemptId)).toMatchObject({ status: 'result', firstAttemptId: first.attemptId,
      result: { attemptId: first.attemptId, settlementId: settled.settlementId, output: { text: 'hello', digest: utf8Digest('hello') } } });
    const cancelled = accepted(x, 'cancel');
    x.cancelQueued(fence, cancelled.id, cancelled.revision, { decisionId: 'cancel', action: 'cancel', actor: ownerActor, evidenceRefs: ['operator'], resourceChecks: [] });
    expect(observeAdmittedTask(repos.execution, fence.sessionId, cancelled.id, undefined, { kind: 'request', request: request('cancel') }))
      .toEqual({ status: 'cancelled_before_claim', taskStatus: 'cancelled' });
  });

  it('reports contradictions by reason and checks only the evidence frozen by the caller', () => {
    const { repos, x, path } = open();
    const task = accepted(x);
    const admission = { version: 1, kind: 'canonical', taskIdVersion: 'v1', taskId: task.id, request: request() } as const;
    const observe = () => observeAdmittedTask(repos.execution, fence.sessionId, task.id, undefined, admission);
    expect(observeAdmittedTask(repos.execution, fence.sessionId, 'missing', undefined, { kind: 'work_attempt', taskId: 'missing' }))
      .toEqual({ status: 'contradiction', reason: 'task_missing' });
    expect(observeAdmittedTask(repos.execution, 'another', task.id, undefined, admission))
      .toEqual({ status: 'contradiction', reason: 'session_mismatch' });
    expect(observeAdmittedTask(repos.execution, fence.sessionId, task.id, undefined, { ...admission, request: request('another') }))
      .toEqual({ status: 'contradiction', reason: 'request_mismatch' });
    expect(observeAdmittedTask(repos.execution, fence.sessionId, task.id, 'previously-pinned', admission))
      .toEqual({ status: 'contradiction', reason: 'missing_first_attempt', taskStatus: 'queued' });
    const db = new Database(path);
    try {
      db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(task.id);
      expect(observe()).toEqual({ status: 'contradiction', reason: 'missing_first_attempt', taskStatus: 'running' });
      const legacy = { version: 1, prompt: 'hello', executionContext: v2Input().executionContext, contentSources: [] };
      db.prepare('UPDATE task_requests SET accepted_json=? WHERE task_id=?').run(JSON.stringify({ ...legacy, digest: stableHash(legacy) }), task.id);
      expect(observe()).toEqual({ status: 'legacy_input_unverifiable' });
    } finally { db.close(); }
  });

  it('keeps historical acceptance and frozen request checks distinct', () => {
    const { repos, x, path } = open();
    const first = claimed(repos, x);
    const frozen = request();
    const db = new Database(path);
    try {
      db.prepare("UPDATE tasks SET digest_version='legacy_unverifiable' WHERE id=?").run(first.taskId);
      db.prepare('UPDATE task_requests SET request_json=NULL WHERE task_id=?').run(first.taskId);
      const observe = (evidence: Parameters<typeof observeAdmittedTask>[4]) =>
        observeAdmittedTask(repos.execution, fence.sessionId, first.taskId, first.attemptId, evidence);
      expect(observe({ kind: 'request', request: frozen })).toEqual({ status: 'legacy_input_unverifiable' });
      expect(observe({ kind: 'canonical', version: 1, taskIdVersion: 'v1', taskId: first.taskId, request: frozen }))
        .toEqual({ status: 'contradiction', reason: 'request_mismatch' });
      expect(observe({ kind: 'legacy_partial', version: 1, taskIdVersion: 'legacy', taskId: first.taskId, request: frozen }))
        .toEqual({ status: 'in_progress', firstAttemptId: first.attemptId });
    } finally { db.close(); }
  });

  it('flags an attempt whose stored owner differs from the admitted session', () => {
    const { repos, x, path } = open();
    const first = claimed(repos, x);
    const db = new Database(path);
    try {
      db.prepare("UPDATE task_attempts SET json=json_set(json, '$.sessionId', 'another') WHERE id=?").run(first.attemptId);
      expect(observeAdmittedTask(repos.execution, fence.sessionId, first.taskId, first.attemptId, { kind: 'request', request: request() }))
        .toMatchObject({ status: 'contradiction', reason: 'attempt_scope_mismatch', firstAttemptId: first.attemptId, error: { code: 'TASK_RESULT_SCOPE_CONFLICT' } });
    } finally { db.close(); }
  });

  it('retains the result reader error when the settlement digest conflicts', () => {
    const { repos, x } = open();
    const first = claimed(repos, x);
    settleDriver(repos, x, first.taskId, utf8Digest('missing text'));
    expect(observeAdmittedTask(repos.execution, fence.sessionId, first.taskId, first.attemptId, { kind: 'request', request: request() }))
      .toMatchObject({ status: 'result_error', firstAttemptId: first.attemptId, error: { code: 'TASK_RESULT_DIGEST_CONFLICT' } });
  });

  it('reads settlement events from the same snapshot as the pinned attempt', () => {
    const { repos, x, path } = open();
    const first = claimed(repos, x);
    textEvents(x, first, ['hello']);
    settleDriver(repos, x, first.taskId, utf8Digest('hello'));
    const db = new Database(path);
    const readState = repos.execution.getTaskExecutionState;
    const state = vi.spyOn(repos.execution, 'getTaskExecutionState').mockImplementationOnce(taskId => {
      const before = readState(taskId);
      db.prepare("DELETE FROM events WHERE attempt_id=? AND type='completed'").run(first.attemptId);
      return before;
    });
    try {
      const observe = () => observeAdmittedTask(repos.execution, fence.sessionId, first.taskId, first.attemptId, { kind: 'request', request: request() });
      expect(observe()).toMatchObject({ status: 'result', result: { output: { text: 'hello' } } });
      expect(state).toHaveBeenCalledTimes(1);
      expect(observe()).toEqual({ status: 'result_blocked', firstAttemptId: first.attemptId, reason: 'legacy_output_unresolved' });
    } finally { state.mockRestore(); db.close(); }
  });
});

describe('readAttemptResult against the real execution ledger', () => {
  it('follows only verified capacity successors for work results and keeps the shared reader pinned to the first attempt', () => {
    const { repos, x, path } = open();
    const first = claimed(repos, x);
    const next = capacityRetry(repos, x, path, first);
    expect(readWorkAttemptResult({ execution: repos.execution }, 'session', first.taskId, first.attemptId)).toEqual({ status: 'pending' });
    expect(readTaskAttemptResult({ execution: repos.execution }, 'session', first.taskId, first.attemptId)).toEqual({ status: 'pending' });
    expect(readAttemptResult({ execution: repos.execution }, 'session', first.taskId, first.attemptId)).toEqual({ status: 'blocked', reason: 'legacy_output_unresolved' });
    const second = x.claimNext(fence)!.attempt!;
    expect(second.attemptId).toBe(next.attemptId);
    textEvents(x, second, ['retried output']);
    settleDriver(repos, x, second.taskId, utf8Digest('retried output'));
    expect(readWorkAttemptResult({ execution: repos.execution }, 'session', first.taskId, first.attemptId)).toMatchObject({ status: 'settled', result: { attemptId: second.attemptId, output: { text: 'retried output' } } });
  });

  it.each(['inputDigest', 'causeAttemptId', 'ordinal', 'side_effect'] as const)('rejects unsafe capacity lineage with changed %s', field => {
    const { repos, x, path } = open();
    const first = claimed(repos, x);
    const next = capacityRetry(repos, x, path, first);
    const sql = new Database(path);
    try {
      if (field === 'side_effect') sql.prepare("UPDATE events SET type='tool_call' WHERE id=?").run(`capacity-error:${first.attemptId}`);
      else sql.prepare(`UPDATE task_attempts SET json=json_set(json, '$.automaticRetry.${field}', ?) WHERE id=?`).run(field === 'ordinal' ? 2 : 'unrelated', next.attemptId);
    } finally { sql.close(); }
    if (field === 'causeAttemptId') {
      expect(readWorkAttemptResult({ execution: repos.execution }, 'session', first.taskId, first.attemptId)).toEqual({ status: 'blocked', reason: 'legacy_output_unresolved' });
    } else expect(thrown(() => readWorkAttemptResult({ execution: repos.execution }, 'session', first.taskId, first.attemptId))).toMatchObject({ code: 'TASK_RESULT_RETRY_CONFLICT' });
  });

  it('follows an audited manual retry after an unknown automatic successor without changing its unknown fact', () => {
    const { repos, x, path } = open();
    const first = claimed(repos, x);
    capacityRetry(repos, x, path, first);
    const second = x.claimNext(fence)!.attempt!;
    x.settleAttempt(af(second), 'unknown-auto', { kind: 'manual', outcome: 'unknown', decision: { decisionId: 'unknown-auto', actor: ownerActor, action: 'confirm_result', evidenceRefs: ['operator'], resourceChecks: [] } });
    const observe = () => observeAdmittedTask(repos.execution, fence.sessionId, first.taskId, first.attemptId, { kind: 'request', request: request() });
    expect(observe()).toEqual({ status: 'result_blocked', firstAttemptId: first.attemptId, reason: 'reconcile_required', resolvedUnknown: true });
    x.retryAttempt(af(current(repos, first.taskId)), { decisionId: 'human-retry', actor: ownerActor, action: 'retry', allowDuplicateEffects: true, resourceChecks: [], evidenceRefs: ['operator'] }, []);
    const third = x.claimNext(fence)!.attempt!;
    expect(observe()).toEqual({ status: 'in_progress', firstAttemptId: first.attemptId });
    textEvents(x, third, ['unrelated replacement']);
    settleDriver(repos, x, third.taskId, utf8Digest('unrelated replacement'));
    expect(readWorkAttemptResult({ execution: repos.execution }, 'session', first.taskId, first.attemptId)).toMatchObject({ status: 'settled', result: { attemptId: third.attemptId, output: { text: 'unrelated replacement' } } });
    expect(readTaskAttemptResult({ execution: repos.execution }, 'session', first.taskId, first.attemptId)).toMatchObject({ status: 'settled', result: { attemptId: third.attemptId, output: { text: 'unrelated replacement' } } });
    expect(repos.execution.getTaskExecution(first.taskId)!.attempts.find(item => item.attemptId === second.attemptId)?.outcome).toBe('unknown');
  });
  it('atomically preserves old events and returns only verified manual output, with audited idempotency', async () => {
    const { repos, x, path } = open();
    const a = claimed(repos, x);
    textEvents(x, a, ['partial old answer']);
    x.appendEvent(af(a), { id: 'hanging-tool', type: 'tool_call', data: { id: 'tool', name: 'restart' } });
    const decision = { decisionId: 'manual', actor: ownerActor, action: 'confirm_result' as const, evidenceRefs: ['transcript:sha256:reviewed'], resourceChecks: [] };
    const evidence = { kind: 'manual' as const, outcome: 'completed' as const, decision };
    const sql = new Database(path);
    sql.exec("CREATE TRIGGER reject_recovery BEFORE INSERT ON events WHEN NEW.type='completed' BEGIN SELECT RAISE(ABORT,'injected'); END;");
    expect(() => x.confirmAttemptRecovery(af(a), 'recovery:manual', evidence, 'verified complete answer')).toThrow('injected');
    expect(repos.execution.getAttemptEvents(a.attemptId).filter(e => (e.data as any).recovery)).toHaveLength(0);
    expect(current(repos, a.taskId).state).toBe('preparing');
    sql.exec('DROP TRIGGER reject_recovery');
    const settled = x.confirmAttemptRecovery(af(a), 'recovery:manual', evidence, 'verified complete answer');
    expect(x.confirmAttemptRecovery(af(a), 'recovery:manual', evidence, 'verified complete answer').replayed).toBe(true);
    expect(() => x.confirmAttemptRecovery(af(a), 'recovery:manual', evidence, 'changed')).toThrow(/EXECUTION_OPERATION_CONFLICT/);
    const events = repos.execution.getAttemptEvents(a.attemptId);
    expect(events.filter(e => e.type === 'tool_call')).toHaveLength(1);
    expect(events.filter(e => (e.data as any).recovery)).toHaveLength(1);
    expect(settled.attempt?.settlement).toMatchObject({ kind: 'manual', verifiedOutput: { digest: utf8Digest('verified complete answer') } });
    expect(readAttemptResult({ execution: repos.execution }, 'session', a.taskId, a.attemptId)).toMatchObject({ status: 'settled', result: { output: { text: 'verified complete answer', digest: utf8Digest('verified complete answer') } } });
    expect((await repos.tasks.listRunSummaries!())[0]?.answerLine).toBe('verified complete answer');
    sql.prepare("UPDATE events SET data=? WHERE id=?").run(JSON.stringify({ role: 'assistant', text: 'tampered' }), events.find(e => (e.data as any).recovery)!.id);
    expect(() => readAttemptResult({ execution: repos.execution }, 'session', a.taskId, a.attemptId)).toThrow(/Verified recovery output/);
    sql.close();
  });

  it('reports pending for preparing and active attempts', () => {
    const { repos, x } = open();
    const preparing = claimed(repos, x);
    expect(readAttemptResult({ execution: repos.execution }, fence.sessionId, preparing.taskId, preparing.attemptId)).toEqual({ status: 'pending' });
    x.markSubmissionPending(af(preparing), { submissionId: 's1', inputDigest: stableHash('turn'), resourceRefs: [], authorizationRefs: [] });
    const active = current(repos, preparing.taskId);
    expect(readAttemptResult({ execution: repos.execution }, fence.sessionId, active.taskId, active.attemptId)).toEqual({ status: 'pending' });
  });

  it('settles completed output with the exact digest and boundary sequence, ignoring user and thinking text', () => {
    const { repos, x } = open();
    const preparing = claimed(repos, x);
    textEvents(x, preparing, ['foo', 'bar']);
    x.appendEvent(af(preparing), { id: 'user-evt', type: 'text', data: { text: 'hello', role: 'user', taskId: preparing.taskId } });
    x.appendEvent(af(preparing), { id: 'think-evt', type: 'thinking', data: { text: 'secret' } });
    const settled = settleDriver(repos, x, preparing.taskId, utf8Digest('foobar'));
    const read = readAttemptResult({ execution: repos.execution }, fence.sessionId, settled.taskId, settled.attemptId);
    expect(read.status).toBe('settled');
    if (read.status !== 'settled') throw new Error('expected settled');
    expect(read.result).toMatchObject({ version: 1, taskId: settled.taskId, attemptId: settled.attemptId, outcome: 'completed' });
    expect(read.result.settlementId).toBe(`settlement:submission:${settled.taskId}:${settled.attemptId}`);
    expect(read.result.output.text).toBe('foobar');
    expect(read.result.output.digest).toBe(utf8Digest('foobar'));
    const boundary = repos.execution.getAttemptEvents(settled.attemptId).filter(event => event.type === 'completed').at(-1)!;
    expect(read.result.throughSequence).toBe(boundary.sequence);
  });

  it('reads all pages beyond 200 events in strict order', () => {
    const { repos, x, path } = open();
    const preparing = claimed(repos, x);
    const output = '字'.repeat(205);
    // 首条走真实 appendEvent，其余 204 条按同一序号规则（会话内 MAX+1）单事务批量写入；被测的分页读取路径不变。
    textEvents(x, preparing, ['字']);
    const sql = new Database(path);
    try {
      const insert = sql.prepare('INSERT INTO events (id,session_id,sequence,type,timestamp,data,task_id,attempt_id) SELECT ?,session_id,sequence+?,type,timestamp,data,task_id,attempt_id FROM events WHERE id=?');
      sql.transaction(() => { for (let index = 1; index < 205; index++) insert.run(`out:${preparing.attemptId}:${index}`, index, `out:${preparing.attemptId}:0`); })();
    } finally { sql.close(); }
    const settled = settleDriver(repos, x, preparing.taskId, utf8Digest(output));
    const read = readAttemptResult({ execution: repos.execution }, fence.sessionId, settled.taskId, settled.attemptId);
    expect(read.status).toBe('settled');
    if (read.status !== 'settled') throw new Error('expected settled');
    expect(read.result.output.text).toBe(output);
    expect(read.result.throughSequence).toBeGreaterThan(200);
  });

  it('blocks a number=1 unknown attempt even when attempt 2 later completes', () => {
    const { repos, x } = open();
    // 手动 confirm_result 到 unknown 后 number=1 永久 blocked，后续 retry 产生 number=2。
    accepted(x, 'unknown-task');
    const claim1 = x.claimNext(fence);
    if (!claim1?.attempt) throw new Error('claimNext failed');
    const unknown = claim1.attempt;
    x.settleAttempt(af(unknown), 'manual-unknown-2', { kind: 'manual', outcome: 'unknown', decision: { decisionId: 'confirm-unknown', actor: ownerActor, action: 'confirm_result', evidenceRefs: ['operator'], resourceChecks: [] } });
    expect(readAttemptResult({ execution: repos.execution }, fence.sessionId, unknown.taskId, unknown.attemptId)).toEqual({ status: 'blocked', reason: 'reconcile_required' });
    const unknownSettled = current(repos, unknown.taskId);
    x.retryAttempt(af(unknownSettled), { decisionId: 'retry-2', actor: ownerActor, action: 'retry', allowDuplicateEffects: true, resourceChecks: [], evidenceRefs: ['operator'] }, []);
    const claim2 = x.claimNext(fence);
    if (!claim2?.attempt) throw new Error('claimNext failed');
    const second = claim2.attempt;
    textEvents(x, second, ['second output']);
    settleDriver(repos, x, second.taskId, utf8Digest('second output'));
    expect(readAttemptResult({ execution: repos.execution }, fence.sessionId, unknown.taskId, unknown.attemptId)).toEqual({ status: 'blocked', reason: 'reconcile_required' });
    expect(repos.execution.getTaskExecution(unknown.taskId)!.task.currentAttemptId).toBe(second.attemptId);
  });

  it('blocks when the authoritative completion boundary is missing', () => {
    const { repos, x, path } = open();
    const preparing = claimed(repos, x);
    textEvents(x, preparing, ['legacy']);
    const settled = settleDriver(repos, x, preparing.taskId, utf8Digest('legacy'));
    const db = new Database(path);
    try { db.prepare('DELETE FROM events WHERE attempt_id=? AND type=?').run(settled.attemptId, 'completed'); }
    finally { db.close(); }
    expect(readAttemptResult({ execution: repos.execution }, fence.sessionId, settled.taskId, settled.attemptId)).toEqual({ status: 'blocked', reason: 'legacy_output_unresolved' });
  });

  it('blocks reconcile_required attempts', () => {
    const { repos, x } = open();
    const preparing = claimed(repos, x);
    x.markSubmissionPending(af(preparing), { submissionId: 'submission:reconcile', inputDigest: stableHash('turn'), resourceRefs: [], authorizationRefs: [] });
    const active = current(repos, preparing.taskId);
    x.markReconcileRequired(af(active), { reasonId: 'reconcile-1', code: 'DRIVER_RESULT_UNKNOWN', evidenceRefs: [] });
    const reconciled = current(repos, preparing.taskId);
    expect(readAttemptResult({ execution: repos.execution }, fence.sessionId, reconciled.taskId, reconciled.attemptId)).toEqual({ status: 'blocked', reason: 'reconcile_required' });
  });

  it('throws on digest conflict, wrong scope, wrong number and missing task', () => {
    const { repos, x } = open();
    const preparing = claimed(repos, x);
    textEvents(x, preparing, ['actual output']);
    const settled = settleDriver(repos, x, preparing.taskId, utf8Digest('different digest'));
    expect(thrown(() => readAttemptResult({ execution: repos.execution }, fence.sessionId, settled.taskId, settled.attemptId))).toMatchObject({ code: 'TASK_RESULT_DIGEST_CONFLICT' });

    const other = claimed(repos, x, 'two');
    expect(thrown(() => readAttemptResult({ execution: repos.execution }, 'other-session', other.taskId, other.attemptId))).toMatchObject({ code: 'TASK_RESULT_SCOPE_CONFLICT' });
    expect(thrown(() => readAttemptResult({ execution: repos.execution }, fence.sessionId, other.taskId, 'attempt_missing'))).toMatchObject({ code: 'TASK_RESULT_ATTEMPT_MISSING' });
    expect(readAttemptResult({ execution: repos.execution }, fence.sessionId, 'task_missing', 'attempt_x')).toEqual({ status: 'blocked', reason: 'admission_conflict' });

    x.settleAttempt(af(other), 'cancel-one', { kind: 'not_submitted', outcome: 'cancelled', reason: 'never submitted' });
    const cancelled = current(repos, other.taskId);
    x.retryAttempt(af(cancelled), { decisionId: 'retry-3', actor: ownerActor, action: 'retry', allowDuplicateEffects: true, resourceChecks: [], evidenceRefs: ['operator'] }, []);
    const second = repos.execution.getTaskExecution(other.taskId)!.attempts.find(a => a.number === 2)!;
    expect(thrown(() => readAttemptResult({ execution: repos.execution }, fence.sessionId, other.taskId, second.attemptId))).toMatchObject({ code: 'TASK_RESULT_ATTEMPT_CONFLICT' });
  });

  it('enforces the 512 KiB output limit without truncating and still requires a real boundary for cancellations', () => {
    const { repos, x } = open();
    const preparing = claimed(repos, x);
    textEvents(x, preparing, ['x'.repeat(512 * 1024 + 1)]);
    const settled = settleDriver(repos, x, preparing.taskId, utf8Digest('x'.repeat(512 * 1024 + 1)));
    expect(thrown(() => readAttemptResult({ execution: repos.execution }, fence.sessionId, settled.taskId, settled.attemptId))).toMatchObject({ code: 'TASK_RESULT_OUTPUT_TOO_LARGE' });

    const cancelledPreparing = claimed(repos, x, 'cancel');
    const done = x.settleAttempt(af(cancelledPreparing), 'cancel:now', { kind: 'not_submitted', outcome: 'cancelled', reason: 'queue cancel' }).attempt!;
    const read = readAttemptResult({ execution: repos.execution }, fence.sessionId, done.taskId, done.attemptId);
    expect(read).toMatchObject({ status: 'settled', result: { outcome: 'cancelled', output: { text: '', digest: utf8Digest('') } } });
  });

  it('handles surrogate pairs across text event boundaries at exactly 524288 bytes and fails on 524289 bytes', () => {
    const { repos, x } = open();
    // 精确 524288 字节：(524288 - 4) ASCII + '\ud83d' + '\ude00' (emoji 代理对: 4 字节)
    const preparing = claimed(repos, x, 'surrogate-exact');
    const exactChunks = ['a'.repeat(512 * 1024 - 4), '\ud83d', '\ude00'];
    textEvents(x, preparing, exactChunks);
    const exactOutput = exactChunks.join('');
    const exactSettled = settleDriver(repos, x, preparing.taskId, utf8Digest(exactOutput));
    const exactRead = readAttemptResult({ execution: repos.execution }, fence.sessionId, exactSettled.taskId, exactSettled.attemptId);
    expect(exactRead.status).toBe('settled');
    if (exactRead.status !== 'settled') throw new Error('expected settled');
    expect(Buffer.byteLength(exactRead.result.output.text, 'utf8')).toBe(512 * 1024);
    expect(exactRead.result.output.digest).toBe(utf8Digest(exactOutput));

    // 超出 1 字节：(524288 - 3) ASCII + '\ud83d' + '\ude00' = 524289 字节
    const overPreparing = claimed(repos, x, 'surrogate-over');
    const overChunks = ['a'.repeat(512 * 1024 - 3), '\ud83d', '\ude00'];
    textEvents(x, overPreparing, overChunks);
    const overOutput = overChunks.join('');
    const overSettled = settleDriver(repos, x, overPreparing.taskId, utf8Digest(overOutput));
    expect(thrown(() => readAttemptResult({ execution: repos.execution }, fence.sessionId, overSettled.taskId, overSettled.attemptId))).toMatchObject({ code: 'TASK_RESULT_OUTPUT_TOO_LARGE' });
  });

  it('rejects corrupted completed events with wrong settlement, wrong outcome or mismatched ownership', () => {
    const { repos, x, path } = open();
    const preparing = claimed(repos, x, 'corrupt-boundary');
    textEvents(x, preparing, ['valid text']);
    const settled = settleDriver(repos, x, preparing.taskId, utf8Digest('valid text'));

    // 1. settlementId 不匹配
    const db = new Database(path);
    try {
      db.prepare("UPDATE events SET settlement_id = 'different-settlement' WHERE attempt_id = ? AND type = 'completed'").run(settled.attemptId);
    } finally { db.close(); }
    expect(thrown(() => readAttemptResult({ execution: repos.execution }, fence.sessionId, settled.taskId, settled.attemptId))).toMatchObject({ code: 'TASK_RESULT_BOUNDARY_CONFLICT' });

    // 2. outcome 不匹配
    const db2 = new Database(path);
    try {
      db2.prepare("UPDATE events SET settlement_id = ?, data = json_set(data, '$.outcome', 'interrupted') WHERE attempt_id = ? AND type = 'completed'").run(settled.settlementId, settled.attemptId);
    } finally { db2.close(); }
    expect(thrown(() => readAttemptResult({ execution: repos.execution }, fence.sessionId, settled.taskId, settled.attemptId))).toMatchObject({ code: 'TASK_RESULT_BOUNDARY_CONFLICT' });

    // 3. 事件归属不匹配（sessionId 错乱）
    const db3 = new Database(path);
    try {
      db3.prepare("UPDATE events SET data = json_set(data, '$.outcome', 'completed') WHERE attempt_id = ? AND type = 'completed'").run(settled.attemptId);
      db3.prepare("UPDATE events SET session_id = 'other-session' WHERE attempt_id = ? AND type = 'completed'").run(settled.attemptId);
    } finally { db3.close(); }
    expect(thrown(() => readAttemptResult({ execution: repos.execution }, fence.sessionId, settled.taskId, settled.attemptId))).toMatchObject({ code: 'TASK_RESULT_EVENT_ORDER' });

    // 4. 事件归属不匹配（taskId 错乱）
    const db4 = new Database(path);
    try {
      db4.prepare("UPDATE events SET session_id = ? WHERE attempt_id = ? AND type = 'completed'").run(fence.sessionId, settled.attemptId);
      db4.prepare("UPDATE events SET task_id = 'other-task' WHERE attempt_id = ? AND type = 'completed'").run(settled.attemptId);
    } finally { db4.close(); }
    expect(thrown(() => readAttemptResult({ execution: repos.execution }, fence.sessionId, settled.taskId, settled.attemptId))).toMatchObject({ code: 'TASK_RESULT_EVENT_ORDER' });
  });
  it('follows an automatic capacity retry after an audited manual retry without counting the manual attempt as an ordinal', () => {
    const { repos, x, path } = open();
    const first = claimed(repos, x);
    x.settleAttempt(af(first), 'unknown-initial', { kind: 'manual', outcome: 'unknown', decision: { decisionId: 'unknown-initial', actor: ownerActor, action: 'confirm_result', evidenceRefs: ['operator'], resourceChecks: [] } });
    x.retryAttempt(af(current(repos, first.taskId)), { decisionId: 'manual-before-capacity', actor: ownerActor, action: 'retry', allowDuplicateEffects: true, resourceChecks: [], evidenceRefs: ['operator'] }, []);
    const second = x.claimNext(fence)!.attempt!;
    const reserved = capacityRetry(repos, x, path, second);
    expect(reserved).toMatchObject({ number: 3, automaticRetry: { ordinal: 1 } });
    const third = x.claimNext(fence)!.attempt!;
    textEvents(x, third, ['manual then automatic output']);
    settleDriver(repos, x, third.taskId, utf8Digest('manual then automatic output'));
    expect(readTaskAttemptResult({ execution: repos.execution }, 'session', first.taskId, first.attemptId))
      .toMatchObject({ status: 'settled', result: { attemptId: third.attemptId, output: { text: 'manual then automatic output' } } });
  });

  it('counts only verified automatic edges in an automatic → manual → automatic chain and still rejects a changed ordinal', () => {
    const { repos, x, path } = open();
    const first = claimed(repos, x);
    capacityRetry(repos, x, path, first);
    const second = x.claimNext(fence)!.attempt!;
    x.settleAttempt(af(second), 'unknown-automatic', { kind: 'manual', outcome: 'unknown', decision: { decisionId: 'unknown-automatic', actor: ownerActor, action: 'confirm_result', evidenceRefs: ['operator'], resourceChecks: [] } });
    x.retryAttempt(af(current(repos, first.taskId)), { decisionId: 'manual-between-automatic', actor: ownerActor, action: 'retry', allowDuplicateEffects: true, resourceChecks: [], evidenceRefs: ['operator'] }, []);
    const third = x.claimNext(fence)!.attempt!;
    const reserved = capacityRetry(repos, x, path, third);
    expect(reserved).toMatchObject({ number: 4, automaticRetry: { ordinal: 2 } });
    const fourth = x.claimNext(fence)!.attempt!;
    textEvents(x, fourth, ['mixed chain output']);
    settleDriver(repos, x, fourth.taskId, utf8Digest('mixed chain output'));
    const read = () => readTaskAttemptResult({ execution: repos.execution }, 'session', first.taskId, first.attemptId);
    expect(read()).toMatchObject({ status: 'settled', result: { attemptId: fourth.attemptId, output: { text: 'mixed chain output' } } });
    const sql = new Database(path);
    try { sql.prepare("UPDATE task_attempts SET json=json_set(json, '$.automaticRetry.ordinal', 3) WHERE id=?").run(fourth.attemptId); }
    finally { sql.close(); }
    expect(thrown(read)).toMatchObject({ code: 'TASK_RESULT_RETRY_CONFLICT' });
  });
});

it.each(['decision', 'input', 'permission', 'attempt', 'run', 'actor'] as const)('rejects corrupted manual successor %s without using currentAttempt', field => {
  const { repos, x, path } = open();
  const first = claimed(repos, x);
  x.settleAttempt(af(first), 'unknown', { kind: 'manual', outcome: 'unknown', decision: { decisionId: 'unknown', actor: ownerActor, action: 'confirm_result', resourceChecks: [], evidenceRefs: ['review'] } });
  x.retryAttempt(af(current(repos, first.taskId)), { decisionId: 'manual-next', actor: ownerActor, action: 'retry', allowDuplicateEffects: true, resourceChecks: [], evidenceRefs: ['confirmed-risk'] }, []);
  const next = x.claimNext(fence)!.attempt!;
  textEvents(x, next, ['verified successor']); settleDriver(repos, x, next.taskId, utf8Digest('verified successor'));
  const read = () => readTaskAttemptResult({ execution: repos.execution }, 'session', first.taskId, first.attemptId);
  expect(read()).toMatchObject({ status: 'settled', result: { attemptId: next.attemptId } });
  const sql = new Database(path);
  try {
    if (field === 'decision') sql.prepare('DELETE FROM recovery_decisions WHERE id=?').run('manual-next');
    else if (field === 'input') sql.prepare("UPDATE task_attempts SET json=json_set(json,'$.manualRetry.inputDigest','wrong') WHERE id=?").run(next.attemptId);
    else if (field === 'permission') sql.prepare("UPDATE recovery_decisions SET json=json_set(json,'$.evidence.allowDuplicateEffects',json('false')) WHERE id=?").run('manual-next');
    else if (field === 'attempt') sql.prepare("UPDATE recovery_decisions SET json=json_set(json,'$.attemptId','unrelated') WHERE id=?").run('manual-next');
    else if (field === 'run') sql.prepare("UPDATE recovery_decisions SET json=json_set(json,'$.runId','unrelated') WHERE id=?").run('manual-next');
    else sql.prepare("UPDATE recovery_decisions SET json=json_set(json,'$.evidence.actor',json(?)) WHERE id=?").run(JSON.stringify({ kind: 'channel', id: 'outsider', appId: 'other' }), 'manual-next');
  } finally { sql.close(); }
  expect(thrown(read)).toMatchObject({ code: 'TASK_RESULT_RETRY_CONFLICT' });
  expect(readAttemptResult({ execution: repos.execution }, 'session', first.taskId, first.attemptId)).toEqual({ status: 'blocked', reason: 'reconcile_required' });
});
