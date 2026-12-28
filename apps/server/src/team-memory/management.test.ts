// 管理入口：HTTP 的参数和授权，命令行到 HTTP 的对应。
import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { RuntimeError } from '@dutydeck/shared';
import { createCliProgram } from '../cli-program.js';
import { runTeamMemoryCli, teamMemoryOperations } from './cli.js';
import { registerTeamMemoryRoutes } from './routes.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0)) await clean(); });
const base = '/api/lark/bots/cli_a/team-memory';

function setup(allowed = true) {
  const app = Fastify(); cleanups.push(() => app.close());
  app.setErrorHandler((error, _request, reply) => reply.code(error instanceof RuntimeError ? error.statusCode : 500).send({ code: (error as { code?: string }).code }));
  const memory = { searchForOwner: vi.fn(async () => []), now: Date.now, list: vi.fn(async () => ({ items: [], total: 0, counts: {} })), get: vi.fn(async () => ({ number: 3 })), act: vi.fn(), backfill: vi.fn(async () => ({ dryRun: true, total: 2, groups: [] })), bot: vi.fn(async () => ({})) };
  const organizer = { overview: vi.fn(async () => ({ enabled: true })), organize: vi.fn(async () => ({ pending: 4 })) };
  registerTeamMemoryRoutes(app, { memory: memory as never, organizer: organizer as never, authorize: async () => allowed });
  return { app, memory, organizer };
}

it('参数按约定传下去，不合格的拒绝', async () => {
  const { app, memory, organizer } = setup(), call = async (method: 'GET' | 'POST' | 'DELETE', path = '', payload?: object) => app.inject({ method, url: `${base}${path}`, ...(payload ? { payload } : {}) });
  await call('GET', '?status=pending,disputed&kind=rule&q=对账&limit=5'); expect(memory.list).toHaveBeenCalledWith('cli_a', { statuses: ['pending', 'disputed'], kind: 'rule', query: '对账', limit: 5, offset: 0 });
  expect((await call('GET', '/3')).json()).toEqual({ item: { number: 3 } });
  await call('POST', '/3/reject', { expectedRevision: 2, note: '说法不对' });
  expect(memory.act).toHaveBeenCalledWith('cli_a', 3, 'reject', { id: 'installation_owner', name: '安装管理员' }, { expected: { 3: 2 }, note: '说法不对' });
  await call('DELETE', '/3'); expect(memory.act).toHaveBeenLastCalledWith('cli_a', 3, 'delete', expect.anything(), {});
  const started = await call('POST', '/organize'); expect([started.statusCode, started.json()]).toEqual([202, { pending: 4 }]);
  await call('POST', '/backfill', { days: 7, dryRun: true }); expect(memory.backfill).toHaveBeenCalledWith('cli_a', { days: 7, dryRun: true });
  expect((await call('GET', '-status')).json()).toEqual({ enabled: true });
  for (const [method, path, payload] of [['GET', '?status=gone'], ['GET', '?limit=201'], ['GET', '/abc'], ['POST', '/3/confirm', { force: true }], ['POST', '/backfill', { days: 0 }], ['POST', '/backfill', { days: 91 }], ['POST', '/backfill', { days: 1, chatId: 'x' }]] as const) expect((await call(method, path, payload)).statusCode, `${method} ${path}`).toBe(400);
  expect((await call('POST', '/3/dispute', {})).statusCode).toBe(404); expect(organizer.organize).toHaveBeenCalledTimes(1);
});

it('只读查询会去掉关键词两端的空白，默认查 8 组，拒绝越界参数', async () => {
  const { app, memory } = setup(), search = (query: string) => app.inject({ method: 'GET', url: `${base}-search?${query}` });
  const empty = await search('q=+对账+扩容+');
  expect(empty.headers['cache-control']).toBe('no-store');
  expect(empty.json()).toEqual({ query: '对账 扩容', items: [], note: expect.stringContaining('没查到不代表没有这回事') });
  expect(memory.searchForOwner).toHaveBeenCalledWith('cli_a', '对账 扩容', 8);
  for (const [q, limit] of [['账', 1], ['账'.repeat(200), 20]] as const) {
    expect((await search(`q=${q}&limit=${limit}`)).statusCode).toBe(200);
    expect(memory.searchForOwner).toHaveBeenLastCalledWith('cli_a', q, limit);
  }
  for (const query of ['', 'q=+', `q=${'账'.repeat(201)}`, 'q=x&limit=0', 'q=x&limit=21', 'q=x&limit=1.5', 'q=x&limit=1e1', 'q=x&limit=x', 'q=x&status=removed']) {
    expect((await search(query)).statusCode, query).toBe(400);
  }
  expect(memory.searchForOwner).toHaveBeenCalledTimes(3);
  expect(memory.get).not.toHaveBeenCalled();
});

