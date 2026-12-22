import { createHash } from 'node:crypto';
import { digest as executionJsonDigest } from '@dutydeck/runtime/digest';
import { z } from 'zod';
import { RuntimeError, canonicalExecutionJson, countDecisionUsage, isBotTurnRecord, markTruncated, previewNextSchedule, scheduleDeliverySchema, scheduleTriggerSchema, serialByKey, DECISION_WINDOW_LIMIT, listWindowIncomplete, type CollaborationMandate, type CollaborationRepository, type CollaborationScope, type CollaborationSnapshot, type CreateScheduleDefinitionInput, type RepositoryBundle, type ScheduleDefinition } from '@dutydeck/shared';

export type CollaborationRepositories = Pick<RepositoryBundle, 'scheduleDefinitions' | 'scheduleGenerations' | 'scheduleOccurrences' | 'scheduleWatermarks' | 'scheduleLeases'> & { collaboration: CollaborationRepository };
export type CollaborationAuthorization = (scope: CollaborationScope, actorId: string, action: 'read' | 'write' | 'manage' | 'execute' | 'deliver') => Promise<boolean>;
export interface CollaborationServiceOptions {
  repositories: CollaborationRepositories;
  authorize: CollaborationAuthorization;
  authorizeReadOnly?: CollaborationAuthorization;
  resolveScheduleScope(scope: CollaborationScope): Promise<{ channelBotId: string; groupBindingId?: string; identityRef: string; secretRef: string }>;
  validateDelivery?: (scope: CollaborationScope, delivery: ScheduleDefinition['delivery']) => Promise<boolean>;
  now?: () => Date;
}
const text = z.string().trim().min(1);
const createMandateSchema = z.object({
  id: text.max(128), goal: text.max(2000), followupId: text.optional(), mode: z.enum(['notify', 'agent']), prompt: text.max(8000),
  condition: z.enum(['always', 'followup_open', 'no_progress']).default('always'), trigger: scheduleTriggerSchema,
  timezone: text, delivery: scheduleDeliverySchema.optional(), catchupPolicy: z.enum(['skip', 'coalesce']).default('coalesce'), sourceRefs: z.array(text).default([])
}).strict();
const updateMandateSchema = z.object({
  expectedRevision: z.number().int().positive(), goal: text.max(2000).optional(), status: z.enum(['active','paused','cancelled','completed']).optional(),
  prompt: text.max(8000).optional(), deliveryPaused: z.boolean().optional(), trigger: scheduleTriggerSchema.optional(), timezone: text.optional(),
  condition: z.enum(['always','followup_open','no_progress']).optional(), catchupPolicy: z.enum(['skip','coalesce']).optional()
}).strict().refine(value => Object.keys(value).length > 1, 'A change is required');
type PreparedCreateMandate = z.infer<typeof createMandateSchema> & { requesterId: string; delivery: CreateScheduleDefinitionInput['delivery'] };
const bindingSchema = z.object({ kind: z.literal('collaboration'), mandateId: text, mandateRevision: z.number().int().positive(), executionDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(), scope: z.object({ appId: text, chatId: text }).strict() }).strict();
const withoutMemory = <T extends Record<string, unknown>>(snapshot: T): T => Array.isArray(snapshot.observations)
  ? { ...snapshot, observations: snapshot.observations.filter(item => item?.source !== 'lark.memory') } : snapshot;
