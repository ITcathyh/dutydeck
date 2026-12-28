// topic 模式的场景包：真人在群里说起来源机器人发的通知，不管在话题里还是主聊天里，等大家安静下来，翻以前的群原话和插件给的材料，
// 有对方不知道又用得上的就补一句，没有就不出声。只回话，不起任务；每条通知每个包最多回一次。
//
// 和参与档位无关：群里关着旁听也生效，开了也只看和这类通知有关的话。选材料和提示词在 topic-materials.ts。

import { DECIDER_META_KEY, errorMessage, mapLimit, scenarioPolicyVersion, scenarioTriggerSources, withTimeout, type CollaborationDeciderMeta, type CollaborationScope, type ScenarioBinding, type TeamMemoryMessage } from '@dutydeck/shared';
import type { StoredLarkConfig } from '../../bots/config.js';
import { jsonSha256 as digest } from '../../platform/hash.js';
import type { RegisteredScenarioPack } from '../../plugins/scenario-registry.js';
import { withLarkContextReadTimeout } from '../agent-tools/context-read-timeout.js';
import type { LarkChatMessage } from '../api/client.js';
import { annotateDisposition } from '../inbox/disposition.js';
import { unwrapEditedTextContent } from '../inbox/edited-message.js';
import { larkMessageAnchor } from '../inbox/message-anchor.js';
import { parseLarkMessageContent } from '../inbox/message-content.js';
import { withoutSideMessages } from '../inbox/side-question.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { GroupParticipationOptions } from '../participation/types.js';
import { isTopicMuted } from '../session/topic-mute.js';
import type { LarkScenarios } from './group-scenarios.js';
import { humanScenarioMessage, scenarioContextLimits } from './model.js';
import { noteMaterials, parseTopicResult, pickTalk, talkMaterials, topicPrompt, type TopicLine, type TopicMaterial, type TopicResult } from './topic-materials.js';

/** 群原话的来源：团队记忆。能不能在这个群引用、来源群还算不算数，都由它判断。 */
export interface TopicTalk {
  recent(config: StoredLarkConfig, chatId: string): Promise<TeamMemoryMessage[]>;
  people(config: StoredLarkConfig, messages: readonly TeamMemoryMessage[]): Promise<{ names: Record<string, string>; chatNames: Map<string, string> }>;
  inject(config: StoredLarkConfig, chatId: string, question: string): Promise<string | undefined>;
}

interface TopicCalls {
  scenarios: LarkScenarios;
  now(): Date;
  isClosed(): boolean;
  track<T>(operation: () => Promise<T>): Promise<T>;
  /** 成本上限或判定预算用满时留痕并返回 true。 */
  gate(scope: CollaborationScope, event: LarkMessageEvent): Promise<boolean>;
  /** 每小时主动发言的额度用完了。 */
  exhausted(scope: CollaborationScope): Promise<boolean>;
}

type Pending = { scope: CollaborationScope; event: LarkMessageEvent; text: string; packId: string; botOpenId?: string };
/** 大家在说的那条通知，和最近说了什么。 */
type Talk = { notice: { messageId: string; at: number; text: string }; lines: TopicLine[] };
type Slot = { pending: Pending; timer?: NodeJS.Timeout; running?: Promise<void> };

/** 这么久没人再说话才判断：同事常常分几条说，也可能马上有人自己说出来。 */
const quietMs = 45_000;
/** 更早的消息是重启后补收的，大家多半已经往下说了。 */
const lateMs = 10 * 60_000;
const rootReads = { topics: 80, concurrency: 10, timeoutMs: 8_000, cached: 1_000 } as const;
/** 取群原话的总时限。大家已经安静下来，不急这几秒。 */
const quotesMs = 30_000;

/** 判定记录是 topic 包写的。没人叫机器人，所以不算「没接」，也不拿来标漏接。 */
export const isTopicRecord = (item: { inputSnapshot: Record<string, unknown> }): boolean => Boolean(item.inputSnapshot.topic);

export class TopicScenarios {
  private readonly slots = new Map<string, Slot>();
  /** 话题第一条和被引用消息的正文。机器人的消息不在群原话里，要向飞书读；发出后很少再变，留着不重复读。 */
  private readonly roots = new Map<string, string>();

  constructor(private readonly options: GroupParticipationOptions, private readonly calls: TopicCalls) {}

