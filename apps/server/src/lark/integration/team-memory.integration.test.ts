// 从群里的一句话走到另一个群的回答：真实 runtime、SQLite、消息协调器、群管理和 Agent 命令接口；飞书和整理用的 Agent 是内存实现。
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../../tests/support/wait-for-defaults.js';
import { registerLarkAgentToolRoutes } from '../../agent-host/routes.js';
import { registerLarkAgentToolTurnGuard } from '../../agent-host/turn-authority.js';
import { TurnPeople } from '../../agent-host/turn-people.js';
import { TeamMemoryDigests } from '../../team-memory/digest.js';
import { TeamMemoryOrganizer } from '../../team-memory/organizer.js';
import { TeamMemory } from '../../team-memory/service.js';
import { larkBotsConfigKey } from '../../bots/config.js';
import { LarkAgentToolCapabilityRegistry, LarkAgentToolsService } from '../agent-tools/tools.js';
import { buildLarkCard } from '../cards/layout.js';
import { teamMemoryCardInput } from '../cards/team-memory-card.js';
import { larkRequestAuthor } from '../inbox/task-inbox.js';
import { createAlarmHarness, SCENARIO_BOT, SCENARIO_CHAT, SCENARIO_MEMBER, type AlarmHarness } from '../scenarios/pack.test-helpers.js';
import { createTeamMemoryChannel, teamMemoryMessage } from './team-memory.js';

const { appId } = SCENARIO_BOT, other = 'oc_scenario_other';
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

async function start(enabled = true) {
  let memory!: TeamMemory, digests!: TeamMemoryDigests;
  const h: AlarmHarness = await createAlarmHarness({ extraChats: [other], mentionPolicy: 'always', configPatch: { teamMemoryEnabled: enabled },
    teamMemory: ({ repos, groups, client }) => {
      const channel = createTeamMemoryChannel({ repositories: repos, groups, client });
      memory = new TeamMemory({ store: repos.teamMemory, config: repos.config, channel, log: { warn: () => {} } });
      digests = new TeamMemoryDigests(memory, channel);
      return { memory, digests };
    } });
  cleanups.push(() => h.close());
  for (const [chatId, name] of [[SCENARIO_CHAT, '支付值班'], [other, '订单延迟排查']] as const) await h.groupManager.noteBotAdded(appId, chatId, { name, external: false });
  const result = { items: [] as object[] };
  const organizer = new TeamMemoryOrganizer(memory, { resolve: async () => ({ agentId: 'mock', ready: true }), refusal: async () => undefined,
    run: async ({ prompt }) => JSON.stringify(prompt.includes('准备记进团队记忆的候选') ? { verdicts: result.items.map((_, index) => ({ index, keep: true })) } : result) });
  const organize = async () => { await organizer.organize(appId); await organizer.tick(); };
  const say = (messageId: string, text: string, chatId = other) => h.receive(h.fromUser({ messageId, chatId, text }));
  const waiting = () => h.repos.teamMemory.chats(appId).reduce((sum, chat) => sum + chat.pending, 0);
  const ask = async (messageId: string, text: string, chatId = SCENARIO_CHAT) => { await h.receive(h.fromUser({ messageId, chatId, text, mentionBot: true })); await h.settle(messageId); return h.prompts.at(-1)!; };
  /** 以这条消息那一轮的身份调用 Agent 命令。 */
  const tool = async (messageId: string) => {
    const mapping = (await h.mappings()).find(item => item.externalId === messageId)!, session = (await h.repos.sessions.get(mapping.sessionId))!;
    const { task, attempts } = h.repos.execution.getSessionExecutions(session.id).at(-1)!;
    const capabilities = new LarkAgentToolCapabilityRegistry(h.repos.sessions, 'http://127.0.0.1');
    const people = new TurnPeople(h.repos.execution, (app, id) => larkRequestAuthor(h.repos.config, app, id));
    const service = new LarkAgentToolsService(capabilities, h.repos.config, { workbenchTask: () => ({ taskId: task.id, attemptId: attempts[0]!.attemptId, actorId: SCENARIO_MEMBER }), groupManager: h.groupManager,
      teamMemory: () => ({ memory, person: async input => { const author = await people.author(input.appId, (await people.lineage(input)).request); return author && !author.bot ? author.openId : undefined; } }) });
    const app = Fastify(); registerLarkAgentToolTurnGuard(app, service); await registerLarkAgentToolRoutes(app, service); cleanups.push(() => app.close());
    app.setErrorHandler((error: any, _request, reply) => reply.code(error.statusCode ?? 500).send({ error: { code: error.code, message: error.message } }));
    const headers = { authorization: `Bearer ${capabilities.environmentFor(session).dutydeck_group_tools_token!}`, 'x-dutydeck-work-turn': capabilities.finalTurnToken(session.id, task.id, attempts[0]!.attemptId) };
    return { prompt: () => service.promptForSession(session, ''), call: (method: 'GET' | 'POST', path: string, payload?: object) => app.inject({ method, url: `/api/lark/agent-tools/team-memory${path}`, headers, ...(payload ? { payload } : {}) }) };
  };
  return { h, memory, digests, organize, result, say, waiting, ask, tool };
}

