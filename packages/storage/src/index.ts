import { createMatterRepository } from './matters.js';
import { cachedStatement } from './statement-cache.js';
import { createConclusionRepository } from './conclusions.js';
import { createTeamMemoryRepository } from './team-memory.js';
import { createWorkspaceApprovalRuleRepository } from './workspace-approval-rules.js';
export { assertDatabaseNotQuarantined, restoreQuarantinePath } from './database-control.js';
export { backupSqlite, withOfflineDatabase, BACKUP_SCHEMA_VERSION } from './offline-backup.js';
import { readHistoryOutline, readHistoryTurns } from './event-history.js';
import { latestUsageSequence, usageFields } from './event-indexes.js';
import { listConfigByJsonField, listConfigJsonFields, listPendingLarkAsks } from './config-query.js';
import { createRunSummaryReader } from './run-summary.js';
import { createPluginResultRepository } from './plugin-results.js';
import { createMemoryJobRepository } from './memory-jobs.js';
import { createWorkItemIndexRepository } from './work-item-index.js';
import { assertConfigWrite, assertRepositoryConfigWrite } from './config-write.js';
import { createConfigReader } from './config-reader.js';
import { createConfigTransaction } from './config-transaction.js';
export { assertBotProcessStartup, botProcessKey, botProcessMigrationKey, type BotProcessBinding } from './bot-process.js';
export { memoryJobVersionDigest } from './memory-jobs.js';
import Database from 'better-sqlite3';
import { and, asc, desc, eq, getTableColumns, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { chmodSync, closeSync, constants, existsSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import type { AgentEvent, BotProjectionTransaction, ChannelMapping, RepositoryBundle, RepositoryOpenOptions, Session, TaskConversationEvent, TaskRecord } from '@dutydeck/shared';
import { agentConfigs, channelMappings, errors, events, machines, permissionRequests, projects, sessions, tasks } from './schema.js';
import { deferredConfirmationId, RuntimeError, watchFindingSchema } from '@dutydeck/shared';
import { createTaskExecutionRepository } from './task-execution.js';
import { FRESH_SCHEMA_TEMPLATE_ENV, needsMigration, runMigrations, withMigrationTransaction } from './migrations.js';
import { listRecentIgnoredLarkInbox, pruneIgnoredLarkInbox } from './lark-inbox.js';
import { createFoundationRepositories } from './foundation.js';
import { createWp1aRepositories } from './group-policy.js';
import { createScheduleFoundationRepositories } from './schedule-foundation.js';
import { createCollaborationRepository } from './collaboration.js';
import { createCiWebhookRepository } from './ci-webhook.js';
import { createUsageLedgerRepository } from './usage-ledger.js';
import { createSessionInsightRepository } from './session-insight.js';
import { createRetentionRepository } from './retention.js';
import { canonicalDatabase, openDatabaseControl } from './database-control.js';
export * from './schema.js';
export * from './task-execution.js';
export * from './foundation.js';
export * from './group-policy.js';
export * from './schedule-foundation.js';
export * from './collaboration.js';
export * from './collaboration-migration.js';
export * from './scenario-legacy.js';
export * from './usage-ledger.js';
export * from './execution-inspection.js';
export { createSessionInsightRepository } from './session-insight.js';
export { createSessionInsightSchema } from './session-insight-migration.js';
export { createConfigReader } from './config-reader.js';
export { configKeyDefinition } from './config-keys.js';
export { latestSchemaVersion, readerVersions } from './migrations.js';

export const EVENT_WINDOW_DEFAULT_LIMIT = 200;
export const EVENT_WINDOW_MAX_LIMIT = 1_000;
export const PRE_V10_BACKUP_SUFFIX = '.pre-v10.bak';
// Session columns are plain text. Let SQLite return the schema's property names directly.
const sessionFields = Object.entries(getTableColumns(sessions)).map(([name, column]) => `"${column.name}" AS "${name}"`).join(',');
const latestUsageQueries = Object.values(usageFields).map(bit =>
  `SELECT id,session_id AS sessionId,sequence,type,timestamp,data,raw,task_id AS taskId,
    attempt_id AS attemptId,settlement_id AS settlementId FROM events
    WHERE session_id=@sessionId AND sequence=(${latestUsageSequence(bit, '@sessionId')})`);
const latestContextsQuery = `SELECT e.session_id AS sessionId,e.timestamp,e.data FROM sessions s
  JOIN events e ON e.rowid=(SELECT rowid FROM events
    WHERE session_id=s.id AND sequence=(${latestUsageSequence(usageFields.context, 's.id')}))`;
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

/**
 * POSIX modes do not model Windows ACLs. Avoid pretending that chmod provides
 * equivalent protection there; Windows keeps the inherited ACL of the user's
 * profile or configured data directory.
 */
function supportsPosixModes(): boolean {
  return process.platform !== 'win32';
}

function prepareDatabaseDirectory(filename: string): void {
  const directory = dirname(filename);
  const existed = existsSync(directory);
  mkdirSync(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  if (!supportsPosixModes()) return;

  // Tighten directories created by Dutydeck and its conventional persisted
  // `.dutydeck` directory. Do not chmod an unrelated existing parent such as
  // `/tmp` when a caller explicitly stores a database directly inside it.
  if (!existed || basename(directory) === '.dutydeck') chmodSync(directory, PRIVATE_DIRECTORY_MODE);
}

function prepareDatabaseFile(filename: string, templateKey?: RepositoryOpenOptions['newDatabaseAuthority']): void {
  if (!supportsPosixModes()) return;
  if (!existsSync(filename)) {
    // Seed from a memory bootstrap only. Disk images would also copy the
    // original file's identity and access records. A memory open skips this step.
    if (templateKey && !emptyTestDatabases.has(templateKey)) {
      createRepositories(':memory:', { newDatabaseAuthority: templateKey }).close();
    }
    const image = templateKey && emptyTestDatabases.get(templateKey);
    try {
      if (image) writeFileSync(filename, image, { flag: 'wx', mode: PRIVATE_FILE_MODE });
      else closeSync(openSync(filename, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, PRIVATE_FILE_MODE));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

function restrictDatabaseFiles(filename: string): void {
  if (!supportsPosixModes()) return;
  for (const candidate of [
    filename,
    `${filename}-wal`,
    `${filename}-shm`,
    `${filename}-journal`,
    `${filename}${PRE_V10_BACKUP_SUFFIX}`
  ]) {
    if (existsSync(candidate)) chmodSync(candidate, PRIVATE_FILE_MODE);
  }
}

function tableExists(sqlite: Database.Database, table: string) {
  return Boolean(sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

/** v10 rebuilds sessions, so preserve one consistent pre-migration snapshot first. */
function backupBeforeV10(sqlite: Database.Database, filename: string) {
  if (filename === ':memory:' || !tableExists(sqlite, 'sessions')) return;
  const version = tableExists(sqlite, 'schema_migrations')
    ? (sqlite.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as { version?: number | null } | undefined)?.version ?? 0
    : 0;
  if (version >= 10) return;
  const backupFilename = `${filename}${PRE_V10_BACKUP_SUFFIX}`;
  if (existsSync(backupFilename)) return;
  // VACUUM INTO takes a transactionally consistent snapshot, including WAL pages.
  sqlite.exec(`VACUUM INTO '${backupFilename.replaceAll("'", "''")}'`);
}

function decodeEvent(row: typeof events.$inferSelect): AgentEvent {
  return { ...row, data: JSON.parse(row.data) } as AgentEvent;
}

type EventWindowRow = [id: string, sessionId: string, sequence: number, type: string, timestamp: string, data: string,
  raw: string | null, taskId: string | null, attemptId: string | null, settlementId: string | null];

function decodeEventWindowRow([id, sessionId, sequence, type, timestamp, data, raw, taskId, attemptId, settlementId]: EventWindowRow) {
  return { id, sessionId, sequence, type, timestamp, data: JSON.parse(data), raw, taskId, attemptId, settlementId } as AgentEvent;
}

type ConversationRow = [id: string, sessionId: string, sequence: number, type: string, timestamp: string, data: string,
  taskId: string | null, attemptId: string | null, settlementId: string | null, previousTask: string | null];

type TaskRowLike = {
  id: string;
  session_id: string;
  prompt: string;
  status: string;
  execution_context: string | null;
  interrupted_by_actor?: string | null;
  queue_position?: number | null;
  current_attempt_id?: string | null;
  created_at: string;
  updated_at: string;
};

function decodeTask(row: TaskRowLike): TaskRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    prompt: row.prompt,
    status: row.status,
    executionContext: row.execution_context ? JSON.parse(row.execution_context) : undefined,
    ...(row.interrupted_by_actor ? { interruptedByActor: row.interrupted_by_actor } : {}),
    ...(row.current_attempt_id ? { currentAttemptId: row.current_attempt_id } : {}),
    ...(row.queue_position != null ? { queuePosition: row.queue_position } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

// The first test database of each authority runs the normal bootstrap. SQLite copies
// the serialized empty database on open, so subsequent fixtures never share writes.
const emptyTestDatabases = (globalThis as { __dutydeckTestImages?: Map<string, Buffer> }).__dutydeckTestImages ?? new Map<string, Buffer>();

export function createRepositories(filename: string, options: RepositoryOpenOptions = {}): RepositoryBundle {
  const templateKey = process.env[FRESH_SCHEMA_TEMPLATE_ENV] === '1'
    && options.upgrade !== 'never' && !options.onMigrated ? options.newDatabaseAuthority ?? 'legacy' : undefined;
  if (filename !== ':memory:') {
    prepareDatabaseDirectory(filename);
    prepareDatabaseFile(filename, templateKey);
    filename = canonicalDatabase(filename);
    restrictDatabaseFiles(filename);
  }
  const image = filename === ':memory:' && templateKey ? emptyTestDatabases.get(templateKey) : undefined;
  const control = openDatabaseControl(filename, options);
  let sqlite: Database.Database;
  try { sqlite = new Database(image ?? filename, { timeout: options.busyTimeoutMs ?? 5_000 }); } catch (error) { control.close(); throw error; }
  try {
    sqlite.pragma('foreign_keys = ON');
    const migrate = needsMigration(sqlite) || control.needsRecovery();
    if (migrate) control.beginUpgrade();
    sqlite.pragma('journal_mode = WAL');
    // Test-only: thousands of throwaway databases otherwise spend over a tenth of the suite syncing to disk.
    if (process.env.DUTYDECK_TEST_NO_SYNC === '1') sqlite.pragma('synchronous = OFF');
    if (migrate) {
      const started = performance.now();
      backupBeforeV10(sqlite, filename);
      withMigrationTransaction(sqlite, () => {
        control.assertMaintenance(sqlite);
        const fresh = !sqlite.prepare("SELECT 1 FROM main.sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND name NOT IN ('dutydeck_control', 'dutydeck_access') LIMIT 1").get();
        runMigrations(sqlite);
        if (fresh && options.newDatabaseAuthority === 'ledger_v1') {
          const changed = sqlite.prepare("UPDATE execution_authority SET authority='ledger_v1' WHERE id=1 AND authority='legacy'").run();
          if (changed.changes !== 1) throw new RuntimeError('DATABASE_BOOTSTRAP_FAILED', 'New database authority was not initialized', 500);
        }
      });
      control.finishUpgrade();
      if (filename === ':memory:' && templateKey) emptyTestDatabases.set(templateKey, sqlite.serialize());
      options.onMigrated?.(performance.now() - started);
    }
    if (filename !== ':memory:') restrictDatabaseFiles(filename);
  const db = drizzle(sqlite);
  const execution = createTaskExecutionRepository(sqlite, control);
  function compareAndSetConfigs(checks: Array<{ key: string; expected: string | undefined }>, writes: Array<{ key: string; value: string }>,
    mapping?: { id: string; expected: string; extra: string }, project?: (tx: BotProjectionTransaction) => void) {
    return sqlite.transaction(() => {
      for (const { key, value } of writes) assertRepositoryConfigWrite(sqlite, key, value);
      const read = cachedStatement(sqlite, 'SELECT value FROM configs WHERE key=?');
      if (checks.some(({ key, expected }) => (read.get(key) as { value: string } | undefined)?.value !== expected)) return false;
      if (mapping && cachedStatement(sqlite, 'UPDATE channel_mappings SET extra=? WHERE id=? AND extra IS ?')
        .run(mapping.extra, mapping.id, mapping.expected).changes !== 1) return false;
      const put = cachedStatement(sqlite, 'INSERT INTO configs (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
      for (const { key, value } of writes) put.run(key, value);
      for (const { key, value } of writes) assertConfigWrite(sqlite, key, value);
      if (project) withFoundation(foundation => withGroupPolicy(({ config, channelBotPolicies }) => project({ ...foundation, config, channelBotPolicies })));
      return true;
    }).immediate();
  }
  const legacyWrite = <T>(work: () => T): T => sqlite.transaction(() => {
    if (execution.authority() !== 'legacy') throw new RuntimeError('EXECUTION_LEDGER_REQUIRED', 'Execution writes require a bound ledger command', 409);
    return work();
  }).immediate();
  const { withFoundation, ...foundationRepositories } = createFoundationRepositories(sqlite);
  const configReader = createConfigReader(sqlite);
  const transaction = createConfigTransaction(sqlite);
  const { withGroupPolicy, ...wp1aRepositories } = createWp1aRepositories(sqlite, transaction);
  const scheduleRepositories = createScheduleFoundationRepositories(sqlite);
  const collaboration = createCollaborationRepository(sqlite);
  const ciWebhook = createCiWebhookRepository(sqlite, transaction);
  const usage = createUsageLedgerRepository(sqlite);
  const insight = createSessionInsightRepository(sqlite, control);
  // Per-event reads: build and prepare each query once, on first use, instead of on every call.
  const once = <T>(build: () => T) => { let prepared: T | undefined; return () => (prepared ??= build()); };
  const sessionById = once(() => sqlite.prepare<[string], Session>(`SELECT ${sessionFields} FROM sessions WHERE id=?`));
  const sessionsByCreation = once(() => sqlite.prepare<[], Session>(`SELECT ${sessionFields} FROM sessions ORDER BY created_at`));
  const agentById = once(() => db.select().from(agentConfigs).where(eq(agentConfigs.id, sql.placeholder('id'))).prepare());
  const mappingsBySession = once(() => db.select().from(channelMappings).where(and(eq(channelMappings.channel, sql.placeholder('channel')),
    eq(channelMappings.sessionId, sql.placeholder('sessionId')))).orderBy(asc(channelMappings.externalId)).prepare());
  const upsertToolCall = () => cachedStatement(sqlite, 'INSERT INTO tool_calls (id,session_id,data,created_at,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at');
  const sessionHighWaterMark = () => cachedStatement(sqlite, 'SELECT COALESCE(MAX(sequence),0) AS sequence FROM events WHERE session_id=?');
  const insertEvent = once(() => db.insert(events).values({ id: sql.placeholder('id'), sessionId: sql.placeholder('sessionId'), sequence: sql.placeholder('sequence'), type: sql.placeholder('type'),
    timestamp: sql.placeholder('timestamp'), data: sql.placeholder('data'), raw: sql.placeholder('raw'), taskId: sql.placeholder('taskId'), attemptId: sql.placeholder('attemptId'), settlementId: sql.placeholder('settlementId') }).prepare());
  const eventsAfter = once(() => buildEventWindow(true, false, false));
  const deferredConfirmation = once(() => db.select().from(events).where(and(eq(events.sessionId, sql.placeholder('sessionId')), eq(events.taskId, sql.placeholder('taskId')),
    eq(events.type, 'status'), sql`${events.id} = ('deferred:' || ${events.attemptId})`)).orderBy(asc(events.sequence)).limit(1).prepare());
  const latestPermissionRequest = once(() => db.select().from(events).where(and(eq(events.sessionId, sql.placeholder('sessionId')), eq(events.taskId, sql.placeholder('taskId')),
    sql`${events.type} = 'permission_request'`,
    sql`CASE WHEN json_valid(${events.data}) THEN json_extract(${events.data}, '$.id') END = ${sql.placeholder('nativeId')}`)).orderBy(desc(events.sequence)).limit(1).prepare());
  const recentEvents = once(() => buildEventWindow(false, false, true));
  const readRunSummaries = createRunSummaryReader(sqlite);
  const eventWindows = new Map<string, ReturnType<typeof buildEventWindow>>();
  const buildEventWindow = (after: boolean, before: boolean, backward: boolean) => {
    // Read API fields as tuples and construct the decoded event in one step.
    return sqlite.prepare<{ sessionId: string; afterSequence?: number; beforeSequence?: number; limit: number }, EventWindowRow>(`
      SELECT id,session_id,sequence,type,timestamp,data,raw,task_id,attempt_id,settlement_id FROM events
      WHERE session_id=@sessionId ${after ? 'AND sequence>@afterSequence' : ''} ${before ? 'AND sequence<@beforeSequence' : ''}
      ORDER BY sequence ${backward ? 'DESC' : 'ASC'} LIMIT @limit
    `).raw();
  };
  return {
    control, configReader, transaction,
    matters: createMatterRepository(sqlite),
    workspaceApprovalRules: createWorkspaceApprovalRuleRepository(sqlite),
    execution,
    insight,
    agents: {
      async list() { return db.select().from(agentConfigs).all().map(r => JSON.parse(r.json)); },
      async get(id) { const r = agentById().get({ id }); return r ? JSON.parse(r.json) : undefined; },
      async save(agent) { const time = new Date().toISOString(); db.insert(agentConfigs).values({ id: agent.id, json: JSON.stringify(agent), createdAt: time, updatedAt: time }).onConflictDoUpdate({ target: agentConfigs.id, set: { json: JSON.stringify(agent), updatedAt: time } }).run(); },
      async delete(id) { db.delete(agentConfigs).where(eq(agentConfigs.id, id)).run(); }
    },
    sessions: {
      async list() { return sessionsByCreation().all(); },
      async get(id) { return sessionById().get(id); },
      async save(s) {
        sqlite.transaction(() => {
          if (execution.authority() === 'ledger_v1') {
            const current = sessionById().get(s.id);
            if (!current) throw new RuntimeError('EXECUTION_LEDGER_REQUIRED', 'Session creation requires a bound ledger command', 409);
            for (const key of ['state', 'runId', 'archivedAt', 'error', 'agentId', 'cwd', 'source', 'sourceId', 'protocol', 'terminalBackend', 'createdAt'] as const) {
              if ((current[key] ?? null) !== (s[key] ?? null)) throw new RuntimeError('EXECUTION_LEDGER_REQUIRED', `Session ${key} requires a bound ledger command`, 409);
            }
            db.update(sessions).set({ model: s.model, reasoningEffort: s.reasoningEffort, systemPrompt: s.systemPrompt, permissionMode: s.permissionMode, updatedAt: s.updatedAt }).where(eq(sessions.id, s.id)).run();
          } else db.insert(sessions).values(s).onConflictDoUpdate({ target: sessions.id, set: s }).run();
        }).immediate();
      }
    },
    tasks: {
      async listRunSummaries() { return readRunSummaries(); },
      async get(id) {
        const row = cachedStatement(sqlite, 'SELECT * FROM tasks WHERE id = ?').get(id) as TaskRowLike | undefined;
        return row ? decodeTask(row) : undefined;
      },
      async create(task) {
        const row = { ...task, executionContext: task.executionContext ? JSON.stringify(task.executionContext) : null };
        return legacyWrite(() => db.insert(tasks).values(row).onConflictDoNothing({ target: tasks.id }).run().changes === 1);
      },
      async save(t) {
        const row = { ...t, executionContext: t.executionContext ? JSON.stringify(t.executionContext) : null };
        legacyWrite(() => db.insert(tasks).values(row).onConflictDoUpdate({ target: tasks.id, set: row }).run());
      },
      async listBySession(sessionId) {
        const rows = cachedStatement(sqlite, `SELECT id,session_id,prompt,status,execution_context,interrupted_by_actor,
          current_attempt_id,queue_position,created_at,updated_at FROM tasks WHERE session_id=? ORDER BY created_at`).iterate(sessionId);
        return Array.from(rows as Iterable<TaskRowLike>, decodeTask);
      },
      async getPreviousTaskActivity(sessionId, taskId) {
        const timestamps = cachedStatement(sqlite, `SELECT updated_at FROM tasks
          WHERE session_id=? AND id<>? AND status IN ('completed','interrupted','failed')`).pluck();
        let latest = -Infinity;
        // Legacy timestamps may include offsets or other Date.parse-compatible formats.
        for (const updatedAt of timestamps.all(sessionId, taskId) as string[]) latest = Math.max(latest, Date.parse(updatedAt));
        return latest;
      },
      async listQueueTaskStates(sessionId, taskId) {
        // Separate terms let SQLite seek the open-task index for each status and the primary key for the target.
        const rows = cachedStatement(sqlite, `SELECT id,status,current_attempt_id AS currentAttemptId FROM tasks
          WHERE (session_id=@sessionId AND status='queued')
             OR (session_id=@sessionId AND status='running')
             OR (session_id=@sessionId AND id=@taskId)
          ORDER BY created_at,rowid`).all({ sessionId, taskId: taskId ?? null }) as Array<{ id: string; status: string; currentAttemptId: string | null }>;
        return rows.map(({ id, status, currentAttemptId }) => ({ id, status, ...(currentAttemptId ? { currentAttemptId } : {}) }));
      },
      async listQueuedPrompts(sessionId) {
        return cachedStatement(sqlite, `SELECT t.id,t.prompt,CASE
            WHEN t.digest_version='v1' AND t.current_attempt_id IS NULL
              AND NOT EXISTS (SELECT 1 FROM task_steering_operations s
                WHERE s.task_id=t.id AND s.state IN ('pending','unknown','delivered'))
            THEN t.created_at END AS firstQueuedAt
          FROM tasks t WHERE t.session_id=? AND t.status='queued' ORDER BY t.created_at,t.rowid`)
          .all(sessionId).map(row => {
            const { id, prompt, firstQueuedAt } = row as Pick<TaskRecord, 'id' | 'prompt'> & { firstQueuedAt: string | null };
            return { id, prompt, ...(firstQueuedAt ? { firstQueuedAt } : {}) };
          });
      },
      async getInboxTasks(sessionId) {
        return cachedStatement(sqlite, `SELECT id,session_id AS sessionId,prompt,status,created_at AS createdAt,updated_at AS updatedAt
          FROM tasks WHERE session_id=? ORDER BY created_at`).all(sessionId) as Array<Pick<TaskRecord, 'id' | 'sessionId' | 'prompt' | 'status' | 'createdAt' | 'updatedAt'>>;
      },
      async listRecentBySession(sessionId) {
        return (cachedStatement(sqlite, 'SELECT * FROM tasks WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 2').all(sessionId) as TaskRowLike[]).map(decodeTask).reverse();
      },
      async listLatestPerSession(sessionIds) {
        if (sessionIds?.length === 0) return [];
        const ids = sessionIds === undefined ? 'SELECT DISTINCT session_id FROM tasks' : 'SELECT value AS session_id FROM json_each(?)';
        const query = cachedStatement(sqlite, `WITH ids AS (${ids})
          SELECT t.id,t.session_id AS sessionId,t.created_at AS createdAt FROM ids JOIN tasks t ON t.rowid = (
            SELECT rowid FROM tasks WHERE session_id=ids.session_id ORDER BY created_at DESC,rowid DESC LIMIT 1
          )`);
        return (sessionIds === undefined ? query.all() : query.all(JSON.stringify([...new Set(sessionIds)]))) as Array<Pick<TaskRecord, 'id' | 'sessionId' | 'createdAt'>>;
      },
      async enqueue(task, position) {
        if (task.status !== 'queued') {
          throw new Error(`Cannot enqueue task with status '${task.status}': status must be 'queued'`);
        }

        return legacyWrite(() => {
          const existing = cachedStatement(sqlite, 'SELECT * FROM tasks WHERE id = ?').get(task.id) as TaskRowLike | undefined;
          if (existing) {
            return {
              task: decodeTask(existing),
              created: false
            };
          }

          const stats = cachedStatement(sqlite, `
            SELECT
              MIN(COALESCE(queue_position, 0)) AS min_pos,
              MAX(COALESCE(queue_position, 0)) AS max_pos
            FROM tasks
            WHERE session_id = ? AND status = 'queued'
          `).get(task.sessionId) as { min_pos: number | null; max_pos: number | null } | undefined;

          const minVal = stats?.min_pos !== null && stats?.min_pos !== undefined ? Number(stats.min_pos) : 0;
          const maxVal = stats?.max_pos !== null && stats?.max_pos !== undefined ? Number(stats.max_pos) : 0;

          const calculatedPosition = position === 'front'
            ? Math.min(0, minVal) - 1
            : Math.max(0, maxVal) + 1;

          const executionContextJson = task.executionContext ? JSON.stringify(task.executionContext) : null;
          const interruptedByActor = task.interruptedByActor ?? null;

          cachedStatement(sqlite, `
            INSERT INTO tasks (
              id, session_id, prompt, status, execution_context, interrupted_by_actor,
              queue_position, created_at, updated_at
            ) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?)
          `).run(
            task.id,
            task.sessionId,
            task.prompt,
            executionContextJson,
            interruptedByActor,
            calculatedPosition,
            task.createdAt,
            task.updatedAt
          );

          const inserted = cachedStatement(sqlite, 'SELECT * FROM tasks WHERE id = ?').get(task.id) as TaskRowLike;
          return {
            task: decodeTask(inserted),
            created: true
          };
        });
      },
      async promoteQueued(sessionId, taskId) {
        return legacyWrite(() => {
          const row = cachedStatement(sqlite, 'SELECT * FROM tasks WHERE id = ?').get(taskId) as TaskRowLike | undefined;
          if (!row) {
            return undefined;
          }
          if (row.session_id !== sessionId || row.status !== 'queued') {
            return undefined;
          }

          const stats = cachedStatement(sqlite, `
            SELECT MIN(COALESCE(queue_position, 0)) AS min_pos
            FROM tasks
            WHERE session_id = ? AND status = 'queued'
          `).get(sessionId) as { min_pos: number | null } | undefined;

          const minVal = stats?.min_pos !== null && stats?.min_pos !== undefined ? Number(stats.min_pos) : 0;
          const newPosition = Math.min(0, minVal) - 1;
          const updatedAt = new Date().toISOString();

          cachedStatement(sqlite, 'UPDATE tasks SET queue_position = ?, updated_at = ? WHERE id = ?').run(newPosition, updatedAt, taskId);

          const updated = cachedStatement(sqlite, 'SELECT * FROM tasks WHERE id = ?').get(taskId) as TaskRowLike;
          return decodeTask(updated);
        });
      },
      async listQueued(sessionId) {
        const rows = cachedStatement(sqlite, `
          SELECT *
          FROM tasks
          WHERE session_id = ? AND status = 'queued'
          ORDER BY COALESCE(queue_position, 0) ASC, created_at ASC, rowid ASC
        `).all(sessionId) as TaskRowLike[];
        return rows.map(decodeTask);
      }
    },
    events: {
      async listHistoryOutline(sessionId, query) { return readHistoryOutline(sqlite, sessionId, query); },
      async listHistoryTurns(sessionId, from, through) { return readHistoryTurns(sqlite, sessionId, from, through); },
      highWaterMark(sessionId) { return (sessionHighWaterMark().get(sessionId) as { sequence: number }).sequence; },
      // Columns the event omits are written as NULL, as the unprepared insert did.
      async append(e) { legacyWrite(() => insertEvent().run({ id: e.id, sessionId: e.sessionId, sequence: e.sequence, type: e.type, timestamp: e.timestamp, data: JSON.stringify(e.data),
        raw: e.raw ?? null, taskId: e.taskId ?? null, attemptId: e.attemptId ?? null, settlementId: e.settlementId ?? null })); },
      async list(sessionId, afterSequence = 0) {
        // An unbounded replay should not hold every serialized payload alongside the decoded events.
        return Array.from(eventsAfter().iterate({ sessionId, afterSequence, limit: -1 }), decodeEventWindowRow);
      },
      async listTaskConversation(sessionId) {
        const rows = cachedStatement(sqlite, `SELECT e.id,e.session_id,e.sequence,e.type,e.timestamp,e.data,
          e.task_id,e.attempt_id,e.settlement_id,
          CASE WHEN e.type='text' THEN (
            SELECT json_array(p.task_id) FROM events p INDEXED BY events_session_seq
            WHERE p.session_id=e.session_id AND p.sequence>0 AND p.sequence<e.sequence ORDER BY p.sequence DESC LIMIT 1
          ) END AS previous_task
          FROM events e INDEXED BY events_session_seq_type WHERE e.session_id=? AND e.sequence>0 AND e.type IN ('task','text','completed','tool_call','tool_result') ORDER BY e.sequence`).raw().iterate(sessionId) as Iterable<ConversationRow>;
        return Array.from(rows, ([id, sessionId, sequence, type, timestamp, data, taskId, attemptId, settlementId, previousTask]) => ({
          id, sessionId, sequence, type, timestamp, data: JSON.parse(data), taskId, attemptId, settlementId,
          ...(type === 'text' ? { previousTaskId: previousTask === null ? undefined : (JSON.parse(previousTask) as [string | null])[0] } : {})
        })) as TaskConversationEvent[];
      },
      async getDeferredConfirmationId(sessionId, taskId) {
        const row = deferredConfirmation().get({ sessionId, taskId });
        return deferredConfirmationId(row ? [decodeEvent(row)] : [], taskId);
      },
      async hasPermissionRequest(sessionId, nativeId) {
        const row = cachedStatement(sqlite, `SELECT EXISTS (
          SELECT 1 FROM events INDEXED BY events_permission_request
          WHERE session_id=? AND type='permission_request'
            AND CASE WHEN json_valid(data) THEN json_extract(data,'$.id') END=?
            AND CASE WHEN json_valid(data) THEN json_type(data,'$.id') END='text'
        ) AS present`).get(sessionId, nativeId) as { present: number };
        return row.present === 1;
      },
      async getLatestPermissionRequest(sessionId, taskId, nativeId) {
        const row = latestPermissionRequest().get({ sessionId, taskId, nativeId });
        return row ? decodeEvent(row) : undefined;
      },
      async listRecent(sessionId, limit, expand) {
        const query = recentEvents();
        if (!expand || limit >= expand.maxLimit) return query.all({ sessionId, limit }).reverse().map(decodeEventWindowRow);
        // Iterate by row count, not sequence distance: retention can leave gaps.
        const result: AgentEvent[] = [];
        let matched = false;
        for (const row of query.iterate({ sessionId, limit: expand.maxLimit })) {
          const event = decodeEventWindowRow(row);
          result.push(event);
          matched ||= expand.until(event);
          if (result.length === limit) {
            if (matched) break;
            limit = Math.min(2 * limit, expand.maxLimit);
          }
        }
        return result.reverse();
      },
      async listLatestUsage(sessionId) {
        return latestUsageQueries.flatMap(query => {
          const row = cachedStatement(sqlite, query).get({ sessionId }) as typeof events.$inferSelect | undefined;
          return row ? [decodeEvent(row)] : [];
        });
      },
      async listLatestContexts() {
        const rows = cachedStatement(sqlite, latestContextsQuery).all() as Array<{ sessionId: string; timestamp: string; data: string }>;
        return rows.map(row => ({ sessionId: row.sessionId, timestamp: row.timestamp, data: JSON.parse(row.data) }));
      },
      async listWindow(sessionId, options = {}) {
        const requestedLimit = Number.isFinite(options.limit) ? Math.trunc(options.limit!) : EVENT_WINDOW_DEFAULT_LIMIT;
        const limit = Math.max(1, Math.min(EVENT_WINDOW_MAX_LIMIT, requestedLimit));
        const after = options.afterSequence !== undefined, before = options.beforeSequence !== undefined;
        const backward = options.direction === 'backward';
        const shape = `${after}:${before}:${backward}`;
        let query = eventWindows.get(shape);
        if (!query) eventWindows.set(shape, query = buildEventWindow(after, before, backward));
        const rows = query.all({ sessionId, afterSequence: options.afterSequence, beforeSequence: options.beforeSequence, limit });
        if (backward) rows.reverse();
        return rows.map(decodeEventWindowRow);
      }
    },
    config: {
      databasePath: filename,
      async compareAndSetBatch(checks, writes, project) { return compareAndSetConfigs(checks, writes, undefined, project); },
      async compareAndSetMappingAndConfig(mapping, checks, writes) { return compareAndSetConfigs(checks, writes, mapping); },
      getSync: configReader.get,
      async listByJsonField(prefix, filter) { return listConfigByJsonField(sqlite, prefix, filter); },
      async listPendingLarkAsks(appId, sessionId) { return listPendingLarkAsks(sqlite, appId, sessionId); },
      async listJsonFields(prefix, paths, filter) { return listConfigJsonFields(sqlite, prefix, paths, filter); },
      async pruneIgnoredLarkInbox(appId, options) { return pruneIgnoredLarkInbox(sqlite, appId, options); },
      async listRecentIgnoredLarkInbox(input) { return listRecentIgnoredLarkInbox(sqlite, input); },
      async remove(key, expected) {
        const deletion = assertConfigWrite(sqlite, key, expected)?.deletion;
        let recovered: ReturnType<typeof watchFindingSchema.parse> | undefined;
        if (deletion === 'recovered-finding') {
          try {
            const parsed = watchFindingSchema.safeParse(JSON.parse(expected));
            if (parsed.success && parsed.data.recoveredAt && !key.endsWith('/notification')
              && key === `watch_findings/${parsed.data.appId}/${parsed.data.fingerprint}`) recovered = parsed.data;
          } catch { /* Invalid records cannot authorize deletion. */ }
        }
        // 巡检的设置和信号对应关系不能删，只有提醒记录、卡片和问过的候选可以。
        const followup = deletion === 'followup-record' && /^followup\.[^.]+\.(?:track|card|asked)\./.test(key);
        if (deletion !== 'pending-prompt' && !recovered && !followup && (deletion !== 'finished-credential-use' || !JSON.parse(expected)?.finishedAt) && (deletion !== 'ignored-inbox' || JSON.parse(expected)?.state !== 'ignored')) throw new RuntimeError('CONFIG_DELETE_NOT_SUPPORTED', 'Only recovered watch findings, ignored Lark inbox receipts, finished credential uses, follow-up reminders and prompt usage preparations can be removed', 409);
        return sqlite.transaction(() => {
          if (recovered) {
            const row = cachedStatement(sqlite, 'SELECT value FROM configs WHERE key=?').get(`watch_findings/${recovered.appId}/notification`) as { value: string } | undefined;
            if (row) {
              try {
                const notice = JSON.parse(row.value) as { status?: string; members?: Array<{ fingerprint?: string } | null> } | null;
                if (!notice || !['pending', 'completed', 'unknown'].includes(notice.status ?? '')
                  || notice.status === 'pending' && (!Array.isArray(notice.members) || notice.members.some(member => member?.fingerprint === recovered!.fingerprint))) return false;
              } catch { return false; }
            }
          }
          return cachedStatement(sqlite, 'DELETE FROM configs WHERE key = ? AND value = ?').run(key, expected).changes === 1;
        }).immediate();
      },
      async get(key) { return configReader.get(key); },
      async set(key, value) { transaction(tx => tx.config.set(key, value)); },
      async list(prefix) { return configReader.list(prefix); },
      async compareAndSet(key, expected, value) {
        return transaction(() => {
          assertRepositoryConfigWrite(sqlite, key, value);
          return expected === undefined
            ? cachedStatement(sqlite, 'INSERT INTO configs (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING').run(key, value).changes === 1
            : cachedStatement(sqlite, 'UPDATE configs SET value = ? WHERE key = ? AND value = ?').run(value, key, expected).changes === 1;
        });
      }
    },
    channelMappings: {
      async get(channel, externalId) { return db.select().from(channelMappings).where(and(eq(channelMappings.channel, channel), eq(channelMappings.externalId, externalId))).get(); },
      async list(channel, sessionId) {
        if (sessionId !== undefined) return mappingsBySession().all({ channel, sessionId });
        return db.select().from(channelMappings).where(eq(channelMappings.channel, channel)).all();
      },
      async someLarkRequestCandidate({ channel, chatId, senderOpenId, startedAt, windowMs }, matches) {
        // Keep the channel index and stop at the first match. A value SQLite
        // cannot decode still reaches the caller's existing parser.
        const rows = cachedStatement(sqlite, `SELECT external_id AS externalId, extra FROM channel_mappings
          WHERE channel=? AND extra IS NOT NULL AND CASE WHEN json_valid(extra) THEN
            json_extract(extra,'$.chat_id')=? AND json_extract(extra,'$.sender_open_id')=?
            AND json_extract(extra,'$.started_at')<=? AND ?-json_extract(extra,'$.started_at')<=?
          ELSE 1 END`).iterate(channel, chatId, senderOpenId, startedAt, startedAt, windowMs) as Iterable<Pick<ChannelMapping, 'externalId' | 'extra'>>;
        for (const row of rows) if (matches(row)) return true;
        return false;
      },
      async save(mapping) { db.insert(channelMappings).values(mapping).onConflictDoUpdate({ target: channelMappings.id, set: mapping }).run(); },
      async compareAndSetExtra(id, expectedExtra, extra) {
        return cachedStatement(sqlite, 'UPDATE channel_mappings SET extra = ? WHERE id = ? AND extra IS ?').run(extra, id, expectedExtra ?? null).changes === 1;
      }
    },
    artifacts: {
      async ensureLocalProject(cwd) { const time = new Date().toISOString(); db.insert(machines).values({ id: 'local', name: 'Local machine', metadata: '{}', createdAt: time, updatedAt: time }).onConflictDoNothing().run(); db.insert(projects).values({ id: `local:${cwd}`, machineId: 'local', name: cwd.split('/').filter(Boolean).at(-1) ?? cwd, cwd, createdAt: time, updatedAt: time }).onConflictDoUpdate({ target: projects.id, set: { cwd, updatedAt: time } }).run(); },
      async saveToolCall(sessionId, data) { const time = new Date().toISOString(); upsertToolCall().run(`${sessionId}:${data.id}`, sessionId, JSON.stringify(data), data.startedAt ?? time, time); },
      async savePermission(sessionId, data) { const time = new Date().toISOString(); db.insert(permissionRequests).values({ id: `${sessionId}:${data.id}`, sessionId, status: data.status, data: JSON.stringify(data), createdAt: time, updatedAt: time }).onConflictDoUpdate({ target: permissionRequests.id, set: { status: data.status, data: JSON.stringify(data), updatedAt: time } }).run(); },
      async saveError(sessionId, message, details) { db.insert(errors).values({ id: `error:${crypto.randomUUID()}`, sessionId, message, details: details === undefined ? undefined : JSON.stringify(details), createdAt: new Date().toISOString() }).run(); }
    },
    ...foundationRepositories,
    ...wp1aRepositories,
    ...scheduleRepositories,
    pluginResults: createPluginResultRepository(sqlite),
    memoryJobs: createMemoryJobRepository(sqlite, transaction),
    workItems: createWorkItemIndexRepository(sqlite),
    collaboration,
    ciWebhook,
    usage,
    conclusions: createConclusionRepository(sqlite),
    teamMemory: createTeamMemoryRepository(sqlite),
    retention: createRetentionRepository(sqlite, () => execution.authority()),
    close() {
      control.assertClosable();
      if (filename !== ':memory:') restrictDatabaseFiles(filename);
      if (sqlite.open) sqlite.close();
      if (filename !== ':memory:') restrictDatabaseFiles(filename);
      control.close();
    }
  };
  } catch (error) {
    try {
      if (sqlite.open) sqlite.close();
      if (filename !== ':memory:') restrictDatabaseFiles(filename);
      control.close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Database open and cleanup failed');
    }
    throw error;
  }
}

export { childProcessIdentity, observeProcess, currentProcessIdentity, type ProcessIdentity } from './process-identity.js';
export { checkSqliteDriver, describeSqliteDriverFailure, type SqliteDriverCheck, type SqliteDriverCheckOptions } from './sqlite-preflight.js';
