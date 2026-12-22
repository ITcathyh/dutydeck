import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync, symlinkSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentConfig, Session, SessionUsageSnapshot } from '@dutydeck/shared';
import { accountQuotaLine, createAccountQuotas } from './accounts.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const at = Date.parse('2026-03-02T12:00:00Z');
const window = (usedPercent: number, observedAt: string, resetsAt = '2026-03-02T15:00:00Z') => ({ usedPercent, observedAt, resetsAt: Date.parse(resetsAt) / 1000 });
const agent = (id: string, patch: Partial<AgentConfig> = {}): AgentConfig => ({ id, name: id, command: 'codex', args: [], protocol: 'acp', adapterId: 'codex', cwd: '/tmp', env: {}, permissionMode: 'ask', timeout: 0,
  capabilities: { pause: false, resume: true }, builtin: true, ...patch });
const claude = (id: string, patch: Partial<AgentConfig> = {}) => agent(id, { command: 'claude', adapterId: 'claude-code', ...patch });
let clock = 0;
const session = (id: string, agentId: string, patch: Partial<Session> = {}): Session => ({ id, agentId, state: 'idle', cwd: '/tmp', runId: 'r', createdAt: '2026-03-01T00:00:00Z',
  updatedAt: new Date(at - ++clock * 1000).toISOString(), protocol: 'acp', ...patch });

function setup(agents: AgentConfig[], sessions: Session[], snapshots: Record<string, SessionUsageSnapshot['rateLimits']>, own: Record<string, 'bot' | 'agent'> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dd-accounts-')); roots.push(home);
  const reads: string[] = [];
  const state = { now: at };
  const quotas = createAccountQuotas({ agents: { list: async () => agents, get: async (id: string) => agents.find(item => item.id === id) } as any, sessions: { list: async () => [...sessions] } as any }, {
    env: { HOME: home, PATH: '/usr/bin' }, now: () => state.now,
    snapshot: async id => { reads.push(id); return { rateLimits: snapshots[id] }; },
    ownCredential: async (item, appId) => own[`${item.id}:${appId}`] ?? own[item.id]
  });
  return { quotas, reads, home, state };
}

it('共用登录目录的内置 Agent 合并成一个账号，每个窗口取最新的读数', async () => {
  const h = setup([agent('codex'), agent('codex-pty')], [session('a', 'codex'), session('b', 'codex-pty')], {
    a: { fiveHour: window(40, '2026-03-02T11:00:00Z'), sevenDay: window(10, '2026-03-02T11:50:00Z') },
    b: { fiveHour: window(55, '2026-03-02T11:30:00Z'), sevenDay: window(9, '2026-03-02T11:00:00Z') }
  });
  expect(await h.quotas.list()).toEqual([{ client: 'codex', agents: [{ id: 'codex', name: 'codex' }, { id: 'codex-pty', name: 'codex-pty' }],
    windows: { fiveHour: window(55, '2026-03-02T11:30:00Z'), sevenDay: window(10, '2026-03-02T11:50:00Z') } }]);
});

it('CODEX_HOME 指向同一个真实目录时算同一个账号，不同目录分开', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dd-codex-home-')); roots.push(root);
  mkdirSync(join(root, 'one')); mkdirSync(join(root, 'two')); symlinkSync(join(root, 'one'), join(root, 'link'));
  const h = setup([agent('one', { env: { CODEX_HOME: join(root, 'one') } }), agent('link', { env: { CODEX_HOME: join(root, 'link') } }), agent('two', { env: { CODEX_HOME: join(root, 'two') } })],
    [session('a', 'one'), session('b', 'link'), session('c', 'two')], {});
  expect((await h.quotas.list()).map(account => account.agents.map(item => item.id))).toEqual([['one', 'link'], ['two']]);
});

it.each<[string, Partial<AgentConfig>]>([
  ['环境变量里单独给了凭据', { env: { OPENAI_API_KEY: 'placeholder' } }],
  ['环境变量里单独给了网关地址', { env: { OPENAI_BASE_URL: 'https://gateway.example.com' } }],
  ['使用 Codex profile', { codexProfile: 'work' }],
  ['自定义 Agent，看不出包装命令登录了谁', { builtin: false }]
])('说不准是不是同一个账号时分开列：%s', async (_name, patch) => {
  const h = setup([agent('codex'), agent('other', patch)], [session('a', 'codex'), session('b', 'other')], { a: { fiveHour: window(40, '2026-03-02T11:00:00Z') } });
  const accounts = await h.quotas.list();
  expect(accounts.map(account => account.agents.map(item => item.id))).toEqual([['codex'], ['other']]);
  expect(accounts[1]!.windows).toEqual({});
});

it('机器人单独配置了 Claude 凭据时与登录账号分开；凭据来源不明的子步骤会话不算进来', async () => {
  const lark = (id: string, appId: string) => session(id, 'claude-code', { source: 'lark', sourceId: `${appId}:oc_1:group:thread:om_1` });
  const sessions = [lark('a', 'cli_a'), lark('b', 'cli_b'), session('child', 'claude-code', { source: 'work_item', sourceId: 'wi_1' })];
  const h = setup([claude('claude-code')], sessions, {
    a: { fiveHour: window(10, '2026-03-02T11:00:00Z') }, b: { fiveHour: window(80, '2026-03-02T11:40:00Z') }, child: { fiveHour: window(99, '2026-03-02T11:59:00Z') } }, { 'claude-code:cli_b': 'bot' });
  const accounts = await h.quotas.list();
  expect(accounts).toHaveLength(2);
  expect(accounts.find(account => account.appId === 'cli_b')!.windows.fiveHour!.usedPercent).toBe(80);
  expect(accounts.find(account => !account.appId)!.windows.fiveHour!.usedPercent).toBe(10);
  expect((await h.quotas.forSession(sessions[1]!))!.windows.fiveHour!.usedPercent).toBe(80);
});

it('不上报额度的 Agent 照实列为没有数据；每个账号只读最近几个会话，一分钟内复用结果', async () => {
  const sessions = Array.from({ length: 8 }, (_, index) => session(`s${index}`, 'codex'));
  const other = session('o', 'gemini');
  const h = setup([agent('codex'), agent('gemini', { command: 'gemini', adapterId: 'gemini' })], [...sessions, other], {});
  expect((await h.quotas.list()).find(account => account.agents[0]!.id === 'gemini')).toEqual({ agents: [{ id: 'gemini', name: 'gemini' }], windows: {} });
  expect(h.reads).toEqual(['s0', 's1', 's2', 's3', 's4']);
  expect(await h.quotas.forSession(other)).toBeUndefined();
  await h.quotas.list();
  expect(h.reads).toHaveLength(5);
  h.state.now += 60_001;
  await h.quotas.list();
  expect(h.reads).toHaveLength(10);
});

it('/status 的一行：有数据写用量、重置和数据时间，已重置或没有数据写未知', () => {
  const account = { client: 'codex' as const, agents: [], windows: { fiveHour: window(62.04, '2026-03-02T11:30:00Z'), sevenDay: window(97, '2026-03-01T01:00:00Z', '2026-03-02T10:00:00Z') } };
  const line = accountQuotaLine(account, at);
  expect(line).toContain('5 小时已用 62%');
  expect(line).toContain('数据截至');
  expect(line).toContain('7 天未知（已在');
  expect(line).not.toContain('97');
  expect(accountQuotaLine({ ...account, windows: {} }, at)).toContain('未知，这个账号还没有上报过用量');
});
