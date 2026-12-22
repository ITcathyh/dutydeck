import { cachedStatement } from '../statement-cache.js';
import type Database from 'better-sqlite3';
import { COLLABORATION_LIST_LIMIT, collaborationActionSchema, collaborationActivitySchema, collaborationBootstrapSchema, collaborationDecisionSchema, collaborationDutySchema, collaborationFeedbackSchema, collaborationFollowupSchema, collaborationMandateSchema, collaborationObservationSchema, collaborationSettingsSchema, type ActionStatus, type CollaborationAction, type CollaborationActivity, type CollaborationBootstrap, type CollaborationDecision, type CollaborationDuty, type CollaborationFeedback, type CollaborationFollowup, type CollaborationMandate, type CollaborationObservation, type CollaborationScope, type CollaborationSettings, type ObserveCollaborationInput, type ResponderAnnouncement, type ScenarioBinding, SCENARIO_LIMITS, SCENARIO_RECORD } from '@dutydeck/shared';
import { fromLegacyDecision, withLegacyDutyScenarios } from '../scenario-legacy.js';

export const DEFAULT_SETTINGS_UPDATED_AT = '1970-01-01T00:00:00.000Z';
export const DEFAULT_OBSERVATION_WINDOW = 30;


export const ACTIVITY_SUMMARY_MAX = 1000;

/** Activity summaries only display the goal; truncate so a 2000-char goal cannot violate the 1000-char column bound. */
export function summarize(prefix: string, goal: string): string {
  const summary = `${prefix}${goal}`;
  return summary.length > ACTIVITY_SUMMARY_MAX ? summary.slice(0, ACTIVITY_SUMMARY_MAX) : summary;
}

export interface ScopeCounterRow {
  last_sequence: number;
  context_revision: number;
}

export function getOrCreateScope(db: Database.Database, scope: CollaborationScope): ScopeCounterRow {
  const existing = db
    .prepare('SELECT last_sequence, context_revision FROM collaboration_scopes WHERE app_id = ? AND chat_id = ?')
    .get(scope.appId, scope.chatId) as ScopeCounterRow | undefined;
  if (existing) {
    return existing;
  }
  cachedStatement(db, 'INSERT OR IGNORE INTO collaboration_scopes (app_id, chat_id, last_sequence, context_revision) VALUES (?, ?, 0, 0)'
  ).run(scope.appId, scope.chatId);
  return db
    .prepare('SELECT last_sequence, context_revision FROM collaboration_scopes WHERE app_id = ? AND chat_id = ?')
    .get(scope.appId, scope.chatId) as ScopeCounterRow;
}

export function nextContextSequence(db: Database.Database, scope: CollaborationScope): number {
  getOrCreateScope(db, scope);
  const updated = db
    .prepare(`
      UPDATE collaboration_scopes
      SET context_revision = context_revision + 1,
          last_sequence = context_revision + 1
      WHERE app_id = ? AND chat_id = ?
      RETURNING context_revision
    `)
    .get(scope.appId, scope.chatId) as { context_revision: number };
  return updated.context_revision;
}

