import { readInboxRecord } from '../inbox/task-inbox.js';
import { annotateDisposition, type Disposition } from '../inbox/disposition.js';
import { isTopicMuted } from '../session/topic-mute.js';
import { larkMessageAnchor } from '../inbox/message-anchor.js';
import { RuntimeError, serialByKey, COLLABORATION_LIST_LIMIT, DECISION_BUDGET_GATE, DECISION_WINDOW_LIMIT, USAGE_CAP_GATE, countDecisionUsage, listWindowIncomplete, type ListedItems } from '@dutydeck/shared';
import { DECIDER_META_KEY, resolveParticipation } from '@dutydeck/shared';
import { type UpdateCollaborationDutyRequest, type ScenarioPreviewInput, type ScenarioPreview, type CollaborationDuty, type ScenarioMessage } from '@dutydeck/shared';
import { jsonSha256 as digest } from '../../platform/hash.js';
import type { CollaborationScope, CollaborationSnapshot, CollaborationObservation, CollaborationDecision, CollaborationAction, CollaborationTeamContext, CollaborationDeciderMeta, CollaborationScenarioSnapshot, CollaborationSettings, ParticipationLevel } from '@dutydeck/shared';
import { type StoredLarkConfig } from '../../bots/config.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { parseLarkMessageContent } from '../inbox/message-content.js';
import { LarkContextBootstrap, observationTime } from '../context/context-bootstrap.js';
import { decisionInput, participationInput, parseParticipationResult, parseParticipationResponse, scenarioObservations, type ParticipationResult } from './readonly-decider.js';
import { compactText, decidableSender, evaluateParticipationRules, intrusionCorrection, ownedItems, ruleContextOf, TRUSTED_BOT_REF, type ParticipationRule, type RuleFacts, type RuleVerdict } from './rules.js';
import { responderAnnouncementOf } from './group-responder.js';
import { LarkScenarios, type ScenarioMatch } from '../scenarios/group-scenarios.js';
import { runDirectScenario, type LarkScenarioAdoption } from '../scenarios/direct.js';
import { SCENARIO_REF_PREFIX, freezeScenario, freezeScenarioSkills, humanScenarioMessage, modelScenarioExecution, scenarioContextLimits, type ModelScenarioExecution } from '../scenarios/model.js';
import { TopicScenarios } from '../scenarios/topic.js';
import type { ConclusionViewer } from '../conclusions/service.js';
import type { LarkScenarioRecall } from '../scenarios/recall.js';
import type { LarkConfirmCards } from '../cards/confirm-cards.js';
import { boundCollaborationSnapshot } from '../../collaboration/context.js';
import { withLarkContextReadTimeout } from '../agent-tools/context-read-timeout.js';
import { type GroupTaskContext, type GroupTaskContextRequest } from '../context/group-task-context.js';
import { evaluateParticipation } from './evaluate.js';
import { ParticipationScenarioAdmin, activeModes } from './scenario-admin.js';
import { createParticipationConfirmations, ACT_CONFIRM_KIND } from './confirmations.js';
import { ParticipationIntents } from './intents.js';
import { ParticipationFactsReader, OWNED_TOPIC_REF, botNamesOf, memberFacts } from './facts.js';
import type { GroupParticipationOptions, Pending, ObserveInput, Slot, ParticipationDispatcher, ParticipationTrustCheck, BotTurnGate } from './types.js';
import { keyFor, teamContextTimeoutMs, HOUR_MS } from './types.js';
import { BotTurnGuard, type BotTurnInput } from './bot-turn-guard.js';
import { ParticipationFeedback, ADDRESSED_KIND } from './feedback.js';
import { ParticipationResponders } from './responders.js';
import { ParticipationReaders } from './readers.js';

/** 主动回复与 act 转执行共用每小时主动发言额度。规则判为「在叫我」的转执行等同一次 @，不占这个额度。 */
const proactiveKinds = ['participation.reply', 'participation.dispatch'];

/** 被并掉的消息仍照常交给执行的规则：明确在叫本机器人的，不含积极档、单真人群这类默认接话。 */
const explicitRules = new Set<ParticipationRule>(['calls_name', 'reply_to_self', 'owned_topic', 'owned_item']);

/** 一个群最多留几条被并掉、待看规则的消息。 */
const MERGED_LIMIT = 20;

/** 判定 id 含触发消息：前一条还在判定时后一条已经入库，两条判定看到的快照版本相同。 */
const decisionIdOf = (scope: CollaborationScope, triggerId: string, snapshot: CollaborationSnapshot) => `decision_${digest([scope, triggerId, snapshot.contextRevision, snapshot.settings.policyVersion])}`;

const triggerMeta = (trigger: CollaborationObservation): NonNullable<CollaborationDeciderMeta['trigger']> => ({ id: trigger.id,
  ...(trigger.messageId ? { messageId: trigger.messageId } : {}), ...(trigger.senderId ? { senderId: trigger.senderId } : {}), ...(trigger.threadId ? { threadId: trigger.threadId } : {}), text: trigger.text.slice(0, 200) });

/** 存进判定记录的事实去掉未填项（JSON 本来也不存 undefined）。 */
const compactFacts = (facts: RuleFacts): Record<string, string | number | boolean> =>
  Object.fromEntries(Object.entries(facts).filter((entry): entry is [string, string | number | boolean] => entry[1] !== undefined));

export class LarkGroupParticipation {
  private readonly botTurns: BotTurnGuard;
  private readonly facts: ParticipationFactsReader;
  private readonly feedback: ParticipationFeedback;
  private readonly responders: ParticipationResponders;
  private readonly readers: ParticipationReaders;
  private readonly topics: TopicScenarios;

  constructor(private readonly options: GroupParticipationOptions) {
    this.scenarios = new LarkScenarios(options.scenarios, undefined, options.log);
    this.scenarioAdmin = new ParticipationScenarioAdmin(options, this.scenarios);
    this.bootstrapper = new LarkContextBootstrap({ ...options, authorize: scope => options.authorize(scope, undefined, 'observe') });
    this.confirmations = createParticipationConfirmations(options, {
      scenarios: this.scenarios, scenarioAdmin: this.scenarioAdmin,
      dispatchers: this.dispatchers, dispatchAuthorizers: this.dispatchAuthorizers,
      isClosed: () => this.closed, level: scope => this.level(scope),
      levelResponder: (...args) => this.responders.levelResponder(...args),
      claimResponder: (...args) => this.responders.claimResponder(...args)
    });
    this.intents = new ParticipationIntents(options, {
      scenarios: this.scenarios, scenarioAdmin: this.scenarioAdmin, confirmations: this.confirmations,
      level: scope => this.level(scope), memberCounts: (...args) => this.facts.memberCounts(...args),
      explainSilence: (...args) => this.feedback.explainSilence(...args)
    });
    options.groupRules?.attachCards(this.confirmations);
    this.botTurns = new BotTurnGuard(options, {
      isClosed: () => this.closed,
      track: operation => this.track(operation),
      now: () => this.now()
    });
    this.facts = new ParticipationFactsReader(options, {
      scenarios: this.scenarios,
      now: () => this.now()
    });
    this.feedback = new ParticipationFeedback(options, {
      now: () => this.now(),
      level: (...args) => this.level(...args),
      scenarios: this.scenarios
    });
    this.responders = new ParticipationResponders(options, {
      now: () => this.now(),
      level: (...args) => this.level(...args),
      scenarioAdmin: this.scenarioAdmin
    });
    this.readers = new ParticipationReaders(options, {
      bootstrapper: this.bootstrapper,
      now: () => this.now(),
      level: (...args) => this.level(...args),
      memberCounts: (...args) => this.facts.memberCounts(...args),
      scenarios: this.scenarios
    });
    this.topics = new TopicScenarios(options, {
      scenarios: this.scenarios,
      now: () => this.now(),
      isClosed: () => this.closed,
      track: operation => this.track(operation),
      gate: async (scope, event) => this.decisionGate(scope, { event, observation: { id: event.messageId } }, await options.repository.getSettings(scope)),
      exhausted: async scope => this.proactiveBudgetExhausted(await options.repository.listActions(scope, COLLABORATION_LIST_LIMIT), (await options.repository.getSettings(scope)).maxProactivePerHour)
    });
  }

  async triageBusy(config: StoredLarkConfig, event: LarkMessageEvent, prompt: string, currentTask: string) {
    if (this.closed || await this.options.usageRefusal?.({ appId: config.appId, chatId: event.chatId })) return { kind: 'queue' as const };
    return await this.options.decider.triage?.(config, { appId: config.appId, chatId: event.chatId }, prompt, currentTask) ?? { kind: 'queue' as const };
  }

