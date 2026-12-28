import { allowedHighRiskActor } from '../../policy/high-risk.js';
import type { ReplyPolish } from '../delivery/reply-polish.js';
import { CollaborationDelivery } from '../../collaboration/delivery.js';
import { createHash } from 'node:crypto';
import { groupRuleSettingFields, type GroupRuleField, canonicalExecutionJson, installationOwnerTaskActor, participationLevelFields, resolveParticipation, RuntimeError, type CollaborationRepository, type CollaborationScope, type ScheduleDelivery, type CollaborationSettings, type UpdateCollaborationSettingsInput, type PolicyAction, type RepositoryBundle, type ToolRiskPolicy } from '@dutydeck/shared';
import type { DutydeckRuntime } from '@dutydeck/runtime';
import { digest } from '@dutydeck/runtime/digest';
import { CollaborationService, type CollaborationAuthorization } from '../../collaboration/service.js';
import { DeliveryCircuitOpenError } from '../../collaboration/delivery-error.js';
import { ScheduleExecutor, type ScheduleExecutionInput } from '../../collaboration/schedule-executor.js';
import { readConfirmedLarkBoundMessage } from '../delivery/result-delivery.js';
import { CollaborationBackground } from './collaboration-background.js';
import { CollaborationExtensions } from '../../collaboration/extensions.js';
import { CollaborationEvaluation } from '../../collaboration/evaluation.js';
import { LarkGroupParticipation, memberFacts } from '../participation/group-participation.js';
import { ReadonlyParticipationDecider } from '../participation/readonly-decider.js';
import type { RuleFacts } from '../participation/rules.js';
import { evaluateParticipation, replayRound } from '../participation/evaluate.js';
import { participationUsage } from '../../usage/ledger.js';
import { LarkTeamContextReader } from '../participation/team-context.js';
import { larkExecutionConfirmed, readLarkConfig, type StoredLarkConfig } from '../../bots/config.js';
import type { LarkGroupManager } from '../groups/management.js';
import { externalGroupDenied } from '../groups/external-withhold.js';
import { createLarkCardService, LarkServiceError, type LarkCardService } from '../api/client.js';
import { updateGroupOptions } from '../groups/management.js';
import { groupFieldLooksUnset } from '../../bots/group-rules.js';
import { confirmedInternal, readChatFacts } from '../../bots/group-facts.js';
import { LarkConclusions } from '../conclusions/service.js';
import { LarkGroupRuleScenarios } from '../groups/rule-scenarios.js';
import { MandateCards } from './mandate-cards.js';
import { readTopicMute } from '../session/topic-mute.js';
import type { ScenarioRegistry } from '../../plugins/scenario-registry.js';

