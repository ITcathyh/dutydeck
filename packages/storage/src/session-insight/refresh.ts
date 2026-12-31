import type Database from 'better-sqlite3';
import { cachedStatement } from '../statement-cache.js';
import { SESSION_INSIGHT_LIMITS, refreshStates, type RefreshState, type SessionInsightManifest, type SessionInsightRefreshRecord, type SessionInsightStatus, type SessionInsightRepository, now as nowIso } from '@dutydeck/shared';
import { type SnapshotRow, type RefreshRow, fail, type InsightCore } from './common.js';
import { type InsightSnapshots } from './snapshots.js';

export function createInsightRefreshMethods(db: Database.Database, core: InsightCore, snapshots: InsightSnapshots): Pick<SessionInsightRepository, 'getState' | 'getStatus' | 'beginRefresh' | 'markRunning' | 'resolveCacheHit' | 'fail' | 'cancel' | 'markInterrupted'> {
  const { getSessionRunId, ensureRefreshRow } = core;
  const { enforceRetention } = snapshots;
  const toRefreshRecord = (row: RefreshRow): SessionInsightRefreshRecord => ({    sessionId: row.session_id,
    requestId: row.request_id,
    state: row.state,
    bindingRevision: row.binding_revision,
    currentSnapshotId: row.current_snapshot_id,
    processRunId: row.process_run_id,
    timestamps: { queuedAt: row.queued_at, startedAt: row.started_at, finishedAt: row.finished_at },
    errorCode: row.error_code
  });

  const availabilityFromManifest = (manifest: SessionInsightManifest): SessionInsightStatus['availability'] => {
    const complete = manifest.sources.every(
      source => source.matchStatus === 'matched' && source.status === 'ok'
    );
    return complete ? 'complete' : 'partial';
  };

  return {
    getState(sessionId: string): SessionInsightRefreshRecord {
      const row = cachedStatement(db, 'SELECT * FROM insight_refresh WHERE session_id = ?').get(sessionId) as
        | RefreshRow
        | undefined;
      if (row) return toRefreshRecord(row);
      return {
        sessionId,
        requestId: null,
        state: 'idle',
        bindingRevision: 0,
        currentSnapshotId: null,
        processRunId: null,
        timestamps: { queuedAt: null, startedAt: null, finishedAt: null },
        errorCode: null
      };
    },

    getStatus(sessionId: string): SessionInsightStatus {
      getSessionRunId(sessionId);
      const row = cachedStatement(db, 'SELECT * FROM insight_refresh WHERE session_id = ?').get(sessionId) as
        | RefreshRow
        | undefined;
      const state = row?.state ?? 'idle';
      let availability: SessionInsightStatus['availability'] = 'none';
      if (row?.current_snapshot_id) {
        const snapshotRow = cachedStatement(db, 'SELECT manifest_json FROM insight_snapshots WHERE snapshot_id = ? AND tombstoned = 0')
          .get(row.current_snapshot_id) as Pick<SnapshotRow, 'manifest_json'> | undefined;
        if (snapshotRow?.manifest_json) {
          const manifest = JSON.parse(snapshotRow.manifest_json) as SessionInsightManifest;
          availability = availabilityFromManifest(manifest);
        }
      }
      return {
        sessionId,
        refreshState: refreshStates.includes(state) ? state : 'idle',
        availability,
        // storage 不复核文件内容，不宣称字节级新鲜；显式轻量检查由 T4 完成。
        freshness: 'unknown',
        currentSnapshotId: row?.current_snapshot_id ?? null,
        requestId: row?.request_id ?? null,
        errorCode: row?.error_code ?? null,
        lastCheckedAt: row?.last_checked_at ?? null
      };
    },

    beginRefresh(sessionId: string, requestId: string, processRunId?: string) {
      return db.transaction((): { requestId: string; state: RefreshState; bindingRevision: number; merged: boolean } => {
        getSessionRunId(sessionId);
        const existing = ensureRefreshRow(sessionId);
        if (existing.request_id && (existing.state === 'queued' || existing.state === 'running')) {
          return {
            requestId: existing.request_id,
            state: existing.state,
            bindingRevision: existing.binding_revision,
            merged: true
          };
        }
        const queuedCount = db
          .prepare("SELECT COUNT(*) AS c FROM insight_refresh WHERE state = 'queued'")
          .get() as { c: number };
        if (queuedCount.c >= SESSION_INSIGHT_LIMITS.maxQueuedJobsPerInstance) {
          fail('INSIGHT_QUEUE_FULL', 'Session insight refresh queue is full', 429);
        }
        const queuedAt = nowIso();
        cachedStatement(db, `UPDATE insight_refresh
             SET request_id = ?, state = 'queued', process_run_id = ?,
                 queued_at = ?, started_at = NULL, finished_at = NULL, error_code = NULL
           WHERE session_id = ?`
        ).run(requestId, processRunId ?? null, queuedAt, sessionId);
        return { requestId, state: 'queued', bindingRevision: existing.binding_revision, merged: false };
      }).immediate();
    },

    markRunning(sessionId: string, requestId: string, processRunId?: string): boolean {
      return db.transaction((): boolean => {
        // 全实例至多 1 个 running 作业（5.3）。已有其他 session 在 running 时本次不晋级，
        // 作业保持 queued，由调度器稍后重新领取；同 session 的行不受自身影响。
        const result = db
          .prepare(
            `UPDATE insight_refresh
                SET state = 'running', started_at = ?, process_run_id = COALESCE(?, process_run_id)
              WHERE session_id = ? AND request_id = ? AND state = 'queued'
                AND NOT EXISTS (
                  SELECT 1 FROM insight_refresh
                    WHERE state = 'running' AND session_id != ?
                )`
          )
          .run(nowIso(), processRunId ?? null, sessionId, requestId, sessionId);
        return result.changes === 1;
      }).immediate();
    },

    resolveCacheHit(sessionId: string, requestId: string, cacheKey: string, expectedBindingRevision: number) {
      return db.transaction(():
        | { outcome: 'hit'; snapshotId: string }
        | { outcome: 'miss' }
        | { outcome: 'binding_changed' } => {
        const row = ensureRefreshRow(sessionId);
        if (row.request_id !== requestId || row.state !== 'running') return { outcome: 'miss' };
        // Binding revision is authoritative even on a cache hit: a source change during analysis
        // must fail the request rather than silently reusing an older snapshot.
        if (row.binding_revision !== expectedBindingRevision) {
          cachedStatement(db, `UPDATE insight_refresh
               SET state = 'failed', error_code = 'source_binding_changed', finished_at = ?
             WHERE session_id = ? AND request_id = ? AND state = 'running'`
          ).run(nowIso(), sessionId, requestId);
          return { outcome: 'binding_changed' };
        }
        const existing = db
          .prepare('SELECT snapshot_id FROM insight_snapshots WHERE session_id = ? AND cache_key = ? AND tombstoned = 0')
          .get(sessionId, cacheKey) as { snapshot_id: string } | undefined;
        if (!existing) return { outcome: 'miss' };
        const checkedAt = nowIso();
        cachedStatement(db, `UPDATE insight_refresh
             SET state = 'succeeded', current_snapshot_id = ?, error_code = NULL,
                 finished_at = ?, last_checked_at = ?
           WHERE session_id = ? AND request_id = ? AND state = 'running'`
        ).run(existing.snapshot_id, checkedAt, checkedAt, sessionId, requestId);
        enforceRetention(SESSION_INSIGHT_LIMITS.maxInstanceDerivedPayloadBytes);
        return { outcome: 'hit', snapshotId: existing.snapshot_id };
      }).immediate();
    },

    fail(sessionId: string, requestId: string, errorCode: string): boolean {
      return db.transaction((): boolean => {
        const result = db
          .prepare(
            `UPDATE insight_refresh
                SET state = 'failed', error_code = ?, finished_at = ?
              WHERE session_id = ? AND request_id = ? AND state IN ('queued', 'running')`
          )
          .run(errorCode, nowIso(), sessionId, requestId);
        // current_snapshot_id 不在 SET 中：失败保留上一份可读快照。
        return result.changes === 1;
      }).immediate();
    },

    cancel(sessionId: string, requestId: string): boolean {
      return db.transaction((): boolean => {
        const result = db
          .prepare(
            `UPDATE insight_refresh
                SET state = 'cancelled', finished_at = ?
              WHERE session_id = ? AND request_id = ? AND state IN ('queued', 'running')`
          )
          .run(nowIso(), sessionId, requestId);
        return result.changes === 1;
      }).immediate();
    },

    markInterrupted(currentProcessRunId?: string): number {
      return db.transaction((): number => {
        // 中断所有非当前进程的 queued/running，包括上一进程入队后未及领取（process_run_id 为空）的行。
        const result = db
          .prepare(
            `UPDATE insight_refresh
                SET state = 'interrupted', finished_at = ?
              WHERE state IN ('queued', 'running')
                AND (process_run_id IS NULL OR process_run_id != ?)`
          )
          .run(nowIso(), currentProcessRunId ?? null);
        return result.changes;
      }).immediate();
    },
  };
}
