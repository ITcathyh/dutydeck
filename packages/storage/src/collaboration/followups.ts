import { makeId } from '@dutydeck/shared';
import { cachedStatement } from '../statement-cache.js';
import type Database from 'better-sqlite3';
import { RuntimeError, createFollowupInputSchema, updateFollowupInputSchema, type CollaborationFollowup, type CollaborationRepository, type CollaborationScope, type CreateFollowupInput, type UpdateFollowupInput, now } from '@dutydeck/shared';
import { summarize, nextContextSequence, recordActivity, type FollowupRow, rowToFollowup, loadFollowup } from './rows.js';

export function createFollowupMethods(sqlite: Database.Database): Pick<CollaborationRepository, 'createFollowup' | 'getFollowup' | 'listFollowups' | 'updateFollowup'> {
  return {
    async createFollowup(input: CreateFollowupInput): Promise<CollaborationFollowup> {
      const validated = createFollowupInputSchema.parse(input);
      const scope = validated.scope;
      const id = validated.id ?? makeId('fol');
      const createdAt = now();
      const updatedAt = createdAt;
      const revision = 1;

      return sqlite.transaction(() => {
        cachedStatement(sqlite, `
          INSERT INTO collaboration_followups (
            id, app_id, chat_id, revision, goal, status, progress, steps_json,
            owner_id, due_at, result, source_refs_json, task_ids_json, external_refs_json,
            fields_json, created_by, updated_by, provenance, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id,
          scope.appId,
          scope.chatId,
          revision,
          validated.goal,
          validated.status,
          validated.progress,
          JSON.stringify(validated.steps),
          validated.ownerId ?? null,
          validated.dueAt ?? null,
          validated.result ?? null,
          JSON.stringify(validated.sourceRefs),
          JSON.stringify(validated.taskIds),
          JSON.stringify(validated.externalRefs),
          JSON.stringify(validated.fields),
          validated.createdBy,
          validated.updatedBy ?? validated.createdBy,
          validated.provenance,
          createdAt,
          updatedAt
        );

        recordActivity(sqlite, {
          id: makeId('act'),
          scope,
          entityKind: 'followup',
          entityId: id,
          revision,
          actorId: validated.createdBy,
          sourceRefs: validated.sourceRefs,
          provenance: validated.provenance,
          summary: summarize('Created followup: ', validated.goal),
          createdAt
        });

        nextContextSequence(sqlite, scope);

        return loadFollowup(sqlite, id);
      })();
    },

    async getFollowup(scope: CollaborationScope, id: string): Promise<CollaborationFollowup | undefined> {
      const row = sqlite
        .prepare('SELECT * FROM collaboration_followups WHERE id = ? AND app_id = ? AND chat_id = ?')
        .get(id, scope.appId, scope.chatId) as FollowupRow | undefined;
      return row ? rowToFollowup(row) : undefined;
    },

    async listFollowups(scope: CollaborationScope): Promise<CollaborationFollowup[]> {
      const rows = sqlite
        .prepare('SELECT * FROM collaboration_followups WHERE app_id = ? AND chat_id = ? ORDER BY created_at ASC')
        .all(scope.appId, scope.chatId) as FollowupRow[];
      return rows.map(rowToFollowup);
    },

    async updateFollowup(
      scope: CollaborationScope,
      id: string,
      patch: UpdateFollowupInput,
      actorId: string
    ): Promise<CollaborationFollowup> {
      const validatedPatch = updateFollowupInputSchema.parse(patch);

      return sqlite.transaction(() => {
        const row = sqlite
          .prepare('SELECT * FROM collaboration_followups WHERE id = ?')
          .get(id) as FollowupRow | undefined;

        if (!row || row.app_id !== scope.appId || row.chat_id !== scope.chatId) {
          throw new RuntimeError('COLLABORATION_NOT_FOUND', `Followup '${id}' not found in scope`, 404);
        }

        const existing = rowToFollowup(row);
        if (validatedPatch.expectedRevision !== existing.revision) {
          throw new RuntimeError(
            'COLLABORATION_REVISION_CONFLICT',
            `Followup revision conflict: expected ${validatedPatch.expectedRevision}, current ${existing.revision}`,
            409
          );
        }

        const newRevision = existing.revision + 1;
        const updatedAt = now();
        const goal = validatedPatch.goal ?? existing.goal;
        const status = validatedPatch.status ?? existing.status;
        const progress = validatedPatch.progress ?? existing.progress;
        const steps = validatedPatch.steps ?? existing.steps;
        const ownerId = validatedPatch.ownerId !== undefined ? (validatedPatch.ownerId ?? undefined) : existing.ownerId;
        const dueAt = validatedPatch.dueAt !== undefined ? (validatedPatch.dueAt ?? undefined) : existing.dueAt;
        const result = validatedPatch.result !== undefined ? (validatedPatch.result ?? undefined) : existing.result;
        const sourceRefs = validatedPatch.sourceRefs ?? existing.sourceRefs;
        const taskIds = validatedPatch.taskIds ?? existing.taskIds;
        const externalRefs = validatedPatch.externalRefs ?? existing.externalRefs;
        const fields = validatedPatch.fields ?? existing.fields;
        const provenance = validatedPatch.provenance ?? existing.provenance;

        cachedStatement(sqlite, `
          UPDATE collaboration_followups SET
            revision = ?,
            goal = ?,
            status = ?,
            progress = ?,
            steps_json = ?,
            owner_id = ?,
            due_at = ?,
            result = ?,
            source_refs_json = ?,
            task_ids_json = ?,
            external_refs_json = ?,
            fields_json = ?,
            updated_by = ?,
            provenance = ?,
            updated_at = ?
          WHERE id = ?
        `).run(
          newRevision,
          goal,
          status,
          progress,
          JSON.stringify(steps),
          ownerId ?? null,
          dueAt ?? null,
          result ?? null,
          JSON.stringify(sourceRefs),
          JSON.stringify(taskIds),
          JSON.stringify(externalRefs),
          JSON.stringify(fields),
          actorId,
          provenance,
          updatedAt,
          id
        );

        recordActivity(sqlite, {
          id: makeId('act'),
          scope,
          entityKind: 'followup',
          entityId: id,
          revision: newRevision,
          actorId,
          sourceRefs,
          provenance,
          summary: summarize('Updated followup: ', goal),
          createdAt: updatedAt
        });

        nextContextSequence(sqlite, scope);

        return loadFollowup(sqlite, id);
      })();
    },
  };
}
