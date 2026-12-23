import type Database from 'better-sqlite3';
import { cachedStatement } from './statement-cache.js';
import { codexTerminalUsageRefPrefix, readUsageModelSplit, usageCategories, usageUnknownModel, type UsageCap, type UsageCapScope, type UsageCapTarget, type UsageTaskCountFilter, type UsageDimension, type UsageFilter, type UsageGroup, type UsageLedgerEntry, type UsageLedgerRepository, type UsageTaskPage, type UsageTaskRow, type UsageTotals, type UsageTurnModelBreakdown } from '@dutydeck/shared';

export function createUsageLedgerSchema(db: Database.Database): void {
  const categories = usageCategories.map(category => `'${category}'`).join(', ');
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_ledger (
      id TEXT PRIMARY KEY,
      recorded_at TEXT NOT NULL,
      app_id TEXT,
      chat_id TEXT,
      session_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL UNIQUE,
      root_task_id TEXT,
      root_session_id TEXT,
      actor_id TEXT,
      category TEXT NOT NULL CHECK (category IN (${categories})),
      origin TEXT NOT NULL CHECK (length(origin) <= 64),
      agent_id TEXT NOT NULL,
      model TEXT,
      provider TEXT NOT NULL DEFAULT 'unknown',
      model_source TEXT NOT NULL DEFAULT 'legacy_unknown',
      pricing_source TEXT NOT NULL DEFAULT 'legacy_unknown',
      pricing_version TEXT,
      pricing_match TEXT,
      unpriced_reason TEXT,
      input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
      output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
      cache_read_tokens INTEGER CHECK (cache_read_tokens IS NULL OR cache_read_tokens >= 0),
      cache_write_tokens INTEGER CHECK (cache_write_tokens IS NULL OR cache_write_tokens >= 0),
      cost_usd REAL CHECK (cost_usd IS NULL OR cost_usd >= 0),
      cost_estimated INTEGER NOT NULL CHECK (cost_estimated IN (0, 1)),
      data_status TEXT NOT NULL CHECK (data_status IN ('reported', 'estimated', 'unpriced', 'unavailable')),
      cumulative_cost_usd REAL CHECK (cumulative_cost_usd IS NULL OR cumulative_cost_usd >= 0),
      usage_ref TEXT,
      UNIQUE (session_id, usage_ref)
    );
    CREATE INDEX IF NOT EXISTS usage_ledger_recorded ON usage_ledger(recorded_at);
    CREATE INDEX IF NOT EXISTS usage_ledger_app_recorded ON usage_ledger(app_id, chat_id, recorded_at);
    CREATE INDEX IF NOT EXISTS usage_ledger_session ON usage_ledger(session_id, recorded_at);
    CREATE INDEX IF NOT EXISTS usage_ledger_root_session ON usage_ledger(root_session_id);

    CREATE TABLE IF NOT EXISTS usage_background_admissions (
      app_id TEXT NOT NULL,
      month TEXT NOT NULL,
      task_id TEXT NOT NULL,
      admitted_at TEXT NOT NULL,
      PRIMARY KEY (app_id, task_id)
    );
    CREATE INDEX IF NOT EXISTS usage_background_month ON usage_background_admissions(month, app_id);

    CREATE TABLE IF NOT EXISTS usage_caps (
      scope TEXT NOT NULL CHECK (scope IN ('bot', 'group')),
      app_id TEXT NOT NULL,
      chat_id TEXT NOT NULL DEFAULT '',
      monthly_cost_usd REAL NOT NULL CHECK (monthly_cost_usd > 0),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (scope, app_id, chat_id),
      CHECK ((scope = 'bot') = (chat_id = ''))
    );

    CREATE TABLE IF NOT EXISTS usage_cap_alerts (
      scope TEXT NOT NULL,
      app_id TEXT NOT NULL,
      chat_id TEXT NOT NULL DEFAULT '',
      month TEXT NOT NULL,
      threshold INTEGER NOT NULL,
      notified_at TEXT NOT NULL,
      PRIMARY KEY (scope, app_id, chat_id, month, threshold)
    );
  `);
}

/** v29 preserves recorded bills and old estimate provenance without inventing
 * a provider/rate version. Old cache-write estimates were incomplete. */
export function migrateUsagePricing(db: Database.Database): void {
  const columns = db.pragma('table_info(usage_ledger)') as Array<{ name: string }>;
  if (!columns.some(column => column.name === 'pricing_source')) {
    db.exec('ALTER TABLE usage_ledger RENAME TO usage_ledger_v27');
    createUsageLedgerSchema(db);
    const oldColumns = columns.map(column => `"${column.name}"`).join(', ');
    db.exec(`INSERT INTO usage_ledger (${oldColumns}) SELECT ${oldColumns} FROM usage_ledger_v27`);
    db.exec(`UPDATE usage_ledger SET cost_usd = NULL, cost_estimated = 0, data_status = 'unpriced', unpriced_reason = 'legacy_cache_write_rate_unknown'
      WHERE data_status = 'estimated' AND cache_write_tokens > 0`);
    db.exec('DROP TABLE usage_ledger_v27');
  }
  // Index names belonged to the renamed table until it was dropped.
  createUsageLedgerSchema(db);
}

/** 上限增加 token 与次数两项指标、「某人在某机器人」范围；旧的金额上限和提醒认领原样保留。 */
export function migrateUsageCapMetrics(db: Database.Database): void {
  const columns = db.pragma('table_info(usage_caps)') as Array<{ name: string }>;
  if (columns.some(column => column.name === 'actor_id')) return;
  db.exec(`
    ALTER TABLE usage_caps RENAME TO usage_caps_v56;
    CREATE TABLE usage_caps (
      scope TEXT NOT NULL CHECK (scope IN ('bot', 'group', 'user')),
      app_id TEXT NOT NULL,
      chat_id TEXT NOT NULL DEFAULT '',
      actor_id TEXT NOT NULL DEFAULT '',
      monthly_cost_usd REAL CHECK (monthly_cost_usd > 0),
      monthly_tokens INTEGER CHECK (monthly_tokens > 0),
      monthly_tasks INTEGER CHECK (monthly_tasks > 0),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (scope, app_id, chat_id, actor_id),
      CHECK ((scope = 'group') = (chat_id <> '')),
      CHECK ((scope = 'user') = (actor_id <> '')),
      CHECK (monthly_cost_usd IS NOT NULL OR monthly_tokens IS NOT NULL OR monthly_tasks IS NOT NULL)
    );
    INSERT INTO usage_caps (scope, app_id, chat_id, monthly_cost_usd, updated_at) SELECT scope, app_id, chat_id, monthly_cost_usd, updated_at FROM usage_caps_v56 ORDER BY rowid;
    DROP TABLE usage_caps_v56;

    ALTER TABLE usage_cap_alerts RENAME TO usage_cap_alerts_v56;
    CREATE TABLE usage_cap_alerts (
      scope TEXT NOT NULL,
      app_id TEXT NOT NULL,
      chat_id TEXT NOT NULL DEFAULT '',
      actor_id TEXT NOT NULL DEFAULT '',
      month TEXT NOT NULL,
      metric TEXT NOT NULL DEFAULT 'cost',
      threshold INTEGER NOT NULL,
      notified_at TEXT NOT NULL,
      PRIMARY KEY (scope, app_id, chat_id, actor_id, month, metric, threshold)
    );
    INSERT INTO usage_cap_alerts (scope, app_id, chat_id, month, threshold, notified_at) SELECT scope, app_id, chat_id, month, threshold, notified_at FROM usage_cap_alerts_v56 ORDER BY rowid;
    DROP TABLE usage_cap_alerts_v56;

    CREATE TABLE usage_task_admissions (
      app_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      slot TEXT NOT NULL,
      month TEXT NOT NULL,
      chat_id TEXT NOT NULL DEFAULT '',
      actor_id TEXT NOT NULL DEFAULT '',
      admitted_at TEXT NOT NULL,
      PRIMARY KEY (app_id, task_id)
    );
    CREATE INDEX usage_task_admissions_month ON usage_task_admissions(app_id, month);
  `);
}

/**
 * 占了名额但迟迟没有任务记录（插件拒收、拼装提示词失败、进程退出）的，超过这个时间不再计次。
 * 正常接收在占用后几秒内写入任务记录。
 */
const taskClaimInFlightMs = 2 * 60_000;
/** 一条名额算不算次数。取消的任务或工作项只有确实从未提交给执行端（含插话投递）才退还。 */
const countedAdmission = `CASE
  WHEN t.id IS NULL THEN COALESCE((SELECT CASE json_extract(w.value, '$.item.status')
      WHEN 'awaiting_confirmation' THEN NULL
      WHEN 'cancelled' THEN EXISTS (SELECT 1 FROM work_item_sessions s JOIN task_attempts x ON x.session_id = s.session_id WHERE s.config_key = w.key AND x.submission_state <> 'not_submitted')
      ELSE 1 END FROM configs w WHERE w.key = 'work_item:' || a.task_id), a.admitted_at > @inFlightSince)
  WHEN t.status = 'cancelled' THEN EXISTS (SELECT 1 FROM task_attempts x WHERE x.task_id = t.id AND x.submission_state <> 'not_submitted')
    OR EXISTS (SELECT 1 FROM task_steering_operations s WHERE s.task_id = t.id AND s.state <> 'not_delivered')
  ELSE 1 END`;
/** 自动任务次数：被接收的任务都算，取消也不退；没有任务记录的同样只算刚占用的。 */
const countedAutomatic = 'usage_background_admissions a LEFT JOIN tasks t ON t.id = a.task_id';
const automaticCounts = '(t.id IS NOT NULL OR a.admitted_at > @inFlightSince)';

/** 不计入月度上限的记录，见 codexTerminalUsageRefPrefix。上限判定、提醒与 /status 都经 totals({ capCounted: true }) 共用这一条件。 */
const capExcluded = `instr(usage_ref, '${codexTerminalUsageRefPrefix}') = 1`;
/** 上限口径下的账本：不计入上限的记录保留 token，费用按未知、状态按无用量数据，与这些记录入账前一致。 */
const capCountedLedger = `(SELECT recorded_at, app_id, chat_id, actor_id, session_id, root_session_id, agent_id, origin, model, usage_ref, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
  CASE WHEN ${capExcluded} THEN NULL ELSE cost_usd END AS cost_usd, CASE WHEN ${capExcluded} THEN 0 ELSE cost_estimated END AS cost_estimated,
  CASE WHEN ${capExcluded} THEN 'unavailable' ELSE data_status END AS data_status FROM usage_ledger) AS usage_ledger`;

interface LedgerRow { app_id: string | null; chat_id: string | null; actor_id: string | null; category: string | null; entries: number; token_entries: number | null; partial_token_entries: number | null; cost_usd: number | null; estimated_cost_usd: number | null; input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null; cache_write_tokens: number | null; unavailable: number | null; unpriced: number | null; priced_entries: number | null; cap_excluded_cost_usd: number | null }
interface CapRow { scope: UsageCapScope; app_id: string; chat_id: string; actor_id: string; monthly_cost_usd: number | null; monthly_tokens: number | null; monthly_tasks: number | null; updated_at: string }

const aggregates = `COUNT(*) AS entries, SUM(cost_usd) AS cost_usd, SUM(CASE WHEN cost_estimated = 1 THEN cost_usd END) AS estimated_cost_usd,
  SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_write_tokens) AS cache_write_tokens,
  SUM(CASE WHEN input_tokens IS NOT NULL OR output_tokens IS NOT NULL OR cache_read_tokens IS NOT NULL OR cache_write_tokens IS NOT NULL THEN 1 ELSE 0 END) AS token_entries,
  SUM(CASE WHEN (input_tokens IS NULL OR output_tokens IS NULL) AND (input_tokens IS NOT NULL OR output_tokens IS NOT NULL OR cache_read_tokens IS NOT NULL OR cache_write_tokens IS NOT NULL) THEN 1 ELSE 0 END) AS partial_token_entries,
  SUM(CASE WHEN data_status = 'unavailable' THEN 1 ELSE 0 END) AS unavailable,
  SUM(CASE WHEN data_status = 'unpriced' THEN 1 ELSE 0 END) AS unpriced,
  SUM(CASE WHEN cost_usd IS NOT NULL AND data_status IN ('reported', 'estimated') THEN 1 ELSE 0 END) AS priced_entries,
  SUM(CASE WHEN ${capExcluded} THEN cost_usd END) AS cap_excluded_cost_usd`;
/** 群按 (Bot, 群) 分组：同一个群里的两个 Bot 各算各的。day 按进程本地时区（daemon 时区）切日。 */
const groupings: Record<UsageDimension, Array<[keyof UsageGroup, string]>> = {
  appId: [['appId', 'app_id']], chatId: [['appId', 'app_id'], ['chatId', 'chat_id']], actorId: [['actorId', 'actor_id']], category: [['category', 'category']],
  model: [['model', 'model']], agentId: [['agentId', 'agent_id']], origin: [['origin', 'origin']], day: [['day', "date(recorded_at, 'localtime')"]]
};

function where(filter: UsageFilter): { sql: string; values: string[] } {
  const clauses: string[] = [];
  const values: string[] = [];
  const add = (clause: string, value: string | undefined) => { if (value !== undefined) { clauses.push(clause); values.push(value); } };
  add('recorded_at >= ?', filter.since);
  add('recorded_at < ?', filter.until);
  add('app_id = ?', filter.appId);
  add('chat_id = ?', filter.chatId);
  add('actor_id = ?', filter.actorId);
  add('session_id = ?', filter.sessionId);
  add('root_session_id = ?', filter.rootSessionId);
  add('agent_id = ?', filter.agentId);
  add('origin = ?', filter.origin);
  if (filter.model === usageUnknownModel) clauses.push('model IS NULL');
  else add('model = ?', filter.model);
  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', values };
}

function totalsOf(row: LedgerRow): UsageTotals {
  return {
    entries: row.entries, tokenEntries: row.token_entries ?? 0, partialTokenEntries: row.partial_token_entries ?? 0, costUsd: row.cost_usd ?? 0, estimatedCostUsd: row.estimated_cost_usd ?? 0,
    inputTokens: row.input_tokens ?? 0, outputTokens: row.output_tokens ?? 0, cacheReadTokens: row.cache_read_tokens ?? 0, cacheWriteTokens: row.cache_write_tokens ?? 0,
    unavailable: row.unavailable ?? 0, unpriced: row.unpriced ?? 0, pricedEntries: row.priced_entries ?? 0,
    unknownCostEntries: row.entries - (row.priced_entries ?? 0), costCoverage: row.entries ? (row.priced_entries ?? 0) / row.entries : null,
    ...(row.cap_excluded_cost_usd ? { capExcludedCostUsd: row.cap_excluded_cost_usd } : {})
  };
}

function capOf(row: CapRow): UsageCap {
  return { scope: row.scope, appId: row.app_id, ...(row.chat_id ? { chatId: row.chat_id } : {}), ...(row.actor_id ? { actorId: row.actor_id } : {}),
    ...(row.monthly_cost_usd !== null ? { monthlyCostUsd: row.monthly_cost_usd } : {}), ...(row.monthly_tokens !== null ? { monthlyTokens: row.monthly_tokens } : {}),
    ...(row.monthly_tasks !== null ? { monthlyTasks: row.monthly_tasks } : {}), updatedAt: row.updated_at };
}

export function createUsageLedgerRepository(sqlite: Database.Database): UsageLedgerRepository {
  const insert = cachedStatement(sqlite, `INSERT OR IGNORE INTO usage_ledger (id, recorded_at, app_id, chat_id, session_id, task_id, attempt_id, root_task_id, root_session_id, actor_id, category, origin, agent_id, model, provider, model_source, pricing_source, pricing_version, pricing_match, unpriced_reason,
    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, cost_estimated, data_status, cumulative_cost_usd, usage_ref)
    VALUES (@id, @recordedAt, @appId, @chatId, @sessionId, @taskId, @attemptId, @rootTaskId, @rootSessionId, @actorId, @category, @origin, @agentId, @model, @provider, @modelSource, @pricingSource, @pricingVersion, @pricingMatch, @unpricedReason,
    @inputTokens, @outputTokens, @cacheReadTokens, @cacheWriteTokens, @costUsd, @costEstimated, @dataStatus, @cumulativeCostUsd, @usageRef)`);
  const capKey = (target: UsageCapTarget) => [target.scope, target.appId, target.scope === 'group' ? target.chatId ?? '' : '', target.scope === 'user' ? target.actorId ?? '' : ''] as const;
  const inFlightSince = (now: Date) => new Date(now.getTime() - taskClaimInFlightMs).toISOString();
  const holdsSlot = (appId: string, month: string, slot: string, now: Date) => Boolean(cachedStatement(sqlite, `SELECT 1 FROM usage_task_admissions a LEFT JOIN tasks t ON t.id = a.task_id
    WHERE a.app_id = @appId AND a.month = @month AND a.slot = @slot AND ${countedAdmission}`).get({ appId, month, slot, inFlightSince: inFlightSince(now) }));
  const countTasks = (filter: UsageTaskCountFilter, now: Date) => (cachedStatement(sqlite, `SELECT COUNT(DISTINCT a.slot) AS count FROM usage_task_admissions a LEFT JOIN tasks t ON t.id = a.task_id
    WHERE a.app_id = @appId AND a.month = @month AND (@chatId IS NULL OR a.chat_id = @chatId) AND (@actorId IS NULL OR a.actor_id = @actorId) AND ${countedAdmission}`)
    .get({ appId: filter.appId, month: filter.month, chatId: filter.chatId ?? null, actorId: filter.actorId ?? null, inFlightSince: inFlightSince(now) }) as { count: number }).count;
  /** 只在事务里调用。仍在计次的直接通过；过期的旧占用要重新核对上限。 */
  const claimAutomatic = (appId: string, month: string, taskId: string, limit: number, now: Date): boolean => {
    const since = inFlightSince(now);
    if (cachedStatement(sqlite, `SELECT 1 FROM ${countedAutomatic} WHERE a.app_id = @appId AND a.task_id = @taskId AND ${automaticCounts}`).get({ appId, taskId, inFlightSince: since })) return true;
    const { count } = cachedStatement(sqlite, `SELECT COUNT(*) AS count FROM ${countedAutomatic} WHERE a.app_id = @appId AND a.month = @month AND ${automaticCounts}`).get({ appId, month, inFlightSince: since }) as { count: number };
    if (count >= limit) return false;
    cachedStatement(sqlite, 'INSERT OR REPLACE INTO usage_background_admissions (app_id, month, task_id, admitted_at) VALUES (?, ?, ?, ?)').run(appId, month, taskId, now.toISOString());
    return true;
  };
  return {
    async append(entry: UsageLedgerEntry): Promise<boolean> {
      const nullable = (value: unknown) => value ?? null;
      return insert.run({
        id: entry.id, recordedAt: entry.recordedAt, appId: nullable(entry.appId), chatId: nullable(entry.chatId), sessionId: entry.sessionId, taskId: entry.taskId, attemptId: entry.attemptId,
        rootTaskId: nullable(entry.rootTaskId), rootSessionId: nullable(entry.rootSessionId), actorId: nullable(entry.actorId), category: entry.category, origin: entry.origin,
        agentId: entry.agentId, model: nullable(entry.model), provider: entry.provider ?? 'unknown', modelSource: entry.modelSource ?? 'legacy_unknown',
        pricingSource: entry.pricingSource ?? 'legacy_unknown', pricingVersion: nullable(entry.pricingVersion), pricingMatch: nullable(entry.pricingMatch), unpricedReason: nullable(entry.unpricedReason), inputTokens: nullable(entry.inputTokens), outputTokens: nullable(entry.outputTokens),
        cacheReadTokens: nullable(entry.cacheReadTokens), cacheWriteTokens: nullable(entry.cacheWriteTokens), costUsd: nullable(entry.costUsd),
        costEstimated: entry.costEstimated ? 1 : 0, dataStatus: entry.dataStatus, cumulativeCostUsd: nullable(entry.cumulativeCostUsd), usageRef: nullable(entry.usageRef)
      }).changes === 1;
    },
    async claimBackgroundTask(appId, month, taskId, limit, now = new Date()): Promise<boolean> {
      if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid automatic task limit');
      return sqlite.transaction(() => claimAutomatic(appId, month, taskId, limit, now)).immediate();
    },
    async backgroundTaskCounts(month, now = new Date()) {
      return cachedStatement(sqlite, `SELECT a.app_id AS appId, COUNT(*) AS tasks FROM ${countedAutomatic} WHERE a.month = @month AND ${automaticCounts} GROUP BY a.app_id ORDER BY a.app_id`)
        .all({ month, inFlightSince: inFlightSince(now) }) as Array<{ appId: string; tasks: number }>;
    },
    async releaseTask(taskId) {
      sqlite.transaction(() => {
        for (const table of ['usage_task_admissions', 'usage_background_admissions']) {
          cachedStatement(sqlite, `DELETE FROM ${table} WHERE task_id = @taskId AND NOT EXISTS (SELECT 1 FROM tasks WHERE id = @taskId)`).run({ taskId });
        }
      }).immediate();
    },
    async hasAttempt(attemptId: string): Promise<boolean> {
      return Boolean(cachedStatement(sqlite, 'SELECT 1 FROM usage_ledger WHERE attempt_id = ?').get(attemptId));
    },
    async hasUsageRef(sessionId: string, usageRef: string): Promise<boolean> {
      return Boolean(cachedStatement(sqlite, 'SELECT 1 FROM usage_ledger WHERE session_id = ? AND usage_ref = ?').get(sessionId, usageRef));
    },
    async lastCumulativeCost(sessionId: string, excludeAttemptId?: string): Promise<number | undefined> {
      const row = cachedStatement(sqlite, 'SELECT cumulative_cost_usd FROM usage_ledger WHERE session_id = ? AND cumulative_cost_usd IS NOT NULL ORDER BY recorded_at DESC, rowid DESC LIMIT 1')
        .get(sessionId) as { cumulative_cost_usd: number } | undefined;
      if (row) return row.cumulative_cost_usd;
      // 账本上线前就在跑的会话没有记录可比：退回到事件表里此前各轮流式上报的累计成本，避免首轮把历史成本整笔记进来。
      const reported = cachedStatement(sqlite, `SELECT json_extract(data, '$.cost.amount') AS amount FROM events
        WHERE session_id = ? AND type = 'status' AND json_extract(data, '$.state') = 'usage' AND json_extract(data, '$.cost.amount') IS NOT NULL AND attempt_id IS NOT ?
        ORDER BY sequence DESC LIMIT 1`).get(sessionId, excludeAttemptId ?? null) as { amount: number } | undefined;
      return typeof reported?.amount === 'number' ? reported.amount : undefined;
    },
    async listEntries(filter: UsageFilter, taskIds?: string[]): Promise<UsageLedgerEntry[]> {
      const query = where(filter);
      if (taskIds !== undefined) {
        query.sql += `${query.sql ? ' AND ' : 'WHERE '}task_id IN (SELECT value FROM json_each(?))`;
        query.values.push(JSON.stringify([...new Set(taskIds)]));
      }
      const { sql, values } = query;
      const columns = {
        id: 'id', recordedAt: 'recorded_at', appId: 'app_id', chatId: 'chat_id', sessionId: 'session_id', taskId: 'task_id', attemptId: 'attempt_id',
        rootTaskId: 'root_task_id', rootSessionId: 'root_session_id', actorId: 'actor_id', category: 'category', origin: 'origin', agentId: 'agent_id',
        model: 'model', provider: 'provider', modelSource: 'model_source', pricingSource: 'pricing_source', pricingVersion: 'pricing_version',
        pricingMatch: 'pricing_match', unpricedReason: 'unpriced_reason', inputTokens: 'input_tokens', outputTokens: 'output_tokens',
        cacheReadTokens: 'cache_read_tokens', cacheWriteTokens: 'cache_write_tokens', costUsd: 'cost_usd', costEstimated: 'cost_estimated',
        dataStatus: 'data_status', cumulativeCostUsd: 'cumulative_cost_usd', usageRef: 'usage_ref'
      };
      const projection = Object.entries(columns).map(([key, column]) => `${column} AS "${key}"`).join(', ');
      const rows = sqlite.prepare(`SELECT ${projection} FROM usage_ledger ${sql} ORDER BY recorded_at, id`).all(...values) as Array<Record<string, unknown>>;
      return rows.map(row => ({ ...Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)), costEstimated: row.costEstimated === 1 }) as unknown as UsageLedgerEntry);
    },
    async totals(filter: UsageFilter): Promise<UsageTotals> {
      const { sql, values } = where(filter);
      return totalsOf(sqlite.prepare(`SELECT ${aggregates} FROM ${filter.capCounted ? capCountedLedger : 'usage_ledger'} ${sql}`).get(...values) as LedgerRow);
    },
    async summarize(dimension: UsageDimension, filter: UsageFilter): Promise<UsageGroup[]> {
      const { sql, values } = where(filter);
      const keys = groupings[dimension];
      const select = keys.map(([, expression], index) => `${expression} AS g${index}`).join(', ');
      const groupBy = keys.map((_, index) => `g${index}`).join(', ');
      const order = dimension === 'day' ? groupBy : `SUM(cost_usd) DESC, COUNT(*) DESC, ${groupBy}`;
      const rows = sqlite.prepare(`SELECT ${select}, ${aggregates} FROM usage_ledger ${sql} GROUP BY ${groupBy} ORDER BY ${order}`).all(...values) as Array<LedgerRow & Record<string, string | null>>;
      return rows.map(row => {
        const group: Record<string, unknown> = {};
        keys.forEach(([key], index) => { const value = row[`g${index}`]; if (value !== null && value !== undefined) group[key] = value; });
        return { ...group, ...totalsOf(row) } as UsageGroup;
      });
    },
    async listOptions(filter) {
      const { sql, values } = where(filter);
      const distinct = (column: string) => (sqlite.prepare(`SELECT DISTINCT ${column} AS value FROM usage_ledger ${sql}`).all(...values) as Array<{ value: string | null }>).map(row => row.value);
      const known = (values: Array<string | null>) => values.filter((value): value is string => value !== null).sort();
      const models = distinct('model');
      return { models: [...known(models), ...(models.includes(null) ? [null] : [])], agentIds: known(distinct('agent_id')), appIds: known(distinct('app_id')), origins: known(distinct('origin')) };
    },
    async listTasks(filter: UsageFilter, page: { limit: number; offset: number }): Promise<UsageTaskPage> {
      const { sql, values } = where(filter);
      // 子步骤（root_task_id 不为空）并到根任务；根任务自身的行没有 root_task_id。
      const key = 'COALESCE(root_task_id, task_id)';
      const { total } = sqlite.prepare(`SELECT COUNT(DISTINCT ${key}) AS total FROM usage_ledger ${sql}`).get(...values) as { total: number };
      const rows = sqlite.prepare(`SELECT ${key} AS task_id, MAX(COALESCE(root_session_id, session_id)) AS session_id, MAX(app_id) AS app_id, MAX(chat_id) AS chat_id,
        COALESCE(MAX(CASE WHEN root_task_id IS NULL THEN agent_id END), MAX(agent_id)) AS agent_id, COALESCE(MAX(CASE WHEN root_task_id IS NULL THEN origin END), MAX(origin)) AS origin,
        json_group_array(DISTINCT model) AS models, MIN(recorded_at) AS first_recorded_at, MAX(recorded_at) AS last_recorded_at, SUM(CASE WHEN root_task_id IS NOT NULL THEN 1 ELSE 0 END) AS sub_step_entries,
        json_group_array(attempt_id) FILTER (WHERE usage_ref IS NOT NULL) AS usage_attempt_ids, ${aggregates}
        FROM usage_ledger ${sql} GROUP BY ${key} ORDER BY MAX(recorded_at) DESC, ${key} LIMIT ? OFFSET ?`).all(...values, page.limit, page.offset) as Array<LedgerRow & Record<string, any>>;
      // Read the original turn evidence only for ledger entries on this filtered page. Take the first
      // matching event, as a replay cannot replace the reading on an already booked attempt.
      const attemptIds = rows.flatMap(row => JSON.parse(row.usage_attempt_ids) as string[]);
      const splits = new Map<string, UsageTurnModelBreakdown[]>();
      if (attemptIds.length) {
        const readings = cachedStatement(sqlite, `SELECT COALESCE(l.root_task_id, l.task_id) AS rootTaskId, l.attempt_id AS attemptId,
          l.cost_usd AS costUsd, l.cost_estimated AS costEstimated, e.data
          FROM json_each(?) selected JOIN usage_ledger l ON l.attempt_id = selected.value
          JOIN events e ON e.rowid = (SELECT turn.rowid FROM events turn INDEXED BY events_attempt_sequence
            WHERE turn.attempt_id = l.attempt_id AND turn.session_id = l.session_id AND turn.task_id = l.task_id AND turn.type = 'status'
              AND CASE WHEN json_valid(turn.data) THEN json_extract(turn.data, '$.state') = 'turn_usage'
                AND json_extract(turn.data, '$.usageRef') = l.usage_ref END
            ORDER BY turn.sequence LIMIT 1)
          WHERE json_type(e.data, '$.byModel') IS NOT NULL ORDER BY l.recorded_at, l.attempt_id`)
          .all(JSON.stringify(attemptIds)) as Array<{ rootTaskId: string; attemptId: string; costUsd: number | null; costEstimated: number; data: string }>;
        for (const row of readings) {
          const reading = JSON.parse(row.data) as { breakdown?: unknown; byModel?: unknown; partial?: unknown };
          const split = { attemptId: row.attemptId, ...readUsageModelSplit(reading.breakdown, reading.byModel),
            partial: reading.partial === true, costEstimated: row.costEstimated === 1, ...(row.costUsd !== null ? { costUsd: row.costUsd } : {}) };
          const taskSplits = splits.get(row.rootTaskId);
          if (taskSplits) taskSplits.push(split);
          else splits.set(row.rootTaskId, [split]);
        }
      }
      return { total, tasks: rows.map(row => ({
        taskId: row.task_id, sessionId: row.session_id, ...(row.app_id ? { appId: row.app_id } : {}), ...(row.chat_id ? { chatId: row.chat_id } : {}),
        agentId: row.agent_id, origin: row.origin, models: (JSON.parse(row.models) as Array<string | null>).filter((model): model is string => model !== null).sort(),
        firstRecordedAt: row.first_recorded_at, lastRecordedAt: row.last_recorded_at, subStepEntries: row.sub_step_entries ?? 0, ...totalsOf(row),
        ...(splits.has(row.task_id) ? { modelBreakdowns: splits.get(row.task_id) } : {})
      } satisfies UsageTaskRow)) };
    },
    async listCaps(): Promise<UsageCap[]> {
      return (cachedStatement(sqlite, 'SELECT * FROM usage_caps ORDER BY scope, app_id, chat_id, actor_id').all() as CapRow[]).map(capOf);
    },
    async setCap(cap): Promise<UsageCap> {
      const [scope, appId, chatId, actorId] = capKey(cap);
      const row: CapRow = { scope, app_id: appId, chat_id: chatId, actor_id: actorId, monthly_cost_usd: cap.monthlyCostUsd ?? null, monthly_tokens: cap.monthlyTokens ?? null, monthly_tasks: cap.monthlyTasks ?? null, updated_at: new Date().toISOString() };
      cachedStatement(sqlite, `INSERT INTO usage_caps (scope, app_id, chat_id, actor_id, monthly_cost_usd, monthly_tokens, monthly_tasks, updated_at)
        VALUES (@scope, @app_id, @chat_id, @actor_id, @monthly_cost_usd, @monthly_tokens, @monthly_tasks, @updated_at)
        ON CONFLICT(scope, app_id, chat_id, actor_id) DO UPDATE SET monthly_cost_usd = excluded.monthly_cost_usd, monthly_tokens = excluded.monthly_tokens, monthly_tasks = excluded.monthly_tasks, updated_at = excluded.updated_at`)
        .run(row);
      return capOf(row);
    },
    async deleteCap(target): Promise<boolean> {
      return cachedStatement(sqlite, 'DELETE FROM usage_caps WHERE scope = ? AND app_id = ? AND chat_id = ? AND actor_id = ?').run(...capKey(target)).changes === 1;
    },
    async claimTask(claim, limits, now, automaticLimit) {
      const { appId, month, taskId, slot, chatId, actorId } = claim;
      return sqlite.transaction((): Awaited<ReturnType<UsageLedgerRepository['claimTask']>> => {
        // 仍在计次的 slot（重复接收、同一条消息的重试）直接通过；过期的旧占用要重新过一遍上限。
        if (!holdsSlot(appId, month, slot, now)) {
          for (const { scope, limit } of limits) {
            const used = countTasks({ appId, month, ...(scope === 'group' ? { chatId: chatId ?? '' } : {}), ...(scope === 'user' ? { actorId: actorId ?? '' } : {}) }, now);
            if (used >= limit) return { claimed: false, scope, used };
          }
        }
        if (automaticLimit !== undefined && !claimAutomatic(appId, month, taskId, automaticLimit, now)) return { claimed: false, scope: 'automatic' };
        cachedStatement(sqlite, `INSERT OR REPLACE INTO usage_task_admissions (app_id, task_id, slot, month, chat_id, actor_id, admitted_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(appId, taskId, slot, month, chatId ?? '', actorId ?? '', now.toISOString());
        return { claimed: true };
      }).immediate();
    },
    async hasTaskSlot(appId, month, slot, now) { return holdsSlot(appId, month, slot, now); },
    async taskCount(filter, now) { return countTasks(filter, now); },
    async claimAlert(target, month, metric, threshold): Promise<boolean> {
      return cachedStatement(sqlite, 'INSERT OR IGNORE INTO usage_cap_alerts (scope, app_id, chat_id, actor_id, month, metric, threshold, notified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(...capKey(target), month, metric, threshold, new Date().toISOString()).changes === 1;
    },
    async releaseAlert(target, month, metric, threshold): Promise<void> {
      cachedStatement(sqlite, 'DELETE FROM usage_cap_alerts WHERE scope = ? AND app_id = ? AND chat_id = ? AND actor_id = ? AND month = ? AND metric = ? AND threshold = ?').run(...capKey(target), month, metric, threshold);
    }
  };
}
