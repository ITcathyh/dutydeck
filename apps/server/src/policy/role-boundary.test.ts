import { afterEach, expect, it, vi } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import { approvalRulesSchema, toolCategories, type AgentConfig, type LarkHookStatus, type RoleProfileInput, type Session } from '@dutydeck/shared';
import Fastify from 'fastify';
import { larkBotsConfigKey } from '../bots/config.js';
import { agentEnforcement, missingEnforcement, requiredEnforcement } from './agent-enforcement.js';
import { inheritedRiskPolicy } from './high-risk.js';
import { registerRoleBoundaryRoutes, RoleBoundaries, roleBoundaryEnvKey, roleBoundaryPrompt } from './role-boundary.js';

const close: Array<() => void> = [];
afterEach(() => { for (const run of close.splice(0)) run(); });

const agent = (id: string, changes: Partial<AgentConfig> = {}): AgentConfig => ({ id, name: id, protocol: 'pty-cli', command: id, args: [], env: {}, timeout: 30, permissionMode: 'full-trust', capabilities: { pause: false, resume: true }, builtin: true, ...changes } as AgentConfig);
const rules = approvalRulesSchema.parse([{ id: 'publish', category: { id: 'publish', name: '发布' }, commands: ['deployctl publish'], approvers: { users: [{ openId: 'ou_first', name: 'First' }] } }]);

async function fixture() {
  const repos = createRepositories(':memory:');
  close.push(() => repos.close());
  const bots = async (changes: object) => repos.config.set(larkBotsConfigKey, JSON.stringify([{ appId: 'cli_example', appSecret: 'fixture', defaultAgentId: 'claude-code', ...changes }]));
  await bots({});
  const agents = [agent('claude-code'), agent('codex'), agent('cursor', { protocol: 'acp' })];
  const sessions = new Map<string, Session>();
  const session = (id: string, sourceId?: string, changes: Partial<Session> = {}) => { const value = { id, agentId: 'claude-code', cwd: '/work/repo', permissionMode: 'full-trust', source: sourceId ? 'lark' : 'work_item', sourceId, ...changes } as Session; sessions.set(id, value); return value; };
  const origins = new Map<string, string>();
  const hookStatus = vi.fn(async (): Promise<LarkHookStatus> => ({ supported: true, installed: true, writable: true, trustRequired: false, nativeReady: true }));
  const service = new RoleBoundaries({ store: repos.config, sessions: { get: async id => sessions.get(id) ?? null }, agents: { get: async id => agents.find(item => item.id === id) ?? null, list: async () => agents } as never,
    originOf: async id => origins.get(id), processGuarded: item => item.id === 'claude-code', hookStatus });
  return { repos, bots, service, session, origins, hookStatus };
}
const reader: RoleProfileInput = { id: 'reader', name: '只查询', tools: { read: true, execute: true }, commands: ['git log'] };

it('changes nothing for a bot without a profile or rules', async () => {
  const h = await fixture();
  const session = h.session('ses', 'cli_example:oc_group:group:thread:om_1');
  expect(await h.service.forSession(session)).toBeUndefined();
  expect(await h.service.attach(session, undefined)).toBeUndefined();
  const policy = { enabled: true, authorized: false, pattern: 'x' };
  expect(await h.service.attach(session, policy)).toBe(policy);
  const config = agent('cursor');
  expect(await h.service.markAgent(config, session)).toBe(config);
  await h.service.assertEnforceable({ ...session, agentId: 'cursor' });
  expect(await h.service.summary(session)).toBeUndefined();
  expect(h.hookStatus).not.toHaveBeenCalled();
});

it('shares one profile between bots and lets a group only add a second one', async () => {
  const h = await fixture();
  await h.service.save(reader);
  await h.service.save({ id: 'quiet', name: '本群' });
  await h.bots({ roleProfileId: 'reader', approvalRules: rules });
  await h.service.bindGroup('cli_example', 'oc_group', 'quiet');
  const names = async (sourceId: string) => (await h.service.forSession(h.session('ses', sourceId)))!.profiles.map(profile => profile.id);
  expect(await names('cli_example:oc_other:group:thread:om_1')).toEqual(['reader']);
  expect(await names('cli_example:oc_group:group:thread:om_1')).toEqual(['reader', 'quiet']);
  expect(await names('cli_example:oc_group:p2p')).toEqual(['reader']);
  const attached = (await h.service.attach(h.session('ses', 'cli_example:oc_group:group'), undefined, { gate: { url: 'http://localhost/x', turn: 't' } }))!;
  expect(attached).toMatchObject({ enabled: false, boundary: { mode: 'strict', gate: { turn: 't' }, rules: [{ id: 'publish', commands: ['deployctl publish'] }] } });
  expect(JSON.stringify(attached)).not.toContain('ou_first');
  expect(inheritedRiskPolicy(attached)).toEqual({ enabled: false, authorized: true, pattern: '' });
  await h.service.bindGroup('cli_example', 'oc_group', null);
  expect(await names('cli_example:oc_group:group')).toEqual(['reader']);
});

