import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createRepositories } from './index.js';
import { FRESH_SCHEMA_TEMPLATE_ENV, captureSchema, migrations, runMigrations } from './migrations.js';

const previous = process.env[FRESH_SCHEMA_TEMPLATE_ENV];
beforeEach(() => { delete process.env[FRESH_SCHEMA_TEMPLATE_ENV]; });
afterEach(() => { if (previous === undefined) delete process.env[FRESH_SCHEMA_TEMPLATE_ENV]; else process.env[FRESH_SCHEMA_TEMPLATE_ENV] = previous; });

// applied_at records when each migration ran, so it differs between any two databases.
const comparable = (db: Database.Database) => {
  const schema = captureSchema(db);
  return { ...schema, rows: schema.rows.map(entry => entry.table === 'schema_migrations'
    ? { ...entry, values: entry.values.map(row => row.map((value, index) => entry.columns[index] === 'applied_at' ? typeof value : value)) }
    : entry) };
};
const migrated = (template: boolean) => {
  if (template) process.env[FRESH_SCHEMA_TEMPLATE_ENV] = '1'; else delete process.env[FRESH_SCHEMA_TEMPLATE_ENV];
  const db = new Database(':memory:');
  runMigrations(db);
  return db;
};

it('the test-only fresh schema template reproduces every object and seed row of the real migrations', () => {
  const real = migrated(false), copied = migrated(true), again = migrated(true);
  try {
    expect(captureSchema(real).tables.length + captureSchema(real).statements.length).toBeGreaterThan(100);
    expect(comparable(copied)).toEqual(comparable(real));
    expect(comparable(again)).toEqual(comparable(real));
    expect(copied.prepare('SELECT version FROM schema_migrations ORDER BY version').pluck().all()).toEqual(migrations.map(migration => migration.version));
    for (const db of [copied, again]) {
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
      // A templated database is fully migrated: running the migrations again is a no-op.
      runMigrations(db);
      expect(comparable(db)).toEqual(comparable(real));
    }
  } finally { for (const db of [real, copied, again]) db.close(); }
});

it('the template only replaces migrations on an empty database and keeps file databases openable', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'fresh-schema-template-'));
  try {
    process.env[FRESH_SCHEMA_TEMPLATE_ENV] = '1';
    const partial = new Database(':memory:');
    try {
      partial.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL, name TEXT)');
      runMigrations(partial);
      expect(comparable(partial)).toEqual(comparable(migrated(false)));
    } finally { partial.close(); }
    process.env[FRESH_SCHEMA_TEMPLATE_ENV] = '1';
    const file = join(directory, 'state.db');
    for (let open = 0; open < 2; open++) {
      const repos = createRepositories(file, { newDatabaseAuthority: open ? 'legacy' : 'ledger_v1' });
      try {
        expect(await repos.config.get('session_name:probe')).toBe(open ? '0' : undefined);
        await repos.config.set('session_name:probe', String(open));
        expect(repos.execution.authority()).toBe('ledger_v1');
        expect(await repos.config.get('session_name:probe')).toBe(String(open));
      } finally { repos.close(); }
    }
    const other = createRepositories(join(directory, 'other.db'), { newDatabaseAuthority: 'ledger_v1' });
    try {
      expect(other.execution.authority()).toBe('ledger_v1');
      expect(await other.config.get('session_name:probe')).toBeUndefined();
    } finally { other.close(); }
    expect(() => createRepositories(join(directory, 'never.db'), { upgrade: 'never' })).toThrow('DATABASE_UPGRADE_REQUIRED');
    const observed: number[] = [];
    const observedFile = createRepositories(join(directory, 'observed.db'), { onMigrated: ms => observed.push(ms) });
    try {
      expect(observed).toHaveLength(1);
      expect(observedFile.execution.authority()).toBe('legacy');
    } finally { observedFile.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it('copies fresh memory databases without sharing writes or bypassing explicit upgrade behavior', async () => {
  process.env[FRESH_SCHEMA_TEMPLATE_ENV] = '1';
  for (const authority of ['legacy', 'ledger_v1', 'legacy', 'ledger_v1'] as const) {
    const repos = createRepositories(':memory:', { newDatabaseAuthority: authority });
    try {
      expect(repos.execution.authority()).toBe(authority);
      expect(await repos.config.get('session_name:probe')).toBeUndefined();
      await repos.config.set('session_name:probe', authority);
      expect(await repos.config.get('session_name:probe')).toBe(authority);
    } finally { repos.close(); }
  }
  expect(() => createRepositories(':memory:', { upgrade: 'never' })).toThrow('DATABASE_UPGRADE_REQUIRED');
  const migrations: number[] = [];
  const repos = createRepositories(':memory:', { onMigrated: ms => migrations.push(ms) });
  try { expect(migrations).toHaveLength(1); } finally { repos.close(); }
});