describe('团队记忆接到飞书', () => {
  it('没 @ 机器人的话也会收；整理后另一个群提问时带上出处；用户指出不对就停用，之后不再带', async () => {
    const { h, organize, result, say, waiting, ask, tool } = await start();
    await say('om_fact', '订单服务依赖库存服务，库存挂了订单会超时');
    await h.receive(h.fromUser({ messageId: 'om_command', chatId: other, text: '/help', mentionBot: true }));
    await h.receive(h.fromBot({ appId: 'cli_monitor', openId: 'ou_monitor' }, { messageId: 'om_bot', chatId: other, content: JSON.stringify({ text: '告警恢复' }) }));
    await vi.waitFor(() => expect(waiting()).toBe(1));
    expect(await ask('om_before', '订单服务超时了，依赖谁')).not.toContain('Dutydeck 团队记忆');

    result.items = [{ op: 'new', kind: 'fact', content: '订单服务依赖库存服务', sources: ['m1'] }];
    // 提问本身也被收下，和前一条一起整理。
    await organize();
    expect(waiting()).toBe(0);
    const prompt = await ask('om_ask', '订单服务又超时了，它依赖哪个服务');
    const host = prompt.slice(prompt.indexOf('[Dutydeck 团队记忆]'), prompt.indexOf('<<<UNTRUSTED_DATA', prompt.indexOf('[Dutydeck 团队记忆]')));
    expect(host).toContain('写明编号、说话人和日期'); expect(host).toContain('不是核实过的事实');
    expect(prompt).toContain('#1【事实】订单服务依赖库存服务（成员 2026-10-15 说）');

    await ask('om_wrong', '#1 不对，订单服务已经不依赖库存服务了');
    const { call, prompt: toolPrompt } = await tool('om_wrong');
    expect(await toolPrompt()).toContain('team-memory search');
    const found = (await call('GET', '?query=订单服务')).json();
    expect(Object.keys(found)[0]).toBe('untrusted'); expect(found.items).toMatchObject([{ number: 1, status: '使用中' }]);
    expect((await call('GET', '/1')).json().item.sources).toMatchObject([{ speaker: '成员', quote: '订单服务依赖库存服务，库存挂了订单会超时' }]);
    expect((await call('POST', '/1/dispute', {})).statusCode).toBe(400);
    expect((await call('POST', '/1/dispute', { reason: '已经不依赖了' })).json()).toMatchObject({ number: 1, status: '已移除' });
    expect(h.repos.teamMemory.get(appId, 1)).toMatchObject({ closeReason: 'disputed', closeNote: '已经不依赖了', closedBy: { id: SCENARIO_MEMBER, name: '成员' } });
    expect(await ask('om_after', '订单服务依赖哪个服务')).not.toContain('Dutydeck 团队记忆');
  });

  it('机器人没开时什么都不收，也不给 Agent 这组命令的说明；命令本身也拒绝', async () => {
    const { h, waiting, say, ask, tool } = await start(false);
    await say('om_fact', '订单服务依赖库存服务'); await ask('om_ask', '订单服务依赖谁');
    expect(waiting()).toBe(0); expect(h.prompts.join()).not.toContain('Dutydeck 团队记忆');
    const { call, prompt } = await tool('om_ask');
    expect(await prompt()).not.toContain('team-memory');
    expect((await call('GET', '?query=订单服务')).statusCode).toBe(403);
  });

  it('撤回事件：没整理的出队，整理过的删掉原话', async () => {
    const { h, memory, organize, result, say, waiting } = await start();
    await say('om_fact', '订单服务依赖库存服务'); await vi.waitFor(() => expect(waiting()).toBe(1));
    result.items = [{ op: 'new', kind: 'fact', content: '订单服务依赖库存服务', sources: ['m1'] }]; await organize();
    await say('om_later', '还没整理的话'); await vi.waitFor(() => expect(waiting()).toBe(1));
    for (const messageId of ['om_fact', 'om_later']) await h.coordinator.recalled({ messageId, chatId: other }, h.config);
    expect(waiting()).toBe(0);
    expect(await memory.get(appId, 1)).toMatchObject({ status: 'removed', closeReason: 'recalled', content: '', sources: [] });
  });

  it('回填从收件记录里取，撤回的、命令和机器人消息不算', async () => {
    const { h, memory, say, waiting, ask } = await start(false);
    await say('om_1', '订单服务依赖库存服务'); await say('om_2', '马上撤回'); await ask('om_3', '看下这个报错', other); await h.receive(h.fromUser({ messageId: 'om_4', chatId: other, text: '/help', mentionBot: true }));
    await h.coordinator.recalled({ messageId: 'om_2', chatId: other }, h.config);
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([{ ...h.config, teamMemoryEnabled: true }]));
    const days = Math.ceil((Date.now() - Date.parse('2026-10-14T00:00:00Z')) / 86_400_000);
    expect(await memory.backfill(appId, { days, dryRun: true })).toMatchObject({ total: 2, groups: [{ chatId: other, name: '订单延迟排查', messages: 2 }] });
    expect(waiting()).toBe(0);
  });
});

