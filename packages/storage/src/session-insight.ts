import type Database from 'better-sqlite3';
import type { SessionInsightRepository } from '@dutydeck/shared';
import type { OpenControl } from './database-control.js';
import { createInsightCore } from './session-insight/common.js';
import { createInsightQueryMethods } from './session-insight/queries.js';
import { createInsightRefreshMethods } from './session-insight/refresh.js';
import { createInsightSnapshots } from './session-insight/snapshots.js';
import { createInsightSourceMethods } from './session-insight/sources.js';

export function createSessionInsightRepository(
  db: Database.Database,
  control: OpenControl
): SessionInsightRepository {
  const core = createInsightCore(db);
  const sources = createInsightSourceMethods(db, control, core);
  const snapshots = createInsightSnapshots(db, core);
  const refresh = createInsightRefreshMethods(db, core, snapshots);
  const queries = createInsightQueryMethods(db);
  return {
    ...sources,
    ...refresh,
    ...snapshots.methods,
    ...queries
  };
}
