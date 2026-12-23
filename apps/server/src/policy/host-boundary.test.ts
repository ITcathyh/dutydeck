// 点卡片按钮触发的外部写入也受权限档案和类别确认约束：真实示例插件、真实凭据服务、真实巡检和按钮处理，只有飞书是桩。
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { approvalRulesSchema, type FollowupChange, type RoleProfileInput } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';
import { larkBotsConfigKey } from '../bots/config.js';
import { FollowupPatrols, type FollowupChannel } from '../followup/patrol.js';
import { FollowupSources } from '../followup/sources.js';
import { FollowupStore, type FollowupCard } from '../followup/store.js';
import { followupCardInput } from '../lark/cards/followup-card.js';
import { followup } from '../lark/handlers/followup-buttons.js';
import { CredentialGrants } from '../plugins/credential-grants.js';
import { PluginCredentialService } from '../plugins/credential-service.js';
import { recentCredentialUses } from '../plugins/credential-uses.js';
import { PluginHost } from '../plugins/host.js';
import { PluginStore } from '../plugins/store.js';
import { credentialBoundary, sessionBoundary } from './host-boundary.js';
import { RoleBoundaries } from './role-boundary.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
const scope = { appId: 'cli_a', chatId: 'oc_team' }, day = 86_400_000;
const rules = (changes: object) => approvalRulesSchema.parse([{ id: 'change', category: { id: 'change', name: '改待办' }, approvers: { users: [{ openId: 'ou_first', name: 'First' }] }, ...changes }]);
const updateRule = rules({ category: { id: 'update', name: '改待办' } });

async function harness(bot: Record<string, unknown> = {}, operations: Record<string, string> = { create: 'bot', update: 'bot' }) {
  const dir = await mkdtemp(join(tmpdir(), 'dutydeck-host-boundary-')); cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'todos.json');
  await writeFile(file, JSON.stringify({ priorities: ['P0', 'P1'], items: [{ id: 'todo_1', title: '补上重试', status: 'open', owner: { id: 'alice' }, dueDate: '2099-01-01', priority: 'P1', updatedAt: new Date(Date.now() - 60 * day).toISOString() }], signals: [] }));
  const store = new PluginStore(join(dir, 'data')); await store.install(resolve(import.meta.dirname, '../../../../examples/plugins/team-todos'), { yes: true });
  const host = await PluginHost.load({ dataDir: store.dataDir }); cleanups.push(() => host.dispose());
  await host.bindings.save({ plugin: 'team-todos', botAppId: scope.appId, chatId: scope.chatId, enabled: true, config: { file }, secrets: {}, skills: [], credentials: { todos: { operations } }, expectedRevision: 0 } as never, host.active.find(item => item.entry.name === 'team-todos')!.plugin.manifest);
  const repos = createRepositories(':memory:'); cleanups.push(() => repos.close());
  const configure = (changes: Record<string, unknown>) => repos.config.set(larkBotsConfigKey, JSON.stringify([{ appId: scope.appId, appSecret: 'fixture', listening: true, defaultAgentId: 'agent', ...changes }]));
  await configure(bot);
  const roleBoundaries = new RoleBoundaries({ store: repos.config, sessions: { get: async () => null }, agents: { get: async () => null, list: async () => [] }, originOf: async () => undefined, processGuarded: () => true, hookStatus: async () => ({}) as never });
  const riskRequest = vi.fn(async () => ({})), log = { warn: vi.fn() };
  const credentials = new PluginCredentialService({ host, config: repos.config, turns: { resolve: async () => { throw new Error('没有 Agent 轮次'); } }, grants: new CredentialGrants(repos.config, undefined as never), identity: undefined as never, notify: async () => undefined, log, canUseBot: async () => true, personName: async () => 'Alice', taskOpen: () => false,
    boundary: (turn, presented) => credentialBoundary({ roleBoundaries, sessions: repos.sessions, execution: repos.execution, riskRequest }, turn, presented) });
  const sources = new FollowupSources({ host, credentials, collaboration: repos.collaboration, log });
  const cards = new Map<string, FollowupCard & { messageId: string }>(), clock = { now: new Date().setHours(10, 1, 0, 0) }; // 每周汇总在周一 10:00
  const channel: FollowupChannel = { apps: async () => [scope.appId], gate: async () => ({ state: 'ok' }), quietUntil: async () => undefined, authorized: async () => true, open: async () => true, internal: async () => true, chatName: async () => '值班群', personName: async () => 'Alice',
    send: async card => { const sent = { ...structuredClone(card), messageId: `om_${cards.size + 1}` }; cards.set(card.id, sent); return sent; }, update: async card => { cards.set(card.id, { ...structuredClone(card), messageId: cards.get(card.id)!.messageId }); }, text: async () => undefined };
  const patrols = new FollowupPatrols({ store: new FollowupStore(repos.config), sources, channel, log, now: () => clock.now, replyWithinMs: 10_000 });
  const click = async (card: FollowupCard, action: string, by: string, entry?: string) => {
    const toast = await followup({ followups: patrols, reconcileConfig: { appId: scope.appId } } as never, { workflow: { dutydeck_followup: action, card: card.id, ...(entry ? { entry } : {}) }, operatorOpenId: by, context: { messageId: cards.get(card.id)!.messageId } } as never);
    await patrols.idle(); return toast;
  };
  return { repos, configure, roleBoundaries, riskRequest, credentials, file, sources, cards, clock, patrols, click, read: async () => JSON.parse(await readFile(file, 'utf8')).items as Array<Record<string, unknown>>, uses: () => recentCredentialUses(repos.config),
    /** 保存巡检、点「开始」，走到给负责人的私信卡。 */
    async directCard() {
      const { revision } = await patrols.view(scope);
      await patrols.save(scope, { source: 'team-todos/todos', responsible: { openId: 'ou_admin', name: '管理员' }, owners: { alice: 'ou_alice' } } as never, revision); await patrols.idle();
      await click([...cards.values()][0]!, 'start', 'ou_admin');
      for (let count = 0; count < 9 && ![...cards.values()].some(card => card.kind === 'direct'); count++) { clock.now += day; await patrols.tick(); await patrols.idle(); }
      return [...cards.values()].find(card => card.kind === 'direct')!;
    } };
}
const shown = (card: FollowupCard) => JSON.stringify(followupCardInput(card).elements);
const profile = (namedTools: string[]): RoleProfileInput => ({ id: 'records', name: '记录助手', namedTools }) as RoleProfileInput;