  private closed = false;

  private readonly active = new Set<Promise<unknown>>();

  private readonly slots = new Map<string, Slot>();

  private get botTurnDepth() { return this.botTurns.botTurnDepth; }

  private get botTurnChain() { return this.botTurns.botTurnChain; }

  /** 各 Bot 的 coordinator 在监听启动时登记；act 判定经它走显式 @ 的同一路径。 */
  private readonly dispatchers = new Map<string, ParticipationDispatcher>();

  private readonly dispatchAuthorizers = new Map<string, (scope: CollaborationScope, actor: string) => Promise<boolean>>();

  private readonly trustChecks = new Map<string, ParticipationTrustCheck>();

  private readonly bootstrapper: LarkContextBootstrap;

  /** 每群一条 direct 场景处理串行链：去重和每小时上限是跨 await 的读-改-写。 */
  private readonly scenarioChain = new Map<string, Promise<unknown>>();

  /** 群级变更的确认卡。参与强度、接话人和每个场景包的开关各注册一种。 */
  readonly confirmations: LarkConfirmCards;

  readonly scenarios: LarkScenarios;

  async alarmBinding(appId: string, chatId: string) {
    const config = await this.options.readConfig(appId, chatId);
    if (!config?.listening) return;
    const duty = await this.options.repository.getDuty({ appId, chatId });
    if (duty.responder && duty.responder.appId !== appId) return;
    const alarm = this.scenarios.direct(config, duty).find(({ entry }) => entry.builtin && entry.pack.id === 'alarm');
    if (alarm?.binding.requesterId) return { ...alarm, revision: duty.revision };
  }

  private readonly intents: ParticipationIntents;

  private readonly scenarioAdmin: ParticipationScenarioAdmin;

  private track<T>(operation: () => Promise<T>): Promise<T> {
    const running = operation();
    this.active.add(running);
    void running.finally(() => this.active.delete(running)).catch(() => undefined);
    return running;
  }

  private now() { return this.options.now?.() ?? new Date(); }

  instructions(scope: CollaborationScope): Promise<string> {
    if (this.closed) return Promise.resolve('');
    return this.track(() => this.readInstructions(scope));
  }

  instructionsSnapshot(scope: CollaborationScope): Promise<{ instructions: string; revision: number }> {
    if (this.closed) return Promise.resolve({ instructions: '', revision: 0 });
    return this.track(async () => {
      const settings = await this.options.repository.getSettings(scope);
      return { instructions: settings.instructions, revision: settings.revision };
    });
  }

  private async readInstructions(scope: CollaborationScope): Promise<string> {
    // Called after the coordinator's normal task authorization; off only disables ambient participation.
    return (await this.options.repository.getSettings(scope)).instructions;
  }

  /** watermark 是该会话上次收到的位置（由 coordinator 按会话存取），缺省时注入全量。 */
  taskContext(scope: CollaborationScope, input: GroupTaskContextRequest = {}): Promise<GroupTaskContext | undefined> {
    if (this.closed) return Promise.resolve(undefined);
    return this.track(() => this.readers.readTaskContext(scope, input));
  }

  private async teamContextAllowed(scope: CollaborationScope, context: CollaborationTeamContext): Promise<boolean | 'unavailable'> {
    if (!this.options.authorizeTeamContext) return false;
    try { return await withLarkContextReadTimeout(this.options.authorizeTeamContext(scope, context), '团队上下文授权', teamContextTimeoutMs); }
    catch (error) {
      this.options.log?.warn({ error, scope }, '团队上下文授权暂不可用');
      return 'unavailable';
    }
  }

  bootstrap(scope: CollaborationScope) {
    if (this.closed) return Promise.resolve(undefined);
    return this.track(async () => {
      await this.bootstrapper.ensure(scope, true);
      return this.options.repository.getBootstrap(scope);
    });
  }

  async mode(scope: CollaborationScope) {
    return (await this.options.repository.getSettings(scope)).participation;
  }

  /**
   * 本群当前的参与强度。唤醒方式取本群生效的配置（含群级覆盖），读不到时按「只在 @ 时」说明。
   * 给 U5 等后续模块读档位用：接话人、场景包按它决定是否接话。
   */
  async level(scope: CollaborationScope, settings?: CollaborationSettings): Promise<ParticipationLevel> {
    const current = settings ?? await this.options.repository.getSettings(scope);
    const config = await this.options.readConfig(scope.appId, scope.chatId).catch(() => undefined);
    return resolveParticipation({ mentionPolicy: config?.mentionPolicy, participation: current.participation }).level;
  }

  get groupRules() { return this.options.groupRules; }

  describe(scope: CollaborationScope): Promise<string> {
    return this.readers.describe(scope);
  }

  setDispatcher(appId: string, dispatch: ParticipationDispatcher, authorize?: (scope: CollaborationScope, actor: string) => Promise<boolean>, trusted?: ParticipationTrustCheck) {
    this.dispatchers.set(appId, dispatch);
    if (authorize) this.dispatchAuthorizers.set(appId, authorize);
    else this.dispatchAuthorizers.delete(appId);
    if (trusted) this.trustChecks.set(appId, trusted);
    else this.trustChecks.delete(appId);
  }

  refresh(appId: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    return this.track(async () => {
      for (const scope of await this.options.listScopes?.(appId) ?? []) {
        if (this.closed) return;
        await this.bootstrapper.ensure(scope, true);
      }
    });
  }

  recover(appId: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    return this.track(() => this.recoverApp(appId));
  }

  private async recoverApp(appId: string) {
    const [acknowledgements, replies] = await Promise.all([
      this.options.repository.listPendingActions(appId, 'participation.ack'),
      this.options.repository.listPendingActions(appId, 'participation.reply')
    ]);
    // Reconcile persisted work before starting any new live backlog.
    for (const action of acknowledgements) {
      if (this.closed) return;
      await this.feedback.clearAcknowledgement(action);
    }
    // Sending interrupted by a restart is an uncertain result, not a retryable failure.
    for (const action of replies) {
      if (this.closed) return;
      if (!['intent', 'sending'].includes(action.status)) continue;
      const sending = action.status === 'sending';
      await this.options.repository.updateAction(action.scope, action.id, { expectedRevision: action.revision, status: sending ? 'unknown' : 'suppressed', error: sending ? 'Process stopped while sending; reconcile before retry' : 'Process stopped before delivery' }).catch(() => undefined);
    }
    for (const scope of await this.options.listScopes?.(appId) ?? []) {
      if (this.closed) return;
      const settings = await this.options.repository.getSettings(scope);
      if (settings.participation === 'off' || await this.options.usageRefusal?.(scope)
        || await this.decisionBudget(scope, settings.maxDecisionsPerHour)) continue;
      if (!await this.options.authorize(scope, undefined, 'observe')) continue;
      const snapshot = await this.options.repository.snapshot(scope, 30);
      if (snapshot.settings.participation === 'off') continue;
      // Live backlog only: history is context, never a source of newly authorized actions.
      const latest = [...snapshot.observations].reverse().find(item => item.origin === 'live' && decidableSender(item) && !item.refs.includes('dutydeck:explicit'));
      if (!latest?.messageId || !latest.senderId) continue;
      const decisions = await this.options.repository.listDecisions(scope, 100);
      if (decisions.some(item => item.evidenceIds.includes(latest.id) || (item.inputSnapshot as unknown as CollaborationSnapshot)?.observations?.some(observation => observation.id === latest.id))) continue;
      const config = await this.options.readConfig(appId, scope.chatId);
      if (!config?.listening) continue;
      const record = this.options.inboxStore && await readInboxRecord(this.options.inboxStore, appId, latest.messageId);
      if (record && (record.recalledAt || record.snippet !== undefined || record.event.chatId !== scope.chatId)) continue;
      const ref = (prefix: string) => latest.refs.find(item => item.startsWith(prefix))?.slice(prefix.length);
      const parentId = ref('dutydeck:parent:'), botOpenId = ref('dutydeck:self:');
      this.enqueue(scope, { config, observation: latest, ...(botOpenId ? { botOpenId } : {}), event: record?.event ?? { messageId: latest.messageId, chatId: scope.chatId, chatType: 'group', senderOpenId: latest.senderId, senderType: latest.senderKind === 'bot' ? 'app' : 'user', messageType: 'text', content: JSON.stringify({ text: latest.text }), threadId: latest.threadId, ...(parentId ? { parentId } : {}), createTime: latest.occurredAt, mentions: [] } });
    }
  }

