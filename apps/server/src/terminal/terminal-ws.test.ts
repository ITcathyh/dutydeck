import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../tests/support/wait-for-defaults.js';
import Fastify, { type FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import type { PolicyDecision, TerminalStream } from '@dutydeck/shared';
import {
  registerTerminalRoutes,
  registerUpgradeRoute,
  rejectUpgrade,
  type TerminalRouteAuth,
  type TerminalRouteOptions,
  type TerminalStreamHandle,
  type TerminalStreamProvider
} from './terminal-ws.js';

/** 假 TerminalStream：可手动触发 onData/onExit，记录 write/resize/dispose 调用 */
interface FakeStream {
  stream: TerminalStream;
  handle: TerminalStreamHandle;
  emitData(data: string): void;
  emitExit(code: number | null): void;
  writeCalls: string[];
  resizeCalls: Array<[number, number]>;
  disposeCount: number;
}

function createFakeStream(): FakeStream {
  const dataCallbacks: Array<(data: string) => void> = [];
  const exitCallbacks: Array<(code: number | null) => void> = [];
  const writeCalls: string[] = [];
  const resizeCalls: Array<[number, number]> = [];
  let disposeCount = 0;
  const stream: TerminalStream = {
    onData(callback) { dataCallbacks.push(callback); },
    write(data) { writeCalls.push(data); },
    resize(cols, rows) { resizeCalls.push([cols, rows]); },
    dispose() { disposeCount++; }
  };
  const handle: TerminalStreamHandle = {
    stream,
    onExit(callback) { exitCallbacks.push(callback); }
  };
  return {
    stream,
    handle,
    emitData(data) { for (const callback of dataCallbacks) callback(data); },
    emitExit(code) { for (const callback of exitCallbacks) callback(code); },
    writeCalls,
    resizeCalls,
    get disposeCount() { return disposeCount; }
  };
}

type ProviderEntry = TerminalStreamHandle | 'no-session' | 'unsupported';

function providerFrom(map: Record<string, ProviderEntry>): TerminalStreamProvider {
  return {
    lookupTerminalStream(sessionId) {
      const value = map[sessionId];
      if (value === 'no-session' || value === undefined) return { status: 'no-session' };
      if (value === 'unsupported') return { status: 'unsupported' };
      return { status: 'ready', handle: value };
    }
  };
}

const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
});

async function startServer(
  provider: TerminalStreamProvider,
  auth?: TerminalRouteAuth,
  authorize?: (request: IncomingMessage, sessionId: string, action: 'terminal.read' | 'terminal.write') => Promise<PolicyDecision>,
  extra: Partial<TerminalRouteOptions> = {},
): Promise<{ app: FastifyInstance; port: number }> {
  const app = Fastify({ logger: false });
  registerTerminalRoutes(app, { provider, auth, authorize, ...extra });
  await app.listen({ host: '127.0.0.1', port: 0 });
  apps.push(app);
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return { app, port: address.port };
}

function connect(port: number, path: string, headers?: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

/** 期望升级被拒：读 HTTP 状态码与 JSON body（ws 客户端默认会 abort，需监听 unexpected-response） */
function expectUpgradeRejected(port: number, path: string, headers?: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
    ws.on('unexpected-response', (_request, response) => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(chunk as Buffer));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', reject);
    });
    ws.on('error', reject);
  });
}

function nextMessage(ws: WebSocket): Promise<any> {
  return new Promise((resolve, reject) => {
    ws.once('message', data => {
      try { resolve(JSON.parse(data.toString())); }
      catch (error) { reject(error); }
    });
    ws.once('error', reject);
  });
}

function closed(ws: WebSocket): Promise<void> {
  return new Promise(resolve => ws.once('close', () => resolve()));
}

