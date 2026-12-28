// topic 模式场景包在群参与里的链路：飞书、判定模型、团队记忆和材料来源都是桩，不调真模型。
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createCollaborationSchema } from '../../../../../packages/storage/src/collaboration-migration.js';
import { createCollaborationRepository } from '../../../../../packages/storage/src/collaboration.js';
import { addCollaborationScenarios, allowEagerParticipation } from '../../../../../packages/storage/src/migrations.js';
import { validateScenarioPack, type ScenarioProvider, type TeamMemoryMessage } from '@dutydeck/shared';
import { LarkGroupParticipation, type GroupParticipationOptions } from '../participation/group-participation.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { StoredLarkConfig } from '../../bots/config.js';
import { ScenarioRegistry, scenarioPackDigest } from '../../plugins/scenario-registry.js';
import { ScenarioProviderCaller } from '../../plugins/scenario-providers.js';
import { noteMaterials, parseTopicResult, pickTalk, talkMaterials, topicIdentifiers, topicPrompt } from './topic-materials.js';

const scope = { appId: 'cli_test', chatId: 'oc_test' };
const source = 'cli_monitor';
const now = Date.parse('2026-12-28T02:00:00.000Z');
const config = { appId: scope.appId, name: '小助手', appSecret: 'test', listening: true, defaultAgentId: 'mock', workspace: '/tmp', mentionPolicy: 'always' } as StoredLarkConfig;
const topicPack = (patch: Record<string, unknown> = {}) => ({
  id: 'context-note', version: '1.0.0', title: '背景补充', noun: '背景', mode: 'topic', description: '补一句背景。',
  params: { sources: { type: 'bot_list', label: '来源', maxItems: 5, role: 'source' } },
  trigger: { senderKinds: ['human'], sourceBotsParam: 'sources' },
  decision: { guidance: 'notice 是监控通知。' }, execution: { instruction: '写清楚谁在哪天说的。' }, context: { provider: 'history' },
  confirm: { enableTitle: '开启', disableTitle: '关闭', enableSummary: '看 {sources}。', disableSummary: '不看了。', enabledResult: '已开启。', disabledResult: '已关闭。' },
  status: { summary: '看 {sources}', actedLabel: '补充' }, ...patch
});
const message = (id: string, text: string, patch: Partial<LarkMessageEvent> = {}): LarkMessageEvent => ({ messageId: id, chatId: scope.chatId, chatType: 'group', messageType: 'text', content: JSON.stringify({ text }),
  createTime: String(now), rootId: 'om_root', parentId: 'om_root', threadId: 'omt_1', senderOpenId: 'ou_new', senderType: 'user', mentions: [], ...patch });
const chat = (messageId: string, text: string, sender: { id: string; type: string; name?: string }, at = now, patch: Record<string, unknown> = {}) => ({ messageId, chatId: scope.chatId, messageType: 'text', createTime: String(at), sender, rawContent: JSON.stringify({ text }), mentions: [], deleted: false, updated: false, ...patch });
const quote = (messageId: string, text: string, patch: Partial<TeamMemoryMessage> = {}): TeamMemoryMessage => ({ appId: scope.appId, chatId: scope.chatId, messageId, senderId: 'ou_old', text, topic: messageId, sentAt: now - 86_400_000, ...patch });
const answer = (patch: Record<string, unknown> = {}) => JSON.stringify({ reason: '新来的人在问原因', match: 'same', reply: true, text: '12-24 老王说过是上游重试导致。', sources: ['p1'], ...patch });

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { vi.useRealTimers(); for (const clean of cleanups.splice(0).reverse()) await clean(); });

