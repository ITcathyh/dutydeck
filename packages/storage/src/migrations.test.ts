import Database from 'better-sqlite3'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentConfig, MemoryJob } from '@dutydeck/shared'
import { createRepositories, latestSchemaVersion, PRE_V10_BACKUP_SUFFIX, readerVersions } from './index.js'
import { allowEagerParticipation, migrations, runMigrations, withMigrationTransaction } from './migrations.js'
import { createCiWebhookRepository } from './ci-webhook.js'
import { createUsageLedgerRepository } from './usage-ledger.js'
import { createMemoryJobRepository } from './memory-jobs.js'

const BUSINESS_TABLES = [
  'workspace_approval_rules',
  'matters',
  'matter_links',
  'agent_configs',
  'machines',
  'projects',
  'sessions',
  'tasks',
  'task_steering_operations',
  'memory_jobs',
  'memory_consumed_tasks',
  'events',
  'tool_calls',
  'permission_requests',
  'errors',
  'channel_mappings',
  'configs',
  'work_item_index',
  'work_item_sessions',
  'secret_refs',
  'channel_bots',
  'foundation_entity_versions',
  'channel_bot_policies',
  'group_bindings',
  'remote_chat_facts',
  'remote_identity_facts',
  'role_assignments',
  'wp1a_entity_versions',
  'schedule_definitions',
  'schedule_generations',
  'schedule_occurrences',
  'schedule_watermarks',
  'schedule_leases',
  'archived_integrations',
  'schedule_entity_versions',
  'collaboration_scopes',
  'collaboration_settings',
  'collaboration_observations',
  'collaboration_bootstraps',
  'collaboration_followups',
  'collaboration_mandates',
  'collaboration_decisions',
  'collaboration_feedbacks',
  'collaboration_actions',
  'collaboration_activities',
  'insight_sources',
  'insight_snapshots',
  'insight_events',
  'insight_refresh',
  'collaboration_duties',
  'plugin_result_deliveries',
  'plugin_result_files',
  'plugin_result_oauth_states',
  'plugin_result_viewer_sessions'
]

const SESSION_PATCH_COLUMNS = ['reasoning_effort', 'system_prompt', 'permission_mode', 'source', 'source_id', 'archived_at']
const ALL_VERSIONS = Array.from({ length: latestSchemaVersion }, (_, index) => index + 1)
const temporaryDirectories: string[] = []
const linuxIt = process.platform === 'linux' ? it : it.skip

async function mode(path: string): Promise<number> {
  return (await stat(path)).mode & 0o777
}

afterEach(async () => Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))))

function tableNames(db: Database.Database): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(row => row.name)
}

function columnNames(db: Database.Database, table: string): string[] {
  return (db.pragma(`table_info(${table})`) as Array<{ name: string }>).map(column => column.name)
}

function appliedVersions(db: Database.Database): number[] {
  return (db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{ version: number }>).map(row => row.version)
}