  /** 命中开着的包就开始等；同一个话题、或主聊天里有新消息就重新等。不影响这条消息原来的处理。 */
  async observe(scope: CollaborationScope, event: LarkMessageEvent, config: StoredLarkConfig, text: string, botOpenId?: string): Promise<void> {
    if (Number(event.createTime) < this.calls.now().getTime() - lateMs) return;
    const packId = await this.match(scope, event, config, text, botOpenId);
    if (!packId || this.calls.isClosed()) return;
    const key = JSON.stringify([scope.appId, scope.chatId, event.threadId ?? '']);
    const slot = this.slots.get(key) ?? {} as Slot;
    this.slots.set(key, slot);
    slot.pending = { scope, event, text, packId, ...(botOpenId ? { botOpenId } : {}) };
    clearTimeout(slot.timer);
    slot.timer = setTimeout(() => { void this.run(key, slot); }, this.options.topicQuietMs ?? quietMs);
    slot.timer.unref();
  }

  private async match(scope: CollaborationScope, event: LarkMessageEvent, config: StoredLarkConfig, text: string, botOpenId?: string): Promise<string | undefined> {
    const duty = await this.options.repository.getDuty(scope);
    const open = this.calls.scenarios.topic(config, duty);
    // 和 direct 包一样，多机器人群里只由接话人做。
    if (!open.length || duty.responder && duty.responder.appId !== scope.appId) return undefined;
    const message = humanScenarioMessage(event, text, botOpenId);
    for (const { entry, binding } of open) {
      const matched = await this.calls.scenarios.match(entry, binding, message, { scope, cwd: config.workspace });
      if (!matched.matched) continue;
      if (!('abstained' in matched)) return entry.pack.id;
      this.options.log?.warn({ scope, messageId: event.messageId, scenario: entry.pack.id, reason: matched.abstained }, '场景包匹配出错，这条消息不算命中');
    }
    return undefined;
  }

  /** 不等安静时间，马上判断。 */
  async flush(): Promise<void> {
    await Promise.all([...this.slots].map(([key, slot]) => { clearTimeout(slot.timer); return this.run(key, slot); }));
  }

  close(appId?: string): void {
    for (const [key, slot] of this.slots) {
      if (appId && slot.pending.scope.appId !== appId) continue;
      clearTimeout(slot.timer);
      this.slots.delete(key);
    }
  }

  private run(key: string, slot: Slot): Promise<void> {
    const { pending } = slot;
    // 等着的时候或判断途中又有人说话、机器人停了：这一次作废，新消息会再判。
    const stale = () => this.calls.isClosed() || this.slots.get(key) !== slot || slot.pending !== pending;
    slot.running = (slot.running ?? Promise.resolve()).then(() => stale() ? undefined : this.calls.track(() => this.judge(pending, stale)))
      .catch(error => { this.options.log?.warn({ error, scope: pending.scope, messageId: pending.event.messageId, scenario: pending.packId }, '话题背景补充失败，保持静默'); })
      .finally(() => { if (!stale()) this.slots.delete(key); });
    return slot.running;
  }

  /** 包此刻还开着、话题没被静音、机器人还在这个群工作。 */
  private async current(pending: Pending, action: 'observe' | 'deliver'): Promise<{ config: StoredLarkConfig; entry: RegisteredScenarioPack; binding: ScenarioBinding } | undefined> {
    const { scope, event, packId } = pending;
    const config = await this.options.readConfig(scope.appId, scope.chatId);
    if (!config?.listening || await this.options.authorizeTopic?.(scope, action) !== true) return undefined;
    if (this.options.inboxStore && await isTopicMuted(this.options.inboxStore, scope.appId, event)) return undefined;
    const open = this.calls.scenarios.topic(config, await this.options.repository.getDuty(scope)).find(item => item.entry.pack.id === packId);
    return open && { config, ...open };
  }

