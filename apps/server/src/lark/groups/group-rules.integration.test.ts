// 群名规则与外部群：真实 SQLite、LarkGroupManager、协作集成和 HTTP 路由，飞书接口是内存桩。
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../../../../../tests/support/wait-for-defaults.js';
import { agentConfigSchema, installationOwnerTaskActor, type LarkGroupRule } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';
import { buildApp } from '../../app.js';
import { registerCollaborationRoutes } from '../../collaboration/routes.js';
import { readLarkConfig, saveLarkConfig } from '../../bots/config.js';
import { builtinScenarioRegistry } from '../../plugins/builtin-scenarios.test-helpers.js';
import { createCollaborationIntegration } from '../integration/collaboration.js';
import { LarkGroupManager, registerLarkGroupManagementRoutes } from './management.js';

const appId = 'cli_test';
const duty = { appId, chatId: 'oc_duty' };
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

type Chat = { name: string; external?: boolean };
async function open(directory: string, chats: Map<string, Chat>, clock: { now: Date }, members: Set<string>) {
  const repos = createRepositories(join(directory, 'state.sqlite'));
  const sent: any[] = [];
  let sendFails = false;
  const info = (chatId: string) => { const chat = chats.get(chatId); if (!chat) throw new Error('chat unavailable'); return { ...chat, chatMode: 'group' }; };
  const client = {
    getBotInfo: async () => ({ appName: 'Example', openId: 'ou_bot' }),
    checkApplicationIdentity: async () => ({ verified: true, reportedAppId: appId, tenantKey: 'tenant_home' }),
    listChats: vi.fn(async () => ({ items: [...chats].map(([chatId, chat]) => ({ chatId, ...chat })), hasMore: false })),
    getChatPreflightInfo: vi.fn(async (chatId: string) => info(chatId)),
    checkBotInChat: async (chatId: string) => chats.has(chatId),
    listChatMembers: async () => ({ items: [...members].map(openId => ({ memberId: openId, openId, name: openId, memberType: 'user' })), hasMore: false, securityLimited: false }),
    getUserEmails: async (openId: string) => [`${openId.slice(3)}@example.test`],
    listChatMessages: async () => ({ items: [], hasMore: false }), listMessages: async () => ({ items: [], hasMore: false }),
    send: vi.fn(async (input: any) => { if (sendFails) throw new Error('user not available'); sent.push(input); return { messageId: `om_card_${sent.length}` }; }),
    reply: vi.fn(async () => ({ messageId: 'om_reply' })), update: vi.fn(async (input: any) => ({ messageId: input.messageId })), replyText: vi.fn(async () => ({ messageId: 'om_text' }))
  };
  const groups = new LarkGroupManager(repos, { now: () => clock.now, client: () => client as any });
  const collaboration = createCollaborationIntegration({ repositories: repos, runtime: { listSessions: async () => [], subscribe: () => () => {} } as any, groups, workspaceRoot: directory,
    client: () => client as any, scenarios: await builtinScenarioRegistry() });
  const { participation } = collaboration;
  const rules = participation.groupRules!;
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => reply.code((error as any).statusCode ?? 500).send({ error: { code: (error as any).code, message: (error as Error).message } }));
  await registerLarkGroupManagementRoutes(app, groups);
  await registerCollaborationRoutes(app, { service: collaboration.service, runtime: {} as any, tools: {} as any, evaluation: {} as any, extensions: {} as any,
    authorizeManagement: async () => installationOwnerTaskActor, bootstrap: async () => {}, prepareSettings: collaboration.prepareSettings,
    updateDuty: (scope, patch, actor) => participation.updateDuty(scope, patch, actor),
    scenarios: scope => participation.scenarioOverview(scope), groupStatus: scope => rules.status(scope) } as any);
  const close = async () => { await app.close(); await collaboration.close(); repos.close(); };
  const path = `/api/lark/groups/${appId}/`;
  const call = async (method: 'GET' | 'PATCH' | 'POST', url: string, payload?: object) => { const response = await app.inject({ method, url, ...(payload ? { payload } : {}) }); return { status: response.statusCode, body: response.json() }; };
  return {
    repos, groups, client, sent, rules, participation, close, call,
    failSends(value: boolean) { sendFails = value; },
    async config(patch: Record<string, unknown>) {
      const current = await readLarkConfig(repos.config, appId);
      await saveLarkConfig(repos.config, repos.agents, current ? { originalAppId: appId, expectedRevision: current.revision ?? 1, ...patch } as any : patch as any);
    },
    overview: async (chatId = duty.chatId) => (await call('GET', `${path}${chatId}/collaboration`)).body,
    entry: async (chatId: string) => (await groups.groups()).groups.find(group => group.chatId === chatId)!.bots[0]!,
    async setSettings(chatId: string, patch: object) {
      const { snapshot } = (await call('GET', `${path}${chatId}/collaboration`)).body;
      return call('PATCH', `${path}${chatId}/collaboration/settings`, { expectedRevision: snapshot.settings.revision, ...patch });
    },
    options: (chatId: string, body: object) => call('PATCH', `/api/lark/bots/${appId}/groups/${chatId}/options`, body),
    settings: (chatId = duty.chatId) => collaboration.service.options.repositories.collaboration.getSettings({ appId, chatId }),
    duty: (chatId = duty.chatId) => collaboration.service.options.repositories.collaboration.getDuty({ appId, chatId }),
    confirmation: async (id = 'duty') => (await rules.overview(appId)).rules.find(item => item.id === id)!.confirmation,
    /** 点最近一张确认卡上的按钮。 */
    click(operator: string, decision: 'confirm' | 'cancel' = 'confirm', card = sent.length) {
      const text = JSON.stringify(sent[card - 1].elements);
      const id = /"confirm_id":"([^"]+)"/.exec(text)![1]!, chatId = /"chat_id":"([^"]+)"/.exec(text)![1]!;
      return participation.confirmations.handle(appId, { dutydeck_confirm: decision, confirm_id: id, chat_id: chatId }, operator, { messageId: `om_card_${card}`, chatId: 'oc_private' });
    }
  };
}
async function fixture(chats: Record<string, Chat> = { oc_duty: { name: '值班-支付', external: false } }) {
  const directory = await mkdtemp(join(tmpdir(), 'dutydeck-group-rules-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const known = new Map(Object.entries(chats)), clock = { now: new Date() }, members = new Set(['ou_owner', 'ou_alice']);
  let harness = await open(directory, known, clock, members);
  cleanups.push(() => harness.close());
  await harness.repos.agents.save(agentConfigSchema.parse({ id: 'agent', name: 'Agent', command: process.execPath, cwd: directory, protocol: 'pipe' }));
  await harness.config({ appId, appSecret: 'synthetic', defaultAgentId: 'agent', workspace: directory, fullTrustConfirmed: true, listening: true, mentionPolicy: 'always' });
  await harness.groups.sync(appId);
  return { chats: known, members, clock, get h() { return harness; },
    async restart() { await harness.close(); harness = await open(directory, known, clock, members); return harness; } };
}
const rule = (patch: Partial<LarkGroupRule> = {}): LarkGroupRule => ({ id: 'duty', name: '值班群', match: '值班-*', enabled: true, ...patch });
const sources = [{ appId: 'cli_monitor', name: '监控' }];
const withScenario = (patch: Partial<LarkGroupRule> = {}) => rule({ owner: { openId: 'ou_owner', name: '负责人' }, scenarios: { alarm: { enabled: true, params: { sources } } }, ...patch });

describe('规则怎么落到群上', () => {
  it('保存规则后立即对命中的群生效，改规则立即跟着变，群设置里不留副本', async () => {
    const { h } = await fixture();
    await h.config({ groupRules: [rule({ participation: 'selective', instructions: '先给结论', maxProactivePerHour: 2 })] });
    expect(await h.settings()).toMatchObject({ participation: 'selective', instructions: '先给结论', maxProactivePerHour: 2 });
    expect(await h.groups.resolved((await readLarkConfig(h.repos.config, appId))!, 'oc_duty')).toMatchObject({ mentionPolicy: 'topic' });
    await h.config({ groupRules: [rule({ instructions: '改过的指令' })] });
    expect(await h.settings()).toMatchObject({ participation: 'off', instructions: '改过的指令', maxProactivePerHour: 6 });
    expect(await h.repos.collaboration.getSettings(duty)).toMatchObject({ instructions: '', inheritParticipation: true });
  });

  it('没有进群事件的老群同步后就命中；改名后按新名字重新匹配，说明随之变化', async () => {
    const f = await fixture();
    const { h } = f;
    await h.config({ groupRules: [rule({ instructions: '值班指令' }), rule({ id: 'project', name: '项目群', match: '项目-*', instructions: '项目指令' })] });
    expect((await h.overview()).groupStatus.rule).toMatchObject({ chatName: '值班-支付', rule: { id: 'duty', name: '值班群' } });
    f.chats.set('oc_duty', { name: '项目-支付', external: false });
    await h.groups.sync(appId);
    expect((await h.settings()).instructions).toBe('项目指令');
    f.chats.set('oc_duty', { name: '闲聊', external: false });
    await h.groups.sync(appId);
    const { rule: status } = (await h.overview()).groupStatus;
    expect(status).toMatchObject({ chatName: '闲聊', reason: '群名没有命中任何规则。' });
    expect(status.rule).toBeUndefined();
    expect((await h.settings()).instructions).toBe('');
  });

  it('改名后没有手动同步，超过一小时的下一次使用会重新核对名字', async () => {
    const f = await fixture();
    await f.h.config({ groupRules: [rule({ instructions: '值班指令' })] });
    f.chats.set('oc_duty', { name: '闲聊', external: false });
    f.clock.now = new Date(f.clock.now.getTime() + 3_600_001);
    await f.h.groups.externalStatus((await readLarkConfig(f.h.repos.config, appId))!, 'oc_duty');
    expect((await f.h.settings()).instructions).toBe('');
  });

  it('入群事件带来的名字先用上；晚到的旧事件不覆盖新名字；没带外部标记的不采用', async () => {
    const f = await fixture();
    const { h, clock } = f;
    await h.config({ groupRules: [rule({ instructions: '值班指令' })] });
    await h.groups.noteBotAdded(appId, 'oc_new', { name: '值班-新群', external: false, at: clock.now.getTime() });
    expect((await h.settings('oc_new')).instructions).toBe('值班指令');
    await h.groups.noteBotAdded(appId, 'oc_new', { name: '旧名字', external: false, at: clock.now.getTime() - 1000 });
    expect((await h.settings('oc_new')).instructions).toBe('值班指令');
    await h.groups.noteBotAdded(appId, 'oc_other', { name: '值班-另一个' });
    expect((await h.settings('oc_other')).instructions).toBe('');
  });

  it('外部群和还没确认的群不套规则，也不算进命中数', async () => {
    const { h } = await fixture({ oc_duty: { name: '值班-支付', external: false }, oc_ext: { name: '值班-客户', external: true }, oc_unknown: { name: '值班-未知' } });
    await h.config({ externalGroupAccess: 'allow', groupRules: [rule({ instructions: '值班指令' })] });
    expect((await h.settings('oc_ext')).instructions).toBe('');
    expect((await h.settings('oc_unknown')).instructions).toBe('');
    expect((await h.entry('oc_ext')).rule!.reason).toBe('外部群不套用群名规则。');
    expect((await h.call('POST', `/api/lark/bots/${appId}/group-rules/preview`, { match: '值班-*' })).body)
      .toEqual({ count: 1, names: ['值班-支付'], total: 3, external: 1, unknown: 1 });
    expect((await h.rules.overview(appId)).rules[0]!.matched).toEqual({ count: 1, names: ['值班-支付'] });
  });

  it('退群的群不再算进命中数和预览', async () => {
    const f = await fixture({ oc_duty: { name: '值班-支付', external: false }, oc_two: { name: '值班-物流', external: false } });
    await f.h.config({ groupRules: [rule()] });
    f.chats.delete('oc_two');
    await f.h.groups.sync(appId);
    expect((await f.h.rules.overview(appId)).rules[0]!.matched).toEqual({ count: 1, names: ['值班-支付'] });
  });

  it('单群设过的项优先；可以改成总是用规则，也可以对某一项不用规则', async () => {
    const { h } = await fixture();
    await h.config({ groupRules: [rule({ participation: 'eager', instructions: '规则指令', maxProactivePerHour: 1 })] });
    expect((await h.setSettings('oc_duty', { instructions: '本群指令' })).status).toBe(200);
    const byField = async () => Object.fromEntries((await h.overview()).groupStatus.rule.fields.map((item: any) => [item.field, item.source]));
    expect(await h.settings()).toMatchObject({ instructions: '本群指令', maxProactivePerHour: 1, participation: 'eager' });
    expect(await byField()).toMatchObject({ instructions: 'group', maxProactivePerHour: 'rule', participation: 'rule' });
    expect((await h.options('oc_duty', { ruleChoices: { instructions: 'rule', participation: 'own' } })).status).toBe(200);
    expect(await h.settings()).toMatchObject({ instructions: '规则指令', participation: 'off' });
    expect(await byField()).toMatchObject({ instructions: 'rule', participation: 'bot' });
    await h.options('oc_duty', { ruleChoices: { instructions: 'auto', participation: 'auto' } });
    expect(await h.settings()).toMatchObject({ instructions: '本群指令', participation: 'eager' });
  });

  it('任务执行中同事的话：本群单独设置、规则、机器人依次取值，改动后立即生效', async () => {
    const { h } = await fixture();
    const effective = async () => (await h.groups.resolved((await readLarkConfig(h.repos.config, appId))!, 'oc_duty')).colleagueInput ?? 'direct';
    expect(await effective()).toBe('direct');
    await h.config({ groupRules: [rule({ colleagueInput: 'adopt' })] });
    expect(await effective()).toBe('adopt');
    expect((await h.overview()).groupStatus.colleagueInput).toEqual({ effective: 'adopt' });
    expect((await h.options('oc_duty', { ruleChoices: { colleagueInput: 'rule' } })).status).toBe(200);
    // 单独设置后不再沿用之前「总是用规则」的选择。
    expect((await h.options('oc_duty', { colleagueInput: 'direct' })).status).toBe(200);
    expect(await effective()).toBe('direct');
    expect((await h.overview()).groupStatus.colleagueInput).toEqual({ override: 'direct', effective: 'direct' });
    expect((await h.options('oc_duty', { colleagueInput: 'inherit' })).status).toBe(200);
    expect(await effective()).toBe('adopt');
    expect((await h.options('oc_duty', { colleagueInput: 'ask' })).status).toBe(400);
  });

  it('整张表单一起保存时，没改过的规则值不会被拷进本群；改成默认值也算本群自己设的', async () => {
    const { h } = await fixture();
    await h.config({ groupRules: [rule({ participation: 'selective', instructions: '规则指令', maxProactivePerHour: 1 })] });
    const shown = await h.settings();
    await h.setSettings('oc_duty', { inheritParticipation: shown.inheritParticipation, instructions: shown.instructions, notificationsPaused: true, maxProactivePerHour: shown.maxProactivePerHour });
    expect(await h.repos.collaboration.getSettings(duty)).toMatchObject({ instructions: '', notificationsPaused: true, maxProactivePerHour: 6 });
    await h.config({ groupRules: [rule({ participation: 'selective', instructions: '新的规则指令', maxProactivePerHour: 1 })] });
    expect((await h.settings()).instructions).toBe('新的规则指令');
    await h.setSettings('oc_duty', { maxProactivePerHour: 6 });
    expect((await h.settings()).maxProactivePerHour).toBe(6);
  });

  it('同时改同一个群的不同选项，两边都留下', async () => {
    const { h } = await fixture();
    const results = await Promise.all([h.options('oc_duty', { ruleChoices: { instructions: 'own' } }), h.options('oc_duty', { ruleChoices: { participation: 'own' } }), h.options('oc_duty', { externalAccess: 'allow' })]);
    expect(results.map(item => item.status)).toEqual([200, 200, 200]);
    expect(JSON.parse((await h.repos.config.get(`lark.group-options.${appId}.oc_duty`))!)).toEqual({ externalAccess: 'allow', ruleChoices: { instructions: 'own', participation: 'own' } });
    expect((await h.options('oc_duty', { ruleChoices: { allowedUsers: 'rule' } })).status).toBe(400);
  });

  it('命中规则不改变谁能派活和高危权限', async () => {
    const { h } = await fixture();
    await h.config({ allowedUsers: [{ openId: 'ou_owner', name: '负责人' }], groupRules: [rule({ participation: 'eager' })] });
    await h.groups.ensureParticipationGroup(appId, 'oc_duty');
    expect(await h.groups.authorize(appId, 'oc_duty', 'ou_alice', 'task.create')).toMatchObject({ allowed: false });
    expect(await h.groups.authorize(appId, 'oc_duty', 'ou_owner', 'task.create')).toMatchObject({ allowed: true });
    expect(await h.groups.authorize(appId, 'oc_duty', 'ou_owner', 'high_risk.execute')).toMatchObject({ allowed: false });
  });

  it('/status 写明命中的规则和每一项的来源', async () => {
    const { h } = await fixture();
    await h.config({ groupRules: [rule({ participation: 'selective', instructions: '规则指令' })] });
    await h.setSettings('oc_duty', { instructions: '本群指令' });
    const text = await h.participation.describe(duty);
    expect(text).toContain('**群名规则**：命中「值班群」；来自规则：接话方式；本群自己设的：群指令');
  });
});

describe('规则里的场景包要负责人确认', () => {
  it('保存后私聊负责人发卡；只有负责人本人点确认才生效，任务以对方名义发起', async () => {
    const { h } = await fixture();
    await h.config({ groupRules: [withScenario({ instructions: '规则指令' })] });
    await h.rules.requestConfirmations(appId);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({ receiveId: 'ou_owner', receiveIdType: 'open_id' });
    expect((await h.confirmation()).state).toBe('waiting');
    expect((await h.duty()).scenarios?.alarm).toBeUndefined();
    // 不起任务的部分不等确认。
    expect((await h.settings()).instructions).toBe('规则指令');
    expect(await h.click('ou_alice')).toMatchObject({ type: 'warning' });
    expect((await h.duty()).scenarios?.alarm).toBeUndefined();
    expect(await h.click('ou_owner')).toMatchObject({ type: 'success' });
    expect((await h.confirmation()).state).toBe('confirmed');
    expect((await h.duty()).scenarios?.alarm).toMatchObject({ enabled: true, requesterId: 'ou_owner', params: { sources }, rule: { id: 'duty', name: '值班群' } });
    expect((await h.repos.collaboration.getDuty(duty)).scenarios?.alarm).toBeUndefined();
    // 同一份内容不重复发卡。
    await h.rules.requestConfirmations(appId);
    expect(h.sent).toHaveLength(1);
  });

  it.each([
    ['匹配范围', { match: '值班*' }], ['场景参数', { scenarios: { alarm: { enabled: true, params: { sources, maxPerHour: 9 } } } }], ['负责人', { owner: { openId: 'ou_alice', name: 'Alice' } }]
  ])('%s变了就停用并重新发卡；旧卡点了无效', async (_name, patch) => {
    const { h } = await fixture();
    await h.config({ groupRules: [withScenario()] });
    await h.rules.requestConfirmations(appId);
    await h.click('ou_owner');
    await h.config({ groupRules: [withScenario(patch as Partial<LarkGroupRule>)] });
    expect((await h.confirmation()).state).toBe('waiting');
    expect((await h.duty()).scenarios?.alarm).toBeUndefined();
    await h.rules.requestConfirmations(appId);
    expect(h.sent).toHaveLength(2);
    await h.click('ou_owner', 'confirm', 1);
    expect((await h.confirmation()).state).toBe('waiting');
  });

  it('改名字、指令和顺序不用重新确认', async () => {
    const { h } = await fixture();
    await h.config({ groupRules: [withScenario()] });
    await h.rules.requestConfirmations(appId);
    await h.click('ou_owner');
    await h.config({ groupRules: [rule({ id: 'other', match: '项目-*' }), withScenario({ name: '新名字', instructions: '新指令', participation: 'selective' })] });
    expect((await h.confirmation()).state).toBe('confirmed');
    expect((await h.duty()).scenarios?.alarm?.enabled).toBe(true);
  });

  it('发卡后规则改过，旧卡点了不生效', async () => {
    const { h } = await fixture();
    await h.config({ groupRules: [withScenario()] });
    await h.rules.requestConfirmations(appId);
    await h.config({ groupRules: [withScenario({ match: '*' })] });
    expect(await h.click('ou_owner')).not.toMatchObject({ type: 'success' });
    expect((await h.duty()).scenarios?.alarm).toBeUndefined();
  });

  it('负责人失去权限后场景停用并说明，恢复后不用再确认', async () => {
    const { h } = await fixture();
    await h.config({ groupRules: [withScenario()] });
    await h.rules.requestConfirmations(appId);
    await h.click('ou_owner');
    await h.config({ allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }] });
    expect(await h.confirmation()).toMatchObject({ state: 'owner_lost', message: expect.stringContaining('负责人「负责人」已不能使用') });
    expect((await h.duty()).scenarios?.alarm).toBeUndefined();
    expect(await h.participation.describe(duty)).toContain('已不能使用这个机器人');
    await h.config({ allowedUsers: [{ openId: 'ou_alice', name: 'Alice' }, { openId: 'ou_owner', name: '负责人' }] });
    expect((await h.duty()).scenarios?.alarm?.enabled).toBe(true);
  });

  it('只有邮箱名单时按邮箱判断负责人权限', async () => {
    const { h } = await fixture();
    await h.config({ allowedEmails: ['alice@example.test'], groupRules: [withScenario()] });
    expect((await h.confirmation()).state).toBe('owner_lost');
    await h.config({ groupRules: [withScenario({ owner: { openId: 'ou_alice' } })] });
    expect((await h.confirmation()).state).toBe('waiting');
  });

  it('负责人不在这个群里时起不了任务', async () => {
    const f = await fixture();
    await f.h.config({ groupRules: [withScenario()] });
    expect(await f.h.rules.requesterUnavailable(duty, 'ou_owner')).toBeUndefined();
    f.members.delete('ou_owner');
    expect(await f.h.rules.requesterUnavailable(duty, 'ou_owner')).toContain('负责人不在本群');
  });

  it('确认卡没发出去时说明原因，下次保存或手动重发会再试', async () => {
    const { h } = await fixture();
    await h.config({ groupRules: [withScenario()] });
    h.failSends(true);
    await h.rules.requestConfirmations(appId);
    expect((await h.confirmation()).state).toBe('send_failed');
    h.failSends(false);
    expect((await h.rules.resend(appId, 'duty')).state).toBe('waiting');
    expect(await h.click('ou_owner')).toMatchObject({ type: 'success' });
    await expect(h.rules.resend(appId, 'duty')).rejects.toMatchObject({ code: 'LARK_GROUP_RULE_CONFIRM_UNNEEDED' });
    await expect(h.rules.resend(appId, 'missing')).rejects.toMatchObject({ code: 'LARK_GROUP_RULE_NOT_FOUND' });
  });

  it('确认卡过期后写明要重发，重发后又能确认', async () => {
    const { h } = await fixture();
    await h.config({ groupRules: [withScenario()] });
    await h.rules.requestConfirmations(appId);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 24 * 3_600_000 + 60_000 });
    try {
      expect(await h.confirmation()).toMatchObject({ state: 'waiting', message: expect.stringContaining('已过期') });
      await h.rules.resend(appId, 'duty');
      expect(await h.confirmation()).toMatchObject({ state: 'waiting', message: expect.not.stringContaining('已过期') });
      expect(await h.click('ou_owner', 'confirm', 1)).toMatchObject({ type: 'warning' });
      expect(await h.click('ou_owner')).toMatchObject({ type: 'success' });
    } finally { vi.useRealTimers(); }
  });

  it('同时触发多次发卡，负责人只收到一张', async () => {
    const { h } = await fixture();
    await h.config({ groupRules: [withScenario()] });
    await Promise.all(Array.from({ length: 5 }, () => h.rules.requestConfirmations(appId)));
    expect(h.sent).toHaveLength(1);
  });

  it('本群自己关掉的场景不被规则打开；选「总是用规则」后才用规则的', async () => {
    const { h } = await fixture();
    await h.config({ groupRules: [withScenario()] });
    await h.rules.requestConfirmations(appId);
    await h.click('ou_owner');
    const { revision } = await h.duty();
    await h.participation.updateDuty(duty, { expectedRevision: revision, scenarios: { alarm: { enabled: false } } }, 'ou_admin');
    expect((await h.duty()).scenarios?.alarm).toMatchObject({ enabled: false });
    await h.options('oc_duty', { ruleChoices: { 'scenario:alarm': 'rule' } });
    expect((await h.duty()).scenarios?.alarm).toMatchObject({ enabled: true, requesterId: 'ou_owner' });
  });

  it('保存前拒绝不存在的场景包、非法参数和把自己当来源', async () => {
    const { h } = await fixture();
    const validate = (scenarios: LarkGroupRule['scenarios']) => () => h.rules.validate({ appId }, [withScenario({ scenarios })]);
    expect(validate({ missing: { enabled: true, params: {} } })).toThrow('没有可用的场景包');
    expect(validate({ alarm: { enabled: true, params: { sources, dedupeHours: 0 } } })).toThrow('设置不对');
    expect(validate({ alarm: { enabled: true, params: { sources: [{ appId }] } } })).toThrow('不能是本机器人自己');
    expect(validate({ alarm: { enabled: true, params: { sources } } })).not.toThrow();
  });

  it('管理接口：保存时校验场景包，按姓名找负责人，列出规则并重发确认卡', async () => {
    const { h } = await fixture();
    const people = [{ member_id: 'ou_owner', name: '示例成员' }, { member_id: 'ou_same_1', name: '重名' }, { member_id: 'ou_same_2', name: '重名' }];
    const fetcher = vi.fn(async (input: URL | string | Request) => {
      const { pathname } = new URL(String(input));
      if (pathname.includes('/tenant_access_token/')) return Response.json({ code: 0, tenant_access_token: 'synthetic', expire: 7200 });
      if (pathname.endsWith('/members/list')) return Response.json({ code: 0, data: { users: people, bots: [], has_more: false } });
      if (pathname.endsWith('/im/v1/chats')) return Response.json({ code: 0, data: { items: [{ chat_id: 'oc_duty', name: '值班-支付' }], has_more: false } });
      throw new Error(`unexpected ${pathname}`);
    });
    const app = await buildApp({ listSessions: async () => [] } as any, { lark: { env: { DUTYDECK_DISABLE_LARK_LISTENER: 'true' }, config: h.repos.config, agents: h.repos.agents, groupManager: h.groups, participation: h.participation, fetcher: fetcher as typeof fetch } });
    cleanups.push(() => app.close());
    const send = async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => { const response = await app.inject({ method, url, ...(payload ? { payload } : {}) }); return { status: response.statusCode, body: response.json() }; };
    const base = `/api/lark/bots/${appId}/group-rules`;
    expect(await send('POST', `${base}/owner`, { name: ' 示例成员 ' })).toEqual({ status: 200, body: { owner: { openId: 'ou_owner', name: '示例成员' } } });
    expect((await send('POST', `${base}/owner`, { name: '重名' })).status).toBe(409);
    expect((await send('POST', `${base}/owner`, {})).status).toBe(400);
    const save = (groupRules: unknown[]) => send('PUT', '/api/lark/config', { stage: 'agent', originalAppId: appId, groupRules });
    expect((await save([withScenario({ scenarios: { missing: { enabled: true, params: {} } } })])).body.error).toMatchObject({ code: 'LARK_GROUP_RULE_INVALID' });
    expect((await readLarkConfig(h.repos.config, appId))?.groupRules).toBeUndefined();
    expect(await save([withScenario()])).toMatchObject({ status: 200 });
    expect((await send('GET', base)).body).toMatchObject({ rules: [{ id: 'duty', confirmation: { state: 'waiting' }, matched: { count: 1 } }], scenarios: expect.arrayContaining([expect.objectContaining({ id: 'alarm' })]) });
    expect((await send('POST', `${base}/duty/confirmation`, {})).body).toMatchObject({ confirmation: { state: 'waiting' } });
    expect(h.sent).toHaveLength(1);
  });

  it('重启后规则、确认、单群选项和外部群判定都还在', async () => {
    const f = await fixture({ oc_duty: { name: '值班-支付', external: false }, oc_ext: { name: '客户群', external: true } });
    await f.h.config({ groupRules: [withScenario({ instructions: '规则指令', maxProactivePerHour: 1 })] });
    await f.h.rules.requestConfirmations(appId);
    await f.h.click('ou_owner');
    await f.h.options('oc_duty', { ruleChoices: { maxProactivePerHour: 'own' } });
    const h = await f.restart();
    h.client.getChatPreflightInfo.mockRejectedValue(new Error('offline'));
    h.client.listChats.mockRejectedValue(new Error('offline'));
    expect(await h.settings()).toMatchObject({ instructions: '规则指令', maxProactivePerHour: 6 });
    expect((await h.duty()).scenarios?.alarm).toMatchObject({ enabled: true, requesterId: 'ou_owner' });
    expect(await h.groups.authorize(appId, 'oc_ext', 'ou_alice', 'task.create')).toMatchObject({ allowed: false, code: 'LARK_EXTERNAL_GROUP_DENIED' });
    await h.rules.requestConfirmations(appId);
    expect(h.sent).toHaveLength(0);
  });
});