describe('storage migrations', () => {
  it('v37 atomically backfills old work records and the migration marker without rewriting JSON', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL)');
    withMigrationTransaction(db, () => { for (const migration of migrations.filter(item => item.version <= 36)) { migration.up(db); db.prepare('INSERT INTO schema_migrations VALUES (?,?)').run(migration.version, '2026-10-15'); } });
    const records = [
      ['work_item:completed', JSON.stringify({ item: { parentSessionId: 'parent', status: 'completed', delivery: { status: 'delivered' } } })],
      ['work_item:pending', JSON.stringify({ item: { status: 'completed', delivery: { status: 'pending' }, steps: [{ status: 'completed', attempts: [{ sessionId: 'child' }] }] } })],
      ['work_item:blocked', JSON.stringify({ stoppedAttempts: [], item: { status: 'blocked', steps: [{ status: 'blocked', attempts: [{ id: 'unresolved', sessionId: 'unresolved-child' }] }] } })],
      ['work_item:invalid', 'not valid json'],
      ['work_item:old-shape', JSON.stringify({ item: { steps: ['invalid-step', { attempts: ['invalid-attempt'] }] } })]
    ];
    for (const [key, value] of records) db.prepare('INSERT INTO configs VALUES (?,?)').run(key, value);
    const migration = migrations.find(item => item.version === 37)!, up = migration.up;
    try {
      migration.up = database => { up(database); throw new Error('injected after backfill'); };
      expect(() => runMigrations(db)).toThrow('injected after backfill');
      expect(tableNames(db)).not.toContain('work_item_index');
      expect(appliedVersions(db)).not.toContain(37);
    } finally { migration.up = up; }
    runMigrations(db);
    expect(db.prepare('SELECT config_key FROM work_item_index WHERE needs_tick=1 ORDER BY config_key').pluck().all()).toEqual(['work_item:blocked', 'work_item:invalid', 'work_item:old-shape', 'work_item:pending']);
    expect(db.prepare('SELECT active_steps FROM work_item_index WHERE config_key=?').pluck().get('work_item:blocked')).toBe(1);
    expect(db.prepare('SELECT session_id FROM work_item_sessions ORDER BY session_id').pluck().all()).toEqual(['child', 'unresolved-child']);
    expect(db.prepare('SELECT key,value FROM configs ORDER BY key').all()).toEqual([...records].sort(([a], [b]) => a!.localeCompare(b!)).map(([key, value]) => ({ key, value })));
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    db.close();
  });
  it('v45 backfills retired-step child sessions of existing work records and indexes later revisions', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL)');
    withMigrationTransaction(db, () => { for (const migration of migrations.filter(item => item.version <= 44)) { migration.up(db); db.prepare('INSERT INTO schema_migrations VALUES (?,?)').run(migration.version, '2026-11-01'); } });
    // 还原升级前的触发器：只投影 $.item.steps 的子会话。
    for (const { name, sql } of db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name LIKE 'work_item_config_%'").all() as Array<{ name: string; sql: string }>) {
      db.exec(`DROP TRIGGER ${name}`);
      db.exec(sql.replace(/INSERT OR IGNORE INTO work_item_sessions[^;]*'\$\.item\.retiredSteps'[^;]*;/g, ''));
    }
    const value = JSON.stringify({ item: { status: 'running', steps: [{ status: 'pending', attempts: [{ sessionId: 'live' }] }], retiredSteps: [{ status: 'running', attempts: [{ sessionId: 'retired' }] }] } });
    db.prepare('INSERT INTO configs VALUES (?,?)').run('work_item:old', value);
    expect(db.prepare('SELECT session_id FROM work_item_sessions').pluck().all()).toEqual(['live']);
    runMigrations(db);
    expect(db.prepare('SELECT session_id FROM work_item_sessions ORDER BY session_id').pluck().all()).toEqual(['live', 'retired']);
    expect(db.prepare('SELECT value FROM configs WHERE key=?').pluck().get('work_item:old')).toBe(value);
    db.prepare('UPDATE configs SET value=? WHERE key=?').run(JSON.stringify({ item: { status: 'running', steps: [], retiredSteps: [{ attempts: [{ sessionId: 'later' }] }] } }), 'work_item:old');
    expect(db.prepare('SELECT session_id FROM work_item_sessions').pluck().all()).toEqual(['later']);
    runMigrations(db);
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    db.close();
  });
  it('v46 adds workspace approval rules to an existing database without touching its data, and survives reopening', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dutydeck-v46-'));
    temporaryDirectories.push(directory);
    const filename = join(directory, 'state.sqlite');
    const db = new Database(filename);
    db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL)');
    withMigrationTransaction(db, () => { for (const migration of migrations.filter(item => item.version <= 45)) { migration.up(db); db.prepare('INSERT INTO schema_migrations VALUES (?,?)').run(migration.version, '2026-11-01'); } });
    db.prepare('INSERT INTO sessions (id, agent_id, state, cwd, run_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?)').run('ses_old', 'agent', 'idle', '/work', 'run', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
    db.prepare('INSERT INTO configs VALUES (?,?)').run('old:key', 'old value');
    const before = { sessions: db.prepare('SELECT * FROM sessions').all(), configs: db.prepare('SELECT * FROM configs ORDER BY key').all() };
    expect(tableNames(db)).not.toContain('workspace_approval_rules');
    runMigrations(db);
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS);
    expect(columnNames(db, 'workspace_approval_rules')).toEqual(['id', 'app_id', 'workspace', 'pattern', 'created_by', 'created_at']);
    expect({ sessions: db.prepare('SELECT * FROM sessions').all(), configs: db.prepare('SELECT * FROM configs ORDER BY key').all() }).toEqual(before);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    // 规则是白名单命令词以单个空格连接，可以是单个词（pytest）；必须记录机器人和创建人。
    for (const [index, pattern] of ['pytest', 'pnpm test', 'pnpm run build:web', 'make lint-all_2'].entries())
      db.prepare("INSERT INTO workspace_approval_rules VALUES (?,'cli_a','/r',?,'ou_a','t')").run(`ok${index}`, pattern);
    for (const pattern of ['', ' pytest', 'pytest ', 'pnpm  test', 'pnpm\ttest', '1pytest', 'pytest;rm', 'pnpm test $(x)', 'git log /tmp', 'a'.repeat(1025)])
      expect(() => db.prepare("INSERT INTO workspace_approval_rules VALUES ('x','cli_a','/r',?,'ou_a','t')").run(pattern), JSON.stringify(pattern)).toThrow(/CHECK/);
    db.prepare("DELETE FROM workspace_approval_rules").run();
    expect(() => db.prepare("INSERT INTO workspace_approval_rules VALUES ('x','cli_a','/r','pnpm test',NULL,'t')").run()).toThrow(/NOT NULL/);
    expect(() => db.prepare("INSERT INTO workspace_approval_rules VALUES ('x',NULL,'/r','pnpm test','ou_a','t')").run()).toThrow(/NOT NULL/);
    runMigrations(db);
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS);
    db.close();

    const first = createRepositories(filename);
    let id: string;
    try {
      const added = first.workspaceApprovalRules!.add({ appId: 'cli_a', workspace: '/repo', pattern: 'pnpm test', createdBy: 'ou_alice' });
      id = added.id;
      expect(added).toEqual({ id: expect.stringMatching(/^war_/), appId: 'cli_a', workspace: '/repo', pattern: 'pnpm test', createdBy: 'ou_alice', createdAt: expect.any(String) });
      expect(first.workspaceApprovalRules!.add({ appId: 'cli_a', workspace: '/repo', pattern: 'pnpm test', createdBy: 'ou_bob' })).toEqual(added);
      first.workspaceApprovalRules!.add({ appId: 'cli_a', workspace: '/repo-worktree', pattern: 'pnpm test', createdBy: 'ou_alice' });
      first.workspaceApprovalRules!.add({ appId: 'cli_b', workspace: '/repo', pattern: 'pnpm test', createdBy: 'ou_alice' });
    } finally { first.close(); }
    const reopened = createRepositories(filename);
    try {
      expect(reopened.workspaceApprovalRules!.list({ appId: 'cli_a', workspace: '/repo' })).toEqual([expect.objectContaining({ id, pattern: 'pnpm test', createdBy: 'ou_alice' })]);
      expect(reopened.workspaceApprovalRules!.list({ workspace: '/repo' })).toHaveLength(2);
      expect(reopened.workspaceApprovalRules!.list()).toHaveLength(3);
      expect(reopened.workspaceApprovalRules!.remove(id)).toBe(true);
      expect(reopened.workspaceApprovalRules!.remove(id)).toBe(false);
      expect(reopened.workspaceApprovalRules!.list({ appId: 'cli_a', workspace: '/repo' })).toEqual([]);
      expect(reopened.workspaceApprovalRules!.list({ appId: 'cli_b', workspace: '/repo' })).toHaveLength(1);
    } finally { reopened.close(); }
  });
  it('v47 indexes existing events for the history outline without touching them, and survives reopening', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dutydeck-v47-'));
    temporaryDirectories.push(directory);
    const filename = join(directory, 'state.sqlite');
    const db = new Database(filename);
    db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL)');
    withMigrationTransaction(db, () => { for (const migration of migrations.filter(item => item.version <= 46)) { migration.up(db); db.prepare('INSERT INTO schema_migrations VALUES (?,?)').run(migration.version, '2026-11-06'); } });
    db.prepare('INSERT INTO sessions (id, agent_id, state, cwd, run_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?)').run('ses_old', 'agent', 'idle', '/work', 'run', '2026-11-06T00:00:00.000Z', '2026-11-06T00:00:00.000Z');
    const insert = db.prepare('INSERT INTO events (id, session_id, sequence, type, timestamp, data, task_id) VALUES (?,?,?,?,?,?,?)');
    insert.run('e1', 'ses_old', 1, 'text', '2026-11-06T00:00:01.000Z', JSON.stringify({ role: 'user', text: 'hi' }), 't1');
    insert.run('e2', 'ses_old', 2, 'raw_terminal', '2026-11-06T00:00:02.000Z', '{not json', null);
    insert.run('e3', 'ses_old', 3, 'completed', '2026-11-06T00:00:03.000Z', '{}', 't1');
    const indexes = () => db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='events'").pluck().all();
    const before = db.prepare('SELECT * FROM events ORDER BY sequence').all();
    expect(indexes()).not.toContain('events_session_seq_type');
    runMigrations(db);
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS);
    expect(indexes()).toContain('events_session_seq_type');
    expect(db.pragma('index_info(events_session_seq_type)')).toMatchObject(['session_id', 'sequence', 'type', 'timestamp'].map(name => ({ name })));
    expect(db.prepare('SELECT * FROM events ORDER BY sequence').all()).toEqual(before);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    runMigrations(db);
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS);
    db.close();
    for (let open = 0; open < 2; open++) {
      const repos = createRepositories(filename);
      try {
        expect((await repos.events.listHistoryOutline!('ses_old')).turns).toMatchObject([{ id: 'e1', firstSequence: 1, lastSequence: 3, status: 'unverified' }]);
      } finally { repos.close(); }
    }
    const fresh = new Database(':memory:');
    runMigrations(fresh);
    expect(fresh.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='events_session_seq_type'").pluck().get()).toBe('events_session_seq_type');
    fresh.close();
  });
  it('repairs a database whose index-only migrations were numbered differently on another branch', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dutydeck-lineage-'));
    temporaryDirectories.push(directory);
    const filename = join(directory, 'state.sqlite');
    const db = new Database(filename);
    // 合入前的分支把 lark_inbox_indexes 记为 v47、history_user_text_index 记为 v48，且当时只记版本号。
    db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL)');
    const byName = (name: string) => migrations.find(migration => migration.name === name)!;
    const branchLineage = [...migrations.filter(item => item.version <= 46), { ...byName('lark_inbox_indexes'), version: 47 }, { ...byName('history_user_text_index'), version: 48 }];
    withMigrationTransaction(db, () => { for (const migration of branchLineage) { migration.up(db); db.prepare('INSERT INTO schema_migrations VALUES (?,?)').run(migration.version, '2026-11-05'); } });
    db.close();
    const repos = createRepositories(filename);
    try {
      expect((await repos.events.listHistoryOutline!('ses_missing')).turns).toEqual([]);
    } finally { repos.close(); }
    const upgraded = new Database(filename);
    const fresh = new Database(':memory:');
    runMigrations(fresh);
    const indexes = (target: Database.Database) => target.prepare("SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY name").pluck().all();
    const names = (target: Database.Database) => target.prepare('SELECT version, name FROM schema_migrations ORDER BY version').all();
    expect(indexes(upgraded)).toEqual(indexes(fresh));
    expect(names(upgraded)).toEqual(names(fresh));
    expect(names(fresh)).toEqual(migrations.map(({ version, name }) => ({ version, name })));
    expect(upgraded.pragma('integrity_check', { simple: true })).toBe('ok');
    upgraded.close();
    fresh.close();
  });
  it('refuses a database whose recorded migration name differs from this build', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dutydeck-lineage-'));
    temporaryDirectories.push(directory);
    const filename = join(directory, 'state.sqlite');
    createRepositories(filename).close();
    const db = new Database(filename);
    db.prepare("UPDATE schema_migrations SET name = 'branch_only_change' WHERE version = 46").run();
    const before = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
    db.close();
    expect(() => createRepositories(filename)).toThrow(/DATABASE_SCHEMA_LINEAGE_MISMATCH: migration 46 was recorded as "branch_only_change" but this build expects "workspace_approval_rules"/);
    const reopened = new Database(filename);
    expect(() => runMigrations(reopened)).toThrow(/DATABASE_SCHEMA_LINEAGE_MISMATCH/);
    expect(reopened.prepare('SELECT * FROM schema_migrations ORDER BY version').all()).toEqual(before);
    reopened.close();
  });
  it('declares migrations in ascending version order', () => {
    expect(migrations.map(migration => migration.version)).toEqual(ALL_VERSIONS)
  })

  it('creates all tables and records every migration on a fresh database', () => {
    const db = new Database(':memory:')
    runMigrations(db)
    const tables = tableNames(db)
    for (const name of [...BUSINESS_TABLES, 'schema_migrations']) expect(tables).toContain(name)
    const rows = db.prepare('SELECT version, applied_at FROM schema_migrations ORDER BY version').all() as Array<{ version: number; applied_at: string }>
    expect(rows).toHaveLength(ALL_VERSIONS.length)
    expect(rows.map(row => row.version)).toEqual(ALL_VERSIONS)
    for (const row of rows) expect(row.applied_at).toBeTruthy()
    db.prepare('INSERT INTO sessions (id, agent_id, state, cwd, run_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('ses_default_permission', 'agent', 'idle', '/tmp', 'run', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    expect(db.prepare('SELECT permission_mode FROM sessions WHERE id = ?').get('ses_default_permission'))
      .toEqual({ permission_mode: 'ask' })
    db.close()
  })

  it('v33 preserves old memory claims and pending input without inventing job receipts', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    withMigrationTransaction(db, () => { for (const migration of migrations.filter(item => item.version <= 32)) { migration.up(db); db.prepare('INSERT INTO schema_migrations VALUES (?,?)').run(migration.version, '2026-10-01'); } });
    const old = JSON.stringify({ v: 1, running: { kind: 'extraction', sessionId: 'unknown', token: 'old' }, pendingTurns: [{ taskId: 'unreadable', sessionId: 'old' }] });
    db.prepare('INSERT INTO configs(key,value) VALUES (?,?)').run('lark.memory.state.app.groups', old);
    runMigrations(db);
    expect(db.prepare('SELECT value FROM configs WHERE key=?').pluck().get('lark.memory.state.app.groups')).toBe(old);
    expect(db.prepare('SELECT COUNT(*) FROM memory_jobs').pluck().get()).toBe(0);
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS);
    db.close();
  });

  it('v31 pins terminal backends while preserving null legacy rows and validating persisted values', () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    withMigrationTransaction(db, () => {
      for (const migration of migrations.filter(item => item.version <= 30)) {
        migration.up(db)
        db.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(migration.version, '2026-01-01T00:00:00.000Z')
      }
    })
    const insert = db.prepare("INSERT INTO sessions (id, agent_id, state, cwd, run_id, created_at, updated_at) VALUES (?, 'agent', 'idle', '/tmp', 'run', '2026-01-01', '2026-01-01')")
    insert.run('legacy')
    runMigrations(db)
    const column = (db.pragma('table_info(sessions)') as Array<{ name: string; dflt_value: unknown }>).find(item => item.name === 'terminal_backend')!
    expect(column.dflt_value).toBeNull()
    expect(db.prepare('SELECT terminal_backend FROM sessions WHERE id = ?').get('legacy')).toEqual({ terminal_backend: null })
    insert.run('new-default')
    expect(db.prepare('SELECT terminal_backend FROM sessions WHERE id = ?').get('new-default')).toEqual({ terminal_backend: null })
    for (const backend of ['tmux', 'herdr']) {
      db.prepare('UPDATE sessions SET terminal_backend = ? WHERE id = ?').run(backend, 'new-default')
      expect(db.prepare('SELECT terminal_backend FROM sessions WHERE id = ?').get('new-default')).toEqual({ terminal_backend: backend })
    }
    expect(() => db.prepare('UPDATE sessions SET terminal_backend = ? WHERE id = ?').run('pty', 'new-default')).toThrow(/CHECK constraint failed/)
    expect(db.prepare('SELECT terminal_backend FROM sessions WHERE id = ?').get('new-default')).toEqual({ terminal_backend: 'herdr' })
    db.close()
  })

  it('v32 adds a steering ledger to v31 without changing existing queued tasks', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    withMigrationTransaction(db, () => { for (const migration of migrations.filter(m => m.version <= 31)) { migration.up(db); db.prepare('INSERT INTO schema_migrations VALUES (?,?)').run(migration.version,'2026-10-01'); } });
    db.prepare("INSERT INTO sessions(id,agent_id,state,cwd,run_id,created_at,updated_at) VALUES ('s','a','idle','/tmp','r','2026-10-01','2026-10-01')").run();
    db.prepare("INSERT INTO tasks(id,session_id,prompt,status,created_at,updated_at) VALUES ('t','s','original','queued','2026-10-01','2026-10-01')").run();
    const before = db.prepare('SELECT * FROM tasks').all(); runMigrations(db);
    expect(db.prepare('SELECT * FROM tasks').all()).toEqual(before);
    expect(db.prepare('SELECT * FROM task_steering_operations').all()).toEqual([]);
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS); runMigrations(db);
    expect(db.pragma('foreign_key_check')).toEqual([]); db.close();
  });

  it('v34 adds the session insight derived-cache tables with cascade foreign keys and indexes', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    withMigrationTransaction(db, () => { for (const migration of migrations.filter(m => m.version <= 32)) { migration.up(db); db.prepare('INSERT INTO schema_migrations VALUES (?,?)').run(migration.version,'2026-10-02'); } });
    expect(tableNames(db)).not.toContain('insight_sources');
    runMigrations(db);
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS);
    for (const table of ['insight_sources', 'insight_snapshots', 'insight_events', 'insight_refresh']) {
      expect(tableNames(db)).toContain(table);
    }

    const indexNames = (table: string): string[] =>
      (db.pragma(`index_list(${table})`) as Array<{ name: string }>).map(index => index.name);
    expect(indexNames('insight_events')).toEqual(
      expect.arrayContaining(['insight_events_kind', 'insight_events_result', 'insight_events_event_id'])
    );
    expect(indexNames('insight_snapshots')).toContain('insight_snapshots_active_cache_key');
    expect(db.pragma('foreign_key_check')).toEqual([]);

    // Dangling references are rejected under FK enforcement.
    db.pragma('foreign_keys = ON');
    expect(() => db.prepare(
      "INSERT INTO insight_sources(observation_id,session_id,run_id,driver_instance_id,proof_kind,private_payload_json,created_at) VALUES ('o','missing','r','d','launch_observed','{}','2026-10-03')"
    ).run()).toThrow(/FOREIGN KEY/);
    expect(() => db.prepare(
      "INSERT INTO insight_refresh(session_id,state) VALUES ('missing','idle')"
    ).run()).toThrow(/FOREIGN KEY/);

    // A snapshot cannot reference a missing session.
    expect(() => db.prepare(
      "INSERT INTO insight_snapshots(snapshot_id,session_id,cache_key,schema_version,engine_version,parser_version,metric_version,redaction_version,created_at) VALUES ('snap','missing',lower(hex(randomblob(32))),1,'e','p','m','r','2026-10-03')"
    ).run()).toThrow(/FOREIGN KEY/);

    // Events cascade when their snapshot is deleted.
    db.prepare("INSERT INTO sessions(id,agent_id,state,cwd,run_id,created_at,updated_at) VALUES ('s','a','idle','/tmp','r','2026-10-03','2026-10-03')").run();
    db.prepare(
      "INSERT INTO insight_snapshots(snapshot_id,session_id,cache_key,schema_version,engine_version,parser_version,metric_version,redaction_version,created_at) VALUES ('snap','s',lower(hex(randomblob(32))),1,'e','p','m','r','2026-10-03')"
    ).run();
    db.prepare("INSERT INTO insight_events(snapshot_id,ordinal,event_id,kind,event_json) VALUES ('snap',0,'e','tool_call','{}')").run();
    db.prepare("DELETE FROM insight_snapshots WHERE snapshot_id='snap'").run();
    expect(db.prepare('SELECT COUNT(*) AS c FROM insight_events').get()).toEqual({ c: 0 });
    db.close();
  });

  it('v34 upgrades a real master v33 database, preserving memory_jobs rows and creating the insight cache tables', async () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    // A real current master database: every migration through v33 (memory_jobs) applied.
    withMigrationTransaction(db, () => { for (const migration of migrations.filter(m => m.version <= 33)) { migration.up(db); db.prepare('INSERT INTO schema_migrations VALUES (?,?)').run(migration.version,'2026-10-03'); } });
    expect(tableNames(db)).toContain('memory_jobs');
    expect(tableNames(db)).not.toContain('insight_sources');

    // An unsettled memory job written through the real v33 repository API.
    const scope = { appId: 'app', pool: 'groups' };
    const job: MemoryJob = {
      id: 'memory_' + 'a'.repeat(64), scope, revision: 0, claimToken: 'claim',
      kind: 'extraction', mode: 'compatible',
      input: { turns: [{ taskId: 'old' }] }, inputDigest: 'b'.repeat(64),
      versions: [
        { key: 'lark.memory.app.groups' },
        { key: 'lark.memory.ignore.app.groups' },
        { key: 'lark.bots' },
        { key: 'lark.credentials' }
      ],
      sessionId: 'ses_memory_' + 'a'.repeat(64),
      sessionInput: { agentId: 'agent', source: 'lark-memory', sourceId: 'app:groups:memory' },
      requests: [], state: 'prepared', createdAt: '2026-10-03T00:00:00Z'
    };
    const memoryJobs = createMemoryJobRepository(db);
    await memoryJobs.create(job);

    runMigrations(db);
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS);

    // The additive v34 migration must not touch the v33 memory_jobs ledger.
    expect(await memoryJobs.get(scope, job.id)).toMatchObject({ id: job.id, state: 'prepared', revision: 0 });
    expect(db.prepare('SELECT COUNT(*) AS c FROM memory_jobs').get()).toEqual({ c: 1 });

    // The four insight derived-cache tables are created on top of the v33 database.
    for (const table of ['insight_sources', 'insight_snapshots', 'insight_events', 'insight_refresh']) {
      expect(tableNames(db)).toContain(table);
    }
    expect(db.pragma('foreign_key_check')).toEqual([]);
    db.close();
  });

  it('is idempotent when run twice', () => {
    const db = new Database(':memory:')
    runMigrations(db)
    expect(() => runMigrations(db)).not.toThrow()
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS)
    db.close()
  })

  it('upgrades v13 remote chat facts without loss and expires unbound legacy rows', () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    const record = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
    for (const migration of migrations.slice(0, 13)) {
      migration.up(db)
      record.run(migration.version, '2026-01-01T00:00:00.000Z')
    }
    db.prepare('INSERT INTO secret_refs (id, schema_version, revision, kind, provider, reference_key, status, created_at, updated_at) VALUES (?, 1, 1, ?, ?, ?, ?, ?, ?)')
      .run('secret_legacy', 'lark_app_secret', 'keychain', 'synthetic-reference', 'configured', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    db.prepare('INSERT INTO channel_bots (id, schema_version, revision, channel, external_app_id, display_name, brand, credential_ref, state, desired_listener_state, full_trust_confirmed, created_at, updated_at) VALUES (?, 1, 1, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)')
      .run('bot_legacy', 'lark', 'synthetic-app', 'Legacy Bot', 'feishu', 'secret_legacy', 'staged', 'disabled', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    db.prepare('INSERT INTO remote_chat_facts (id, schema_version, revision, channel_bot_id, external_chat_id, membership_state, chat_type, display_name, observed_at, last_success_at, error_code, created_at, updated_at) VALUES (?, 1, 1, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)')
      .run('chat_legacy', 'bot_legacy', 'synthetic-chat', 'member', 'group', 'Synthetic Legacy Group', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')

    runMigrations(db)

    expect(db.prepare('SELECT external_chat_id, display_name, expires_at, credential_ref_id, identity_fact_id FROM remote_chat_facts WHERE id = ?').get('chat_legacy')).toEqual({
      external_chat_id: 'synthetic-chat',
      display_name: 'Synthetic Legacy Group',
      expires_at: '1970-01-01T00:00:00.000Z',
      credential_ref_id: null,
      identity_fact_id: null
    })
    expect(db.prepare('SELECT COUNT(*) AS count FROM remote_identity_facts').get()).toEqual({ count: 0 })
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS)
    db.close()
  })

  it('upgrades a legacy database missing the patched columns', () => {
    const db = new Database(':memory:')
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, state TEXT NOT NULL, cwd TEXT NOT NULL, run_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE channel_mappings (id TEXT PRIMARY KEY, channel TEXT NOT NULL, external_id TEXT NOT NULL, session_id TEXT NOT NULL, created_at TEXT NOT NULL);
    `)
    runMigrations(db)
    const sessionColumns = columnNames(db, 'sessions')
    for (const name of SESSION_PATCH_COLUMNS) expect(sessionColumns).toContain(name)
    expect(columnNames(db, 'channel_mappings')).toContain('extra')
    expect(columnNames(db, 'tasks')).toContain('execution_context')
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS)
    db.close()
  })

  it('upgrades a v8 database without losing queued tasks and adds the recovery index', () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    const record = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
    for (const migration of migrations.slice(0, 8)) {
      migration.up(db)
      record.run(migration.version, '2025-01-01T00:00:00.000Z')
    }
    db.prepare('INSERT INTO tasks (id, session_id, prompt, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('task_queued', 'ses_legacy', 'keep me', 'queued', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')

    runMigrations(db)

    expect(columnNames(db, 'tasks')).toContain('execution_context')
    expect(db.prepare('SELECT prompt, status, execution_context FROM tasks WHERE id = ?').get('task_queued'))
      .toEqual({ prompt: 'keep me', status: 'queued', execution_context: null })
    expect((db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'tasks_session_created'").get() as { name: string }).name)
      .toBe('tasks_session_created')
    const taskPlan = db.prepare('EXPLAIN QUERY PLAN SELECT * FROM tasks WHERE session_id = ? ORDER BY created_at').all('ses_legacy') as Array<{ detail: string }>
    expect(taskPlan.some(row => row.detail.includes('tasks_session_created'))).toBe(true)
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS)
    db.close()
  })

  it('upgrades a v9 database to ask-by-default without changing existing full-trust sessions', () => {
    const db = new Database(':memory:')
    db.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, state TEXT NOT NULL,
        cwd TEXT NOT NULL, model TEXT, reasoning_effort TEXT, system_prompt TEXT,
        permission_mode TEXT DEFAULT 'full-trust', source TEXT, source_id TEXT,
        archived_at TEXT, protocol TEXT, run_id TEXT NOT NULL, error TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
    `)
    const record = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
    for (let version = 1; version <= 9; version++) record.run(version, '2025-01-01T00:00:00.000Z')
    db.prepare('INSERT INTO sessions (id, agent_id, state, cwd, permission_mode, run_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('ses_existing_full_trust', 'agent', 'idle', '/tmp', 'full-trust', 'run-old', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')

    runMigrations(db)

    expect(db.prepare('SELECT permission_mode FROM sessions WHERE id = ?').get('ses_existing_full_trust'))
      .toEqual({ permission_mode: 'full-trust' })
    db.prepare('INSERT INTO sessions (id, agent_id, state, cwd, run_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('ses_future_default', 'agent', 'idle', '/tmp', 'run-new', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    expect(db.prepare('SELECT permission_mode FROM sessions WHERE id = ?').get('ses_future_default'))
      .toEqual({ permission_mode: 'ask' })
    const permissionColumn = (db.pragma('table_info(sessions)') as Array<{ name: string; dflt_value: string | null }>)
      .find(column => column.name === 'permission_mode')
    expect(permissionColumn?.dflt_value).toBe("'ask'")
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS)
    db.close()
  })

  it('adds v11 foundation tables without rewriting v10 legacy data', () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    const record = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
    for (const migration of migrations.slice(0, 10)) {
      migration.up(db)
      record.run(migration.version, '2026-01-01T00:00:00.000Z')
    }
    const agentJson = JSON.stringify({ id: 'legacy-agent', command: 'legacy-command', env: { PRIVATE_TOKEN: 'migration-canary' } })
    const botsJson = JSON.stringify([{ appId: 'cli_legacy', appSecret: 'legacy-secret-canary', listening: false }])
    db.prepare('INSERT INTO agent_configs (id, json, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('legacy-agent', agentJson, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    db.prepare('INSERT INTO configs (key, value) VALUES (?, ?)').run('lark.bots', botsJson)
    db.prepare('INSERT INTO sessions (id, agent_id, state, cwd, permission_mode, run_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('legacy-session', 'legacy-agent', 'idle', '/legacy/workspace', 'ask', 'legacy-run', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')

    runMigrations(db)

    expect(db.prepare('SELECT json FROM agent_configs WHERE id = ?').get('legacy-agent')).toEqual({ json: agentJson })
    expect(db.prepare('SELECT value FROM configs WHERE key = ?').get('lark.bots')).toEqual({ value: botsJson })
    expect(db.prepare('SELECT agent_id, state, cwd, permission_mode, run_id FROM sessions WHERE id = ?').get('legacy-session'))
      .toEqual({ agent_id: 'legacy-agent', state: 'idle', cwd: '/legacy/workspace', permission_mode: 'ask', run_id: 'legacy-run' })
    expect(db.prepare('SELECT COUNT(*) AS count FROM secret_refs').get()).toEqual({ count: 0 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM channel_bots').get()).toEqual({ count: 0 })
    expect(columnNames(db, 'secret_refs')).not.toContain('value')
    expect(columnNames(db, 'secret_refs')).not.toContain('secret')
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS)
    db.close()
  })

  it('adds v12 group-policy tables without changing v11 or legacy rows', () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    const record = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
    for (const migration of migrations.slice(0, 11)) {
      migration.up(db)
      record.run(migration.version, '2026-08-30T00:00:00.000Z')
    }
    db.prepare('INSERT INTO agent_configs (id, json, created_at, updated_at) VALUES (?, ?, ?, ?)').run('legacy-v12', '{"private":"unchanged"}', '2026-08-30T00:00:00.000Z', '2026-08-30T00:00:00.000Z')
    db.prepare(`INSERT INTO channel_bots (id, schema_version, revision, channel, external_app_id, display_name, brand, state, desired_listener_state, full_trust_confirmed, created_at, updated_at) VALUES (?, 1, 1, 'lark', ?, ?, 'feishu', 'disabled', 'disabled', 0, ?, ?)`)
      .run('bot-v11', 'cli_v11', 'V11 Bot', '2026-08-30T00:00:00.000Z', '2026-08-30T00:00:00.000Z')

    runMigrations(db)

    expect(db.prepare('SELECT json FROM agent_configs WHERE id = ?').get('legacy-v12')).toEqual({ json: '{"private":"unchanged"}' })
    expect(db.prepare('SELECT revision, state, desired_listener_state, full_trust_confirmed FROM channel_bots WHERE id = ?').get('bot-v11'))
      .toEqual({ revision: 1, state: 'disabled', desired_listener_state: 'disabled', full_trust_confirmed: 0 })
    for (const table of ['channel_bot_policies', 'group_bindings', 'remote_chat_facts', 'role_assignments']) expect(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 })
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS)
    db.close()
  })

  it('v15 把 v13 写死在 CHECK 约束里的旧品牌名重建掉，并改写已有行', () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    const record = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
    for (const migration of migrations.slice(0, 14)) {
      migration.up(db)
      record.run(migration.version, '2026-09-01T00:00:00.000Z')
    }
    db.prepare(`INSERT INTO channel_bots (id, schema_version, revision, channel, external_app_id, display_name, brand, state, desired_listener_state, full_trust_confirmed, created_at, updated_at) VALUES (?, 1, 1, 'lark', ?, ?, 'feishu', 'disabled', 'disabled', 0, ?, ?)`)
      .run('bot-legacy', 'cli_legacy', 'Legacy Bot', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')
    // 还原成改名前的落盘形态：v13 当时把 'dockmux' 写进了约束，老库磁盘上至今还是它。
    const original = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'schedule_definitions'").get() as { sql: string }
    db.exec('DROP TABLE schedule_definitions')
    db.exec(original.sql.replace("'dutydeck'", "'dockmux'"))
    db.prepare(`INSERT INTO schedule_definitions (
      id, schema_version, revision, channel_bot_id, name, trigger_kind, interval_seconds, interval_anchor_at,
      timezone, dst_gap_policy, dst_overlap_policy, delivery_mode, chat_ref, continuation_policy, payload_ref,
      source_ownership, source_namespace, source_enabled, state, desired_executor_state, current_generation,
      created_at, updated_at
    ) VALUES (?, 1, 1, ?, ?, 'interval', 3600, ?, 'Asia/Shanghai', 'skip', 'first', 'chat', ?, 'same_thread', ?, 'dockmux', 'ns', 1, 'staged', 'disabled', 1, ?, ?)`)
      .run('sched-legacy', 'bot-legacy', '旧库里的排程', '2026-09-01T00:00:00.000Z', 'chat-1', 'payload-1',
           '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')

    runMigrations(db)

    const rebuilt = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'schedule_definitions'").get() as { sql: string }
    expect(rebuilt.sql).toContain("source_ownership IN ('dutydeck', 'botmux')")
    expect(rebuilt.sql).not.toContain("'dockmux'")
    expect(db.prepare('SELECT source_ownership, name FROM schedule_definitions WHERE id = ?').get('sched-legacy'))
      .toEqual({ source_ownership: 'dutydeck', name: '旧库里的排程' })
    // 索引必须跟着重建回来，否则唯一性保护在重建后就没了
    const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='schedule_definitions'").all() as Array<{ name: string }>).map(row => row.name)
    expect(indexes).toContain('schedule_definitions_source')
    expect(indexes).toContain('schedule_definitions_bot_state')
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok')
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS)
    db.close()
  })

  it('v15 在已经是新名字的库上什么都不做', () => {
    const db = new Database(':memory:')
    runMigrations(db)
    const before = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'schedule_definitions'").get() as { sql: string }
    runMigrations(db)
    const after = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'schedule_definitions'").get() as { sql: string }
    expect(after.sql).toBe(before.sql)
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS)
    db.close()
  })

  it('v16 给 tasks 补 interrupted_by_actor 列，旧任务读回为 undefined', () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    const record = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
    for (const migration of migrations.slice(0, 15)) {
      migration.up(db)
      record.run(migration.version, '2026-09-01T00:00:00.000Z')
    }
    db.prepare('INSERT INTO tasks (id, session_id, prompt, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('task_legacy', 'ses_legacy', 'old', 'running', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')

    runMigrations(db)

    expect(columnNames(db, 'tasks')).toContain('interrupted_by_actor')
    // 迁移前的历史行该列为 NULL，仓储读出归一化为缺省而非 null。
    expect(db.prepare('SELECT interrupted_by_actor FROM tasks WHERE id = ?').get('task_legacy'))
      .toEqual({ interrupted_by_actor: null })
    db.close()
  })

  it('v17 给 tasks 补 queue_position 列并保持可空', () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    const record = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
    for (const migration of migrations.slice(0, 16)) {
      migration.up(db)
      record.run(migration.version, '2026-09-01T00:00:00.000Z')
    }
    db.prepare('INSERT INTO tasks (id, session_id, prompt, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('task_running', 'ses_a', 'running task', 'running', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')

    runMigrations(db)

    expect(columnNames(db, 'tasks')).toContain('queue_position')
    // 非 queued 任务不回填，保持 NULL。
    expect(db.prepare('SELECT queue_position FROM tasks WHERE id = ?').get('task_running'))
      .toEqual({ queue_position: null })
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS)
    db.close()
  })

  it('v17 按每 session created_at、rowid 稳定顺序给存量 queued 任务回填 1..N', () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    const record = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
    for (const migration of migrations.slice(0, 16)) {
      migration.up(db)
      record.run(migration.version, '2026-09-01T00:00:00.000Z')
    }
    const insert = db.prepare('INSERT INTO tasks (id, session_id, prompt, status, execution_context, interrupted_by_actor, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    // ses_a：三个 queued，created_at 相同，靠 rowid 决定先后；一个 running 不参与。
    insert.run('a1', 'ses_a', 'a-one', 'queued', null, null, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')
    insert.run('a2', 'ses_a', 'a-two', 'queued', null, null, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')
    insert.run('a3', 'ses_a', 'a-three', 'running', null, null, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')
    insert.run('a4', 'ses_a', 'a-four', 'queued', null, null, '2026-09-02T00:00:00.000Z', '2026-09-02T00:00:00.000Z')
    // ses_b：独立从 1 开始。
    insert.run('b1', 'ses_b', 'b-one', 'queued', null, null, '2026-09-03T00:00:00.000Z', '2026-09-03T00:00:00.000Z')
    // 已经有位置的 queued 行不被回填改动。模拟列已存在的库：手工补列后预置 42，
    // v17 的 ensureColumn 会跳过补列，回填只处理 NULL 位置行。
    insert.run('b2', 'ses_b', 'b-two', 'queued', null, null, '2026-09-04T00:00:00.000Z', '2026-09-04T00:00:00.000Z')
    db.exec('ALTER TABLE tasks ADD COLUMN queue_position INTEGER')
    db.prepare('UPDATE tasks SET queue_position = 42 WHERE id = ?').run('b2')

    runMigrations(db)

    const positions = (ids: string[]) => ids.map(id => {
      const row = db.prepare('SELECT queue_position, created_at, updated_at, status, execution_context FROM tasks WHERE id = ?').get(id) as Record<string, unknown>
      return [id, row.queue_position]
    })
    expect(positions(['a1', 'a2', 'a4'])).toEqual([['a1', 1], ['a2', 2], ['a4', 3]])
    expect(db.prepare('SELECT queue_position FROM tasks WHERE id = ?').get('a3')).toEqual({ queue_position: null })
    expect(db.prepare('SELECT queue_position FROM tasks WHERE id = ?').get('b1')).toEqual({ queue_position: 1 })
    // 已有位置不被覆盖。
    expect(db.prepare('SELECT queue_position FROM tasks WHERE id = ?').get('b2')).toEqual({ queue_position: 42 })
    // 其他字段不被迁移改写。
    const untouched = db.prepare('SELECT created_at, updated_at, status, execution_context FROM tasks WHERE id = ?').get('a1')
    expect(untouched).toEqual({
      created_at: '2026-09-01T00:00:00.000Z',
      updated_at: '2026-09-01T00:00:00.000Z',
      status: 'queued',
      execution_context: null
    })
    db.close()
  })

  it('v17 重复执行迁移不改变已回填顺序', () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    const record = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
    for (const migration of migrations.slice(0, 16)) {
      migration.up(db)
      record.run(migration.version, '2026-09-01T00:00:00.000Z')
    }
    db.prepare('INSERT INTO tasks (id, session_id, prompt, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('q1', 'ses_a', 'one', 'queued', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')
    db.prepare('INSERT INTO tasks (id, session_id, prompt, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('q2', 'ses_a', 'two', 'queued', '2026-09-02T00:00:00.000Z', '2026-09-02T00:00:00.000Z')

    runMigrations(db)
    const afterFirst = db.prepare('SELECT id, queue_position FROM tasks ORDER BY queue_position').all()
    runMigrations(db)
    const afterSecond = db.prepare('SELECT id, queue_position FROM tasks ORDER BY queue_position').all()
    expect(afterSecond).toEqual(afterFirst)
    expect(afterSecond).toEqual([
      { id: 'q1', queue_position: 1 },
      { id: 'q2', queue_position: 2 }
    ])
    db.close()
  })

  it('v17 在缺 tasks 表的模拟夹具上按既有模式跳过', () => {
    const db = new Database(':memory:')
    // 模拟 v16 测试夹具：手工标记迁移已应用，但根本没有 tasks 表。
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    const record = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
    for (let version = 1; version <= 16; version++) record.run(version, '2026-09-01T00:00:00.000Z')
    expect(() => migrations[16]!.up(db)).not.toThrow()
    expect(tableNames(db)).not.toContain('tasks')
    db.close()
  })

  it('adds v13 Schedule ledgers as disabled control-plane tables without creating runtime work', () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    const record = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
    for (const migration of migrations.slice(0, 12)) {
      migration.up(db)
      record.run(migration.version, '2026-08-30T00:00:00.000Z')
    }
    db.prepare(`INSERT INTO channel_bots (id, schema_version, revision, channel, external_app_id, display_name, brand, state, desired_listener_state, full_trust_confirmed, created_at, updated_at) VALUES (?, 1, 1, 'lark', ?, ?, 'feishu', 'disabled', 'disabled', 0, ?, ?)`).run('bot-v13', 'cli_v13', 'V13 Bot', '2026-08-30T00:00:00.000Z', '2026-08-30T00:00:00.000Z')

    runMigrations(db)

    for (const table of ['schedule_definitions', 'schedule_generations', 'schedule_occurrences', 'schedule_watermarks', 'schedule_leases', 'archived_integrations']) {
      expect(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 })
    }
    expect(db.prepare('SELECT revision, state, desired_listener_state FROM channel_bots WHERE id = ?').get('bot-v13')).toEqual({ revision: 1, state: 'disabled', desired_listener_state: 'disabled' })
    expect(db.prepare('SELECT COUNT(*) AS count FROM tasks').get()).toEqual({ count: 0 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM sessions').get()).toEqual({ count: 0 })
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS)
    db.close()
  })

  it('v22 给按旧 v20 建好的库补上判定预算列，默认 60 且不动已有行', () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    const record = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
    for (const migration of migrations.slice(0, 20)) {
      migration.up(db)
      record.run(migration.version, '2026-09-01T00:00:00.000Z')
    }
    // 旧版 v20 建表没有这一列，现在的 v20 已经带上；删掉才能还原线上旧库的形态。
    db.exec('ALTER TABLE collaboration_settings DROP COLUMN max_decisions_per_hour')
    db.prepare(`INSERT INTO collaboration_settings (app_id, chat_id, revision, participation, instructions, notifications_paused, max_proactive_per_hour, retention_days, policy_version, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('cli_legacy', 'oc_legacy', 3, 'observe', '旧群指令', 0, 2, 30, 'v1', '2026-09-01T00:00:00.000Z')

    runMigrations(db)

    expect(columnNames(db, 'collaboration_settings')).toContain('max_decisions_per_hour')
    expect(db.prepare('SELECT participation, instructions, max_proactive_per_hour, max_decisions_per_hour FROM collaboration_settings WHERE app_id = ?').get('cli_legacy'))
      .toEqual({ participation: 'observe', instructions: '旧群指令', max_proactive_per_hour: 2, max_decisions_per_hour: 60 })
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS)
    db.close()
  })

  it('v24 preserves all legacy participation modes as explicit overrides', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'collaboration-v24-'))
    temporaryDirectories.push(directory)
    const path = join(directory, 'legacy.sqlite')
    const db = new Database(path)
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    const at = '2026-09-01T00:00:00.000Z'
    const record = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
    withMigrationTransaction(db, () => {
      for (const migration of migrations.filter(item => item.version <= 23)) {
        migration.up(db)
        record.run(migration.version, at)
      }
    })
    // The schema creator also supports fresh callers; remove the new column to reproduce v23.
    db.exec('ALTER TABLE collaboration_settings DROP COLUMN participation_inherited')
    expect(columnNames(db, 'collaboration_settings')).not.toContain('participation_inherited')
    const insert = db.prepare(`INSERT INTO collaboration_settings (app_id, chat_id, revision, participation, instructions, notifications_paused, max_proactive_per_hour, retention_days, policy_version, updated_at) VALUES (?, ?, 3, ?, '旧指令', 0, 2, 30, 'v1', ?)`)
    for (const participation of ['off', 'observe', 'selective']) insert.run('cli_legacy', participation, participation, at)
    db.close()

    const repos = createRepositories(path)
    try {
      for (const participation of ['off', 'observe', 'selective']) {
        const scope = { appId: 'cli_legacy', chatId: participation }
        const settings = await repos.collaboration.getSettings(scope)
        expect(settings).toMatchObject({ participation, inheritParticipation: false, instructions: '旧指令', revision: 3, updatedAt: at })
        expect((await repos.collaboration.snapshot(scope)).settings).toEqual(settings)
      }
      expect(await repos.collaboration.getSettings({ appId: 'cli_legacy', chatId: 'new' }))
        .toMatchObject({ participation: 'off', inheritParticipation: true, revision: 0 })
    } finally {
      repos.close()
    }
    const migrated = new Database(path)
    expect(appliedVersions(migrated)).toEqual(ALL_VERSIONS)
    expect(migrated.prepare('SELECT participation_inherited FROM collaboration_settings').all())
      .toEqual([{ participation_inherited: 0 }, { participation_inherited: 0 }, { participation_inherited: 0 }])
    migrated.close()
  })

  it('v35 让群参与接受「积极」档，重建表时原样保留已有设置和继承标记', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'collaboration-v35-'))
    temporaryDirectories.push(directory)
    const path = join(directory, 'v34.sqlite')
    const db = new Database(path)
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    const at = '2026-10-01T00:00:00.000Z'
    withMigrationTransaction(db, () => {
      for (const migration of migrations.filter(item => item.version <= 34)) { migration.up(db); db.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(migration.version, at) }
    })
    const insertSql = `INSERT INTO collaboration_settings (app_id, chat_id, revision, participation, participation_inherited, instructions, notifications_paused, max_proactive_per_hour, max_decisions_per_hour, retention_days, policy_version, updated_at) VALUES ('cli_v34', ?, 2, ?, ?, '旧指令', 1, 3, 40, 30, 'v1', ?)`
    const insert = db.prepare(insertSql)
    insert.run('oc_off', 'off', 1, at); insert.run('oc_observe', 'observe', 0, at); insert.run('oc_selective', 'selective', 0, at)
    expect(() => insert.run('oc_eager', 'eager', 0, at)).toThrow(/CHECK/)
    const before = db.prepare('SELECT * FROM collaboration_settings ORDER BY chat_id').all()
    runMigrations(db)
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS)
    expect(db.prepare('SELECT * FROM collaboration_settings ORDER BY chat_id').all()).toEqual(before)
    db.prepare(insertSql).run('oc_eager', 'eager', 0, at)
    expect(() => db.prepare(insertSql).run('oc_bad', 'loud', 0, at)).toThrow(/CHECK/)
    runMigrations(db)
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS)
    db.close()
    const repos = createRepositories(path)
    try {
      expect(await repos.collaboration.getSettings({ appId: 'cli_v34', chatId: 'oc_eager' })).toMatchObject({ participation: 'eager', inheritParticipation: false })
      expect(await repos.collaboration.getSettings({ appId: 'cli_v34', chatId: 'oc_off' })).toMatchObject({ participation: 'off', inheritParticipation: true, maxDecisionsPerHour: 40, notificationsPaused: true })
    } finally { repos.close() }
  })

  it('v35 能升级线上库的真实表结构（后加的列追加在建表语句末尾）', () => {
    const db = new Database(':memory:')
    // 线上库 collaboration_settings 的建表语句原文：v22、v24 用 ALTER TABLE 追加了两列。
    db.exec(`CREATE TABLE collaboration_settings (
      app_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
      participation TEXT NOT NULL CHECK (participation IN ('off', 'observe', 'selective')),
      instructions TEXT NOT NULL CHECK (length(instructions) <= 8000),
      notifications_paused INTEGER NOT NULL CHECK (notifications_paused IN (0, 1)),
      max_proactive_per_hour INTEGER NOT NULL CHECK (max_proactive_per_hour >= 0 AND max_proactive_per_hour <= 60),
      retention_days INTEGER NOT NULL CHECK (retention_days >= 1 AND retention_days <= 365),
      policy_version TEXT NOT NULL CHECK (length(policy_version) <= 64),
      updated_at TEXT NOT NULL, max_decisions_per_hour INTEGER NOT NULL DEFAULT 60 CHECK (max_decisions_per_hour >= 0 AND max_decisions_per_hour <= 500), participation_inherited INTEGER NOT NULL DEFAULT 0 CHECK (participation_inherited IN (0, 1)),
      PRIMARY KEY (app_id, chat_id)
    )`)
    db.prepare(`INSERT INTO collaboration_settings VALUES ('cli_live', 'oc_live', 4, 'selective', '指令', 0, 6, 30, 'v1', '2026-09-25T00:00:00.000Z', 20, 1)`).run()
    const before = db.prepare('SELECT * FROM collaboration_settings').all()
    allowEagerParticipation(db)
    expect(db.prepare('SELECT * FROM collaboration_settings').all()).toEqual(before)
    expect(columnNames(db, 'collaboration_settings')).toEqual(['app_id', 'chat_id', 'revision', 'participation', 'instructions', 'notifications_paused', 'max_proactive_per_hour', 'retention_days', 'policy_version', 'updated_at', 'max_decisions_per_hour', 'participation_inherited'])
    db.prepare(`UPDATE collaboration_settings SET participation = 'eager' WHERE chat_id = 'oc_live'`).run()
    expect(() => db.prepare(`INSERT INTO collaboration_settings VALUES ('cli_live', 'oc_dup', 1, 'eager', '', 0, 6, 30, 'v1', 'x', 60, 0)`).run()).not.toThrow()
    expect(() => db.prepare(`INSERT INTO collaboration_settings VALUES ('cli_live', 'oc_dup', 1, 'eager', '', 0, 6, 30, 'v1', 'x', 60, 0)`).run()).toThrow(/UNIQUE|PRIMARY/)
    allowEagerParticipation(db)
    db.close()
  })

  it('v36 给 v35 旧库补上群分工表，原有协作设置原样保留', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'collaboration-v36-'))
    temporaryDirectories.push(directory)
    const path = join(directory, 'v35.sqlite')
    const db = new Database(path)
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    const at = '2026-10-05T00:00:00.000Z'
    withMigrationTransaction(db, () => {
      for (const migration of migrations.filter(item => item.version <= 35)) { migration.up(db); db.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(migration.version, at) }
    })
    // 现在的 v20 建表时顺带建了分工表；删掉才能还原线上 v35 旧库的形态。
    db.exec('DROP TABLE collaboration_duties')
    db.prepare(`INSERT INTO collaboration_settings (app_id, chat_id, revision, participation, participation_inherited, instructions, notifications_paused, max_proactive_per_hour, max_decisions_per_hour, retention_days, policy_version, updated_at) VALUES ('cli_v35', 'oc_v35', 4, 'eager', 0, '旧指令', 0, 3, 40, 30, 'v1', ?)`).run(at)
    db.close()

    const repos = createRepositories(path)
    try {
      const scope = { appId: 'cli_v35', chatId: 'oc_v35' }
      expect(await repos.collaboration.getSettings(scope)).toMatchObject({ participation: 'eager', inheritParticipation: false, instructions: '旧指令', revision: 4, maxDecisionsPerHour: 40 })
      expect(await repos.collaboration.getDuty(scope)).toMatchObject({ scope, revision: 0 })
      const duty = await repos.collaboration.updateDuty(scope, { expectedRevision: 0, responder: { appId: 'cli_v35', since: at } }, 'ou_admin')
      expect(duty).toMatchObject({ revision: 1, responder: { appId: 'cli_v35' } })
      expect((await repos.collaboration.getSettings(scope)).revision).toBe(4)
    } finally { repos.close() }
    const migrated = new Database(path)
    expect(appliedVersions(migrated)).toEqual(ALL_VERSIONS)
    expect(tableNames(migrated)).toContain('collaboration_duties')
    migrated.close()
  })

  it('v51 给已有群分工补接话声明水位，重复迁移与重开数据库保持原记录和外键完整', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'collaboration-v51-'))
    temporaryDirectories.push(directory)
    const path = join(directory, 'v50.sqlite')
    const db = new Database(path)
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    const at = '2026-11-16T00:00:00.000Z'
    withMigrationTransaction(db, () => {
      for (const migration of migrations.filter(item => item.version <= 50)) { migration.up(db); db.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(migration.version, at) }
    })
    // 当前建表语句已包含新列；去掉它，还原真实 v50 数据库的列形态。
    db.exec('ALTER TABLE collaboration_duties DROP COLUMN responder_watermark_json')
    db.prepare(`INSERT INTO collaboration_duties (app_id,chat_id,revision,responder_json,alarm_json,scenarios_json,updated_by,updated_at)
      VALUES ('cli_v50','oc_v50',3,?,'{}','{}','ou_admin',?)`).run(JSON.stringify({ appId: 'cli_flash', since: at }), at)
    db.close()

    const repos = createRepositories(path)
    const scope = { appId: 'cli_v50', chatId: 'oc_v50' }
    try {
      expect(await repos.collaboration.getDuty(scope)).toMatchObject({ revision: 3, responder: { appId: 'cli_flash', since: at } })
      expect((await repos.collaboration.getDuty(scope)).responderWatermark).toBeUndefined()
    } finally { repos.close() }
    const migrated = new Database(path)
    expect(columnNames(migrated, 'collaboration_duties')).toContain('responder_watermark_json')
    expect(appliedVersions(migrated)).toEqual(ALL_VERSIONS)
    expect(migrated.pragma('foreign_key_check')).toEqual([])
    runMigrations(migrated)
    expect(appliedVersions(migrated)).toEqual(ALL_VERSIONS)
    migrated.close()

    const reopened = createRepositories(path)
    try { expect(await reopened.collaboration.getDuty(scope)).toMatchObject({ revision: 3, responder: { appId: 'cli_flash', since: at } }) }
    finally { reopened.close() }
  })

  it('v23 把旧库里 inherit-only 的群呈现覆盖升级成逐字段结构，并补齐两项 Bot 呈现默认', () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    const record = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
    for (const migration of migrations.slice(0, 20)) {
      migration.up(db)
      record.run(migration.version, '2026-09-01T00:00:00.000Z')
    }
    const at = '2026-09-01T00:00:00.000Z'
    db.prepare(`INSERT INTO channel_bots (id, schema_version, revision, authorization_revision, connection_generation, channel, external_app_id, display_name, brand, state, desired_listener_state, full_trust_confirmed, created_at, updated_at) VALUES (?, 2, 1, 1, 1, 'lark', ?, ?, 'feishu', 'enabled', 'receiving', 0, ?, ?)`)
      .run('bot-v23', 'cli_v23', 'V23 Bot', at, at)
    db.prepare(`INSERT INTO channel_bot_policies (id, schema_version, revision, channel_bot_id, defaults_json, routing_defaults_json, access_policy_json, execution_json, presentation_json, group_tools_policy_json, created_at, updated_at) VALUES (?, 2, 1, ?, '{}', '{}', '{}', '{}', ?, '{}', ?, ?)`)
      .run('policy-v23', 'bot-v23', JSON.stringify({ structuredAskCards: true, groupCardMention: true, pushIntervalMs: 1500, traceLimit: 12, hideTraceOnComplete: false }), at, at)
    const legacyOverrides = ['{}', '{}', '{}', '{}', '{}', '{}', '{}', '{}']
    db.prepare(`INSERT INTO group_bindings (id, schema_version, revision, channel_bot_id, external_chat_id, state, access_profile, oncall, agent_override_json, workspace_override_json, model_override_json, reasoning_override_json, role_policy_override_json, routing_override_json, access_override_json, group_tools_override_json, presentation_override_json, review_reasons_json, created_at, updated_at) VALUES (?, 1, 1, ?, ?, 'staged', NULL, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?)`)
      .run('binding-v23-one', 'bot-v23', 'oc_one', ...legacyOverrides, '{"mode":"inherit"}', at, at)
    db.prepare(`INSERT INTO group_bindings (id, schema_version, revision, channel_bot_id, external_chat_id, state, access_profile, oncall, agent_override_json, workspace_override_json, model_override_json, reasoning_override_json, role_policy_override_json, routing_override_json, access_override_json, group_tools_override_json, presentation_override_json, review_reasons_json, created_at, updated_at) VALUES (?, 2, 1, ?, ?, 'enabled', 'managed_group', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?)`)
      .run('binding-v23-two', 'bot-v23', 'oc_two', ...legacyOverrides, '{"mode":"inherit"}', at, at)

    runMigrations(db)

    const inheritAll = {
      structuredAskCards: { mode: 'inherit' }, groupCardMention: { mode: 'inherit' },
      pushIntervalMs: { mode: 'inherit' }, traceLimit: { mode: 'inherit' }, hideTraceOnComplete: { mode: 'inherit' },
      completionReactionOnly: { mode: 'inherit' }, silentProgress: { mode: 'inherit' }
    }
    for (const id of ['binding-v23-one', 'binding-v23-two']) {
      expect(JSON.parse(db.prepare('SELECT presentation_override_json FROM group_bindings WHERE id = ?').pluck().get(id) as string)).toEqual(inheritAll)
    }
    // 迁移只补呈现列，不动 revision、也不动别的覆盖列。
    expect(db.prepare('SELECT revision, group_tools_override_json FROM group_bindings WHERE id = ?').get('binding-v23-one')).toEqual({ revision: 1, group_tools_override_json: '{}' })
    expect(JSON.parse(db.prepare('SELECT presentation_json FROM channel_bot_policies WHERE id = ?').pluck().get('policy-v23') as string))
      .toEqual({ structuredAskCards: true, groupCardMention: true, pushIntervalMs: 1500, traceLimit: 12, hideTraceOnComplete: false, completionReactionOnly: false, silentProgress: false })
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS)
    db.close()
  })

  it('v25 把 schedule_entity_versions 按实体收敛到最近 50 条，清掉续租心跳历史', () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    const record = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
    withMigrationTransaction(db, () => {
      for (const migration of migrations.slice(0, 24)) {
        migration.up(db)
        record.run(migration.version, '2026-09-20T00:00:00.000Z')
      }
    })
    const insertVersion = db.prepare('INSERT INTO schedule_entity_versions (entity_kind, entity_id, from_revision, to_revision, before_json, after_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    const at = '2026-09-20T00:00:00.000Z'
    for (let revision = 1; revision <= 120; revision++) {
      insertVersion.run('schedule_lease', 'lease-bloated', revision - 1, revision, JSON.stringify({ revision: revision - 1, state: 'held' }), 'hash', at)
    }
    for (let revision = 1; revision <= 60; revision++) {
      insertVersion.run('schedule_definition', 'definition-bloated', revision - 1, revision, revision === 1 ? null : JSON.stringify({ revision: revision - 1 }), 'hash', at)
    }
    for (let revision = 1; revision <= 10; revision++) {
      insertVersion.run('schedule_definition', 'definition-small', revision - 1, revision, null, 'hash', at)
    }

    runMigrations(db)

    const count = (kind: string, id: string) => (db.prepare('SELECT count(*) AS cnt FROM schedule_entity_versions WHERE entity_kind = ? AND entity_id = ?').get(kind, id) as { cnt: number }).cnt
    expect(count('schedule_lease', 'lease-bloated')).toBe(50)
    expect(count('schedule_definition', 'definition-bloated')).toBe(50)
    expect(count('schedule_definition', 'definition-small')).toBe(10)
    const revisions = db.prepare('SELECT to_revision FROM schedule_entity_versions WHERE entity_kind = ? AND entity_id = ? ORDER BY to_revision').all('schedule_lease', 'lease-bloated') as Array<{ to_revision: number }>
    expect(revisions[0]!.to_revision).toBe(71)
    expect(revisions[49]!.to_revision).toBe(120)
    // 初始修订（before_json 为 NULL 的真实根版本）在窗口之外时也随收敛删除，rollback 只支持最近 50 条。
    expect(db.prepare('SELECT before_json FROM schedule_entity_versions WHERE entity_kind = ? AND entity_id = ? AND to_revision = 1').get('schedule_definition', 'definition-bloated')).toBeUndefined()
    expect(appliedVersions(db)).toEqual(ALL_VERSIONS)
    db.close()
  })

  it.each(['v27', 'master-v28', 'p1-v28', 'p1-v29'])('upgrades %s with execution indexes while preserving CI and usage records', async lineage => {
    const db = new Database(':memory:')
    try {
      db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
      const record = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
      withMigrationTransaction(db, () => {
        for (const migration of migrations.filter(migration => migration.version <= 27)) {
          if (migration.version === 27) db.exec(readFileSync(new URL('./fixtures/usage-ledger-v27.sql', import.meta.url), 'utf8'))
          else migration.up(db)
          record.run(migration.version, '2026-09-25T00:00:00.000Z')
        }
      })
      expect(appliedVersions(db)).toEqual(ALL_VERSIONS.filter(version => version <= 27))
      const indexNames = () => (db.pragma('index_list(task_attempts)') as Array<{ name: string }>).map(index => index.name)
      for (const name of ['task_attempts_session_state', 'task_attempts_session_order']) expect(indexNames()).not.toContain(name)

      const ci = createCiWebhookRepository(db)
      expect(db.prepare('INSERT INTO ci_webhook_events (event_key, expires_at) VALUES (?, ?)').run('event-v27', 11_000).changes).toBe(1)
      ci.bindTask('task-v27', 'subscription-v27', 1_000)
      db.prepare(`INSERT INTO usage_ledger (id, recorded_at, app_id, chat_id, session_id, task_id, attempt_id, actor_id,
        category, origin, agent_id, usage_ref, input_tokens, output_tokens, cost_usd, cumulative_cost_usd, cost_estimated, data_status)
        VALUES ('usage-v27', '2026-09-25T00:00:00.000Z', 'app-v27', 'chat-v27', 'session-v27', 'task-v27', 'attempt-v27', 'actor-v27',
        'explicit', 'lark_group', 'claude', 'request-v27', 100, 10, 0.5, 1.5, 0, 'reported')`).run()
      db.exec("INSERT INTO usage_caps VALUES ('group', 'app-v27', 'chat-v27', 2, '2026-09-25T00:00:00.000Z'); INSERT INTO usage_cap_alerts VALUES ('group', 'app-v27', 'chat-v27', '2026-09', 75, '2026-09-25T00:00:00.000Z')")
      if (lineage !== 'v27') {
        if (lineage === 'master-v28') migrations.find(migration => migration.version === 28)!.up(db)
        else db.exec('CREATE INDEX task_attempt_session_history ON task_attempts(session_id,number,id)')
        record.run(28, '2026-09-26T00:00:00.000Z')
      }
      if (lineage === 'p1-v29') {
        migrations.find(migration => migration.version === 29)!.up(db)
        record.run(29, '2026-09-27T00:00:00.000Z')
      }
      const preservedTables = ['ci_webhook_events', 'ci_webhook_tasks', 'usage_ledger', 'usage_caps', 'usage_cap_alerts']
      const columns = preservedTables.map(table => (db.pragma(`table_info(${table})`) as Array<{ name: string }>).map(column => column.name).join(','))
      const storedRecords = () => preservedTables.map((table, index) => db.prepare(`SELECT ${columns[index]} FROM ${table} ORDER BY rowid`).all())
      const before = storedRecords()

      runMigrations(db)
      expect(appliedVersions(db)).toEqual(ALL_VERSIONS)
      for (const [name, columns] of [
        ['task_attempts_session_state', ['session_id', 'state', 'task_id']],
        ['task_attempts_session_order', ['session_id', 'number', 'id']]
      ] as const) {
        expect(indexNames()).toContain(name)
        expect((db.pragma(`index_info(${name})`) as Array<{ name: string }>).map(column => column.name)).toEqual(columns)
      }
      expect(indexNames()).not.toContain('task_attempt_session_history')
      expect(storedRecords()).toEqual(before)
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok')
      expect(db.pragma('foreign_key_check')).toEqual([])
      const applied = db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()
      runMigrations(db)
      expect(db.prepare('SELECT * FROM schema_migrations ORDER BY version').all()).toEqual(applied)
      expect(storedRecords()).toEqual(before)
      expect(ci.claimEvent('event-v27', 2_000, 12_000)).toBe(false)
      expect(ci.taskSubscription('task-v27')).toBe('subscription-v27')
      const usage = createUsageLedgerRepository(db)
      expect(await usage.totals({ appId: 'app-v27', chatId: 'chat-v27' })).toMatchObject({ entries: 1, costUsd: 0.5, inputTokens: 100, outputTokens: 10 })
      expect(await usage.hasUsageRef('session-v27', 'request-v27')).toBe(true)
      expect(await usage.claimAlert({ scope: 'group', appId: 'app-v27', chatId: 'chat-v27' }, '2026-09', 'cost', 75)).toBe(false)
    } finally { db.close() }
  })

  it('creates a consistent one-time backup before the irreversible v10 table rebuild', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dutydeck-migration-backup-'))
    temporaryDirectories.push(directory)
    const filename = join(directory, 'dutydeck.db')
    const legacy = new Database(filename)
    legacy.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, state TEXT NOT NULL,
        cwd TEXT NOT NULL, model TEXT, reasoning_effort TEXT, system_prompt TEXT,
        permission_mode TEXT DEFAULT 'full-trust', source TEXT, source_id TEXT,
        archived_at TEXT, protocol TEXT, run_id TEXT NOT NULL, error TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
    `)
    const applied = legacy.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
    for (let version = 1; version <= 9; version++) applied.run(version, '2025-01-01T00:00:00.000Z')
    legacy.prepare('INSERT INTO sessions (id, agent_id, state, cwd, permission_mode, run_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('ses_preserved', 'agent', 'idle', '/workspace', 'full-trust', 'run-old', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')
    legacy.close()

    const repositories = createRepositories(filename)
    repositories.close()
    const backupFilename = `${filename}${PRE_V10_BACKUP_SUFFIX}`
    expect(existsSync(backupFilename)).toBe(true)

    const backup = new Database(backupFilename, { readonly: true })
    expect(backup.prepare('SELECT permission_mode FROM sessions WHERE id = ?').get('ses_preserved')).toEqual({ permission_mode: 'full-trust' })
    expect((backup.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as { version: number }).version).toBe(9)
    backup.close()

    const migrated = new Database(filename, { readonly: true })
    expect((migrated.pragma('table_info(sessions)') as Array<{ name: string; dflt_value: string | null }>).find(column => column.name === 'permission_mode')?.dflt_value).toBe("'ask'")
    migrated.close()

    const backupMtime = (await stat(backupFilename)).mtimeMs
    const reopened = createRepositories(filename)
    reopened.close()
    expect((await stat(backupFilename)).mtimeMs).toBe(backupMtime)
  })

  linuxIt('creates a private database directory and SQLite files without changing its parent mode', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'dutydeck-storage-permissions-'))
    temporaryDirectories.push(parent)
    await chmod(parent, 0o755)
    const directory = join(parent, 'private-data')
    const filename = join(directory, 'dutydeck.db')

    const repositories = createRepositories(filename)
    await repositories.config.set('auth.accessToken', 'secret')

    expect(await mode(parent)).toBe(0o755)
    expect(await mode(directory)).toBe(0o700)
    expect(await mode(filename)).toBe(0o600)
    expect(existsSync(`${filename}-wal`)).toBe(true)
    expect(existsSync(`${filename}-shm`)).toBe(true)
    expect(await mode(`${filename}-wal`)).toBe(0o600)
    expect(await mode(`${filename}-shm`)).toBe(0o600)
    repositories.close()
  })

  linuxIt('tightens an existing .dutydeck directory, database, sidecars, and backup only', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'dutydeck-storage-existing-'))
    temporaryDirectories.push(parent)
    await chmod(parent, 0o755)
    const directory = join(parent, '.dutydeck')
    const filename = join(directory, 'dutydeck.db')
    await mkdir(directory, { mode: 0o755 })

    const initial = new Database(filename)
    runMigrations(initial)
    initial.close()
    const backupFilename = `${filename}${PRE_V10_BACKUP_SUFFIX}`
    await writeFile(backupFilename, 'stale-sensitive-data', { mode: 0o644 })
    await chmod(filename, 0o644)

    const repositories = createRepositories(filename)
    expect(await mode(parent)).toBe(0o755)
    expect(await mode(directory)).toBe(0o700)
    expect(await mode(filename)).toBe(0o600)
    expect(await mode(backupFilename)).toBe(0o600)
    const journalFilename = `${filename}-journal`
    await writeFile(journalFilename, 'runtime-sensitive-data', { mode: 0o644 })
    repositories.close()
    // The final control transaction may remove SQLite's obsolete rollback journal.
    // If retained, its permissions must remain private.
    expect(await mode(journalFilename).catch(error => error.code === 'ENOENT' ? 0o600 : Promise.reject(error))).toBe(0o600)
  })

  it('createRepositories runs migrations and round-trips agents', async () => {
    const repos = createRepositories(':memory:')
    const agent: AgentConfig = { id: 'a1', name: 'Agent One', command: 'echo', args: [], protocol: 'acp', cwd: '/tmp', env: {}, permissionMode: 'ask', timeout: 30, capabilities: { pause: false, resume: false }, builtin: false }
    await repos.agents.save(agent)
    const listed = await repos.agents.list()
    expect(listed.map(item => item.id)).toContain('a1')
    expect(listed.find(item => item.id === 'a1')?.name).toBe('Agent One')
    repos.close()
  })
})