export interface CollaborationIntegrationOptions {
  polishReply?: ReplyPolish;
  repositories: RepositoryBundle;
  runtime: DutydeckRuntime;
  groups: LarkGroupManager;
  workspaceRoot: string;
  client?: (config: StoredLarkConfig) => LarkCardService;
  configureExtensions?: (extensions: CollaborationExtensions) => void;
  log?: { warn(details: unknown, message: string): void };
  listeningDisabled?: boolean;
  readMemory?(scope: CollaborationScope): Promise<string>;
  /** 群参与判定前查月度成本上限，见 GroupParticipationOptions.usageRefusal。 */
  usageRefusal?(scope: CollaborationScope): Promise<string | undefined>;
  /** 已加载的场景包。 */
  scenarios?: ScenarioRegistry;
  /** topic 场景包引用的群原话。团队记忆在协作之后组装，用到时再取。 */
  teamTalk?(): import('../scenarios/topic.js').TopicTalk | undefined;
}
export function createCollaborationIntegration(options: CollaborationIntegrationOptions) {
  const { repositories: stored, runtime, groups } = options;
  // Keep the saved group override distinct from the effective Bot default. All collaboration
  // consumers (including snapshots, bootstrap and management) use the same resolution.
  // 群名规则排在本群自己的设置之后、机器人默认之前；同样只在读取时合成，不写进群设置。
  const effectiveSettings = async (settings: CollaborationSettings, readOnly = false): Promise<CollaborationSettings> => {
    const config = await readLarkConfig(stored.config, settings.scope.appId, { readOnly });
    const applied = config?.groupRules?.length ? await groups.groupRule(config, settings.scope.chatId, settings) : undefined;
    const current = applied?.settings ?? settings;
    if (applied?.mentionPolicy || !settings.inheritParticipation) return current;
    return { ...current, participation: resolveParticipation({ inheritParticipation: true, botDefaultParticipation: config?.defaultGroupParticipation }).participation };
  };
  const client = options.client ?? ((config: StoredLarkConfig) => createLarkCardService(process.env, globalThis.fetch, config));
  const ruleScenarios = new LarkGroupRuleScenarios({ config: stored.config, groups, registry: options.scenarios, readEmails: (config, openId) => client(config).getUserEmails(openId), log: options.log });
  // 本群自己改过的项从此用本群的值，之前选的「跟随规则」作废。改成的值和没设过分不出来时（空指令、等于默认的上限）记下「不用规则」。
  const ownFields = async (scope: CollaborationScope, own: Array<{ field: GroupRuleField; looksUnset?: boolean }>) => {
    const config = own.length ? await readLarkConfig(stored.config, scope.appId, { readOnly: true }) : undefined;
    if (!config?.groupRules?.length) return;
    await updateGroupOptions(stored.config, scope.appId, scope.chatId, current => {
      const choices = { ...current.ruleChoices };
      for (const { field, looksUnset } of own) if (looksUnset) choices[field] = 'own'; else delete choices[field];
      const { ruleChoices: _previous, ...rest } = current;
      return { ...rest, ...(Object.keys(choices).length ? { ruleChoices: choices } : {}) };
    });
  };
  const repos: RepositoryBundle = { ...stored, collaboration: {
    ...stored.collaboration,
    getSettings: async scope => effectiveSettings(await stored.collaboration.getSettings(scope)),
    updateSettings: async (scope, patch, actor) => {
      const saved = await stored.collaboration.updateSettings(scope, patch, actor);
      await ownFields(scope, groupRuleSettingFields.filter(field => patch[field] !== undefined).map(field => ({ field, looksUnset: groupFieldLooksUnset(field, saved) })));
      return effectiveSettings(saved);
    },
    getDuty: async scope => ruleScenarios.duty(await stored.collaboration.getDuty(scope)),
    updateDuty: async (scope, patch, actor) => {
      const scenarios = patch.scenarios && Object.fromEntries(Object.entries(patch.scenarios).map(([id, binding]) => {
        const { rule: _rule, ...own } = binding ?? {};
        return [id, binding ? own as typeof binding : null];
      }));
      const saved = await stored.collaboration.updateDuty(scope, { ...patch, ...(scenarios ? { scenarios } : {}) }, actor);
      await ownFields(scope, Object.entries(scenarios ?? {}).flatMap(([id, binding]) => binding ? [{ field: `scenario:${id}` as const }] : []));
      return ruleScenarios.duty(saved);
    },
    snapshot: async (scope, limit) => {
      const snapshot = await stored.collaboration.snapshot(scope, limit);
      // 上下文里存的群记忆是上次判定时读的，可能是各群共用的那份；不在有效期内确认是内部群时换成现在能读的。
      const index = snapshot.observations.findIndex(item => item.source === 'lark.memory');
      if (index >= 0 && !confirmedInternal(await readChatFacts(stored.config, scope.appId, scope.chatId), new Date())) {
        const text = await options.readMemory?.(scope).catch(() => '');
        snapshot.observations.splice(index, 1, ...(text ? [{ ...snapshot.observations[index]!, text: text.slice(0, 16000) }] : []));
      }
      return { ...snapshot, settings: await effectiveSettings(snapshot.settings) };
    }
  } };
  const known = async (scope: CollaborationScope, readOnly = false) => {
    if (!readOnly) await groups.ensureParticipationGroup(scope.appId, scope.chatId);
    const config = await readLarkConfig(repos.config, scope.appId, { readOnly });
    const owner = await groups.owner(scope.appId);
    const binding = owner && await repos.groupBindings.getByNaturalKey(owner.channelBotId, scope.chatId);
    if (!config || !owner || !binding) throw new RuntimeError('COLLABORATION_GROUP_REQUIRED', '请先同步并配置此群。', 403);
    return { config, owner, binding };
  };
  const live = async (scope: CollaborationScope, readOnly = false, propagateRefreshErrors = false) => {
    const result = await known(scope, readOnly);
    if (options.listeningDisabled || !result.config.listening || !larkExecutionConfirmed(result.config) || !result.owner.activeGroups.includes(result.binding.id) || result.binding.state !== 'staged') throw new RuntimeError('COLLABORATION_GROUP_INACTIVE', '此群的 Agent 接入当前不可用。', 403);
    return { ...result, config: await groups.resolved(result.config, scope.chatId, readOnly, propagateRefreshErrors) };
  };
  const policy = async (scope: CollaborationScope, actorId: string, action: PolicyAction, readOnly = false, propagateRefreshErrors = false) => {
    const owner = actorId === installationOwnerTaskActor;
    const result = await groups.authorize(scope.appId, scope.chatId, owner ? undefined : actorId, action, undefined, { installationOwner: owner, readOnly, propagateRefreshErrors });
    return result?.allowed === true;
  };
  const authorize = async (scope: CollaborationScope, actorId: string, action: Parameters<CollaborationAuthorization>[2], readOnly = false, propagateRefreshErrors = false) => {
    try {
      // Local management identity is resolved by the existing server auth boundary.
      if (action === 'manage' || (actorId === installationOwnerTaskActor && (action === 'read' || action === 'write'))) {
        await known(scope, readOnly);
        return actorId === installationOwnerTaskActor;
      }
      await live(scope, readOnly, propagateRefreshErrors);
      return policy(scope, actorId, action === 'read' ? 'group_tools.read' : action === 'deliver' ? 'group_tools.send' : 'task.create', readOnly, propagateRefreshErrors);
    } catch (error) {
      if (propagateRefreshErrors && !(error instanceof RuntimeError && ['COLLABORATION_GROUP_REQUIRED', 'COLLABORATION_GROUP_INACTIVE', 'LARK_GROUP_NOT_APPLIED', 'LARK_BOT_NOT_FOUND', 'LARK_APP_ID_MISMATCH'].includes(error.code))) throw error;
      return false;
    }
  };
  const scheduleAuthorize: CollaborationAuthorization = (scope, actorId, action) => authorize(scope, actorId, action, false, true);
  const previewAuthorize: CollaborationAuthorization = (scope, actorId, action) => authorize(scope, actorId, action, true);
  /** ambient 为 false 时不看参与档位：topic 场景包单独开启，群里关着旁听也能用。 */
  const scopeGrant = async (scope: CollaborationScope, action: 'observe' | 'deliver',
    settings: () => CollaborationSettings | Promise<CollaborationSettings> = () => repos.collaboration.getSettings(scope), readOnly = false, ambient = true) => {
    try {
      const { participation, notificationsPaused } = await settings();
      if (ambient && participation === 'off' || (action === 'deliver' && notificationsPaused)) return false;
      await live(scope, readOnly);
      // The owner enabled participation either for this group or in the Bot defaults.
      return policy(scope, installationOwnerTaskActor, action === 'observe' ? 'group_tools.read' : 'group_tools.send', readOnly);
    } catch { return false; }
  };
  const readConfig = async (appId: string, chatId?: string, readOnly = false) => {
    const config = await readLarkConfig(repos.config, appId, { readOnly });
    if (!config || !chatId) return config;
    return groups.resolved(config, chatId, readOnly);
  };
  const roleParticipationSettings = async (settings: CollaborationSettings): Promise<CollaborationSettings> => {
    if (settings.participation !== 'off') return settings;
    const config = await readLarkConfig(stored.config, settings.scope.appId, { readOnly: true });
    if (!config?.roleScope?.trim()) return settings;
    const resolved = await groups.resolved(config, settings.scope.chatId, true);
    const { participation } = resolveParticipation({ mentionPolicy: resolved.mentionPolicy, participation: settings.participation, roleScope: config.roleScope });
    return participation === settings.participation ? settings : { ...settings, participation };
  };
  const roleParticipationRepo: CollaborationRepository = {
    ...repos.collaboration,
    getSettings: async scope => roleParticipationSettings(await repos.collaboration.getSettings(scope)),
    updateSettings: async (scope, patch, actor) => roleParticipationSettings(await repos.collaboration.updateSettings(scope, patch, actor)),
    snapshot: async (scope, limit) => {
      const snapshot = await repos.collaboration.snapshot(scope, limit);
      return { ...snapshot, settings: await roleParticipationSettings(snapshot.settings) };
    }
  };
  const decider = new ReadonlyParticipationDecider({ runtime, repos: { execution: repos.execution }, workspaceRoot: options.workspaceRoot });
  const teamContext = new LarkTeamContextReader({
    inboxStore: repos.config,
    repository: repos.collaboration, readConfig: appId => readLarkConfig(repos.config, appId), serviceFor: client,
    canRead: (scope, chat) => options.listeningDisabled ? Promise.resolve(false) : groups.messagesShared(scope.appId, chat),
    canSearch: (scope, chat) => groups.mayReadOtherGroups(scope.appId, chat)
  });
  const conclusions = new LarkConclusions({ repos: stored, groups, client, log: options.log,
    packs: config => options.scenarios?.forScope({ botAppId: config.appId, ...(config.workspace ? { cwd: config.workspace } : {}) }).filter(entry => entry.pack.correlation) ?? [] });
  const deliveries = new CollaborationDelivery(repos.collaboration);
  const participation = new LarkGroupParticipation({
    inboxStore: repos.config,
    polishReply: options.polishReply,
    withDelivery: (scope, actionId, send) => deliveries.run(scope, actionId, send),
    repository: roleParticipationRepo, decider, readConfig, externalDenied: scope => externalGroupDenied({ store: stored.config, groups, log: options.log }, scope), serviceFor: client, readMemory: options.readMemory, usageRefusal: options.usageRefusal, log: options.log, scenarios: options.scenarios, conclusions,
    readPreviewSettings: async scope => roleParticipationSettings(await effectiveSettings(await stored.collaboration.getSettings(scope), true)),
    authorizePreviewObservation: (scope, settings) => scopeGrant(scope, 'observe', () => settings, true),
    authorizeTopic: (scope, action, readOnly) => scopeGrant(scope, action, async () => effectiveSettings(await stored.collaboration.getSettings(scope), readOnly), readOnly, false),
    ...(options.teamTalk ? { teamTalk: options.teamTalk } : {}),
    readTeamContext: (scope, query) => teamContext.read(scope, query),
    authorizeTeamContext: (scope, context) => teamContext.authorize(scope, context),
    groupRules: {
      attachCards: cards => ruleScenarios.attachCards(cards), requestConfirmations: appId => ruleScenarios.requestConfirmations(appId),
      validate: (config, rules) => ruleScenarios.validate(config, rules), overview: appId => ruleScenarios.overview(appId), resend: (appId, ruleId) => ruleScenarios.resend(appId, ruleId),
      status: async scope => {
        const config = await readLarkConfig(stored.config, scope.appId, { readOnly: true });
        if (!config) return undefined;
        const [external, colleagueInput, rule] = await Promise.all([groups.externalStatus(config, scope.chatId, { readOnly: true }), groups.colleagueInputStatus(config, scope.chatId), stored.collaboration.getDuty(scope).then(duty => ruleScenarios.status(scope, duty))]);
        return { external, colleagueInput, ...(rule ? { rule } : {}) };
      },
      requesterUnavailable: async (scope, requester) => {
        await groups.ensureParticipationGroup(scope.appId, scope.chatId);
        const decision = await groups.authorize(scope.appId, scope.chatId, requester, 'task.create');
        return decision && !decision.allowed ? `群名规则的负责人不在本群，或在本群没有派活权限，任务没法以对方的名义发起。${decision.reason}` : undefined;
      }
    },
    // 发起人本人能对机器人说话就能处理自己的请求；替别人确认要本群操作员或管理员（run.interrupt 的现有授权）。
    canOperate: async (scope, operator, requester) => (await groups.authorize(scope.appId, scope.chatId, operator, 'run.interrupt', undefined, { taskRequesterOpenId: requester }).catch(() => undefined))?.allowed === true,
    // 档位写回两个底层字段：唤醒方式写群级覆盖，参与模式写本群设置。都写成本群自己的值，Bot 默认以后再变也不影响这个群。
    applyLevel: async (scope, level, actorId) => {
      const { binding } = await known(scope);
      const fields = participationLevelFields(level);
      const override = binding.routingOverride.mentionPolicy;
      if (override.mode !== 'set' || override.value !== fields.mentionPolicy) {
        await groups.save(scope.appId, scope.chatId, { expectedRevision: binding.revision, patch: { routingOverride: { ...binding.routingOverride, mentionPolicy: { mode: 'set', value: fields.mentionPolicy } } } });
      }
      const settings = await repos.collaboration.getSettings(scope);
      await repos.collaboration.updateSettings(scope, { expectedRevision: settings.revision, participation: fields.participation }, actorId);
    },
    readParticipationUsage: (scope, since) => participationUsage(stored.usage, scope, since),
    authorize: async (scope, actorId, action, followup) => {
      if (action === 'observe' || action === 'deliver') return scopeGrant(scope, action, () => roleParticipationRepo.getSettings(scope));
      if (!actorId || !followup || !await authorize(scope, actorId, 'write')) return false;
      return followup.createdBy === actorId || followup.ownerId === actorId || await authorize(scope, actorId, 'manage');
    },
    listScopes: async appId => {
      const config = await readLarkConfig(repos.config, appId);
      const inherits = config?.defaultGroupParticipation && config.defaultGroupParticipation !== 'off';
      if (config?.listening && (inherits || config.groupRules?.some(rule => rule.enabled)) && larkExecutionConfirmed(config)) {
        await groups.sync(appId);
      }
      const owner = await groups.owner(appId);
      if (!owner) return [];
      const bindings = await repos.groupBindings.listByChannelBot(owner.channelBotId);
      const discovered = inherits ? await repos.remoteChatFacts.listByChannelBot(owner.channelBotId) : [];
      const ruled = config ? [...(await groups.ruleGroups(config)).values()].flat().map(group => group.chatId) : [];
      return [...new Set([...bindings.map(binding => binding.externalChatId), ...ruled, ...discovered.filter(fact => fact.membershipState === 'member').map(fact => fact.externalChatId)])].map(chatId => ({ appId, chatId }));
    },
    readGroupDescription: async (scope, config) => {
      const metadata = await client(config).getChatPreflightInfo(scope.chatId);
      if (!metadata.name && !metadata.description) throw new Error('群名称与说明不可见。');
      return [metadata.name, metadata.description].filter(Boolean).join('\n');
    }
  });
  const validateDelivery = async (scope: CollaborationScope, delivery: ScheduleDelivery, propagateReadErrors = false) => {
    if (delivery.chatRef !== scope.chatId) return false;
    if (!delivery.rootMessageRef) return true;
    try { const { config } = await live(scope, false, propagateReadErrors); return (await client(config).getMessage(delivery.rootMessageRef)).chatId === scope.chatId; }
    catch (error) { if (propagateReadErrors) throw error; return false; }
  };
  const service = new CollaborationService({ repositories: repos, authorize, authorizeReadOnly: previewAuthorize,
    resolveScheduleScope: async scope => {
      const { owner, binding } = await live(scope);
      const identity = await repos.remoteIdentityFacts.getCurrentByChannelBot(owner.channelBotId);
      if (!identity?.appIdMatch || identity.credentialRefId !== owner.credentialRefId) throw new RuntimeError('COLLABORATION_IDENTITY_REQUIRED', '群身份验证已过期，请重新同步群聊。', 403);
      return { channelBotId: owner.channelBotId, groupBindingId: binding.id, identityRef: identity.id, secretRef: owner.credentialRefId };
    },
    validateDelivery
  });
  const background = new CollaborationBackground({ repositories: repos, runtime, authorize: scheduleAuthorize, previewAuthorize, resolveConfig: async scope => (await live(scope, false, true)).config });
  const riskPolicy = async (sessionId: string, _fallback?: ToolRiskPolicy): Promise<{ policy?: ToolRiskPolicy } | undefined> => {
    const session = await runtime.getSession(sessionId);
    if (!session) return;
    try {
      const context = await background.authorizeTool(session, 'group_tools.read');
      if (!context) return;
      const { scope } = context, { config } = await live(scope);
      if (config.riskControlMode !== 'enforced') return { policy: undefined };
      const allowedByBot = await allowedHighRiskActor(config, context.actorId, id => client(config).getUserEmails(id), options.log, 'throw');
      return { policy: { enabled: true, authorized: allowedByBot && await policy(scope, context.actorId, 'high_risk.execute'), pattern: config.highRiskPattern, reason: '委托发起人没有此高风险操作授权。' } };
    } catch {
      return { policy: { enabled: true, authorized: false, pattern: '.*', reason: '后台委托已变更或失去授权。' } };
    }
  };
  const onChange = async (scope: CollaborationScope) => {
    void participation.bootstrap(scope).catch(error => options.log?.warn({ error }, '群上下文初始化未完成'));
    await scheduler.tick();
  };
  const mandateCards = new MandateCards({ service, config: repos.config, onChange, log: options.log,
    client: async scope => { const config = await readLarkConfig(repos.config, scope.appId); if (!config) throw new RuntimeError('COLLABORATION_GROUP_REQUIRED', '请先同步并配置此群。', 403); return client(config); },
    canOperate: async (scope, operatorId) => operatorId === installationOwnerTaskActor || policy(scope, operatorId, 'run.interrupt').catch(() => false) });
  const deliveryReceipt = (input: ScheduleExecutionInput) => {
    const { action, occurrence, schedule, mandate, scope } = input;
    if (action.kind !== 'schedule_delivery' || action.id !== input.actionId || action.id !== `collaboration_delivery_${occurrence.idempotencyKey}`
      || action.scope.appId !== scope.appId || action.scope.chatId !== scope.chatId || action.mandateId !== mandate.id
      || action.requesterId !== input.actorId || action.scheduleGeneration !== occurrence.generation
      || occurrence.scheduleDefinitionId !== schedule.id || mandate.scheduleDefinitionId !== schedule.id
      || schedule.sourceNamespace !== 'collaboration' || schedule.sourceOwnership !== 'dutydeck'
      || typeof action.payload.text !== 'string' || !action.payload.delivery || typeof action.payload.delivery !== 'object'
      || schedule.delivery.chatRef !== scope.chatId || canonicalExecutionJson(action.payload.delivery) !== canonicalExecutionJson(JSON.parse(JSON.stringify(schedule.delivery)))
      || digest(action.payload) !== action.inputDigest) return;
    return {
      idempotencyKey: createHash('sha256').update(input.actionId).digest('hex').slice(0, 32), chatId: scope.chatId,
      identity: canonicalExecutionJson({ source: 'collaboration', scope, actionId: action.id, inputDigest: action.inputDigest,
        mandateId: action.mandateId, mandateRevision: action.mandateRevision, requesterId: action.requesterId,
        scheduleId: schedule.id, channelBotId: schedule.channelBotId, identityRef: schedule.identityRef ?? null, secretRef: schedule.secretRef ?? null,
        occurrenceId: occurrence.id, occurrenceKey: occurrence.idempotencyKey, generation: occurrence.generation, delivery: action.payload.delivery })
    };
  };
  const scheduler = new ScheduleExecutor({ repositories: repos, service, authorize: scheduleAuthorize,
    executeAgent: input => background.execute(input), cancelAgent: input => background.cancel(input),
    deliver: async input => {
      try {
        const { config } = await live(input.scope, false, true);
        const delivery = input.schedule.delivery;
        const receipt = deliveryReceipt(input);
        if (!receipt) throw new RuntimeError('COLLABORATION_DESTINATION_CONFLICT', '结果投递身份与原定时轮次不符。', 403);
        if (!await validateDelivery(input.scope, delivery, true)) throw new RuntimeError('COLLABORATION_DESTINATION_CONFLICT', '当前结果投递位置不属于授权群。', 403);
        return await deliveries.run(input.scope, input.actionId, async () => {
          await input.claimDispatch();
          // 静音的话题里不发定时产出。记一个不是消息编号的回执，这一轮按已送达收尾。
          if (delivery.mode === 'thread' && delivery.rootMessageRef && await readTopicMute(repos.config, input.scope.appId, input.scope.chatId, [delivery.rootMessageRef])) return { receipt: 'topic_muted' };
          // 产出是带暂停/停止按钮的卡片，用户在消息上就能管这个委托。
          const messageId = await mandateCards.deliver({ client: client(config), scope: input.scope, delivery, mandate: input.mandate, text: input.text, idempotencyKey: receipt.idempotencyKey, receiptIdentity: receipt.identity });
          return { receipt: messageId };
        });
      } catch (error) {
        if (error instanceof LarkServiceError && error.code === 'LARK_CIRCUIT_OPEN') {
          throw new DeliveryCircuitOpenError(error.message, { cause: error });
        }
        throw error;
      }
    },
    reconcile: async input => {
      const receipt = deliveryReceipt(input);
      if (!receipt || !await scheduleAuthorize(input.scope, input.actorId, 'deliver')) return { status: 'unknown' };
      const confirmed = await readConfirmedLarkBoundMessage(repos.config, receipt);
      return confirmed ? { status: 'succeeded', receipt: confirmed.messageId } : { status: 'unknown' };
    }
  });
  const extensions = new CollaborationExtensions({ repository: repos.collaboration,
    authorize: (scope, actorId, action) => authorize(scope, actorId, action === 'query' ? 'read' : action === 'action' ? 'execute' : 'write'),
    onObservation: async () => { await scheduler.tick(); }
  });
  options.configureExtensions?.(extensions);
  /**
   * 设置页一次提交整张表单，里面有没改过、来自规则的值。照存就把规则内容拷进了这个群，以后改规则不再生效；
   * 所以和当前生效值相同的项不存。提交的项全都没变时，是明确要把它们固定成本群自己的值，照存。
   */
  const ownPatch = async (scope: CollaborationScope, patch: UpdateCollaborationSettingsInput): Promise<UpdateCollaborationSettingsInput> => {
    const config = await readLarkConfig(stored.config, scope.appId, { readOnly: true });
    if (!config?.groupRules?.length) return patch;
    const { settings } = await groups.groupRule(config, scope.chatId);
    const kept = { ...patch };
    for (const key of ['instructions', 'maxProactivePerHour', 'maxDecisionsPerHour'] as const) if (kept[key] === settings[key]) delete kept[key];
    return Object.keys(kept).some(key => key !== 'expectedRevision') ? kept : patch;
  };
  const policyKey = (scope: CollaborationScope, version: string) => `collaboration.policy.${digest([scope, version])}`;
  const prepareSettings = async (scope: CollaborationScope, input: UpdateCollaborationSettingsInput) => {
    const patch = await ownPatch(scope, input);
    // 策略版本记的是本群自己的指令，和本群保存的设置比，不和规则合成后的比。
    const current = await stored.collaboration.getSettings(scope);
    if (current.revision !== patch.expectedRevision) throw new RuntimeError('COLLABORATION_REVISION_CONFLICT', '群设置已变化，请重新加载。', 409);
    const instructions = patch.instructions ?? current.instructions;
    const version = patch.policyVersion ?? (instructions !== current.instructions ? `revision-${current.revision + 1}` : current.policyVersion);
    const key = policyKey(scope, version), value = canonicalExecutionJson({ version, instructions });
    const existing = await repos.config.get(key);
    if (existing !== undefined && existing !== value) throw new RuntimeError('COLLABORATION_POLICY_VERSION_CONFLICT', '同一策略版本不能对应不同指令，请使用新版本。', 409);
    if (existing === undefined && !await repos.config.compareAndSet?.(key, undefined, value) && await repos.config.get(key) !== value) throw new RuntimeError('COLLABORATION_POLICY_VERSION_CONFLICT', '策略版本已被其他修改占用。', 409);
    return { ...patch, policyVersion: version };
  };
  const evaluation = new CollaborationEvaluation({ repository: repos.collaboration,
    evaluate: async (snapshot, version, meta) => {
      const config = await readConfig(snapshot.scope.appId, snapshot.scope.chatId);
      if (!config) throw new RuntimeError('COLLABORATION_REPLAY_UNAVAILABLE', '原 Agent 配置已不可用。', 409);
      if (snapshot.teamContext && !await teamContext.authorize(snapshot.scope, snapshot.teamContext)) throw new RuntimeError('COLLABORATION_CONTEXT_REVOKED', '原跨群材料当前已无读取权限。', 403);
      let instructions = snapshot.settings.instructions;
      if (version !== snapshot.settings.policyVersion) {
        const saved = await repos.config.get(policyKey(snapshot.scope, version));
        if (!saved) throw new RuntimeError('COLLABORATION_POLICY_MISSING', '没有此版本的完整策略快照。', 409);
        instructions = (JSON.parse(saved) as { instructions: string }).instructions;
      }
      const replayConfig: StoredLarkConfig = {
        ...config,
        roleTitle: meta?.roleTitle,
        roleScope: meta?.roleScope
      };
      // 与实时判定共用 evaluateParticipation：规则层先判（用当时查到的事实），拿不准才交给模型；不经闸门和补读，没有授权、预算和发送。
      // 旧记录没有事实时只跑不依赖外部事实的规则。
      const early = replayRound(snapshot, meta, resolveParticipation({ mentionPolicy: replayConfig.mentionPolicy, participation: snapshot.settings.participation }).level);
      const outcome = await evaluateParticipation({
        botNames: [replayConfig.name, replayConfig.displayName].filter((name): name is string => Boolean(name)), roleScope: replayConfig.roleScope, ...(early ? { early } : {}),
        model: () => decider.resolve(replayConfig, { ...snapshot, settings: { ...snapshot.settings, policyVersion: version, instructions } }, memberFacts((meta?.facts ?? {}) as Partial<RuleFacts>), early?.trigger.id)
      });
      if (outcome.kind === 'rule') return { action: outcome.verdict.action === 'addressed' ? 'act' as const : 'silent' as const, reason: `规则：${outcome.verdict.reason}`, evidenceIds: [early!.trigger.id] };
      if (outcome.kind === 'model') return outcome.value;
      throw new RuntimeError('COLLABORATION_REPLAY_UNAVAILABLE', '回放不经闸门和补读，不应中止。', 500);
    }
  });
  return { service, scheduler, background, participation, extensions, evaluation, authorize, prepareSettings, riskPolicy, mandateCards,
    // 执行 Agent 按需检索跨群资料：本群要开启群参与，来源群要共享近期消息（由 reader 核对）。readOnly 供拼提示词时预览，不写任何配置。
    teamSearch: { reader: teamContext, available: (scope: CollaborationScope, readOnly = false) =>
      scopeGrant(scope, 'observe', readOnly ? async () => effectiveSettings(await stored.collaboration.getSettings(scope), true) : undefined, readOnly) },
    conclusions,
    onChange,
    async prune() {
      for (const bot of await repos.channelBots.list()) {
        const owner = await groups.owner(bot.externalAppId); if (!owner) continue;
        for (const binding of await repos.groupBindings.listByChannelBot(owner.channelBotId)) {
          const scope = { appId: bot.externalAppId, chatId: binding.externalChatId };
          const settings = await repos.collaboration.getSettings(scope);
          await repos.collaboration.pruneObservations(new Date(Date.now() - settings.retentionDays * 86_400_000).toISOString(), scope);
        }
      }
    },
    previewAuthorize,
    async close() {
      const settled = await Promise.allSettled([scheduler.close(), participation.close(), conclusions.close()]);
      const errors = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, 'Collaboration shutdown failed');
    }
  };
}