  closeApp(appId: string) {
    this.dispatchers.delete(appId);
    this.dispatchAuthorizers.delete(appId);
    this.trustChecks.delete(appId);
    for (const [key, slot] of this.slots) {
      if ((JSON.parse(key) as [string, string])[0] !== appId) continue;
      slot.stopped = true; slot.pending = undefined; slot.merged = undefined;
      if (slot.timer) clearTimeout(slot.timer);
      slot.timer = undefined;
    }
    this.topics.close(appId);
  }

  close(): Promise<void> {
    this.closed = true;
    this.topics.close();
    for (const appId of new Set([...this.slots.keys()].map(key => (JSON.parse(key) as [string, string])[0]))) this.closeApp(appId);
    const bootstrap = this.bootstrapper.close();
    return Promise.allSettled([bootstrap, ...this.active, ...[...this.slots.values()].flatMap(slot => slot.running ?? [])]).then(() => undefined);
  }

  /**
   * addressed：这条消息明确在叫本机器人（@、回复自己的请求等，不含命令）。这类短消息先看是不是改参与强度、
   * 问刚才为什么没回；是的话由这里直接回复，返回 handled，调用方不再往下处理。
   * ownedTopic：消息在本机器人接手的话题里，规则层据此直接接话。
   */
  handle(event: LarkMessageEvent, config: StoredLarkConfig, input: ObserveInput): Promise<{ enabled: boolean; instructions: string; handled?: boolean }> {
    if (this.closed) return Promise.resolve({ enabled: true, instructions: '' });
    return this.track(() => this.observe(event, config, input));
  }

  private async observe(event: LarkMessageEvent, config: StoredLarkConfig, input: ObserveInput): Promise<{ enabled: boolean; instructions: string; handled?: boolean }> {
    if (event.chatType !== 'group') return { enabled: false, instructions: '' };
    const scope = { appId: config.appId, chatId: event.chatId };
    const self = Boolean(input.botOpenId && event.senderOpenId === input.botOpenId);
    const bot = event.senderType === 'app' || event.senderType === 'bot' || self;
    const human = !bot && Boolean(event.senderOpenId);
    // 受信机器人没 @ 的消息和真人一样交给判定；观察里 senderKind 如实记为 bot，另用 refs 标记受信。自己的消息永不判定。
    const trusted = bot && !self && input.trustedBot === true;
    // 漏接、误插和改档短语与参与模式无关：只在 @ 时的群也要能在群里改回来。
    let intrusive = false;
    let parsedContent: Awaited<ReturnType<typeof parseLarkMessageContent>> | undefined;
    if (human) {
      parsedContent = await parseLarkMessageContent(event.messageType, event.content, { messageId: larkMessageAnchor(event) }).catch(() => undefined);
      const text = parsedContent?.text ?? '';
      const result = event.messageType === 'interactive' || parsedContent?.commandPrefix !== undefined
        ? { handled: false, intrusive: false } : await this.corrections(scope, event, config, text, input);
      if (result.handled) return { enabled: true, instructions: '', handled: true };
      intrusive = result.intrusive;
      // topic 场景包同样与参与模式无关；@ 本机器人的、它已接手的话题照常处理，不另外补充。
      if (!intrusive && !input.explicit && !input.addressed && !input.ownedTopic && parsedContent?.commandPrefix === undefined) {
        await this.topics.observe(scope, event, config, text, input.botOpenId).catch(error => this.options.log?.warn({ error, scope, messageId: event.messageId }, '话题场景匹配失败'));
      }
    } else if (bot && !self) {
      // 场景包和接话人声明同样与参与模式无关：只在 @ 时的群也能开场景包。
      await this.botDuty(scope, event, config, input.botOpenId).catch(error => this.options.log?.warn({ error, scope, messageId: event.messageId }, '处理机器人消息的分工失败'));
    }
    const settings = await this.options.repository.getSettings(scope);
    if (settings.participation === 'off') return { enabled: false, instructions: settings.instructions, ...(intrusive ? { handled: true } : {}) };
    if (!await this.options.authorize(scope, undefined, 'observe')) { await this.noteDisposition(scope, { event }, 'access_denied'); return { enabled: true, instructions: '', ...(intrusive ? { handled: true } : {}) }; }
    const now = this.now().toISOString();
    const missing: string[] = [];
    let text = '';
    try {
      const parsed = parsedContent ?? await parseLarkMessageContent(event.messageType, event.content, { messageId: larkMessageAnchor(event) });
      text = parsed.text;
      if (parsed.resources.length) missing.push('resource_binary_not_loaded');
    } catch { missing.push('message_parse_failed'); }
    if (text.length > 16000) missing.push('text_truncated');
    if (!event.createTime) missing.push('event_time_unavailable');
    // model 场景包（H1）：没 @ 的真人消息才交给判定，命中的包记在观察 refs 里。
    const scenarioRef = human && !input.explicit && !intrusive ? await this.matchModelScenario(scope, event, config, text, settings, input.botOpenId) : undefined;
    const result = await this.options.repository.observe({ scope, source: 'lark.message', eventId: event.messageId,
      occurredAt: observationTime(event.createTime, '1970-01-01T00:00:00.000Z'), receivedAt: now, senderId: event.senderOpenId,
      senderKind: bot ? 'bot' : event.senderOpenId ? 'human' : 'system', threadId: event.threadId, messageId: larkMessageAnchor(event),
      text: text.slice(0, 16_000), refs: [larkMessageAnchor(event), ...(event.parentId ? [event.parentId] : []), ...(input.explicit ? ['dutydeck:explicit'] : []),
        ...(input.botOpenId ? [`dutydeck:self:${input.botOpenId}`] : []), ...(trusted ? [TRUSTED_BOT_REF] : []),
        ...(event.parentId ? [`dutydeck:parent:${event.parentId}`] : []), ...(input.ownedTopic ? [OWNED_TOPIC_REF] : []), ...(scenarioRef ? [`${SCENARIO_REF_PREFIX}${scenarioRef}`] : []),
        ...new Set(event.mentions.map(mention => `dutydeck:mention:${!input.botOpenId || !mention.openId ? 'unknown' : mention.openId === input.botOpenId ? 'self' : 'other'}`))], origin: 'live', missing });
    // Bootstrap can run alongside explicit requests, but is awaited before ambient decisions.
    if (input.explicit) void this.bootstrapper.ensure(scope).catch(error => this.options.log?.warn({ error, scope }, '群上下文补读失败'));
    // 「没问你」之类的回复记下误插后照常留作群材料，但不再交给判定或 Agent。
    if (intrusive) return { enabled: true, instructions: settings.instructions, handled: true };
    if ((result.created || result.changed) && !input.explicit && (human || trusted)) {
      this.enqueue(scope, { event, config, observation: result.observation, ...(input.botOpenId ? { botOpenId: input.botOpenId } : {}) });
    }
    return { enabled: true, instructions: settings.instructions };
  }

  /**
   * 没 @ 的真人消息命中哪个 model 场景包：只在按需、积极档；作用域、绑定和匹配规则同 direct 包。
   * 多个命中时按包 id 取第一个，其余只记诊断；匹配正则或 provider 出错的包，这条消息不算命中。
   */
  private async matchModelScenario(scope: CollaborationScope, event: LarkMessageEvent, config: StoredLarkConfig, text: string, settings: CollaborationSettings, botOpenId?: string): Promise<string | undefined> {
    if (!activeModes.has(await this.level(scope, settings))) return undefined;
    const open = this.scenarios.model(config, await this.options.repository.getDuty(scope));
    if (!open.length) return undefined;
    const message = humanScenarioMessage(event, text, botOpenId);
    let chosen: string | undefined;
    for (const { entry, binding } of open) {
      const matched = await this.scenarios.match(entry, binding, message, { scope, cwd: config.workspace });
      if (!matched.matched) continue;
      if ('abstained' in matched) { this.options.log?.warn({ scope, messageId: event.messageId, scenario: entry.pack.id, reason: matched.abstained }, '场景包匹配出错，这条消息不算命中'); continue; }
      if (chosen) { this.options.log?.warn({ scope, messageId: event.messageId, scenario: entry.pack.id, chosen }, '同一条消息命中了多个场景包，只用包 id 排在最前的'); continue; }
      chosen = entry.pack.id;
    }
    return chosen;
  }

