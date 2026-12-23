import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { codexTerminalUsageRefPrefix, usageUnknownModel, type UsageLedgerEntry } from '@dutydeck/shared';
import { createRepositories } from './index.js';
import { createUsageLedgerSchema } from './usage-ledger.js';

const entry = (patch: Partial<UsageLedgerEntry>): UsageLedgerEntry => ({
  id: `usage_${patch.attemptId ?? 'a1'}`, recordedAt: '2026-09-10T00:00:00.000Z', appId: 'cli_a', chatId: 'oc_1', sessionId: 'ses_1', taskId: 'task_1', attemptId: 'a1',
  actorId: 'ou_1', category: 'explicit', origin: 'lark_group', agentId: 'claude', costEstimated: false, dataStatus: 'reported', ...patch
});

describe('usage ledger repository', () => {
  it('records one entry per attempt and per usage ref', async () => {
    const repos = createRepositories(':memory:');
    try {
      expect(await repos.usage.append(entry({ attemptId: 'a1', usageRef: 'req_1', costUsd: 0.5, cumulativeCostUsd: 0.5 }))).toBe(true);
      expect(await repos.usage.append(entry({ id: 'usage_dup', attemptId: 'a1', costUsd: 9 }))).toBe(false);
      expect(await repos.usage.append(entry({ id: 'usage_other', attemptId: 'a2', usageRef: 'req_1', costUsd: 9 }))).toBe(false);
      expect(await repos.usage.hasAttempt('a1')).toBe(true);
      expect(await repos.usage.hasUsageRef('ses_1', 'req_1')).toBe(true);
      expect(await repos.usage.hasUsageRef('ses_2', 'req_1')).toBe(false);
      expect(await repos.usage.append(entry({ attemptId: 'a3', recordedAt: '2026-09-11T00:00:00.000Z', costUsd: 0.25, cumulativeCostUsd: 0.75 }))).toBe(true);
      expect(await repos.usage.append(entry({ attemptId: 'a4', recordedAt: '2026-09-12T00:00:00.000Z', dataStatus: 'unavailable' }))).toBe(true);
      expect(await repos.usage.lastCumulativeCost('ses_1')).toBe(0.75);
      expect(await repos.usage.lastCumulativeCost('ses_2')).toBeUndefined();
      expect(await repos.usage.totals({ sessionId: 'ses_1' })).toMatchObject({ entries: 3, costUsd: 0.75, unavailable: 1 });
    } finally { repos.close(); }
  });

  it('reports Codex terminal estimates in totals and groups, but counts them as unknown under the cap view', async () => {
    const repos = createRepositories(':memory:');
    try {
      await repos.usage.append(entry({ attemptId: 'c1', usageRef: `${codexTerminalUsageRefPrefix}thread:resp_1`, agentId: 'codex-pty', inputTokens: 1000, outputTokens: 10, costUsd: 2, costEstimated: true, dataStatus: 'estimated' }));
      await repos.usage.append(entry({ attemptId: 'c2', usageRef: `${codexTerminalUsageRefPrefix}thread:resp_2`, agentId: 'codex-pty', inputTokens: 5, dataStatus: 'unpriced' }));
      await repos.usage.append(entry({ attemptId: 'r1', usageRef: 'req_1', costUsd: 0.5, cumulativeCostUsd: 0.5 }));
      await repos.usage.append(entry({ attemptId: 'n1', dataStatus: 'unavailable' }));
      expect(await repos.usage.totals({ appId: 'cli_a' })).toMatchObject({ entries: 4, costUsd: 2.5, estimatedCostUsd: 2, capExcludedCostUsd: 2, inputTokens: 1005, pricedEntries: 2, unpriced: 1, unavailable: 1 });
      expect(await repos.usage.totals({ appId: 'cli_a', capCounted: true })).toEqual(expect.objectContaining({ entries: 4, costUsd: 0.5, estimatedCostUsd: 0, inputTokens: 1005, pricedEntries: 1, unpriced: 0, unavailable: 3, unknownCostEntries: 3 }));
      expect((await repos.usage.totals({ appId: 'cli_a', capCounted: true })).capExcludedCostUsd).toBeUndefined();
      expect(await repos.usage.summarize('agentId', { appId: 'cli_a' })).toMatchObject([{ agentId: 'codex-pty', costUsd: 2, capExcludedCostUsd: 2 }, { agentId: 'claude', costUsd: 0.5 }]);
    } finally { repos.close(); }
  });

  it('reads authorized raw entries without inventing missing fields or changing aggregate costs', async () => {
    const repos = createRepositories(':memory:');
    try {
      const row = entry({ attemptId: 'list-one', costUsd: 0, inputTokens: 0, outputTokens: 5, cacheReadTokens: undefined, costEstimated: true });
      await repos.usage.append(row);
      await repos.usage.append(entry({ attemptId: 'list-two', appId: 'other', inputTokens: 100 }));
      const rows = await repos.usage.listEntries({ appId: 'cli_a', chatId: 'oc_1' });
      expect(rows).toHaveLength(1);
      const { cacheReadTokens: _absent, ...expected } = row;
      expect(rows[0]).toMatchObject({ ...expected, costEstimated: true });
      expect(rows[0]).not.toHaveProperty('cacheReadTokens');
      expect(await repos.usage.totals({ appId: 'cli_a' })).toMatchObject({ entries: 1, costUsd: 0, inputTokens: 0, outputTokens: 5 });
    } finally { repos.close(); }
  });

  it('restricts offline entry reads to exact tasks within the app/time boundary', async () => {
    const repos = createRepositories(':memory:');
    try {
      await repos.usage.append(entry({ attemptId: 'exact', appId: 'cli_a', taskId: 'wanted', recordedAt: '2026-10-01T00:00:00.000Z' }));
      await repos.usage.append(entry({ attemptId: 'other-task', appId: 'cli_a', taskId: 'other', recordedAt: '2026-10-01T00:00:00.000Z' }));
      await repos.usage.append(entry({ attemptId: 'other-app', appId: 'cli_b', taskId: 'wanted', recordedAt: '2026-10-01T00:00:00.000Z' }));
      await repos.usage.append(entry({ attemptId: 'earlier', appId: 'cli_a', taskId: 'wanted', recordedAt: '2026-09-30T00:00:00.000Z' }));
      expect((await repos.usage.listEntries({ appId: 'cli_a', since: '2026-10-01T00:00:00.000Z' }, ['wanted', 'wanted'])).map(row => row.attemptId)).toEqual(['exact']);
      expect(await repos.usage.listEntries({}, [])).toEqual([]);
    } finally { repos.close(); }
  });

  it('falls back to the last streamed cumulative cost of an earlier attempt when the ledger has no baseline', async () => {
    const repos = createRepositories(':memory:');
    try {
      const event = (sequence: number, attemptId: string, data: unknown) => repos.events.append({ id: `evt_${sequence}`, sessionId: 'ses_1', sequence, type: 'status', timestamp: '2026-09-10T00:00:00.000Z', data, taskId: 'task_1', attemptId } as any);
      await event(1, 'old_1', { state: 'usage', used: 1, size: 2, cost: { amount: 1.5, currency: 'USD' } });
      await event(2, 'old_2', { state: 'usage', used: 1, size: 2 });
      await event(3, 'old_2', { state: 'usage', used: 1, size: 2, cost: { amount: 2.25, currency: 'USD' } });
      await event(4, 'current', { state: 'usage', used: 1, size: 2, cost: { amount: 3, currency: 'USD' } });
      expect(await repos.usage.lastCumulativeCost('ses_1', 'current')).toBe(2.25);
      await repos.usage.append(entry({ attemptId: 'current', costUsd: 0.75, cumulativeCostUsd: 3 }));
      expect(await repos.usage.lastCumulativeCost('ses_1', 'next')).toBe(3);
    } finally { repos.close(); }
  });

  it('summarizes by dimension within a window and keeps estimates visible', async () => {
    const repos = createRepositories(':memory:');
    try {
      await repos.usage.append(entry({ attemptId: 'old', recordedAt: '2026-08-31T23:00:00.000Z', costUsd: 5 }));
      await repos.usage.append(entry({ attemptId: 'b1', costUsd: 1, inputTokens: 100, outputTokens: 10 }));
      await repos.usage.append(entry({ attemptId: 'b2', chatId: 'oc_2', actorId: undefined, category: 'background', origin: 'decision', costUsd: 0.2, costEstimated: true, dataStatus: 'estimated', inputTokens: 50 }));
      await repos.usage.append(entry({ attemptId: 'b3', appId: 'cli_b', chatId: undefined, actorId: undefined, category: 'scheduled', origin: 'schedule', costUsd: 2, rootSessionId: 'ses_root' }));
      const since = '2026-09-01T00:00:00.000Z';
      expect(await repos.usage.totals({ since })).toMatchObject({ entries: 3, costUsd: 3.2, estimatedCostUsd: 0.2, inputTokens: 150, outputTokens: 10 });
      expect(await repos.usage.totals({ since, appId: 'cli_a', chatId: 'oc_1' })).toMatchObject({ entries: 1, costUsd: 1 });
      expect((await repos.usage.summarize('appId', { since })).map(row => [row.appId, row.costUsd])).toEqual([['cli_b', 2], ['cli_a', 1.2]]);
      expect((await repos.usage.summarize('category', { since, appId: 'cli_a' })).map(row => [row.category, row.entries])).toEqual([['explicit', 1], ['background', 1]]);
      expect((await repos.usage.summarize('actorId', { since })).find(row => row.actorId === undefined)).toMatchObject({ costUsd: 2.2 });
      expect((await repos.usage.summarize('chatId', { since })).map(row => [row.appId, row.chatId, row.costUsd])).toEqual([['cli_b', undefined, 2], ['cli_a', 'oc_1', 1], ['cli_a', 'oc_2', 0.2]]);
      expect(await repos.usage.totals({ rootSessionId: 'ses_root' })).toMatchObject({ entries: 1, costUsd: 2 });
    } finally { repos.close(); }
  });

  describe('drill-down by day, model, agent, origin and task', () => {
    // 两个模型 × 两个本地日期；任务 root 带一个子步骤（另一个模型、另一个 agent），任务 root2 在第二天。
    const seed = async (repos: ReturnType<typeof createRepositories>) => {
      const rows = [
        entry({ attemptId: 'r1', taskId: 'root1', sessionId: 'ses_root1', recordedAt: '2026-09-10T02:00:00.000Z', model: 'claude-opus-5-5', costUsd: 1, inputTokens: 100, costEstimated: true, dataStatus: 'estimated' }),
        entry({ attemptId: 's1', taskId: 'step1', sessionId: 'ses_step1', rootTaskId: 'root1', rootSessionId: 'ses_root1', agentId: 'codex', origin: 'work_item', recordedAt: '2026-09-10T20:30:00.000Z', model: 'gpt-5-codex', costUsd: 0.5, inputTokens: 50, costEstimated: true, dataStatus: 'estimated' }),
        entry({ attemptId: 'r2', taskId: 'root2', sessionId: 'ses_root2', recordedAt: '2026-09-11T03:00:00.000Z', model: 'claude-opus-5-5', costUsd: 2, inputTokens: 200, costEstimated: true, dataStatus: 'estimated' }),
        entry({ attemptId: 'r3', taskId: 'root3', sessionId: 'ses_root3', appId: 'cli_b', chatId: 'oc_9', origin: 'web', recordedAt: '2026-09-11T05:00:00.000Z', model: 'gemini-3.8-flash', dataStatus: 'unpriced', inputTokens: 10 }),
        entry({ attemptId: 'r4', taskId: 'root4', sessionId: 'ses_root4', recordedAt: '2026-09-11T06:00:00.000Z', dataStatus: 'unavailable' })
      ];
      for (const row of rows) await repos.usage.append(row);
    };
    const withTimezone = async (zone: string, run: () => Promise<void>) => {
      const previous = process.env.TZ;
      process.env.TZ = zone;
      try { await run(); } finally { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; }
    };

    it('groups by the daemon-local calendar day, keeps unknown model and unpriced entries apart, and matches the grand total', async () => {
      const repos = createRepositories(':memory:');
      try {
        await seed(repos);
        await withTimezone('Asia/Shanghai', async () => {
          const days = await repos.usage.summarize('day', {});
          // 09-10T20:30Z 在东八区已是 09-11 04:30，所以 step1 落在 09-11。
          expect(days.map(day => [day.day, day.entries, day.costUsd])).toEqual([['2026-09-10', 1, 1], ['2026-09-11', 4, 2.5]]);
          expect(days[1]).toMatchObject({ unpriced: 1, unavailable: 1, unknownCostEntries: 2 });
        });
        await withTimezone('UTC', async () => {
          expect((await repos.usage.summarize('day', {})).map(day => [day.day, day.entries, day.costUsd])).toEqual([['2026-09-10', 2, 1.5], ['2026-09-11', 3, 2]]);
        });
        const models = await repos.usage.summarize('model', {});
        expect(models.map(group => [group.model, group.entries, group.costUsd, group.unpriced])).toEqual([
          ['claude-opus-5-5', 2, 3, 0], ['gpt-5-codex', 1, 0.5, 0], [undefined, 1, 0, 0], ['gemini-3.8-flash', 1, 0, 1]
        ]);
        const total = await repos.usage.totals({});
        for (const dimension of ['day', 'model', 'agentId', 'origin', 'appId'] as const) {
          const groups = await repos.usage.summarize(dimension, {});
          expect(groups.reduce((sum, group) => sum + group.entries, 0), dimension).toBe(total.entries);
          expect(groups.reduce((sum, group) => sum + group.costUsd, 0), dimension).toBeCloseTo(total.costUsd);
          expect(groups.reduce((sum, group) => sum + group.inputTokens, 0), dimension).toBe(total.inputTokens);
        }
      } finally { repos.close(); }
    });

    it('filters by range, model, agent, app and origin; unknown model is its own filter value', async () => {
      const repos = createRepositories(':memory:');
      try {
        await seed(repos);
        expect(await repos.usage.totals({ since: '2026-09-11T00:00:00.000Z', until: '2026-09-11T05:00:00.000Z' })).toMatchObject({ entries: 1, costUsd: 2 });
        expect(await repos.usage.totals({ model: 'claude-opus-5-5' })).toMatchObject({ entries: 2, costUsd: 3 });
        expect(await repos.usage.totals({ model: usageUnknownModel })).toMatchObject({ entries: 1, unavailable: 1, costUsd: 0, unknownCostEntries: 1 });
        expect(await repos.usage.totals({ agentId: 'codex' })).toMatchObject({ entries: 1, costUsd: 0.5 });
        expect(await repos.usage.totals({ appId: 'cli_b' })).toMatchObject({ entries: 1, unpriced: 1 });
        expect(await repos.usage.totals({ origin: 'work_item' })).toMatchObject({ entries: 1 });
        expect(await repos.usage.totals({ model: 'claude-opus-5-5', agentId: 'codex' })).toMatchObject({ entries: 0 });
      } finally { repos.close(); }
    });

    it('lists one row per root task with sub-steps merged in, paginated, and the rows add up to the filtered total', async () => {
      const repos = createRepositories(':memory:');
      try {
        await seed(repos);
        const all = await repos.usage.listTasks({}, { limit: 100, offset: 0 });
        expect(all.total).toBe(4);
        expect(all.tasks.map(task => task.taskId)).toEqual(['root4', 'root3', 'root2', 'root1']);
        const root1 = all.tasks.find(task => task.taskId === 'root1')!;
        // 根任务与子步骤合成一行：成本相加、记录数 2、其中 1 条来自子步骤，任务详情指向根会话；根任务自身的 agent / origin 为准。
        expect(root1).toMatchObject({ sessionId: 'ses_root1', entries: 2, costUsd: 1.5, inputTokens: 150, subStepEntries: 1, agentId: 'claude', origin: 'lark_group', models: ['claude-opus-5-5', 'gpt-5-codex'] });
        const total = await repos.usage.totals({});
        expect(all.tasks.reduce((sum, task) => sum + task.entries, 0)).toBe(total.entries);
        expect(all.tasks.reduce((sum, task) => sum + task.costUsd, 0)).toBeCloseTo(total.costUsd);
        // 分页：不重复、不遗漏。
        const first = await repos.usage.listTasks({}, { limit: 3, offset: 0 });
        const second = await repos.usage.listTasks({}, { limit: 3, offset: 3 });
        expect([...first.tasks, ...second.tasks].map(task => task.taskId)).toEqual(['root4', 'root3', 'root2', 'root1']);
        expect(first.total).toBe(4);
        // 带筛选：只看子步骤那条 gpt 记录时，行合计仍等于同一筛选下的总账，且指向根会话。
        const gpt = await repos.usage.listTasks({ model: 'gpt-5-codex' }, { limit: 10, offset: 0 });
        expect(gpt).toMatchObject({ total: 1, tasks: [{ taskId: 'root1', sessionId: 'ses_root1', entries: 1, costUsd: 0.5, agentId: 'codex', origin: 'work_item', subStepEntries: 1 }] });
        expect(await repos.usage.listTasks({ since: '2030-01-01T00:00:00.000Z' }, { limit: 10, offset: 0 })).toEqual({ total: 0, tasks: [] });
      } finally { repos.close(); }
    });
  });

  it('stores caps per bot and per group and claims each alert once', async () => {
    const repos = createRepositories(':memory:');
    try {
      await repos.usage.setCap({ scope: 'bot', appId: 'cli_a', chatId: 'ignored', monthlyCostUsd: 10 });
      await repos.usage.setCap({ scope: 'group', appId: 'cli_a', chatId: 'oc_1', monthlyCostUsd: 2 });
      await repos.usage.setCap({ scope: 'group', appId: 'cli_a', chatId: 'oc_1', monthlyCostUsd: 3 });
      expect((await repos.usage.listCaps()).map(({ updatedAt: _updatedAt, ...cap }) => cap)).toEqual([
        { scope: 'bot', appId: 'cli_a', monthlyCostUsd: 10 },
        { scope: 'group', appId: 'cli_a', chatId: 'oc_1', monthlyCostUsd: 3 }
      ]);
      const chat = { scope: 'group' as const, appId: 'cli_a', chatId: 'oc_1' };
      expect(await repos.usage.claimAlert(chat, '2026-09', 'cost', 75)).toBe(true);
      expect(await repos.usage.claimAlert(chat, '2026-09', 'cost', 75)).toBe(false);
      expect(await repos.usage.claimAlert(chat, '2026-10', 'cost', 75)).toBe(true);
      // 同一上限的另一个指标、另一个人各认各的。
      expect(await repos.usage.claimAlert(chat, '2026-09', 'tasks', 75)).toBe(true);
      expect(await repos.usage.claimAlert({ scope: 'user', appId: 'cli_a', actorId: 'ou_1' }, '2026-09', 'cost', 75)).toBe(true);
      expect(await repos.usage.claimAlert({ scope: 'user', appId: 'cli_a', actorId: 'ou_2' }, '2026-09', 'cost', 75)).toBe(true);
      await repos.usage.releaseAlert(chat, '2026-09', 'cost', 75);
      expect(await repos.usage.claimAlert(chat, '2026-09', 'cost', 75)).toBe(true);
      expect(await repos.usage.claimAlert(chat, '2026-09', 'tasks', 75)).toBe(false);
      expect(await repos.usage.deleteCap(chat)).toBe(true);
      expect(await repos.usage.deleteCap(chat)).toBe(false);
      expect(await repos.usage.listCaps()).toHaveLength(1);
    } finally { repos.close(); }
  });
});