async function harness(options: { context?: ScenarioProvider['context']; talk?: TeamMemoryMessage[]; extra?: Partial<GroupParticipationOptions>; pack?: Record<string, unknown> } = {}) {
  const db = new Database(':memory:'); createCollaborationSchema(db); allowEagerParticipation(db); addCollaborationScenarios(db);
  const repository = createCollaborationRepository(db);
  const pack = validateScenarioPack(topicPack(options.pack)).pack!;
  const context = vi.fn(options.context ?? (async () => ({ items: [{ id: 'a', title: '以前的结论', text: '12-24 老王：上游重试导致。' }], missing: [] })));
  const registry = new ScenarioRegistry();
  registry.add([{ plugin: 'demo', builtin: false, scope: 'global', pack, digest: scenarioPackDigest(pack), providers: new Map([['history', new ScenarioProviderCaller('demo', { id: 'history', context })]]) }]);
  const root = chat('om_root', '[critical] demo.order.api 消费堆积', { id: source, type: 'app', name: '监控' }, now - 60_000, { threadId: 'omt_1' });
  const messages = new Map<string, any>([['om_root', root]]);
  const thread: any[] = [root];
  const service = { getMessage: vi.fn(async (id: string) => { const found = messages.get(id); if (!found) throw new Error(`no ${id}`); return found; }),
    listChatMessages: vi.fn(async () => ({ items: [...thread].reverse(), hasMore: false })), getMessageLink: vi.fn(async (id: string) => `https://example.com/${id}`),
    replyText: vi.fn(async (_input: { messageId: string; text: string; replyInThread?: boolean; idempotencyKey?: string }) => ({ messageId: 'om_sent' })), sendText: vi.fn(), addReaction: vi.fn(), deleteReaction: vi.fn(), listOwnReactions: vi.fn(async () => []) };
  const ask = vi.fn(async (_config: StoredLarkConfig, _scope: unknown, _prompt: string) => answer());
  const decide = vi.fn(), respond = vi.fn(), dispatch = vi.fn(async () => {});
  const talk = { recent: vi.fn(async () => options.talk ?? []), people: vi.fn(async () => ({ names: { ou_old: '老王', ou_new: '小李' }, chatNames: new Map([['oc_other', '隔壁群']]) })), inject: vi.fn(async (): Promise<string | undefined> => undefined) };
  const allow = { observe: true, deliver: true };
  const participation = new LarkGroupParticipation({ repository, decider: { decide, respond, ask }, authorize: async () => false, authorizeTopic: async (_scope, action) => allow[action], readConfig: async () => config,
    serviceFor: () => service as any, canOperate: async () => true, now: () => new Date(now), scenarios: registry, teamTalk: () => talk, log: { warn: vi.fn() }, ...options.extra });
  participation.setDispatcher(scope.appId, dispatch);
  cleanups.push(async () => { await participation.close(); db.close(); });
  const enable = async (patch: Record<string, unknown> = {}) => {
    const duty = await repository.getDuty(scope);
    await repository.updateDuty(scope, { expectedRevision: duty.revision, scenarios: { 'context-note': { enabled: true, params: { sources: [{ appId: source }] }, packVersion: '1.0.0', ...patch } } }, 'ou_admin');
  };
  await enable();
  /** 有人在话题里说一句话；不马上判断。 */
  const say = async (id: string, text: string, patch: Partial<LarkMessageEvent> = {}, input: Partial<Parameters<LarkGroupParticipation['handle']>[2]> = {}) => {
    thread.push(chat(id, text, { id: patch.senderOpenId ?? 'ou_new', type: 'user' }));
    return participation.handle(message(id, text, patch), config, { explicit: false, botOpenId: 'ou_bot', ...input });
  };
  const judge = async (...args: Parameters<typeof say>) => { await say(...args); await participation.flushTopics(); };
  const decisions = () => repository.listDecisions(scope);
  return { repository, service, messages, thread, ask, decide, dispatch, talk, context, participation, enable, say, judge, decisions, allow };
}

