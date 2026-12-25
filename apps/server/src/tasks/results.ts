import { createHash } from 'node:crypto';
import { RuntimeError, canonicalExecutionJson, attemptResultV1Schema, type AgentEvent, type AttemptResultV1, type ExecutionRepository, type TaskAttempt, type TaskAdmissionV1, type TaskRequestV1, type TaskStatus } from '@dutydeck/shared';

export const TASK_RESULT_OUTPUT_BYTES = 512 * 1024;
const EVENT_PAGE_LIMIT = 200;

export type PendingAttemptResult = { status: 'pending' };
export type BlockedAttemptResult = { status: 'blocked'; reason: 'reconcile_required' | 'legacy_output_unresolved' | 'admission_conflict' };
export type SettledAttemptResult = { status: 'settled'; result: AttemptResultV1 };
export type AttemptResultRead = PendingAttemptResult | BlockedAttemptResult | SettledAttemptResult;

export interface AttemptResultRepositories {
  execution: Pick<ExecutionRepository, 'getTaskExecution' | 'getAttemptEvents'> & Partial<Pick<ExecutionRepository, 'getTaskExecutionState'>>;
}

function fail(code: string, message: string): never { throw new RuntimeError(code, message, 409); }

/**
 * 唯一固定 Attempt 结果读取：只认 number=1 Attempt 与其权威结算事件，
 * 不看 Task.status 或 Session 高水位。同步读取，越界/坏记录/超限/摘要冲突抛 RuntimeError。
 */
export function readAttemptResult(repositories: AttemptResultRepositories, sessionId: string, taskId: string, attemptId: string): AttemptResultRead {
  return readResult(repositories, sessionId, taskId, attemptId);
}

type RetryEvidence = Pick<ExecutionRepository, 'getAcceptedTask'> & Partial<Pick<ExecutionRepository, 'getRecoveryDecision'>>;
export type TaskResultRepositories = AttemptResultRepositories & { execution: RetryEvidence };

/** The admission stays pinned to its first attempt; verified automatic capacity or explicitly audited manual successors supply its result. */
export function readTaskAttemptResult(repositories: TaskResultRepositories, sessionId: string, taskId: string, attemptId: string): AttemptResultRead {
  return readResult(repositories, sessionId, taskId, attemptId, repositories.execution);
}

export function readWorkAttemptResult(repositories: TaskResultRepositories, sessionId: string, taskId: string, attemptId: string): AttemptResultRead {
  return readTaskAttemptResult(repositories, sessionId, taskId, attemptId);
}

/** Verified result ownership for explicit-final lookups; output validation remains in the result reader. */
export function resolveTaskResultAttemptId(repositories: TaskResultRepositories, sessionId: string, taskId: string, attemptId: string): string | undefined {
  return resolveResultAttempt(repositories.execution, taskState(repositories.execution, taskId), sessionId, taskId, attemptId, repositories.execution)?.attemptId;
}

function taskState(execution: AttemptResultRepositories['execution'], taskId: string) {
  return execution.getTaskExecutionState ? execution.getTaskExecutionState(taskId) : execution.getTaskExecution(taskId);
}