  private async judge(pending: Pending, stale: () => boolean): Promise<void> {
    const { scope, event, packId } = pending, repo = this.options.repository;
    const id = `decision_topic_${digest([scope, packId, event.messageId])}`;
    if (await repo.getDecision(scope, id)) return;
    const open = await this.current(pending, 'observe');
    if (!open) return;
    const { config, entry, binding } = open, { pack } = entry;
    const talk = await this.readTalk(config, pending, scenarioTriggerSources(pack, binding).map(source => source.appId));
    if (!talk || stale()) return;
    const actionId = `topic_${digest([scope, packId, talk.notice.messageId])}`;
    if (await repo.getAction(scope, actionId) || await this.calls.gate(scope, event)) return;
    const { materials, missing } = await this.materials(open, pending, talk);
    if (stale()) return;
    const settings = await repo.getSettings(scope);
    const meta: CollaborationDeciderMeta = { kind: materials.length ? 'model' : 'rule', ...(materials.length ? {} : { rule: 'topic_no_material' }),
      trigger: { id: event.messageId, messageId: event.messageId, ...(event.senderOpenId ? { senderId: event.senderOpenId } : {}), ...(event.threadId ? { threadId: event.threadId } : {}), text: pending.text.slice(0, 200) } };
    // 原话只留 7 天、撤回要跟着删，所以这里只记材料是哪几条，不记正文。
    const inputSnapshot = { scenario: { packId: pack.id, title: pack.title, version: pack.version, digest: entry.digest, status: 'used' as const }, [DECIDER_META_KEY]: meta,
      topic: { rootId: talk.notice.messageId, messages: talk.lines.length, missing, materials: materials.map(({ id, title, messageId, url }) => ({ id, title, ...(messageId ? { messageId } : {}), ...(url ? { url } : {}) })) } };
    const record = (result: Pick<TopicResult, 'reply' | 'reason'>, status: 'candidate' | 'failed') => repo.recordDecision({ id, scope, contextRevision: 0, policyVersion: scenarioPolicyVersion(pack.id, pack.version),
      action: result.reply ? 'reply' : 'silent', reason: result.reason.slice(0, 2_000), evidenceIds: [event.messageId], status, inputSnapshot, createdAt: this.calls.now().toISOString() });
    if (!materials.length) { await record({ reply: false, reason: `没有和这条通知有关的材料${missing.length ? `（${missing.join('；')}）` : ''}` }, 'candidate'); return; }
    let result: TopicResult;
    const started = Date.now();
    try {
      const prompt = topicPrompt({ pack, now: this.calls.now().getTime(), inThread: Boolean(event.threadId), notice: talk.notice, lines: talk.lines, materials });
      result = parseTopicResult(await this.options.decider.ask!(config, scope, prompt), materials);
      meta.durationMs = Date.now() - started;
    } catch (error) {
      meta.durationMs = Date.now() - started;
      await record({ reply: false, reason: `Decision unavailable: ${errorMessage(error)}` }, 'failed');
      return;
    }
    await record(result, 'candidate');
    if (!result.reply) return;
    // 暂停主动发言时照样判断，要说的话留在记录里，便于先看效果。
    if (stale() || !await this.current(pending, 'deliver') || await this.calls.exhausted(scope)) { await repo.updateDecision(scope, id, { status: 'suppressed', response: result.text }); return; }
    const cited = materials.find(item => result.sources.includes(item.id) && (item.url || item.messageId));
    const link = cited?.url ?? (cited?.messageId ? await this.options.serviceFor(config).getMessageLink?.(cited.messageId).catch(() => undefined) : undefined);
    await this.deliver(pending, stale, { actionId, id, text: `${result.text}${link ? `\n原话：${link}` : ''}`, revision: settings.revision });
  }

  private async deliver(pending: Pending, stale: () => boolean, input: { actionId: string; id: string; text: string; revision: number }): Promise<void> {
    const { scope, event } = pending, { actionId, id, text } = input, repo = this.options.repository;
    const begun = await repo.beginAction({ id: actionId, scope, kind: 'participation.reply', requesterId: 'policy:group-participation', inputDigest: digest([id, text]), contextRevision: 0,
      payload: { notificationKey: actionId, decisionId: id, messageId: event.messageId, settingsRevision: input.revision } });
    if (!begun.created) { await repo.updateDecision(scope, id, { status: 'suppressed', response: text }); return; }
    const action = await repo.updateAction(scope, actionId, { expectedRevision: begun.action.revision, status: 'sending' });
    let sending = false;
    try {
      const send = async () => {
        // 同一个群的发送是排队的，轮到时再看一次。
        const open = stale() ? undefined : await this.current(pending, 'deliver');
        if (!open || stale()) return undefined;
        sending = true;
        return this.options.serviceFor(open.config).replyText({ messageId: larkMessageAnchor(event), replyInThread: Boolean(event.threadId), text, idempotencyKey: actionId.slice(0, 50) });
      };
      const sent = await (this.options.withDelivery ? this.options.withDelivery(scope, actionId, send) : send());
      await repo.updateAction(scope, actionId, { expectedRevision: action.revision, status: sent ? 'succeeded' : 'suppressed', ...(sent ? { receipt: sent.messageId } : {}) });
      await repo.updateDecision(scope, id, { status: sent ? 'sent' : 'suppressed', response: text });
      if (sent && this.options.inboxStore) await annotateDisposition(this.options.inboxStore, scope.appId, event.messageId, { schemaVersion: 1, reason: 'participation_replied', decisionId: id }, this.options.log);
    } catch (error) {
      await repo.updateAction(scope, actionId, { expectedRevision: action.revision, status: sending ? 'unknown' : 'failed', error: errorMessage(error).slice(0, 1_000) }).catch(() => undefined);
      await repo.updateDecision(scope, id, { status: 'failed', response: text });
    }
  }