it.each(['fresh', 'upgrade'])('records the minimum reader for every migration on %s databases', kind => {
  const db = new Database(':memory:');
  const template = process.env.DUTYDECK_TEST_FRESH_SCHEMA_TEMPLATE;
  try {
    delete process.env.DUTYDECK_TEST_FRESH_SCHEMA_TEMPLATE;
    if (kind === 'upgrade') {
      db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL, name TEXT)');
      withMigrationTransaction(db, () => {
        for (const m of migrations.filter(item => item.version < 52)) {
          m.up(db);
          db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(m.version, 'old', m.name);
        }
      });
    }
    runMigrations(db);
    expect(db.prepare('SELECT version, compatible_reader_version AS reader FROM schema_migrations ORDER BY version').all())
      .toEqual(migrations.map(m => ({ version: m.version, reader: m.compatibleReaderVersion ?? m.version })));
    expect(db.pragma('foreign_key_check')).toEqual([]);
  } finally {
    if (template !== undefined) process.env.DUTYDECK_TEST_FRESH_SCHEMA_TEMPLATE = template;
    db.close();
  }
});

it('indexes pending task statuses when upgrading v55 without altering task rows or reader compatibility', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'open-task-index-')); temporaryDirectories.push(dir);
  const file = join(dir, 'test.db');
  const db = new Database(file);
  try {
    db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL, name TEXT, compatible_reader_version INTEGER)');
    withMigrationTransaction(db, () => {
      for (const m of migrations.filter(item => item.version <= 55)) {
        m.up(db);
        db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?, ?)').run(m.version, 'old', m.name, m.compatibleReaderVersion ?? m.version);
      }
    });
    db.exec("INSERT INTO sessions(id,agent_id,state,cwd,run_id,created_at,updated_at) VALUES('s','a','idle','/tmp','r','1','1')");
    const save = db.prepare("INSERT INTO tasks(id,session_id,prompt,status,created_at,updated_at) VALUES(?, 's', ?, ?, '1', '2')");
    for (const status of ['queued', 'running', 'reconcile_required', 'completed', 'failed', 'cancelled']) save.run(status, status, status);
    db.exec("INSERT INTO task_requests(task_id,namespace,session_id,request_key,request_digest) VALUES('queued','runtime','s','q','digest')");
    const snapshot = () => ({
      tasks: db.prepare('SELECT * FROM tasks ORDER BY rowid').all(),
      requests: db.prepare('SELECT * FROM task_requests ORDER BY rowid').all(),
      taskReferences: db.pragma('foreign_key_list(task_requests)')
    });
    const before = snapshot();
    expect(readerVersions(db)).toEqual({ version: 55, required: 52, invalid: 0 });

    createRepositories(file).close();
    const reopened = createRepositories(file, { onMigrated: () => { throw Error('unexpected migration'); } });
    try { expect((await reopened.tasks.listBySession('s')).map(row => row.id)).toEqual(before.tasks.map(row => (row as { id: string }).id)); }
    finally { reopened.close(); }
    expect(snapshot()).toEqual(before);
    expect(db.prepare('SELECT compatible_reader_version FROM schema_migrations WHERE version=56').pluck().get()).toBe(52);
    expect(readerVersions(db)).toEqual({ version: latestSchemaVersion, required: Math.max(...migrations.map(m => m.compatibleReaderVersion ?? m.version)), invalid: 0 });
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.pragma('index_list(tasks)')).toContainEqual(expect.objectContaining({ name: 'tasks_open_status_session_created', partial: 1 }));
  } finally { db.close(); }
});

