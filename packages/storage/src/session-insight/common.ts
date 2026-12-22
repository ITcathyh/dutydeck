import type Database from 'better-sqlite3';
import { cachedStatement } from '../statement-cache.js';
import { RuntimeError, type RefreshState } from '@dutydeck/shared';

export interface SnapshotRow {
  snapshot_id: string;
  session_id: string;
  cache_key: string;
  schema_version: number;
  engine_version: string;
  parser_version: string;
  metric_version: string;
  redaction_version: string;
  summary_json: string | null;
  manifest_json: string | null;
  host_evidence_json: string | null;
  payload_bytes: number;
  tombstoned: number;
  created_at: string;
}

export interface RefreshRow {
  session_id: string;
  request_id: string | null;
  state: RefreshState;
  binding_revision: number;
  current_snapshot_id: string | null;
  process_run_id: string | null;
  queued_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  last_checked_at: string | null;
  error_code: string | null;
}

export function fail(code: string, message: string, statusCode = 409): never {
  throw new RuntimeError(code, message, statusCode);
}

export interface InsightCore {
  getSessionRunId: Database.Transaction<(sessionId: string) => string>;
  ensureRefreshRow: (sessionId: string) => RefreshRow;
}

export function createInsightCore(db: Database.Database): InsightCore {
  const getSessionRunId = db.transaction((sessionId: string): string => {
    const row = cachedStatement(db, 'SELECT run_id FROM sessions WHERE id = ?').get(sessionId) as
      | { run_id: string }
      | undefined;
    if (!row) fail('INSIGHT_NOT_FOUND', `Session ${sessionId} does not exist`, 404);
    return row.run_id;
  });

  /** 确保每 session 一行 idle 刷新记录，返回当前行。 */
  const ensureRefreshRow = (sessionId: string): RefreshRow =>
    db.transaction((sid: string): RefreshRow => {
      const existing = cachedStatement(db, 'SELECT * FROM insight_refresh WHERE session_id = ?').get(sid) as
        | RefreshRow
        | undefined;
      if (existing) return existing;
      cachedStatement(db, `INSERT INTO insight_refresh
           (session_id, request_id, state, binding_revision, current_snapshot_id, process_run_id,
            queued_at, started_at, finished_at, last_checked_at, error_code)
         VALUES (?, NULL, 'idle', 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`
      ).run(sid);
      return cachedStatement(db, 'SELECT * FROM insight_refresh WHERE session_id = ?').get(sid) as RefreshRow;
    })(sessionId);

  return { getSessionRunId, ensureRefreshRow };
}