export function scheduleMandateBinding(schedule: ScheduleDefinition) {
  if (schedule.sourceNamespace !== 'collaboration') return undefined;
  try { return bindingSchema.parse(JSON.parse(schedule.payloadRef)); } catch { return undefined; }
}
const executionDigest = (mandate: CollaborationMandate) => {
  const { revision: _revision, deliveryPaused: _deliveryPaused, createdAt: _createdAt, updatedAt: _updatedAt, ...execution } = mandate;
  return executionJsonDigest(JSON.parse(JSON.stringify(execution)));
};
/** UI delivery toggles retain the pinned execution generation; other changes do not. */
export function scheduleMatchesMandate(schedule: ScheduleDefinition, mandate: CollaborationMandate): boolean {
  const pinned = scheduleMandateBinding(schedule);
  return !!pinned && schedule.id === mandate.scheduleDefinitionId && pinned.mandateId === mandate.id && pinned.scope.appId === mandate.scope.appId && pinned.scope.chatId === mandate.scope.chatId && pinned.mandateRevision <= mandate.revision && (pinned.executionDigest ? pinned.executionDigest === executionDigest(mandate) : pinned.mandateRevision === mandate.revision);
}
/** Hash the complete input before model-context truncation; notification toggles are not new evidence. */
export function collaborationContextSignature(snapshot: CollaborationSnapshot): string {
  const { contextRevision: _contextRevision, settings, mandates, bootstrap, ...context } = snapshot;
  const { notificationsPaused: _notificationsPaused, revision: _settingsRevision, updatedAt: _settingsUpdatedAt, ...semanticSettings } = settings;
  const { updatedAt: _bootstrapUpdatedAt, ...semanticBootstrap } = bootstrap ?? {};
  const semanticMandates = mandates.map(({ deliveryPaused: _deliveryPaused, revision: _revision, updatedAt: _updatedAt, ...mandate }) => mandate);
  return executionJsonDigest(JSON.parse(JSON.stringify({ ...context, settings: semanticSettings, mandates: semanticMandates, ...(bootstrap ? { bootstrap: semanticBootstrap } : {}) })));
}
const binding = (mandate: Pick<CollaborationMandate, 'id' | 'scope' | 'revision'>, digest?: string) => JSON.stringify({ kind: 'collaboration', mandateId: mandate.id, mandateRevision: mandate.revision, scope: mandate.scope, ...(digest ? { executionDigest: digest } : {}) });
// 仓储读取会保留显式 undefined 的可选字段；它们与持久化 JSON 中省略的字段语义相同。
const storedJson = (value: unknown) => canonicalExecutionJson(JSON.parse(JSON.stringify(value)));
const idFor = (scope: CollaborationScope, id: string) => 'collaboration_schedule_' + createHash('sha256').update(JSON.stringify([scope, id])).digest('hex');
const missing = () => new RuntimeError('COLLABORATION_NOT_FOUND', 'Collaboration record not found', 404);
const conflict = () => new RuntimeError('COLLABORATION_REVISION_CONFLICT', 'The record changed; reload before updating', 409);

