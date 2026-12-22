import type Database from 'better-sqlite3';
import { cachedStatement } from '../statement-cache.js';
import { Buffer } from 'node:buffer';
import { SESSION_INSIGHT_LIMITS, sessionInsightSnapshotRecordSchema, sessionInsightEventItemSchema, type SessionInsightEventItem, type SessionInsightSnapshotRecord, type SessionInsightRepository, type InsightPruneResult, type PublishInsightParams, now as nowIso } from '@dutydeck/shared';
import { type SnapshotRow, fail, type InsightCore } from './common.js';

export interface InsightSnapshots {
  methods: Pick<SessionInsightRepository, 'publish' | 'getSnapshot' | 'isSnapshotTombstoned' | 'findSnapshotByCacheKey' | 'prune'>;
  enforceRetention: (maxPayloadBytes: number) => { pruned: number; freed: number; retained: number; total: number };
  selectActiveSnapshot: Database.Statement;
}

export function createInsightSnapshots(db: Database.Database, core: InsightCore): InsightSnapshots {
  const { ensureRefreshRow } = core;
  const decodeSnapshot = (row: SnapshotRow): SessionInsightSnapshotRecord => {
    if (row.tombstoned || !row.summary_json || !row.manifest_json || !row.host_evidence_json) {
      fail('INSIGHT_SNAPSHOT_GONE', `Snapshot ${row.snapshot_id} has been evicted`, 410);
    }
    return sessionInsightSnapshotRecordSchema.parse({
      snapshotId: row.snapshot_id,
      sessionId: row.session_id,
      cacheKey: row.cache_key,
      versions: {
        schemaVersion: row.schema_version,
        engineVersion: row.engine_version,
        parserVersion: row.parser_version,
        metricVersion: row.metric_version,
        redactionVersion: row.redaction_version
      },
      summary: JSON.parse(row.summary_json),
      manifest: JSON.parse(row.manifest_json),
      hostEvidence: JSON.parse(row.host_evidence_json),
      payloadBytes: row.payload_bytes,
      createdAt: row.created_at
    });
  };

  const selectActiveSnapshot = cachedStatement(db, 'SELECT * FROM insight_snapshots WHERE snapshot_id = ? AND tombstoned = 0'
  );

  /** 发布事务内的保留策略：每 session 当前 + 最近 1 份旧快照，再按 512MiB 全局淘汰最旧缓存。 */
  const enforceRetention = (maxPayloadBytes: number): { pruned: number; freed: number; retained: number; total: number } => {
    let pruned = 0;
    let freed = 0;
    const tombstone = (snapshotId: string): number => {
      const row = db
        .prepare('SELECT payload_bytes FROM insight_snapshots WHERE snapshot_id = ? AND tombstoned = 0')
        .get(snapshotId) as { payload_bytes: number } | undefined;
      if (!row) return 0;
      // 与指针清空原子完成；事件随快照淘汰物理删除。
      cachedStatement(db, 'DELETE FROM insight_events WHERE snapshot_id = ?').run(snapshotId);
      cachedStatement(db, `UPDATE insight_snapshots
           SET summary_json = NULL, manifest_json = NULL, host_evidence_json = NULL,
               payload_bytes = 0, tombstoned = 1
         WHERE snapshot_id = ?`
      ).run(snapshotId);
      cachedStatement(db, 'UPDATE insight_refresh SET current_snapshot_id = NULL WHERE current_snapshot_id = ?').run(
        snapshotId
      );
      pruned += 1;
      freed += row.payload_bytes;
      return row.payload_bytes;
    };

    // 第一阶段：每 session 保留当前指针快照 + 最近 1 份旧快照。当前指针无条件保留：
    // cache hit 复用时指针可能指向 createdAt 较早的快照，不能仅按时间排名。
    const perSessionCandidates = db
      .prepare(
        `SELECT s.snapshot_id
           FROM insight_snapshots s
           JOIN (
             SELECT snapshot_id, session_id, created_at,
                    ROW_NUMBER() OVER (
                      PARTITION BY session_id ORDER BY created_at DESC, snapshot_id DESC
                    ) AS position
             FROM insight_snapshots
             WHERE tombstoned = 0
               AND snapshot_id NOT IN (
                 SELECT current_snapshot_id FROM insight_refresh WHERE current_snapshot_id IS NOT NULL
               )
           ) ranked ON ranked.snapshot_id = s.snapshot_id
          WHERE s.tombstoned = 0 AND ranked.position > ?`
      )
      .all(SESSION_INSIGHT_LIMITS.maxRetainedSnapshotsPerSession - 1) as Array<{ snapshot_id: string }>;
    for (const candidate of perSessionCandidates) tombstone(candidate.snapshot_id);

    // 第二阶段：全局逻辑 payload 上限。先淘汰非当前指针的最久发布缓存；
    // 若仅各 session 的 current 总和仍超预算，则继续按最久发布淘汰其它 session 的 current——
    // 与清空该 session 指针原子完成，被淘汰的固定 snapshot 请求随后得到 410。
    // 预算是硬上限，不能因为“都是当前”就放任总量超限。
    let total =
      (db
        .prepare('SELECT COALESCE(SUM(payload_bytes), 0) AS total FROM insight_snapshots WHERE tombstoned = 0')
        .get() as { total: number }).total;

    const evictOldest = (excludeCurrent: boolean): void => {
      const rows = db
        .prepare(
          `SELECT snapshot_id FROM insight_snapshots
            WHERE tombstoned = 0
              ${excludeCurrent
                ? `AND snapshot_id NOT IN (
                     SELECT current_snapshot_id FROM insight_refresh WHERE current_snapshot_id IS NOT NULL
                   )`
                : ''}
            ORDER BY created_at ASC, snapshot_id ASC`
        )
        .all() as Array<{ snapshot_id: string }>;
      for (const candidate of rows) {
        if (total <= maxPayloadBytes) break;
        total -= tombstone(candidate.snapshot_id);
      }
    };

    if (total > maxPayloadBytes) {
      evictOldest(true); // 先清非 current
      if (total > maxPayloadBytes) evictOldest(false); // 仍超限则连最旧 current 一起淘汰
    }

    const after = db
      .prepare(
        `SELECT COUNT(*) AS count, COALESCE(SUM(payload_bytes), 0) AS total
           FROM insight_snapshots WHERE tombstoned = 0`
      )
      .get() as { count: number; total: number };
    return { pruned, freed, retained: after.count, total: after.total };
  };

  const publishImmediate = db.transaction((params: PublishInsightParams): 'published' | 'binding_changed' => {
    const { sessionId, requestId, expectedBindingRevision, snapshot, events } = params;
    const record = ensureRefreshRow(sessionId);
    if (record.request_id !== requestId || record.state !== 'running') {
      fail('INSIGHT_REQUEST_CONFLICT', 'Only the current running request can publish a snapshot');
    }
    if (record.binding_revision !== expectedBindingRevision) {
      // 来源修订变化：本次置 failed(source_binding_changed)，旧 current_snapshot_id 保留，
      // 不提交混合结果。失败状态随本事务提交，由外层在提交后抛错。
      cachedStatement(db, `UPDATE insight_refresh
           SET state = 'failed', error_code = 'source_binding_changed', finished_at = ?
         WHERE session_id = ? AND request_id = ? AND state = 'running'`
      ).run(nowIso(), sessionId, requestId);
      return 'binding_changed';
    }

    const validatedSnapshot = sessionInsightSnapshotRecordSchema.parse(snapshot);
    if (validatedSnapshot.sessionId !== sessionId) {
      fail('INSIGHT_INVALID_PAYLOAD', 'Snapshot session does not match the refresh session');
    }
    const storedEvents: SessionInsightEventItem[] = events.map((event, index) =>
      sessionInsightEventItemSchema.parse({ ...event, snapshotId: validatedSnapshot.snapshotId, ordinal: index })
    );

    const summaryJson = JSON.stringify(validatedSnapshot.summary);
    const manifestJson = JSON.stringify(validatedSnapshot.manifest);
    const hostEvidenceJson = JSON.stringify(validatedSnapshot.hostEvidence);
    if (Buffer.byteLength(hostEvidenceJson, 'utf8') > SESSION_INSIGHT_LIMITS.maxHostEvidenceBytes) {
      fail('INSIGHT_HOST_EVIDENCE_LIMIT', 'Host evidence exceeds 512 KiB persisted limit', 413);
    }
    const eventsBytes = storedEvents.reduce((sum, event) => sum + Buffer.byteLength(JSON.stringify(event), 'utf8'), 0);
    const payloadBytes =
      Buffer.byteLength(summaryJson, 'utf8') +
      Buffer.byteLength(manifestJson, 'utf8') +
      Buffer.byteLength(hostEvidenceJson, 'utf8') +
      eventsBytes;
    if (payloadBytes > SESSION_INSIGHT_LIMITS.maxPersistedPayloadBytes) {
      fail('INSIGHT_PAYLOAD_LIMIT', `Snapshot payload ${payloadBytes} exceeds ${SESSION_INSIGHT_LIMITS.maxPersistedPayloadBytes} bytes`, 413);
    }

    const finishedAt = nowIso();
    // 重复 cache key 复用既有完整快照，保留原 snapshotId / createdAt，只更新指针与最后检查时间。
    const existing = db
      .prepare('SELECT snapshot_id FROM insight_snapshots WHERE session_id = ? AND cache_key = ? AND tombstoned = 0')
      .get(sessionId, validatedSnapshot.cacheKey) as { snapshot_id: string } | undefined;
    if (existing) {
      cachedStatement(db, `UPDATE insight_refresh
           SET state = 'succeeded', current_snapshot_id = ?, error_code = NULL,
               finished_at = ?, last_checked_at = ?
         WHERE session_id = ?`
      ).run(existing.snapshot_id, finishedAt, finishedAt, sessionId);
      // 指针移动会改变本 session “当前 + 1 旧”的保留集合，复用路径同样执行保留策略。
      enforceRetention(SESSION_INSIGHT_LIMITS.maxInstanceDerivedPayloadBytes);
      return 'published' as const;
    }

    cachedStatement(db, `INSERT INTO insight_snapshots
         (snapshot_id, session_id, cache_key, schema_version, engine_version, parser_version,
          metric_version, redaction_version, summary_json, manifest_json, host_evidence_json,
          payload_bytes, tombstoned, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
    ).run(
      validatedSnapshot.snapshotId,
      sessionId,
      validatedSnapshot.cacheKey,
      validatedSnapshot.versions.schemaVersion,
      validatedSnapshot.versions.engineVersion,
      validatedSnapshot.versions.parserVersion,
      validatedSnapshot.versions.metricVersion,
      validatedSnapshot.versions.redactionVersion,
      summaryJson,
      manifestJson,
      hostEvidenceJson,
      payloadBytes,
      validatedSnapshot.createdAt
    );
    // 事件与快照在同一事务内插入：中途抛错整体回滚，不留下可读半快照。
    const insertEvent = cachedStatement(db, `INSERT INTO insight_events
         (snapshot_id, ordinal, event_id, kind, tool_name, result_status, event_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    storedEvents.forEach((event) => {
      insertEvent.run(
        validatedSnapshot.snapshotId,
        event.ordinal,
        event.eventId,
        event.kind,
        event.toolName ?? null,
        event.resultStatus ?? null,
        JSON.stringify(event)
      );
    });

    cachedStatement(db, `UPDATE insight_refresh
         SET state = 'succeeded', current_snapshot_id = ?, error_code = NULL,
             finished_at = ?, last_checked_at = ?
       WHERE session_id = ?`
    ).run(validatedSnapshot.snapshotId, finishedAt, finishedAt, sessionId);

    enforceRetention(SESSION_INSIGHT_LIMITS.maxInstanceDerivedPayloadBytes);
    return 'published' as const;
  });

  const methods: InsightSnapshots['methods'] = {
    publish(params: PublishInsightParams): void {
      const result = publishImmediate.immediate(params);
      if (result === 'binding_changed') {
        // failed(source_binding_changed) 状态已随事务提交；此处再抛出供调用方中止作业。
        fail('INSIGHT_SOURCE_BINDING_CHANGED', 'Source binding revision changed during analysis');
      }
    },

    getSnapshot(sessionId: string, snapshotId?: string): SessionInsightSnapshotRecord | undefined {
      const row = db.transaction((): SnapshotRow | undefined => {
        if (snapshotId) {
          // Include tombstoned rows so a fixed, evicted snapshot can return 410 Gone
          // instead of looking like it never existed.
          return db
            .prepare('SELECT * FROM insight_snapshots WHERE snapshot_id = ?')
            .get(snapshotId) as SnapshotRow | undefined;
        }
        const refresh = cachedStatement(db, 'SELECT current_snapshot_id FROM insight_refresh WHERE session_id = ?').get(sessionId) as
          | { current_snapshot_id: string | null }
          | undefined;
        if (!refresh?.current_snapshot_id) return undefined;
        return db
          .prepare('SELECT * FROM insight_snapshots WHERE snapshot_id = ?')
          .get(refresh.current_snapshot_id) as SnapshotRow | undefined;
      })();
      if (!row || row.session_id !== sessionId) return undefined;
      return decodeSnapshot(row);
    },

    isSnapshotTombstoned(sessionId: string, snapshotId: string): boolean {
      const row = db
        .prepare('SELECT tombstoned FROM insight_snapshots WHERE snapshot_id = ? AND session_id = ?')
        .get(snapshotId, sessionId) as { tombstoned: number } | undefined;
      return row?.tombstoned === 1;
    },

    findSnapshotByCacheKey(sessionId: string, cacheKey: string): SessionInsightSnapshotRecord | undefined {
      const row = db
        .prepare(
          'SELECT * FROM insight_snapshots WHERE session_id = ? AND cache_key = ? AND tombstoned = 0'
        )
        .get(sessionId, cacheKey) as SnapshotRow | undefined;
      return row ? decodeSnapshot(row) : undefined;
    },

    prune(maxPayloadBytes = SESSION_INSIGHT_LIMITS.maxInstanceDerivedPayloadBytes): InsightPruneResult {
      return db.transaction((): InsightPruneResult => {
        const result = enforceRetention(maxPayloadBytes);
        return {
          prunedSnapshotsCount: result.pruned,
          freedBytes: result.freed,
          retainedSnapshotsCount: result.retained,
          totalPayloadBytes: result.total
        };
      }).immediate();
    },
  };

  return { methods, enforceRetention, selectActiveSnapshot };
}
