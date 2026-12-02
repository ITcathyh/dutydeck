import type Database from 'better-sqlite3';
import type { CollaborationRepository } from '@dutydeck/shared';
import { createActionMethods } from './collaboration/actions.js';
import { createDecisionMethods } from './collaboration/decisions.js';
import { createFollowupMethods } from './collaboration/followups.js';
import { createMandateMethods } from './collaboration/mandates.js';
import { createObservationMethods } from './collaboration/observations.js';
import { createSettingsDutyMethods } from './collaboration/settings-duty.js';

export function createCollaborationRepository(sqlite: Database.Database): CollaborationRepository {
  return {
    ...createSettingsDutyMethods(sqlite),
    ...createObservationMethods(sqlite),
    ...createFollowupMethods(sqlite),
    ...createMandateMethods(sqlite),
    ...createDecisionMethods(sqlite),
    ...createActionMethods(sqlite)
  };
}