export function recordActivity(db: Database.Database, activity: CollaborationActivity): void {
  collaborationActivitySchema.parse(activity);
  cachedStatement(db, `
    INSERT INTO collaboration_activities (
      id, app_id, chat_id, entity_kind, entity_id, revision, actor_id, source_refs_json, provenance, summary, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    activity.id,
    activity.scope.appId,
    activity.scope.chatId,
    activity.entityKind,
    activity.entityId,
    activity.revision,
    activity.actorId,
    JSON.stringify(activity.sourceRefs),
    activity.provenance,
    activity.summary,
    activity.createdAt
  );
}

export interface ObservationRow {
  id: string;
  app_id: string;
  chat_id: string;
  sequence: number;
  source: string;
  event_id: string;
  occurred_at: string;
  received_at: string;
  sender_id: string | null;
  sender_kind: 'human' | 'bot' | 'system';
  thread_id: string | null;
  message_id: string | null;
  text: string;
  refs_json: string;
  origin: 'live' | 'history' | 'external';
  missing_json: string;
  revision: number;
}

export function rowToObservation(row: ObservationRow): CollaborationObservation {
  return collaborationObservationSchema.parse({
    id: row.id,
    scope: { appId: row.app_id, chatId: row.chat_id },
    sequence: row.sequence,
    source: row.source,
    eventId: row.event_id,
    occurredAt: row.occurred_at,
    receivedAt: row.received_at,
    senderId: row.sender_id ?? undefined,
    senderKind: row.sender_kind,
    threadId: row.thread_id ?? undefined,
    messageId: row.message_id ?? undefined,
    text: row.text,
    refs: JSON.parse(row.refs_json),
    origin: row.origin,
    missing: JSON.parse(row.missing_json),
    revision: row.revision
  });
}

export function toObservation(
  id: string,
  scope: CollaborationScope,
  sequence: number,
  input: ObserveCollaborationInput,
  revision: number
): CollaborationObservation {
  return collaborationObservationSchema.parse({ ...input, id, scope, sequence, revision });
}

export interface SettingsRow {
  app_id: string;
  chat_id: string;
  revision: number;
  participation: 'off' | 'observe' | 'selective' | 'eager';
  participation_inherited: number;
  instructions: string;
  notifications_paused: number;
  max_proactive_per_hour: number;
  max_decisions_per_hour: number;
  retention_days: number;
  policy_version: string;
  updated_at: string;
}

export function rowToSettings(row: SettingsRow): CollaborationSettings {
  return collaborationSettingsSchema.parse({
    scope: { appId: row.app_id, chatId: row.chat_id },
    revision: row.revision,
    participation: row.participation,
    inheritParticipation: row.participation_inherited === 1,
    instructions: row.instructions,
    notificationsPaused: row.notifications_paused === 1,
    maxProactivePerHour: row.max_proactive_per_hour,
    maxDecisionsPerHour: row.max_decisions_per_hour,
    retentionDays: row.retention_days,
    policyVersion: row.policy_version,
    updatedAt: row.updated_at
  });
}

export interface DutyRow {
  app_id: string;
  chat_id: string;
  revision: number;
  responder_json: string | null;
  responder_watermark_json: string | null;
  scenarios_json: string | null;
  updated_at: string;
}

/** 空的绑定集合按「没有」处理：存 NULL，读出来也不带 scenarios 键。 */
export const nonEmpty = (scenarios: Record<string, ScenarioBinding> | undefined) => scenarios && Object.keys(scenarios).length ? scenarios : undefined;

export function rowToDuty(row: DutyRow): CollaborationDuty {
  // 升级前存下、迁移时没转成的旧字段由兼容读取补进 scenarios，见 scenario-legacy.ts。
  const scenarios = nonEmpty(withLegacyDutyScenarios(row, row.scenarios_json ? JSON.parse(row.scenarios_json) : undefined));
  return collaborationDutySchema.parse({
    scope: { appId: row.app_id, chatId: row.chat_id },
    revision: row.revision,
    ...(row.responder_json ? { responder: JSON.parse(row.responder_json) } : {}),
    ...(row.responder_watermark_json ? { responderWatermark: JSON.parse(row.responder_watermark_json) } : {}),
    ...(scenarios ? { scenarios } : {}),
    updatedAt: row.updated_at
  });
}

export function applyResponderAnnouncement(current: CollaborationDuty | undefined, event: ResponderAnnouncement): {
  responder: CollaborationDuty['responder'];
  responderWatermark: ResponderAnnouncement | undefined;
  changed: boolean;
} {
  const responder = current?.responder;
  const previous = current?.responderWatermark;
  const unchanged = { responder, responderWatermark: previous, changed: false };
  // 没有当前接话人时，卸任没有改变用户可见状态，也不应制造水位挡住之后的正常接话。
  if (event.kind === 'release' && !responder) return unchanged;
  const eventAt = Date.parse(event.at);
  const responderSince = responder ? Date.parse(responder.since) : Number.NaN;
  // 同一 Bot 对当前接话的正常卸任可以与接话声明同毫秒；只认与当前接话记录对应的这次 claim。
  // 反过来，release 已生效后，同时间的迟到 claim 仍会被水位挡住。
  const currentReleaseAtSameTime = event.kind === 'release' && responder?.appId === event.appId && eventAt === responderSince
    && (!previous || previous.kind === 'claim' && previous.appId === event.appId && Date.parse(previous.at) === responderSince);
  if (previous?.messageId === event.messageId) return unchanged;
  if (previous && (eventAt < Date.parse(previous.at) || eventAt === Date.parse(previous.at) && !currentReleaseAtSameTime)) return unchanged;
  if (responder) {
    const order = eventAt - responderSince;
    if (order < 0 || order === 0 && !currentReleaseAtSameTime && (previous || event.kind === 'release' || responder.appId !== event.appId)) return unchanged;
  }
  // 别的 Bot 的卸任与当前接话人无关，也不能抬高水位、挡住当前接话人的后续声明。
  if (event.kind === 'release' && responder && responder.appId !== event.appId) return unchanged;
  return {
    responder: event.kind === 'claim' ? { appId: event.appId, ...(event.name ? { name: event.name } : {}), since: event.at } : undefined,
    responderWatermark: event,
    changed: true
  };
}

/** 按包合并：值为 null 删掉那个包的绑定，没传的包保持原样。 */
export function mergeScenarios(current: Record<string, ScenarioBinding> | undefined, patch: Record<string, ScenarioBinding | null> | undefined) {
  if (!patch) return current;
  const merged = { ...current };
  for (const [packId, binding] of Object.entries(patch)) {
    if (binding) merged[packId] = binding;
    else delete merged[packId];
  }
  return nonEmpty(merged);
}

export interface BootstrapRow {
  app_id: string;
  chat_id: string;
  status: 'pending' | 'running' | 'complete' | 'partial' | 'failed';
  cursor: string | null;
  last_event_at: string | null;
  missing_json: string;
  updated_at: string;
}

export function rowToBootstrap(row: BootstrapRow): CollaborationBootstrap {
  return collaborationBootstrapSchema.parse({
    scope: { appId: row.app_id, chatId: row.chat_id },
    status: row.status,
    cursor: row.cursor ?? undefined,
    lastEventAt: row.last_event_at ?? undefined,
    missing: JSON.parse(row.missing_json),
    updatedAt: row.updated_at
  });
}

export interface FollowupRow {
  id: string;
  app_id: string;
  chat_id: string;
  revision: number;
  goal: string;
  status: 'open' | 'completed' | 'cancelled';
  progress: string;
  steps_json: string;
  owner_id: string | null;
  due_at: string | null;
  result: string | null;
  source_refs_json: string;
  task_ids_json: string;
  external_refs_json: string;
  fields_json: string;
  created_by: string;
  updated_by: string;
  provenance: 'observed' | 'inferred' | 'confirmed';
  created_at: string;
  updated_at: string;
}

export function rowToFollowup(row: FollowupRow): CollaborationFollowup {
  return collaborationFollowupSchema.parse({
    id: row.id,
    scope: { appId: row.app_id, chatId: row.chat_id },
    revision: row.revision,
    goal: row.goal,
    status: row.status,
    progress: row.progress,
    steps: JSON.parse(row.steps_json),
    ownerId: row.owner_id ?? undefined,
    dueAt: row.due_at ?? undefined,
    result: row.result ?? undefined,
    sourceRefs: JSON.parse(row.source_refs_json),
    taskIds: JSON.parse(row.task_ids_json),
    externalRefs: JSON.parse(row.external_refs_json),
    fields: JSON.parse(row.fields_json),
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    provenance: row.provenance,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  });
}

/** 写方法在同一事务里读回刚写的行，返回值与 getFollowup 走同一套解码。 */
export function loadFollowup(sqlite: Database.Database, id: string): CollaborationFollowup {
  return rowToFollowup(cachedStatement(sqlite, 'SELECT * FROM collaboration_followups WHERE id = ?').get(id) as FollowupRow);
}

export interface MandateRow {
  id: string;
  app_id: string;
  chat_id: string;
  revision: number;
  goal: string;
  status: 'active' | 'paused' | 'cancelled' | 'completed';
  requester_id: string;
  source_refs_json: string;
  followup_id: string | null;
  schedule_definition_id: string;
  mode: 'notify' | 'agent';
  prompt: string;
  condition: 'always' | 'followup_open' | 'no_progress';
  delivery_paused: number;
  catchup_policy: 'skip' | 'coalesce';
  last_progress_revision: number | null;
  created_at: string;
  updated_at: string;
}

export function rowToMandate(row: MandateRow): CollaborationMandate {
  return collaborationMandateSchema.parse({
    id: row.id,
    scope: { appId: row.app_id, chatId: row.chat_id },
    revision: row.revision,
    goal: row.goal,
    status: row.status,
    requesterId: row.requester_id,
    sourceRefs: JSON.parse(row.source_refs_json),
    followupId: row.followup_id ?? undefined,
    scheduleDefinitionId: row.schedule_definition_id,
    mode: row.mode,
    prompt: row.prompt,
    condition: row.condition,
    deliveryPaused: row.delivery_paused === 1,
    catchupPolicy: row.catchup_policy,
    lastProgressRevision: row.last_progress_revision ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  });
}

export function loadMandate(sqlite: Database.Database, id: string): CollaborationMandate {
  return rowToMandate(cachedStatement(sqlite, 'SELECT * FROM collaboration_mandates WHERE id = ?').get(id) as MandateRow);
}

export interface DecisionRow {
  id: string;
  app_id: string;
  chat_id: string;
  context_revision: number;
  policy_version: string;
  action: 'silent' | 'reply' | 'act';
  reason: string;
  evidence_ids_json: string;
  status: 'candidate' | 'suppressed' | 'sent' | 'failed';
  response: string | null;
  input_snapshot_json: string;
  created_at: string;
}

/** 升级前的旧判定记录在这里映射成当前结构（库里不改写），见 scenario-legacy.ts。 */
export function rowToDecision(row: DecisionRow): CollaborationDecision {
  return fromLegacyDecision(collaborationDecisionSchema.parse({
    id: row.id,
    scope: { appId: row.app_id, chatId: row.chat_id },
    contextRevision: row.context_revision,
    policyVersion: row.policy_version,
    action: row.action,
    reason: row.reason,
    evidenceIds: JSON.parse(row.evidence_ids_json),
    status: row.status,
    response: row.response ?? undefined,
    inputSnapshot: JSON.parse(row.input_snapshot_json),
    createdAt: row.created_at
  }));
}

export interface FeedbackRow {
  id: string;
  app_id: string;
  chat_id: string;
  decision_id: string;
  actor_id: string;
  correction: string;
  expected_action: 'silent' | 'reply' | 'act' | null;
  created_at: string;
}

export function rowToFeedback(row: FeedbackRow): CollaborationFeedback {
  return collaborationFeedbackSchema.parse({
    id: row.id,
    scope: { appId: row.app_id, chatId: row.chat_id },
    decisionId: row.decision_id,
    actorId: row.actor_id,
    correction: row.correction,
    expectedAction: row.expected_action ?? undefined,
    createdAt: row.created_at
  });
}

export interface ActionRow {
  id: string;
  app_id: string;
  chat_id: string;
  revision: number;
  kind: string;
  mandate_id: string | null;
  mandate_revision: number | null;
  schedule_generation: number | null;
  context_revision: number | null;
  followup_revision: number | null;
  requester_id: string;
  input_digest: string;
  payload_json: string;
  status: ActionStatus;
  receipt: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export function rowToAction(row: ActionRow): CollaborationAction {
  return collaborationActionSchema.parse({
    id: row.id,
    scope: { appId: row.app_id, chatId: row.chat_id },
    revision: row.revision,
    kind: row.kind,
    mandateId: row.mandate_id ?? undefined,
    mandateRevision: row.mandate_revision ?? undefined,
    scheduleGeneration: row.schedule_generation ?? undefined,
    contextRevision: row.context_revision ?? undefined,
    followupRevision: row.followup_revision ?? undefined,
    requesterId: row.requester_id,
    inputDigest: row.input_digest,
    payload: JSON.parse(row.payload_json),
    status: row.status,
    receipt: row.receipt ?? undefined,
    error: row.error ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  });
}

export interface ActivityRow {
  id: string;
  app_id: string;
  chat_id: string;
  entity_kind: 'followup' | 'mandate' | 'settings';
  entity_id: string;
  revision: number;
  actor_id: string;
  source_refs_json: string;
  provenance: 'observed' | 'inferred' | 'confirmed';
  summary: string;
  created_at: string;
}

export function rowToActivity(row: ActivityRow): CollaborationActivity {
  return collaborationActivitySchema.parse({
    id: row.id,
    scope: { appId: row.app_id, chatId: row.chat_id },
    entityKind: row.entity_kind,
    entityId: row.entity_id,
    revision: row.revision,
    actorId: row.actor_id,
    sourceRefs: JSON.parse(row.source_refs_json),
    provenance: row.provenance,
    summary: row.summary,
    createdAt: row.created_at
  });
}

export function defaultSettings(scope: CollaborationScope): CollaborationSettings {
  return collaborationSettingsSchema.parse({
    scope,
    revision: 0,
    participation: 'off',
    inheritParticipation: true,
    instructions: '',
    notificationsPaused: false,
    maxProactivePerHour: 6,
    retentionDays: 30,
    policyVersion: 'v1',
    updatedAt: DEFAULT_SETTINGS_UPDATED_AT
  });
}

/** direct 场景包去重窗口的契约上限（小时）；窗口内的场景记录留着计数和去重，只去掉消息摘录。 */
export const SCENARIO_DEDUPE_MAX_MS = SCENARIO_LIMITS.dedupeWindowHours.max * 3_600_000;
export const SCENARIO_GATES = `('${SCENARIO_RECORD}','alarm_triage')`;

/**
 * 群参与保留期到期后清掉判定、反馈和参与动作里留下的群消息原文。
 * 仍被未结束（intent/sending/unknown）动作引用的判定保留：去重要读它的快照，删了会把结果未知的发送当成没发过而重发；
 * 已过期没点的确认卡不再算引用，连同卡片动作一起删。定时委托和执行类动作不在这里清理。
 */
export function pruneExpiredDecisions(sqlite: Database.Database, before: string, scoped: string, scopeArgs: string[]): void {
  const held = `WITH held(id) AS (
      SELECT json_extract(payload_json,'$.decisionId') FROM collaboration_actions WHERE status IN ('intent','sending','unknown')${scoped}
        AND NOT (kind LIKE 'confirm.%' AND status = 'intent' AND json_extract(payload_json,'$.expiresAt') < ?)
      UNION SELECT json_extract(payload_json,'$.payload.decisionId') FROM collaboration_actions WHERE status IN ('intent','sending','unknown')${scoped}
        AND NOT (kind LIKE 'confirm.%' AND status = 'intent' AND json_extract(payload_json,'$.expiresAt') < ?))`;
  const heldArgs = [...scopeArgs, before, ...scopeArgs, before];
  const dedupeSince = new Date(Date.now() - SCENARIO_DEDUPE_MAX_MS).toISOString();
  cachedStatement(sqlite, `${held} DELETE FROM collaboration_decisions WHERE created_at < ?${scoped}
    AND id NOT IN (SELECT id FROM held WHERE id IS NOT NULL)
    AND NOT (IFNULL(json_extract(input_snapshot_json,'$.gate'),'') IN ${SCENARIO_GATES} AND created_at >= ?)`).run(...heldArgs, before, ...scopeArgs, dedupeSince);
  cachedStatement(sqlite, `UPDATE collaboration_decisions SET input_snapshot_json = json_remove(input_snapshot_json,'$.decider.trigger.text')
    WHERE created_at < ?${scoped} AND json_extract(input_snapshot_json,'$.gate') IN ${SCENARIO_GATES}
      AND json_extract(input_snapshot_json,'$.decider.trigger.text') IS NOT NULL`).run(before, ...scopeArgs);
  cachedStatement(sqlite, `DELETE FROM collaboration_actions WHERE created_at < ?${scoped} AND (kind LIKE 'participation.%' OR kind LIKE 'confirm.%')
    AND (status IN ('succeeded','failed','suppressed') OR kind LIKE 'confirm.%' AND status = 'intent' AND json_extract(payload_json,'$.expiresAt') < ?)`).run(before, ...scopeArgs, before);
}

export function clampLimit(limit: number | undefined, fallback: number): number {
  return limit !== undefined && Number.isFinite(limit) && limit > 0 ? Math.min(COLLABORATION_LIST_LIMIT, Math.trunc(limit)) : fallback;
}
