import { cachedStatement } from '../statement-cache.js';
import type Database from 'better-sqlite3';
import { RuntimeError, markTruncated, collaborationDecisionSchema, collaborationFeedbackSchema, updateDecisionInputSchema, type CollaborationDecision, type CollaborationFeedback, type CollaborationRepository, type CollaborationScope, type ListedItems, type UpdateDecisionInput, SCENARIO_WINDOW_LIMIT, SCENARIO_RECORD } from '@dutydeck/shared';
import { legacyScenarioGate } from '../scenario-legacy.js';
import { type DecisionRow, rowToDecision, type FeedbackRow, rowToFeedback, clampLimit } from './rows.js';

export function createDecisionMethods(sqlite: Database.Database): Pick<CollaborationRepository, 'recordDecision' | 'getDecision' | 'listDecisions' | 'listScenarioRecords' | 'updateDecision' | 'addFeedback' | 'listFeedback'> {
  return {
    async recordDecision(input: CollaborationDecision): Promise<CollaborationDecision> {
      const validated = collaborationDecisionSchema.parse(input);
      const scope = validated.scope;

      return sqlite.transaction(() => {
        const existingRow = sqlite
          .prepare('SELECT * FROM collaboration_decisions WHERE id = ?')
          .get(validated.id) as DecisionRow | undefined;
        if (existingRow) {
          return rowToDecision(existingRow);
        }

        cachedStatement(sqlite, `
          INSERT INTO collaboration_decisions (
            id, app_id, chat_id, context_revision, policy_version, action, reason,
            evidence_ids_json, status, response, input_snapshot_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          validated.id,
          scope.appId,
          scope.chatId,
          validated.contextRevision,
          validated.policyVersion,
          validated.action,
          validated.reason,
          JSON.stringify(validated.evidenceIds),
          validated.status,
          validated.response ?? null,
          JSON.stringify(validated.inputSnapshot),
          validated.createdAt
        );

        return validated;
      })();
    },

    async getDecision(scope: CollaborationScope, id: string): Promise<CollaborationDecision | undefined> {
      const row = sqlite
        .prepare('SELECT * FROM collaboration_decisions WHERE id = ? AND app_id = ? AND chat_id = ?')
        .get(id, scope.appId, scope.chatId) as DecisionRow | undefined;
      return row ? rowToDecision(row) : undefined;
    },

    async listDecisions(scope: CollaborationScope, limit?: number): Promise<ListedItems<CollaborationDecision>> {
      const maxLimit = clampLimit(limit, 50);
      const rows = cachedStatement(sqlite, `
        SELECT * FROM collaboration_decisions
        WHERE app_id = ? AND chat_id = ?
        ORDER BY created_at DESC
        LIMIT ?
      `).all(scope.appId, scope.chatId, maxLimit + 1) as DecisionRow[];
      return markTruncated(rows.slice(0, maxLimit).map(rowToDecision), rows.length > maxLimit);
    },

    async listScenarioRecords(scope: CollaborationScope, query: { packId: string; since: string; limit: number }): Promise<ListedItems<CollaborationDecision>> {
      const limit = Math.min(SCENARIO_WINDOW_LIMIT, Math.max(1, Math.trunc(query.limit)));
      // 旧版本的记录 gate 不同（见 scenario-legacy.ts），读出时已映射成本包的场景记录。
      const rows = cachedStatement(sqlite, `
        SELECT * FROM collaboration_decisions
        WHERE app_id = ? AND chat_id = ? AND created_at >= ? AND action = 'act' AND status != 'failed'
          AND ((json_extract(input_snapshot_json, '$.gate') = ? AND json_extract(input_snapshot_json, '$.scenario.packId') = ?)
            OR json_extract(input_snapshot_json, '$.gate') = ?)
        ORDER BY created_at DESC
        LIMIT ?
      `).all(scope.appId, scope.chatId, query.since, SCENARIO_RECORD, query.packId, legacyScenarioGate(query.packId) ?? null, limit + 1) as DecisionRow[];
      return markTruncated(rows.slice(0, limit).map(rowToDecision), rows.length > limit);
    },

    async updateDecision(
      scope: CollaborationScope,
      id: string,
      patch: UpdateDecisionInput
    ): Promise<CollaborationDecision> {
      const validatedPatch = updateDecisionInputSchema.parse(patch);

      return sqlite.transaction(() => {
        const row = sqlite
          .prepare('SELECT * FROM collaboration_decisions WHERE id = ?')
          .get(id) as DecisionRow | undefined;
        if (!row || row.app_id !== scope.appId || row.chat_id !== scope.chatId) {
          throw new RuntimeError('COLLABORATION_NOT_FOUND', `Decision '${id}' not found in scope`, 404);
        }

        const newResponse = validatedPatch.response !== undefined
          ? (validatedPatch.response ?? null)
          : row.response;

        cachedStatement(sqlite, `
          UPDATE collaboration_decisions
          SET status = ?, response = ?
          WHERE id = ?
        `).run(validatedPatch.status, newResponse, id);

        const updatedRow = sqlite
          .prepare('SELECT * FROM collaboration_decisions WHERE id = ?')
          .get(id) as DecisionRow;
        return rowToDecision(updatedRow);
      })();
    },

    async addFeedback(input: CollaborationFeedback): Promise<CollaborationFeedback> {
      const validated = collaborationFeedbackSchema.parse(input);
      const scope = validated.scope;

      return sqlite.transaction(() => {
        const decisionRow = sqlite
          .prepare('SELECT 1 FROM collaboration_decisions WHERE id = ? AND app_id = ? AND chat_id = ?')
          .get(validated.decisionId, scope.appId, scope.chatId);
        if (!decisionRow) {
          throw new RuntimeError(
            'COLLABORATION_NOT_FOUND',
            `Decision '${validated.decisionId}' not found in scope`,
            404
          );
        }

        cachedStatement(sqlite, `
          INSERT INTO collaboration_feedbacks (
            id, app_id, chat_id, decision_id, actor_id, correction, expected_action, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          validated.id,
          scope.appId,
          scope.chatId,
          validated.decisionId,
          validated.actorId,
          validated.correction,
          validated.expectedAction ?? null,
          validated.createdAt
        );

        return validated;
      })();
    },

    async listFeedback(scope: CollaborationScope, decisionId?: string): Promise<CollaborationFeedback[]> {
      if (decisionId) {
        const rows = cachedStatement(sqlite, `
          SELECT * FROM collaboration_feedbacks
          WHERE app_id = ? AND chat_id = ? AND decision_id = ?
          ORDER BY created_at ASC
        `).all(scope.appId, scope.chatId, decisionId) as FeedbackRow[];
        return rows.map(rowToFeedback);
      }
      const rows = cachedStatement(sqlite, `
        SELECT * FROM collaboration_feedbacks
        WHERE app_id = ? AND chat_id = ?
        ORDER BY created_at ASC
      `).all(scope.appId, scope.chatId) as FeedbackRow[];
      return rows.map(rowToFeedback);
    },
  };
}