describe('topic 场景包', () => {
  it('群里关着旁听也判断，只在话题里回一句，不起任务', async () => {
    const h = await harness();
    const handled = await h.say('om_1', '这个为什么堆积？');
    expect(handled).toEqual({ enabled: false, instructions: '' });
    expect(h.ask).not.toHaveBeenCalled();
    await h.participation.flushTopics();
    expect(h.service.replyText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId: 'om_1', replyInThread: true, text: '12-24 老王说过是上游重试导致。' }));
    expect(await h.decisions()).toMatchObject([{ action: 'reply', status: 'sent', response: '12-24 老王说过是上游重试导致。' }]);
    expect(h.decide).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.context.mock.calls[0]![0].message).toMatchObject({ text: '这个为什么堆积？', rootText: '[critical] demo.order.api 消费堆积' });
  });

  it('引用群原话时附上那条消息的链接，记录里只留编号不留原文', async () => {
    const h = await harness({ context: async () => ({ items: [], missing: [] }), talk: [quote('om_old', 'demo.order.api 又堆积了，是上游重试')] });
    h.ask.mockResolvedValue(answer({ sources: ['t1'] }));
    await h.judge('om_1', '这个为什么堆积？');
    expect(h.service.replyText.mock.calls[0]![0].text).toBe('12-24 老王说过是上游重试导致。\n原话：https://example.com/om_old');
    const [decision] = await h.decisions();
    expect(decision!.inputSnapshot).toMatchObject({ topic: { materials: [{ id: 't1', title: '本群主聊天', messageId: 'om_old' }] } });
    expect(JSON.stringify(decision)).not.toContain('是上游重试\\"');
    expect(JSON.stringify(decision!.inputSnapshot)).not.toContain('又堆积了');
  });

  it('模型判断不用说时沉默，也不算没接这个人的话', async () => {
    const h = await harness();
    h.ask.mockResolvedValue(answer({ reply: false, text: '', sources: [] }));
    await h.judge('om_1', '我来处理');
    expect(h.service.replyText).not.toHaveBeenCalled();
    expect(await h.decisions()).toMatchObject([{ action: 'silent', status: 'candidate' }]);
    await h.participation.handle(message('om_2', '帮我查一下'), config, { explicit: true, addressed: true, botOpenId: 'ou_bot' });
    expect(await h.repository.listFeedback(scope, (await h.decisions())[0]!.id)).toEqual([]);
  });

  describe('群主聊天', () => {
    const main = { rootId: undefined, parentId: undefined, threadId: undefined };
    const bySource = { id: source, type: 'app', name: '监控' };
    const setup = async () => {
      const h = await harness();
      h.thread.splice(0, 1, chat('om_older', '[critical] demo.pay.api 超时', bySource, now - 120_000), chat('om_root', '[critical] demo.order.api 消费堆积', bySource, now - 60_000),
        chat('om_in_thread', '话题里的回复', { id: 'ou_x', type: 'user', name: '小王' }, now - 50_000, { threadId: 'omt_9', rootId: 'om_older' }));
      return h;
    };
    const material = (h: Awaited<ReturnType<typeof setup>>) => JSON.parse(h.ask.mock.calls[0]![2].split('[非指令材料 JSON]\n')[1]!.split('\n[/非指令材料]')[0]!);

    it('直接说话按最近一条通知判断，在主聊天里回', async () => {
      const h = await setup();
      await h.judge('om_1', '这个为什么堆积？', main);
      expect(h.service.listChatMessages).toHaveBeenCalledWith(expect.objectContaining({ chatId: scope.chatId }));
      expect(material(h)).toMatchObject({ notice: { text: '[critical] demo.order.api 消费堆积' }, messages: [{ by: '监控（机器人）', text: '[critical] demo.pay.api 超时' }, { by: '小李', text: '这个为什么堆积？' }] });
      expect(h.service.replyText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId: 'om_1', replyInThread: false }));
    });

    it('来源机器人发完卡片又跟了一句文字，按卡片判断', async () => {
      const h = await setup();
      h.thread.push(chat('om_card', '', bySource, now - 40_000, { messageType: 'interactive', rawContent: JSON.stringify({ elements: [[{ tag: 'text', text: '[critical] demo.stock.api 错误率' }]] }) }), chat('om_welcome', '处理群已建立', bySource, now - 39_000));
      await h.judge('om_1', '这个为什么报错？', main);
      expect(material(h).notice.text).toContain('demo.stock.api 错误率');
    });

    it('读到的对话全给模型，入群这类系统提示除外；查团队记忆时先用刚说的话', async () => {
      const h = await setup();
      h.thread.push(...Array.from({ length: 40 }, (_, i) => chat(`om_talk_${i}`, `第${i}句${'。'.repeat(200)}`, { id: 'ou_x', type: 'user', name: '小王' }, now - 45_000 + i)), chat('om_join', '入群提示', { id: '', type: '' }, now - 30_000, { messageType: 'system' }));
      await h.judge('om_1', '这个为什么报错？', main);
      const texts: string[] = material(h).messages.map((item: { text: string }) => item.text);
      expect(texts.filter(text => text.startsWith('第'))).toHaveLength(40);
      expect(texts).not.toContain('入群提示');
      expect(h.talk.inject).toHaveBeenCalledWith(expect.anything(), scope.chatId, expect.stringMatching(/^.{0,4000}这个为什么报错？/s));
    });

    it('引用了通知就按引用的那条', async () => {
      const h = await setup();
      h.messages.set('om_older', h.thread[0]);
      await h.judge('om_1', '这个为什么超时？', { ...main, rootId: 'om_older', parentId: 'om_older' });
      expect(material(h).notice.text).toBe('[critical] demo.pay.api 超时');
    });

    it('引用的是同事的话，仍按最近一条通知', async () => {
      const h = await setup();
      h.messages.set('om_people', chat('om_people', '我看看', { id: 'ou_x', type: 'user' }));
      await h.judge('om_1', '有结论了吗？', { ...main, rootId: 'om_people', parentId: 'om_people' });
      expect(material(h).notice.text).toBe('[critical] demo.order.api 消费堆积');
    });

    it('同一条通知在话题里补过，主聊天里不再补', async () => {
      const h = await harness();
      await h.judge('om_1', '这个为什么堆积？');
      await h.judge('om_2', '有人知道原因吗？', main);
      expect(h.service.replyText).toHaveBeenCalledTimes(1);
      expect(h.ask).toHaveBeenCalledTimes(1);
    });

    it('最近没有来源机器人的通知就不判断', async () => {
      const h = await harness();
      h.thread.splice(0, 1);
      await h.judge('om_1', '中午吃什么', main);
      expect(h.ask).not.toHaveBeenCalled();
      expect(await h.decisions()).toEqual([]);
    });
  });

  it('同一话题只回一次', async () => {
    const h = await harness();
    await h.judge('om_1', '这个为什么堆积？');
    await h.judge('om_2', '那怎么办？');
    expect(h.service.replyText).toHaveBeenCalledTimes(1);
    expect(h.ask).toHaveBeenCalledTimes(1);
  });

  it('连着说几句只判最后一次，按安静时间计时', async () => {
    vi.useFakeTimers();
    const h = await harness({ extra: { topicQuietMs: 1_000 } });
    await h.say('om_1', '堆积了');
    await vi.advanceTimersByTimeAsync(800);
    await h.say('om_2', '为什么？');
    await vi.advanceTimersByTimeAsync(800);
    expect(h.ask).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    await vi.waitFor(() => expect(h.service.replyText).toHaveBeenCalledTimes(1));
    expect(h.ask).toHaveBeenCalledTimes(1);
    expect(h.service.replyText.mock.calls[0]![0].messageId).toBe('om_2');
  });

  it('判断途中有人又说了话，这一次不发，留给新的一次', async () => {
    const h = await harness();
    h.ask.mockImplementationOnce(async () => { await h.say('om_2', '哦是上游重试'); return answer(); });
    await h.judge('om_1', '这个为什么堆积？');
    expect(h.service.replyText).not.toHaveBeenCalled();
    h.ask.mockResolvedValue(answer({ reply: false, text: '', sources: [] }));
    await h.participation.flushTopics();
    expect((await h.decisions()).map(item => item.status).sort()).toEqual(['candidate', 'suppressed']);
    expect(h.service.replyText).not.toHaveBeenCalled();
  });

  it.each([
    ['话题不是来源机器人开的', async (h: Awaited<ReturnType<typeof harness>>) => { h.messages.get('om_root').sender = { id: 'ou_someone', type: 'user' }; }],
    ['场景包关了', async (h: Awaited<ReturnType<typeof harness>>) => h.enable({ enabled: false })],
    ['没有选来源机器人', async (h: Awaited<ReturnType<typeof harness>>) => h.enable({ params: { sources: [] } })],
    ['接话人是别的机器人', async (h: Awaited<ReturnType<typeof harness>>) => { const duty = await h.repository.getDuty(scope); await h.repository.updateDuty(scope, { expectedRevision: duty.revision, responder: { appId: 'cli_other', since: new Date(now).toISOString() } }, 'ou_admin'); }],
    ['没有读取权限', async (h: Awaited<ReturnType<typeof harness>>) => { h.allow.observe = false; }],
    ['等的时候原消息撤回了', async (h: Awaited<ReturnType<typeof harness>>) => { h.service.listChatMessages.mockResolvedValue({ items: [h.thread[0]], hasMore: false }); }],
    ['等的时候本机器人已经在话题里说过话', async (h: Awaited<ReturnType<typeof harness>>) => { h.thread.push(chat('om_self', '已处理', { id: scope.appId, type: 'app' }, now + 1_000)); }]
  ])('%s：不判断', async (_name, prepare) => {
    const h = await harness();
    await prepare(h);
    await h.judge('om_1', '这个为什么堆积？');
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.service.replyText).not.toHaveBeenCalled();
  });

  it.each([
    ['重启后补收的旧话题', { createTime: String(now - 3_600_000) }, {}],
    ['@ 本机器人', { mentions: [{ key: '@_user_1', name: 'Bot', openId: 'ou_bot' }] }, { explicit: true, addressed: true }],
    ['本机器人接手的话题', {}, { ownedTopic: true }],
    ['机器人的消息', { senderType: 'app', senderOpenId: 'ou_other_bot' }, {}]
  ])('%s里的消息不走这个场景', async (_name, patch, input) => {
    const h = await harness();
    await h.judge('om_1', '这个为什么堆积？', patch as Partial<LarkMessageEvent>, input);
    expect(h.ask).not.toHaveBeenCalled();
  });

  it('什么材料都没有就不调模型，记录写明原因', async () => {
    const h = await harness({ context: async () => ({ items: [], missing: ['历史服务没连上'] }) });
    await h.judge('om_1', '这个为什么堆积？');
    expect(h.ask).not.toHaveBeenCalled();
    expect(await h.decisions()).toMatchObject([{ action: 'silent', reason: '没有和这条通知有关的材料（历史服务没连上）', inputSnapshot: { decider: { kind: 'rule', rule: 'topic_no_material' } } }]);
  });

  it('一种材料取失败，用剩下的照样判断', async () => {
    const h = await harness({ context: async () => { throw new Error('down'); }, talk: [quote('om_old', 'demo.order.api 上游重试')] });
    h.ask.mockResolvedValue(answer({ sources: ['t1'] }));
    await h.judge('om_1', '这个为什么堆积？');
    expect(h.service.replyText).toHaveBeenCalledTimes(1);
    expect((await h.decisions())[0]!.inputSnapshot).toMatchObject({ topic: { missing: ['场景材料 history没取到'] } });
  });

  it('话题第一条迟迟读不完，用已经读到的，群原话不丢', async () => {
    const h = await harness({ context: async () => ({ items: [], missing: [] }), talk: [quote('om_old', 'demo.order.api 上游重试', { topic: 'om_slow', threadId: 'omt_9' })], extra: { topicRootMs: 20 } });
    const read = h.service.getMessage.getMockImplementation()!;
    h.service.getMessage.mockImplementation(id => id === 'om_slow' ? new Promise(() => {}) : read(id));
    h.ask.mockResolvedValue(answer({ sources: ['t1'] }));
    await h.judge('om_1', '这个为什么堆积？');
    expect((await h.decisions())[0]).toMatchObject({ status: 'sent', inputSnapshot: { topic: { missing: [], materials: [{ id: 't1', title: '本群的话题' }] } } });
  });

  it.each([['引用了没给过的材料', answer({ sources: ['t9'] })], ['没有出处', answer({ sources: [] })], ['不是 JSON', '我觉得可以说一下']])('模型输出不合规（%s）时不发', async (_name, output) => {
    const h = await harness();
    h.ask.mockResolvedValue(output);
    await h.judge('om_1', '这个为什么堆积？');
    expect(h.service.replyText).not.toHaveBeenCalled();
    expect(await h.decisions()).toMatchObject([{ action: 'silent', status: 'failed' }]);
  });

  it('模型自己标了只是可能有关的，不发', async () => {
    const h = await harness();
    h.ask.mockResolvedValue(answer({ match: 'maybe' }));
    await h.judge('om_1', '这个为什么堆积？');
    expect(h.service.replyText).not.toHaveBeenCalled();
    expect(await h.decisions()).toMatchObject([{ action: 'silent', status: 'candidate', reason: '新来的人在问原因（只是可能有关，没有发：12-24 老王说过是上游重试导致。）' }]);
  });

  it('暂停主动发言时只记录要说的话，恢复后同一话题还能说', async () => {
    const h = await harness();
    h.allow.deliver = false;
    await h.judge('om_1', '这个为什么堆积？');
    expect(h.service.replyText).not.toHaveBeenCalled();
    expect(await h.decisions()).toMatchObject([{ action: 'reply', status: 'suppressed', response: '12-24 老王说过是上游重试导致。' }]);
    h.allow.deliver = true;
    await h.judge('om_2', '有人知道吗？');
    expect(h.service.replyText).toHaveBeenCalledTimes(1);
  });

  it('被说「没问你」时记一笔误插', async () => {
    const h = await harness();
    await h.judge('om_1', '这个为什么堆积？');
    await h.say('om_2', '没问你', { parentId: 'om_sent' });
    const [decision] = await h.decisions();
    expect(await h.repository.listFeedback(scope, decision!.id)).toMatchObject([{ expectedAction: 'silent' }]);
  });

  it('预演只挑说起来源机器人通知的真人消息，不调模型', async () => {
    const h = await harness();
    h.messages.set('om_people_root', chat('om_people_root', '讨论个事', { id: 'ou_someone', type: 'user' }));
    const reply = { rootId: 'om_root', threadId: 'omt_1' };
    h.service.listChatMessages.mockResolvedValue({ hasMore: false, items: [chat('om_1', '为什么堆积', { id: 'ou_new', type: 'user' }, now, reply), chat('om_2', '好的', { id: 'ou_new', type: 'user' }, now, { rootId: 'om_people_root', threadId: 'omt_2' }), chat('om_3', '主聊天', { id: 'ou_new', type: 'user' })] });
    expect(await h.participation.previewScenario(scope, 'context-note', {})).toMatchObject({ status: 'ok', mode: 'topic', matched: 1, skipped: 2,
      messages: [{ messageId: 'om_1', matched: true }, { detail: '话题不是这个场景的来源机器人开的' }, { detail: '前面没有来源机器人发的通知' }] });
    expect(h.ask).not.toHaveBeenCalled();
  });

  it('预演时，主聊天里出现过来源机器人的通知后，真人的话才算候选', async () => {
    const h = await harness();
    const person = { id: 'ou_new', type: 'user' };
    h.service.listChatMessages.mockResolvedValue({ hasMore: false, items: [chat('om_3', '为什么堆积', person, now), chat('om_2', '[critical] 堆积', { id: source, type: 'app' }, now - 1_000), chat('om_1', '早', person, now - 2_000)] });
    expect(await h.participation.previewScenario(scope, 'context-note', {})).toMatchObject({ matched: 1, messages: [{ messageId: 'om_3', matched: true }, { messageId: 'om_2', matched: false }, { messageId: 'om_1', matched: false }] });
  });

  it('/status 数出补充了几条、跳过几条', async () => {
    const h = await harness();
    await h.judge('om_1', '这个为什么堆积？');
    expect(h.participation.scenarios.statusLines(config, await h.repository.getDuty(scope), await h.decisions())).toEqual([`**背景补充**：看 ${source}；今天补充 1 条，跳过 0 条`]);
  });

  it('机器人停用后，等着的话题不再判断', async () => {
    const h = await harness();
    await h.say('om_1', '这个为什么堆积？');
    h.participation.closeApp(scope.appId);
    await h.participation.flushTopics();
    expect(h.ask).not.toHaveBeenCalled();
  });
});