describe('usage pricing migration and durable automatic allowances', () => {
  it('migrates real v27 rows, preserving reported costs and marking incomplete legacy cache-write estimates unknown', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'usage-migrate-'));
    const path = join(dir, 'usage.sqlite');
    let repos = createRepositories(path);
    repos.close();
    const db = new Database(path);
    db.exec(`DROP TABLE usage_ledger;
      DELETE FROM schema_migrations WHERE version = 29;
      CREATE TABLE usage_ledger (
        id TEXT PRIMARY KEY, recorded_at TEXT NOT NULL, app_id TEXT, chat_id TEXT,
        session_id TEXT NOT NULL, task_id TEXT NOT NULL, attempt_id TEXT NOT NULL UNIQUE,
        root_task_id TEXT, root_session_id TEXT, actor_id TEXT,
        category TEXT NOT NULL, origin TEXT NOT NULL, agent_id TEXT NOT NULL, model TEXT,
        input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
        cost_usd REAL, cost_estimated INTEGER NOT NULL,
        data_status TEXT NOT NULL CHECK(data_status IN ('reported','estimated','unavailable')),
        cumulative_cost_usd REAL, usage_ref TEXT, UNIQUE(session_id, usage_ref));`);
    const insert = db.prepare(`INSERT INTO usage_ledger
      (id, recorded_at, session_id, task_id, attempt_id, category, origin, agent_id, cache_write_tokens, cost_usd, cost_estimated, data_status)
      VALUES (?, '2026-09-10T00:00:00Z', 'session', 'task', ?, 'background', 'memory', 'agent', ?, ?, ?, ?)`);
    insert.run('reported', 'reported', 1000, 2, 0, 'reported');
    insert.run('incomplete', 'incomplete', 1000, 0, 1, 'estimated');
    insert.run('old-estimate', 'old-estimate', 0, 1, 1, 'estimated');
    db.close();
    try {
      repos = createRepositories(path);
      expect(await repos.usage.totals({})).toMatchObject({ entries: 3, costUsd: 3, unpriced: 1, unknownCostEntries: 1, pricedEntries: 2, costCoverage: 2 / 3 });
      expect(await repos.usage.append(entry({ attemptId: 'fresh', provider: 'actual-vendor', model: 'model', modelSource: 'reading', pricingSource: 'custom_model', pricingVersion: 'config:hash', pricingMatch: 'model', costUsd: 0, dataStatus: 'estimated', costEstimated: true }))).toBe(true);
      repos.close();
      const inspect = new Database(path, { readonly: true });
      try {
        expect(inspect.prepare('SELECT provider, model_source, pricing_source, pricing_version, cost_usd, unpriced_reason FROM usage_ledger WHERE id = ?').get('incomplete')).toEqual({ provider: 'unknown', model_source: 'legacy_unknown', pricing_source: 'legacy_unknown', pricing_version: null, cost_usd: null, unpriced_reason: 'legacy_cache_write_rate_unknown' });
        expect(inspect.prepare('SELECT provider, pricing_version, pricing_match, model, model_source FROM usage_ledger WHERE attempt_id = ?').get('fresh')).toEqual({ provider: 'actual-vendor', pricing_version: 'config:hash', pricing_match: 'model', model: 'model', model_source: 'reading' });
        expect(inspect.prepare('SELECT cost_usd, data_status FROM usage_ledger WHERE id = ?').get('reported')).toEqual({ cost_usd: 2, data_status: 'reported' });
        expect(inspect.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'usage_ledger_%'").all()).toHaveLength(4);
      } finally { inspect.close(); }
      repos = createRepositories(path);
      expect(await repos.usage.append(entry({ attemptId: 'fresh', costUsd: 99 }))).toBe(false);
    } finally { repos.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('distinguishes reported zero, token-only unpriced and no-usage entries in every aggregate', async () => {
    const repos = createRepositories(':memory:');
    try {
      await repos.usage.append(entry({ attemptId: 'zero', costUsd: 0 }));
      await repos.usage.append(entry({ attemptId: 'unpriced', inputTokens: 10, dataStatus: 'unpriced', unpricedReason: 'unknown_model' }));
      await repos.usage.append(entry({ attemptId: 'unavailable', dataStatus: 'unavailable' }));
      const expected = { costUsd: 0, entries: 3, unpriced: 1, unavailable: 1, pricedEntries: 1, unknownCostEntries: 2, costCoverage: 1 / 3 };
      expect(await repos.usage.totals({})).toMatchObject(expected);
      expect(await repos.usage.summarize('appId', {})).toMatchObject([expected]);
      expect(await repos.usage.totals({ appId: 'absent' })).toMatchObject({ entries: 0, costCoverage: null });
    } finally { repos.close(); }
  });

  it('atomically claims one allowance, keeps task replay free across months and survives reopening', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'usage-allowance-'));
    const path = join(dir, 'usage.sqlite');
    let repos = createRepositories(path);
    try {
      expect(await Promise.all(Array.from({ length: 10 }, (_, index) => repos.usage.claimBackgroundTask('app', '2026-09', `task-${index}`, 1)))).toEqual([true, ...Array(9).fill(false)]);
      repos.close(); repos = createRepositories(path);
      expect(await repos.usage.claimBackgroundTask('app', '2026-09', 'task-0', 0)).toBe(true);
      expect(await repos.usage.claimBackgroundTask('app', '2026-09', 'task-next', 1)).toBe(false);
      expect(await repos.usage.claimBackgroundTask('app', '2026-10', 'task-0', 1)).toBe(true);
      expect(await repos.usage.backgroundTaskCounts('2026-10')).toEqual([]);
      expect(await repos.usage.claimBackgroundTask('app', '2026-10', 'task-next', 1)).toBe(true);
      expect(await repos.usage.claimBackgroundTask('other-app', '2026-09', 'task-next', 1)).toBe(true);
      expect(await repos.usage.backgroundTaskCounts('2026-09')).toEqual([{ appId: 'app', tasks: 1 }, { appId: 'other-app', tasks: 1 }]);
    } finally { repos.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

it('reports token coverage independently of costs, including zero and partial readings', async () => {
  const repos = createRepositories(':memory:');
  try {
    await repos.usage.append(entry({ attemptId: 'cost-only', costUsd: 1 }));
    await repos.usage.append(entry({ attemptId: 'zero', inputTokens: 0, outputTokens: 0, costUsd: 0 }));
    await repos.usage.append(entry({ attemptId: 'partial', inputTokens: 25, dataStatus: 'unpriced' }));
    expect(await repos.usage.totals({ sessionId: 'ses_1' })).toMatchObject({ entries: 3, tokenEntries: 2, partialTokenEntries: 1, inputTokens: 25, outputTokens: 0 });
  } finally { repos.close(); }
});

it('distinct options match aggregate keys, preserve unknown models and see another connection writes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'usage-options-'));
  const path = join(directory, 'test.db');
  const reader = createRepositories(path), writer = createRepositories(path);
  try {
    await writer.usage.append(entry({ attemptId: 'a', model: 'model-b', costUsd: 0, inputTokens: 0 }));
    await writer.usage.append(entry({ attemptId: 'b', model: 'model-a', appId: undefined, dataStatus: 'unpriced' }));
    const range = { since: '2026-09-01T00:00:00.000Z', until: '2026-10-01T00:00:00.000Z' };
    expect(await reader.usage.listOptions(range)).toEqual({ models: ['model-a', 'model-b'], agentIds: ['claude'], appIds: ['cli_a'], origins: ['lark_group'] });
    await writer.usage.append(entry({ attemptId: 'c', model: undefined, agentId: 'codex', origin: 'web' }));
    expect(await reader.usage.listOptions(range)).toEqual({ models: ['model-a', 'model-b', null], agentIds: ['claude', 'codex'], appIds: ['cli_a'], origins: ['lark_group', 'web'] });
    expect(await reader.usage.listOptions({ ...range, model: 'missing' })).toEqual({ models: [], agentIds: [], appIds: [], origins: [] });
  } finally { reader.close(); writer.close(); rmSync(directory, { recursive: true, force: true }); }
});

describe('usage caps and task slots', () => {
  it('stores token and task caps and caps for one person, and filters totals by person', async () => {
    const repos = createRepositories(':memory:');
    try {
      await repos.usage.setCap({ scope: 'user', appId: 'cli_a', actorId: 'ou_1', monthlyTokens: 1000, monthlyTasks: 3 });
      await repos.usage.setCap({ scope: 'bot', appId: 'cli_a', monthlyCostUsd: 1, monthlyTasks: 9 });
      // 整行覆盖：没给的指标清除。
      await repos.usage.setCap({ scope: 'bot', appId: 'cli_a', monthlyTasks: 8 });
      expect((await repos.usage.listCaps()).map(({ updatedAt: _updatedAt, ...cap }) => cap)).toEqual([
        { scope: 'bot', appId: 'cli_a', monthlyTasks: 8 },
        { scope: 'user', appId: 'cli_a', actorId: 'ou_1', monthlyTokens: 1000, monthlyTasks: 3 }
      ]);
      await expect(repos.usage.setCap({ scope: 'bot', appId: 'cli_b' })).rejects.toThrow(/CHECK/);
      await expect(repos.usage.setCap({ scope: 'user', appId: 'cli_b', monthlyTasks: 1 })).rejects.toThrow(/CHECK/);
      await repos.usage.append(entry({ attemptId: 'mine', inputTokens: 10 }));
      await repos.usage.append(entry({ attemptId: 'theirs', actorId: 'ou_2', inputTokens: 100 }));
      expect(await repos.usage.totals({ appId: 'cli_a', actorId: 'ou_1', capCounted: true })).toMatchObject({ entries: 1, inputTokens: 10 });
    } finally { repos.close(); }
  });

  it('claims the task and the automatic allowance together, and leaves neither behind when one of them is used up', async () => {
    const repos = createRepositories(':memory:');
    try {
      const now = new Date('2026-09-25T08:00:00Z');
      const claim = (taskId: string, tasks: number, automatic: number) =>
        repos.usage.claimTask({ appId: 'cli_a', month: '2026-09', taskId, slot: taskId, chatId: 'oc_1', actorId: 'ou_1' }, [{ scope: 'bot', limit: tasks }], now, automatic);
      const counts = async () => [await repos.usage.taskCount({ appId: 'cli_a', month: '2026-09' }, now), (await repos.usage.backgroundTaskCounts('2026-09', now))[0]?.tasks ?? 0];
      expect(await claim('t1', 1, 0)).toEqual({ claimed: false, scope: 'automatic' });
      expect(await counts()).toEqual([0, 0]);
      expect(await claim('t1', 1, 1)).toEqual({ claimed: true });
      expect(await claim('t1', 1, 1)).toEqual({ claimed: true });
      expect(await counts()).toEqual([1, 1]);
      expect(await claim('t2', 1, 9)).toEqual({ claimed: false, scope: 'bot', used: 1 });
      expect(await counts()).toEqual([1, 1]);
      await repos.usage.releaseTask('t1');
      expect(await counts()).toEqual([0, 0]);
      expect(await claim('t2', 1, 1)).toEqual({ claimed: true });
    } finally { repos.close(); }
  });

  it('counts a claimed work item for as long as it exists, and returns the slot only when it was cancelled before any attempt was submitted', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dutydeck-usage-work-'));
    const path = join(directory, 'state.db');
    const repos = createRepositories(path);
    const db = new Database(path);
    db.pragma('foreign_keys = OFF');
    try {
      const now = new Date('2026-09-25T08:00:00Z'), later = new Date(now.getTime() + 3 * 60_000);
      const count = (at = later) => repos.usage.taskCount({ appId: 'cli_a', month: '2026-09' }, at);
      const work = (status: string) => repos.config.set('work_item:work_1', JSON.stringify({ item: { id: 'work_1', parentSessionId: 'ses_parent', status, steps: [{ id: 'attempt_1', status: 'running', attempts: [{ id: 'a1', sessionId: 'ses_child' }] }] } }));
      await repos.usage.claimTask({ appId: 'cli_a', month: '2026-09', taskId: 'work_1', slot: 'work_1' }, [], now);
      // 占用之后没能开始执行（进程退出），过了接收时间就不算。
      await work('awaiting_confirmation');
      expect([await count(now), await count()]).toEqual([1, 0]);
      for (const status of ['running', 'waiting', 'completed', 'failed', 'blocked']) { await work(status); expect([status, await count()]).toEqual([status, 1]); }
      await work('cancelled');
      expect(await count()).toBe(0);
      db.prepare("INSERT INTO task_attempts (id, task_id, session_id, run_id, number, revision, state, submission_state, json) VALUES ('att', 't', 'ses_child', 'r', 1, 1, 'settled', 'acknowledged', '{}')").run();
      expect(await count()).toBe(1);
    } finally { db.close(); repos.close(); rmSync(directory, { recursive: true, force: true }); }
  });

  it('claims task slots atomically across scopes, once per task, and only returns slots that never reached the agent', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dutydeck-usage-tasks-'));
    const path = join(directory, 'state.db');
    const repos = createRepositories(path);
    const db = new Database(path);
    db.pragma('foreign_keys = OFF');
    try {
      const now = new Date('2026-09-25T08:00:00Z');
      const later = new Date(now.getTime() + 3 * 60_000);
      const claim = (taskId: string, limits: Array<{ scope: 'bot' | 'group' | 'user'; limit: number }> = [], at = now, patch: { chatId?: string; actorId?: string; month?: string; slot?: string } = {}) =>
        repos.usage.claimTask({ appId: 'cli_a', month: '2026-09', taskId, slot: taskId, chatId: 'oc_1', actorId: 'ou_1', ...patch }, limits, at);
      const count = (at = now, patch: { chatId?: string; actorId?: string; month?: string } = {}) => repos.usage.taskCount({ appId: 'cli_a', month: '2026-09', ...patch }, at);
      const task = (id: string, status: string, submission?: string) => {
        db.prepare("INSERT INTO tasks (id, session_id, prompt, status, created_at, updated_at) VALUES (?, 's', 'p', ?, 'now', 'now')").run(id, status);
        if (submission) db.prepare("INSERT INTO task_attempts (id, task_id, session_id, run_id, number, revision, state, submission_state, json) VALUES (?, ?, 's', 'r', 1, 1, 'settled', ?, '{}')").run(`att_${id}`, id, submission);
      };
      expect(await claim('t1', [{ scope: 'bot', limit: 2 }])).toEqual({ claimed: true });
      expect(await claim('t1', [{ scope: 'bot', limit: 1 }])).toEqual({ claimed: true });
      expect(await claim('t2', [{ scope: 'group', limit: 9 }, { scope: 'bot', limit: 2 }])).toEqual({ claimed: true });
      expect(await claim('t3', [{ scope: 'group', limit: 9 }, { scope: 'bot', limit: 2 }])).toEqual({ claimed: false, scope: 'bot', used: 2 });
      // 别的群、别的人各数各的；被拒的没有占名额。
      expect(await claim('t4', [{ scope: 'group', limit: 1 }, { scope: 'user', limit: 1 }], now, { chatId: 'oc_2', actorId: 'ou_2' })).toEqual({ claimed: true });
      expect(await claim('t5', [{ scope: 'user', limit: 1 }], now, { chatId: 'oc_3', actorId: 'ou_2' })).toEqual({ claimed: false, scope: 'user', used: 1 });
      expect([await count(), await count(now, { chatId: 'oc_1' }), await count(now, { actorId: 'ou_2' }), await count(now, { month: '2026-10' })]).toEqual([3, 2, 1, 0]);

      // 同一个 slot 的另一次派发直接通过且不增加次数。
      expect(await claim('t1-again', [{ scope: 'bot', limit: 1 }], now, { slot: 't1' })).toEqual({ claimed: true });
      expect([await count(), await repos.usage.hasTaskSlot('cli_a', '2026-09', 't1', now), await repos.usage.hasTaskSlot('cli_a', '2026-10', 't1', now)]).toEqual([3, true, false]);
      db.prepare("DELETE FROM usage_task_admissions WHERE task_id = 't1-again'").run();

      task('t1', 'cancelled');
      task('t2', 'cancelled', 'acknowledged');
      // t4 一直没有任务记录：刚占用时算数，过了接收时间就退还。
      expect([await count(), await count(later)]).toEqual([2, 1]);
      // 过期的旧占用重新过一遍上限。
      expect(await claim('t4', [{ scope: 'bot', limit: 1 }], later)).toEqual({ claimed: false, scope: 'bot', used: 1 });
      task('t4', 'cancelled', 'not_submitted');
      expect(await count(later)).toBe(1);
      db.prepare("INSERT INTO task_steering_operations (id, session_id, run_id, task_id, state, revision, json) VALUES ('op', 's', 'r', 't1', 'abandoned', 1, '{}')").run();
      expect(await count(later)).toBe(2);
    } finally { db.close(); repos.close(); rmSync(directory, { recursive: true, force: true }); }
  });

  it('upgrades money-only caps and alert claims from before, keeps them across reopen and leaves foreign keys intact', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dutydeck-usage-caps-'));
    const path = join(directory, 'state.db');
    try {
      createRepositories(path).close();
      // 按升级前的表结构还原：删掉新表与版本记录，装回旧定义和旧数据。
      const old = new Database(path);
      old.exec('DROP TABLE usage_caps; DROP TABLE usage_cap_alerts; DROP TABLE usage_task_admissions; DELETE FROM schema_migrations WHERE version = 57');
      createUsageLedgerSchema(old);
      old.exec("INSERT INTO usage_caps VALUES ('bot', 'cli_a', '', 5, '2026-09-01T00:00:00.000Z'), ('group', 'cli_a', 'oc_1', 2.5, '2026-09-02T00:00:00.000Z'); INSERT INTO usage_cap_alerts VALUES ('group', 'cli_a', 'oc_1', '2026-09', 75, '2026-09-03T00:00:00.000Z')");
      old.close();
      for (let open = 0; open < 2; open++) {
        const repos = createRepositories(path);
        try {
          expect(await repos.usage.listCaps()).toEqual([
            { scope: 'bot', appId: 'cli_a', monthlyCostUsd: 5, updatedAt: '2026-09-01T00:00:00.000Z' },
            { scope: 'group', appId: 'cli_a', chatId: 'oc_1', monthlyCostUsd: 2.5, updatedAt: '2026-09-02T00:00:00.000Z' }
          ]);
          expect(await repos.usage.claimAlert({ scope: 'group', appId: 'cli_a', chatId: 'oc_1' }, '2026-09', 'cost', 75)).toBe(false);
        } finally { repos.close(); }
      }
      const db = new Database(path, { readonly: true });
      expect(db.pragma('foreign_key_check')).toEqual([]);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%_v56'").all()).toEqual([]);
      expect(db.prepare('SELECT compatible_reader_version AS reader FROM schema_migrations WHERE version = 57').get()).toEqual({ reader: 57 });
      db.close();
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
