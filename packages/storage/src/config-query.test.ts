import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createRepositories } from './index.js';
import { runMigrations } from './migrations.js';

it('backfills JSON indexes without rewriting sources, selects matching legacy/current states and sees other connections', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'config-index-'));
  const path = join(directory, 'db.sqlite');
  const reader = createRepositories(path), writer = createRepositories(path), db = new Database(path);
  const occurrence = 'session_automation/occurrence/', ci = 'session_automation/ci/';
  try {
    for (const [id, runStatus, scheduleId, delivery] of [
      ['pending', 'pending', 's1', 'pending'], ['accepted', 'accepted', 's1', 'pending'],
      ['blocked', 'blocked', 's1', 'not_requested'], ['other', 'pending', 's2', 'pending'],
      ['completed', 'completed', 's1', 'error'], ['done', 'completed', 's1', 'delivered']
    ]) await writer.config.set(occurrence + id, JSON.stringify({ schemaVersion: id === 'accepted' ? 1 : 2, runStatus, scheduleId, delivery: { status: delivery } }));
    for (const status of ['waiting', 'dispatching', 'accepted', 'blocked', 'completed']) await writer.config.set(ci + status, JSON.stringify({ status, delivery: { status: status === 'completed' ? 'error' : 'not_requested' } }));
    const before = db.prepare('SELECT key,value FROM configs ORDER BY key').all();
    for (const name of ['config_occurrence_run', 'config_occurrence_delivery', 'config_ci_status', 'config_ci_delivery', 'config_relay_status']) db.exec(`DROP INDEX ${name}`);
    db.exec('DELETE FROM schema_migrations WHERE version=42');
    runMigrations(db);
    expect(db.prepare('SELECT key,value FROM configs ORDER BY key').all()).toEqual(before);
    expect((await reader.config.listByJsonField!(occurrence, { field: 'runStatus', values: ['pending', 'accepted', 'blocked'], scheduleId: 's1' })).map(row => row.key)).toEqual([occurrence + 'accepted', occurrence + 'blocked', occurrence + 'pending']);
    expect((await reader.config.listByJsonField!(occurrence, { field: 'delivery.status', values: ['pending', 'error'] })).map(row => row.key)).toEqual([occurrence + 'accepted', occurrence + 'completed', occurrence + 'other', occurrence + 'pending']);
    expect((await reader.config.listByJsonField!(ci, { field: 'status', values: ['waiting', 'dispatching', 'accepted'] })).map(row => row.key)).toEqual([ci + 'accepted', ci + 'dispatching', ci + 'waiting']);
    const spy = vi.spyOn(Database.prototype, 'prepare');
    await reader.config.listByJsonField!(occurrence, { field: 'runStatus', values: ['pending'], scheduleId: 's1' });
    const sql = spy.mock.calls[0]![0]; spy.mockRestore();
    const plan = JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('pending', 's1'));
    expect(plan).toContain('SEARCH configs USING INDEX config_occurrence_run');
    expect(plan).toContain('<expr>=? AND <expr>=?');
    const previous = await writer.config.get(occurrence + 'pending');
    expect(await writer.config.compareAndSet!(occurrence + 'pending', previous, JSON.stringify({ runStatus: 'completed', scheduleId: 's1' }))).toBe(true);
    expect((await reader.config.listByJsonField!(occurrence, { field: 'runStatus', values: ['pending'], scheduleId: 's1' }))).toEqual([]);
    expect(reader.config.getSync!(occurrence + 'pending')).toBe(await writer.config.get(occurrence + 'pending'));
  } finally { db.close(); reader.close(); writer.close(); rmSync(directory, { recursive: true, force: true }); }
});

it('filters plans and same-id history by source session before decoding unrelated malformed rows', async () => {
  const repos = createRepositories(':memory:');
  try {
    for (const sessionId of ['public', 'private']) {
      await repos.config.set('session_automation/schedule/' + sessionId, JSON.stringify({ sessionId }));
      await repos.config.set('session_automation/occurrence/' + sessionId, JSON.stringify({ sessionId, scheduleId: 'same-plan' }));
    }
    await repos.config.set('session_automation/occurrence/broken', '{invalid');
    expect((await repos.config.listByJsonField!('session_automation/schedule/', { field: 'sessionId', values: ['public'] })).map(row => row.key)).toEqual(['session_automation/schedule/public']);
    expect((await repos.config.listByJsonField!('session_automation/occurrence/', { field: 'scheduleId', values: ['same-plan'], sessionId: 'public' })).map(row => row.key)).toEqual(['session_automation/occurrence/public']);
    expect(await repos.config.listByJsonField!('session_automation/schedule/', { field: 'sessionId', values: [] })).toEqual([]);
  } finally { repos.close(); }
});