function resolveResultAttempt(execution: AttemptResultRepositories['execution'], projection: ReturnType<typeof taskState>,
  sessionId: string, taskId: string, attemptId: string, retryInput?: RetryEvidence): TaskAttempt | undefined {
  if (!projection) return undefined;
  if (projection.task.sessionId !== sessionId) fail('TASK_RESULT_SCOPE_CONFLICT', `Task ${taskId} does not belong to session ${sessionId}`);
  let attempt = projection.attempts.find(item => item.attemptId === attemptId);
  if (!attempt) fail('TASK_RESULT_ATTEMPT_MISSING', `Attempt ${attemptId} is not recorded for task ${taskId}`);
  if (attempt.taskId !== taskId || attempt.sessionId !== sessionId) fail('TASK_RESULT_SCOPE_CONFLICT', 'Attempt identity does not match the fixed task and session');
  if (attempt.number !== 1) fail('TASK_RESULT_ATTEMPT_CONFLICT', 'Only the number=1 attempt is a valid source result');
  let automaticOrdinal = 0;
  while (retryInput) {
    const successors = projection.attempts.filter(item => item.automaticRetry?.causeAttemptId === attempt!.attemptId || item.manualRetry?.causeAttemptId === attempt!.attemptId);
    if (!successors.length) break;
    const next = successors[0]!;
    const accepted = retryInput.getAcceptedTask(taskId);
    if (next.manualRetry) {
      const retry = next.manualRetry;
      const audit = retryInput.getRecoveryDecision?.(retry.decisionId);
      const decision = audit?.decision;
      if (successors.length !== 1 || next.automaticRetry || next.taskId !== taskId || next.sessionId !== sessionId
        || next.runId !== attempt.runId || next.number !== attempt.number + 1 || attempt.state !== 'settled'
        || !['unknown', 'failed', 'interrupted', 'cancelled'].includes(attempt.outcome ?? '')
        || accepted?.input?.version !== 2 || retry.inputDigest !== accepted.input.digest || !accepted.request
        || accepted.request.actor.kind === 'unspecified' || audit?.sessionId !== sessionId || audit.runId !== attempt.runId
        || audit.attemptId !== attempt.attemptId || decision?.decisionId !== retry.decisionId
        || decision.action !== 'retry' || decision.allowDuplicateEffects !== true || !decision.evidenceRefs.length
        || decision.actor.kind === 'unspecified'
        || decision.actor.kind !== 'installation_owner' && canonicalExecutionJson(decision.actor) !== canonicalExecutionJson(accepted.request.actor)) {
        fail('TASK_RESULT_RETRY_CONFLICT', 'Manual retry does not preserve the audited decision and frozen task input');
      }
      attempt = next;
      continue;
    }
    const retry = next.automaticRetry!;
    if (successors.length !== 1 || next.taskId !== taskId || next.sessionId !== sessionId || next.runId !== attempt.runId
      || next.number !== attempt.number + 1 || retry.reason !== 'codex_capacity' || retry.ordinal !== automaticOrdinal + 1 || retry.ordinal > 2
      || accepted?.input?.version !== 2 || accepted.input.digest !== retry.inputDigest || !accepted.request || accepted.request.actor.kind === 'unspecified'
      || attempt.state !== 'settled' || !attempt.settlementId || attempt.outcome !== 'failed' || attempt.submissionState === 'not_submitted' || attempt.settlement?.kind !== 'driver_result'
      || attempt.settlement.outcome !== 'failed' || attempt.settlement.complete !== true || attempt.settlement.submissionId !== attempt.submission?.submissionId
      || !safeCapacityFailure(execution, attempt)) fail('TASK_RESULT_RETRY_CONFLICT', 'Automatic retry does not preserve the verified task input and capacity-failure lineage');
    automaticOrdinal = retry.ordinal;
    attempt = next;
  }

  return attempt;
}

function readResult(repositories: AttemptResultRepositories, sessionId: string, taskId: string, attemptId: string, retryInput?: RetryEvidence): AttemptResultRead {
  const execution = repositories.execution;
  return readResolvedResult(execution, taskId, resolveResultAttempt(execution, taskState(execution, taskId), sessionId, taskId, attemptId, retryInput));
}

function readResolvedResult(execution: AttemptResultRepositories['execution'], taskId: string, attempt: TaskAttempt | undefined): AttemptResultRead {
  if (!attempt) return { status: 'blocked', reason: 'admission_conflict' };

  if (attempt.state === 'preparing' || attempt.state === 'active' || attempt.state === 'suspended') return { status: 'pending' };
  if (attempt.state === 'reconcile_required') return { status: 'blocked', reason: 'reconcile_required' };
  if (attempt.state === 'legacy_unresolved') return { status: 'blocked', reason: 'legacy_output_unresolved' };

  if (!attempt.settlementId || !attempt.outcome || attempt.outcome === 'unknown') return { status: 'blocked', reason: 'reconcile_required' };

  const throughSequence = findSettlementBoundary(execution, attempt);
  if (throughSequence === undefined) return { status: 'blocked', reason: 'legacy_output_unresolved' };

  const output = collectOutput(execution, attempt, throughSequence);
  const settlement = attempt.settlement;
  if (settlement?.kind === 'driver_result' && settlement.outputDigest !== output.digest) {
    fail('TASK_RESULT_DIGEST_CONFLICT', `Generated output digest ${output.digest} does not match settlement ${settlement.outputDigest}`);
  }
  const result = attemptResultV1Schema.parse({
    version: 1, taskId, attemptId: attempt.attemptId, settlementId: attempt.settlementId, throughSequence, outcome: attempt.outcome, output
  });
  return { status: 'settled', result };
}