describe('terminal WS proxy', () => {
  it('awaits terminal restoration and sends the initial screen before live output', async () => {
    const fake = createFakeStream();
    fake.stream.onData = (onData, onSnapshot) => {
      onSnapshot?.({ data: 'quiet screen', cols: 80, rows: 24 });
      onData('next');
    };
    const { port } = await startServer({ async lookupTerminalStream() {
      await Promise.resolve();
      return { status: 'ready', handle: fake.handle };
    } });
    const frames: unknown[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/terminal/s1`);
    ws.on('message', data => frames.push(JSON.parse(data.toString())));
    await vi.waitFor(() => expect(frames).toEqual([
      { type: 'snapshot', data: 'quiet screen', cols: 80, rows: 24 },
      { type: 'data', data: 'next' },
    ]));
    ws.close();
  });

  it('rejects a failed asynchronous attachment without an unhandled rejection', async () => {
    const { port } = await startServer({ async lookupTerminalStream() { throw new Error('attachment unavailable'); } });
    expect(await expectUpgradeRejected(port, '/api/terminal/s1')).toEqual({
      status: 503, body: JSON.stringify({ type: 'error', message: 'attachment unavailable' })
    });
  });

  it('在 provider lookup 和每次写入前执行统一终端权限边界', async () => {
    const fake = createFakeStream();
    const authorize = vi.fn(async (_request: IncomingMessage, _sessionId: string, action: 'terminal.read' | 'terminal.write'): Promise<PolicyDecision> => action === 'terminal.read'
      ? { allowed: true, action, code: 'legacy_unmanaged', reason: 'legacy', source: 'integration' }
      : { allowed: false, action, code: 'channel_bot_disabled', reason: 'staged bot', source: 'integration' });
    const { port } = await startServer(providerFrom({ s1: fake.handle }), undefined, authorize);
    const ws = await connect(port, '/api/terminal/s1');
    const denied = nextMessage(ws);
    ws.send(JSON.stringify({ type: 'input', data: 'must-not-run\n' }));
    await expect(denied).resolves.toEqual({ type: 'error', message: 'staged bot', code: 'channel_bot_disabled' });
    await vi.waitFor(() => expect(authorize).toHaveBeenCalledWith(expect.any(Object), 's1', 'terminal.write'));
    expect(fake.writeCalls).toEqual([]);
  });

  it('透传 PTY 输出为 data 帧', async () => {
    const fake = createFakeStream();
    const { port } = await startServer(providerFrom({ s1: fake.handle }));
    const ws = await connect(port, '/api/terminal/s1');

    // 先挂监听再 emit：WS 消息事件不缓冲，emit 时无监听者会丢帧
    const firstFrame = nextMessage(ws);
    fake.emitData('\x1b[31mhello\x1b[0m');
    expect(await firstFrame).toEqual({ type: 'data', data: '\x1b[31mhello\x1b[0m' });

    const secondFrame = nextMessage(ws);
    fake.emitData('second chunk');
    expect(await secondFrame).toEqual({ type: 'data', data: 'second chunk' });

    ws.close();
  });

  it('转发 input 消息到 stream.write', async () => {
    const fake = createFakeStream();
    const { port } = await startServer(providerFrom({ s1: fake.handle }));
    const ws = await connect(port, '/api/terminal/s1');

    ws.send(JSON.stringify({ type: 'input', data: 'ls -la\n' }));
    await vi.waitFor(() => expect(fake.writeCalls).toEqual(['ls -la\n']));

    ws.close();
  });

  it('转发 resize 消息到 stream.resize', async () => {
    const fake = createFakeStream();
    const { port } = await startServer(providerFrom({ s1: fake.handle }));
    const ws = await connect(port, '/api/terminal/s1');

    ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }));
    await vi.waitFor(() => expect(fake.resizeCalls).toEqual([[120, 40]]));

    ws.close();
  });

  it.each([[120.5, 30], [120, 30.5], [0, 30], [-1, 30], [120, 0], ['Infinity', 30]])('拒绝无效尺寸 %s×%s 后仍可继续使用终端', async (cols, rows) => {
    const fake = createFakeStream();
    const { port } = await startServer(providerFrom({ s1: fake.handle }));
    const ws = await connect(port, '/api/terminal/s1');
    const response = nextMessage(ws);
    ws.send(JSON.stringify({ type: 'resize', cols, rows }));
    expect(await response).toMatchObject({ type: 'error' });
    expect(fake.resizeCalls).toEqual([]);
    ws.send(JSON.stringify({ type: 'resize', cols: '2000', rows: '2000' }));
    await vi.waitFor(() => expect(fake.resizeCalls).toEqual([[2000, 2000]]));
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
  });

  it('保留同一终端多个客户端交替 resize 的顺序', async () => {
    const fake = createFakeStream();
    const { port } = await startServer(providerFrom({ s1: fake.handle }));
    const first = await connect(port, '/api/terminal/s1'), second = await connect(port, '/api/terminal/s1');
    first.send(JSON.stringify({ type: 'resize', cols: 240, rows: 60 }));
    await vi.waitFor(() => expect(fake.resizeCalls).toHaveLength(1));
    second.send(JSON.stringify({ type: 'resize', cols: 80, rows: 24 }));
    await vi.waitFor(() => expect(fake.resizeCalls).toHaveLength(2));
    first.send(JSON.stringify({ type: 'resize', cols: 240, rows: 60 }));
    await vi.waitFor(() => expect(fake.resizeCalls).toEqual([[240, 60], [80, 24], [240, 60]]));
    first.close(); second.close();
  });

  it('进程退出时发 exit 帧并关闭连接，且 dispose 只调一次', async () => {
    const fake = createFakeStream();
    const { port } = await startServer(providerFrom({ s1: fake.handle }));
    const ws = await connect(port, '/api/terminal/s1');

    const exitFrame = nextMessage(ws);
    const closePromise = closed(ws);
    fake.emitExit(0);

    expect(await exitFrame).toEqual({ type: 'exit', code: 0 });
    await closePromise;
    // exit 触发的 close 与 close 事件本身都走 cleanup，dispose 必须幂等；
    // 服务端 close 事件可能晚于客户端，用 waitFor 等待
    await vi.waitFor(() => expect(fake.disposeCount).toBe(1));
  });

  it('客户端断开时 dispose stream（不杀 PTY 进程）', async () => {
    const fake = createFakeStream();
    const { port } = await startServer(providerFrom({ s1: fake.handle }));
    const ws = await connect(port, '/api/terminal/s1');

    ws.close();
    await closed(ws);
    expect(fake.disposeCount).toBe(1);
  });

  it('每个连接独立订阅，互不影响', async () => {
    const fake = createFakeStream();
    const { port } = await startServer(providerFrom({ s1: fake.handle }));
    const first = await connect(port, '/api/terminal/s1');
    const second = await connect(port, '/api/terminal/s1');

    // 先挂监听再 emit：WS 消息事件不缓冲，emit 时无监听者会丢帧
    const firstBroadcast = nextMessage(first);
    const secondBroadcast = nextMessage(second);
    fake.emitData('broadcast');
    expect(await firstBroadcast).toEqual({ type: 'data', data: 'broadcast' });
    expect(await secondBroadcast).toEqual({ type: 'data', data: 'broadcast' });

    first.close();
    await closed(first);
    await vi.waitFor(() => expect(fake.disposeCount).toBe(1));

    // 第一个断开后第二个仍能收数据
    const stillAlive = nextMessage(second);
    fake.emitData('still alive');
    expect(await stillAlive).toEqual({ type: 'data', data: 'still alive' });

    second.close();
    await closed(second);
    expect(fake.disposeCount).toBe(2);
  });

  it('unsupported 的 session 升级被拒并回 HTTP 400', async () => {
    const { port } = await startServer(providerFrom({ acp: 'unsupported' }));
    const rejected = await expectUpgradeRejected(port, '/api/terminal/acp');
    expect(rejected.status).toBe(400);
    expect(JSON.parse(rejected.body)).toEqual({ type: 'error', message: 'terminal stream not supported for this session' });
  });

  it('不存在的 session 升级被拒并回 HTTP 404', async () => {
    const { port } = await startServer(providerFrom({}));
    const rejected = await expectUpgradeRejected(port, '/api/terminal/missing');
    expect(rejected.status).toBe(404);
    expect(JSON.parse(rejected.body)).toEqual({ type: 'error', message: 'session not found' });
  });

  it('sessionId 只取第一段且 decodeURIComponent', async () => {
    const fake = createFakeStream();
    const { port } = await startServer(providerFrom({ 'sess 1': fake.handle }));

    // 编码的空格 + 多余路径段：应解析出 'sess 1' 并升级成功
    const ws = await connect(port, '/api/terminal/sess%201/extra/segments');
    const frame = nextMessage(ws);
    fake.emitData('ok');
    expect(await frame).toEqual({ type: 'data', data: 'ok' });
    ws.close();
  });

  it('仅显式 local-only 模式免认证', async () => {
    const fake = createFakeStream();
    const check = vi.fn(() => false);
    const auth: TerminalRouteAuth = { allowUnauthenticated: true, check };
    const { port } = await startServer(providerFrom({ s1: fake.handle }), auth);

    const ws = await connect(port, '/api/terminal/s1');
    const frame = nextMessage(ws);
    fake.emitData('ok');
    expect(await frame).toEqual({ type: 'data', data: 'ok' });
    expect(check).not.toHaveBeenCalled();
    ws.close();
  });

  it('local-only 仍拒绝 DNS rebinding Host 和跨源浏览器 WS', async () => {
    const auth: TerminalRouteAuth = { allowUnauthenticated: true, check: () => false };
    const { port } = await startServer(providerFrom({ s1: createFakeStream().handle }), auth);
    const rebound = await expectUpgradeRejected(port, '/api/terminal/s1', { host: `attacker.example:${port}`, origin: `http://attacker.example:${port}` });
    expect(rebound.status).toBe(403);
    expect(JSON.parse(rebound.body)).toEqual({ type: 'error', message: 'host not allowed' });
    const crossOrigin = await expectUpgradeRejected(port, '/api/terminal/s1', { host: `127.0.0.1:${port}`, origin: 'https://attacker.example' });
    expect(crossOrigin.status).toBe(403);
    expect(JSON.parse(crossOrigin.body)).toEqual({ type: 'error', message: 'origin not allowed' });
  });

  it('remote 模式即使 socket 来自 loopback，无 token 仍回 HTTP 401', async () => {
    const auth: TerminalRouteAuth = { check: () => false };
    const { port } = await startServer(providerFrom({ s1: createFakeStream().handle }), auth);

    const rejected = await expectUpgradeRejected(port, '/api/terminal/s1');
    expect(rejected.status).toBe(401);
    expect(JSON.parse(rejected.body)).toEqual({ type: 'error', message: 'unauthorized' });
  });

  it('explicit open mode accepts remote Host without a token but rejects cross-Origin browsers', async () => {
    const fake = createFakeStream();
    const check = vi.fn(() => false);
    const { port } = await startServer(providerFrom({ s1: fake.handle }), { mode: 'open', check });
    const ws = await connect(port, '/api/terminal/s1', { host: `devbox.example:${port}`, origin: `http://devbox.example:${port}` });
    const frame = nextMessage(ws);
    fake.emitData('open-ok');
    expect(await frame).toEqual({ type: 'data', data: 'open-ok' });
    expect(check).not.toHaveBeenCalled();
    ws.close();

    const rejected = await expectUpgradeRejected(port, '/api/terminal/s1', { host: `devbox.example:${port}`, origin: 'https://evil.example' });
    expect(rejected.status).toBe(403);
    expect(JSON.parse(rejected.body)).toEqual({ type: 'error', message: 'origin not allowed' });
  });

  it('explicit open mode accepts an exact public Origin forwarded by a TLS proxy', async () => {
    const fake = createFakeStream();
    const { port } = await startServer(providerFrom({ s1: fake.handle }), { mode: 'open', check: () => false });
    const ws = await connect(port, '/api/terminal/s1', {
      host: `127.0.0.1:${port}`,
      origin: 'https://dutydeck.example',
      'x-forwarded-host': 'dutydeck.example',
      'x-forwarded-proto': 'https'
    });
    const frame = nextMessage(ws);
    fake.emitData('proxied-open-ok');
    expect(await frame).toEqual({ type: 'data', data: 'proxied-open-ok' });
    ws.close();
  });

  it('URL query token 不再作为 WS 凭据', async () => {
    const auth: TerminalRouteAuth = { check: token => token === 'good-token' };
    const { port } = await startServer(providerFrom({ s1: createFakeStream().handle }), auth);

    const rejected = await expectUpgradeRejected(port, '/api/terminal/s1?token=bad-token');
    expect(rejected.status).toBe(401);
    expect(JSON.parse(rejected.body)).toEqual({ type: 'error', message: 'unauthorized' });
  });

  it('非浏览器客户端可用正确 Bearer 升级', async () => {
    const fake = createFakeStream();
    const auth: TerminalRouteAuth = { check: token => token === 'good-token' };
    const { port } = await startServer(providerFrom({ s1: fake.handle }), auth);

    const ws = await connect(port, '/api/terminal/s1', { authorization: 'Bearer good-token' });
    const frame = nextMessage(ws);
    fake.emitData('ok');
    expect(await frame).toEqual({ type: 'data', data: 'ok' });
    ws.close();
  });

  it('非 loopback 浏览器 cookie 时升级成功且无需 query token', async () => {
    const fake = createFakeStream();
    const auth: TerminalRouteAuth = { check: token => token === 'good-token' };
    const { port } = await startServer(providerFrom({ s1: fake.handle }), auth);

    const ws = await connect(port, '/api/terminal/s1', { cookie: 'dutydeck_access=good-token' });
    const frame = nextMessage(ws);
    fake.emitData('cookie-ok');
    expect(await frame).toEqual({ type: 'data', data: 'cookie-ok' });
    ws.close();
  });

  it('token 轮换后已建立的终端连接不能再写入', async () => {
    const fake = createFakeStream();
    let current = 'good-token';
    const auth: TerminalRouteAuth = { check: token => token === current };
    const { port } = await startServer(providerFrom({ s1: fake.handle }), auth, undefined, { credentialRecheckMs: 60_000 });
    const ws = await connect(port, '/api/terminal/s1', { authorization: 'Bearer good-token' });
    ws.send(JSON.stringify({ type: 'input', data: 'before\n' }));
    await vi.waitFor(() => expect(fake.writeCalls).toEqual(['before\n']));

    current = 'rotated-token';
    const denied = nextMessage(ws);
    const done = closed(ws);
    ws.send(JSON.stringify({ type: 'input', data: 'after\n' }));
    ws.send(JSON.stringify({ type: 'resize', cols: 80, rows: 24 }));
    await expect(denied).resolves.toEqual({ type: 'error', message: 'Access credential is no longer valid', code: 'credential_revoked' });
    await done;
    expect(fake.writeCalls).toEqual(['before\n']);
    expect(fake.resizeCalls).toEqual([]);
  });

  it('凭据失效后按复核周期主动断开终端连接', async () => {
    const fake = createFakeStream();
    let current = 'good-token';
    const auth: TerminalRouteAuth = { check: token => token === current };
    const { port } = await startServer(providerFrom({ s1: fake.handle }), auth, undefined, { credentialRecheckMs: 20 });
    const ws = await connect(port, '/api/terminal/s1', { cookie: 'dutydeck_access=good-token' });
    const closeCode = new Promise<number>(resolve => ws.once('close', code => resolve(code)));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(ws.readyState).toBe(WebSocket.OPEN);

    current = 'reset';
    expect(await closeCode).toBe(4401);
    await vi.waitFor(() => expect(fake.disposeCount).toBe(1));
  });

  it('WS 初验与周期复核都按 scoped → legacy 重新验证候选', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const fake = createFakeStream();
    let current = 'good-token';
    const check = vi.fn((token: string | undefined) => token === current);
    let ws: WebSocket | undefined;
    try {
      const { port } = await startServer(providerFrom({ s1: fake.handle }), { check }, undefined, { credentialRecheckMs: 5_000 });
      ws = await connect(port, '/api/terminal/s1', { cookie: `dutydeck_access_${port}=wrong; dutydeck_access=${current}` });
      const closeCode = new Promise<number>(resolve => ws!.once('close', code => resolve(code)));
      expect(check).toHaveBeenCalledTimes(2);

      vi.advanceTimersByTime(5_000);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      expect(check).toHaveBeenCalledTimes(4);

      current = 'rotated-token';
      vi.advanceTimersByTime(5_000);
      expect(await closeCode).toBe(4401);
      expect(check).toHaveBeenCalledTimes(6);
    } finally {
      ws?.terminate();
      vi.useRealTimers();
    }
  });

  it('浏览器 cookie 的 WS 必须来自相同 Origin', async () => {
    const auth: TerminalRouteAuth = { check: token => token === 'good-token' };
    const { port } = await startServer(providerFrom({ s1: createFakeStream().handle }), auth);
    const rejected = await expectUpgradeRejected(port, '/api/terminal/s1', { host: `127.0.0.1:${port}`, origin: 'https://evil.example', cookie: 'dutydeck_access=good-token' });
    expect(rejected.status).toBe(403);
    expect(JSON.parse(rejected.body)).toEqual({ type: 'error', message: 'origin not allowed' });
  });

  it('畸形 JSON 消息回 error 帧且不断开连接', async () => {
    const fake = createFakeStream();
    const { port } = await startServer(providerFrom({ s1: fake.handle }));
    const ws = await connect(port, '/api/terminal/s1');

    ws.send('not-json{');
    expect(await nextMessage(ws)).toEqual({ type: 'error', message: 'invalid JSON message' });
    expect(ws.readyState).toBe(WebSocket.OPEN);

    // 连接仍可用：合法 input 照常转发
    ws.send(JSON.stringify({ type: 'input', data: 'x' }));
    await vi.waitFor(() => expect(fake.writeCalls).toEqual(['x']));

    ws.close();
  });

  it('未知 type 的消息回 error 帧且不断开连接', async () => {
    const fake = createFakeStream();
    const { port } = await startServer(providerFrom({ s1: fake.handle }));
    const ws = await connect(port, '/api/terminal/s1');

    ws.send(JSON.stringify({ type: 'explode' }));
    expect(await nextMessage(ws)).toEqual({ type: 'error', message: 'unknown message type: explode' });
    expect(ws.readyState).toBe(WebSocket.OPEN);

    ws.close();
  });

  it('其它 pathname 的 upgrade 交给登记过的路由，无人认领的直接 404 断开', async () => {
    const { app, port } = await startServer(providerFrom({}));
    const otherUpgrade = vi.fn((_request: IncomingMessage, socket: Socket) => rejectUpgrade(socket, 409, 'Conflict', 'other route'));
    registerUpgradeRoute(app, { matches: request => request.url === '/api/other/thing', handle: otherUpgrade });

    expect((await expectUpgradeRejected(port, '/api/other/thing')).status).toBe(409);
    expect(otherUpgrade).toHaveBeenCalledOnce();
    expect((await expectUpgradeRejected(port, '/api/unclaimed')).status).toBe(404);
    expect(otherUpgrade).toHaveBeenCalledOnce();
  });
});