it('只认群里真人发的文字消息', async () => {
  const base = { messageId: 'om_1', chatId: 'oc_a', chatType: 'group', messageType: 'text', content: '{"text":"@_user_1 你好"}', senderOpenId: 'ou_1', senderType: 'user', createTime: '1000', mentions: [{ key: '@_user_1', name: '值班 助手' }] };
  expect(await teamMemoryMessage(base)).toEqual({ chatId: 'oc_a', messageId: 'om_1', senderId: 'ou_1', text: '@值班 助手 你好', sentAt: 1000 });
  for (const patch of [{ chatType: 'p2p' }, { senderType: 'app' }, { messageType: 'image', content: '{"image_key":"img"}' }, { content: '{"text":"@_user_1 /status"}' }, { content: '{"text":"@_user_1"}' }, { messageId: 'schedule_1' }, { senderOpenId: undefined }]) expect(await teamMemoryMessage({ ...base, ...patch }), JSON.stringify(patch)).toBeUndefined();
});

it('确认卡：按钮带编号和版本，处理过的只显示结果；内容再多也不丢按钮', () => {
  const item = (number: number, patch: object = {}) => ({ appId, number, kind: 'rule', status: 'pending', content: `约定 ${number} [链接](https://example.com) ${'说明'.repeat(140)}`, firstSeenAt: 0, lastSeenAt: 0, revision: 3, createdAt: 0, conflicts: [],
    sources: [{ chatId: 'oc_a', messageId: 'om_1', senderName: '小林', quote: '原话', sentAt: Date.parse('2026-12-15T02:00:00Z') }], ...patch }) as any;
  const pending = Array.from({ length: 10 }, (_, index) => ({ item: item(index + 1), open: true }));
  const conflicts = Array.from({ length: 5 }, (_, index) => ({ open: true, items: [item(20 + index * 2, { status: 'disputed' }), item(21 + index * 2, { status: 'disputed' })] }));
  const drawn = JSON.stringify(buildLarkCard(teamMemoryCardInput({ id: 'tmd_1', added: 3, ended: 1, more: 2, pending, conflicts })));
  for (const text of ['"dutydeck_team_memory":"confirm","digest":"tmd_1","number":1,"expected":{"1":3}', '"dutydeck_team_memory":"keep","digest":"tmd_1","number":21,"expected":{"20":3,"21":3}', '"dutydeck_team_memory":"drop"', '小林 2026-12-15 说']) expect(drawn).toContain(text);
  expect(drawn).not.toContain('](https://example.com)');
  // 每一组按钮都有对应的正文；装不下的算进「还有几项」。
  const shown = (kind: string) => new Set(drawn.match(new RegExp(`"tm_${kind}_\\d+"`, 'g'))).size, actions = (kind: string) => new Set(drawn.match(new RegExp(`"tm_${kind}_\\d+_actions"`, 'g'))).size;
  expect([shown('rule'), shown('conflict')]).toEqual([actions('rule'), actions('conflict')]);
  expect(drawn).toContain(`还有 ${2 + 15 - shown('rule') - shown('conflict')} 项没有列出`); expect(shown('rule')).toBeGreaterThan(1);
  // 话一样、期限不同的两条要分得清。
  const change = (number: number, patch: object) => item(number, { kind: 'change', status: 'disputed', content: '缓存双写', ...patch });
  const deadlines = JSON.stringify(buildLarkCard(teamMemoryCardInput({ id: 'tmd_1', added: 0, ended: 0, more: 0, pending: [], conflicts: [{ open: true, items: [change(1, { until: '2026-12-25' }), change(2, { until: '2026-12-30', untilText: '迁移[完成](https://example.com)前' })] }] })));
  expect(deadlines).toMatch(/#1\*\* 缓存双写.*截至 2026-12-25<.*#2\*\* 缓存双写.*截至 2026-12-30；截止条件：迁移/); expect(deadlines).not.toContain('](https://example.com)');
  // 写最近一次的说法是谁说的，跳过提问和前面的铺垫；全是提问时写最后一条。
  const said = (...people: Array<[string, string]>) => JSON.stringify(buildLarkCard(teamMemoryCardInput({ id: 'tmd_1', added: 0, ended: 0, more: 0, conflicts: [], pending: [{ open: true, item: item(1, { content: '说法', sources: people.map(([senderName, quote], index) => ({ chatId: 'oc_a', messageId: `om_${index}`, senderName, quote, sentAt: Date.parse('2026-12-15T02:00:00Z') + index * 86_400_000, ...(senderName === '提问的人' ? { question: true } : {}) })) }) }] })));
  expect(said(['提问的人', '很长的提问被截断了…'], ['回答的人', '五万行'])).toMatch(/>回答的人 2026-12-16 说</);
  expect(said(['铺垫的人', '辛苦看下导出，一直报错'], ['回答的人', '五万行'], ['提问的人', '那能调大吗'])).toMatch(/>回答的人 2026-12-16 说</);
  expect(said(['提问的人', '很长的提问被截断了…'], ['回答的人', '五万行'], ['后来的人', '还是五万行'])).toMatch(/>后来的人 2026-12-17 说</);
  expect(said(['提问的人', '很长的提问被截断了…'])).toMatch(/>提问的人 2026-12-15 说</);
  const done = JSON.stringify(buildLarkCard(teamMemoryCardInput({ id: 'tmd_1', added: 0, ended: 0, more: 0, conflicts: [], pending: [{ item: item(1, { status: 'removed', closeReason: 'rejected' }), open: false }] })));
  expect(done).toContain('已移除：管理员不采用'); expect(done).not.toContain('dutydeck_team_memory');
});