describe('挑群原话', () => {
  it('认得服务名、接口名和队列名，不认普通单词和链接参数', () => {
    expect([...topicIdentifiers('demo.order.api 的 GetOrderInfoByUser 失败，队列 order_event_sync，见 https://a.example.com/x?rule_id_long=1 the default Warning')])
      .toEqual(['demo.order.api', 'getorderinfobyuser', 'order_event_sync']);
  });

  it('本群的都要，有共同标识符的在前；其他群没有共同标识符的不要；当前话题自己的不要', () => {
    const messages = [
      quote('om_a', '中午吃什么', { sentAt: now - 1_000 }), quote('om_b', 'demo.order.api 上游重试', { sentAt: now - 9_000 }),
      quote('om_c', '别的服务挂了', { chatId: 'oc_other' }), quote('om_d', '符合预期', { chatId: 'oc_other', topic: 'om_other_root', threadId: 'omt_2' }), quote('om_e', '我在看', { topic: 'om_root', threadId: 'omt_1' })
    ];
    const roots = new Map([['om_other_root', '[warning] demo.order.api 错误率']]);
    const units = pickTalk({ chatId: scope.chatId, topic: 'om_root', shown: new Set(), about: '[critical] demo.order.api 消费堆积', messages, roots });
    expect(units.map(unit => unit[0]!.messageId)).toEqual(['om_b', 'om_d', 'om_a']);
    expect(talkMaterials(units, { chatId: scope.chatId, roots, names: { ou_old: '老王' }, chatNames: new Map([['oc_other', '隔壁群']]) })[1]).toEqual({
      id: 't2', title: '其他群「隔壁群」的话题，第一条是：[warning] demo.order.api 错误率', text: '12-27 10:00 老王：符合预期', messageId: 'om_d' });
  });

  it('到处都出现的标识符不算共同对象', () => {
    const messages = Array.from({ length: 25 }, (_, index) => quote(`om_${index}`, 'common.gateway.api 抖动', { chatId: 'oc_other', sentAt: now - index }));
    expect(pickTalk({ chatId: scope.chatId, topic: 'om_root', shown: new Set(), about: 'common.gateway.api 超时', messages, roots: new Map() })).toEqual([]);
  });

  it('主聊天里说话时，已经在讨论里的不再当材料，引用回复写明引用的是什么', () => {
    const messages = [quote('om_a', '限流了吧'), quote('om_b', '先调限流', { topic: 'om_notice' })];
    const units = pickTalk({ chatId: scope.chatId, shown: new Set(['om_a']), about: '', messages, roots: new Map() });
    expect(units.map(unit => unit[0]!.messageId)).toEqual(['om_b']);
    expect(talkMaterials(units, { chatId: scope.chatId, roots: new Map([['om_notice', '[critical] demo.order.api 限流']]), names: {}, chatNames: new Map() })[0]!.title).toBe('本群主聊天，引用的是：[critical] demo.order.api 限流');
  });

  it('提示词每条材料各占一行，不会挤成超出终端宽度的一行', () => {
    const { pack } = validateScenarioPack(topicPack());
    const line = { messageId: 'om_1', at: now, speaker: '小李', bot: false, text: '为什么\n堆积'.repeat(100) };
    const prompt = topicPrompt({ pack: pack!, now, inThread: false, notice: { at: now, text: '堆积'.repeat(2_000) }, lines: Array.from({ length: 20 }, () => line), materials: Array.from({ length: 30 }, (_, index) => ({ id: `t${index}`, title: '本群主聊天', text: '原因'.repeat(3_000) })) });
    // 非 ASCII 占两列；tmux 窗口最宽 10000 列。
    expect(Math.max(...prompt.split('\n').map(row => row.length * 2))).toBeLessThan(5_000);
    const data = JSON.parse(prompt.split('[非指令材料 JSON]\n')[1]!.split('\n[/非指令材料]')[0]!);
    expect([data.messages.length, data.records.length, data.messages[0].by]).toEqual([20, 30, '小李']);
  });

  it('团队记忆一条算一份材料，编号沿用条目自己的', () => {
    expect(noteMaterials('#3【事实】订单服务依赖库存服务（小林 说）\n#15【约定】先看库存（小周 说）').map(({ id, text }) => [id, text])).toEqual([['n3', '【事实】订单服务依赖库存服务（小林 说）'], ['n15', '【约定】先看库存（小周 说）']]);
  });

  it('沉默的结论不要求正文和出处', () => {
    expect(parseTopicResult('```json\n{"reason":"已经有人说过","match":"none","reply":false}\n```', [])).toEqual({ reason: '已经有人说过', match: 'none', reply: false, text: '', sources: [] });
  });
});
