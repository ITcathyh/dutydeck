import { createWorkspaceApprovalRuleSchema } from './workspace-approval-rules.js';
import { createMatterSchema } from './matters.js';
import { createConfigReadIndexes, larkInteractionTaskIndex, larkPendingAskIndex } from './config-query.js';
import { LARK_INBOX_V48_INDEXES } from './lark-inbox-schema.js';
import { createPluginResultSchema } from './plugin-results-migration.js';
import { createMemoryConsumedTaskSchema, createMemoryJobSchema } from './memory-jobs.js';
import { createWorkItemIndexSchema, refreshWorkItemIndexTriggers } from './work-item-index.js';
import { createScheduleExecutionSchema } from './schedule-execution-migration.js'
import Database from 'better-sqlite3'
import { createTaskExecutionSchema, openTasksIndex } from './task-execution-migration.js'
import { createBotConfigurationSchema } from './bot-configuration-migration.js'
import { createCollaborationDutySchema, createCollaborationSchema } from './collaboration-migration.js'
import { pruneScheduleEntityVersions } from './schedule-foundation.js'
import { createCiWebhookAdmissionSchema, createCiWebhookSchema } from './ci-webhook.js'
import { createConclusionSchema } from './conclusions.js'
import { createTeamMemorySchema } from './team-memory.js'
import { createUsageLedgerSchema, migrateUsageCapMetrics, migrateUsagePricing } from './usage-ledger.js'
import { createSessionInsightSchema } from './session-insight-migration.js'
import { migrateLegacyDutyScenarios } from './scenario-legacy.js'
import { retainedTerminalEvents, statusEvents } from './event-indexes.js'

export interface Migration {
  version: number
  name: string
  compatibleReaderVersion?: number
  /** 只补建可重建的派生结构（索引），重复执行无副作用；旧库补记迁移名时重跑一次，修复分支间版本号错位留下的缺口。 */
  repeatable?: true
  up(db: Database.Database): void
}