it('upgrades v59 without changing channel-only reads, including analyzed databases', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'channel-mapping-index-')); temporaryDirectories.push(dir);
  const file = join(dir, 'test.db');
  const db = new Database(file);
  try {
    db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL, name TEXT, compatible_reader_version INTEGER)');
    withMigrationTransaction(db, () => {
      for (const m of migrations.filter(item => item.version <= 59)) {
        m.up(db);
        db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?, ?)').run(m.version, 'old', m.name, m.compatibleReaderVersion ?? m.version);
      }
      const save = db.prepare('INSERT INTO channel_mappings(id,channel,external_id,session_id,created_at) VALUES(?,?,?,?,?)');
      for (let i = 1000; i > 0; i--) {
        const id = 'om_' + String(i).padStart(4, '0');
        save.run(id, i % 2 ? 'other' : 'cards', id, i === 1000 || i === 2 ? 'target' : id, '2026-01-01');
      }
    });
    db.exec('ANALYZE channel_mappings');
    const channelRows = () => db.prepare("SELECT * FROM channel_mappings WHERE channel='cards'").all();
    const before = channelRows();
    createRepositories(file).close();
    const repos = createRepositories(file, { onMigrated: () => { throw Error('unexpected migration'); } });
    try {
      expect((await repos.channelMappings.list('cards', 'target')).map(row => row.id)).toEqual(['om_0002', 'om_1000']);
      expect((await repos.channelMappings.list('cards')).map(row => row.id)).toEqual(before.map(row => (row as { id: string }).id));
    } finally { repos.close(); }
    expect(channelRows()).toEqual(before);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(db.prepare('SELECT compatible_reader_version FROM schema_migrations WHERE version=60').pluck().get()).toBe(59);
    const index = 'channel_mappings_session_channel_external';
    expect(db.prepare("EXPLAIN QUERY PLAN SELECT * FROM channel_mappings WHERE session_id=? AND channel=? ORDER BY external_id").get('target', 'cards'))
      .toMatchObject({ detail: expect.stringContaining(index) });
    expect(() => db.prepare(`SELECT * FROM channel_mappings INDEXED BY ${index} WHERE channel=?`)).toThrow('no query solution');
  } finally { db.close(); }
});