  /**
   * 话题里说的是话题第一条；主聊天里说的是引用的那条，没引用通知就取之前最近的一张卡片，没有卡片时取最近的一条。
   * 找不到来源机器人的通知、等的时候那句话撤回了，或本机器人在那之后说过话，就不用判。
   */
  private async readTalk(config: StoredLarkConfig, pending: Pending, sources: readonly string[]): Promise<Talk | undefined> {
    const { event, botOpenId } = pending, service = this.options.serviceFor(config);
    const isNotice = (item: LarkChatMessage | undefined) => Boolean(item && !item.deleted && (!item.chatId || item.chatId === event.chatId) && sources.includes(item.sender.id ?? ''));
    const root = event.rootId ? await service.getMessage?.(event.rootId) : undefined;
    if (event.threadId && !isNotice(root)) return undefined;
    const { items } = await service.listChatMessages({ ...(event.threadId ? { threadId: event.threadId } : { chatId: event.chatId }), order: 'desc', pageSize: 50 });
    // 按群列出来的消息带着各个话题里的回复，主聊天只留话题第一条和不在话题里的。
    const recent = event.threadId ? items : items.filter(item => !item.threadId || !item.rootId || item.rootId === item.messageId);
    const notices = recent.filter(item => isNotice(item) && Number(item.createTime) <= Number(event.createTime));
    // 来源机器人常在卡片后面跟一句文字（如「处理群已建立」），通知的内容和链接在卡片里。
    const notice = isNotice(root) ? root : notices.find(item => item.messageType === 'interactive') ?? notices[0];
    if (!notice) return undefined;
    const messages = (await withoutSideMessages(recent.filter(item => !item.deleted && item.messageType !== 'system' && item.messageId !== notice.messageId), config.appId, this.options.inboxStore)).reverse();
    const own = (item: LarkChatMessage) => item.sender.id === config.appId || Boolean(botOpenId) && item.sender.id === botOpenId;
    const said = Number(event.createTime) || 0;
    if (!messages.some(item => item.messageId === larkMessageAnchor(event)) || messages.some(item => own(item) && Number(item.createTime) > said)) return undefined;
    const lines = await Promise.all(messages.map(async item => ({ messageId: item.messageId, at: Number(item.createTime), bot: item.sender.type === 'app' || item.sender.type === 'bot',
      speaker: item.sender.name ?? (own(item) ? config.name ?? '本机器人' : ''), text: await messageText(item) })));
    // 列表接口不一定带名字，缺的按群成员补。
    const unknown = messages.filter((item, index) => !lines[index]!.speaker && !lines[index]!.bot && item.sender.id);
    const names = unknown.length ? (await this.options.teamTalk?.()?.people(config, unknown.map(item => ({ appId: config.appId, chatId: event.chatId, messageId: item.messageId, senderId: item.sender.id!, text: '', topic: item.messageId, sentAt: 0 }))).catch(() => undefined))?.names ?? {} : {};
    return { notice: { messageId: notice.messageId, at: Number(notice.createTime), text: await messageText(notice) }, lines: lines.map((line, index) => ({ ...line, speaker: line.speaker || names[messages[index]!.sender.id ?? ''] || (line.bot ? '机器人' : '群成员') })) };
  }