  private async noteDisposition(scope: CollaborationScope, pending: Pick<Pending, 'event'>, reason: Disposition['reason'], decisionId?: string, detail?: string) {
    if (this.options.inboxStore) await annotateDisposition(this.options.inboxStore, scope.appId, pending.event.messageId, { schemaVersion: 1, reason, ...(decisionId ? { decisionId } : {}), ...(detail ? { detail: detail.slice(0, 500) } : {}) }, this.options.log);
  }

  private enqueue(scope: CollaborationScope, pending: Pending) {
    if (this.closed) return;
    const key = keyFor(scope);
    let slot = this.slots.get(key);
    if (!slot || slot.stopped && !slot.running) { slot = { stopped: false }; this.slots.set(key, slot); }
    if (slot.stopped) return;
    if (slot.pending && this.options.inboxStore) void annotateDisposition(this.options.inboxStore, scope.appId, slot.pending.event.messageId, { schemaVersion: 1, reason: 'participation_merged', mergedInto: pending.event.messageId }, this.options.log).catch(error => this.options.log?.warn({ error }, '记录消息合并失败'));
    if (slot.pending) {
      (slot.merged ??= []).push(slot.pending);
      if (slot.merged.length > MERGED_LIMIT) slot.merged.shift();
    }
    slot.pending = pending;
    if (slot.timer) clearTimeout(slot.timer);
    if (!slot.running) {
      slot.timer = setTimeout(() => { slot!.timer = undefined; void this.drain(scope, slot!).catch(error => (this.options.log ?? console).warn({ error, scope }, '群参与后台处理失败')); }, this.options.debounceMs ?? 500);
      slot.timer.unref();
    }
  }

  /** 不等话题安静，马上判断 topic 场景包正在等的话题。 */
  flushTopics() { return this.topics.flush(); }

  async flush(scope: CollaborationScope) {
    const slot = this.slots.get(keyFor(scope));
    if (!slot) return;
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = undefined;
    await this.drain(scope, slot);
  }

  private async drain(scope: CollaborationScope, slot: Slot): Promise<void> {
    if (slot.running) return slot.running;
    const run = (async () => {
      while ((slot.pending || slot.merged?.length) && !slot.stopped) {
        for (const merged of slot.merged?.splice(0) ?? []) {
          if (slot.stopped) break;
          try { await this.decideMerged(scope, merged, slot); }
          catch (error) { this.options.log?.warn({ error, scope, messageId: merged.event.messageId }, '被合并消息的规则判定失败'); }
        }
        const pending = slot.pending; slot.pending = undefined;
        if (!pending || slot.stopped) continue;
        try { await this.decide(scope, pending, slot); }
        catch (error) {
          if (this.options.inboxStore) await annotateDisposition(this.options.inboxStore, scope.appId, pending.event.messageId, { schemaVersion: 1, reason: 'participation_failed' }, this.options.log);
          this.options.log?.warn({ error, scope }, '群参与判定失败，保持静默');
        }
      }
    })();
    slot.running = run;
    try { await run; } finally { slot.running = undefined; }
  }

  private async current(scope: CollaborationScope, snapshot: CollaborationSnapshot, slot: Slot, deliver = false, accepted = false) {
    if (this.closed || slot.stopped || !(await this.options.readConfig(scope.appId, scope.chatId))?.listening || !await this.options.authorize(scope, undefined, 'observe')) return false;
    if (snapshot.teamContext && await this.teamContextAllowed(scope, snapshot.teamContext) !== true) return false;
    // 判定用到的 model 场景包在投递前再看一次绑定：判定期间群里关掉了，这一条就不发。
    if (deliver && snapshot.scenario?.status === 'used' && !await this.scenarioOpen(scope, snapshot.scenario.packId)) return false;
    const current = await this.options.repository.snapshot(scope, 30);
    return (accepted || current.contextRevision === snapshot.contextRevision) && current.settings.revision === snapshot.settings.revision
      && current.settings.participation !== 'off' && (!deliver || activeModes.has(current.settings.participation) && !current.settings.notificationsPaused
        && await this.options.authorize(scope, 'policy:group-participation', 'deliver')) && !this.closed && !slot.stopped;
  }

  private async scenarioOpen(scope: CollaborationScope, packId: string): Promise<boolean> {
    const config = await this.options.readConfig(scope.appId, scope.chatId);
    return Boolean(config) && this.scenarios.model(config!, await this.options.repository.getDuty(scope)).some(item => item.entry.pack.id === packId);
  }

  /**
   * 返回拦截理由，通过则返回 undefined。
   * 只统计真正跑过模型的判定：被闸门挡下的记录不计入，否则一旦超限就再也降不回来。
   */
  private async decisionBudget(scope: CollaborationScope, limit: number): Promise<string | undefined> {
    const since = this.now().getTime() - HOUR_MS;
    const recent = await this.options.repository.listDecisions(scope, DECISION_WINDOW_LIMIT);
    const used = countDecisionUsage(recent, since);
    // 列表被截断且最旧一条仍在窗口内时，窗口没有读全，用量只会被低估，按超限处理。
    // 上限 500 同时是 maxDecisionsPerHour 的最大值，所以走到这一步时用量本来就已经超配置。
    if (listWindowIncomplete(recent, since)) {
      return `判定预算窗口不完整：最近 ${DECISION_WINDOW_LIMIT} 条判定都落在本小时内`;
    }
    return used >= limit ? `判定预算已用尽：本小时 ${used}/${limit}` : undefined;
  }

  noteHumanMessage(appId: string, event: Pick<LarkMessageEvent, 'chatId' | 'threadId'>) {
    return this.botTurns.noteHumanMessage(appId, event);
  }

  guardBotTurn(event: LarkMessageEvent, config: StoredLarkConfig, input: BotTurnInput): Promise<BotTurnGate> {
    return this.botTurns.guardBotTurn(event, config, input);
  }

  private async decide(scope: CollaborationScope, pending: Pending, slot: Slot) {
    const repo = this.options.repository;
    const settings = await repo.getSettings(scope);
    if (this.closed || slot.stopped || settings.participation === 'off') { await this.noteDisposition(scope, pending, 'participation_stale'); return; }
    const config = await this.options.readConfig(scope.appId, scope.chatId);
    if (!config?.listening) { await this.noteDisposition(scope, pending, 'listening_disabled'); return; }
    if (await this.topicMuted(scope, pending)) return;
    // 规则层先判：不调模型，不占判定预算和成本上限。这一轮只查父消息、话题根和群成员（有缓存），
    // 要翻最近消息的规则放到闸门之后，免得预算用满时每条消息还去读一次群历史。
    const facts = await this.facts.ruleFacts(scope, pending, config, resolveParticipation({ mentionPolicy: config.mentionPolicy, participation: settings.participation }).level);
    const outcome = await evaluateParticipation<CollaborationSnapshot, void>({
      botNames: botNamesOf(config), roleScope: config.roleScope,
      early: { trigger: pending.observation, owned: ownedItems(await repo.listMandates(scope), []), facts },
      gate: () => this.decisionGate(scope, pending, settings),
      enrich: async () => {
        await this.bootstrapper.ensure(scope);
        const full = await this.readers.snapshot(scope, pending.observation);
        if (full.settings.participation === 'off' || !await this.current(scope, full, slot)) return undefined;
        const trigger = full.observations.find(item => item.messageId === larkMessageAnchor(pending.event) && item.origin === 'live' && decidableSender(item));
        if (!trigger) return undefined;
        // 第二轮规则：补上最近发言（续问、「这个任务」）和事项名称。
        const merged: RuleFacts = { ...facts, ...await this.facts.recentFacts(config, pending, full) };
        // 命中的 model 包取上下文材料并冻结进快照；没取到就撤销这个包的影响，晚期规则按没有它重新求值。
        const scenario = merged.scenarioMatched ? await this.scenarioSnapshot(scope, config, pending, merged.scenarioMatched) : undefined;
        if (scenario?.status !== 'used') delete merged.scenarioMatched;
        return { trigger, owned: ownedItems(full.mandates, full.followups), facts: merged, context: scenario ? { ...full, scenario } : full };
      },
      model: (round, full) => this.decideByModel(scope, pending, slot, config, round!.trigger, round!.facts, full!)
    });
    if (outcome.kind === 'rule') await this.decideByRule(scope, pending, slot, outcome.verdict, outcome.facts, outcome.context, config);
  }

