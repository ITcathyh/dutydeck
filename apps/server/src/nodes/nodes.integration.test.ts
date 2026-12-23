import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import { connect as netConnect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { nodeCapabilities, type ConfigRepository, type NodeCapability, type Session } from '@dutydeck/shared';
import { buildApp } from '../app.js';
import { NodeDispatchQueue } from './dispatches.js';
import { NodeGate } from './gate.js';
import { NodeHub } from './hub.js';
import { NodeLink } from './link.js';
import { nodeLinkFile, readNodeLink, writeNodeLink } from './link-file.js';
import { runNodeJoin } from './cli.js';
import { createKeyPair, NODE_CONNECT_PATH, NODE_JOIN_PATH, signHandshake } from './protocol.js';
import { NodeRegistry } from './registry.js';

const TOKEN = 'main-access-token';
const LOCAL_TOKEN = 'node-local-token';
const log = { info: () => {}, warn: () => {} };
const cleanups: Array<() => unknown> = [];
let root: string, allowed: string, outside: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'dd-nodes-')));
  allowed = join(root, 'code'); outside = join(root, 'private');
  mkdirSync(join(allowed, 'app'), { recursive: true });
  mkdirSync(outside);
  symlinkSync(outside, join(allowed, 'escape'));
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  rmSync(root, { recursive: true, force: true });
});

function memoryConfig(): ConfigRepository & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return { values, get: async key => values.get(key), set: async (key, value) => { values.set(key, value); } };
}