describe('外部群的判定', () => {
  const external = { oc_ext: { name: '客户群', external: true } };
  it('默认不响应；机器人和单群都能放开，单群也能单独关掉', async () => {
    const { h } = await fixture(external);
    const create = async () => (await h.groups.authorize(appId, 'oc_ext', 'ou_alice', 'task.create'));
    expect(await create()).toMatchObject({ allowed: false, code: 'LARK_EXTERNAL_GROUP_DENIED' });
    expect((await h.options('oc_ext', { externalAccess: 'allow' })).body).toEqual({ options: { externalAccess: 'allow' } });
    expect(await create()).toBeUndefined();
    await h.options('oc_ext', { externalAccess: 'inherit' });
    expect(await create()).toMatchObject({ allowed: false });
    await h.config({ externalGroupAccess: 'allow' });
    expect(await create()).toBeUndefined();
    await h.options('oc_ext', { externalAccess: 'deny' });
    expect(await create()).toMatchObject({ allowed: false });
    expect((await h.entry('oc_ext')).external).toEqual({ state: 'external', override: 'deny', denied: true });
  });

  it('配置过的群变成外部群后，下一次核对起拒绝；管理员仍能查看和中断', async () => {
    const f = await fixture();
    await f.h.groups.save(appId, 'oc_duty', { expectedRevision: 0, patch: {} });
    expect(await f.h.groups.authorize(appId, 'oc_duty', 'ou_alice', 'turn.append')).toMatchObject({ allowed: true });
    f.chats.set('oc_duty', { name: '值班-支付', external: true });
    await f.h.groups.sync(appId);
    for (const action of ['task.create', 'turn.append', 'group_tools.send', 'high_risk.execute'] as const) {
      expect(await f.h.groups.authorize(appId, 'oc_duty', 'ou_alice', action)).toMatchObject({ allowed: false, code: 'LARK_EXTERNAL_GROUP_DENIED' });
    }
    expect(await f.h.groups.authorize(appId, 'oc_duty', undefined, 'turn.append', undefined, { installationOwner: true })).toMatchObject({ allowed: false });
    for (const action of ['task.view_result', 'run.interrupt'] as const) expect(await f.h.groups.authorize(appId, 'oc_duty', undefined, action, undefined, { installationOwner: true })).toMatchObject({ allowed: true });
    expect(await f.h.groups.contextReadAllowed(appId, 'oc_duty')).toBe(false);
  });

  it('外部群不会因为默认参与或规则被自动启用', async () => {
    const { h } = await fixture(external);
    await h.config({ defaultGroupParticipation: 'selective', groupRules: [rule({ match: '*', participation: 'eager' })] });
    await h.groups.ensureParticipationGroup(appId, 'oc_ext');
    const owner = (await h.groups.owner(appId))!;
    expect(await h.repos.groupBindings.getByNaturalKey(owner.channelBotId, 'oc_ext')).toBeUndefined();
  });

  it('读不到标记：内部人照常，别的租户的人当场拒绝并记住，内部群不受影响', async () => {
    const { h } = await fixture({ oc_unknown: { name: '不明群' } });
    const config = (await readLarkConfig(h.repos.config, appId))!;
    const home = { tenantKey: 'tenant_home' };
    expect(await h.groups.externalStatus(config, 'oc_unknown', { actor: { ...home, senderTenantKey: 'tenant_home' } })).toEqual({ state: 'unknown', denied: false });
    expect(await h.groups.externalStatus(config, 'oc_unknown', { actor: { senderTenantKey: 'tenant_home' } })).toMatchObject({ denied: false });
    expect(await h.groups.externalStatus(config, 'oc_unknown', { actor: {} })).toMatchObject({ denied: false });
    expect(await h.participation.describe({ appId, chatId: 'oc_unknown' })).toContain('还没读到本群是不是外部群');
    // 信封没带租户时，用同步时记下的应用租户比较。
    expect(await h.groups.externalStatus(config, 'oc_unknown', { actor: { senderTenantKey: 'tenant_other' } })).toMatchObject({ state: 'external', denied: true });
    expect(await h.groups.authorize(appId, 'oc_unknown', 'ou_alice', 'task.create')).toMatchObject({ allowed: false });
  });

  it('查询失败沿用已知结果，几分钟内不反复查；从没读到过时留下提示记录', async () => {
    const f = await fixture(external);
    const config = (await readLarkConfig(f.h.repos.config, appId))!;
    f.h.client.getChatPreflightInfo.mockRejectedValue(new Error('no permission'));
    f.clock.now = new Date(f.clock.now.getTime() + 3_600_001);
    expect(await f.h.groups.externalStatus(config, 'oc_ext')).toMatchObject({ denied: true });
    for (let index = 0; index < 3; index++) expect(await f.h.groups.externalStatus(config, 'oc_never')).toEqual({ state: 'unknown', denied: false });
    expect(f.h.client.getChatPreflightInfo.mock.calls.filter(([id]) => id === 'oc_never')).toHaveLength(1);
    expect(JSON.parse((await f.h.repos.config.get(`lark.chat-facts.${appId}.oc_never`))!)).toMatchObject({ unread: true });
    f.h.client.getChatPreflightInfo.mockResolvedValue({ name: '其实是外部群', external: true, chatMode: 'group' } as any);
    f.clock.now = new Date(f.clock.now.getTime() + 5 * 60_000 + 1);
    expect(await f.h.groups.externalStatus(config, 'oc_never')).toMatchObject({ denied: true });
  });
});