it('按钮写入命中类别规则时直接拒绝：不发确认卡，卡片写明原因，条目还能再点；规则撤掉后同一张卡照常写入', async () => {
  const h = await harness({ approvalRules: updateRule }), card = await h.directCard(), id = card.entries[0]!.id;
  const toast = await h.click(card, 'done', 'ou_alice', id);
  expect(toast).toEqual({ type: 'warning', content: '这属于「改待办」。这类操作要由指定的人确认，请在话题里让机器人执行。没有写入。' });
  expect((await h.read())[0]).toMatchObject({ status: 'open' }); expect(h.riskRequest).not.toHaveBeenCalled();
  const after = h.cards.get(card.id)!;
  expect(after.entries[0]).toMatchObject({ state: 'open', note: expect.stringContaining('要由指定的人确认') });
  expect(shown(after)).toContain('请在话题里让机器人执行'); expect(shown(after)).toContain('已做完'); expect(shown(after)).not.toContain('结果未知');
  expect(await h.uses()).toMatchObject([{ result: 'refused', code: 'CREDENTIAL_BOUNDARY_DENIED', requesterOpenId: 'ou_alice', operation: { id: 'update' } }]);
  await h.configure({});
  expect(await h.click(card, 'done', 'ou_alice', id)).toMatchObject({ type: 'success' });
  expect((await h.read())[0]).toMatchObject({ status: 'done' });
});

it('没有命中规则、档案也放行时一次点击就写成', async () => {
  const h = await harness({ approvalRules: rules({ category: { id: 'delete', name: '删除' }, commands: ['todos delete'] }), roleProfileId: 'records' });
  await h.roleBoundaries.save(profile(['credential:team-todos/todos/update']));
  const card = await h.directCard();
  expect(await h.click(card, 'done', 'ou_alice', card.entries[0]!.id)).toMatchObject({ type: 'success' });
  expect((await h.read())[0]).toMatchObject({ status: 'done' }); expect(h.riskRequest).not.toHaveBeenCalled();
});