it('opens and inspects a compatible future schema without repairing or downgrading it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'future-schema-')); temporaryDirectories.push(dir);
  const file = join(dir, 'test.db');
  createRepositories(file).close();
  const db = new Database(file);
  try {
    const future = latestSchemaVersion + 1;
    const reader = latestSchemaVersion - 1;
    migrations.push({ version: future, name: 'new_table', compatibleReaderVersion: reader, up(db) { db.exec('CREATE TABLE future_data(id INTEGER)'); } });
    try { runMigrations(db); } finally { migrations.pop(); }
    expect(db.prepare('SELECT compatible_reader_version FROM schema_migrations WHERE version=?').pluck().get(future)).toBe(reader);
    db.exec('UPDATE schema_migrations SET name=NULL WHERE version=1');
    const snapshot = () => db.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
    const before = snapshot();
    const { inspectExecutionDatabase } = await import('./execution-inspection.js');
    expect(inspectExecutionDatabase(file)).toMatchObject({ status: 'legacy', schemaVersion: future });
    const repos = createRepositories(file, { onMigrated: () => { throw Error('unexpected migration'); } });
    repos.close();
    runMigrations(db);
    expect(snapshot()).toEqual(before);
    db.prepare('UPDATE schema_migrations SET compatible_reader_version=? WHERE version=?').run(future, future);
    expect(() => createRepositories(file)).toThrow(`DATABASE_SCHEMA_TOO_NEW: database schema version ${future}; this build supports schema version ${latestSchemaVersion}.`);
    expect(inspectExecutionDatabase(file).unsupportedReason).toBe('DATABASE_SCHEMA_TOO_NEW');
  } finally { db.close(); }
});
