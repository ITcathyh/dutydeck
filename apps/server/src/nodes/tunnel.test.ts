import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import http, { type IncomingMessage, type RequestOptions } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { Tunnel, tunnelLimits } from './tunnel.js';

const closing = (stream: Duplex) => new Promise<void>(resolve => stream.once('close', () => resolve()));
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

async function sockets() {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: tunnelLimits.maxMessageBytes, perMessageDeflate: false });
  await once(server, 'listening');
  const accepted = once(server, 'connection') as Promise<[WebSocket]>;
  const remote = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`, { maxPayload: tunnelLimits.maxMessageBytes, perMessageDeflate: false });
  const [main] = await accepted;
  if (remote.readyState !== WebSocket.OPEN) await once(remote, 'open');
  cleanups.push(() => { main.terminate(); remote.terminate(); server.close(); });
  return { main, remote };
}

/** 远端一侧跑一个不监听端口的 HTTP 服务，主服务一侧用 http.request 经流访问它。 */
async function httpPair(handler: http.RequestListener) {
  const { main: mainSocket, remote } = await sockets();
  const server = http.createServer(handler);
  const main = new Tunnel(mainSocket);
  const node = new Tunnel(remote, stream => server.emit('connection', stream));
  const get = (path: string, options: RequestOptions = {}, body?: Buffer) => new Promise<IncomingMessage>((resolve, reject) => {
    const request = http.request(`http://node.invalid${path}`, { createConnection: () => main.open()!, ...options }, resolve);
    request.on('error', reject);
    request.end(body);
  });
  return { main, node, server, get, mainSocket, remote };
}
const digest = async (stream: AsyncIterable<Buffer>) => {
  const hash = createHash('sha256');
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
};

it('carries concurrent HTTP requests in both directions without corrupting bytes', async () => {
  const payloads = Array.from({ length: 24 }, (_, index) => randomBytes(1 + index * 40_000));
  const { get, main, node } = await httpPair(async (request, response) => {
    if (request.method === 'POST') { response.end(await digest(request)); return; }
    response.end(payloads[Number(request.url!.slice(1))]);
  });
  await Promise.all(payloads.map(async (payload, index) => {
    const expected = createHash('sha256').update(payload).digest('hex');
    expect(await digest(await get(`/${index}`))).toBe(expected);
    const uploaded = await get('/', { method: 'POST' }, payload);
    expect(Buffer.concat(await uploaded.toArray()).toString()).toBe(expected);
  }));
  await vi.waitFor(() => expect([main.streamCount, node.streamCount]).toEqual([0, 0]));
}, 20_000);

it('bounds what an unread response can buffer and keeps other requests moving', async () => {
  let written = 0;
  let closed = false;
  const { get } = await httpPair((request, response) => {
    if (request.url !== '/endless') { response.end('ok'); return; }
    const pump = () => { while (!response.destroyed) { written += 65_536; if (!response.write(Buffer.alloc(65_536))) { response.once('drain', pump); return; } } };
    response.once('close', () => { closed = true; });
    pump();
  });
  const slow = await get('/endless');
  slow.on('error', () => {});
  let previous = -1;
  await vi.waitFor(() => { const settled = written === previous; previous = written; expect(settled).toBe(true); }, { timeout: 5_000, interval: 100 });
  expect(written).toBeLessThan(4 * tunnelLimits.windowBytes);
  expect(Buffer.concat(await (await get('/other')).toArray()).toString()).toBe('ok');
  expect(written).toBe(previous);
  slow.destroy();
  await vi.waitFor(() => expect(closed).toBe(true));
});

it('supports the socket timeout and cancellation that node:http relies on', async () => {
  let closed = false;
  const { main } = await httpPair((_request, response) => { response.once('close', () => { closed = true; }); });
  const request = http.request('http://node.invalid/hang', { createConnection: () => main.open()! });
  const failed = once(request, 'error');
  request.setTimeout(50, () => request.destroy(new Error('timed out')));
  request.end();
  expect(await failed).toMatchObject([{ message: 'timed out' }]);
  await vi.waitFor(() => expect(closed).toBe(true));
});

it('refuses new streams beyond the limit and fails every open stream when the connection drops', async () => {
  const { main, remote } = await httpPair(() => {});
  const streams = Array.from({ length: tunnelLimits.maxStreams }, () => main.open()!);
  expect(streams.every(Boolean)).toBe(true);
  expect(main.open()).toBeUndefined();
  const closed = Promise.all(streams.map(closing));
  remote.terminate();
  await closed;
  expect(main.open()).toBeUndefined();
});

const header = (type: number, id: number, payload = Buffer.alloc(0)) => { const head = Buffer.alloc(5); head.writeUInt8(type); head.writeUInt32BE(id, 1); return Buffer.concat([head, payload]); };
it.each([
  ['a stream opened by the remote machine', header(1, 1)],
  ['a truncated frame', Buffer.from([2, 0])],
  ['an unknown frame type', header(9, 1)],
  ['data for a stream that was never opened', header(2, 99)],
  ['a message above the size limit', Buffer.alloc(tunnelLimits.maxMessageBytes + 1)],
])('drops the whole connection on %s', async (_label, bytes) => {
  const { main: socket, remote } = await sockets();
  const tunnel = new Tunnel(socket);
  const stream = tunnel.open()!;
  const closed = closing(stream);
  remote.send(bytes);
  await closed;
  expect(tunnel.open()).toBeUndefined();
});

it('drops the connection when the peer ignores the receive window', async () => {
  const { main: socket, remote } = await sockets();
  const stream: Duplex = new Tunnel(socket).open()!;
  const closed = closing(stream);
  for (let sent = 0; sent <= tunnelLimits.windowBytes; sent += 32_768) remote.send(header(2, 1, Buffer.alloc(32_768)));
  await closed;
});