export class CollaborationService {
  readonly repositories: CollaborationRepositories;
  private readonly locks = new Map<string, Promise<unknown>>();
  constructor(readonly options: CollaborationServiceOptions) { this.repositories = options.repositories; }
  private now() { return this.options.now?.() ?? new Date(); }
  async require(scope: CollaborationScope, actorId: string, action: Parameters<CollaborationAuthorization>[2], readOnly = false) {
    const authorize = readOnly ? this.options.authorizeReadOnly ?? this.options.authorize : this.options.authorize;
    if (!actorId || !await authorize(scope, actorId, action)) throw new RuntimeError('COLLABORATION_FORBIDDEN', 'Current actor is not authorized', 403);
  }
  private async command(scope: CollaborationScope, actorId: string, id: string, kind: string, input: unknown) {
    const digest = executionJsonDigest(input);
    await this.repositories.collaboration.beginAction({ id: `command_${createHash('sha256').update(JSON.stringify([scope,kind,id])).digest('hex')}`, scope, kind: `command:${kind}`, requesterId: actorId, inputDigest: digest, payload: { input } });
  }
  async get(scope: CollaborationScope, actorId: string) {
    await this.require(scope, actorId, 'read');
    const repo = this.repositories.collaboration;
    // 机器人回合是纯记账行，每群每小时最多 6 条却没有可读内容；不滤掉的话
    // 默认 50 条的判定历史几小时后就只剩它们，真正的判定看不见了。闸门记录保留：
    // 那一条写着「为什么不再出声」，正是操作者要看的。
    const [snapshot, followups, records, allDecisions, allActions, activities, feedback, duty] = await Promise.all([repo.snapshot(scope), repo.listFollowups(scope), repo.listMandates(scope), repo.listDecisions(scope, DECISION_WINDOW_LIMIT), repo.listActions(scope, DECISION_WINDOW_LIMIT), repo.listActivities(scope), repo.listFeedback(scope), repo.getDuty(scope)]);
    // 判定当时冻结的其他群原文不随状态返回，据此写好却没发出去的答复也一样：来源群之后可能关了共享。
    // 回放直接读仓储，并重新核对权限。当时冻结的群记忆同样不返回：群可能已经确认是外部群，不能再看各群共用的记忆。
    const decisions = allDecisions.filter(item => !isBotTurnRecord(item)).slice(0, 50).map(item => {
      const { teamContext, ...inputSnapshot } = withoutMemory(item.inputSnapshot);
      if (!teamContext) return { ...item, inputSnapshot };
      const { response, ...decision } = item;
      return { ...decision, inputSnapshot, ...(item.status === 'sent' && response !== undefined ? { response } : {}) };
    });
    const actions = markTruncated(allActions.slice(0, 50).map(item => item.payload.snapshot ? { ...item, payload: { ...item.payload, snapshot: withoutMemory(item.payload.snapshot as Record<string, unknown>) } } : item), allActions.length > 50 || allActions.truncated === true);
    const mandates = await Promise.all(records.map(async mandate => {
      const [schedule, watermark] = await Promise.all([
        this.repositories.scheduleDefinitions.get(mandate.scheduleDefinitionId),
        this.repositories.scheduleWatermarks.get(mandate.scheduleDefinitionId)
      ]);
      return { ...mandate, schedule, nextDueAt: watermark?.nextDueAt };
    }));
    return { snapshot, followups, mandates, decisions, actions, activities, feedback, duty, usage: this.usage(snapshot, allDecisions, allActions) };
  }
  /**
   * 本小时用量。判定要花模型调用，observe 影子模式同样花却从不发言，
   * 所以用量必须能单独看到，而不是让调用方从 decisions 列表里自己数。
   */
  private usage(snapshot: CollaborationSnapshot, recentDecisions: Awaited<ReturnType<CollaborationRepository['listDecisions']>>,
    recentActions: Awaited<ReturnType<CollaborationRepository['listActions']>>) {
    const since = (this.options.now?.() ?? new Date()).getTime() - 3_600_000;
    // 动作列表的服务端硬上限也是 500，传更大的数只会被静默截断。
    const decisionWindowComplete = !listWindowIncomplete(recentDecisions, since);
    return {
      decisionsLastHour: countDecisionUsage(recentDecisions, since),
      maxDecisionsPerHour: snapshot.settings.maxDecisionsPerHour,
      decisionWindowComplete,
      repliesLastHour: recentActions.filter(item => item.kind === 'participation.reply' && ['intent', 'sending', 'succeeded', 'unknown'].includes(item.status) && Date.parse(item.createdAt) >= since).length,
      maxProactivePerHour: snapshot.settings.maxProactivePerHour
    };
  }
  async updateSettings(scope: CollaborationScope, actorId: string, body: Parameters<CollaborationRepository['updateSettings']>[1]) {
    await this.require(scope, actorId, 'manage');
    return { settings: await this.repositories.collaboration.updateSettings(scope, body, actorId) };
  }
  async createFollowup(scope: CollaborationScope, actorId: string, body: unknown, provenance: 'confirmed' | 'inferred' = 'confirmed') {
    await this.require(scope, actorId, 'write');
    const input = z.object({ id: text.max(128), goal: text.max(2000), progress: z.string().max(8000).default(''), steps: z.array(z.object({ id: text, label: text, status: z.enum(['open','done']) }).strict()).default([]), ownerId: text.optional(), dueAt: z.string().datetime({ offset: true }).optional(), sourceRefs: z.array(text).default([]), fields: z.record(z.string()).default({}) }).strict().parse(body);
    await this.command(scope, actorId, input.id, 'create_followup', { ...input, provenance });
    const existing = await this.repositories.collaboration.getFollowup(scope, input.id);
    if (existing) return { followup: existing };
    const followup = await this.repositories.collaboration.createFollowup({ ...input, id: input.id, scope, status: 'open', taskIds: [], externalRefs: [], createdBy: actorId, updatedBy: actorId, provenance });
    return { followup };
  }
  async updateFollowup(scope: CollaborationScope, actorId: string, id: string, body: Parameters<CollaborationRepository['updateFollowup']>[2]) {
    await this.require(scope, actorId, 'write');
    const existing = await this.repositories.collaboration.getFollowup(scope, id); if (!existing) throw missing();
    if (existing.createdBy !== actorId && existing.ownerId !== actorId) await this.require(scope, actorId, 'manage');
    return { followup: await this.repositories.collaboration.updateFollowup(scope, id, body, actorId) };
  }
  private async followup(scope: CollaborationScope, id?: string) {
    if (!id) return undefined;
    const followup = await this.repositories.collaboration.getFollowup(scope, id); if (!followup) throw missing();
    return followup;
  }
  private nextOneOff(definition: CreateScheduleDefinitionInput, operation: '创建' | '改期'): string | undefined {
    if (definition.trigger.kind !== 'at') return undefined;
    const now = this.now(), timestamp = now.toISOString();
    const next = previewNextSchedule({ ...definition, schemaVersion: 1, revision: 1, state: 'staged', desiredExecutorState: 'disabled', currentGeneration: 1, createdAt: timestamp, updatedAt: timestamp }, now);
    if (!next) throw new RuntimeError('COLLABORATION_SCHEDULE_TIME_PASSED', `一次性执行时间已过或不可用，计划未${operation}。请选择未来的执行时间。`, 400);
    return next.scheduledForUtc;
  }
  /** 只校验、不落库：Agent 发起的创建先发确认卡，用户确认后才调用 createMandate。 */
  async prepareMandate(scope: CollaborationScope, actorId: string, body: unknown) {
    await this.require(scope, actorId, 'write');
    const input = createMandateSchema.parse(body);
    if (input.condition !== 'always' && !await this.followup(scope, input.followupId)) throw new RuntimeError('COLLABORATION_CONDITION_INVALID', 'This condition requires a follow-up', 400);
    const refs = await this.options.resolveScheduleScope(scope);
    const delivery = input.delivery ?? { mode: 'chat' as const, chatRef: scope.chatId, continuation: 'chat_root' as const };
    if (delivery.chatRef !== scope.chatId || delivery.rootMessageRef && (!this.options.validateDelivery || !await this.options.validateDelivery(scope, delivery))) throw new RuntimeError('COLLABORATION_DESTINATION_CONFLICT', 'Delivery must remain in the authorized chat', 400);
    this.nextOneOff({ id: idFor(scope, input.id), ...refs, name: input.goal.slice(0, 200), trigger: input.trigger, timezone: input.timezone, dstPolicy: { gap: 'skip', overlap: 'first' }, delivery, payloadRef: binding({ id: input.id, scope, revision: 1 }), sourceOwnership: 'dutydeck', sourceNamespace: 'collaboration', sourceScheduleRef: idFor(scope, input.id), sourceEnabled: false }, '创建');
    return { ...input, delivery };
  }
  private async createdMandateMatches(input: PreparedCreateMandate, mandate: CollaborationMandate) {
    if (mandate.revision !== 1 || mandate.status !== 'active' || mandate.requesterId !== input.requesterId) return undefined;
    // requesterId is supplied separately by the service; all user-controlled fields must still match the frozen input.
    if (mandate.goal !== input.goal || mandate.prompt !== input.prompt || mandate.mode !== input.mode || mandate.condition !== input.condition
      || mandate.followupId !== input.followupId || mandate.deliveryPaused || mandate.catchupPolicy !== input.catchupPolicy
      || storedJson(mandate.sourceRefs) !== storedJson(input.sourceRefs)) return undefined;
    const schedule = await this.repositories.scheduleDefinitions.get(mandate.scheduleDefinitionId);
    if (!schedule || !scheduleMatchesMandate(schedule, mandate) || schedule.timezone !== input.timezone
      || storedJson(schedule.trigger) !== storedJson(input.trigger)
      || storedJson(schedule.delivery) !== storedJson(input.delivery)) return undefined;
    return { mandate, schedule };
  }
  async createMandate(scope: CollaborationScope, actorId: string, body: unknown) {
    await this.require(scope, actorId, 'write');
    const input = createMandateSchema.parse(body), id = input.id;
    const requested = { ...input, requesterId: actorId, delivery: input.delivery ?? { mode: 'chat' as const, chatRef: scope.chatId, continuation: 'chat_root' as const } };
    return serialByKey(this.locks, idFor(scope, id), async () => {
      const previous = await this.repositories.collaboration.getMandate(scope, id);
      if (previous) {
        await this.command(scope, actorId, id, 'create_mandate', input);
        const matched = await this.createdMandateMatches(requested, previous);
        if (!matched) throw conflict();
        return { mandate: previous, schedule: await this.reconcileMandate(previous, matched.schedule) };
      }
      const followup = await this.followup(scope, input.followupId);
      if (input.condition !== 'always' && !followup) throw new RuntimeError('COLLABORATION_CONDITION_INVALID', 'This condition requires a follow-up', 400);
      const refs = await this.options.resolveScheduleScope(scope);
      const scheduleId = idFor(scope, id);
      const delivery = input.delivery ?? { mode: 'chat' as const, chatRef: scope.chatId, continuation: 'chat_root' as const };
      if (delivery.chatRef !== scope.chatId || delivery.rootMessageRef && (!this.options.validateDelivery || !await this.options.validateDelivery(scope, delivery))) throw new RuntimeError('COLLABORATION_DESTINATION_CONFLICT', 'Delivery must remain in the authorized chat', 400);
      const definition = { id: scheduleId, ...refs, name: input.goal.slice(0, 200), trigger: input.trigger, timezone: input.timezone, dstPolicy: { gap: 'skip' as const, overlap: 'first' as const }, delivery, payloadRef: binding({ id, scope, revision: 1 }), sourceOwnership: 'dutydeck' as const, sourceNamespace: 'collaboration', sourceScheduleRef: scheduleId, sourceEnabled: false };
      let schedule = await this.repositories.scheduleDefinitions.get(scheduleId);
      if (input.trigger.kind === 'at') await this.require(scope, actorId, 'execute');
      const nextDueAt = this.nextOneOff(definition, '创建');
      await this.command(scope, actorId, id, 'create_mandate', input);
      if (!schedule) schedule = await this.repositories.scheduleDefinitions.create(definition);
      else if (schedule.payloadRef !== definition.payloadRef || JSON.stringify(schedule.trigger) !== JSON.stringify(input.trigger) || schedule.timezone !== input.timezone || JSON.stringify(schedule.delivery) !== JSON.stringify(delivery)) throw conflict();
      const mandate = await this.repositories.collaboration.createMandate({ id, scope, goal: input.goal, requesterId: actorId, status: 'active', sourceRefs: input.sourceRefs, followupId: input.followupId, scheduleDefinitionId: schedule.id, mode: input.mode, prompt: input.prompt, condition: input.condition, deliveryPaused: false, catchupPolicy: input.catchupPolicy, ...(followup ? { lastProgressRevision: followup.revision } : {}) });
      return { mandate, schedule: await this.reconcileMandate(mandate, schedule, nextDueAt) };
    });
  }
  private async updatable(scope: CollaborationScope, actorId: string, id: string, input: z.infer<typeof updateMandateSchema>) {
    const mandate = await this.repositories.collaboration.getMandate(scope, id); if (!mandate) throw missing();
    if (mandate.requesterId !== actorId) await this.require(scope, actorId, 'manage');
    if (mandate.revision !== input.expectedRevision) throw conflict();
    if (['cancelled','completed'].includes(mandate.status)) throw new RuntimeError('COLLABORATION_MANDATE_TERMINAL', 'Create a new delegation after termination', 409);
    if (input.condition && input.condition !== 'always' && !mandate.followupId) throw new RuntimeError('COLLABORATION_CONDITION_INVALID', 'This condition requires a follow-up', 400);
    return mandate;
  }
  /** 只校验、不落库：Agent 发起的修改先发确认卡，用户确认后才以同一 expectedRevision 调用 updateMandate。 */
  async prepareMandateUpdate(scope: CollaborationScope, actorId: string, id: string, body: unknown) {
    await this.require(scope, actorId, 'write');
    const input = updateMandateSchema.parse(body);
    const mandate = await this.updatable(scope, actorId, id, input);
    const schedule = await this.repositories.scheduleDefinitions.get(mandate.scheduleDefinitionId); if (!schedule) throw missing();
    const rescheduled = { ...schedule, trigger: input.trigger ?? schedule.trigger, timezone: input.timezone ?? schedule.timezone };
    if (input.trigger !== undefined || input.timezone !== undefined) {
      if (rescheduled.trigger.kind === 'at' && (input.status ?? mandate.status) === 'active') await this.require(scope, mandate.requesterId, 'execute');
      this.nextOneOff(rescheduled, '改期');
    }
    return { mandate, schedule: rescheduled, input };
  }
  private async updatedMandateMatches(input: z.infer<typeof updateMandateSchema>, mandate: CollaborationMandate) {
    if (mandate.revision !== input.expectedRevision + 1) return undefined;
    for (const key of ['goal', 'status', 'prompt', 'deliveryPaused', 'condition', 'catchupPolicy'] as const) {
      if (input[key] !== undefined && mandate[key] !== input[key]) return undefined;
    }
    const schedule = await this.repositories.scheduleDefinitions.get(mandate.scheduleDefinitionId);
    if (!schedule || !scheduleMatchesMandate(schedule, mandate)
      || input.trigger !== undefined && storedJson(schedule.trigger) !== storedJson(input.trigger)
      || input.timezone !== undefined && schedule.timezone !== input.timezone) return undefined;
    return { mandate, schedule };
  }
  async updateMandate(scope: CollaborationScope, actorId: string, id: string, body: unknown) {
    await this.require(scope, actorId, 'write');
    const input = updateMandateSchema.parse(body);
    return serialByKey(this.locks, idFor(scope, id), async () => {
      const current = await this.repositories.collaboration.getMandate(scope, id);
      if (current?.revision === input.expectedRevision + 1) {
        if (current.requesterId !== actorId) await this.require(scope, actorId, 'manage');
        const matched = await this.updatedMandateMatches(input, current);
        if (matched) return { mandate: current, schedule: await this.reconcileMandate(current, matched.schedule) };
      }
      const mandate = await this.updatable(scope, actorId, id, input);
      if (Object.keys(input).every(key => key === 'expectedRevision' || key === 'deliveryPaused')) {
        const schedule = await this.repositories.scheduleDefinitions.get(mandate.scheduleDefinitionId); if (!schedule) throw missing();
        // Old definitions lack the execution digest. Upgrade those through the
        // ordinary fenced path once; new definitions preserve running work.
        if (scheduleMandateBinding(schedule)?.executionDigest && scheduleMatchesMandate(schedule, mandate)) {
          const changed = await this.repositories.collaboration.updateMandate(scope, id, input, actorId);
          return { mandate: changed, schedule };
        }
      }
      const old = await this.repositories.scheduleDefinitions.get(mandate.scheduleDefinitionId); if (!old) throw missing();
      // The schedule first becomes non-executable and points to the future mandate revision.
      // A crash after the mandate commit can recover the already-persisted trigger.
      const { trigger: _trigger, timezone: _timezone, expectedRevision, ...patch } = input;
      const followup = (patch.condition ?? mandate.condition) === 'no_progress' ? await this.followup(scope, mandate.followupId) : undefined;
      const changes = { ...patch, goal: patch.goal ?? mandate.goal, ...(followup ? { lastProgressRevision: followup.revision } : {}) };
      const target = { ...mandate, ...changes, revision: mandate.revision + 1 };
      const rescheduled = { ...old, trigger: input.trigger ?? old.trigger, timezone: input.timezone ?? old.timezone };
      const changingTime = input.trigger !== undefined || input.timezone !== undefined;
      if (changingTime && rescheduled.trigger.kind === 'at' && target.status === 'active') await this.require(scope, mandate.requesterId, 'execute');
      const nextDueAt = changingTime ? this.nextOneOff(rescheduled, '改期') : undefined;
      // Across processes only one mutation payload may prepare a given revision.
      // Otherwise one request could commit a mandate over another request's trigger.
      await this.command(scope, actorId, `${id}:${input.expectedRevision}`, 'update_mandate', input);
      const prepared = await this.repositories.scheduleDefinitions.update(old.id, { expectedRevision: old.revision, state: 'disabled', payloadRef: binding(target, executionDigest(target)), ...(input.trigger ? { trigger: input.trigger } : {}), ...(input.timezone ? { timezone: input.timezone } : {}), ...(input.goal ? { name: input.goal.slice(0, 200) } : {}) });
      const changed = await this.repositories.collaboration.updateMandate(scope, id, { ...changes, expectedRevision }, actorId);
      return { mandate: changed, schedule: await this.reconcileMandate(changed, prepared, nextDueAt) };
    });
  }
  async reconcileMandate(mandate: CollaborationMandate, known?: ScheduleDefinition, acceptedNextDueAt?: string): Promise<ScheduleDefinition | undefined> {
    const schedule = known ?? await this.repositories.scheduleDefinitions.get(mandate.scheduleDefinitionId);
    if (!schedule) return undefined;
    if (!scheduleMatchesMandate(schedule, mandate)) return schedule;
    if (mandate.status !== 'active') return schedule.state === 'disabled' ? schedule : this.repositories.scheduleDefinitions.update(schedule.id, { expectedRevision: schedule.revision, state: 'disabled' });
    if (schedule.state === 'enabled') return schedule;
    await this.require(mandate.scope, mandate.requesterId, 'execute');
    // Preserve the accepted one-off instant if the authorization recheck crossed it.
    const nextDueAt = acceptedNextDueAt ?? previewNextSchedule(schedule, this.now())?.scheduledForUtc;
    return this.repositories.scheduleDefinitions.update(schedule.id, { expectedRevision: schedule.revision, state: 'enabled', payloadRef: binding(mandate, executionDigest(mandate)), nextDueAt: nextDueAt ?? null });
  }
}