  /** 去抖时被后一条并掉的消息：只跑早期规则，不调模型；明确在叫我的照常交给执行，其余不记判定，去向仍是已合并。 */
  private async decideMerged(scope: CollaborationScope, pending: Pending, slot: Slot) {
    const repo = this.options.repository;
    const settings = await repo.getSettings(scope);
    if (this.closed || slot.stopped || settings.participation === 'off') return;
    const config = await this.options.readConfig(scope.appId, scope.chatId);
    if (!config?.listening || await this.topicMuted(scope, pending)) return;
    const facts = await this.facts.ruleFacts(scope, pending, config, resolveParticipation({ mentionPolicy: config.mentionPolicy, participation: settings.participation }).level);
    const verdict = evaluateParticipationRules(ruleContextOf(pending.observation, ownedItems(await repo.listMandates(scope), []), botNamesOf(config), facts, config.roleScope));
    if (verdict?.action === 'addressed' && explicitRules.has(verdict.rule)) await this.decideByRule(scope, pending, slot, verdict, facts, undefined, config);
  }

  /** 命中的 model 包的冻结内容：调上下文来源（截止时间和字数按包声明封顶），失败时返回 abstained。包已经关掉时返回 undefined。 */
  private async scenarioSnapshot(scope: CollaborationScope, config: StoredLarkConfig, pending: Pending, packId: string): Promise<CollaborationScenarioSnapshot | undefined> {
    const open = this.scenarios.model(config, await this.options.repository.getDuty(scope)).find(item => item.entry.pack.id === packId);
    if (!open) return undefined;
    const { entry, binding } = open;
    const limits = scenarioContextLimits(entry.pack);
    const result = entry.pack.context ? await entry.providers.get(entry.pack.context.provider)!.context({ scope, cwd: config.workspace,
      message: humanScenarioMessage(pending.event, pending.observation.text, pending.botOpenId), params: binding.params, maxChars: limits.maxChars }, limits.timeoutMs) : undefined;
    let skills: CollaborationScenarioSnapshot['skills'];
    try { skills = await freezeScenarioSkills(entry, scope, config.workspace ?? process.cwd()); }
    catch (error) { return { packId: entry.pack.id, title: entry.pack.title, version: entry.pack.version, digest: entry.digest, status: 'abstained', reason: `Required scenario SOP unavailable: ${String(error)}`.slice(0, 2000) }; }
    const scenario = freezeScenario({ entry, scope, skills, at: this.now().toISOString(), ...(result ? { result } : {}) });
    if (scenario.status === 'abstained') this.options.log?.warn({ scope, messageId: pending.event.messageId, scenario: packId, reason: scenario.reason }, '场景包没取到材料，这条消息按没有这个包判定');
    return scenario;
  }

  /** model 场景 act 的执行内容：校验收养字段指向的判定记录后取冻结内容；对不上时按没有场景处理并记诊断。 */
  async scenarioExecution(scope: CollaborationScope, adoption: Extract<LarkScenarioAdoption, { mode: 'model' }>, messageId: string): Promise<ModelScenarioExecution | undefined> {
    const execution = modelScenarioExecution(await this.options.repository.getDecision(scope, adoption.decisionId), { scope, messageId, packId: adoption.packId });
    if (typeof execution !== 'string') return execution;
    this.options.log?.warn({ scope, messageId, decisionId: adoption.decisionId, scenario: adoption.packId, reason: execution }, '场景收养字段和判定记录对不上，按没有场景处理');
    return undefined;
  }

  /** 成本上限或判定预算用满时留痕并返回 true：这一轮不再判定。 */
  private async decisionGate(scope: CollaborationScope, pending: Pick<Pending, 'event'> & { observation: Pick<CollaborationObservation, 'id'> }, settings: CollaborationSettings): Promise<boolean> {
    const repo = this.options.repository;
    // 成本上限用满后判定也不再跑；群里的说明由用量账本发一次。留痕与预算闸门一样按小时分桶。
    const refusal = await this.options.usageRefusal?.(scope);
    if (refusal) {
      if (this.options.inboxStore) await annotateDisposition(this.options.inboxStore, scope.appId, pending.event.messageId, { schemaVersion: 1, reason: 'participation_usage_cap', detail: refusal.slice(0, 500) }, this.options.log);
      await repo.recordDecision({ id: `decision_usage_cap_${digest([scope, Math.floor(this.now().getTime() / HOUR_MS)])}`, scope, contextRevision: 0, policyVersion: settings.policyVersion,
        action: 'silent', reason: refusal, evidenceIds: [pending.observation.id], status: 'suppressed', inputSnapshot: { gate: USAGE_CAP_GATE }, createdAt: this.now().toISOString() });
      return true;
    }
    // 判定本身要花一次模型调用，observe 影子模式同样花。闸门必须在调用之前，
    // 否则每条新消息都会先付费再被发言预算挡下。
    const gate = await this.decisionBudget(scope, settings.maxDecisionsPerHour);
    if (gate) {
      if (this.options.inboxStore) await annotateDisposition(this.options.inboxStore, scope.appId, pending.event.messageId, { schemaVersion: 1, reason: 'participation_budget', detail: gate.slice(0, 500) }, this.options.log);
      // 留痕让用量可见，但按小时分桶而不是按 contextRevision：recordDecision 遇到已存在的 id 直接返回，
      // 所以每群每小时最多写一条。否则超限期间每条消息都写一条，闸门记录会把 500 条统计窗口占满。
      const gateId = `decision_gate_${digest([scope, Math.floor(this.now().getTime() / HOUR_MS)])}`;
      await repo.recordDecision({ id: gateId, scope, contextRevision: 0, policyVersion: settings.policyVersion,
        action: 'silent', reason: gate, evidenceIds: [pending.observation.id], status: 'suppressed', inputSnapshot: { gate: DECISION_BUDGET_GATE }, createdAt: this.now().toISOString() });
      return true;
    }
    return false;
  }