function ensureColumn(db: Database.Database, table: string, column: string, definition: string): void {
  const columns = db.pragma(`table_info(${table})`) as Array<{ name: string }>
  if (!columns.some(entry => entry.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`)
}

function tableExistsForMigration(db: Database.Database, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table))
}

export const migrations: Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    up(db) {
      db.exec(`
    CREATE TABLE IF NOT EXISTS agent_configs (id TEXT PRIMARY KEY, json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS machines (id TEXT PRIMARY KEY, name TEXT NOT NULL, metadata TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, machine_id TEXT, name TEXT NOT NULL, cwd TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, state TEXT NOT NULL, cwd TEXT NOT NULL, model TEXT, reasoning_effort TEXT, system_prompt TEXT, permission_mode TEXT DEFAULT 'ask', source TEXT, source_id TEXT, archived_at TEXT, protocol TEXT, run_id TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, sequence INTEGER NOT NULL, type TEXT NOT NULL, timestamp TEXT NOT NULL, data TEXT NOT NULL, raw TEXT);
    CREATE UNIQUE INDEX IF NOT EXISTS events_session_seq ON events(session_id, sequence);
    CREATE TABLE IF NOT EXISTS tool_calls (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS permission_requests (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS errors (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, message TEXT NOT NULL, details TEXT, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS channel_mappings (id TEXT PRIMARY KEY, channel TEXT NOT NULL, external_id TEXT NOT NULL, session_id TEXT NOT NULL, extra TEXT, created_at TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS channel_external ON channel_mappings(channel, external_id);
    CREATE TABLE IF NOT EXISTS configs (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `)
    }
  },
  {
    version: 2,
    name: 'sessions_add_reasoning_effort',
    up(db) { ensureColumn(db, 'sessions', 'reasoning_effort', 'reasoning_effort TEXT') }
  },
  {
    version: 3,
    name: 'sessions_add_system_prompt',
    up(db) { ensureColumn(db, 'sessions', 'system_prompt', 'system_prompt TEXT') }
  },
  {
    version: 4,
    name: 'sessions_add_permission_mode',
    up(db) { ensureColumn(db, 'sessions', 'permission_mode', "permission_mode TEXT DEFAULT 'ask'") }
  },
  {
    version: 5,
    name: 'sessions_add_source',
    up(db) { ensureColumn(db, 'sessions', 'source', 'source TEXT') }
  },
  {
    version: 6,
    name: 'sessions_add_source_id',
    up(db) { ensureColumn(db, 'sessions', 'source_id', 'source_id TEXT') }
  },
  {
    version: 7,
    name: 'sessions_add_archived_at',
    up(db) { ensureColumn(db, 'sessions', 'archived_at', 'archived_at TEXT') }
  },
  {
    version: 8,
    name: 'channel_mappings_add_extra',
    up(db) { ensureColumn(db, 'channel_mappings', 'extra', 'extra TEXT') }
  },
  {
    version: 9,
    name: 'tasks_add_execution_context_and_session_index',
    up(db) {
      ensureColumn(db, 'tasks', 'execution_context', 'execution_context TEXT')
      db.exec('CREATE INDEX IF NOT EXISTS tasks_session_created ON tasks(session_id, created_at)')
    }
  },
  {
    version: 10,
    name: 'sessions_default_permission_to_ask',
    up(db) {
      // SQLite cannot alter a column default in place. Rebuild the table so
      // databases that already applied v4 stop creating full-trust sessions,
      // while keeping every existing session's explicit permission posture.
      // Very early pre-migration databases may lack these nullable v1 fields.
      ensureColumn(db, 'sessions', 'model', 'model TEXT')
      ensureColumn(db, 'sessions', 'protocol', 'protocol TEXT')
      ensureColumn(db, 'sessions', 'error', 'error TEXT')
      db.exec(`
        CREATE TABLE sessions_v10 (
          id TEXT PRIMARY KEY,
          agent_id TEXT NOT NULL,
          state TEXT NOT NULL,
          cwd TEXT NOT NULL,
          model TEXT,
          reasoning_effort TEXT,
          system_prompt TEXT,
          permission_mode TEXT DEFAULT 'ask',
          source TEXT,
          source_id TEXT,
          archived_at TEXT,
          protocol TEXT,
          run_id TEXT NOT NULL,
          error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO sessions_v10 (
          id, agent_id, state, cwd, model, reasoning_effort, system_prompt,
          permission_mode, source, source_id, archived_at, protocol, run_id,
          error, created_at, updated_at
        )
        SELECT
          id, agent_id, state, cwd, model, reasoning_effort, system_prompt,
          permission_mode, source, source_id, archived_at, protocol, run_id,
          error, created_at, updated_at
        FROM sessions;
        DROP TABLE sessions;
        ALTER TABLE sessions_v10 RENAME TO sessions;
      `)
    }
  },
  {
    version: 11,
    name: 'botmux_foundation_safety',
    up(db) {
      // These tables are intentionally additive. Existing Agent, Lark and
      // Session data stays authoritative until a later explicit cutover.
      db.exec(`
        CREATE TABLE secret_refs (
          id TEXT PRIMARY KEY,
          schema_version INTEGER NOT NULL CHECK (schema_version = 1),
          revision INTEGER NOT NULL CHECK (revision >= 1),
          kind TEXT NOT NULL CHECK (kind IN ('lark_app_secret', 'agent_env', 'generic')),
          provider TEXT NOT NULL,
          reference_key TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('configured', 'invalid')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE channel_bots (
          id TEXT PRIMARY KEY,
          schema_version INTEGER NOT NULL CHECK (schema_version = 1),
          revision INTEGER NOT NULL CHECK (revision >= 1),
          channel TEXT NOT NULL CHECK (channel = 'lark'),
          external_app_id TEXT NOT NULL,
          display_name TEXT NOT NULL,
          brand TEXT NOT NULL CHECK (brand IN ('feishu', 'lark')),
          credential_ref TEXT REFERENCES secret_refs(id) ON DELETE RESTRICT,
          state TEXT NOT NULL CHECK (state IN ('staged', 'disabled')),
          desired_listener_state TEXT NOT NULL CHECK (desired_listener_state = 'disabled'),
          full_trust_confirmed INTEGER NOT NULL CHECK (full_trust_confirmed = 0),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(channel, external_app_id)
        );
        CREATE TABLE foundation_entity_versions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          entity_kind TEXT NOT NULL CHECK (entity_kind IN ('secret_ref', 'channel_bot')),
          entity_id TEXT NOT NULL,
          from_revision INTEGER,
          to_revision INTEGER NOT NULL CHECK (to_revision >= 1),
          before_json TEXT,
          after_hash TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(entity_kind, entity_id, to_revision)
        );
        CREATE INDEX foundation_versions_entity ON foundation_entity_versions(entity_kind, entity_id, to_revision DESC);
      `)
    }
  },
  {
    version: 12,
    name: 'group_policy_foundation',
    up(db) {
      // WP1a is control-plane only: all tables are additive and contain no
      // listener, lease, schedule, SecretRef value or runtime dispatch state.
      db.exec(`
        CREATE TABLE channel_bot_policies (
          id TEXT PRIMARY KEY,
          schema_version INTEGER NOT NULL CHECK (schema_version = 1),
          revision INTEGER NOT NULL CHECK (revision >= 1),
          channel_bot_id TEXT NOT NULL REFERENCES channel_bots(id) ON DELETE RESTRICT,
          defaults_json TEXT NOT NULL,
          routing_defaults_json TEXT NOT NULL,
          access_policy_json TEXT NOT NULL,
          group_tools_policy_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(channel_bot_id)
        );
        CREATE TABLE group_bindings (
          id TEXT PRIMARY KEY,
          schema_version INTEGER NOT NULL CHECK (schema_version = 1),
          revision INTEGER NOT NULL CHECK (revision >= 1),
          channel_bot_id TEXT NOT NULL REFERENCES channel_bots(id) ON DELETE RESTRICT,
          external_chat_id TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('staged', 'disabled', 'needs_review', 'archived')),
          oncall INTEGER NOT NULL CHECK (oncall IN (0, 1)),
          agent_override_json TEXT NOT NULL,
          workspace_override_json TEXT NOT NULL,
          model_override_json TEXT NOT NULL,
          reasoning_override_json TEXT NOT NULL,
          role_policy_override_json TEXT NOT NULL,
          routing_override_json TEXT NOT NULL,
          access_override_json TEXT NOT NULL,
          group_tools_override_json TEXT NOT NULL,
          presentation_override_json TEXT NOT NULL,
          review_reasons_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(channel_bot_id, external_chat_id)
        );
        CREATE INDEX group_bindings_bot_state ON group_bindings(channel_bot_id, state);
        CREATE TABLE remote_chat_facts (
          id TEXT PRIMARY KEY,
          schema_version INTEGER NOT NULL CHECK (schema_version = 1),
          revision INTEGER NOT NULL CHECK (revision >= 1),
          channel_bot_id TEXT NOT NULL REFERENCES channel_bots(id) ON DELETE RESTRICT,
          external_chat_id TEXT NOT NULL,
          membership_state TEXT NOT NULL CHECK (membership_state IN ('member', 'not_member', 'inaccessible', 'unknown')),
          chat_type TEXT NOT NULL CHECK (chat_type IN ('group', 'topic_group', 'unknown')),
          display_name TEXT,
          observed_at TEXT NOT NULL,
          last_success_at TEXT,
          error_code TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(channel_bot_id, external_chat_id)
        );
        CREATE INDEX remote_chat_facts_bot ON remote_chat_facts(channel_bot_id, observed_at DESC);
        CREATE TABLE role_assignments (
          id TEXT PRIMARY KEY,
          schema_version INTEGER NOT NULL CHECK (schema_version = 1),
          revision INTEGER NOT NULL CHECK (revision >= 1),
          channel_bot_id TEXT NOT NULL REFERENCES channel_bots(id) ON DELETE RESTRICT,
          group_binding_id TEXT REFERENCES group_bindings(id) ON DELETE RESTRICT,
          scope_key TEXT NOT NULL,
          principal_id TEXT NOT NULL CHECK (principal_id LIKE 'principal_%'),
          role TEXT NOT NULL CHECK (role IN ('can_talk', 'can_operate', 'admin')),
          operate_scope TEXT NOT NULL CHECK (operate_scope IN ('none', 'own_runs', 'group_runs', 'bot_runs')),
          action_gates_json TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('active', 'revoked')),
          expires_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(channel_bot_id, scope_key, principal_id, role)
        );
        CREATE INDEX role_assignments_lookup ON role_assignments(channel_bot_id, group_binding_id, principal_id, role, state, expires_at);
        CREATE TABLE wp1a_entity_versions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          entity_kind TEXT NOT NULL CHECK (entity_kind IN ('channel_bot_policy', 'group_binding', 'remote_chat_fact', 'role_assignment')),
          entity_id TEXT NOT NULL,
          from_revision INTEGER,
          to_revision INTEGER NOT NULL CHECK (to_revision >= 1),
          before_json TEXT,
          after_hash TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(entity_kind, entity_id, to_revision)
        );
        CREATE INDEX wp1a_versions_entity ON wp1a_entity_versions(entity_kind, entity_id, to_revision DESC);
      `)
    }
  },
  {
    version: 13,
    name: 'schedule_single_writer_foundation',
    up(db) {
      // WP-Schedule is a disabled control-plane ledger. No timer, listener,
      // dispatcher or executable workflow consumes these tables.
      db.exec(`
        CREATE TABLE schedule_definitions (
          id TEXT PRIMARY KEY,
          schema_version INTEGER NOT NULL CHECK (schema_version = 1),
          revision INTEGER NOT NULL CHECK (revision >= 1),
          channel_bot_id TEXT NOT NULL REFERENCES channel_bots(id) ON DELETE RESTRICT,
          group_binding_id TEXT REFERENCES group_bindings(id) ON DELETE RESTRICT,
          name TEXT NOT NULL,
          description TEXT,
          trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('at', 'interval', 'cron')),
          at_local_datetime TEXT,
          interval_seconds INTEGER,
          interval_anchor_at TEXT,
          cron_expression TEXT,
          timezone TEXT NOT NULL,
          dst_gap_policy TEXT NOT NULL CHECK (dst_gap_policy IN ('skip', 'shift_forward')),
          dst_overlap_policy TEXT NOT NULL CHECK (dst_overlap_policy IN ('first', 'second')),
          delivery_mode TEXT NOT NULL CHECK (delivery_mode IN ('chat', 'thread')),
          chat_ref TEXT NOT NULL,
          root_message_ref TEXT,
          continuation_policy TEXT NOT NULL CHECK (continuation_policy IN ('same_thread', 'new_topic', 'chat_root')),
          cwd_ref TEXT,
          payload_ref TEXT NOT NULL,
          identity_ref TEXT,
          secret_ref TEXT REFERENCES secret_refs(id) ON DELETE RESTRICT,
          source_ownership TEXT NOT NULL CHECK (source_ownership IN ('dutydeck', 'botmux')),
          source_namespace TEXT NOT NULL,
          source_schedule_ref TEXT,
          source_enabled INTEGER NOT NULL CHECK (source_enabled IN (0, 1)),
          state TEXT NOT NULL CHECK (state IN ('staged', 'disabled')),
          desired_executor_state TEXT NOT NULL CHECK (desired_executor_state = 'disabled'),
          current_generation INTEGER NOT NULL CHECK (current_generation >= 1),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          CHECK (
            (trigger_kind = 'at' AND at_local_datetime IS NOT NULL AND interval_seconds IS NULL AND interval_anchor_at IS NULL AND cron_expression IS NULL) OR
            (trigger_kind = 'interval' AND at_local_datetime IS NULL AND interval_seconds >= 60 AND interval_anchor_at IS NOT NULL AND cron_expression IS NULL) OR
            (trigger_kind = 'cron' AND at_local_datetime IS NULL AND interval_seconds IS NULL AND interval_anchor_at IS NULL AND cron_expression IS NOT NULL)
          )
        );
        CREATE UNIQUE INDEX schedule_definitions_source ON schedule_definitions(source_namespace, source_schedule_ref) WHERE source_schedule_ref IS NOT NULL;
        CREATE INDEX schedule_definitions_bot_state ON schedule_definitions(channel_bot_id, state, updated_at DESC);

        CREATE TABLE schedule_generations (
          id TEXT PRIMARY KEY,
          schema_version INTEGER NOT NULL CHECK (schema_version = 1),
          schedule_definition_id TEXT NOT NULL REFERENCES schedule_definitions(id) ON DELETE RESTRICT,
          generation INTEGER NOT NULL CHECK (generation >= 1),
          definition_revision INTEGER NOT NULL CHECK (definition_revision >= 1),
          definition_hash TEXT NOT NULL CHECK (length(definition_hash) = 64),
          timezone TEXT NOT NULL,
          identity_ref TEXT,
          secret_ref TEXT REFERENCES secret_refs(id) ON DELETE RESTRICT,
          state TEXT NOT NULL CHECK (state = 'staged_disabled'),
          created_at TEXT NOT NULL,
          UNIQUE(schedule_definition_id, generation)
        );

        CREATE TABLE schedule_occurrences (
          id TEXT PRIMARY KEY,
          schema_version INTEGER NOT NULL CHECK (schema_version = 1),
          revision INTEGER NOT NULL CHECK (revision >= 1),
          schedule_definition_id TEXT NOT NULL REFERENCES schedule_definitions(id) ON DELETE RESTRICT,
          schedule_generation_id TEXT NOT NULL REFERENCES schedule_generations(id) ON DELETE RESTRICT,
          generation INTEGER NOT NULL CHECK (generation >= 1),
          scheduled_for_utc TEXT NOT NULL,
          idempotency_key TEXT NOT NULL UNIQUE,
          state TEXT NOT NULL CHECK (state IN ('planned', 'source_owned_pending', 'settled', 'suppressed')),
          intent_kind TEXT NOT NULL CHECK (intent_kind = 'task_run_snapshot'),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(schedule_definition_id, generation, scheduled_for_utc)
        );
        CREATE INDEX schedule_occurrences_definition_time ON schedule_occurrences(schedule_definition_id, scheduled_for_utc DESC);

        CREATE TABLE schedule_watermarks (
          schedule_definition_id TEXT PRIMARY KEY REFERENCES schedule_definitions(id) ON DELETE RESTRICT,
          schema_version INTEGER NOT NULL CHECK (schema_version = 1),
          revision INTEGER NOT NULL CHECK (revision >= 1),
          last_planned_occurrence_key TEXT,
          last_claimed_occurrence_key TEXT,
          last_started_occurrence_key TEXT,
          last_settled_occurrence_key TEXT,
          next_due_at TEXT,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE schedule_leases (
          id TEXT PRIMARY KEY,
          schema_version INTEGER NOT NULL CHECK (schema_version = 1),
          revision INTEGER NOT NULL CHECK (revision >= 1),
          lease_key TEXT NOT NULL UNIQUE,
          generation INTEGER NOT NULL CHECK (generation >= 0),
          holder_id TEXT,
          holder_identity_ref TEXT,
          secret_ref TEXT REFERENCES secret_refs(id) ON DELETE RESTRICT,
          state TEXT NOT NULL CHECK (state IN ('held', 'fenced', 'released')),
          schedule_set_hash TEXT NOT NULL CHECK (length(schedule_set_hash) = 64),
          fence_token INTEGER NOT NULL CHECK (fence_token >= 0),
          renewed_at TEXT,
          expires_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          CHECK (state != 'held' OR (holder_id IS NOT NULL AND holder_identity_ref IS NOT NULL AND secret_ref IS NOT NULL AND renewed_at IS NOT NULL AND expires_at IS NOT NULL))
        );

        CREATE TABLE archived_integrations (
          id TEXT PRIMARY KEY,
          schema_version INTEGER NOT NULL CHECK (schema_version = 1),
          revision INTEGER NOT NULL CHECK (revision >= 1),
          channel_bot_id TEXT NOT NULL REFERENCES channel_bots(id) ON DELETE RESTRICT,
          kind TEXT NOT NULL CHECK (kind = 'hammer'),
          source_system TEXT NOT NULL CHECK (source_system = 'botmux'),
          source_enabled INTEGER NOT NULL CHECK (source_enabled IN (0, 1)),
          hammer_mode TEXT NOT NULL CHECK (hammer_mode IN ('full', 'lite', 'unknown')),
          enforce_gates INTEGER NOT NULL CHECK (enforce_gates IN (0, 1)),
          skills_injection TEXT NOT NULL CHECK (skills_injection IN ('prompt', 'runtime', 'none', 'unknown')),
          state TEXT NOT NULL CHECK (state = 'archived'),
          executor_state TEXT NOT NULL CHECK (executor_state = 'unavailable'),
          blocker_code TEXT NOT NULL CHECK (blocker_code = 'hammer_executor_unavailable'),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(channel_bot_id, kind)
        );

        CREATE TABLE schedule_entity_versions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          entity_kind TEXT NOT NULL CHECK (entity_kind IN ('schedule_definition', 'schedule_lease', 'archived_integration')),
          entity_id TEXT NOT NULL,
          from_revision INTEGER,
          to_revision INTEGER NOT NULL CHECK (to_revision >= 1),
          before_json TEXT,
          after_hash TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(entity_kind, entity_id, to_revision)
        );
        CREATE INDEX schedule_versions_entity ON schedule_entity_versions(entity_kind, entity_id, to_revision DESC);
      `)
    }
  },
  {
    version: 14,
    name: 'remote_identity_fact_fencing',
    up(db) {
      // Remote verification facts are a short-lived, fail-closed cache. The
      // migration deliberately expires every v12 RemoteChatFact because those
      // rows predate credential and identity version binding.
      db.exec(`
        CREATE TABLE remote_identity_facts (
          id TEXT PRIMARY KEY,
          schema_version INTEGER NOT NULL CHECK (schema_version = 1),
          revision INTEGER NOT NULL CHECK (revision >= 1),
          channel_bot_id TEXT NOT NULL REFERENCES channel_bots(id) ON DELETE RESTRICT,
          credential_ref_id TEXT NOT NULL REFERENCES secret_refs(id) ON DELETE RESTRICT,
          credential_revision INTEGER NOT NULL CHECK (credential_revision >= 1),
          credential_fingerprint TEXT NOT NULL CHECK (length(credential_fingerprint) = 64 AND credential_fingerprint NOT GLOB '*[^0-9a-f]*'),
          app_fingerprint TEXT NOT NULL CHECK (length(app_fingerprint) = 64 AND app_fingerprint NOT GLOB '*[^0-9a-f]*'),
          bot_identity_ref TEXT NOT NULL CHECK (bot_identity_ref LIKE 'remote_bot_%'),
          tenant_ref TEXT CHECK (tenant_ref IS NULL OR tenant_ref LIKE 'remote_tenant_%'),
          app_id_match INTEGER NOT NULL CHECK (app_id_match IN (0, 1)),
          checked_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          error_code TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(channel_bot_id)
        );
        CREATE INDEX remote_identity_facts_expiry ON remote_identity_facts(channel_bot_id, expires_at);

        ALTER TABLE remote_chat_facts ADD COLUMN credential_ref_id TEXT REFERENCES secret_refs(id) ON DELETE RESTRICT;
        ALTER TABLE remote_chat_facts ADD COLUMN credential_revision INTEGER;
        ALTER TABLE remote_chat_facts ADD COLUMN credential_fingerprint TEXT CHECK (credential_fingerprint IS NULL OR (length(credential_fingerprint) = 64 AND credential_fingerprint NOT GLOB '*[^0-9a-f]*'));
        ALTER TABLE remote_chat_facts ADD COLUMN identity_fact_id TEXT REFERENCES remote_identity_facts(id) ON DELETE RESTRICT;
        ALTER TABLE remote_chat_facts ADD COLUMN identity_revision INTEGER;
        ALTER TABLE remote_chat_facts ADD COLUMN expires_at TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z';
        ALTER TABLE remote_chat_facts ADD COLUMN invalidated_at TEXT;
        CREATE INDEX remote_chat_facts_current ON remote_chat_facts(channel_bot_id, external_chat_id, expires_at);
        CREATE INDEX remote_chat_facts_identity ON remote_chat_facts(identity_fact_id, identity_revision);
        CREATE INDEX remote_chat_facts_credential ON remote_chat_facts(credential_ref_id, credential_revision);
      `)
    }
  },
  {
    version: 15,
    name: 'schedule_source_ownership_rebrand',
    up(db) {
      // v13 把品牌名写进了 CHECK 约束（source_ownership IN ('dockmux', 'botmux')）。
      // 改名后新代码只会写 'dutydeck'，老库的约束会让每一次 Schedule 写入直接 SQLITE_CONSTRAINT_CHECK，
      // 已有行也会在读取时被 zod 判为非法枚举值。SQLite 不能 ALTER 掉 CHECK，只能重建表。
      const existing = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'schedule_definitions'")
        .get() as { sql?: string } | undefined
      // 新装的库由改名后的 v13 直接建出正确约束，这里无事可做。
      if (!existing?.sql?.includes("'dockmux'")) return

      const rebuilt = existing.sql
        .replace("'dockmux'", "'dutydeck'")
        .replace('CREATE TABLE schedule_definitions', 'CREATE TABLE schedule_definitions_rebrand')
      const columns = (db.pragma('table_info(schedule_definitions)') as Array<{ name: string }>).map(entry => entry.name)
      // 老行的值是 'dockmux'，必须在搬运途中改写：直接 UPDATE 会撞上老表自己的约束。
      const selected = columns
        .map(name => (name === 'source_ownership'
          ? "CASE source_ownership WHEN 'dockmux' THEN 'dutydeck' ELSE source_ownership END"
          : `"${name}"`))
        .join(', ')
      const target = columns.map(name => `"${name}"`).join(', ')

      // The migration transaction disables FK enforcement before BEGIN and
      // verifies all references before COMMIT; deferring DROP's checks is insufficient.
      db.exec(rebuilt)
      db.exec(`INSERT INTO schedule_definitions_rebrand (${target}) SELECT ${selected} FROM schedule_definitions`)
      db.exec('DROP TABLE schedule_definitions')
      db.exec('ALTER TABLE schedule_definitions_rebrand RENAME TO schedule_definitions')
      db.exec(`
        CREATE UNIQUE INDEX schedule_definitions_source ON schedule_definitions(source_namespace, source_schedule_ref) WHERE source_schedule_ref IS NOT NULL;
        CREATE INDEX schedule_definitions_bot_state ON schedule_definitions(channel_bot_id, state, updated_at DESC);
      `)
    }
  },
  {
    version: 16,
    name: 'tasks_add_interrupted_by_actor',
    up(db) {
      // 中断操作者（飞书点按人 open_id）与任务发起人 executionContext.actorId 语义不同，单列承接。
      // 测试夹具可能手工标记早期迁移已应用却没真建 tasks 表；真实升级路径里 v1 已建表。
      const tasksExists = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")
        .get();
      if (tasksExists) ensureColumn(db, 'tasks', 'interrupted_by_actor', 'interrupted_by_actor TEXT')
    }
  },
  {
    version: 17,
    name: 'tasks_add_queue_position',
    up(db) {
      // 队列内部稳定排序字段。对现有 status='queued' 且 NULL 位置的任务按每 session created_at、rowid
      // 稳定顺序赋 1..N；不改变 created_at/updated_at/status/execution_context 等其他字段。
      const tasksExists = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")
        .get();
      if (!tasksExists) return;

      ensureColumn(db, 'tasks', 'queue_position', 'queue_position INTEGER');

      const queuedWithoutPos = db.prepare(`
        SELECT id, session_id
        FROM tasks
        WHERE status = 'queued' AND queue_position IS NULL
        ORDER BY session_id ASC, created_at ASC, rowid ASC
      `).all() as Array<{ id: string; session_id: string }>;

      if (queuedWithoutPos.length > 0) {
        const updateStmt = db.prepare('UPDATE tasks SET queue_position = ? WHERE id = ?');
        let currentSession = '';
        let pos = 0;
        for (const row of queuedWithoutPos) {
          if (row.session_id !== currentSession) {
            currentSession = row.session_id;
            pos = 1;
          } else {
            pos += 1;
          }
          updateStmt.run(pos, row.id);
        }
      }
    }
  },
  { version: 18, name: 'task_execution_schema_only', up: createTaskExecutionSchema },
  { version: 19, name: 'bot_configuration_storage_base', up: createBotConfigurationSchema },
  { version: 20, name: 'collaboration_foundation', up: createCollaborationSchema },
  { version: 21, name: 'collaboration_schedule_execution', up: createScheduleExecutionSchema },
  // collaboration_settings 建表在 v20，这里单独加列，让已按旧 v20 建好的库也能升级。
  // 默认 60：判定远比主动发言频繁，约等于每分钟一次的持续上限。
  { version: 22, name: 'collaboration_decision_budget', up(db) { ensureColumn(db, 'collaboration_settings', 'max_decisions_per_hour', 'max_decisions_per_hour INTEGER NOT NULL DEFAULT 60 CHECK (max_decisions_per_hour >= 0 AND max_decisions_per_hour <= 500)') } },
  // 呈现设置从 Bot 级下沉到群级：presentationOverride 由 `{"mode":"inherit"}` 改成逐字段结构，
  // Bot 级 presentation 增加两档静默形态。两列都是既有的 JSON 列，只改内容不改表结构，
  // 但已经建好的旧库里存的还是旧形态，读出来会被 schema 拒掉，所以在这里就地改写。
  { version: 23, name: 'group_presentation_override_fields', up: migratePresentationOverrides },
  { version: 24, name: 'collaboration_participation_inheritance', up(db) { ensureColumn(db, 'collaboration_settings', 'participation_inherited', 'participation_inherited INTEGER NOT NULL DEFAULT 0 CHECK (participation_inherited IN (0, 1))') } },
  {
    // 旧版本每个 tick 的租约续租都写一行 schedule_entity_versions（线上 5 天 40 万行）。
    // 续租不再写版本；这里把历史版本按实体收敛到保留窗口，租约实体只留下真正的持有者变更。
    version: 25,
    name: 'schedule_entity_versions_retention',
    up(db) {
      if (tableExistsForMigration(db, 'schedule_entity_versions')) pruneScheduleEntityVersions(db)
    }
  },
  // CI webhook 的 event-id 去重和任务绑定是短期记录：单独建表，过期或任务结束即删，不写进只增不删的 configs。
  { version: 26, name: 'ci_webhook_short_lived_records', up: createCiWebhookSchema },
  { version: 27, name: 'usage_ledger', up: createUsageLedgerSchema },
  { version: 28, name: 'execution_history_indexes', up(db) {
    db.exec('CREATE INDEX task_attempts_session_state ON task_attempts(session_id,state,task_id); CREATE INDEX task_attempts_session_order ON task_attempts(session_id,number,id)');
  } },
  { version: 29, name: 'usage_pricing_and_background_budget', up: migrateUsagePricing },
  { version: 30, name: 'reconcile_execution_history_indexes', up(db) {
    // v28 also existed on the P1 branch with only the history index. Repair both lineages.
    db.exec('CREATE INDEX IF NOT EXISTS task_attempts_session_state ON task_attempts(session_id,state,task_id); CREATE INDEX IF NOT EXISTS task_attempts_session_order ON task_attempts(session_id,number,id)');
    const legacy = (db.pragma('index_list(task_attempts)') as Array<{ name: string; unique: number; partial: number }>).find(index => index.name === 'task_attempt_session_history');
    if (legacy && !legacy.unique && !legacy.partial) {
      const columns = (db.pragma('index_info(task_attempt_session_history)') as Array<{ name: string }>).map(column => column.name);
      if (columns.join(',') === 'session_id,number,id') db.exec('DROP INDEX task_attempt_session_history');
    }
  } },
  { version: 31, name: 'pin_primary_terminal_backend', up(db) { db.exec("ALTER TABLE sessions ADD COLUMN terminal_backend TEXT CHECK (terminal_backend IN ('tmux','herdr'))"); } },
  { version: 32, name: 'persist_steering_delivery', up(db) { db.exec(`
    CREATE TABLE task_steering_operations (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), run_id TEXT NOT NULL,
      task_id TEXT NOT NULL REFERENCES tasks(id), state TEXT NOT NULL CHECK(state IN ('pending','unknown','delivered','not_delivered','abandoned')),
      revision INTEGER NOT NULL, json TEXT NOT NULL CHECK(json_valid(json))
    );
    CREATE INDEX task_steering_session_state ON task_steering_operations(session_id,state);
    CREATE INDEX task_steering_task ON task_steering_operations(task_id);
  `); } },
  { version: 33, name: 'memory_jobs', up: createMemoryJobSchema },
  { version: 34, name: 'session_insight_cache', up: createSessionInsightSchema },
  // 参与强度新增「积极」档（participation = 'eager'）。v20 把三种取值写进了 CHECK，SQLite 改不了约束，只能重建表。
  { version: 35, name: 'collaboration_participation_eager', up: allowEagerParticipation },
  // 告警初筛订阅和接话人单独建表：不改 collaboration_settings，改分工也不会让进行中的参与判定因设置版本变化作废。
  { version: 36, name: 'collaboration_duties', up: createCollaborationDutySchema },
  { version: 37, name: 'background_scheduling_indexes', up(db) {
    createWorkItemIndexSchema(db);
    db.exec(`CREATE INDEX collaboration_actions_delivery_window ON collaboration_actions(app_id,chat_id,created_at,id)
      WHERE kind IN ('participation.reply','schedule_delivery') AND status IN ('intent','sending','unknown','succeeded')`);
  } },
  {
    // 告警初筛搬进内置场景包 alarm：群分工改成按场景包存绑定（scenarios_json）。
    // v20/v36 共用的历史建表语句不变，新库旧库都只在这里加一次列。
    // 同一事务里把 alarm_json 按旧订阅格式校验后转成 scenarios_json.alarm 并清空 alarm_json；
    // 转不了的行原样保留、写一行日志，读取时由 scenario-legacy.ts 兜底。
    version: 38,
    name: 'collaboration_scenarios',
    up: addCollaborationScenarios
  },
  { version: 39, name: 'memory_consumed_tasks', up: createMemoryConsumedTaskSchema },
  { version: 40, name: 'plugin_results', up: createPluginResultSchema },
  { version: 41, name: 'summary_and_usage_read_indexes', up(db) {
    if (tableExistsForMigration(db, 'sessions')) db.exec('CREATE INDEX sessions_created_id ON sessions(created_at,id)');
    if (tableExistsForMigration(db, 'events')) db.exec(`CREATE INDEX events_session_status ON events(session_id,sequence)
      WHERE type='status'`);
  } },
  { version: 42, name: 'automation_and_relay_read_indexes', up: createConfigReadIndexes },
  { version: 43, name: 'permission_receipt_read_index', up(db) {
    if (!tableExistsForMigration(db, 'events')) return;
    // Older event rows have no JSON validity constraint; keep upgrades additive.
    db.exec(`CREATE INDEX events_permission_request ON events(session_id,task_id,
      CASE WHEN json_valid(data) THEN json_extract(data,'$.id') END,sequence)
      WHERE type='permission_request'`);
  } },
  { version: 44, name: 'matters', up: createMatterSchema },
  // 计划修订把删除的步骤移到 retiredSteps；索引触发器同时投影其子会话归属，旧记录不改写。
  { version: 45, name: 'work_item_retired_step_sessions', up(db) { if (tableExistsForMigration(db, 'work_item_index')) refreshWorkItemIndexTriggers(db) } },
  // 审批卡「本工作区允许此类命令」持久化的命令规则；纯新增表，不改写已有数据。
  { version: 46, name: 'workspace_approval_rules', up: createWorkspaceApprovalRuleSchema },
  // 历史大纲按轮次区间扫描时只读索引、不回表；event-history.ts 用 INDEXED BY 引用它，不能删除或改名。
  { version: 47, name: 'history_outline_index', repeatable: true, up(db) {
    if (tableExistsForMigration(db, 'events')) db.exec('CREATE INDEX IF NOT EXISTS events_session_seq_type ON events(session_id,sequence,type,timestamp)');
  } },
  // 飞书入站记录的读取与保留期清理走索引；只建索引，不改写已有记录。
  { version: 48, name: 'lark_inbox_indexes', repeatable: true, up(db) {
    if (!tableExistsForMigration(db, 'configs')) return;
    for (const statement of LARK_INBOX_V48_INDEXES) db.exec(statement);
  } },
  // 历史大纲按用户消息切轮次：只索引用户消息，并带上切轮次和跳转标签要用的字段，长会话不必逐条解析事件 JSON。
  // 表达式须与 event-history.ts 的查询逐字一致；旧行不改写，坏 JSON 的行不进索引。
  { version: 49, name: 'history_user_text_index', repeatable: true, up(db) {
    if (!tableExistsForMigration(db, 'events')) return;
    db.exec(`CREATE INDEX IF NOT EXISTS events_user_text ON events(session_id,sequence,json_type(data,'$.steering') IS NULL,
      COALESCE(task_id,json_extract(data,'$.taskId')),attempt_id,substr(json_extract(data,'$.text'),1,40),id)
      WHERE type='text' AND json_valid(data) AND json_extract(data,'$.role')='user'`);
  } },
  { version: 50, name: 'ci_webhook_durable_admission', up: createCiWebhookAdmissionSchema },
  // 接话人卸任后仍要保留事件水位；只加可空列，已有分工与修订不变。
  { version: 51, name: 'collaboration_responder_watermark', up(db) {
    if (tableExistsForMigration(db, 'collaboration_duties')) ensureColumn(db, 'collaboration_duties', 'responder_watermark_json', 'responder_watermark_json TEXT CHECK (responder_watermark_json IS NULL OR json_valid(responder_watermark_json))');
  } },
  { version: 52, name: 'compatible_reader_version', up(db) {
    ensureColumn(db, 'schema_migrations', 'compatible_reader_version', 'compatible_reader_version INTEGER')
    db.exec('UPDATE schema_migrations SET compatible_reader_version = version WHERE compatible_reader_version IS NULL')
  } },
  { version: 53, name: 'history_terminal_event_index', compatibleReaderVersion: 52, up(db) {
    if (tableExistsForMigration(db, 'events')) db.exec(`CREATE INDEX events_session_terminal ON events(session_id,sequence,task_id,attempt_id,type)
      WHERE type IN ('error','completed')`);
  } },
  { version: 54, name: 'bounded_event_status_and_retention_indexes', compatibleReaderVersion: 52, up(db) {
    if (!tableExistsForMigration(db, 'events')) return;
    db.exec(`CREATE INDEX ${statusEvents.name} ON events(session_id,${statusEvents.category},sequence) WHERE ${statusEvents.where}`);
    db.exec(`CREATE INDEX ${retainedTerminalEvents.name} ON events(type) WHERE ${retainedTerminalEvents.where}`);
  } },
  { version: 55, name: 'lark_interaction_read_indexes', compatibleReaderVersion: 52, up(db) {
    if (!tableExistsForMigration(db, 'configs')) return;
    db.exec(`CREATE INDEX ${larkInteractionTaskIndex.name} ON configs(${larkInteractionTaskIndex.field}) WHERE ${larkInteractionTaskIndex.where}`);
    db.exec(`CREATE INDEX ${larkPendingAskIndex.name} ON configs(key) WHERE ${larkPendingAskIndex.where}`);
  } },
  { version: 56, name: 'open_tasks_index', compatibleReaderVersion: 52, up(db) {
    if (!tableExistsForMigration(db, 'tasks')) return;
    db.exec(`CREATE INDEX ${openTasksIndex.name} ON tasks(status,session_id,created_at) WHERE ${openTasksIndex.where}`);
  } },
  // 用量上限增加 token、任务次数与个人范围。旧代码读不了只设次数或 token 的行，不能声明兼容旧读者。
  { version: 57, name: 'usage_cap_metrics', up: migrateUsageCapMetrics },
  // 只新增旧代码不读写的表；旧代码写映射、删任务或会话时由触发器登记和清理，换回新代码后补上。
  { version: 58, name: 'lark_conclusions', compatibleReaderVersion: 57, up: createConclusionSchema },
  { version: 59, name: 'team_memory', compatibleReaderVersion: 58, up: createTeamMemorySchema },
  { version: 60, name: 'channel_mappings_by_session', compatibleReaderVersion: 59, up(db) {
    // Only session-constrained queries can use this index. Channel-only reads rely on their existing order for ties.
    if (tableExistsForMigration(db, 'channel_mappings')) db.exec(`CREATE INDEX channel_mappings_session_channel_external
      ON channel_mappings(session_id,channel,external_id) WHERE session_id IS NOT NULL`);
  } }
]

export const latestSchemaVersion = migrations.at(-1)!.version

/** v38：collaboration_duties 加 scenarios_json 列，把旧的 alarm_json 转进去。 */
export function addCollaborationScenarios(db: Database.Database): void {
  db.exec('ALTER TABLE collaboration_duties ADD COLUMN scenarios_json TEXT CHECK (scenarios_json IS NULL OR json_valid(scenarios_json))')
  migrateLegacyDutyScenarios(db)
}

/** 让 collaboration_settings 接受 'eager'；已经接受（或表不存在）时什么都不做。 */
export function allowEagerParticipation(db: Database.Database): void {
  const existing = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'collaboration_settings'").get() as { sql?: string } | undefined
  if (!existing?.sql || existing.sql.includes("'eager'")) return
  const constraint = "participation IN ('off', 'observe', 'selective')"
  if (!existing.sql.includes(constraint)) throw new Error('COLLABORATION_SETTINGS_SCHEMA_UNKNOWN')
  const rebuilt = existing.sql
    .replace(constraint, "participation IN ('off', 'observe', 'selective', 'eager')")
    .replace(/CREATE TABLE (IF NOT EXISTS )?"?collaboration_settings"?/, 'CREATE TABLE collaboration_settings_eager')
  const columns = (db.pragma('table_info(collaboration_settings)') as Array<{ name: string }>).map(entry => `"${entry.name}"`).join(', ')
  db.exec(rebuilt)
  db.exec(`INSERT INTO collaboration_settings_eager (${columns}) SELECT ${columns} FROM collaboration_settings`)
  db.exec('DROP TABLE collaboration_settings')
  db.exec('ALTER TABLE collaboration_settings_eager RENAME TO collaboration_settings')
}

const INHERIT_PRESENTATION_OVERRIDE = {
  structuredAskCards: { mode: 'inherit' },
  groupCardMention: { mode: 'inherit' },
  pushIntervalMs: { mode: 'inherit' },
  traceLimit: { mode: 'inherit' },
  hideTraceOnComplete: { mode: 'inherit' },
  completionReactionOnly: { mode: 'inherit' },
  silentProgress: { mode: 'inherit' }
}

function migratePresentationOverrides(db: Database.Database): void {
  const tableExists = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))

  if (tableExists('group_bindings')) {
    const rows = db.prepare('SELECT id, presentation_override_json FROM group_bindings').all() as Array<{ id: string; presentation_override_json: string }>
    const update = db.prepare('UPDATE group_bindings SET presentation_override_json = ? WHERE id = ?')
    for (const row of rows) {
      let current: unknown
      try { current = JSON.parse(row.presentation_override_json) } catch { current = undefined }
      // 已经是逐字段结构（七项齐全）就不动；旧的 inherit-only 形态和任何别的内容都重写成全继承。
      const keys = current && typeof current === 'object' && !Array.isArray(current) ? current as Record<string, unknown> : undefined
      if (keys && Object.keys(INHERIT_PRESENTATION_OVERRIDE).every(key => key in keys)) continue
      update.run(JSON.stringify(INHERIT_PRESENTATION_OVERRIDE), row.id)
    }
  }

  if (!tableExists('channel_bot_policies')) return
  const policies = db.prepare('SELECT id, presentation_json FROM channel_bot_policies WHERE presentation_json IS NOT NULL').all() as Array<{ id: string; presentation_json: string }>
  const updatePolicy = db.prepare('UPDATE channel_bot_policies SET presentation_json = ? WHERE id = ?')
  for (const policy of policies) {
    let current: Record<string, unknown>
    try { current = JSON.parse(policy.presentation_json) as Record<string, unknown> } catch { continue }
    if (!current || typeof current !== 'object' || Array.isArray(current)) continue
    if ('completionReactionOnly' in current && 'silentProgress' in current) continue
    // 两档都默认关闭：升级不改变任何现存 Bot 的说话量。
    updatePolicy.run(JSON.stringify({ completionReactionOnly: false, silentProgress: false, ...current }), policy.id)
  }
}

/** Own the outer transaction required by SQLite's table-rebuild procedure. */
export function withMigrationTransaction(db: Database.Database, work: () => void): void {
  if (db.inTransaction) throw new Error('DATABASE_MIGRATION_REQUIRES_OUTER_TRANSACTION')
  const foreignKeys = db.pragma('foreign_keys', { simple: true }) as number
  let failed = false
  let failure: unknown
  try {
    db.pragma('foreign_keys = OFF')
    if (db.pragma('foreign_keys', { simple: true }) !== 0) throw new Error('DATABASE_MIGRATION_FOREIGN_KEYS_NOT_DISABLED')
    db.transaction(() => {
      work()
      const violations = db.pragma('foreign_key_check') as unknown[]
      if (violations.length) throw new Error(`DATABASE_MIGRATION_FOREIGN_KEY_CHECK_FAILED: ${JSON.stringify(violations)}`)
    }).immediate()
  } catch (error) {
    failed = true
    failure = error
    throw error
  } finally {
    try {
      db.pragma(`foreign_keys = ${foreignKeys}`)
      if (db.pragma('foreign_keys', { simple: true }) !== foreignKeys) throw new Error('DATABASE_MIGRATION_FOREIGN_KEYS_NOT_RESTORED')
    } catch (restoreError) {
      const errors = failed ? [failure, restoreError] : [restoreError]
      try { if (db.open) db.close() } catch (closeError) { errors.push(closeError) }
      throw new AggregateError(errors, 'Database migration foreign key restoration failed')
    }
  }
}

export function runMigrations(db: Database.Database): void {
  if (!db.inTransaction) {
    withMigrationTransaction(db, () => runMigrations(db))
    return
  }
  if (db.pragma('foreign_keys', { simple: true }) !== 0) throw new Error('DATABASE_MIGRATION_REQUIRES_FOREIGN_KEYS_DISABLED')
  if (process.env[FRESH_SCHEMA_TEMPLATE_ENV] === '1' && applyFreshSchemaTemplate(db)) return
  applyMigrations(db)
}

function applyMigrations(db: Database.Database): void {
  if (tableExistsForMigration(db, 'schema_migrations') && !needsMigration(db)) return
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL, name TEXT)')
  ensureColumn(db, 'schema_migrations', 'name', 'name TEXT')
  const recorded = recordedMigrations(db)
  const recordApplied = db.prepare('INSERT INTO schema_migrations (version, applied_at, name) VALUES (?, ?, ?)')
  const recordName = db.prepare('UPDATE schema_migrations SET name = ? WHERE version = ? AND name IS NULL')
  for (const migration of migrations) {
    if (recorded.has(migration.version)) {
      if (recorded.get(migration.version) !== null) continue
      db.transaction(() => {
        if (migration.repeatable) migration.up(db)
        recordName.run(migration.name, migration.version)
      })()
      continue
    }
    db.transaction(() => {
      migration.up(db)
      const columns = db.pragma('table_info(schema_migrations)') as Array<{ name: string }>
      if (columns.some(column => column.name === 'compatible_reader_version')) {
        db.prepare('INSERT INTO schema_migrations (version, applied_at, name, compatible_reader_version) VALUES (?, ?, ?, ?)')
          .run(migration.version, new Date().toISOString(), migration.name, migration.compatibleReaderVersion ?? migration.version)
      } else {
        recordApplied.run(migration.version, new Date().toISOString(), migration.name)
      }
    })()
  }
}

/**
 * 测试专用：设置后，空库不再逐个重放迁移，而是复制本进程第一次真实迁移出的最终结构与种子行。
 * 全量测试新建几千个库，逐个重放迁移让内存库约 50ms、文件库约 85ms 一次，复制后约 9ms / 38ms；
 * fresh-schema-template.test.ts 校验模板与真实迁移逐项一致。生产进程不设置这个变量。
 */
export const FRESH_SCHEMA_TEMPLATE_ENV = 'DUTYDECK_TEST_FRESH_SCHEMA_TEMPLATE'

interface FreshSchemaTemplate { tables: string[]; statements: string[]; rows: Array<{ table: string; columns: string[]; values: unknown[][] }> }
let freshSchemaTemplate: FreshSchemaTemplate | undefined

/** 迁移在这个连接上的最终结果：建表语句、迁移写入的行，以及视图、索引、触发器（各按创建顺序）。 */
export function captureSchema(db: Database.Database): FreshSchemaTemplate {
  // 全文索引（虚拟表）自带的影子表由建表语句一起建出来，不单独复制；迁移不往全文索引里写初始内容。
  const kinds = new Map((db.pragma('table_list') as Array<{ schema: string; name: string; type: string }>).filter(item => item.schema === 'main').map(item => [item.name, item.type]))
  const objects = (db.prepare(`SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*'
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'view' THEN 1 WHEN 'index' THEN 2 ELSE 3 END, rowid`).all() as Array<{ type: string; name: string; sql: string }>).filter(object => kinds.get(object.name) !== 'shadow')
  const tables = [...objects.filter(object => object.type === 'table' && kinds.get(object.name) !== 'virtual').map(object => object.name), ...(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_sequence'").get() ? ['sqlite_sequence'] : [])]
  const rows = tables.map(table => {
    const statement = db.prepare(`SELECT * FROM "${table.replaceAll('"', '""')}"`).raw()
    return { table, columns: statement.columns().map(column => column.name), values: statement.all() as unknown[][] }
  }).filter(entry => entry.values.length)
  return { tables: objects.filter(object => object.type === 'table').map(object => object.sql), statements: objects.filter(object => object.type !== 'table').map(object => object.sql), rows }
}

function applyFreshSchemaTemplate(db: Database.Database): boolean {
  const occupied = db.prepare(`SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND NOT (type = 'table' AND name IN ('dutydeck_control', 'dutydeck_access')) LIMIT 1`).get()
  if (occupied) return false
  if (freshSchemaTemplate === undefined) {
    const scratch = new Database(':memory:')
    try {
      withMigrationTransaction(scratch, () => applyMigrations(scratch))
      freshSchemaTemplate = captureSchema(scratch)
    } finally { scratch.close() }
  }
  for (const statement of freshSchemaTemplate.tables) db.exec(statement)
  // 种子行在触发器建好之前写入，触发器不会改写或拒绝它们。
  for (const { table, columns, values } of freshSchemaTemplate.rows) {
    // 种子行插入时 SQLite 已自动记了自增序号，按模板覆盖而不是追加。
    if (table === 'sqlite_sequence') db.exec('DELETE FROM sqlite_sequence')
    const insert = db.prepare(`INSERT INTO "${table.replaceAll('"', '""')}" (${columns.map(column => `"${column.replaceAll('"', '""')}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
    for (const row of values) insert.run(row)
  }
  for (const statement of freshSchemaTemplate.statements) db.exec(statement)
  return true
}

function shellArgument(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`
}

function schemaTooNewError(db: Database.Database, actualVersion: number): Error {
  const command = `dutydeck database execution-status --database ${shellArgument(db.name)}`
  return new Error(`DATABASE_SCHEMA_TOO_NEW: database schema version ${actualVersion}; this build supports schema version ${latestSchemaVersion}. Startup refuses the newer database and does not migrate or downgrade it.\nRead-only inspection:\n${command}\nUse a Dutydeck build that supports schema ${actualVersion}, or stop all writers and restore a known-good backup into a separate new directory with dutydeck backup restore --archive <backup-archive> --target <new-restored-directory>. Restoring a backup discards all writes made after that backup; switching to older code is not a database rollback.`)
}

export function readerVersions(db: Database.Database) {
  const columns = db.pragma('table_info(schema_migrations)') as Array<{ name: string }>
  const reader = columns.some(column => column.name === 'compatible_reader_version') ? 'COALESCE(compatible_reader_version, version)' : 'version'
  return db.prepare(`SELECT COALESCE(MAX(version),0) AS version, COALESCE(MAX(${reader}),0) AS required,
    COUNT(*) FILTER (WHERE version < 1 OR typeof(${reader}) != 'integer' OR ${reader} < 1 OR ${reader} > version) AS invalid FROM schema_migrations`).get() as { version: number; required: number; invalid: number }
}

/**
 * 版本号到迁移名的已记录映射；name 为 null 的行早于迁移名记录，无法核对，只能按版本号认定。
 * 迁移名不一致说明库由另一条分支的迁移序列升级过，同一版本号已执行的是别的迁移，必须拒绝继续。
 */
function recordedMigrations(db: Database.Database): Map<number, string | null> {
  const named = (db.pragma('table_info(schema_migrations)') as Array<{ name: string }>).some(column => column.name === 'name')
  const rows = db.prepare(`SELECT version, ${named ? 'name' : 'NULL'} AS name FROM schema_migrations`).all() as Array<{ version: number; name: string | null }>
  const schema = readerVersions(db)
  if (schema.required > latestSchemaVersion || schema.invalid) throw schemaTooNewError(db, schema.version)
  for (const row of rows) {
    const expected = migrations.find(migration => migration.version === row.version)
    if (!expected) continue
    if (row.name !== null && row.name !== expected.name) {
      throw new Error(`DATABASE_SCHEMA_LINEAGE_MISMATCH: migration ${row.version} was recorded as "${row.name}" but this build expects "${expected.name}"`)
    }
  }
  return new Map(rows.map(row => [row.version, row.name]))
}

export function needsMigration(db: Database.Database): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get()) return true;
  const recorded = recordedMigrations(db);
  for (const version of recorded.keys()) if (version > latestSchemaVersion) return false;
  return migrations.some(migration => (recorded.get(migration.version) ?? null) === null);
}
