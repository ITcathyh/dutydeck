import {
  isTerminalTaskStatus, runtimeStateKeys, taskExecutionSchemas, now as timestamp,
  type AcceptedTaskInput, type DriverResource, type ExecutionBlocker, type ExecutionTask, type ExecutionUpgradeCounts, type ExecutionUpgradeSnapshot,
  type LegacyRetirementCandidate, type LegacyRetirementReceipt, type LegacyRetirementResult, type Session, type SessionFence, type TaskAttempt
} from '@dutydeck/shared';
import { assertConfigWrite } from '../config-write.js';
import { LEGACY_RETIREMENT_NOTICE } from '../helpers.js';
import type { createExecutionBlockers } from './blockers.js';
import type { ExecutionRepositoryContext } from './context.js';
import { fail, hash, json, legacyResourceId, parse, receiptEvidenceValid, same, stable } from './helpers.js';

type ExecutionBlockers = ReturnType<typeof createExecutionBlockers>;
interface LegacyUpgradeDependencies extends Pick<ExecutionBlockers, 'resources' | 'resourceSafe' | 'externalBlockers' | 'blockers' | 'readRetirementReceipt'> {
  checkSession(f: SessionFence): Session;
  saveTask(t: ExecutionTask): unknown;
  saveAttempt(a: TaskAttempt): unknown;
  saveResource(r: DriverResource): unknown;
}