type AdmissionEvidence = TaskAdmissionV1
  | { kind: 'work_attempt'; taskId?: string }
  | { kind: 'request'; request: TaskRequestV1 };

type AdmissionContradiction = 'task_id_changed' | 'task_missing' | 'session_mismatch'
  | 'acceptance_missing' | 'acceptance_session_mismatch' | 'request_mismatch' | 'first_attempt_changed';

type AdmittedTaskObservation =
  | { status: 'not_claimed' }
  | { status: 'legacy_input_unverifiable' }
  | { status: 'cancelled_before_claim'; taskStatus: 'cancelled' | 'failed' | 'interrupted' }
  | { status: 'contradiction'; reason: AdmissionContradiction }
  | { status: 'contradiction'; reason: 'attempt_scope_mismatch'; firstAttemptId: string; error: RuntimeError }
  | { status: 'contradiction'; reason: 'missing_first_attempt'; taskStatus: TaskStatus }
  | { status: 'in_progress'; firstAttemptId: string }
  | { status: 'result'; firstAttemptId: string; result: AttemptResultV1 }
  | { status: 'result_blocked'; firstAttemptId: string; reason: BlockedAttemptResult['reason']; resolvedUnknown?: true }
  | { status: 'result_error'; firstAttemptId: string; error: unknown };

/** Observe the frozen admission and its verified result in the same ledger snapshot. */
export function observeAdmittedTask(execution: TaskResultRepositories['execution'] & Pick<ExecutionRepository, 'getTaskExecutionState' | 'readTransaction'>,
  sessionId: string, taskId: string, firstAttemptId: string | undefined, evidence: AdmissionEvidence): AdmittedTaskObservation {
  return execution.readTransaction((): AdmittedTaskObservation => {
    if (evidence.kind !== 'request' && evidence.taskId !== taskId) return { status: 'contradiction', reason: 'task_id_changed' };
    const state = execution.getTaskExecutionState(taskId);
    if (!state) return { status: 'contradiction', reason: 'task_missing' };
    if (state.task.sessionId !== sessionId) return { status: 'contradiction', reason: 'session_mismatch' };
    const taskStatus = state.task.status;
    const needsInput = evidence.kind !== 'request' && (taskStatus === 'queued' || taskStatus === 'running');
    // Work items have already checked the admitted request at dispatch. A group request
    // is itself the frozen credential, including for historical inputs without V2 options.
    const accepted = needsInput || evidence.kind !== 'work_attempt' ? execution.getAcceptedTask(taskId) : undefined;
    if (evidence.kind !== 'work_attempt') {
      if (!accepted) return { status: 'contradiction', reason: 'acceptance_missing' };
      if (accepted.task.sessionId !== sessionId) return { status: 'contradiction', reason: 'acceptance_session_mismatch' };
      if (evidence.kind === 'request' && !accepted.request) return { status: 'legacy_input_unverifiable' };
      const compareRequest = evidence.kind !== 'legacy_partial' || (accepted.request && evidence.request);
      if (compareRequest && (!accepted.request || canonicalExecutionJson(accepted.request) !== canonicalExecutionJson(evidence.request))) {
        return { status: 'contradiction', reason: 'request_mismatch' };
      }
    }
    if (needsInput && accepted?.input?.version !== 2) return { status: 'legacy_input_unverifiable' };
    const first = state.attempts.find(attempt => attempt.number === 1);
    if (!first) {
      if (!firstAttemptId && !state.task.currentAttemptId && state.attempts.length === 0) {
        if (taskStatus === 'queued') return { status: 'not_claimed' };
        if (taskStatus === 'cancelled' || taskStatus === 'failed' || taskStatus === 'interrupted') return { status: 'cancelled_before_claim', taskStatus };
      }
      return { status: 'contradiction', reason: 'missing_first_attempt', taskStatus };
    }
    if (firstAttemptId && firstAttemptId !== first.attemptId) return { status: 'contradiction', reason: 'first_attempt_changed' };
    const pinned = first.attemptId;
    try {
      const attempt = resolveResultAttempt(execution, state, sessionId, taskId, pinned, execution);
      // 只认从原始执行核对到的最后一次尝试。已结案仍没有可交付的结果，但不再等人处理。
      if (attempt?.state === 'settled' && attempt.outcome === 'unknown' && attempt.settlementId && attempt.attemptId === state.task.currentAttemptId) {
        return { status: 'result_blocked', firstAttemptId: pinned, reason: 'reconcile_required', resolvedUnknown: true };
      }
      const read = readResolvedResult(execution, taskId, attempt);
      if (read.status === 'pending') return { status: 'in_progress', firstAttemptId: pinned };
      if (read.status === 'blocked') return { status: 'result_blocked', firstAttemptId: pinned, reason: read.reason };
      return { status: 'result', firstAttemptId: pinned, result: read.result };
    } catch (error) {
      if (error instanceof RuntimeError && error.code === 'TASK_RESULT_SCOPE_CONFLICT') {
        return { status: 'contradiction', reason: 'attempt_scope_mismatch', firstAttemptId: pinned, error };
      }
      return { status: 'result_error', firstAttemptId: pinned, error };
    }
  });
}