it('follows child sessions back to the bot that started them', async () => {
  const h = await fixture();
  await h.service.save(reader); await h.bots({ roleProfileId: 'reader' });
  h.session('root', 'cli_example:oc_group:group:thread:om_1');
  h.session('leader'); h.origins.set('leader', 'root');
  const worker = h.session('worker'); h.origins.set('worker', 'leader');
  expect((await h.service.forSession(worker))?.profiles[0]?.id).toBe('reader');
  expect(await h.service.forSession(h.session('web'))).toBeUndefined();
  expect((await h.service.forSession(h.session('scheduled', 'cli_example:oc_group:group:collaboration:m1', { source: 'schedule' })))?.profiles[0]?.id).toBe('reader');
  expect(await h.service.forSession(h.session('memory', 'cli_example:oc_group', { source: 'lark-memory' }))).toBeUndefined();
  h.origins.set('loop', 'loop');
  expect(await h.service.forSession(h.session('loop'))).toBeUndefined();
});

it('stops instead of running unrestricted when the bound profile is missing, and protects profiles in use', async () => {
  const h = await fixture();
  await h.bots({ roleProfileId: 'gone' });
  const session = h.session('ses', 'cli_example:oc_group:group');
  await expect(h.service.attach(session, undefined)).rejects.toMatchObject({ code: 'ROLE_PROFILE_MISSING' });
  await expect(h.service.assertEnforceable(session)).rejects.toMatchObject({ code: 'ROLE_PROFILE_MISSING' });
  await h.service.save(reader); await h.bots({ roleProfileId: 'reader' });
  await expect(h.service.remove('reader')).rejects.toMatchObject({ code: 'ROLE_PROFILE_IN_USE' });
  await h.bots({}); await h.service.remove('reader');
  expect(await h.service.list()).toEqual([]);
  await expect(h.service.remove('reader')).rejects.toMatchObject({ code: 'ROLE_PROFILE_NOT_FOUND' });
});

it('rejects unusable commands and concurrent edits', async () => {
  const h = await fixture();
  await expect(h.service.save({ ...reader, commands: ['bash -c'] })).rejects.toMatchObject({ code: 'ROLE_PROFILE_INVALID' });
  await expect(h.service.save({ ...reader, extra: true })).rejects.toMatchObject({ code: 'ROLE_PROFILE_INVALID' });
  const saved = await h.service.save(reader, 0);
  await expect(h.service.save(reader, 0)).rejects.toMatchObject({ code: 'ROLE_PROFILE_CHANGED' });
  const edits = await Promise.allSettled([h.service.save({ ...reader, name: 'A' }, saved.revision), h.service.save({ ...reader, name: 'B' }, saved.revision)]);
  expect(edits.filter(item => item.status === 'fulfilled')).toHaveLength(1);
  await expect(h.service.bindGroup('cli_example', 'oc_group', 'missing')).rejects.toMatchObject({ code: 'ROLE_PROFILE_MISSING' });
  await expect(h.service.bindGroup('cli_other', 'oc_group', 'reader')).rejects.toMatchObject({ code: 'LARK_BOT_NOT_FOUND' });
});

it('lists what each Agent can really block', () => {
  const ready = { supported: true, installed: true, nativeReady: true };
  const table = (item: AgentConfig, options: Partial<Parameters<typeof agentEnforcement>[1]> = {}) => agentEnforcement(item, { processGuarded: false, ...options }).enforceable;
  expect(table(agent('claude-code'), { processGuarded: true })).toEqual([...toolCategories]);
  expect(table(agent('codex'), { permissionMode: 'full-trust' })).toEqual(['edit', 'execute', 'named']);
  expect(table(agent('codex'), { permissionMode: 'ask' })).toEqual([]);
  expect(table(agent('codex-acp', { protocol: 'acp' }), { hook: ready })).toEqual(['edit', 'execute', 'named']);
  for (const hook of [{ ...ready, nativeReady: false }, { ...ready, installed: false }, { supported: true, installed: true }]) expect(table(agent('codex-acp', { protocol: 'acp' }), { hook })).toEqual([]);
  for (const id of ['cursor', 'pi', 'trae', 'gemini', 'custom']) expect(table(agent(id), { permissionMode: 'full-trust', hook: ready }), id).toEqual([]);

  const tools = { read: false, edit: false, execute: false, network: false, subagent: false };
  const profile = { id: 'p', name: 'P', tools, namedTools: [], commands: [], writableDirs: [] };
  expect(requiredEnforcement({ profiles: [], rules })).toEqual(['execute', 'named']);
  expect(requiredEnforcement({ profiles: [profile], rules: [] })).toEqual([...toolCategories]);
  const codex = agentEnforcement(agent('codex'), { processGuarded: false, permissionMode: 'full-trust' });
  expect(missingEnforcement({ profiles: [profile], rules: [] }, codex)).toEqual(['read', 'network', 'subagent']);
  expect(missingEnforcement({ profiles: [{ ...profile, tools: { ...tools, read: true, network: true, subagent: true } }], rules }, codex)).toEqual([]);
});