  /** 规则拿不准：调模型判定，再按结论回复或转执行。 */
  private async decideByModel(scope: CollaborationScope, pending: Pending, slot: Slot, config: StoredLarkConfig, trigger: CollaborationObservation, facts: RuleFacts, full: CollaborationSnapshot) {
    const repo = this.options.repository;
    // 交给模型的材料只留当前消息、最近 20 条、本机器人最近的发言和事项标题，控制在 8000 字以内。
    let snapshot = decisionInput(full, trigger.id);
    const id = decisionIdOf(scope, trigger.id, snapshot);
    if (await repo.getDecision(scope, id)) return;
    const modelFacts = memberFacts(facts);
    const meta: CollaborationDeciderMeta = {
      kind: 'model',
      trigger: triggerMeta(trigger),
      ...(Object.keys(facts).length ? { facts: compactFacts(facts) } : {}),
      ...(config.roleTitle ? { roleTitle: config.roleTitle } : {}),
      ...(config.roleScope ? { roleScope: config.roleScope } : {})
    };
    let result: ParticipationResult;
    let inputSnapshot: Record<string, unknown> = { ...snapshot, [DECIDER_META_KEY]: meta };
    const started = Date.now();
    try {
      if (this.closed || slot.stopped) return;
      try { result = parseParticipationResult(JSON.stringify(await this.options.decider.decide(config, snapshot, trigger.id, modelFacts)), snapshot, trigger.id); }
      finally { meta.durationMs = Date.now() - started; }
      if (result.action === 'reply' && result.teamQuery && this.options.readTeamContext) {
        if (!await this.current(scope, snapshot, slot)) return;
        // A second budget check covers configuration changes while the classifier ran.
        if (await this.options.usageRefusal?.(scope)) return;
        try {
          const teamContext = await withLarkContextReadTimeout(this.options.readTeamContext(scope, result.teamQuery), '团队上下文读取', teamContextTimeoutMs);
          snapshot = participationInput({ ...snapshot, teamContext });
          // Host-selected evidence is frozen with the accepted local trigger; this
          // also keeps uncertain-send deduplication stable across team queries.
          result = { ...result, evidenceIds: [...new Set([...result.evidenceIds, ...(snapshot.teamContext?.observations ?? []).map(item => item.id)])].slice(0, 30) };
        } catch (error) {
          snapshot = { ...snapshot, bootstrap: { ...snapshot.bootstrap, scope, status: 'partial', updatedAt: this.now().toISOString(), missing: [...new Set([...(snapshot.bootstrap?.missing ?? []), 'team_context_unavailable'])] } };
          this.options.log?.warn({ error, scope }, '团队上下文检索暂不可用');
        }
        inputSnapshot = { ...snapshot, [DECIDER_META_KEY]: meta };
      }
    } catch (error) {
      if (this.options.inboxStore) await annotateDisposition(this.options.inboxStore, scope.appId, pending.event.messageId, { schemaVersion: 1, reason: 'participation_failed', decisionId: id }, this.options.log);
      await repo.recordDecision({ id, scope, contextRevision: snapshot.contextRevision, policyVersion: snapshot.settings.policyVersion, action: 'silent', reason: `Decision unavailable: ${error instanceof Error ? error.message.slice(0, 1500) : 'unknown'}`, evidenceIds: [trigger.id], status: 'failed', inputSnapshot, createdAt: this.now().toISOString() });
      return;
    }
    const decision: CollaborationDecision = { id, scope, contextRevision: snapshot.contextRevision, policyVersion: snapshot.settings.policyVersion,
      action: result.action, reason: result.reason, evidenceIds: result.evidenceIds, status: 'candidate', inputSnapshot, createdAt: this.now().toISOString() };
    await repo.recordDecision(decision);
    if (result.action === 'silent' && this.options.inboxStore) await annotateDisposition(this.options.inboxStore, scope.appId, pending.event.messageId, { schemaVersion: 1, reason: 'participation_silent', decisionId: id, detail: result.reason.slice(0, 500) }, this.options.log);
    if (!activeModes.has(snapshot.settings.participation)) { await this.noteDisposition(scope, pending, 'participation_observe_only', id); return; }
    if (!await this.current(scope, snapshot, slot)) { await this.noteDisposition(scope, pending, 'participation_stale', id); await repo.updateDecision(scope, id, { status: 'suppressed' }); return; }
    let updated: CollaborationSnapshot | undefined;
    try { updated = await this.applyUpdates(scope, pending, trigger, snapshot, result, slot); }
    catch { await repo.updateDecision(scope, id, { status: 'failed' }); return; }
    if (!updated) { await this.noteDisposition(scope, pending, 'participation_stale', id); await repo.updateDecision(scope, id, { status: 'suppressed' }); return; }
    snapshot = updated;
    if (result.action !== 'reply') {
      // 模型 act 只请求人工确认；确认前不交给执行器。
      if (result.action === 'act') await this.dispatch(scope, pending, trigger, snapshot, result.evidenceIds, id, slot, false,
        snapshot.scenario?.status === 'used' ? { mode: 'model', packId: snapshot.scenario.packId, decisionId: id } : undefined);
      return;
    }
    if (!await this.current(scope, snapshot, slot, true)) { await this.noteDisposition(scope, pending, 'participation_stale', id); await repo.updateDecision(scope, id, { status: 'suppressed' }); return; }
    if (await this.trustRevoked(scope, pending, trigger, id) || await this.topicMuted(scope, pending, id)) return;
    const actions = await repo.listActions(scope, COLLABORATION_LIST_LIMIT);
    if (this.proactiveBudgetExhausted(actions, snapshot.settings.maxProactivePerHour)) { await this.noteDisposition(scope, pending, 'participation_reply_budget', id); await repo.updateDecision(scope, id, { status: 'suppressed' }); return; }
    // Keep uncertain/in-flight delivery deduplicated. A completed answer must not
    // suppress a different human question that happens to cite the same source.
    // The trigger proves who asked; adding it must not defeat deduplication of uncertain sends for the same material.
    // 场景材料（如 runbook 段落）的 id 不随消息变：和当前消息一样不算进去，免得一次结果未知的回复挡住别人问到同一段的问题。
    const scenarioIds = new Set(scenarioObservations(snapshot).map(item => item.id));
    const materialIds = result.evidenceIds.filter(id => id !== trigger.id && !scenarioIds.has(id));
    const notificationKey = digest([(materialIds.length ? materialIds : result.evidenceIds).slice().sort(), pending.event.threadId ?? scope.chatId]);
    const inputDigest = digest([notificationKey, id]);
    for (const item of actions) {
      if (item.kind !== 'participation.reply' || item.status === 'suppressed' || item.status === 'failed'
        || item.status === 'succeeded' && item.payload.messageId !== pending.event.messageId) continue;
      let duplicate = item.payload.notificationKey === notificationKey;
      // Older pending receipts included their trigger in the key. Normalize the
      // persisted decision too so an upgrade cannot retry an uncertain send.
      if (!duplicate && item.status !== 'succeeded' && typeof item.payload.decisionId === 'string') {
        const previous = await repo.getDecision(scope, item.payload.decisionId);
        const observations = previous?.inputSnapshot?.observations;
        const previousTrigger = Array.isArray(observations) ? observations.find(observation => observation.messageId === item.payload.messageId) : undefined;
        if (previous && previousTrigger) {
          const previousScenarioIds = new Set(scenarioObservations(previous.inputSnapshot as unknown as CollaborationSnapshot).map(item => item.id));
          const previousMaterials = previous.evidenceIds.filter(id => id !== previousTrigger.id && !previousScenarioIds.has(id));
          duplicate = digest([(previousMaterials.length ? previousMaterials : previous.evidenceIds).slice().sort(), previousTrigger.threadId ?? scope.chatId]) === notificationKey;
        }
      }
      if (duplicate) { await this.noteDisposition(scope, pending, 'participation_duplicate', id); await repo.updateDecision(scope, id, { status: 'suppressed' }); return; }
    }
    const actionId = `reply_${digest([id, inputDigest])}`;
    const begun = await repo.beginAction({ id: actionId, scope, kind: 'participation.reply', requesterId: 'policy:group-participation', inputDigest,
      contextRevision: snapshot.contextRevision, payload: { notificationKey, decisionId: id, messageId: pending.event.messageId, settingsRevision: snapshot.settings.revision } });
    if (!begun.created) { await this.noteDisposition(scope, pending, 'participation_duplicate', id); return; }
    if (!await this.current(scope, snapshot, slot, true)) {
      await repo.updateAction(scope, actionId, { expectedRevision: begun.action.revision, status: 'suppressed' });
      await this.noteDisposition(scope, pending, 'participation_stale', id); await repo.updateDecision(scope, id, { status: 'suppressed' }); return;
    }
    // Once accepted, freeze the input. Unrelated new observations must not swallow an acknowledged request.
    let action = begun.action;
    let acknowledgement: CollaborationAction | undefined;
    let providerStarted = false;
    try {
      const config = await this.options.readConfig(scope.appId, scope.chatId);
      if (!config || !await this.current(scope, snapshot, slot, true, true)) {
        throw new RuntimeError('COLLABORATION_DELIVERY_SUPPRESSED', 'Listener or authorization changed before acceptance', 409);
      }
      acknowledgement = await this.feedback.acknowledge(scope, larkMessageAnchor(pending.event), actionId, config);
      if (!await this.current(scope, snapshot, slot, true, true)) {
        throw new RuntimeError('COLLABORATION_DELIVERY_SUPPRESSED', 'Listener or authorization changed before generation', 409);
      }
      let response: string;
      let generationError: string | undefined;
      try {
        response = parseParticipationResponse(JSON.stringify({ response: await this.options.decider.respond(config, snapshot, result, trigger.id) }));
      } catch (error) {
        generationError = error instanceof Error ? error.message.slice(0, 1000) : 'Reply generation failed';
        // 判定之后成本刚好用满：如实说明上限，「稍后重试」在调高上限或下月之前都不会成功。
        response = error instanceof RuntimeError && ['USAGE_CAP_EXCEEDED', 'USAGE_BACKGROUND_CAP_EXCEEDED'].includes(error.code) ? error.message : '这次回复生成失败，请稍后重试。';
      }
      if (!generationError && trigger.senderKind !== 'bot' && this.options.polishReply) {
        response = await this.options.polishReply(config, response, actionId, scope.chatId);
      }
      await repo.updateDecision(scope, id, { status: generationError ? 'failed' : 'candidate', response });
      action = await repo.updateAction(scope, actionId, { expectedRevision: action.revision, status: 'sending' });
      const send = async () => {
        // Shared group delivery serialization may wait: recheck inside the acquired guard.
        if (!await this.current(scope, snapshot, slot, true, true) || !await this.triggerTrusted(scope, trigger)) {
          throw new RuntimeError('COLLABORATION_DELIVERY_SUPPRESSED', 'Context or authorization changed before delivery', 409);
        }
        const config = await this.options.readConfig(scope.appId, scope.chatId);
        if (await this.topicMuted(scope, pending)) throw new RuntimeError('COLLABORATION_DELIVERY_SUPPRESSED', 'Topic muted before delivery', 409);
        if (this.closed || slot.stopped || !config?.listening) throw new RuntimeError('COLLABORATION_DELIVERY_SUPPRESSED', 'Listener stopped before delivery', 409);
        providerStarted = true;
        return this.options.serviceFor(config).replyText({ messageId: larkMessageAnchor(pending.event), replyInThread: true, text: response, idempotencyKey: actionId.slice(0, 50) });
      };
      const sent = await (this.options.withDelivery ? this.options.withDelivery(scope, actionId, send) : send());
      await repo.updateAction(scope, actionId, { expectedRevision: action.revision, status: 'succeeded', receipt: sent.messageId, ...(generationError ? { error: generationError } : {}) });
      await this.noteDisposition(scope, pending, 'participation_replied', id);
      await repo.updateDecision(scope, id, { status: generationError ? 'failed' : 'sent' });
    } catch (error) {
      const suppressed = !providerStarted && error instanceof RuntimeError && error.code === 'COLLABORATION_DELIVERY_SUPPRESSED';
      await repo.updateAction(scope, actionId, { expectedRevision: action.revision, status: suppressed ? 'suppressed' : providerStarted ? 'unknown' : 'failed', error: error instanceof Error ? error.message.slice(0, 1000) : 'Unknown delivery result' }).catch(() => undefined);
      await repo.updateDecision(scope, id, { status: suppressed ? 'suppressed' : 'failed' });
    } finally {
      if (acknowledgement) await this.feedback.clearAcknowledgement(acknowledgement);
    }
  }