/** Best-effort final task text, including verified automatic retries; invalid or unavailable results have no output. */
export function readTaskOutput(repositories: TaskResultRepositories, sessionId: string, taskId: string): string | undefined {
  try {
    const execution = repositories.execution;
    const first = taskState(execution, taskId)?.attempts.find(attempt => attempt.number === 1);
    if (!first) return undefined;
    const read = readTaskAttemptResult(repositories, sessionId, taskId, first.attemptId);
    return read.status === 'settled' ? read.result.output.text : undefined;
  } catch { return undefined; }
}

function owned(event: AgentEvent, attempt: TaskAttempt, cursor: { sequence: number }) {
  if (event.sequence <= cursor.sequence || event.sessionId !== attempt.sessionId || event.taskId !== attempt.taskId || event.attemptId !== attempt.attemptId) {
    fail('TASK_RESULT_EVENT_ORDER', `Event ${event.sequence} breaks the strictly ordered attempt ownership boundary`);
  }
  cursor.sequence = event.sequence;
}

function safeCapacityFailure(execution: AttemptResultRepositories['execution'], attempt: TaskAttempt): boolean {
  const cursor = { sequence: 0 };
  let errors = 0;
  for (;;) {
    const page = execution.getAttemptEvents(attempt.attemptId, { afterSequence: cursor.sequence, direction: 'forward', limit: EVENT_PAGE_LIMIT });
    for (const event of page) {
      owned(event, attempt, cursor);
      if (event.type === 'tool_call' || event.type === 'permission_request') return false;
      if (event.type === 'error') {
        const data = event.data as Record<string, unknown>;
        if (data.code !== 'codex_capacity' || data.nativeSource !== 'codex' || data.capacityReason !== 'selected_model_capacity' || data.nativeTerminal !== true || typeof data.nativeTurnId !== 'string') return false;
        errors++;
      }
    }
    if (page.length < EVENT_PAGE_LIMIT) return errors > 0;
  }
}

/** 定位同 attemptId+settlementId 的权威 completed 事件；缺边界是历史未决，不是错误。 */
function findSettlementBoundary(execution: AttemptResultRepositories['execution'], attempt: TaskAttempt): number | undefined {
  const cursor = { sequence: 0 };
  for (;;) {
    const page = execution.getAttemptEvents(attempt.attemptId, { afterSequence: cursor.sequence, direction: 'forward', limit: EVENT_PAGE_LIMIT });
    for (const event of page) {
      owned(event, attempt, cursor);
      if (event.type === 'completed') {
        if (event.settlementId !== attempt.settlementId) fail('TASK_RESULT_BOUNDARY_CONFLICT', `Completion event belongs to settlement ${event.settlementId ?? ''}, expected ${attempt.settlementId}`);
        const outcome = (event.data as { outcome?: unknown }).outcome;
        if (outcome !== attempt.outcome) fail('TASK_RESULT_BOUNDARY_CONFLICT', 'Completion event outcome does not match the settled attempt');
        return event.sequence;
      }
    }
    if (page.length < EVENT_PAGE_LIMIT) return undefined;
  }
}

