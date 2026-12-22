import Fastify from 'fastify';
import { pino } from 'pino';
import type { DutydeckRuntime } from '@dutydeck/runtime';
import { RuntimeError } from '@dutydeck/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { registerAuthMiddleware, signSessionShareToken } from '../auth/auth.js';
import { createInstallationPrincipalResolver } from '../policy/foundation-policy.js';
import { NativeSessionsCliError, runNativeSessionsCli } from './cli.js';
import { registerNativeSessionRoutes } from './routes.js';

const ID = '11111111-1111-4111-8111-111111111111';
const listed = { sessions: [{ client: 'claude' as const, nativeSessionId: ID, agents: [{ id: 'claude-code', name: 'Claude Code' }], cwd: '/repo/私密目录', directoryExists: true,
  lastActivityAt: '2026-01-02T03:04:05.000Z', title: '私密首句', terminal: 'exited' as const }], skipped: 1, hasMore: true, supported: true };
const makeService = () => ({ list: vi.fn(async () => listed), import: vi.fn(async () => ({ session: { id: 'ses_import_a' }, created: true })) as any,
  history: vi.fn(async () => ({ client: 'claude' as const, messages: [{ role: 'user' as const, text: '私密对话' }], complete: true })) });
const calls = [{ method: 'GET', url: '/api/native-sessions' }, { method: 'POST', url: '/api/native-sessions/import', payload: { nativeSessionId: ID } },
  { method: 'GET', url: '/api/sessions/ses_import_a/imported-history' }] as const;

const stops: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

describe('终端会话接口', () => {
  it('只接受本机所有者：未登录、分享访客、未装配都拒绝，且不读取任何会话', async () => {
    const service = makeService(), token = 'owner-token-0123456789', secret = 'share-secret-0123456789';
    const app = Fastify(); stops.push(() => app.close());
    registerAuthMiddleware(app, { mode: 'token', localOnly: false, getToken: async () => token, getShareSecret: async () => secret });
    const principal = createInstallationPrincipalResolver({ authEnabled: true, mode: 'token', getToken: async () => token });
    registerNativeSessionRoutes(app, { service, authorize: async request => Boolean(await principal(request)) });
    const share = signSessionShareToken(secret, 'ses_import_a');
    for (const call of calls) {
      expect((await app.inject(call)).statusCode, call.url).toBe(401);
      expect((await app.inject({ ...call, url: `${call.url}?share=${share}` })).statusCode, `${call.url} share`).toBeGreaterThanOrEqual(400);
      expect((await app.inject({ ...call, headers: { authorization: 'Bearer wrong' } })).statusCode).toBe(401);
    }
    for (const nativeSessions of [undefined, { service, authorize: () => false }]) {
      const closed = await buildApp({} as DutydeckRuntime, { nativeSessions }); stops.push(() => closed.close());
      for (const call of calls) {
        const response = await closed.inject(call);
        expect(response.statusCode, call.url).toBe(403); expect(response.json().error.code).toBe('NATIVE_SESSION_OWNER_REQUIRED');
      }
    }
    for (const method of [service.list, service.import, service.history]) expect(method).not.toHaveBeenCalled();
    for (const call of calls) expect((await app.inject({ ...call, headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(200);
  });

  it('目录、首句和历史不进日志和缓存；参数不对直接拒绝', async () => {
    const service = makeService(), lines: string[] = [];
    const app = await buildApp({} as DutydeckRuntime, { nativeSessions: { service, authorize: () => true }, loggerInstance: pino({ level: 'trace' }, { write: line => { lines.push(line); } }) });
    stops.push(() => app.close());
    for (const call of calls) expect((await app.inject(call)).statusCode).toBe(200);
    for (const call of [calls[0], calls[2]]) expect((await app.inject(call)).headers['cache-control']).toBe('no-store');
    service.import.mockRejectedValueOnce(new RuntimeError('NATIVE_SESSION_RUNNING', '原终端还在使用', 409));
    expect((await app.inject(calls[1])).json().error).toMatchObject({ code: 'NATIVE_SESSION_RUNNING', message: '原终端还在使用' });
    expect(lines.length).toBeGreaterThan(0); expect(lines.join('')).not.toContain('私密');
    service.list.mockClear(); service.import.mockClear();
    expect((await app.inject('/api/native-sessions?limit=5000')).statusCode).toBe(400);
    expect((await app.inject({ ...calls[1], payload: { nativeSessionId: ID, cwd: '/etc' } })).statusCode).toBe(400);
    expect(service.list).not.toHaveBeenCalled(); expect(service.import).not.toHaveBeenCalled();
  });
});

describe('dutydeck session import', () => {
  const local = { url: 'http://127.0.0.1:4310', database: '/dummy.db' };
  const deps = (status: number, body: unknown) => ({ env: {}, readToken: vi.fn(() => 'secret'), fetcher: vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as any });

  it('不带编号时列出；--json 原样输出；控制字符不进终端', async () => {
    const dirty = { ...listed, sessions: [{ ...listed.sessions[0]!, title: '首句\x1b]0;x\x07', directoryExists: false }] };
    const text = await runNativeSessionsCli({ ...local, limit: '5' }, deps(200, dirty));
    for (const part of [ID, 'Claude Code', '/repo/私密目录（已不存在，不能导入）', '原终端已退出', '已跳过 1 个', '--limit']) expect(text).toContain(part);
    expect(text).not.toMatch(/[\x1b\x07]/);
    const json = deps(200, listed);
    expect(JSON.parse(await runNativeSessionsCli({ ...local, limit: '5', json: true }, json))).toEqual(listed);
    expect(String(json.fetcher.mock.calls[0]![0])).toBe('http://127.0.0.1:4310/api/native-sessions?limit=5');
  });

  it('带编号时导入；判断不了时提示怎么确认', async () => {
    const ok = deps(200, { session: { id: 'ses_import_a' }, created: true });
    expect(await runNativeSessionsCli({ ...local, nativeSessionId: ID, agentId: 'codex', confirmExited: true }, ok)).toContain('已导入：ses_import_a');
    expect(JSON.parse(String(ok.fetcher.mock.calls[0]![1]!.body))).toEqual({ nativeSessionId: ID, agentId: 'codex', confirmExited: true });
    await expect(runNativeSessionsCli({ ...local, nativeSessionId: ID }, deps(409, { error: { code: 'NATIVE_SESSION_UNVERIFIED', message: '无法确认。' } })))
      .rejects.toMatchObject({ code: 'NATIVE_SESSION_UNVERIFIED', message: '无法确认。确认已退出后，加上 --confirm-exited 重新执行。' });
  });

  it('Agent 会话里拒绝执行，漏写编号时说明用法，都不发请求', async () => {
    const agent = { ...deps(200, listed), env: { dutydeck_session_id: 'ses_1' } }, missing = deps(200, listed);
    await expect(runNativeSessionsCli(local, agent)).rejects.toMatchObject({ code: 'NATIVE_SESSION_OWNER_REQUIRED' });
    await expect(runNativeSessionsCli({ ...local, confirmExited: true }, missing)).rejects.toBeInstanceOf(NativeSessionsCliError);
    for (const item of [agent, missing]) { expect(item.fetcher).not.toHaveBeenCalled(); expect(item.readToken).not.toHaveBeenCalled(); }
  });
});
