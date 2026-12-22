import { actionTransition } from '@dutydeck/shared';
import { cachedStatement } from '../statement-cache.js';
import type Database from 'better-sqlite3';
import { RuntimeError, canonicalExecutionJson, markTruncated, collaborationActionSchema, beginActionInputSchema, updateActionInputSchema, type ActionStatus, type BeginActionInput, type CollaborationAction, type CollaborationActivity, type CollaborationRepository, type CollaborationScope, type ListedItems, type UpdateActionInput, type ScheduleActionFence, now } from '@dutydeck/shared';
import { scheduleWriterLeaseKey } from '../schedule-foundation.js';
import { type ActionRow, rowToAction, type ActivityRow, rowToActivity, clampLimit } from './rows.js';

export function createActionMethods(sqlite: Database.Database): Pick<CollaborationRepository, 'beginAction' | 'getAction' | 'getDeliveryPosition' | 'listActions' | 'listPendingActions' | 'updateAction' | 'listActivities'> {
  const assertScheduleWriter = (action: BeginActionInput | CollaborationAction, fence?: ScheduleActionFence, dispatch = false) => {
    if (!['schedule_agent', 'schedule_delivery', 'agent_execution'].includes(action.kind)) return;
    const conflict = () => new RuntimeError('SCHEDULE_LEASE_CONFLICT', 'Scheduled action requires its current occurrence writer', 409);
    if (!fence || !action.mandateId) throw conflict();
    const owner = cachedStatement(sqlite, `SELECT d.channel_bot_id, d.source_namespace, d.source_ownership, d.current_generation, d.state, m.status AS mandate_status, m.delivery_paused, COALESCE(s.notifications_paused, 0) AS notifications_paused, o.idempotency_key, o.generation
      FROM collaboration_mandates m JOIN schedule_definitions d ON d.id=m.schedule_definition_id
      JOIN schedule_occurrences o ON o.schedule_definition_id=d.id
      JOIN channel_bots b ON b.id=d.channel_bot_id
      LEFT JOIN collaboration_settings s ON s.app_id=m.app_id AND s.chat_id=m.chat_id
      WHERE m.id=? AND m.app_id=? AND m.chat_id=? AND o.id=? AND b.external_app_id=m.app_id AND d.chat_ref=m.chat_id AND m.requester_id=?`)
      .get(action.mandateId, action.scope.appId, action.scope.chatId, fence.occurrenceId, action.requesterId) as { delivery_paused: number; notifications_paused: number; current_generation: number; state: string; mandate_status: string; channel_bot_id: string; source_namespace: string; source_ownership: string; idempotency_key: string; generation: number } | undefined;
    if (!owner || owner.source_namespace !== 'collaboration' || owner.source_ownership !== 'dutydeck' || owner.generation !== action.scheduleGeneration || fence.leaseKey !== scheduleWriterLeaseKey(owner.channel_bot_id)) throw conflict();
    const expectedId = `collaboration_${action.kind === 'schedule_delivery' ? 'delivery' : 'agent'}_${owner.idempotency_key}`;
    if (action.kind === 'agent_execution') {
      const request = action.payload.request as { key?: string; sourcePayload?: { occurrenceId?: string }; sessionId?: string } | undefined;
      if (request?.key !== `collaboration:${expectedId}` || request.sourcePayload?.occurrenceId !== fence.occurrenceId || request.sessionId !== action.id || action.payload.sessionId !== action.id) throw conflict();
    } else if (action.id !== expectedId) throw conflict();
    const lease = cachedStatement(sqlite, 'SELECT state, holder_id, fence_token, expires_at FROM schedule_leases WHERE lease_key=?').get(fence.leaseKey) as { state: string; holder_id: string; fence_token: number; expires_at: string } | undefined;
    if (!lease || lease.state !== 'held' || lease.holder_id !== fence.holderId || lease.fence_token !== fence.fenceToken || !lease.expires_at || lease.expires_at <= fence.now) throw conflict();
    if (dispatch && (owner.current_generation !== owner.generation || owner.state !== 'enabled' || owner.mandate_status !== 'active' || action.kind === 'schedule_delivery' && (owner.delivery_paused || owner.notifications_paused))) throw new RuntimeError('COLLABORATION_EXECUTION_STALE', 'Schedule changed before dispatch', 409);
  };

  return {
    async beginAction(input: BeginActionInput, fence?: ScheduleActionFence): Promise<{ action: CollaborationAction; created: boolean }> {
      const validated = beginActionInputSchema.parse(input);
      const scope = validated.scope;

      return sqlite.transaction(() => {
        assertScheduleWriter(validated, fence);
        const existingRow = sqlite
          .prepare('SELECT * FROM collaboration_actions WHERE id = ?')
          .get(validated.id) as ActionRow | undefined;

        if (existingRow) {
          const existing = rowToAction(existingRow);
          const sameScope = existing.scope.appId === scope.appId && existing.scope.chatId === scope.chatId;
          const sameKind = existing.kind === validated.kind;
          const sameRequester = existing.requesterId === validated.requesterId;
          const sameDigest = existing.inputDigest === validated.inputDigest;
          const sameMandateId = (existing.mandateId ?? null) === (validated.mandateId ?? null);
          const sameMandateRevision = (existing.mandateRevision ?? null) === (validated.mandateRevision ?? null);
          const sameScheduleGeneration = (existing.scheduleGeneration ?? null) === (validated.scheduleGeneration ?? null);
          const sameContextRevision = (existing.contextRevision ?? null) === (validated.contextRevision ?? null);
          const sameFollowupRevision = (existing.followupRevision ?? null) === (validated.followupRevision ?? null);
          const samePayload = canonicalExecutionJson(existing.payload) === canonicalExecutionJson(JSON.parse(JSON.stringify(validated.payload)));

          const matches =
            sameScope &&
            sameKind &&
            sameRequester &&
            sameDigest &&
            sameMandateId &&
            sameMandateRevision &&
            sameScheduleGeneration &&
            sameContextRevision &&
            sameFollowupRevision &&
            samePayload;

          if (!matches) {
            throw new RuntimeError(
              'COLLABORATION_ACTION_CONFLICT',
              `Action '${validated.id}' exists with conflicting identity or payload parameters`,
              409
            );
          }

          return { action: existing, created: false };
        }

        const createdAt = now();
        const updatedAt = createdAt;
        const revision = 1;
        const status: ActionStatus = 'intent';

        cachedStatement(sqlite, `
          INSERT INTO collaboration_actions (
            id, app_id, chat_id, revision, kind, mandate_id, mandate_revision,
            schedule_generation, context_revision, followup_revision, requester_id,
            input_digest, payload_json, status, receipt, error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          validated.id,
          scope.appId,
          scope.chatId,
          revision,
          validated.kind,
          validated.mandateId ?? null,
          validated.mandateRevision ?? null,
          validated.scheduleGeneration ?? null,
          validated.contextRevision ?? null,
          validated.followupRevision ?? null,
          validated.requesterId,
          validated.inputDigest,
          JSON.stringify(validated.payload),
          status,
          null,
          null,
          createdAt,
          updatedAt
        );

        const createdAction = collaborationActionSchema.parse({
          id: validated.id,
          scope,
          revision,
          kind: validated.kind,
          mandateId: validated.mandateId,
          mandateRevision: validated.mandateRevision,
          scheduleGeneration: validated.scheduleGeneration,
          contextRevision: validated.contextRevision,
          followupRevision: validated.followupRevision,
          requesterId: validated.requesterId,
          inputDigest: validated.inputDigest,
          payload: validated.payload,
          status,
          createdAt,
          updatedAt
        });

        return { action: createdAction, created: true };
      })();
    },

    async getAction(scope: CollaborationScope, id: string): Promise<CollaborationAction | undefined> {
      const row = sqlite
        .prepare('SELECT * FROM collaboration_actions WHERE id = ? AND app_id = ? AND chat_id = ?')
        .get(id, scope.appId, scope.chatId) as ActionRow | undefined;
      return row ? rowToAction(row) : undefined;
    },

    async getDeliveryPosition(scope: CollaborationScope, actionId: string, since: string): Promise<number> {
      const row = cachedStatement(sqlite, `
        SELECT (SELECT COUNT(*) FROM collaboration_actions prior
          WHERE prior.app_id=current.app_id AND prior.chat_id=current.chat_id
            AND prior.kind IN ('participation.reply','schedule_delivery')
            AND prior.status IN ('intent','sending','unknown','succeeded') AND prior.created_at>=?
            AND prior.id!=current.id
            AND (prior.status!='intent' OR prior.created_at<current.created_at OR (prior.created_at=current.created_at AND prior.id<current.id))) AS position
        FROM collaboration_actions current WHERE current.id=? AND current.app_id=? AND current.chat_id=?
          AND current.kind IN ('participation.reply','schedule_delivery')
          AND current.status IN ('intent','sending','unknown','succeeded') AND current.created_at>=?
      `).get(since, actionId, scope.appId, scope.chatId, since) as { position: number } | undefined;
      return row?.position ?? -1;
    },

    async listActions(scope?: CollaborationScope, limit?: number): Promise<ListedItems<CollaborationAction>> {
      const maxLimit = clampLimit(limit, 50);
      const rows = (scope ? cachedStatement(sqlite, `
          SELECT * FROM collaboration_actions
          WHERE app_id = ? AND chat_id = ?
          ORDER BY created_at DESC
          LIMIT ?
        `).all(scope.appId, scope.chatId, maxLimit + 1) : cachedStatement(sqlite, `
        SELECT * FROM collaboration_actions
        ORDER BY created_at DESC
        LIMIT ?
      `).all(maxLimit + 1)) as ActionRow[];
      return markTruncated(rows.slice(0, maxLimit).map(rowToAction), rows.length > maxLimit);
    },

    async listPendingActions(appId: string, kind: string): Promise<CollaborationAction[]> {
      const rows = cachedStatement(sqlite, `
        SELECT * FROM collaboration_actions
        WHERE app_id = ? AND kind = ? AND status IN ('intent', 'sending', 'unknown')
        ORDER BY created_at ASC, id ASC
      `).all(appId, kind) as ActionRow[];
      return rows.map(rowToAction);
    },

    async updateAction(scope: CollaborationScope, id: string, patch: UpdateActionInput, fence?: ScheduleActionFence): Promise<CollaborationAction> {
      const validatedPatch = updateActionInputSchema.parse(patch);

      return sqlite.transaction(() => {
        const row = sqlite
          .prepare('SELECT * FROM collaboration_actions WHERE id = ?')
          .get(id) as ActionRow | undefined;
        if (!row || row.app_id !== scope.appId || row.chat_id !== scope.chatId) {
          throw new RuntimeError('COLLABORATION_NOT_FOUND', `Action '${id}' not found in scope`, 404);
        }

        const existing = rowToAction(row);
        assertScheduleWriter(existing, fence, validatedPatch.status === 'sending');
        const transition = actionTransition(existing, validatedPatch);
        if (!transition) return existing;
        const newRevision = transition.revision;
        const updatedAt = now();
        const { receipt, error } = transition;

        cachedStatement(sqlite, `
          UPDATE collaboration_actions SET
            revision = ?,
            status = ?,
            receipt = ?,
            error = ?,
            updated_at = ?
          WHERE id = ?
        `).run(newRevision, validatedPatch.status, receipt ?? null, error ?? null, updatedAt, id);

        return collaborationActionSchema.parse({
          id,
          scope,
          revision: newRevision,
          kind: existing.kind,
          mandateId: existing.mandateId,
          mandateRevision: existing.mandateRevision,
          scheduleGeneration: existing.scheduleGeneration,
          contextRevision: existing.contextRevision,
          followupRevision: existing.followupRevision,
          requesterId: existing.requesterId,
          inputDigest: existing.inputDigest,
          payload: existing.payload,
          status: validatedPatch.status,
          receipt,
          error,
          createdAt: existing.createdAt,
          updatedAt
        });
      })();
    },

    async listActivities(scope: CollaborationScope, limit?: number): Promise<ListedItems<CollaborationActivity>> {
      const maxLimit = clampLimit(limit, 50);
      const rows = cachedStatement(sqlite, `
        SELECT * FROM collaboration_activities
        WHERE app_id = ? AND chat_id = ?
        ORDER BY created_at DESC
        LIMIT ?
      `).all(scope.appId, scope.chatId, maxLimit + 1) as ActivityRow[];
      return markTruncated(rows.slice(0, maxLimit).map(rowToActivity), rows.length > maxLimit);
    }
  };
}
