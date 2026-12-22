import { runtimeStateKeys } from '@dutydeck/shared';
import type Database from 'better-sqlite3';
import { cachedStatement } from '../statement-cache.js';
import { transcriptSourceObservationSchema, type RuntimeControlClaim, type TranscriptSourceObservation, taskExecutionSchemas, type DriverResource, type SessionInsightRepository, type SessionInsightLiveSourcesWriter } from '@dutydeck/shared';
import type { OpenControl } from '../database-control.js';
import { fail, type InsightCore } from './common.js';

/** 决定 bindingRevision 的来源身份字段；capturedAt / observationId 重复上报不构成实质变化。 */
function sourceFingerprint(observation: TranscriptSourceObservation): string {
  return JSON.stringify([
    observation.sourceKey,
    observation.client,
    observation.launchKind,
    observation.proofKind,
    observation.dataRoot,
    observation.cwd ?? null,
    observation.nativeSessionId ?? null,
    observation.verifiedPath ?? null,
    observation.identityProof ?? null,
    observation.sourceSessionKey ?? null,
    observation.streamIdentity ?? null,
    observation.nativeContextRef ?? null
  ]);
}

export function createInsightSourceMethods(db: Database.Database, control: OpenControl, core: InsightCore): Pick<SessionInsightRepository, 'bindSources' | 'appendHistoricalProof' | 'listSources' | 'listNativeSessionIds'> {
  const { getSessionRunId, ensureRefreshRow } = core;
  const readResourceRow = (resourceId: string): DriverResource | undefined => {
    const row = cachedStatement(db, 'SELECT json FROM driver_resources WHERE id = ?').get(resourceId) as
      | { json: string }
      | undefined;
    return row ? (taskExecutionSchemas.resource.parse(JSON.parse(row.json)) as DriverResource) : undefined;
  };

  /**
   * live 来源校验：session 当前 activeRun、driver 资源准确归属和 identity；
   * ACP live 引用须匹配当前 native selection，originRunId 允许早于 activeRunId。
   * 必须在已经 BEGIN IMMEDIATE 且通过 validateClaim 的事务内调用。
   */
  const validateLiveObservation = (observation: TranscriptSourceObservation): void => {
    // live writer 接受运行时直接观察（launch_observed）与弱推断（inferred），
    // 但历史核验结论只能走 appendHistoricalProof，不能借 live claim 写入。
    if (observation.proofKind === 'historical_verified') {
      fail('INSIGHT_INVALID_PROOF', 'Live source writer cannot record historical_verified proof');
    }
    // 该观察必须来自 session 的当前 run；旧 run 的迟到回调不能再写 live 观察。
    if (getSessionRunId(observation.sessionId) !== observation.activeRunId) {
      fail('INSIGHT_STALE_RUN', 'Observation run is no longer the active run for this session');
    }

    // driver 身份锚点有三种真实形状（与 agent-runtime LocalDriverLedger / ControlledDriverResources 对齐）：
    //  - controlled lifecycle：lifecycle operation 行（id 是独立 operation id），其 json.driverInstanceId
    //    才是 context.driverInstanceId；reattach 复用旧资源时 runId 可早于当前 run；
    //  - controlled restore：ACP restart/resume 复用既有 native context 时，ControlledDriverResources 在
    //    新 run 建一条 kind='operation' + operationScope.kind='strict-context-restore' 的 created 行，
    //    driverInstanceId 是新 driver，operationScope.context 是当前 selection（originRunId 保留旧 run）；
    //  - local-only（PTY 默认）：一个 kind='local_only' 子资源，其行 id 即 context.driverInstanceId，
    //    identity 在子资源上，父是一个无 operationScope 的 created operation。
    // 先取该 session 最新（最大 rowid）有效锚点，再比对其 driver 标识是否为上报 driver：
    // 同 run / 新 run 换了新 driver（含 restore）后，最新锚点不再属于旧 driver，旧 driver 迟到回调据此被拒。
    const latest = db
      .prepare(
        `SELECT id, json FROM driver_resources
         WHERE session_id = ?
           AND json_extract(json, '$.stage') = 'created'
           AND (
             (json_extract(json, '$.kind') = 'operation'
               AND json_extract(json, '$.operationScope.kind') IN ('lifecycle', 'strict-context-restore'))
             OR (json_extract(json, '$.kind') = 'local_only'
               AND json_extract(json, '$.identity.identityId') IS NOT NULL)
           )
         ORDER BY rowid DESC LIMIT 1`
      )
      .get(observation.sessionId) as { id: string; json: string } | undefined;
    if (!latest) {
      fail('RESOURCE_IDENTITY_CONFLICT', 'Session has no current created driver resource');
    }
    const anchorResource = taskExecutionSchemas.resource.parse(JSON.parse(latest.json)) as DriverResource;
    const anchorDriverId =
      anchorResource.kind === 'local_only' ? latest.id : (anchorResource.driverInstanceId ?? undefined);
    if (!anchorDriverId || anchorDriverId !== observation.driverInstanceId) {
      fail('RESOURCE_IDENTITY_CONFLICT', 'Observation comes from a driver instance replaced by a newer driver');
    }
    if (anchorResource.sessionId !== observation.sessionId) {
      fail('RESOURCE_IDENTITY_CONFLICT', 'Observation driver resource is not owned by this session');
    }
    const anchorScopeKind = anchorResource.operationScope?.kind;
    if (anchorResource.kind === 'local_only') {
      // local-only 子资源必须属于当前 run，且有已核验 identity 与 created 的 operation 父资源。
      if (anchorResource.runId !== observation.activeRunId) {
        fail('INSIGHT_STALE_RUN', 'Local-only driver resource belongs to a previous run');
      }
      if (!anchorResource.identity?.identityId) {
        fail('RESOURCE_IDENTITY_CONFLICT', 'Local-only driver resource has no verified identity');
      }
      const parentId = anchorResource.parentResourceId;
      if (!parentId) {
        fail('RESOURCE_IDENTITY_CONFLICT', 'Local-only driver resource has no lifecycle operation parent');
      }
      const parent = readResourceRow(parentId);
      if (
        !parent ||
        parent.kind !== 'operation' ||
        parent.sessionId !== observation.sessionId ||
        parent.stage !== 'created'
      ) {
        fail('RESOURCE_IDENTITY_CONFLICT', 'Local-only driver parent operation is missing or not created');
      }
    } else if (anchorScopeKind === 'strict-context-restore') {
      // controlled restore operation 是新 run 上的当前 driver：runId 必须等于当前 active run，
      // 且其 operationScope.context 必须就是当前 native selection——以此精确绑定，不接受任意 operation。
      if (anchorResource.runId !== observation.activeRunId) {
        fail('INSIGHT_STALE_RUN', 'Restore driver resource belongs to a previous run');
      }
      const scopeContext = anchorResource.operationScope?.context as
        | { resourceId: string; identityId: string; originRunId: string }
        | undefined;
      if (!scopeContext) {
        fail('RESOURCE_IDENTITY_CONFLICT', 'Restore driver resource has no bound native context');
      }
      const restoreSelectionRow = db
        .prepare('SELECT value FROM configs WHERE key = ?')
        .get(runtimeStateKeys.nativeContext.key(observation.sessionId)) as { value: string } | undefined;
      if (!restoreSelectionRow) {
        fail('NATIVE_CONTEXT_SELECTION_CONFLICT', 'No current native selection for restored driver');
      }
      const restoreSelection = taskExecutionSchemas.nativeSelectionSchema.parse(
        JSON.parse(restoreSelectionRow.value)
      ) as { context: { resourceId: string; identityId: string; originRunId: string } };
      if (
        scopeContext.resourceId !== restoreSelection.context.resourceId ||
        scopeContext.identityId !== restoreSelection.context.identityId ||
        scopeContext.originRunId !== restoreSelection.context.originRunId
      ) {
        fail('NATIVE_CONTEXT_SELECTION_CONFLICT', 'Restore driver is not bound to the current native selection');
      }
    }
    // controlled lifecycle operation 在 reattach 时复用旧资源，其 runId 允许早于当前 run，
    // 当前 run 有效性已由 sessions.run_id 与 native selection 检查保证。

    const ref = observation.nativeContextRef as
      | { resourceId: string; identityId: string; originRunId: string }
      | undefined;
    if (ref) {
      // ACP live 引用须匹配当前 native selection（resourceId + identityId）；originRunId 可旧。
      const selectionRow = db
        .prepare('SELECT value FROM configs WHERE key = ?')
        .get(runtimeStateKeys.nativeContext.key(observation.sessionId)) as { value: string } | undefined;
      if (!selectionRow) {
        fail('NATIVE_CONTEXT_SELECTION_CONFLICT', 'No current native selection for this session');
      }
      const selection = taskExecutionSchemas.nativeSelectionSchema.parse(JSON.parse(selectionRow.value)) as {
        runId: string;
        context: { resourceId: string; identityId: string; originRunId: string };
      };
      // selection.runId 跟随当前 run（replaceSessionRun 会更新它），必须等于本次观察的 activeRunId。
      if (selection.runId !== observation.activeRunId) {
        fail('NATIVE_CONTEXT_SELECTION_CONFLICT', 'Current native selection belongs to a different run');
      }
      if (
        ref.resourceId !== selection.context.resourceId ||
        ref.identityId !== selection.context.identityId ||
        ref.originRunId !== selection.context.originRunId
      ) {
        fail('NATIVE_CONTEXT_SELECTION_CONFLICT', 'Observation native reference does not match current selection');
      }
      const native = readResourceRow(ref.resourceId);
      if (
        !native ||
        native.sessionId !== observation.sessionId ||
        native.runId !== ref.originRunId ||
        native.purpose !== 'acp_native_context' ||
        native.stage !== 'created' ||
        native.identity?.identityId !== ref.identityId
      ) {
        fail('NATIVE_CONTEXT_IDENTITY_CONFLICT', 'Observation native resource ownership or identity is invalid');
      }
      // 注：observation.nativeSessionId 与权威 NativeContextIdentity.locator（acpxRecordId/
      // backendSessionId/agentSessionId）的客户端专属映射属于 T3 resolver 的身份核验职责；
      // storage 不猜测 backendSessionId 是否等于 CLI 原生日志 session id。
    }
  };

  /**
   * 不可变追加一条来源观察。幂等 / 冲突 / bindingRevision 规则见设计 3.2。
   * live 参数为 true 时必须已通过 claim 校验并完成 live 资源核验。
   */
  const insertObservation = (observation: TranscriptSourceObservation, live: boolean): void => {
    const parsed = transcriptSourceObservationSchema.parse(observation);
    // 历史核验结论不能借 live claim 写入；历史路径也不能冒充 launch_observed。
    // inferred 是两条路径都可能产生的弱证据，二者都允许。
    if (live && parsed.proofKind === 'historical_verified') {
      fail('INSIGHT_INVALID_PROOF', 'Live source writer cannot record historical_verified proof');
    }
    if (!live && parsed.proofKind === 'launch_observed') {
      fail('INSIGHT_INVALID_PROOF', 'Historical proof must not impersonate launch_observed');
    }
    // 历史证据也必须属于已知 session（外键约束之外给出确定错误）。
    getSessionRunId(parsed.sessionId);

    const payloadJson = JSON.stringify(parsed);
    const existing = db
      .prepare('SELECT private_payload_json FROM insight_sources WHERE observation_id = ?')
      .get(parsed.observationId) as { private_payload_json: string } | undefined;
    if (existing) {
      if (existing.private_payload_json !== payloadJson) {
        fail('INSIGHT_OBSERVATION_CONFLICT', 'Observation with same id but different immutable payload already exists');
      }
      return; // 同 ID 同 payload 幂等。
    }

    cachedStatement(db, `INSERT INTO insight_sources
         (observation_id, session_id, run_id, driver_instance_id, source_key, proof_kind, private_payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      parsed.observationId,
      parsed.sessionId,
      parsed.activeRunId,
      parsed.driverInstanceId,
      parsed.sourceKey ?? null,
      parsed.proofKind,
      payloadJson,
      parsed.capturedAt
    );

    // 只有绑定了 sourceKey 的来源才参与 bindingRevision；未绑定记录不能进解析请求。
    if (parsed.sourceKey) {
      const fingerprint = sourceFingerprint(parsed);
      const previous = db
        .prepare(
          `SELECT private_payload_json FROM insight_sources
           WHERE session_id = ? AND source_key = ? AND observation_id != ?
           ORDER BY created_at DESC, rowid DESC LIMIT 1`
        )
        .get(parsed.sessionId, parsed.sourceKey, parsed.observationId) as
        | { private_payload_json: string }
        | undefined;
      const previousFingerprint = previous
        ? sourceFingerprint(
            transcriptSourceObservationSchema.parse(JSON.parse(previous.private_payload_json))
          )
        : null;
      if (previousFingerprint !== fingerprint) {
        const row = ensureRefreshRow(parsed.sessionId);
        cachedStatement(db, 'UPDATE insight_refresh SET binding_revision = binding_revision + 1 WHERE session_id = ?').run(
          row.session_id
        );
      }
    }
  };

  const appendObservedImmediate = db.transaction((observation: TranscriptSourceObservation, claim: RuntimeControlClaim) => {
    // 同步 BEGIN IMMEDIATE 内先校验 claim，再校验 activeRun / 资源归属 / identity。
    control.validateClaim(db, claim);
    validateLiveObservation(observation);
    insertObservation(observation, true);
  });

  const appendObservedRun = (observation: TranscriptSourceObservation, claim: RuntimeControlClaim): void => {
    appendObservedImmediate.immediate(observation, claim);
  };

  return {
    bindSources(claim: RuntimeControlClaim): SessionInsightLiveSourcesWriter {
      return {
        appendObserved(observation: TranscriptSourceObservation): void {
          appendObservedRun(observation, claim);
        }
      };
    },

    appendHistoricalProof(proof: TranscriptSourceObservation): void {
      db.transaction(() => insertObservation(proof, false)).immediate();
    },

    listNativeSessionIds(): string[] {
      return (db.prepare("SELECT DISTINCT json_extract(private_payload_json, '$.nativeSessionId') AS id FROM insight_sources").all() as Array<{ id: string | null }>)
        .flatMap(row => row.id ? [row.id] : []);
    },

    listSources(sessionId: string): TranscriptSourceObservation[] {
      const rows = db
        .prepare(
          'SELECT private_payload_json FROM insight_sources WHERE session_id = ? ORDER BY created_at ASC, rowid ASC'
        )
        .all(sessionId) as Array<{ private_payload_json: string }>;
      return rows.map(row => transcriptSourceObservationSchema.parse(JSON.parse(row.private_payload_json)));
    },
  };
}