/** Offline conversion of legacy execution records and retirement of migrated legacy sessions. */
export function createLegacyUpgrade(ctx: ExecutionRepositoryContext, deps: LegacyUpgradeDependencies) {
  const { db, control, cached, authority, requireLedger, session, task, attempt } = ctx;
  const { resources, resourceSafe, externalBlockers, blockers, readRetirementReceipt, checkSession, saveTask, saveAttempt, saveResource } = deps;

  const readUpgradeCounts = (): ExecutionUpgradeCounts => {
    const tasksCount = (cached('SELECT COUNT(*) AS c FROM tasks').get() as { c: number }).c;
    const attemptsCount = (cached('SELECT COUNT(*) AS c FROM task_attempts').get() as { c: number }).c;
    const resourcesCount = (cached('SELECT COUNT(*) AS c FROM driver_resources').get() as { c: number }).c;
    const hasAccessTable = Boolean(cached("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='dutydeck_access'").get());
    const registeredAccess = hasAccessTable
      ? (cached('SELECT COUNT(*) AS c FROM dutydeck_access').get() as { c: number }).c
      : 0;
    return { tasks: tasksCount, attempts: attemptsCount, resources: resourcesCount, registeredAccess };
  };
  const retirementSnapshotDigest = (sessionId: string): string => {
    const rows = (sql: string, ...params: unknown[]) => db.prepare(sql).all(...params);
    return hash(stable({
      session: cached('SELECT * FROM sessions WHERE id=?').get(sessionId),
      tasks: rows('SELECT * FROM tasks WHERE session_id=? ORDER BY created_at,rowid', sessionId),
      requests: rows('SELECT * FROM task_requests WHERE session_id=? ORDER BY task_id', sessionId),
      attempts: rows('SELECT * FROM task_attempts WHERE session_id=? ORDER BY number,id', sessionId),
      queueActions: rows('SELECT * FROM task_queue_actions WHERE session_id=? ORDER BY id', sessionId),
      resources: rows('SELECT * FROM driver_resources WHERE session_id=? ORDER BY rowid', sessionId),
      decisions: rows('SELECT * FROM recovery_decisions WHERE session_id=? ORDER BY id', sessionId),
      events: rows('SELECT * FROM events WHERE session_id=? ORDER BY sequence,id', sessionId),
      toolCalls: rows('SELECT * FROM tool_calls WHERE session_id=? ORDER BY id', sessionId),
      permissions: rows('SELECT * FROM permission_requests WHERE session_id=? ORDER BY id', sessionId),
      errors: rows('SELECT * FROM errors WHERE session_id=? ORDER BY id', sessionId),
      channelMappings: rows('SELECT * FROM channel_mappings WHERE session_id=? ORDER BY id', sessionId),
      runtimeConfigs: rows("SELECT key,value FROM configs WHERE key IN (?,?,?,?,?,?,?) OR substr(key,1,length(?))=? OR key LIKE ? ESCAPE '\\' ORDER BY key",
        runtimeStateKeys.driverStopBlock.key(sessionId), runtimeStateKeys.workspace.key(sessionId), runtimeStateKeys.driverConfiguration.key(sessionId),
        runtimeStateKeys.nativeContext.key(sessionId), runtimeStateKeys.nativeContext.revisionKey(sessionId), `lark.run-context.${sessionId}`,
        runtimeStateKeys.legacyRetirement.key(sessionId), runtimeStateKeys.verification.sessionPrefix(sessionId), runtimeStateKeys.verification.sessionPrefix(sessionId),
        `lark.context.%.${sessionId.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}`)
    }));
  };
  const legacyRetirementBlockers = (s: Session): ExecutionBlocker[] => {
    const result: ExecutionBlocker[] = [];
    if (!['idle', 'interrupted', 'completed', 'failed', 'stopped'].includes(s.state)) {
      result.push({ sessionId: s.id, code: 'LEGACY_RETIREMENT_SESSION_ACTIVE', detail: s.state });
    }
    const expectedResourceId = legacyResourceId(s.id);
    const sessionResources = resources(s.id);
    const legacyResource = sessionResources.find(item => item.resourceId === expectedResourceId);
    if (!legacyResource || legacyResource.kind !== 'legacy' || legacyResource.stage !== 'unknown'
      || legacyResource.controller.instanceId !== 'legacy_unverified' || legacyResource.controller.generation !== 0) {
      result.push({ sessionId: s.id, code: 'LEGACY_RETIREMENT_NOT_MIGRATED' });
    }
    if (sessionResources.some(item => item.resourceId !== expectedResourceId && !resourceSafe(item))) {
      result.push({ sessionId: s.id, code: 'LEGACY_RETIREMENT_OTHER_RESOURCE_UNSAFE' });
    }
    const nonterminal = cached("SELECT id FROM tasks WHERE session_id=? AND status NOT IN ('completed','failed','interrupted','cancelled') ORDER BY id").all(s.id) as Array<{ id: string }>;
    result.push(...nonterminal.map(item => ({ sessionId: s.id, taskId: item.id, code: 'LEGACY_RETIREMENT_TASK_ACTIVE' })));
    const unsettled = cached("SELECT task_id FROM task_attempts WHERE session_id=? AND state!='settled' ORDER BY id").all(s.id) as Array<{ task_id: string }>;
    result.push(...unsettled.map(item => ({ sessionId: s.id, taskId: item.task_id, code: 'LEGACY_RETIREMENT_ATTEMPT_UNSETTLED' })));
    if (cached("SELECT 1 FROM task_queue_actions WHERE session_id=? AND state='pending' LIMIT 1").get(s.id)) {
      result.push({ sessionId: s.id, code: 'LEGACY_RETIREMENT_QUEUE_ACTION_PENDING' });
    }
    result.push(...externalBlockers(s.id));
    return result;
  };
  const listLegacyRetirementCandidates = (): LegacyRetirementCandidate[] => {
    control.assertMaintenance(db);
    requireLedger();
    const entity = (cached('SELECT entity FROM dutydeck_control WHERE id=1').get() as { entity: string }).entity;
    const rows = cached("SELECT id FROM sessions WHERE EXISTS (SELECT 1 FROM driver_resources WHERE session_id=sessions.id AND id LIKE 'legacy_resource_%') ORDER BY id").all() as Array<{ id: string }>;
    return rows.map(row => {
      const s = session(row.id);
      let receipt: LegacyRetirementReceipt | undefined;
      const candidateBlockers: ExecutionBlocker[] = [];
      try { receipt = readRetirementReceipt(s.id); }
      catch (error) {
        candidateBlockers.push({ sessionId: s.id, code: 'LEGACY_RETIREMENT_RECEIPT_INVALID', detail: error instanceof Error ? error.message : String(error) });
      }
      if (!receipt) {
        try { candidateBlockers.push(...legacyRetirementBlockers(s)); }
        catch (error) {
          candidateBlockers.push({ sessionId: s.id, code: 'LEGACY_RETIREMENT_METADATA_INVALID', detail: error instanceof Error ? error.message : String(error) });
        }
      }
      return {
        sessionId: s.id, runId: s.runId, databaseEntity: entity,
        snapshotDigest: receipt?.snapshotDigest ?? retirementSnapshotDigest(s.id),
        agentId: s.agentId, cwd: s.cwd, ...(s.protocol ? { protocol: s.protocol } : {}),
        state: s.state, ...(s.archivedAt ? { archivedAt: s.archivedAt } : {}),
        ...(receipt ? { receipt } : {}), blockers: receipt ? [] : candidateBlockers
      };
    });
  };
  const retireLegacySession = (rawReceipt: LegacyRetirementReceipt): LegacyRetirementResult => {
    const receipt = parse(taskExecutionSchemas.legacyRetirementReceiptSchema, rawReceipt);
    const { receiptId, ...receiptContent } = receipt;
    if (receiptId !== `legacy_retirement_${hash(stable(receiptContent))}`) fail('LEGACY_RETIREMENT_RECEIPT_INVALID');
    return db.transaction((): LegacyRetirementResult => {
        control.assertMaintenance(db);
        requireLedger();
        const existing = readRetirementReceipt(receipt.sessionId);
        if (existing) {
          if (!same(existing, receipt)) fail('LEGACY_RETIREMENT_RECEIPT_CONFLICT');
          const retired = session(receipt.sessionId);
          const currentEntity = (cached('SELECT entity FROM dutydeck_control WHERE id=1').get() as { entity: string }).entity;
          if (retired.runId !== receipt.runId || retired.state !== 'stopped' || retired.archivedAt !== receipt.archivedAt
            || !retired.error?.includes(LEGACY_RETIREMENT_NOTICE) || receipt.databaseEntity !== currentEntity) fail('LEGACY_RETIREMENT_FINAL_STATE_CONFLICT');
          return { session: retired, receipt: existing, replayed: true };
        }
        const s = checkSession(receipt);
        const entity = (cached('SELECT entity FROM dutydeck_control WHERE id=1').get() as { entity: string }).entity;
        if (receipt.databaseEntity !== entity) fail('LEGACY_RETIREMENT_DATABASE_CONFLICT');
        if (s.protocol !== receipt.protocol) fail('LEGACY_RETIREMENT_PROTOCOL_CONFLICT');
        const retirementBlockers = legacyRetirementBlockers(s);
        if (retirementBlockers.length) fail('LEGACY_RETIREMENT_BLOCKED', json(retirementBlockers));
        if (retirementSnapshotDigest(s.id) !== receipt.snapshotDigest) fail('LEGACY_RETIREMENT_SNAPSHOT_CONFLICT');
        if (receipt.archivedAt !== (s.archivedAt ?? receipt.verifiedAt)) fail('LEGACY_RETIREMENT_ARCHIVE_CONFLICT');
        if (!receiptEvidenceValid(receipt, s.id)) fail('LEGACY_RETIREMENT_EVIDENCE_CONFLICT');
        const error = s.error?.includes(LEGACY_RETIREMENT_NOTICE) ? s.error : [s.error, LEGACY_RETIREMENT_NOTICE].filter(Boolean).join('\n\n');
        const updated = cached("UPDATE sessions SET state='stopped',archived_at=?,error=?,updated_at=? WHERE id=? AND run_id=? AND archived_at IS ?")
          .run(receipt.archivedAt, error, receipt.verifiedAt, s.id, s.runId, s.archivedAt ?? null);
        if (updated.changes !== 1) fail('LEGACY_RETIREMENT_SNAPSHOT_CONFLICT');
        const key = runtimeStateKeys.legacyRetirement.key(s.id), value = stable(receipt);
        assertConfigWrite(db, key, value);
        cached('INSERT INTO configs (key,value) VALUES (?,?)').run(key, value);
        return { session: session(s.id), receipt, replayed: false };
      }).immediate();
  };
  const beginLegacyRetirement = () => {
    control.beginUpgrade();
    let closed = false;
    const open = () => { if (closed) fail('DATABASE_MAINTENANCE_REQUIRED'); };
    return {
      listCandidates() { open(); return listLegacyRetirementCandidates(); },
      retireSession(receipt: LegacyRetirementReceipt) { open(); return retireLegacySession(receipt); },
      close() { if (!closed) { closed = true; control.finishUpgrade(); } }
    };
  };
  const collectAllBlockers = (): ExecutionBlocker[] => {
    const allSessions = cached('SELECT id FROM sessions ORDER BY id').all() as Array<{ id: string }>;
    const result: ExecutionBlocker[] = [];
    for (const row of allSessions) {
      result.push(...blockers(row.id));
    }
    return result;
  };
  const legacySummary = () => {
    const sessionIds = db.prepare("SELECT DISTINCT session_id FROM driver_resources WHERE json_extract(json,'$.kind')='legacy' AND json_extract(json,'$.stage')='unknown'").pluck().all() as string[];
    let retiredSessions = 0;
    for (const sessionId of sessionIds) {
      let receipt: LegacyRetirementReceipt | undefined;
      try { receipt = readRetirementReceipt(sessionId); } catch { continue; }
      if (!receipt) continue;
      const s = session(sessionId);
      if (s.state === 'stopped' && s.archivedAt === receipt.archivedAt && s.error?.includes(LEGACY_RETIREMENT_NOTICE)) retiredSessions += 1;
    }
    return { unresolvedSessions: sessionIds.length - retiredSessions, retiredSessions, evidenceIncomplete: sessionIds.length };
  };
  const upgradeLegacy = (): ExecutionUpgradeSnapshot => {
    control.beginUpgrade();
    try {
      return db.transaction((): ExecutionUpgradeSnapshot => {
        control.assertMaintenance(db);
        const beforeAuthority = authority();
        if (beforeAuthority !== 'legacy' && beforeAuthority !== 'ledger_v1') {
          fail('EXECUTION_AUTHORITY_INVALID', `Invalid execution authority: ${beforeAuthority}`);
        }
        const before = { authority: beforeAuthority, counts: readUpgradeCounts() };
        if (beforeAuthority === 'ledger_v1') {
          return {
            before,
            after: { authority: 'ledger_v1', counts: readUpgradeCounts() },
            blockers: collectAllBlockers(), legacy: legacySummary()
          };
        }
        for (const row of cached('SELECT id FROM sessions ORDER BY id').all() as Array<{ id: string }>) {
          const s = session(row.id);
          const f = { sessionId: s.id, runId: s.runId };
          const controller = { accessId: control.accessId, instanceId: 'legacy_unverified', generation: 0 };
          saveResource({ ...f, resourceId: legacyResourceId(s.id), kind: 'legacy', revision: 1, controller, stage: 'unknown', observations: [], createdAt: timestamp() });
          const oldTasks = (cached('SELECT id FROM tasks WHERE session_id=? ORDER BY created_at,rowid').all(s.id) as Array<{ id: string }>).map(r => task(r.id)!);
          const ambiguous = oldTasks.filter(t => t.status !== 'queued' && !isTerminalTaskStatus(t.status)).length > 1;
          for (const t of oldTasks) {
            const oldStatus = t.status;
            let accepted: AcceptedTaskInput | undefined;
            if (t.executionContext?.agentPrompt !== undefined) {
              const frozen = { version: 1 as const, prompt: t.prompt, executionContext: t.executionContext, contentSources: [] };
              // Legacy snapshots preserve their old evidence; digestVersion never becomes v1.
              accepted = { ...frozen, digest: hash(stable(frozen)) };
            }
            cached('INSERT INTO task_requests VALUES (?,?,?,?,?,?,?)').run(t.id, 'legacy', s.id, t.id, 'legacy_unverifiable', null, accepted ? json(accepted) : null);
            if (t.status !== 'queued') {
              const attemptId = `legacy_attempt_${hash(t.id)}`;
              const a: TaskAttempt = { ...f, taskId: t.id, attemptId, number: 1, revision: 1, state: isTerminalTaskStatus(oldStatus) ? 'settled' : ambiguous ? 'legacy_unresolved' : 'reconcile_required', submissionState: 'legacy_unknown', controller, recoveryControllers: [],
                legacy: JSON.parse(json({ status: oldStatus, ...(t.executionContext?.recovery ? { recovery: t.executionContext.recovery } : {}) })), createdAt: t.createdAt, updatedAt: t.updatedAt };
              if (isTerminalTaskStatus(oldStatus)) { a.outcome = oldStatus as 'completed' | 'failed' | 'interrupted' | 'cancelled'; a.settlementId = `legacy_settlement_${hash(t.id)}`; }
              else t.status = 'reconcile_required';
              t.currentAttemptId = attemptId;
              saveAttempt(a);
            }
            saveTask(t);
          }
          const queued = cached("SELECT id FROM tasks WHERE session_id=? AND status='queued' ORDER BY COALESCE(queue_position,0),created_at,rowid").all(s.id) as Array<{ id: string }>;
          queued.forEach((row, index) => cached('UPDATE tasks SET queue_position=? WHERE id=?').run(index + 1, row.id));
          if (oldTasks.some(t => t.currentAttemptId && attempt(t.currentAttemptId)?.state !== 'settled')) cached("UPDATE sessions SET state='interrupted' WHERE id=?").run(s.id);
        }
        cached("UPDATE execution_authority SET authority='ledger_v1' WHERE id=1").run();
        const afterAuthority = authority();
        const after = { authority: afterAuthority, counts: readUpgradeCounts() };
        return { before, after, blockers: collectAllBlockers(), legacy: legacySummary() };
      }).immediate();
    } finally {
      // Atomic rollback keeps legacy authoritative; never leave a live failed conversion in maintenance.
      // A killed owner is handled by the existing persistent maintenance recovery gate.
      control.finishUpgrade();
    }
  };
  return { upgradeLegacy, beginLegacyRetirement };
}