it('权限档案不允许、档案丢失或查询出错时都拒绝，条目保持可操作', async () => {
  const h = await harness({ roleProfileId: 'records' }), card = await h.directCard(), id = card.entries[0]!.id;
  const refused = async (text: string) => {
    expect(await h.click(card, 'done', 'ou_alice', id)).toEqual({ type: 'warning', content: expect.stringContaining(text) });
    expect(h.cards.get(card.id)!.entries[0]).toMatchObject({ state: 'open', note: expect.stringContaining(text) }); expect((await h.read())[0]).toMatchObject({ status: 'open' });
  };
  await refused('绑定的权限档案「records」不存在');
  await h.roleBoundaries.save(profile(['credential:team-todos/todos/create']));
  await refused('权限档案「记录助手」没有放行这个操作（credential:team-todos/todos/update），没有写入');
  await h.roleBoundaries.save(profile(['credential:team-todos/todos/update']));
  vi.spyOn(h.roleBoundaries, 'effective').mockRejectedValueOnce(new Error('disk'));
  await refused('权限检查出错，按拒绝处理');
  expect(await h.click(card, 'done', 'ou_alice', id)).toMatchObject({ type: 'success' });
});

it.each([['巡检所属的群', 'oc_team'], ['点按钮的群', 'oc_side']])('只有%s绑了不允许的档案，也拒绝', async (_name, chatId) => {
  const h = await harness();
  await h.roleBoundaries.save(profile([])); await h.roleBoundaries.bindGroup(scope.appId, chatId, 'records');
  const change: FollowupChange = { kind: 'update', id: 'todo_1', status: 'done', note: 'x', requestedBy: { id: 'alice', openId: 'ou_alice', name: 'Alice' } };
  const write = (origin: { chatId: string; chatType: 'group' | 'p2p' }) => h.sources.resolve('team-todos/todos', scope).write(change, { operator: { appId: scope.appId, openId: 'ou_alice' }, origin, reference: 'click', assertCurrent: async () => undefined });
  await expect(write({ chatId: 'oc_side', chatType: 'group' })).rejects.toMatchObject({ code: 'CREDENTIAL_BOUNDARY_DENIED', message: expect.stringContaining('权限档案「记录助手」') });
  expect((await h.read())[0]).toMatchObject({ status: 'open' });
  if (chatId === 'oc_side') { await write({ chatId: 'oc_team', chatType: 'group' }); expect((await h.read())[0]).toMatchObject({ status: 'done' }); }
});

it('Agent 那一轮的会话查不到时按拒绝处理，不当作没有约束', async () => {
  const h = await harness();
  await expect(sessionBoundary({ roleBoundaries: h.roleBoundaries, sessions: h.repos.sessions, execution: h.repos.execution, riskRequest: h.riskRequest }, { sessionId: 'ses_gone', taskId: 't', attemptId: 'a' })).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
});

it('新增用机器人、修改用请求人：跨群新增的回执丢了，原事项完成后再点同一张卡也不会新增第二条', async () => {
  const h = await harness({}, { create: 'bot', update: 'requester' }); await h.directCard(); const { patrols } = h, run = h.credentials.runForOperator.bind(h.credentials);
  vi.spyOn(h.credentials, 'runForOperator').mockImplementation(async input => ({ ...await run(input), exitCode: 124, timedOut: true }));
  await patrols.propose({ ...scope, chatId: 'oc_side' }, [{ title: '补监控' }], { sessionId: 's1', taskId: 't1' }); const card = [...h.cards.values()].at(-1)!; expect(card).toMatchObject({ kind: 'closing' });
  const { content } = (await h.click(card, 'record', 'ou_alice', '1'))!; expect(content).toContain('已提交'); expect(content).not.toContain('授权');
  const data = JSON.parse(await readFile(h.file, 'utf8')); expect(data.items).toHaveLength(2); Object.assign(data.items[1], { status: 'done', closedAt: new Date().toISOString() }); await writeFile(h.file, JSON.stringify(data));
  await h.click(card, 'record', 'ou_alice', '1'); expect(await h.read()).toHaveLength(2);
});