it('upgrades legacy Lark interaction reads and tracks pending asks across connections', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lark-interaction-index-'));
  const path = join(directory, 'db.sqlite');
  const appId = 'cli_bot';
  const prefix = 'lark.interaction.' + appId + '.';
  const row = (id: string, extra = {}) => [prefix + id, JSON.stringify({ taskId: 'task', sessionId: 'session', kind: 'ask', state: 'pending', ...extra })] as const;
  try {
    // Recreate the previous schema with preexisting interaction records, including
    // rows that the new candidate queries must not decode or return.
    createRepositories(path).close();
    const old = new Database(path);
    const rows = [
      row('z'), row('a'), row('other_session', { taskId: 'other', sessionId: 'other' }),
      row('approval', { kind: 'permission' }), row('closed', { state: 'answered' }),
      [prefix + 'bad', '{bad json'] as const, ['lark.interaction.cli_bot_peer.a', row('a')[1]] as const
    ];
    try {
      old.exec(`DROP INDEX config_lark_interaction_task; DROP INDEX config_lark_interaction_pending_ask;
        DELETE FROM schema_migrations WHERE version=55`);
      const insert = old.prepare('INSERT INTO configs VALUES (?,?)');
      for (const item of rows) insert.run(...item);
    } finally { old.close(); }

    const reader = createRepositories(path);
    const db = new Database(path);
    try {
      const plan = async (read: () => Promise<Array<{ key: string }>>, params: string[], keys: string[], index: string) => {
        const prepare = vi.spyOn(Database.prototype, 'prepare');
        try {
          expect((await read()).map(entry => entry.key)).toEqual(keys.map(key => prefix + key));
          const sql = prepare.mock.calls.find(([query]) => query.includes('SELECT key,value FROM configs'))![0];
          const explanation = JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params));
          expect(explanation).toContain(`SEARCH configs USING INDEX ${index}`);
        } finally { prepare.mockRestore(); }
      };
      await plan(() => reader.config.listByJsonField!(prefix, { field: 'taskId', values: ['task'] }),
        [prefix, prefix, 'task'], ['a', 'approval', 'closed', 'z'], 'config_lark_interaction_task');
      const pendingBounds = [prefix, prefix.slice(0, -1) + '/'];
      await plan(() => reader.config.listPendingLarkAsks!(appId, 'session'), [...pendingBounds, 'session'], ['a', 'z'], 'config_lark_interaction_pending_ask');
      await plan(() => reader.config.listPendingLarkAsks!(appId), pendingBounds, ['a', 'other_session', 'z'], 'config_lark_interaction_pending_ask');
      expect(db.prepare('SELECT compatible_reader_version FROM schema_migrations WHERE version=55').pluck().get()).toBe(52);
      expect(db.prepare("SELECT key,value FROM configs WHERE key GLOB 'lark.interaction.*' ORDER BY key").raw().all())
        .toEqual([...rows].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
      expect(db.pragma('foreign_key_check')).toEqual([]);

      const writer = createRepositories(path, { onMigrated: () => { throw new Error('unexpected second migration'); } });
      try {
        const [key, original] = row('a');
        const answered = JSON.stringify({ ...JSON.parse(original), state: 'answered' });
        expect(await writer.config.compareAndSet!(key, original, answered)).toBe(true);
        expect((await reader.config.listPendingLarkAsks!(appId, 'session')).map(row => row.key)).toEqual([prefix + 'z']);
        expect(await writer.config.compareAndSet!(key, answered, original)).toBe(true);
        expect((await reader.config.listPendingLarkAsks!(appId, 'session')).map(row => row.key)).toEqual([key, prefix + 'z']);
      } finally { writer.close(); }
    } finally { db.close(); reader.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it('uses key ranges for JSON filters and projections without a dedicated index', async () => {
  const repos = createRepositories(':memory:');
  const prefix = 'artifact.snapshot.';
  const value = JSON.stringify({ sessionId: 's' });
  try {
    await repos.config.set(prefix + 'one', value);
    await repos.config.set(prefix + 'two', '{broken');
    await repos.config.set('session_name:other', value);
    const prepare = vi.spyOn(Database.prototype, 'prepare');
    try {
      expect(await repos.config.listByJsonField!(prefix, { field: 'sessionId', values: ['s'] })).toEqual([{ key: prefix + 'one', value }]);
      expect(await repos.config.listJsonFields!(prefix, ['sessionId'])).toStrictEqual([
        { key: prefix + 'one', fields: { sessionId: 's' } }, { key: prefix + 'two', fields: undefined }
      ]);
      const db = prepare.mock.contexts[0] as Database.Database;
      const queries = prepare.mock.calls.map(([query]) => query);
      expect(queries).toHaveLength(2);
      for (const query of queries) {
        const plan = db.prepare('EXPLAIN QUERY PLAN ' + query).all(...Array(query.split('?').length - 1).fill(''));
        expect(JSON.stringify(plan)).toMatch(/SEARCH configs USING INDEX .*key>\? AND key<\?/);
      }
    } finally { prepare.mockRestore(); }
  } finally { repos.close(); }
});
