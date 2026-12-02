import { runtimeStateKeys } from '@dutydeck/shared';
import type Database from 'better-sqlite3';
import { cachedStatement } from '../statement-cache.js';
import { Buffer } from 'node:buffer';
import { SESSION_INSIGHT_LIMITS, sessionInsightEventItemSchema, type HostEvidenceSnapshot, type RefreshState, type SessionInsightEventsQuery, type SessionInsightEventsResponse, type SessionInsightManifest, type SessionInsightSummary, type SessionInsightRepository, type SessionInsightSummaryRawOptions, type SessionInsightSummaryRawResult, type SessionInsightSummaryRawRow, type SessionInsightSummaryCatalogRow, type SessionInsightRawTaskRow, type HostEvidenceRaw, now as nowIso } from '@dutydeck/shared';
import { type SnapshotRow, fail } from './common.js';

function encodeCursor(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

export function createInsightQueryMethods(db: Database.Database): Pick<SessionInsightRepository, 'listEvents' | 'listSummaryRows' | 'readSummaryCatalog' | 'readTransaction' | 'readHostEvidenceRaw'> {
  /**
   * 同步读取一个 session 的任务原始行（含 ledger_v1 已核验请求与当前 attempt 原始 JSON）。
   * 供 catalog 投影与 readHostEvidenceRaw 复用；必须在调用方事务/短读事务内执行。
   */
  const loadRawTaskRows = (sessionId: string): SessionInsightRawTaskRow[] => {
    const taskRows = db
      .prepare(
        `SELECT t.id, t.prompt, t.status, t.created_at, t.execution_context, t.current_attempt_id,
                r.request_json, a.json AS attempt_json
           FROM tasks t
           LEFT JOIN task_requests r ON r.task_id = t.id
           LEFT JOIN task_attempts a ON a.id = t.current_attempt_id
           WHERE t.session_id = ? ORDER BY t.created_at ASC, t.rowid ASC`
      )
      .all(sessionId) as Array<{
      id: string;
      prompt: string;
      status: string;
      created_at: string;
      execution_context: string | null;
      current_attempt_id: string | null;
      request_json: string | null;
      attempt_json: string | null;
    }>;
    return taskRows.map(task => ({
      id: task.id,
      prompt: task.prompt,
      status: task.status,
      createdAt: task.created_at,
      ...(task.execution_context ? { executionContext: JSON.parse(task.execution_context) } : {}),
      acceptedRequest: task.request_json ? JSON.parse(task.request_json) : null,
      currentAttempt: task.current_attempt_id && task.attempt_json !== null ? JSON.parse(task.attempt_json) : null
    }));
  };

  return {
    listEvents(query: SessionInsightEventsQuery): SessionInsightEventsResponse {
      return db.transaction((): SessionInsightEventsResponse => {
        // 固定快照必须存在且未被淘汰，不跨快照混页。
        const snapshotRow = db
          .prepare('SELECT snapshot_id FROM insight_snapshots WHERE snapshot_id = ? AND tombstoned = 0')
          .get(query.snapshotId) as { snapshot_id: string } | undefined;
        if (!snapshotRow) {
          fail('INSIGHT_SNAPSHOT_GONE', `Snapshot ${query.snapshotId} does not exist or has been evicted`, 410);
        }

        const filterKey = JSON.stringify([
          query.kind ?? null,
          query.tool ?? null,
          query.result ?? null
        ]);
        let ordinal = -1;
        if (query.cursor) {
          // 严格游标结构：snapshotId 绑定、filter 绑定、ordinal 必须是非负安全整数。
          let cursor: unknown;
          try {
            cursor = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'));
          } catch {
            fail('INSIGHT_INVALID_CURSOR', 'Cursor is not valid base64 JSON', 400);
          }
          if (
            !cursor ||
            typeof cursor !== 'object' ||
            Array.isArray(cursor) ||
            (cursor as Record<string, unknown>).snapshotId !== query.snapshotId ||
            (cursor as Record<string, unknown>).filter !== filterKey ||
            typeof (cursor as Record<string, unknown>).ordinal !== 'number' ||
            !Number.isSafeInteger((cursor as { ordinal: number }).ordinal) ||
            (cursor as { ordinal: number }).ordinal < 0
          ) {
            fail('INSIGHT_INVALID_CURSOR', 'Cursor is not valid for this snapshot and filter', 400);
          }
          ordinal = (cursor as { ordinal: number }).ordinal;
        }

        // 业务 filter（不含游标），用于 totalMatching 全量计数。
        const filterConditions = ['snapshot_id = ?'];
        const filterParams: unknown[] = [query.snapshotId];
        if (query.kind) {
          filterConditions.push('kind = ?');
          filterParams.push(query.kind);
        }
        if (query.tool) {
          filterConditions.push('tool_name = ?');
          filterParams.push(query.tool);
        }
        if (query.result) {
          filterConditions.push('result_status = ?');
          filterParams.push(query.result);
        }
        // 分页只在 filter 之上追加 ordinal 游标。
        const pageConditions = [...filterConditions, 'ordinal > ?'];
        const pageParams = [...filterParams, ordinal];
        const filterWhere = filterConditions.join(' AND ');
        const pageWhere = pageConditions.join(' AND ');

        const totalRow = db
          .prepare(`SELECT COUNT(*) AS c FROM insight_events WHERE ${filterWhere}`)
          .get(...filterParams) as { c: number };

        // 取 limit+1 判断是否还有下一页，避免在恰好取满一页时多吐一个无效 cursor。
        const rows = db
          .prepare(
            `SELECT event_json, ordinal FROM insight_events WHERE ${pageWhere}
             ORDER BY ordinal ASC LIMIT ?`
          )
          .all(...pageParams, query.limit + 1) as Array<{ event_json: string; ordinal: number }>;
        const hasMore = rows.length > query.limit;
        const page = hasMore ? rows.slice(0, query.limit) : rows;
        const items = page.map(row => sessionInsightEventItemSchema.parse(JSON.parse(row.event_json)));
        let nextCursor: string | null = null;
        if (hasMore && page.length > 0) {
          nextCursor = encodeCursor({
            snapshotId: query.snapshotId,
            ordinal: page[page.length - 1]!.ordinal,
            filter: filterKey
          });
        }
        return { snapshotId: query.snapshotId, items, nextCursor, totalMatching: totalRow.c };
      })();
    },

    listSummaryRows(options: SessionInsightSummaryRawOptions = {}): SessionInsightSummaryRawResult {
      return db.transaction((): SessionInsightSummaryRawResult => {
        // 内部 limit 也做严格边界校验，供 T4c 用内部分页读全 catalog。
        const limit = options.limit ?? SESSION_INSIGHT_LIMITS.maxSummaryRowsPerPageDefault;
        if (!Number.isSafeInteger(limit) || limit <= 0 || limit > SESSION_INSIGHT_LIMITS.maxSummaryRowsPerPageMax) {
          fail('INSIGHT_INVALID_PAGINATION', `limit must be an integer in [1, ${SESSION_INSIGHT_LIMITS.maxSummaryRowsPerPageMax}]`, 400);
        }

        const conditions: string[] = [];
        const params: unknown[] = [];
        if (!options.includeArchived) {
          conditions.push('s.archived_at IS NULL');
        }
        if (options.agentId) {
          conditions.push('s.agent_id = ?');
          params.push(options.agentId);
        }
        if (options.sessionId) {
          conditions.push('s.id = ?');
          params.push(options.sessionId);
        }
        if (options.from) {
          conditions.push('s.created_at >= ?');
          params.push(options.from);
        }
        if (options.to) {
          conditions.push('s.created_at < ?');
          params.push(options.to);
        }
        // cursor 绑定本次 filter，防止换筛选条件后复用游标跨集合翻页。
        const filterKey = JSON.stringify([
          options.includeArchived ?? false,
          options.agentId ?? null,
          options.sessionId ?? null,
          options.from ?? null,
          options.to ?? null
        ]);

        const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
        const totalRow = db.prepare(`SELECT COUNT(*) AS c FROM sessions s ${where}`).get(...params) as {
          c: number;
        };

        let cursorCreatedAt: string | null = null;
        let cursorSessionId: string | null = null;
        if (options.cursor) {
          let cursor: unknown;
          try {
            cursor = JSON.parse(Buffer.from(options.cursor, 'base64url').toString('utf8'));
          } catch {
            fail('INSIGHT_INVALID_CURSOR', 'Catalog cursor is not valid base64 JSON', 400);
          }
          const c = cursor as Record<string, unknown> | null;
          if (
            !c || typeof c !== 'object' || Array.isArray(c) ||
            typeof c.createdAt !== 'string' || !Number.isFinite(Date.parse(c.createdAt)) ||
            typeof c.sessionId !== 'string' || c.sessionId.length === 0 ||
            c.filterKey !== filterKey
          ) {
            fail('INSIGHT_INVALID_CURSOR', 'Catalog cursor is malformed or not bound to these filters', 400);
          }
          cursorCreatedAt = c.createdAt as string;
          cursorSessionId = c.sessionId as string;
        }
        const pageConditions = [...conditions];
        const pageParams = [...params];
        if (cursorCreatedAt !== null && cursorSessionId !== null) {
          pageConditions.push('(s.created_at > ? OR (s.created_at = ? AND s.id > ?))');
          pageParams.push(cursorCreatedAt, cursorCreatedAt, cursorSessionId);
        }
        const pageWhere = pageConditions.length ? `WHERE ${pageConditions.join(' AND ')}` : '';
        const sessionRows = db
          .prepare(
            `SELECT s.id AS session_id, s.agent_id AS agent_id, s.cwd AS cwd,
                    s.model AS model, s.source AS source, s.source_id AS source_id,
                    s.archived_at AS archived_at, s.created_at AS created_at, s.updated_at AS updated_at,
                    r.request_id AS request_id, r.state AS state, r.error_code AS error_code,
                    COALESCE(r.binding_revision, 0) AS binding_revision,
                    r.current_snapshot_id AS current_snapshot_id, r.last_checked_at AS last_checked_at,
                    r.queued_at AS queued_at, r.started_at AS started_at, r.finished_at AS finished_at,
                    w.value AS workspace_json
             FROM sessions s
             LEFT JOIN insight_refresh r ON r.session_id = s.id
             LEFT JOIN configs w ON w.key = '${runtimeStateKeys.workspace.prefix}' || s.id
             ${pageWhere}
             ORDER BY s.created_at ASC, s.id ASC
             LIMIT ?`
          )
          .all(...pageParams, limit + 1) as Array<{
          session_id: string;
          agent_id: string;
          cwd: string;
          model: string | null;
          source: string | null;
          source_id: string | null;
          archived_at: string | null;
          created_at: string;
          updated_at: string;
          request_id: string | null;
          state: RefreshState | null;
          error_code: string | null;
          binding_revision: number;
          current_snapshot_id: string | null;
          last_checked_at: string | null;
          queued_at: string | null;
          started_at: string | null;
          finished_at: string | null;
          workspace_json: string | null;
        }>;

        const hasMore = sessionRows.length > limit;
        const page = hasMore ? sessionRows.slice(0, limit) : sessionRows;

        const selectSnapshot = cachedStatement(db, 'SELECT * FROM insight_snapshots WHERE snapshot_id = ? AND tombstoned = 0');

        const rows: SessionInsightSummaryRawRow[] = page.map(row => {
          let snapshot: SessionInsightSummaryRawRow['snapshot'];
          if (row.current_snapshot_id) {
            const snapshotRow = selectSnapshot.get(row.current_snapshot_id) as SnapshotRow | undefined;
            if (snapshotRow && snapshotRow.summary_json && snapshotRow.manifest_json && snapshotRow.host_evidence_json) {
              snapshot = {
                snapshotId: snapshotRow.snapshot_id,
                cacheKey: snapshotRow.cache_key,
                payloadBytes: snapshotRow.payload_bytes,
                createdAt: snapshotRow.created_at,
                summary: JSON.parse(snapshotRow.summary_json) as SessionInsightSummary,
                manifest: JSON.parse(snapshotRow.manifest_json) as SessionInsightManifest,
                hostEvidence: JSON.parse(snapshotRow.host_evidence_json) as HostEvidenceSnapshot
              };
            }
          }
          return {
            sessionId: row.session_id,
            agentId: row.agent_id,
            cwd: row.cwd,
            // runtime 从 runtime_workspace:<sid> 记录派生 workspaceSourceCwd；仅回传已 parse 的
            // sourceCwd 字符串事实，无法解析时为 null（由 runtime 权威，storage 不猜列、不回退 cwd）。
            workspaceSourceCwd: (() => {
              if (!row.workspace_json) return null;
              try {
                const record = JSON.parse(row.workspace_json) as { sourceCwd?: unknown };
                return typeof record.sourceCwd === 'string' && record.sourceCwd.length > 0
                  ? record.sourceCwd
                  : null;
              } catch {
                return null;
              }
            })(),
            model: row.model,
            source: row.source,
            sourceId: row.source_id,
            archivedAt: row.archived_at,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
            refreshState: row.state ?? 'idle',
            requestId: row.request_id,
            errorCode: row.error_code,
            bindingRevision: row.binding_revision,
            currentSnapshotId: row.current_snapshot_id,
            lastCheckedAt: row.last_checked_at,
            timestamps: {
              queuedAt: row.queued_at,
              startedAt: row.started_at,
              finishedAt: row.finished_at
            },
            ...(snapshot ? { snapshot } : {}),
            tasks: loadRawTaskRows(row.session_id)
          };
        });

        let nextCursor: string | null = null;
        if (hasMore && page.length > 0) {
          const last = page[page.length - 1]!;
          nextCursor = encodeCursor({ createdAt: last.created_at, sessionId: last.session_id, filterKey });
        }
        return { rows, totalMatching: totalRow.c, nextCursor };
      })();
    },

    readSummaryCatalog(options = {}): SessionInsightSummaryCatalogRow[] {
      return db.transaction(() => {
        const conditions: string[] = [];
        const params: string[] = [];
        if (!options.includeArchived) conditions.push('s.archived_at IS NULL');
        for (const [column, value, operator] of [
          ['s.agent_id', options.agentId, '='], ['s.id', options.sessionId, '='],
          ['s.created_at', options.from, '>='], ['s.created_at', options.to, '<']
        ] as const) {
          if (value) { conditions.push(`${column} ${operator} ?`); params.push(value); }
        }
        const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
        const rows = db.prepare(`SELECT s.id AS sessionId,s.agent_id AS agentId,s.cwd,
            s.source,s.source_id AS sourceId,s.archived_at AS archivedAt,s.created_at AS createdAt,
            COALESCE(r.state,'idle') AS refreshState,r.error_code AS errorCode,r.last_checked_at AS lastCheckedAt,
            w.value AS workspaceJson,p.snapshot_id AS snapshotId,p.summary_json AS summaryJson,p.manifest_json AS manifestJson
          FROM sessions s
          LEFT JOIN insight_refresh r ON r.session_id=s.id
          LEFT JOIN configs w ON w.key='${runtimeStateKeys.workspace.prefix}' || s.id
          LEFT JOIN insight_snapshots p ON p.snapshot_id=r.current_snapshot_id AND p.tombstoned=0
            AND p.summary_json IS NOT NULL AND p.manifest_json IS NOT NULL AND p.host_evidence_json IS NOT NULL
          ${where} ORDER BY s.created_at,s.id`).all(...params) as Array<Omit<SessionInsightSummaryCatalogRow, 'snapshot' | 'tasks' | 'workspaceSourceCwd'> & {
            workspaceJson: string | null; snapshotId: string | null; summaryJson: string | null; manifestJson: string | null;
          }>;
        // One joined task read, including tasks with no accepted request. Their absence is
        // usage evidence too; dropping them would turn unknown usage into a known category.
        const taskRows = db.prepare(`SELECT t.session_id AS sessionId,r.request_json AS requestJson
          FROM sessions s JOIN tasks t ON t.session_id=s.id
          LEFT JOIN task_requests r ON r.task_id=t.id
          ${where} ORDER BY t.created_at,t.rowid`).all(...params) as Array<{ sessionId: string; requestJson: string | null }>;
        const tasksBySession = new Map<string, SessionInsightSummaryCatalogRow['tasks']>();
        for (const task of taskRows) {
          let tasks = tasksBySession.get(task.sessionId);
          if (!tasks) { tasks = []; tasksBySession.set(task.sessionId, tasks); }
          tasks.push({ acceptedRequest: task.requestJson ? JSON.parse(task.requestJson) : null });
        }
        return rows.map(({ workspaceJson, snapshotId, summaryJson, manifestJson, ...row }) => {
          let workspaceSourceCwd: string | null = null;
          if (workspaceJson) {
            try {
              const record = JSON.parse(workspaceJson) as { sourceCwd?: unknown };
              if (typeof record.sourceCwd === 'string' && record.sourceCwd.length > 0) workspaceSourceCwd = record.sourceCwd;
            } catch { /* Invalid runtime workspace metadata has no source directory. */ }
          }
          return {
            ...row, workspaceSourceCwd, tasks: tasksBySession.get(row.sessionId) ?? [],
            ...(snapshotId && summaryJson && manifestJson ? { snapshot: {
              snapshotId, summary: JSON.parse(summaryJson) as SessionInsightSummary,
              manifest: JSON.parse(manifestJson) as SessionInsightManifest
            } } : {})
          };
        });
      })();
    },

    readTransaction<T>(work: () => T): T {
      return db.transaction(work)();
    },

    readHostEvidenceRaw(sessionId: string): HostEvidenceRaw {
      return db.transaction((): HostEvidenceRaw => {
        const session = db
          .prepare(
            `SELECT id, run_id, agent_id, model, source, source_id, cwd
               FROM sessions WHERE id = ?`
          )
          .get(sessionId) as
          | {
              id: string;
              run_id: string;
              agent_id: string;
              model: string | null;
              source: string | null;
              source_id: string | null;
              cwd: string;
            }
          | undefined;
        if (!session) fail('INSIGHT_NOT_FOUND', `Session ${sessionId} does not exist`, 404);

        // 核验记录存于 configs，键前缀 runtime_verification:<sessionId>:。用闭区间范围而非 LIKE，
        // 避免 sessionId 中的 _ / % 被当成通配符而串到别的 session（同 task-execution 前缀方案）。
        const verificationPrefix = runtimeStateKeys.verification.sessionPrefix(sessionId);
        const verificationUpper = runtimeStateKeys.verification.sessionUpperBound(sessionId); // ':'(0x3A) 的下一个字符
        const verificationRows = db
          .prepare('SELECT key, value FROM configs WHERE key >= ? AND key < ? ORDER BY key')
          .all(verificationPrefix, verificationUpper) as Array<{ key: string; value: string }>;
        const verificationRecords = verificationRows.map(row => ({
          key: row.key,
          value: (() => {
            try {
              return JSON.parse(row.value);
            } catch {
              return row.value;
            }
          })()
        }));

        const steeringRows = db
          .prepare(
            `SELECT id, task_id, run_id, state, revision, json
               FROM task_steering_operations WHERE session_id = ? ORDER BY rowid`
          )
          .all(sessionId) as Array<{
          id: string;
          task_id: string;
          run_id: string;
          state: string;
          revision: number;
          json: string;
        }>;
        const steeringOperations = steeringRows.map(row => ({
          id: row.id,
          taskId: row.task_id,
          runId: row.run_id,
          state: row.state,
          revision: row.revision,
          payload: JSON.parse(row.json)
        }));

        // 费用只读投影：原样返回本 session 的费用行，不汇总、不回填。
        const usageEntries = db
          .prepare('SELECT * FROM usage_ledger WHERE session_id = ? ORDER BY recorded_at, rowid')
          .all(sessionId) as Array<Record<string, unknown>>;

        const nativeSelectionRow = db
          .prepare('SELECT value FROM configs WHERE key = ?')
          .get(runtimeStateKeys.nativeContext.key(sessionId)) as { value: string } | undefined;
        const nativeSelection = nativeSelectionRow ? JSON.parse(nativeSelectionRow.value) : null;

        return {
          capturedAt: nowIso(),
          session: {
            id: session.id,
            runId: session.run_id,
            agentId: session.agent_id,
            model: session.model,
            source: session.source,
            sourceId: session.source_id,
            cwd: session.cwd
          },
          tasks: loadRawTaskRows(sessionId),
          verificationRecords,
          steeringOperations,
          usageEntries,
          nativeSelection
        };
      })();
    },
  };
}
