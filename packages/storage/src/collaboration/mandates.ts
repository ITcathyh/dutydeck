import { makeId } from '@dutydeck/shared';
import { cachedStatement } from '../statement-cache.js';
import type Database from 'better-sqlite3';
import { RuntimeError, createMandateInputSchema, updateMandateInputSchema, type CollaborationMandate, type CollaborationRepository, type CollaborationScope, type CreateMandateInput, type UpdateMandateInput, now } from '@dutydeck/shared';
import { summarize, nextContextSequence, recordActivity, type MandateRow, rowToMandate, loadMandate } from './rows.js';

export function createMandateMethods(sqlite: Database.Database): Pick<CollaborationRepository, 'createMandate' | 'getMandate' | 'listMandates' | 'updateMandate'> {
  return {
    async createMandate(input: CreateMandateInput): Promise<CollaborationMandate> {
      const validated = createMandateInputSchema.parse(input);
      const scope = validated.scope;
      const id = validated.id ?? makeId('man');
      const createdAt = now();
      const updatedAt = createdAt;
      const revision = 1;

      return sqlite.transaction(() => {
        if (validated.followupId) {
          const followupExists = sqlite
            .prepare('SELECT 1 FROM collaboration_followups WHERE id = ? AND app_id = ? AND chat_id = ?')
            .get(validated.followupId, scope.appId, scope.chatId);
          if (!followupExists) {
            throw new RuntimeError(
              'COLLABORATION_NOT_FOUND',
              `Followup '${validated.followupId}' not found in mandate scope`,
              404
            );
          }
        }

        cachedStatement(sqlite, `
          INSERT INTO collaboration_mandates (
            id, app_id, chat_id, revision, goal, status, requester_id, source_refs_json,
            followup_id, schedule_definition_id, mode, prompt, condition, delivery_paused,
            catchup_policy, last_progress_revision, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id,
          scope.appId,
          scope.chatId,
          revision,
          validated.goal,
          validated.status,
          validated.requesterId,
          JSON.stringify(validated.sourceRefs),
          validated.followupId ?? null,
          validated.scheduleDefinitionId,
          validated.mode,
          validated.prompt,
          validated.condition,
          validated.deliveryPaused ? 1 : 0,
          validated.catchupPolicy,
          validated.lastProgressRevision ?? null,
          createdAt,
          updatedAt
        );

        recordActivity(sqlite, {
          id: makeId('act'),
          scope,
          entityKind: 'mandate',
          entityId: id,
          revision,
          actorId: validated.requesterId,
          sourceRefs: validated.sourceRefs,
          provenance: 'confirmed',
          summary: summarize('Created mandate: ', validated.goal),
          createdAt
        });

        nextContextSequence(sqlite, scope);

        return loadMandate(sqlite, id);
      })();
    },

    async getMandate(scope: CollaborationScope, id: string): Promise<CollaborationMandate | undefined> {
      const row = sqlite
        .prepare('SELECT * FROM collaboration_mandates WHERE id = ? AND app_id = ? AND chat_id = ?')
        .get(id, scope.appId, scope.chatId) as MandateRow | undefined;
      return row ? rowToMandate(row) : undefined;
    },

    async listMandates(scope?: CollaborationScope): Promise<CollaborationMandate[]> {
      if (scope) {
        const rows = sqlite
          .prepare('SELECT * FROM collaboration_mandates WHERE app_id = ? AND chat_id = ? ORDER BY created_at ASC')
          .all(scope.appId, scope.chatId) as MandateRow[];
        return rows.map(rowToMandate);
      }
      const rows = cachedStatement(sqlite, 'SELECT * FROM collaboration_mandates ORDER BY created_at ASC').all() as MandateRow[];
      return rows.map(rowToMandate);
    },

    async updateMandate(
      scope: CollaborationScope,
      id: string,
      patch: UpdateMandateInput,
      actorId: string
    ): Promise<CollaborationMandate> {
      const validatedPatch = updateMandateInputSchema.parse(patch);

      return sqlite.transaction(() => {
        const row = cachedStatement(sqlite, 'SELECT * FROM collaboration_mandates WHERE id = ?').get(id) as MandateRow | undefined;
        if (!row || row.app_id !== scope.appId || row.chat_id !== scope.chatId) {
          throw new RuntimeError('COLLABORATION_NOT_FOUND', `Mandate '${id}' not found in scope`, 404);
        }

        const existing = rowToMandate(row);
        if (validatedPatch.expectedRevision !== existing.revision) {
          throw new RuntimeError(
            'COLLABORATION_REVISION_CONFLICT',
            `Mandate revision conflict: expected ${validatedPatch.expectedRevision}, current ${existing.revision}`,
            409
          );
        }

        const followupId = validatedPatch.followupId !== undefined
          ? (validatedPatch.followupId ?? undefined)
          : existing.followupId;

        if (followupId) {
          const followupExists = sqlite
            .prepare('SELECT 1 FROM collaboration_followups WHERE id = ? AND app_id = ? AND chat_id = ?')
            .get(followupId, scope.appId, scope.chatId);
          if (!followupExists) {
            throw new RuntimeError(
              'COLLABORATION_NOT_FOUND',
              `Followup '${followupId}' not found in mandate scope`,
              404
            );
          }
        }

        const newRevision = existing.revision + 1;
        const updatedAt = now();
        const goal = validatedPatch.goal ?? existing.goal;
        const status = validatedPatch.status ?? existing.status;
        const scheduleDefinitionId = validatedPatch.scheduleDefinitionId ?? existing.scheduleDefinitionId;
        const mode = validatedPatch.mode ?? existing.mode;
        const prompt = validatedPatch.prompt ?? existing.prompt;
        const condition = validatedPatch.condition ?? existing.condition;
        const deliveryPaused = validatedPatch.deliveryPaused ?? existing.deliveryPaused;
        const catchupPolicy = validatedPatch.catchupPolicy ?? existing.catchupPolicy;
        const lastProgressRevision = validatedPatch.lastProgressRevision !== undefined
          ? (validatedPatch.lastProgressRevision ?? undefined)
          : existing.lastProgressRevision;
        const sourceRefs = validatedPatch.sourceRefs ?? existing.sourceRefs;

        cachedStatement(sqlite, `
          UPDATE collaboration_mandates SET
            revision = ?,
            goal = ?,
            status = ?,
            followup_id = ?,
            schedule_definition_id = ?,
            mode = ?,
            prompt = ?,
            condition = ?,
            delivery_paused = ?,
            catchup_policy = ?,
            last_progress_revision = ?,
            source_refs_json = ?,
            updated_at = ?
          WHERE id = ?
        `).run(
          newRevision,
          goal,
          status,
          followupId ?? null,
          scheduleDefinitionId,
          mode,
          prompt,
          condition,
          deliveryPaused ? 1 : 0,
          catchupPolicy,
          lastProgressRevision ?? null,
          JSON.stringify(sourceRefs),
          updatedAt,
          id
        );

        recordActivity(sqlite, {
          id: makeId('act'),
          scope,
          entityKind: 'mandate',
          entityId: id,
          revision: newRevision,
          actorId,
          sourceRefs,
          provenance: 'confirmed',
          summary: summarize('Updated mandate: ', goal),
          createdAt: updatedAt
        });

        nextContextSequence(sqlite, scope);

        return loadMandate(sqlite, id);
      })();
    },
  };
}