  /** 插件给的材料、群原话和团队记忆条目；哪一样没取到就记下来，用剩下的判断。 */
  private async materials({ config, entry, binding }: { config: StoredLarkConfig; entry: RegisteredScenarioPack; binding: ScenarioBinding }, pending: Pending, current: Talk): Promise<{ materials: TopicMaterial[]; missing: string[] }> {
    const { scope, event } = pending, missing: string[] = [];
    const fail = (label: string, error: unknown): TopicMaterial[] => {
      this.options.log?.warn({ error, scope, messageId: event.messageId, scenario: entry.pack.id }, `${label}没取到`);
      missing.push(`${label}没取到`);
      return [];
    };
    const provided = async (): Promise<TopicMaterial[]> => {
      if (!entry.pack.context) return [];
      const limits = scenarioContextLimits(entry.pack);
      const result = await entry.providers.get(entry.pack.context.provider)!.context({ scope, cwd: config.workspace, message: { ...humanScenarioMessage(event, pending.text, pending.botOpenId), rootText: current.notice.text },
        params: binding.params, maxChars: limits.maxChars }, limits.timeoutMs);
      if (result.status !== 'ok') return fail(`场景材料 ${entry.pack.context.provider}`, result.status === 'timeout' ? '超时' : result.error);
      missing.push(...result.value.missing.map(item => item.slice(0, 256)));
      let budget = limits.maxChars;
      return result.value.items.flatMap((item, index) => {
        const text = item.text.slice(0, budget);
        budget -= text.length;
        return text ? [{ id: `p${index + 1}`, title: item.title.slice(0, 200), text, ...(item.url ? { url: item.url } : {}) }] : [];
      });
    };
    // 从新到旧拼：查团队记忆只用开头一段，要留住刚说的话。
    const about = [current.notice.text, ...current.lines.map(line => line.text).reverse()].join('\n'), talk = this.options.teamTalk?.();
    const [own, quotes, notes] = await Promise.all([
      provided().catch(error => fail('场景材料', error)),
      talk ? withLarkContextReadTimeout(this.quotes(talk, config, event, about, new Set([current.notice.messageId, ...current.lines.map(line => line.messageId)])), '读取群原话', quotesMs).catch(error => fail('群原话', error)) : [],
      talk ? talk.inject(config, scope.chatId, about.slice(0, 4_000)).then(text => text ? noteMaterials(text) : [], error => fail('团队记忆', error)) : []
    ]);
    return { materials: [...own, ...quotes, ...notes], missing };
  }

  private async quotes(talk: TopicTalk, config: StoredLarkConfig, event: LarkMessageEvent, about: string, shown: ReadonlySet<string>): Promise<TopicMaterial[]> {
    const messages = await talk.recent(config, event.chatId);
    const own = (message: TeamMemoryMessage) => message.chatId === event.chatId, topic = event.threadId && event.rootId;
    const topics = [...new Set([...messages].filter(message => message.topic !== message.messageId && message.topic !== topic).sort((a, b) => Number(own(b)) - Number(own(a)) || b.sentAt - a.sentAt).map(message => message.topic))];
    // 刚重启时一次要读几十条：到时间就用已经读到的，剩下的在后台读完，下次用得上。
    await withTimeout(mapLimit(topics.slice(0, rootReads.topics).filter(topic => !this.roots.has(topic)), rootReads.concurrency, async topic => {
      // 读不到时不影响回复本身，下次再读。
      const root = await this.options.serviceFor(config).getMessage?.(topic).catch(() => undefined);
      if (!root) return;
      this.roots.set(topic, root.deleted ? '' : await messageText(root));
      if (this.roots.size > rootReads.cached) this.roots.delete(this.roots.keys().next().value!);
    }), this.options.topicRootMs ?? rootReads.timeoutMs).catch(() => undefined);
    const units = pickTalk({ chatId: event.chatId, ...(topic ? { topic } : {}), shown, about, messages, roots: this.roots });
    return talkMaterials(units, { chatId: event.chatId, roots: this.roots, ...await talk.people(config, units.flat()) });
  }
}

/** 消息正文，@ 占位换成名字；读不懂的算空。 */
async function messageText(message: LarkChatMessage): Promise<string> {
  const content = message.messageType === 'text' ? unwrapEditedTextContent(message.rawContent) : message.rawContent;
  const parsed = await parseLarkMessageContent(message.messageType, content, { messageId: message.messageId }).catch(() => undefined);
  return [...message.mentions].sort((a, b) => (b.key?.length ?? 0) - (a.key?.length ?? 0)).reduce((text, mention) => mention.key ? text.replaceAll(mention.key, `@${mention.name ?? '某人'}`) : text, parsed?.text ?? '').trim();
}