it('refuses to start an Agent that cannot enforce the profile unless the administrator accepts prompt-only', async () => {
  const h = await fixture();
  await h.service.save(reader); await h.bots({ roleProfileId: 'reader' });
  const session = h.session('ses', 'cli_example:oc_group:group');
  await h.service.assertEnforceable(session);
  expect(await h.service.summary(session)).toEqual({ profiles: ['只查询'], categories: [], mode: 'strict' });
  const failure = h.service.assertEnforceable({ ...session, agentId: 'cursor' });
  await expect(failure).rejects.toMatchObject({ code: 'ROLE_BOUNDARY_UNENFORCEABLE' });
  await expect(failure).rejects.toThrow(/Agent「cursor」做不到在执行前拦下.*权限档案「只查询」.*没有启动.*仅提示词约束/);
  await expect(h.service.assertEnforceable({ ...session, agentId: 'codex' })).rejects.toThrow('联网、子 Agent');
  await h.bots({ roleProfileId: 'reader', roleProfileEnforcement: 'prompt' });
  await h.service.assertEnforceable({ ...session, agentId: 'cursor' });
  expect((await h.service.summary({ ...session, agentId: 'cursor' }))!.mode).toBe('prompt');
  expect((await h.service.summary(session))!.mode).toBe('strict');
});

it('marks bound launches so a lost policy file is not read as unrestricted', async () => {
  const h = await fixture();
  await h.service.save(reader);
  const session = h.session('ses', 'cli_example:oc_group:group');
  const forged = agent('claude-code', { env: { [roleBoundaryEnvKey]: '1', KEEP: 'yes' } });
  expect((await h.service.markAgent(forged, session)).env).toEqual({ KEEP: 'yes' });
  await h.bots({ roleProfileId: 'reader' });
  expect((await h.service.markAgent(agent('claude-code'), session)).env).toEqual({ [roleBoundaryEnvKey]: '1' });
});

it('describes the boundary to the Agent', async () => {
  const h = await fixture();
  await h.service.save(reader); await h.bots({ roleProfileId: 'reader', approvalRules: rules });
  const text = roleBoundaryPrompt((await h.service.effective({ appId: 'cli_example' }))!);
  for (const part of ['权限档案「只查询」', '只能用 git log', '改文件：不可以', '「发布」（deployctl publish）']) expect(text).toContain(part);
  expect(text).not.toContain('First');
});

it('serves the management API to the installation administrator only', async () => {
  const h = await fixture();
  let allowed = false;
  const onChanged = vi.fn(async () => {});
  const app = Fastify(); close.push(() => { void app.close(); });
  app.setErrorHandler((error: Error & { code?: string; statusCode?: number }, _request, reply) => reply.code(error.statusCode ?? 500).send({ error: { code: error.code, message: error.message } }));
  registerRoleBoundaryRoutes(app, { service: h.service, authorize: () => allowed, onChanged });
  const group = '/api/role-profiles/groups/cli_example/oc_group';
  for (const [method, url, payload] of [['GET', '/api/role-profiles'], ['GET', '/api/role-profiles/agents'], ['POST', '/api/role-profiles', { profile: reader }], ['DELETE', '/api/role-profiles/reader'], ['PUT', group, { profileId: null }]] as const) {
    expect((await app.inject({ method, url, ...(payload ? { payload } : {}) })).statusCode, `${method} ${url}`).toBe(403);
  }
  allowed = true;
  expect((await app.inject({ method: 'POST', url: '/api/role-profiles', payload: { profile: reader, expectedRevision: 0 } })).json().profile).toMatchObject({ id: 'reader', revision: 1 });
  expect((await app.inject({ method: 'POST', url: '/api/role-profiles', payload: { profile: reader, expectedRevision: 0 } })).statusCode).toBe(409);
  expect((await app.inject({ method: 'PUT', url: group, payload: { profileId: 'reader' } })).json()).toEqual({ groups: [{ appId: 'cli_example', chatId: 'oc_group', profileId: 'reader' }] });
  expect((await app.inject('/api/role-profiles')).json()).toMatchObject({ profiles: [{ id: 'reader', usage: { bots: [], groups: [{ chatId: 'oc_group' }] } }], groups: [{ chatId: 'oc_group' }] });
  expect((await app.inject('/api/role-profiles/agents')).json().agents.map((item: { agentId: string; enforceable: string[] }) => [item.agentId, item.enforceable.length])).toEqual([['claude-code', 6], ['codex', 3], ['cursor', 0]]);
  expect(onChanged).toHaveBeenCalledTimes(2);
});