function collectOutput(execution: AttemptResultRepositories['execution'], attempt: TaskAttempt, throughSequence: number): { text: string; digest: string } {
  const verified = attempt.settlement?.kind === 'manual' && attempt.settlement.outcome === 'completed' ? attempt.settlement.verifiedOutput : undefined;
  let verifiedFound = false;
  const chunks: string[] = [];
  let bytes = 0;
  let afterSequence = 0;
  let pendingHighSurrogate = '';
  const cursor = { sequence: 0 };
  for (;;) {
    const page = execution.getAttemptEvents(attempt.attemptId, { afterSequence, beforeSequence: throughSequence + 1, direction: 'forward', limit: EVENT_PAGE_LIMIT });
    for (const event of page) {
      owned(event, attempt, cursor);
      if (event.sequence > throughSequence) fail('TASK_RESULT_EVENT_ORDER', 'Event page crossed the settlement boundary');
      if (verified && event.id === verified.eventId) {
        if (event.type !== 'text' || event.settlementId !== attempt.settlementId || (event.data as { role?: unknown }).role !== 'assistant' || typeof (event.data as { text?: unknown }).text !== 'string') fail('TASK_RESULT_DIGEST_CONFLICT', 'Verified recovery output ownership does not match its settlement');
        verifiedFound = true;
      }
      if (event.type === 'text' && (!verified || event.id === verified.eventId)) {
        const data = event.data as { role?: unknown; text?: unknown };
        if (data.role !== 'user' && typeof data.text === 'string') {
          chunks.push(data.text);
          let textToMeasure = pendingHighSurrogate + data.text;
          pendingHighSurrogate = '';
          if (textToMeasure.length > 0) {
            const lastCode = textToMeasure.charCodeAt(textToMeasure.length - 1);
            if (lastCode >= 0xD800 && lastCode <= 0xDBFF) {
              pendingHighSurrogate = textToMeasure.slice(-1);
              textToMeasure = textToMeasure.slice(0, -1);
            }
          }
          if (textToMeasure.length > 0) {
            bytes += Buffer.byteLength(textToMeasure, 'utf8');
            if (bytes > TASK_RESULT_OUTPUT_BYTES) fail('TASK_RESULT_OUTPUT_TOO_LARGE', `Generated result exceeds ${TASK_RESULT_OUTPUT_BYTES} bytes`);
          }
        }
      }
      afterSequence = event.sequence;
    }
    if (page.length < EVENT_PAGE_LIMIT) break;
  }
  if (cursor.sequence < throughSequence) fail('TASK_RESULT_BOUNDARY_CONFLICT', 'Settlement boundary is missing from the attempt event pages');
  if (pendingHighSurrogate.length > 0) {
    bytes += Buffer.byteLength(pendingHighSurrogate, 'utf8');
    if (bytes > TASK_RESULT_OUTPUT_BYTES) fail('TASK_RESULT_OUTPUT_TOO_LARGE', `Generated result exceeds ${TASK_RESULT_OUTPUT_BYTES} bytes`);
  }
  const text = chunks.join('');
  const finalBytes = Buffer.byteLength(text, 'utf8');
  if (finalBytes > TASK_RESULT_OUTPUT_BYTES) {
    fail('TASK_RESULT_OUTPUT_TOO_LARGE', `Generated result exceeds ${TASK_RESULT_OUTPUT_BYTES} bytes`);
  }
  const digest = createHash('sha256').update(text, 'utf8').digest('hex');
  if (verified && (!verifiedFound || digest !== verified.digest)) fail('TASK_RESULT_DIGEST_CONFLICT', 'Verified recovery output is missing or its digest changed');
  return { text, digest };
}
