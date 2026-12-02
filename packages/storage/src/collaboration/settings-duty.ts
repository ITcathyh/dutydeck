import { makeId } from '@dutydeck/shared';
import { cachedStatement } from '../statement-cache.js';
import type Database from 'better-sqlite3';
import { RuntimeError, collaborationDutySchema, collaborationSettingsSchema, updateCollaborationDutyInputSchema, updateCollaborationSettingsInputSchema, type CollaborationDuty, type CollaborationRepository, type CollaborationScope, type CollaborationSettings, type UpdateCollaborationDutyInput, type UpdateCollaborationSettingsInput, now } from '@dutydeck/shared';
import { retireLegacyDutyColumns } from '../scenario-legacy.js';
import { DEFAULT_SETTINGS_UPDATED_AT, nextContextSequence, recordActivity, type SettingsRow, rowToSettings, type DutyRow, rowToDuty, applyResponderAnnouncement, mergeScenarios, defaultSettings } from './rows.js';

export function createSettingsDutyMethods(sqlite: Database.Database): Pick<CollaborationRepository, 'getSettings' | 'updateSettings' | 'getDuty' | 'updateDuty'> {
  return {
    async getSettings(scope: CollaborationScope): Promise<CollaborationSettings> {
      const row = sqlite
        .prepare('SELECT * FROM collaboration_settings WHERE app_id = ? AND chat_id = ?')
        .get(scope.appId, scope.chatId) as SettingsRow | undefined;
      if (!row) {
        return defaultSettings(scope);
      }
      return rowToSettings(row);
    },

    async updateSettings(
      scope: CollaborationScope,
      patch: UpdateCollaborationSettingsInput,
      actorId: string
    ): Promise<CollaborationSettings> {
      const validatedPatch = updateCollaborationSettingsInputSchema.parse(patch);
      return sqlite.transaction(() => {
        const existingRow = sqlite
          .prepare('SELECT * FROM collaboration_settings WHERE app_id = ? AND chat_id = ?')
          .get(scope.appId, scope.chatId) as SettingsRow | undefined;
        const currentSettings = existingRow
          ? rowToSettings(existingRow)
          : defaultSettings(scope);

        if (validatedPatch.expectedRevision !== currentSettings.revision) {
          throw new RuntimeError(
            'COLLABORATION_REVISION_CONFLICT',
            `Settings revision conflict: expected ${validatedPatch.expectedRevision}, current ${currentSettings.revision}`,
            409
          );
        }

        const newRevision = currentSettings.revision + 1;
        const updatedTime = now();
        const newSettings = collaborationSettingsSchema.parse({
          scope,
          revision: newRevision,
          participation: validatedPatch.participation ?? currentSettings.participation,
          inheritParticipation: validatedPatch.inheritParticipation
            ?? (validatedPatch.participation === undefined ? currentSettings.inheritParticipation : false),
          instructions: validatedPatch.instructions ?? currentSettings.instructions,
          notificationsPaused: validatedPatch.notificationsPaused ?? currentSettings.notificationsPaused,
          maxProactivePerHour: validatedPatch.maxProactivePerHour ?? currentSettings.maxProactivePerHour,
          maxDecisionsPerHour: validatedPatch.maxDecisionsPerHour ?? currentSettings.maxDecisionsPerHour,
          retentionDays: validatedPatch.retentionDays ?? currentSettings.retentionDays,
          policyVersion: validatedPatch.policyVersion ?? currentSettings.policyVersion,
          updatedAt: updatedTime
        });

        cachedStatement(sqlite, `
          INSERT INTO collaboration_settings (
            app_id, chat_id, revision, participation, participation_inherited, instructions, notifications_paused,
            max_proactive_per_hour, max_decisions_per_hour, retention_days, policy_version, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(app_id, chat_id) DO UPDATE SET
            revision = excluded.revision,
            participation = excluded.participation,
            participation_inherited = excluded.participation_inherited,
            instructions = excluded.instructions,
            notifications_paused = excluded.notifications_paused,
            max_proactive_per_hour = excluded.max_proactive_per_hour,
            max_decisions_per_hour = excluded.max_decisions_per_hour,
            retention_days = excluded.retention_days,
            policy_version = excluded.policy_version,
            updated_at = excluded.updated_at
        `).run(
          scope.appId,
          scope.chatId,
          newSettings.revision,
          newSettings.participation,
          newSettings.inheritParticipation ? 1 : 0,
          newSettings.instructions,
          newSettings.notificationsPaused ? 1 : 0,
          newSettings.maxProactivePerHour,
          newSettings.maxDecisionsPerHour,
          newSettings.retentionDays,
          newSettings.policyVersion,
          newSettings.updatedAt
        );

        recordActivity(sqlite, {
          id: makeId('act'),
          scope,
          entityKind: 'settings',
          entityId: `${scope.appId}:${scope.chatId}`,
          revision: newRevision,
          actorId,
          sourceRefs: [],
          provenance: 'confirmed',
          summary: 'Updated collaboration settings',
          createdAt: updatedTime
        });

        nextContextSequence(sqlite, scope);
        return newSettings;
      })();
    },

    async getDuty(scope: CollaborationScope): Promise<CollaborationDuty> {
      const row = cachedStatement(sqlite, 'SELECT * FROM collaboration_duties WHERE app_id = ? AND chat_id = ?').get(scope.appId, scope.chatId) as DutyRow | undefined;
      return row ? rowToDuty(row) : collaborationDutySchema.parse({ scope, revision: 0, updatedAt: DEFAULT_SETTINGS_UPDATED_AT });
    },

    async updateDuty(scope: CollaborationScope, patch: UpdateCollaborationDutyInput, actorId: string): Promise<CollaborationDuty> {
      const validated = updateCollaborationDutyInputSchema.parse(patch);
      return sqlite.transaction(() => {
        const row = cachedStatement(sqlite, 'SELECT * FROM collaboration_duties WHERE app_id = ? AND chat_id = ?').get(scope.appId, scope.chatId) as DutyRow | undefined;
        const current = row ? rowToDuty(row) : undefined;
        const revision = current?.revision ?? 0;
        if (validated.expectedRevision !== revision) {
          throw new RuntimeError('COLLABORATION_REVISION_CONFLICT', `Duty revision conflict: expected ${validated.expectedRevision}, current ${revision}`, 409);
        }
        let responder = validated.responder === undefined ? current?.responder : validated.responder ?? undefined;
        let responderWatermark = current?.responderWatermark;
        if (validated.responderEvent) {
          const applied = applyResponderAnnouncement(current, validated.responderEvent);
          if (!applied.changed && validated.scenarios === undefined) return current ?? collaborationDutySchema.parse({ scope, revision: 0, updatedAt: DEFAULT_SETTINGS_UPDATED_AT });
          responder = applied.responder;
          responderWatermark = applied.responderWatermark;
        }
        const scenarios = mergeScenarios(current?.scenarios, validated.scenarios);
        const duty = collaborationDutySchema.parse({ scope, revision: revision + 1, ...(responder ? { responder } : {}),
          ...(responderWatermark ? { responderWatermark } : {}), ...(scenarios ? { scenarios } : {}), updatedAt: now() });
        cachedStatement(sqlite, `
          INSERT INTO collaboration_duties (app_id, chat_id, revision, responder_json, responder_watermark_json, scenarios_json, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(app_id, chat_id) DO UPDATE SET revision = excluded.revision, responder_json = excluded.responder_json,
            responder_watermark_json = excluded.responder_watermark_json, scenarios_json = excluded.scenarios_json, updated_by = excluded.updated_by, updated_at = excluded.updated_at
        `).run(scope.appId, scope.chatId, duty.revision, responder ? JSON.stringify(responder) : null, responderWatermark ? JSON.stringify(responderWatermark) : null,
          scenarios ? JSON.stringify(scenarios) : null, actorId.slice(0, 128), duty.updatedAt);
        retireLegacyDutyColumns(sqlite, scope, [...Object.keys(scenarios ?? {}), ...Object.keys(validated.scenarios ?? {})]);
        recordActivity(sqlite, { id: makeId('act'), scope, entityKind: 'settings', entityId: `${scope.appId}:${scope.chatId}:duty`.slice(0, 128), revision: duty.revision,
          actorId, sourceRefs: [], provenance: 'confirmed', summary: 'Updated group duty', createdAt: duty.updatedAt });
        return duty;
      })();
    },
  };
}