it('不是安装管理员一律拒绝，连读都不行', async () => {
  const { app, memory, organizer } = setup(false);
  for (const [method, path] of [['GET', ''], ['GET', '-search?q=对账'], ['GET', '-status'], ['GET', '/3'], ['POST', '/3/confirm'], ['DELETE', '/3'], ['POST', '/organize'], ['POST', '/backfill']] as const) expect((await app.inject({ method, url: `${base}${path}` })).statusCode, path).toBe(403);
  for (const mock of [memory.bot, memory.searchForOwner, memory.list, memory.get, memory.act, memory.backfill, organizer.overview, organizer.organize]) expect(mock).not.toHaveBeenCalled();
});

it('即使本机允许访问，带插件任务凭据也不能查询', async () => {
  const { app, memory } = setup();
  for (const headers of [{ authorization: 'Bearer v1.test' }, { 'x-dutydeck-tool-turn': 'test' }, { 'x-dutydeck-work-turn': 'test' }, { 'x-dutydeck-result-turn': 'test' }]) {
    const response = await app.inject({ method: 'GET', url: `${base}-search?q=对账`, headers });
    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe('TEAM_MEMORY_FORBIDDEN');
  }
  expect(memory.bot).not.toHaveBeenCalled();
  expect(memory.searchForOwner).not.toHaveBeenCalled();
});

it.each([
  [['search', '对账 扩容', '--limit', '3'], 'GET', '-search?q=%E5%AF%B9%E8%B4%A6+%E6%89%A9%E5%AE%B9&limit=3', undefined],
  [['list', '--status', 'pending', '--query', '对账'], 'GET', '?status=pending&q=%E5%AF%B9%E8%B4%A6', undefined],
  [['show', '#12'], 'GET', '/12', undefined], [['status'], 'GET', '-status', undefined], [['organize'], 'POST', '/organize', undefined],
  [['confirm', '12', '--expected-revision', '3'], 'POST', '/12/confirm', { expectedRevision: 3 }], [['delete', '12', '--note', '记错了'], 'DELETE', '/12', { note: '记错了' }],
  [['backfill', '--days', '7', '--dry-run'], 'POST', '/backfill', { days: 7, dryRun: true }]
] as const)('命令 %j 对应到接口', async (args, method, path, body) => {
  const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
  const fetcher = (async (url: unknown, init?: RequestInit) => { calls.push({ url: String(url), method: init?.method, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) }); return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }); }) as typeof fetch;
  const program = createCliProgram('test', { teamMemory: async (operation, number, input) => { await runTeamMemoryCli(operation, number, input, { fetcher, readToken: () => undefined, readState: () => undefined }); } });
  await program.parseAsync(['node', 'dutydeck', 'team-memory', ...args, '--app', 'cli_a', '--url', 'http://127.0.0.1:4310', '--database', '/tmp/isolated.db']);
  const request = calls.find(item => item.url.includes('team-memory'))!;
  expect(request).toMatchObject({ url: `http://127.0.0.1:4310${base}${path}`, method, ...(body ? { body } : {}) });
});

it.each(['dutydeck_session_id', 'dutydeck_group_tools_token'])('Agent 会话里（%s）不能用本机查询和管理命令，请求都不发出去', async name => {
  vi.stubEnv(name, 'x'); cleanups.push(() => vi.unstubAllEnvs());
  const fetcher = vi.fn();
  for (const operation of teamMemoryOperations) await expect(runTeamMemoryCli(operation, '1', { app: 'cli_a', days: '1' }, { fetcher }), operation).rejects.toMatchObject({ code: 'TEAM_MEMORY_OWNER_REQUIRED' });
  expect(fetcher).not.toHaveBeenCalled();
});