async function startMain(config = memoryConfig(), now?: () => number, port = 0) {
  const registry = await NodeRegistry.load(config, now);
  const hub = new NodeHub(registry, log, { syncIntervalMs: 40, syncTimeoutMs: 1_500, dispatchTimeoutMs: 3_000 });
  const dispatches = await NodeDispatchQueue.load(config, registry, hub, log);
  const app = await buildApp({} as Parameters<typeof buildApp>[0], {
    auth: { mode: 'token', getToken: async () => TOKEN },
    terminal: { provider: { lookupTerminalStream: () => ({ status: 'no-session' }) }, auth: { mode: 'token', check: value => value === TOKEN } },
    instances: [{ id: 'peer', name: 'Peer', url: 'http://127.0.0.1:9' }],
    nodes: { registry, hub, dispatches, link: { start() {}, stop() {}, status: () => ({ joined: false }) }, authorize: async request => request.headers.authorization === `Bearer ${TOKEN}` }
  });
  await app.listen({ host: '127.0.0.1', port });
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  cleanups.push(() => app.close());
  const request = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(url + path, { method, headers: { authorization: `Bearer ${TOKEN}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, json: (() => { try { return JSON.parse(text); } catch { return undefined; } })() };
  };
  return { app, url, registry, hub, dispatches, config, request, invite: async (name?: string) => (await registry.createJoinCode(name)).code };
}
type Main = Awaited<ReturnType<typeof startMain>>;

/** 远端机器本机的服务：记录收到的请求，按路径返回固定内容。 */
async function startLocalService(override?: RequestListener) {
  const seen: Array<{ method: string; url: string; headers: IncomingMessage['headers']; body: string }> = [];
  const sessions: Session[] = [];
  const tasks: Array<{ id: string; sessionId: string; key: string; prompt: string; status: string }> = [];
  const add = (id: string, cwd: string, extra: Partial<Session> = {}) => { const item = { id, agentId: 'fake', state: 'idle', cwd, permissionMode: 'ask', runId: 'r', createdAt: '', updatedAt: '', ...extra } as Session; sessions.push(item); return item; };
  add('ses_visible', join(allowed, 'app'));
  add('ses_trusted', allowed, { permissionMode: 'full-trust' });
  add('ses_hidden', outside);
  add('ses_linked', join(allowed, 'escape'));
  add('ses_worktree', join(outside, 'worktree'), { workspaceSourceCwd: allowed });
  const server: Server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    seen.push({ method: request.method!, url: request.url!, headers: request.headers, body });
    const send = (value: unknown, status = 200) => { response.writeHead(status, { 'content-type': 'application/json', 'set-cookie': 'dutydeck_access=stolen', 'x-internal': 'secret' }); response.end(JSON.stringify(value)); };
    if (request.headers.authorization !== `Bearer ${LOCAL_TOKEN}`) { send({ error: { code: 'UNAUTHORIZED', message: 'no' } }, 401); return; }
    if (override && request.url!.startsWith('/api/sessions/ses_visible/stream')) { override(request, response); return; }
    if (request.url === '/api/agents') { send([{ id: 'fake', name: 'Fake', protocol: 'acp', permissionMode: 'ask' }, { id: 'yolo', name: 'Yolo', protocol: 'acp', permissionMode: 'full-trust' }]); return; }
    if (request.url === '/api/sessions' && request.method === 'GET') { send(sessions.map(item => ({ ...item, matter: { title: 'other' } }))); return; }
    if (request.url === '/api/sessions/summaries' || request.url === '/api/inbox') {
      const items = sessions.map(item => ({ sessionId: item.id }));
      send(request.url === '/api/inbox' ? { generatedAt: '', items } : items);
      return;
    }
    if (request.url === '/api/sessions') {
      const input = JSON.parse(body) as { cwd: string; workspaceMode?: 'shared' | 'worktree'; fallbackToShared?: boolean };
      send(add(`ses_new${sessions.length}`, input.cwd, { workspaceMode: input.fallbackToShared ? 'shared' : input.workspaceMode ?? 'shared' }));
      return;
    }
    const sent = /^\/api\/sessions\/([^/]+)\/send$/.exec(request.url!);
    if (sent) {
      const { idempotencyKey: key, prompt } = JSON.parse(body);
      let task = tasks.find(item => item.sessionId === sent[1] && item.key === key);
      if (!task) tasks.push(task = { id: `task_${tasks.length + 1}`, sessionId: sent[1]!, key, prompt, status: 'running' });
      send({ accepted: true, task }, 202);
      return;
    }
    const listed = /^\/api\/sessions\/([^/]+)\/tasks$/.exec(request.url!);
    if (listed) { send(tasks.filter(task => task.sessionId === listed[1])); return; }
    send({ ok: true, url: request.url });
  });
  const terminals = new WebSocketServer({ server });
  terminals.on('connection', socket => socket.on('message', data => socket.send(`echo:${String(data)}`)));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => { terminals.close(); server.closeAllConnections(); server.close(); });
  return { server, seen, sessions, tasks, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function startNode(main: Main, allow: NodeCapability[] = [], options: { code?: string; override?: RequestListener; installationId?: string; directory?: string; config?: ConfigRepository } = {}) {
  const directory = options.directory ?? mkdtempSync(join(root, 'node-'));
  const database = join(directory, 'dutydeck.db');
  if (!options.directory) await runNodeJoin(main.url, { allowDir: [allowed], allow: allow.join(','), name: 'laptop' }, { database, readCode: async () => options.code ?? await main.invite() });
  const local = await startLocalService(options.override);
  const config = options.config ?? memoryConfig();
  const file = nodeLinkFile(database);
  const link: NodeLink = new NodeLink({ file, installationId: options.installationId ?? 'installation-0001', log, timing: { fileCheckMs: 30, retryMinMs: 20, retryMaxMs: 60, silenceMs: 3_000 } }, () => gate);
  const gate = new NodeGate({ policy: () => link.policy(), linkId: () => link.id(), version: '1.2.3', config, localUrl: () => local.url, localToken: async () => LOCAL_TOKEN,
    sessions: { getSession: async id => local.sessions.find(item => item.id === id), listSessions: async () => local.sessions } });
  link.start();
  cleanups.push(() => link.stop());
  return { id: readNodeLink(file)!.nodeId, link, file, local, directory, config };
}
const online = (main: Main, id: string) => vi.waitFor(() => expect(main.hub.summaries().find(node => node.id === id)).toMatchObject({ online: true, info: { version: '1.2.3' } }), { timeout: 5_000 });

describe('joining', () => {
  it('exchanges a one-time code for a credential and shows the machine online with what it allows', async () => {
    const main = await startMain();
    const created = await main.request('POST', '/api/nodes/join-codes', { name: '我的笔记本' });
    expect(created.status).toBe(200);
    const stored = [...main.config.values.values()].join('\n');
    expect(stored).not.toContain(created.json.code.split('.')[0]);
    const node = await startNode(main, ['tasks'], { code: created.json.code });
    await online(main, node.id);
    expect((await main.request('GET', '/api/instances')).json).toEqual({ instances: [{ id: 'peer', name: 'Peer' }, { id: node.id, name: '我的笔记本', kind: 'node', online: true }] });
    expect((await main.request('GET', '/api/nodes')).json.nodes).toMatchObject([{ id: node.id, info: { directories: [allowed], allow: ['tasks'], agents: [{ id: 'fake' }, { id: 'yolo' }] } }]);
    expect(JSON.stringify((await main.request('GET', '/api/nodes')).json)).not.toMatch(/privateKey|publicKey|installation/);
  });

  it('refuses a replayed, expired or altered code and saves nothing', async () => {
    let now = Date.now();
    const main = await startMain(memoryConfig(), () => now);
    const join = (code: string, database = `${mkdtempSync(`${root}/try-`)}/dutydeck.db`) => runNodeJoin(main.url, { allowDir: [allowed] }, { database, readCode: async () => code });
    const code = await main.invite();
    const raced = await Promise.allSettled([join(code), join(code), join(code)]);
    expect(raced.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected', 'rejected']);
    await expect(join(code)).rejects.toMatchObject({ code: 'NODE_JOIN_CODE_INVALID' });
    expect(main.registry.list()).toHaveLength(1);
    const expired = await main.invite();
    now += 10 * 60_000 + 1;
    await expect(join(expired)).rejects.toMatchObject({ code: 'NODE_JOIN_CODE_INVALID' });
    const fresh = await main.invite();
    const database = `${mkdtempSync(`${root}/try-`)}/dutydeck.db`;
    await expect(join(`${fresh.split('.')[0]}.${'A'.repeat(22)}`, database)).rejects.toMatchObject({ code: 'NODE_MAIN_IDENTITY_MISMATCH' });
    expect(readNodeLink(nodeLinkFile(database))).toBeUndefined();
  });

  it('needs the owner to issue codes and never accepts a join from a web page', async () => {
    const main = await startMain();
    expect((await main.request('POST', '/api/nodes/join-codes', {}, { authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await main.request('GET', '/api/nodes', undefined, { authorization: '' })).status).toBe(401);
    const body = { secret: (await main.invite()).split('.')[0], publicKey: createKeyPair().publicKey, name: 'x', protocol: { min: 1, max: 1 } };
    expect((await main.request('POST', NODE_JOIN_PATH, body, { origin: 'https://evil.example.com', authorization: '' })).status).toBe(403);
    expect((await main.request('POST', NODE_JOIN_PATH, { ...body, protocol: { min: 9, max: 9 } }, { authorization: '' })).json.error).toMatchObject({ code: 'NODE_PROTOCOL_UNSUPPORTED', message: expect.stringContaining('升级主服务') });
    expect((await main.request('POST', NODE_JOIN_PATH, body, { authorization: '' })).status).toBe(200);
  });
});

describe('identity', () => {
  const hello = (main: Main, message: Record<string, unknown>) => new Promise<{ socket: WebSocket; reply: any }>((resolve, reject) => {
    const socket = new WebSocket(main.url.replace('http', 'ws') + NODE_CONNECT_PATH);
    cleanups.push(() => socket.terminate());
    socket.on('error', reject).on('open', () => socket.send(JSON.stringify({ type: 'hello', protocol: { min: 1, max: 1 }, installationId: 'installation-0001', nonce: 'n'.repeat(32), ...message })));
    socket.once('message', data => resolve({ socket, reply: JSON.parse(String(data)) }));
  });

  it('rejects an unknown machine id and a known id signed with another key', async () => {
    const main = await startMain();
    const node = await startNode(main);
    await online(main, node.id);
    expect((await hello(main, { nodeId: 'node-ffffffff' })).reply).toMatchObject({ type: 'reject', code: 'NODE_NOT_RECOGNIZED' });
    const { socket, reply } = await hello(main, { nodeId: node.id });
    const facts = { protocol: 1, nodeId: node.id, installationId: 'installation-0001', nodeNonce: 'n'.repeat(32), mainNonce: reply.nonce };
    const answer = new Promise(resolve => socket.once('message', data => resolve(JSON.parse(String(data)))));
    socket.send(JSON.stringify({ type: 'auth', signature: signHandshake('node', facts, createKeyPair().privateKey) }));
    expect(await answer).toMatchObject({ type: 'reject', code: 'NODE_NOT_RECOGNIZED' });
    expect(main.hub.isOnline(node.id)).toBe(true);
  });

  it('explains which side to upgrade when the protocol versions do not overlap', async () => {
    const main = await startMain();
    expect((await hello(main, { nodeId: 'node-ffffffff', protocol: { min: 7, max: 9 } })).reply).toMatchObject({ code: 'NODE_PROTOCOL_UNSUPPORTED', message: expect.stringContaining('升级主服务') });
  });

  it('refuses browsers and malformed or oversized handshakes', async () => {
    const main = await startMain();
    await expect(new Promise((_resolve, reject) => { new WebSocket(main.url.replace('http', 'ws') + NODE_CONNECT_PATH, { origin: 'https://evil.example.com' }).on('error', reject); })).rejects.toThrow('403');
    expect((await hello(main, { nodeId: 'node-ffffffff', extra: 'x'.repeat(5_000) })).reply).toMatchObject({ code: 'NODE_HANDSHAKE_INVALID' });
  });

  it('keeps the machine from talking to a main service with a different key', async () => {
    const main = await startMain();
    const node = await startNode(main);
    await online(main, node.id);
    writeNodeLink(node.file, { ...readNodeLink(node.file)!, mainPublicKey: createKeyPair().publicKey });
    await vi.waitFor(() => expect(node.link.status()).toMatchObject({ state: 'connecting', error: expect.stringContaining('身份与接入时登记的不一致') }));
    expect(main.hub.isOnline(node.id)).toBe(false);
  });

  it('refuses the same credential copied to another installation', async () => {
    const main = await startMain();
    const node = await startNode(main);
    await online(main, node.id);
    const copy = await startNode(main, [], { directory: node.directory, installationId: 'installation-0002' });
    await vi.waitFor(() => expect(copy.link.status().error).toContain('另一套 Dutydeck 数据'));
    expect(main.hub.isOnline(node.id)).toBe(true);
  });

  it('disconnects a revoked machine at once and never lets its credential back in', async () => {
    const main = await startMain();
    const node = await startNode(main);
    await online(main, node.id);
    expect((await main.request('DELETE', `/api/nodes/${node.id}`)).status).toBe(200);
    expect(main.hub.isOnline(node.id)).toBe(false);
    await vi.waitFor(() => expect(node.link.status().error).toContain('主服务不认识这台机器'));
    expect((await main.request('GET', `/api/instances/${node.id}/sessions`)).status).toBe(404);
  });

  it('keeps one live connection when the same machine connects twice', async () => {
    const main = await startMain();
    const node = await startNode(main);
    await online(main, node.id);
    const { privateKey } = readNodeLink(node.file)!;
    const connect = async () => {
      const { socket, reply } = await hello(main, { nodeId: node.id });
      const ready = new Promise(resolve => socket.once('message', data => resolve(JSON.parse(String(data)))));
      const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
      socket.send(JSON.stringify({ type: 'auth', signature: signHandshake('node', { protocol: 1, nodeId: node.id, installationId: 'installation-0001', nodeNonce: 'n'.repeat(32), mainNonce: reply.nonce }, privateKey) }));
      expect(await ready).toEqual({ type: 'ready' });
      return { socket, closed };
    };
    node.link.stop();
    const first = await connect();
    const second = await connect();
    await first.closed;
    expect(second.socket.readyState).toBe(WebSocket.OPEN);
    expect(main.hub.summaries()).toHaveLength(1);
  });
});

describe('what the main service can reach', () => {
  it('shows only sessions inside the allowed directories and strips credentials in both directions', async () => {
    const main = await startMain();
    const node = await startNode(main);
    await online(main, node.id);
    const base = `/api/instances/${node.id}`;
    const listed = await main.request('GET', `${base}/sessions`, undefined, { cookie: 'dutydeck_access=main', 'x-forwarded-for': '10.0.0.1', 'x-dutydeck-tool-turn': 'forged' });
    expect(listed.json.map((item: Session) => item.id)).toEqual(['ses_visible', 'ses_trusted', 'ses_worktree']);
    expect(listed.text).not.toContain('matter');
    expect((await main.request('GET', `${base}/sessions/summaries`)).json).toHaveLength(3);
    expect((await main.request('GET', `${base}/inbox`)).json.items).toHaveLength(3);
    const detail = await main.request('GET', `${base}/sessions/ses_visible`, undefined, { cookie: 'dutydeck_access=main', 'x-forwarded-for': '10.0.0.1', 'x-dutydeck-tool-turn': 'forged', 'x-dutydeck-operation-id': 'op-1' });
    expect(detail.status).toBe(200);
    for (const name of ['set-cookie', 'x-internal']) expect(detail.headers.get(name)).toBeNull();
    expect(detail.headers.get('content-security-policy')).toContain('sandbox');
    expect(detail.headers.get('x-content-type-options')).toBe('nosniff');
    const received = node.local.seen.find(item => item.url === '/api/sessions/ses_visible')!.headers;
    expect(received).toMatchObject({ authorization: `Bearer ${LOCAL_TOKEN}`, 'x-dutydeck-operation-id': 'op-1' });
    for (const name of ['cookie', 'x-forwarded-for', 'x-dutydeck-tool-turn', 'origin', 'referer']) expect(received[name]).toBeUndefined();
    expect(node.local.seen.every(item => !JSON.stringify(item).includes(TOKEN))).toBe(true);
    for (const id of ['ses_hidden', 'ses_linked', 'ses_missing']) expect((await main.request('GET', `${base}/sessions/${id}/history`)).json.error.code).toBe('SESSION_NOT_FOUND');
  });

  it('answers a conditional list request without repeating the body', async () => {
    const main = await startMain();
    const node = await startNode(main);
    await online(main, node.id);
    const first = await main.request('GET', `/api/instances/${node.id}/sessions`);
    expect((await main.request('GET', `/api/instances/${node.id}/sessions`, undefined, { 'if-none-match': first.headers.get('etag')! })).status).toBe(304);
  });

  it('never forwards settings, secrets, deployment, schedules or share links, whatever the machine allows', async () => {
    const main = await startMain();
    const node = await startNode(main, [...nodeCapabilities]);
    await online(main, node.id);
    const base = `/api/instances/${node.id}`;
    const forwardedBefore = node.local.seen.filter(item => item.url !== '/api/agents').length;
    for (const [method, path] of [
      ['GET', '/lark/config'], ['PUT', '/lark/config'], ['GET', '/settings/terminal'], ['PUT', '/agents/fake/model-settings'], ['GET', '/agents/fake/config'],
      ['GET', '/foundation/secret-refs'], ['POST', '/system/drain'], ['GET', '/system/activity'], ['GET', '/plugins'], ['PUT', '/plugin-bindings'], ['GET', '/workspace-approval-rules'],
      ['POST', '/sessions/ses_visible/automation/schedules'], ['POST', '/sessions/ses_visible/recovery/confirm'], ['GET', '/sessions/ses_visible/configuration'], ['GET', '/usage/summary'],
      ['GET', '/instances'], ['GET', '/nodes'], ['POST', '/nodes/join-codes'], ['POST', '/relay/sessions/ses_visible/send'], ['GET', '/auth/status'],
      ['DELETE', '/sessions/ses_visible/send'], ['GET', '/node/v1/sync']
    ] as const) {
      const response = await main.request(method, base + path, method === 'GET' || method === 'DELETE' ? undefined : {});
      expect([403, 404], `${method} ${path} -> ${response.status}`).toContain(response.status);
    }
    expect(node.local.seen.filter(item => item.url !== '/api/agents')).toHaveLength(forwardedBefore);
  });

  it('does not let a share token turn into anonymous access to a machine', async () => {
    const main = await startMain();
    const node = await startNode(main);
    await online(main, node.id);
    expect((await main.request('GET', `/api/instances/${node.id}/sessions/ses_visible?share=x`, undefined, { authorization: '' })).status).toBe(401);
  });

  it('rejects paths that would be read differently after normalization, and smuggled requests', async () => {
    const main = await startMain();
    const node = await startNode(main);
    await online(main, node.id);
    // 主服务被攻破时可以往连接里写任意字节，所以直接对着机器一侧发送，不经过主服务的检查。
    const raw = (text: string) => new Promise<string>(resolve => {
      const stream = main.hub.connect(node.id);
      let reply = '';
      stream.on('data', chunk => { reply += String(chunk); }).on('end', () => resolve(reply)).on('close', () => resolve(reply));
      stream.write(text);
    });
    const get = (path: string) => raw(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
    for (const path of ['/api/sessions/ses_visible/../../lark/config', '/api/sessions/ses_visible/%2e%2e/%2e%2e/lark/config', '/api/sessions/ses_visible%2f..%2fses_hidden', '//evil.example.com/api/agents', 'http://evil.example.com/api/agents', '/api\\agents', '/api/sessions/ses_visible/tasks/../../ses_hidden/tasks', '/api/sessions/ses_visible?share=x', '/api/shared-sessions/ses_visible']) {
      expect(await get(path), path).toMatch(/^(?:$|HTTP\/1\.1 40[03])/);
    }
    expect(await raw('POST /api/sessions HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /api/lark/config HTTP/1.1\r\nHost: x\r\n\r\n')).not.toContain('200 OK');
    expect(await raw('GET /api/agents HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer forged\r\n\r\nGET /api/lark/config HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')).toMatch(/200 OK[\s\S]*403 Forbidden/);
    expect(node.local.seen.some(item => /lark|ses_hidden|share|evil|\.\./.test(item.url))).toBe(false);
    expect(node.local.seen.every(item => item.headers.authorization === `Bearer ${LOCAL_TOKEN}`)).toBe(true);
  });

  it('is read-only by default and opens each kind of action separately', async () => {
    const main = await startMain();
    const readOnly = await startNode(main), tasks = await startNode(main, ['tasks']), approvals = await startNode(main, ['tasks', 'approvals']), terminal = await startNode(main, ['terminal']);
    for (const node of [readOnly, tasks, approvals, terminal]) await online(main, node.id);
    const status = async (id: string, method: string, path: string, body: unknown = {}) => (await main.request(method, `/api/instances/${id}${path}`, method === 'DELETE' ? undefined : body)).status;
    const actions: Array<[string, string, unknown?]> = [['POST', '/sessions/ses_visible/send', { prompt: 'x' }], ['POST', '/sessions/ses_visible/interrupt'], ['PATCH', '/sessions/ses_visible/config'], ['DELETE', '/sessions/ses_visible/queue/task_1'], ['POST', '/relay/sessions/ses_visible/asks/ask_1/answer'], ['POST', '/sessions', { agentId: 'fake', cwd: allowed }]];
    for (const [method, path, body] of actions) {
      expect(await status(readOnly.id, method, path, body), path).toBe(403);
      expect(await status(tasks.id, method, path, body), path).toBeLessThan(300);
    }
    expect(await status(tasks.id, 'POST', '/sessions/ses_visible/permissions/perm:1')).toBe(403);
    expect(await status(approvals.id, 'POST', '/sessions/ses_visible/permissions/perm:1')).toBe(200);
    // 完全信任的会话不再逐项确认：能让它干活就等于替它放行，所以也要 approvals；停止它不需要。
    expect(await status(tasks.id, 'POST', '/sessions/ses_trusted/send', { prompt: 'x' })).toBe(403);
    expect(await status(tasks.id, 'POST', '/sessions/ses_trusted/stop')).toBe(200);
    expect(await status(approvals.id, 'POST', '/sessions/ses_trusted/send', { prompt: 'x' })).toBe(202);
    for (const body of [{ agentId: 'fake', cwd: allowed, permissionMode: 'full-trust' }, { agentId: 'yolo', cwd: allowed }]) {
      expect(await status(tasks.id, 'POST', '/sessions', body)).toBe(403);
      expect(await status(approvals.id, 'POST', '/sessions', body)).toBe(200);
    }
    expect(await status(approvals.id, 'POST', '/sessions/ses_visible/verifications', { command: 'id' })).toBe(403);
    expect(await status(terminal.id, 'POST', '/sessions/ses_visible/verifications', { command: 'id' })).toBe(200);
  });

  it('keeps new sessions and directory browsing inside the allowed directories', async () => {
    const main = await startMain();
    const node = await startNode(main, ['tasks']);
    await online(main, node.id);
    const base = `/api/instances/${node.id}`;
    const create = (cwd?: string, extra = {}) => main.request('POST', `${base}/sessions`, { agentId: 'fake', ...(cwd === undefined ? {} : { cwd }), ...extra });
    for (const cwd of [outside, join(allowed, 'escape'), `${allowed}/../private`, '/', '.', '~']) expect((await create(cwd)).json.error.code, cwd).toBe('NODE_DIRECTORY_NOT_ALLOWED');
    expect((await create(join(allowed, 'missing'))).status).toBe(400);
    expect((await create(allowed, { source: 'lark', nativeForkSessionId: 'x' })).status).toBe(400);
    expect((await create()).json.cwd).toBe(allowed);
    const listing = (await main.request('GET', `${base}/system/directories`)).json;
    expect(listing).toMatchObject({ path: allowed, roots: [allowed] });
    expect(listing.parent).toBeUndefined();
    expect(listing.entries.map((entry: { name: string }) => entry.name)).toEqual(['app']);
    expect((await main.request('GET', `${base}/system/directories?path=${encodeURIComponent(outside)}`)).status).toBe(403);
    expect((await main.request('GET', `${base}/system/capabilities`)).json).toMatchObject({ directoryPicker: false, filePicker: false });
  });

  it('applies permissions changed on the machine without a restart', async () => {
    const main = await startMain();
    const node = await startNode(main);
    await online(main, node.id);
    const send = () => main.request('POST', `/api/instances/${node.id}/sessions/ses_visible/send`, { prompt: 'x' });
    expect((await send()).json.error).toMatchObject({ code: 'NODE_CAPABILITY_REQUIRED', message: expect.stringContaining('dutydeck node permissions') });
    writeNodeLink(node.file, { ...readNodeLink(node.file)!, allow: ['tasks'] });
    await vi.waitFor(async () => expect((await send()).status).toBe(202), { timeout: 5_000 });
    writeNodeLink(node.file, { ...readNodeLink(node.file)!, allow: [] });
    await vi.waitFor(async () => expect((await send()).json.error.code).toBe('NODE_CAPABILITY_REQUIRED'), { timeout: 5_000 });
  });
});

describe('live connections', () => {
  const terminal = (main: Main, id: string, sessionId = 'ses_visible') => new Promise<WebSocket>((resolve, reject) => {
    const socket = new WebSocket(`${main.url.replace('http', 'ws')}/api/instances/${id}/terminal/${sessionId}`, { headers: { authorization: `Bearer ${TOKEN}` } });
    socket.on('open', () => resolve(socket)).on('error', reject);
    cleanups.push(() => socket.terminate());
  });

  it('streams events as they happen, relays cancellation and closes on disconnect', async () => {
    let emit = (_text: string) => {}, closed = 0;
    const main = await startMain();
    const node = await startNode(main, [], { override: (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      emit = text => { response.write(text); };
      emit(': connected\n\n');
      response.once('close', () => { closed++; });
    } });
    await online(main, node.id);
    const open = async (signal?: AbortSignal) => (await fetch(`${main.url}/api/instances/${node.id}/sessions/ses_visible/stream`, { headers: { authorization: `Bearer ${TOKEN}` }, signal })).body!.getReader();
    const cancel = new AbortController();
    const reader = await open(cancel.signal);
    const read = async () => new TextDecoder().decode((await reader.read()).value);
    expect(await read()).toBe(': connected\n\n');
    emit('data: one\n\n');
    expect(await read()).toBe('data: one\n\n');
    cancel.abort();
    await vi.waitFor(() => expect(closed).toBe(1));
    const second = await open();
    await second.read();
    node.link.stop();
    await expect((async () => { while (!(await second.read()).done); })()).rejects.toThrow();
  });

  it('opens a terminal only when the machine allows it and the session is visible', async () => {
    const main = await startMain();
    const node = await startNode(main, ['terminal']), denied = await startNode(main, ['tasks', 'approvals']);
    await online(main, node.id);
    await online(main, denied.id);
    const socket = await terminal(main, node.id);
    const echoed = new Promise(resolve => socket.once('message', data => resolve(String(data))));
    socket.send('ls');
    expect(await echoed).toBe('echo:ls');
    await expect(terminal(main, denied.id)).rejects.toThrow('403');
    await expect(terminal(main, node.id, 'ses_hidden')).rejects.toThrow('403');
    const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
    await main.request('DELETE', `/api/nodes/${node.id}`);
    await closed;
  });

  it('answers with a structured offline error, and marks a silent machine offline', async () => {
    const main = await startMain();
    const node = await startNode(main);
    await online(main, node.id);
    node.link.stop();
    await vi.waitFor(() => expect(main.hub.isOnline(node.id)).toBe(false));
    const offline = await main.request('GET', `/api/instances/${node.id}/sessions`);
    expect(offline.status).toBe(503);
    expect(offline.json.error).toEqual({ code: 'NODE_OFFLINE', message: expect.stringContaining('状态未知') });
    expect((await main.request('GET', '/api/nodes')).json.nodes[0]).toMatchObject({ online: false, lastSeenAt: expect.any(String), info: { hostname: expect.any(String) } });
    // 连着但不回应的机器：握手成功后不再处理任何请求。
    const { privateKey } = readNodeLink(node.file)!;
    const socket = new WebSocket(main.url.replace('http', 'ws') + NODE_CONNECT_PATH);
    cleanups.push(() => socket.terminate());
    const nodeNonce = 'n'.repeat(32);
    socket.on('open', () => socket.send(JSON.stringify({ type: 'hello', protocol: { min: 1, max: 1 }, nodeId: node.id, installationId: 'installation-0001', nonce: nodeNonce })));
    socket.once('message', data => socket.send(JSON.stringify({ type: 'auth', signature: signHandshake('node', { protocol: 1, nodeId: node.id, installationId: 'installation-0001', nodeNonce, mainNonce: JSON.parse(String(data)).nonce }, privateKey) })));
    const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
    await vi.waitFor(() => expect(main.hub.isOnline(node.id)).toBe(true));
    const started = Date.now();
    expect((await main.request('GET', '/health')).status).toBe(200);
    expect(Date.now() - started).toBeLessThan(1_000);
    await closed;
    expect(main.hub.isOnline(node.id)).toBe(false);
  });
});

describe('dispatching tasks', () => {
  const body = (id: string, extra: Record<string, unknown> = {}) => ({ id, agentId: 'fake', prompt: 'fix it', cwd: allowed, ...extra });
  const settledState = (main: Main, id: string, expected: Record<string, unknown>) => vi.waitFor(() => expect(main.dispatches.get(id)).toMatchObject(expected), { timeout: 5_000 });

  it('runs one task per dispatch id, however often it is submitted', async () => {
    const main = await startMain();
    const node = await startNode(main, ['tasks']);
    await online(main, node.id);
    const submit = (input = body('dispatch-1')) => main.request('POST', `/api/nodes/${node.id}/dispatches`, input);
    const results = await Promise.all([submit(), submit(), submit()]);
    expect(results.map(result => result.status)).toEqual([202, 202, 202]);
    await settledState(main, 'dispatch-1', { state: 'accepted', taskId: 'task_1', taskStatus: 'running' });
    expect(node.local.tasks).toHaveLength(1);
    expect((await submit(body('dispatch-1', { prompt: 'something else' }))).json.error.code).toBe('NODE_DISPATCH_CONFLICT');
    node.local.tasks[0]!.status = 'completed';
    await settledState(main, 'dispatch-1', { taskStatus: 'completed' });
  });

  it('reports what the machine refuses instead of retrying it', async () => {
    const main = await startMain();
    const node = await startNode(main, ['tasks']), readOnly = await startNode(main);
    await online(main, node.id);
    await online(main, readOnly.id);
    const submit = async (id: string, input: object) => (await main.request('POST', `/api/nodes/${id}/dispatches`, input)).json;
    expect(await submit(node.id, body('dispatch-1', { cwd: outside }))).toMatchObject({ state: 'failed', error: expect.stringContaining(allowed) });
    expect(await submit(node.id, body('dispatch-2', { agentId: 'missing' }))).toMatchObject({ state: 'failed' });
    expect(await submit(node.id, body('dispatch-3', { permissionMode: 'full-trust' }))).toMatchObject({ state: 'failed', error: expect.stringContaining('approvals') });
    expect(await submit(readOnly.id, body('dispatch-4'))).toMatchObject({ state: 'failed', error: expect.stringContaining('tasks') });
    expect(node.local.tasks).toHaveLength(0);
  });

  it('refuses a worktree task it cannot isolate instead of running it in the original directory, and reports the directory mode used', async () => {
    const main = await startMain();
    const node = await startNode(main, ['tasks']);
    await online(main, node.id);
    const submit = async (input: object) => (await main.request('POST', `/api/nodes/${node.id}/dispatches`, input)).json;
    expect(await submit(body('dispatch-1', { workspaceMode: 'worktree' }))).toMatchObject({ state: 'failed', error: expect.stringContaining('独立工作目录') });
    const git = (...args: string[]) => execFileSync('git', ['-C', join(allowed, 'app'), '-c', 'user.name=User', '-c', 'user.email=user@example.com', ...args], { stdio: 'ignore' });
    git('init', '-q');
    expect(await submit(body('dispatch-2', { workspaceMode: 'worktree', cwd: join(allowed, 'app') }))).toMatchObject({ state: 'failed', error: expect.stringContaining('还没有任何提交') });
    // 连会话都不能建：准备失败的会话会挡住同一目录后面的任务。
    expect(node.local.sessions.filter(item => item.id.startsWith('ses_new'))).toEqual([]);
    expect(node.local.tasks).toHaveLength(0);
    git('commit', '-q', '--allow-empty', '-m', 'initial');
    expect(await submit(body('dispatch-3', { workspaceMode: 'worktree', cwd: join(allowed, 'app') }))).toMatchObject({ state: 'accepted', workspaceMode: 'worktree' });
    expect(await submit(body('dispatch-4'))).toMatchObject({ state: 'accepted', workspaceMode: 'shared' });
    // 还没提交的子目录不会出现在新的工作目录里；提交之后就可以。
    const scratch = join(allowed, 'app', 'scratch');
    mkdirSync(scratch);
    writeFileSync(join(scratch, 'note.txt'), 'x');
    const sessions = node.local.sessions.length;
    expect(await submit(body('dispatch-5', { workspaceMode: 'worktree', cwd: scratch }))).toMatchObject({ state: 'failed', error: expect.stringContaining('还没有提交') });
    expect(node.local.sessions).toHaveLength(sessions);
    git('add', '.');
    git('commit', '-q', '-m', 'scratch');
    expect(await submit(body('dispatch-6', { workspaceMode: 'worktree', cwd: scratch }))).toMatchObject({ state: 'accepted', workspaceMode: 'worktree' });
  });

  it('stops resending a request the machine cannot read, and does not call an earlier unconfirmed one failed', async () => {
    const main = await startMain();
    const node = await startNode(main, ['tasks']);
    await online(main, node.id);
    const dispatch = main.hub.dispatch.bind(main.hub);
    const broken = (body: any) => ({ ...body, input: { ...body.input, unexpected: true } });
    const sent = vi.spyOn(main.hub, 'dispatch').mockImplementation((id, value) => dispatch(id, broken(value)));
    expect((await main.request('POST', `/api/nodes/${node.id}/dispatches`, body('dispatch-1'))).json).toMatchObject({ state: 'failed', error: expect.stringContaining('没有执行') });
    expect(sent).toHaveBeenCalledTimes(1);
    sent.mockImplementationOnce(async (id, value) => { await dispatch(id, value); throw new Error('connection lost'); });
    await main.request('POST', `/api/nodes/${node.id}/dispatches`, body('dispatch-2'));
    await settledState(main, 'dispatch-2', { state: 'unknown', error: expect.stringContaining('不确定') });
  });

  it('says the machine is offline, queues only on request, and starts the task on that machine when it returns', async () => {
    const main = await startMain();
    const node = await startNode(main, ['tasks']), other = await startNode(main, ['tasks']);
    await online(main, node.id);
    await online(main, other.id);
    node.link.stop();
    await vi.waitFor(() => expect(main.hub.isOnline(node.id)).toBe(false));
    const submit = (input: object) => main.request('POST', `/api/nodes/${node.id}/dispatches`, input);
    expect((await submit(body('dispatch-1'))).json.error).toMatchObject({ code: 'NODE_OFFLINE', message: expect.stringContaining('没有创建任务') });
    expect(main.dispatches.list()).toEqual([]);
    expect((await submit(body('dispatch-1', { waitForNode: true }))).json).toMatchObject({ state: 'queued', nodeId: node.id });
    expect((await submit(body('dispatch-2', { waitForNode: true }))).json.state).toBe('queued');
    expect((await main.request('DELETE', '/api/nodes/dispatches/dispatch-2')).json.state).toBe('cancelled');
    node.link.start();
    await settledState(main, 'dispatch-1', { state: 'accepted', taskId: 'task_1' });
    expect(node.local.tasks.map(task => task.key)).toEqual(['dispatch-1']);
    expect(other.local.tasks).toEqual([]);
    expect((await main.request('DELETE', '/api/nodes/dispatches/dispatch-1')).json.error.code).toBe('NODE_DISPATCH_ALREADY_SENT');
  });

  it('asks again with the same id after a lost answer or a restart, without running the task twice', async () => {
    const config = memoryConfig();
    const main = await startMain(config);
    const node = await startNode(main, ['tasks']);
    await online(main, node.id);
    // 机器已经执行，回应却丢了。
    const dispatch = main.hub.dispatch.bind(main.hub);
    let lost = 0;
    vi.spyOn(main.hub, 'dispatch').mockImplementation(async (...args) => { await dispatch(...args); lost++; throw new Error('connection lost'); });
    expect((await main.request('POST', `/api/nodes/${node.id}/dispatches`, body('dispatch-1'))).json.state).toBe('delivering');
    await vi.waitFor(() => expect(lost).toBeGreaterThan(1));
    const { port } = new URL(main.url);
    await main.app.close();
    expect(JSON.parse(config.values.get('nodes.dispatches')!).dispatches).toMatchObject([{ id: 'dispatch-1', state: 'delivering' }]);
    const restarted = await startMain(config, undefined, Number(port));
    await settledState(restarted, 'dispatch-1', { state: 'accepted', taskId: 'task_1' });
    expect(node.local.tasks).toHaveLength(1);
    expect(node.local.sessions.filter(item => item.id.startsWith('ses_new'))).toHaveLength(1);
  });

  it('leaves a sent task unknown, not failed, when its machine is removed', async () => {
    const main = await startMain();
    const node = await startNode(main, ['tasks']);
    await online(main, node.id);
    await main.request('POST', `/api/nodes/${node.id}/dispatches`, body('dispatch-1'));
    node.link.stop();
    await vi.waitFor(() => expect(main.hub.isOnline(node.id)).toBe(false));
    await main.request('POST', `/api/nodes/${node.id}/dispatches`, body('dispatch-2', { waitForNode: true }));
    expect(main.dispatches.get('dispatch-1')).toMatchObject({ state: 'accepted', taskStatus: 'running' });
    await main.request('DELETE', `/api/nodes/${node.id}`);
    expect(main.dispatches.get('dispatch-1')).toMatchObject({ state: 'unknown', error: expect.stringContaining('结果未知') });
    expect(main.dispatches.get('dispatch-2')).toMatchObject({ state: 'cancelled' });
  });
});

it('handles a client that disappears while a machine is answering', async () => {
  let closed = false;
  const main = await startMain();
  const node = await startNode(main, [], { override: (_request, response) => { response.writeHead(200, { 'content-type': 'text/event-stream' }); const pump = () => { while (!response.destroyed && response.write('x'.repeat(65_536))); response.once('drain', pump); }; response.once('close', () => { closed = true; }); pump(); } });
  await online(main, node.id);
  const socket = netConnect(Number(new URL(main.url).port), '127.0.0.1');
  socket.on('error', () => {});
  socket.write(`GET /api/instances/${node.id}/sessions/ses_visible/stream HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TOKEN}\r\n\r\n`);
  await new Promise(resolve => socket.once('data', resolve));
  socket.pause();
  // 没人读的响应不影响同一台机器上的其他请求。
  expect((await main.request('GET', `/api/instances/${node.id}/sessions/ses_visible`)).status).toBe(200);
  socket.destroy();
  await vi.waitFor(() => expect(closed).toBe(true));
});