  private proactiveBudgetExhausted(actions: ListedItems<CollaborationAction>, limit: number): boolean {
    const since = this.now().getTime() - HOUR_MS;
    const used = actions.filter(item => proactiveKinds.includes(item.kind) && ['intent', 'sending', 'succeeded', 'unknown'].includes(item.status) && Date.parse(item.createdAt) >= since).length;
    return listWindowIncomplete(actions, since) || used >= limit;
  }

  /**
   * 规则 addressed 直接走显式请求，不占主动额度；模型 act 先发确认卡，计入主动额度。
   * 没人确认就不执行；确认后以点击人的身份重新鉴权。
   * scenario 是用到了 model 场景包的 act：收养字段只带判定记录 id，执行时 coordinator 按它取冻结的指令和材料。
   */
  /**
   * 触发消息是机器人发的：按当前配置复核它是否仍受信。观察上的受信标记只是记录时的事实，
   * 判定到投递之间可能已被移出名单或关了群工具。没登记复核入口时按不受信处理。
   */
  private async triggerTrusted(scope: CollaborationScope, trigger: CollaborationObservation): Promise<boolean> {
    if (trigger.senderKind !== 'bot') return true;
    const check = this.trustChecks.get(scope.appId);
    const config = check && trigger.senderId ? await this.options.readConfig(scope.appId, scope.chatId) : undefined;
    return Boolean(config && await check!(config, scope.chatId, trigger.senderId!).catch(() => false));
  }

  /** 不再受信：这条判定按静默收尾，留下处置记录；返回 true 表示已挡下。 */
  private async trustRevoked(scope: CollaborationScope, pending: Pending, trigger: CollaborationObservation, id: string): Promise<boolean> {
    if (await this.triggerTrusted(scope, trigger)) return false;
    await this.noteDisposition(scope, pending, 'access_denied', id, '发这条消息的机器人已不再受信');
    await this.options.repository.updateDecision(scope, id, { status: 'suppressed' });
    return true;
  }

  /** 判定排队或进行期间话题被静音：不再判定、不回复、不起任务。返回 true 表示已挡下。 */
  private async topicMuted(scope: CollaborationScope, pending: Pending, decisionId?: string): Promise<boolean> {
    if (!this.options.inboxStore || !await isTopicMuted(this.options.inboxStore, scope.appId, pending.event)) return false;
    await this.noteDisposition(scope, pending, 'topic_muted', decisionId);
    if (decisionId) await this.options.repository.updateDecision(scope, decisionId, { status: 'suppressed' });
    return true;
  }

  private async dispatch(scope: CollaborationScope, pending: Pending, trigger: CollaborationObservation, snapshot: CollaborationSnapshot, evidenceIds: string[], id: string, slot: Slot, addressed = false, scenario?: LarkScenarioAdoption) {
    const repo = this.options.repository;
    if (await this.trustRevoked(scope, pending, trigger, id) || await this.topicMuted(scope, pending, id)) return;
    const dispatch = this.dispatchers.get(scope.appId);
    if (!dispatch || !evidenceIds.includes(trigger.id) || !await this.current(scope, snapshot, slot, !addressed, addressed)
      || !addressed && this.proactiveBudgetExhausted(await repo.listActions(scope, COLLABORATION_LIST_LIMIT), snapshot.settings.maxProactivePerHour)) {
      await repo.updateDecision(scope, id, { status: 'suppressed' }); return;
    }
    const actionId = `${addressed ? 'addressed' : 'dispatch'}_${digest([id, pending.event.messageId])}`;
    const begun = await repo.beginAction({ id: actionId, scope, kind: addressed ? ADDRESSED_KIND : 'participation.dispatch', requesterId: 'policy:group-participation', inputDigest: digest([id, pending.event.messageId]),
      contextRevision: snapshot.contextRevision, payload: { decisionId: id, messageId: pending.event.messageId, ...(pending.event.senderOpenId ? { senderId: pending.event.senderOpenId } : {}) } });
    if (!begun.created) return;
    let action = await repo.updateAction(scope, actionId, { expectedRevision: begun.action.revision, status: 'sending' });
    try {
      const event: LarkMessageEvent = { ...pending.event, ...(scenario ? { scenario } : {}), authorization: {
        strength: addressed ? 'explicit' : 'inferred', via: addressed ? 'addressed' : 'participation_act',
        decisionId: id, policyVersion: snapshot.settings.policyVersion, evidenceIds
      } };
      if (addressed) await dispatch(event, pending.config);
      else {
        const card = await this.confirmations.request({ kind: ACT_CONFIRM_KIND, scope, requesterId: pending.event.senderOpenId!,
          replyTo: { messageId: larkMessageAnchor(pending.event), ...(pending.event.threadId ? { threadId: pending.event.threadId } : {}) },
          title: '待确认的任务', summary: `我打算处理这条请求：${compactText(trigger.text).slice(0, 200)}`,
          confirmLabel: '交给我处理', payload: { event: JSON.stringify(event), decisionId: id } });
        if (!card) throw new Error('确认卡未送达，没有执行');
        await this.noteDisposition(scope, pending, 'participation_confirmation', id);
      }
      action = await repo.updateAction(scope, actionId, { expectedRevision: action.revision, status: 'succeeded' });
      await repo.updateDecision(scope, id, { status: 'sent' });
    } catch (error) {
      // coordinator 可能已领取这条消息，结果以任务收件箱为准，这里只记为待核对。
      await repo.updateAction(scope, actionId, { expectedRevision: action.revision, status: 'unknown', error: error instanceof Error ? error.message.slice(0, 1000) : 'Dispatch result unknown' }).catch(() => undefined);
      await repo.updateDecision(scope, id, { status: 'failed' });
    }
  }

