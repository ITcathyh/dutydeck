import { makeId } from '@dutydeck/shared';
import { cachedStatement } from '../statement-cache.js';
import type Database from 'better-sqlite3';
import { collaborationBootstrapSchema, collaborationSnapshotSchema, listObservationsOptionsSchema, observeCollaborationInputSchema, type CollaborationBootstrap, type CollaborationObservation, type CollaborationRepository, type CollaborationScope, type CollaborationSnapshot, type ListObservationsOptions, type ObserveCollaborationInput } from '@dutydeck/shared';
import { DEFAULT_OBSERVATION_WINDOW, getOrCreateScope, nextContextSequence, type ObservationRow, rowToObservation, toObservation, type SettingsRow, rowToSettings, type BootstrapRow, rowToBootstrap, type FollowupRow, rowToFollowup, type MandateRow, rowToMandate, defaultSettings, pruneExpiredDecisions, clampLimit } from './rows.js';

export function createObservationMethods(sqlite: Database.Database): Pick<CollaborationRepository, 'observe' | 'listObservations' | 'snapshot' | 'getBootstrap' | 'saveBootstrap' | 'pruneObservations'> {
  return {
    async observe(
      input: ObserveCollaborationInput
    ): Promise<{ observation: CollaborationObservation; created: boolean; changed: boolean; contextRevision: number }> {
      const validatedInput = observeCollaborationInputSchema.parse(input);
      const scope = validatedInput.scope;

      return sqlite.transaction(() => {
        const existingRow = sqlite
          .prepare('SELECT * FROM collaboration_observations WHERE app_id = ? AND chat_id = ? AND source = ? AND event_id = ?')
          .get(scope.appId, scope.chatId, validatedInput.source, validatedInput.eventId) as ObservationRow | undefined;

        if (existingRow) {
          const existing = rowToObservation(existingRow);

          // Only receivedAt differs (delivery redelivery): receivedAt is excluded from
          // the change comparison, so sequence/contextRevision do not advance.
          const hasContentChanged =
            existing.text !== validatedInput.text ||
            (existing.senderId ?? null) !== (validatedInput.senderId ?? null) ||
            existing.senderKind !== validatedInput.senderKind ||
            (existing.threadId ?? null) !== (validatedInput.threadId ?? null) ||
            (existing.messageId ?? null) !== (validatedInput.messageId ?? null) ||
            JSON.stringify(existing.refs) !== JSON.stringify(validatedInput.refs) ||
            existing.origin !== validatedInput.origin ||
            JSON.stringify(existing.missing) !== JSON.stringify(validatedInput.missing) ||
            existing.occurredAt !== validatedInput.occurredAt;

          // History backfill race: an already-live observation must never be touched
          // by a history re-read. Return it atomically, unchanged — stale history must
          // not overwrite newer live text/identity/refs, and no sequence advances.
          if ((existing.origin === 'live' && validatedInput.origin === 'history') || !hasContentChanged) {
            const currentCounter = getOrCreateScope(sqlite, scope);
            return {
              observation: existing,
              created: false,
              changed: false,
              contextRevision: currentCounter.context_revision
            };
          }

          // Genuine live/external edit: move the row to the next monotonic sequence.
          const newRevision = existing.revision + 1;
          const newSeq = nextContextSequence(sqlite, scope);

          cachedStatement(sqlite, `
            UPDATE collaboration_observations SET
              sequence = ?,
              occurred_at = ?,
              received_at = ?,
              sender_id = ?,
              sender_kind = ?,
              thread_id = ?,
              message_id = ?,
              text = ?,
              refs_json = ?,
              origin = ?,
              missing_json = ?,
              revision = ?
            WHERE id = ?
          `).run(
            newSeq,
            validatedInput.occurredAt,
            validatedInput.receivedAt,
            validatedInput.senderId ?? null,
            validatedInput.senderKind,
            validatedInput.threadId ?? null,
            validatedInput.messageId ?? null,
            validatedInput.text,
            JSON.stringify(validatedInput.refs),
            validatedInput.origin,
            JSON.stringify(validatedInput.missing),
            newRevision,
            existing.id
          );

          const updatedObs = toObservation(existing.id, scope, newSeq, validatedInput, newRevision);

          return {
            observation: updatedObs,
            created: false,
            changed: true,
            contextRevision: newSeq
          };
        }

        const seq = nextContextSequence(sqlite, scope);
        const id = validatedInput.id ?? makeId('obs');
        const revision = 1;

        cachedStatement(sqlite, `
          INSERT INTO collaboration_observations (
            id, app_id, chat_id, sequence, source, event_id, occurred_at, received_at,
            sender_id, sender_kind, thread_id, message_id, text, refs_json, origin, missing_json, revision
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id,
          scope.appId,
          scope.chatId,
          seq,
          validatedInput.source,
          validatedInput.eventId,
          validatedInput.occurredAt,
          validatedInput.receivedAt,
          validatedInput.senderId ?? null,
          validatedInput.senderKind,
          validatedInput.threadId ?? null,
          validatedInput.messageId ?? null,
          validatedInput.text,
          JSON.stringify(validatedInput.refs),
          validatedInput.origin,
          JSON.stringify(validatedInput.missing),
          revision
        );

        const createdObs = toObservation(id, scope, seq, validatedInput, revision);

        return {
          observation: createdObs,
          created: true,
          changed: true,
          contextRevision: seq
        };
      })();
    },

    async listObservations(
      scope: CollaborationScope,
      options: ListObservationsOptions = {}
    ): Promise<CollaborationObservation[]> {
      const validatedOptions = listObservationsOptionsSchema.parse(options);
      const limit = Math.max(1, Math.min(1000, validatedOptions.limit ?? 100));

      const conditions: string[] = ['app_id = ?', 'chat_id = ?'];
      const params: unknown[] = [scope.appId, scope.chatId];

      if (validatedOptions.afterSequence !== undefined) {
        conditions.push('sequence > ?');
        params.push(validatedOptions.afterSequence);
      }
      if (validatedOptions.threadId !== undefined) {
        conditions.push('thread_id = ?');
        params.push(validatedOptions.threadId);
      }

      params.push(limit);
      const query = `
        SELECT * FROM collaboration_observations
        WHERE ${conditions.join(' AND ')}
        ORDER BY sequence ASC
        LIMIT ?
      `;
      const rows = sqlite.prepare(query).all(...params) as ObservationRow[];
      return rows.map(rowToObservation);
    },

    async snapshot(scope: CollaborationScope, limit?: number): Promise<CollaborationSnapshot> {
      const obsLimit = clampLimit(limit, DEFAULT_OBSERVATION_WINDOW);

      return sqlite.transaction(() => {
        const counter = getOrCreateScope(sqlite, scope);
        const settingsRow = sqlite
          .prepare('SELECT * FROM collaboration_settings WHERE app_id = ? AND chat_id = ?')
          .get(scope.appId, scope.chatId) as SettingsRow | undefined;
        const settings = settingsRow
          ? rowToSettings(settingsRow)
          : defaultSettings(scope);

        const obsRowsDesc = cachedStatement(sqlite, `
          SELECT * FROM collaboration_observations
          WHERE app_id = ? AND chat_id = ?
          ORDER BY sequence DESC
          LIMIT ?
        `).all(scope.appId, scope.chatId, obsLimit) as ObservationRow[];
        const observations = obsRowsDesc.reverse().map(rowToObservation);

        const followupRows = cachedStatement(sqlite, `
          SELECT * FROM collaboration_followups
          WHERE app_id = ? AND chat_id = ? AND status = 'open'
          ORDER BY created_at ASC
        `).all(scope.appId, scope.chatId) as FollowupRow[];
        const followups = followupRows.map(rowToFollowup);

        const mandateRows = cachedStatement(sqlite, `
          SELECT * FROM collaboration_mandates
          WHERE app_id = ? AND chat_id = ? AND status IN ('active', 'paused')
          ORDER BY created_at ASC
        `).all(scope.appId, scope.chatId) as MandateRow[];
        const mandates = mandateRows.map(rowToMandate);

        const bootstrapRow = cachedStatement(sqlite, `
          SELECT * FROM collaboration_bootstraps
          WHERE app_id = ? AND chat_id = ?
        `).get(scope.appId, scope.chatId) as BootstrapRow | undefined;
        const bootstrap = bootstrapRow ? rowToBootstrap(bootstrapRow) : undefined;

        return collaborationSnapshotSchema.parse({
          scope,
          contextRevision: counter.context_revision,
          settings,
          observations,
          followups,
          mandates,
          bootstrap
        });
      })();
    },

    async getBootstrap(scope: CollaborationScope): Promise<CollaborationBootstrap | undefined> {
      const row = sqlite
        .prepare('SELECT * FROM collaboration_bootstraps WHERE app_id = ? AND chat_id = ?')
        .get(scope.appId, scope.chatId) as BootstrapRow | undefined;
      return row ? rowToBootstrap(row) : undefined;
    },

    async saveBootstrap(input: CollaborationBootstrap): Promise<CollaborationBootstrap> {
      const validated = collaborationBootstrapSchema.parse(input);
      cachedStatement(sqlite, `
        INSERT INTO collaboration_bootstraps (
          app_id, chat_id, status, cursor, last_event_at, missing_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(app_id, chat_id) DO UPDATE SET
          status = excluded.status,
          cursor = excluded.cursor,
          last_event_at = excluded.last_event_at,
          missing_json = excluded.missing_json,
          updated_at = excluded.updated_at
      `).run(
        validated.scope.appId,
        validated.scope.chatId,
        validated.status,
        validated.cursor ?? null,
        validated.lastEventAt ?? null,
        JSON.stringify(validated.missing),
        validated.updatedAt
      );
      return validated;
    },

    async pruneObservations(before: string, scope?: CollaborationScope): Promise<number> {
      const scoped = scope ? ' AND app_id = ? AND chat_id = ?' : '';
      const scopeArgs = scope ? [scope.appId, scope.chatId] : [];
      return sqlite.transaction(() => {
        const pruned = cachedStatement(sqlite, `DELETE FROM collaboration_observations WHERE occurred_at < ?${scoped}`).run(before, ...scopeArgs).changes;
        pruneExpiredDecisions(sqlite, before, scoped, scopeArgs);
        return pruned;
      }).immediate();
    },
  };
}