  /** 别的机器人发的消息：接话人声明照着同步；开着的 direct 场景包的来源发的消息按包处理。都不调模型。 */
  private async botDuty(scope: CollaborationScope, event: LarkMessageEvent, config: StoredLarkConfig, botOpenId?: string) {
    const duty = await this.options.repository.getDuty(scope);
    const direct = this.scenarios.direct(config, duty);
    if (!direct.length && event.messageType !== 'text') return;
    const text = await parseLarkMessageContent(event.messageType, event.content, { messageId: larkMessageAnchor(event) }).then(parsed => parsed.text, () => '');
    const announcement = responderAnnouncementOf(text);
    if (!announcement && !direct.length) return;
    const appId = await this.responders.senderAppId(config, event);
    if (!appId || appId === config.appId) return;
    if (announcement) { await this.responders.syncResponder(scope, duty, announcement, appId, event); return; }
    const message: ScenarioMessage = { messageId: event.messageId, chatId: event.chatId, ...(event.threadId ? { threadId: event.threadId } : {}), ...(event.rootId ? { rootId: event.rootId } : {}),
      senderKind: 'bot', senderAppId: appId, ...(event.senderOpenId ? { senderOpenId: event.senderOpenId } : {}), messageType: event.messageType, text,
      mentionsSelf: Boolean(botOpenId) && event.mentions.some(mention => mention.openId === botOpenId), mentionsOther: event.mentions.some(mention => !botOpenId || mention.openId !== botOpenId) };
    // 同一条消息命中多个包时按包 id 排序取第一个，其余只记诊断，不起任务也不写记录。
    let chosen: { entry: (typeof direct)[number]['entry']; matched: Extract<ScenarioMatch, { matched: true }> } | undefined;
    for (const { entry, binding } of direct) {
      const matched = await this.scenarios.match(entry, binding, message, { scope, cwd: config.workspace });
      if (!matched.matched) continue;
      if (chosen) { this.options.log?.warn({ scope, messageId: event.messageId, scenario: entry.pack.id, chosen: chosen.entry.pack.id }, '同一条消息命中了多个场景包，只处理包 id 排在最前的'); continue; }
      chosen = { entry, matched };
    }
    if (chosen) {
      const { entry, matched } = chosen;
      const key = keyFor(scope);
      await serialByKey(this.scenarioChain, key, () => runDirectScenario({
        repository: this.options.repository, now: () => this.now(), dispatch: this.dispatchers.get(scope.appId), service: this.options.serviceFor(config),
        level: () => this.level(scope), ...(this.options.log ? { log: this.options.log } : {}),
        ...(this.options.groupRules ? { requesterUnavailable: (requesterId: string) => this.options.groupRules!.requesterUnavailable(scope, requesterId) } : {})
      }, { entry, scope, event, config, self: { appId: config.appId, ...(botOpenId ? { openId: botOpenId } : {}) }, sender: { appId, ...(event.senderOpenId ? { openId: event.senderOpenId } : {}) }, text,
        ...('dedupeKey' in matched && matched.dedupeKey ? { dedupeKey: matched.dedupeKey } : {}), ...('abstained' in matched ? { abstained: matched.abstained } : {}) }));
    }
  }

  updateDuty(scope: CollaborationScope, patch: UpdateCollaborationDutyRequest, actorId: string): Promise<{ duty: CollaborationDuty; announced?: boolean }> {
    return this.responders.updateDuty(scope, patch, actorId);
  }

  previewScenario(scope: CollaborationScope, id: string, input: ScenarioPreviewInput): Promise<ScenarioPreview> {
    return this.scenarioAdmin.previewScenario(scope, id, input);
  }

  scenarioOverview(scope: CollaborationScope) {
    return this.scenarioAdmin.scenarioOverview(scope);
  }

  scenarioRecall(scope: CollaborationScope, config: StoredLarkConfig, input: Parameters<ParticipationScenarioAdmin['scenarioRecall']>[2]): Promise<LarkScenarioRecall | undefined> {
    return this.scenarioAdmin.scenarioRecall(scope, config, input);
  }
  /** 来自别的群的结论此刻还能不能给这一轮用。 */
  async recallStillVisible(appId: string, viewer: ConclusionViewer, recall: LarkScenarioRecall): Promise<boolean> {
    return !recall.reference || await this.options.conclusions?.stillVisible(appId, viewer, recall.reference).catch(() => false) === true;
  }
  /** 结果卡列出历史结论前重新核对来源群用。 */
  get conclusions() { return this.options.conclusions; }

  /** 记下规则层的结论；「在叫我」按一次显式 @ 交给执行路径，observe 模式只留记录。 */
  private async decideByRule(scope: CollaborationScope, pending: Pending, slot: Slot, verdict: RuleVerdict, facts: RuleFacts, full?: CollaborationSnapshot, config?: StoredLarkConfig) {
    const repo = this.options.repository;
    if (!full) {
      await this.bootstrapper.ensure(scope);
      full = await this.readers.snapshot(scope, pending.observation);
    }
    // 规则只看这一条消息本身，期间来了新消息也不影响结论，所以按已受理处理，不比对上下文版本。
    if (full.settings.participation === 'off' || !await this.current(scope, full, slot, false, true)) return;
    const trigger = full.observations.find(item => item.messageId === larkMessageAnchor(pending.event) && item.origin === 'live' && decidableSender(item));
    if (!trigger) return;
    const snapshot = decisionInput(full, trigger.id);
    const id = decisionIdOf(scope, trigger.id, snapshot);
    if (await repo.getDecision(scope, id)) return;
    const meta: CollaborationDeciderMeta = {
      kind: 'rule',
      rule: verdict.rule,
      trigger: triggerMeta(trigger),
      facts: compactFacts(facts),
      ...(config?.roleTitle ? { roleTitle: config.roleTitle } : {}),
      ...(config?.roleScope ? { roleScope: config.roleScope } : {})
    };
    await repo.recordDecision({ id, scope, contextRevision: snapshot.contextRevision, policyVersion: snapshot.settings.policyVersion,
      action: verdict.action === 'addressed' ? 'act' : 'silent', reason: verdict.reason, evidenceIds: [trigger.id], status: 'candidate',
      inputSnapshot: { ...snapshot, [DECIDER_META_KEY]: meta }, createdAt: this.now().toISOString() });
    if (verdict.action !== 'addressed' && this.options.inboxStore) await annotateDisposition(this.options.inboxStore, scope.appId, pending.event.messageId, { schemaVersion: 1, reason: 'participation_silent', decisionId: id, detail: verdict.reason.slice(0, 500) }, this.options.log);
    if (verdict.action === 'addressed' && activeModes.has(snapshot.settings.participation)) await this.dispatch(scope, pending, trigger, snapshot, [trigger.id], id, slot, true);
  }

  /**
   * 人类消息的即时处理：@ 本机器人时记漏接；没 @ 它、回复它的主动发言只说「没问你」记误插；在叫本机器人的短消息里
   * 有改档或「为什么没回」时直接回应。handled 表示已回应，intrusive 表示这是误插纠正，都不再交给判定或 Agent。
   */
  private async corrections(scope: CollaborationScope, event: LarkMessageEvent, config: StoredLarkConfig, text: string, input: { botOpenId?: string; addressed?: boolean }) {
    const warn = (message: string) => (error: unknown) => { this.options.log?.warn({ error, scope, messageId: event.messageId }, message); return false; };
    const mentioned = Boolean(input.botOpenId && event.mentions.some(mention => mention.openId === input.botOpenId));
    if (mentioned) await this.feedback.markMissed(scope, event).catch(warn('记录漏接失败'));
    const intrusive = !mentioned && intrusionCorrection(text) && await this.feedback.markIntrusive(scope, event, text).catch(warn('记录误插失败'));
    const handled = await this.intents.handleResponderIntent(scope, event, config, text, input).catch(warn('处理接话人短语失败'))
      || Boolean(input.addressed) && await this.intents.handleIntent(scope, event, config, text).catch(warn('处理参与强度短语失败'));
    return { handled, intrusive };
  }

  private async applyUpdates(scope: CollaborationScope, pending: Pending, trigger: CollaborationObservation, snapshot: CollaborationSnapshot, result: ParticipationResult, slot: Slot): Promise<CollaborationSnapshot | undefined> {
    for (const update of result.updates) {
      if (!update.evidenceIds.includes(trigger.id)) return undefined;
      const followup = snapshot.followups.find(item => item.id === update.followupId && item.revision === update.expectedRevision && item.status === 'open');
      if (!followup || !await this.options.authorize(scope, pending.event.senderOpenId, 'update', followup)) return undefined;
      if (update.steps && (update.steps.length !== followup.steps.length || update.steps.some(step => !followup.steps.some(old => old.id === step.id && old.label === step.label)) || new Set(update.steps.map(step => step.id)).size !== update.steps.length)) return undefined;
      if (!await this.current(scope, snapshot, slot)) return undefined;
      await this.options.repository.updateFollowup(scope, followup.id, { expectedRevision: followup.revision, ...(update.progress !== undefined ? { progress: update.progress } : {}), ...(update.steps ? { steps: update.steps } : {}), provenance: 'inferred', sourceRefs: [...new Set([...followup.sourceRefs, ...update.evidenceIds])].slice(-100) }, pending.event.senderOpenId!);
      // Account only for our own single state transition; any concurrent material change invalidates delivery.
      const after = participationInput(await this.options.repository.snapshot(scope, 30));
      const frozen = { ...(snapshot.teamContext ? { teamContext: snapshot.teamContext } : {}), ...(snapshot.scenario ? { scenario: snapshot.scenario } : {}) };
      if (after.contextRevision !== snapshot.contextRevision + 1) return { ...after, contextRevision: snapshot.contextRevision, ...(snapshot.scenario ? { scenario: snapshot.scenario } : {}) };
      snapshot = boundCollaborationSnapshot({ ...after, observations: snapshot.observations, ...frozen });
    }
    return snapshot;
  }
}
