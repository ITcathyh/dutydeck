import { request as httpRequest, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Socket } from 'node:net';
import type { FastifyBaseLogger } from 'fastify';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { z } from 'zod';
import { RuntimeError, type NodeSummary } from '@dutydeck/shared';
import { rejectUpgrade } from '../terminal/terminal-ws.js';
import type { NodeRegistry } from './registry.js';
import { createNonce, dispatchOutcomeSchema, HANDSHAKE_MAX_BYTES, HANDSHAKE_TIMEOUT_MS, negotiateProtocol, NODE_DISPATCH_PATH, NODE_SYNC_PATH, nodeHandshakeMessageSchema,
  signHandshake, syncResponseSchema, verifyHandshake, type DispatchOutcome, type HandshakeFacts } from './protocol.js';
import { Tunnel, tunnelLimits } from './tunnel.js';

const MAX_PENDING_HANDSHAKES = 64;
const CONTROL_RESPONSE_MAX_BYTES = 1024 * 1024;
const SEEN_SAVE_INTERVAL_MS = 60_000;

export interface NodeHubTiming { syncIntervalMs: number; syncTimeoutMs: number; dispatchTimeoutMs: number }
export const defaultHubTiming: NodeHubTiming = { syncIntervalMs: 10_000, syncTimeoutMs: 15_000, dispatchTimeoutMs: 120_000 };

/** 派活队列需要的两个时机：同步时要问哪些任务，以及同步完成后接着投递排队的任务。 */
export interface NodeSyncListener {
  unsettled(nodeId: string): string[];
  synced(nodeId: string, outcomes: DispatchOutcome[], asked: string[]): Promise<void>;
}

/** 那台机器在查派活账本之前就拒绝了请求的格式，再发多少次都一样。 */
export class DispatchUnreadable extends Error {}
/** 回应超过上限；同一个请求再发多少次也读不下来。 */
export class ResponseTooLarge extends Error { constructor() { super('Node response is too large'); } }

interface Connection { nodeId: string; tunnel: Tunnel; seenAt: number; savedAt: number; info?: string; timer?: NodeJS.Timeout }

/**
 * 主服务一侧的远端机器连接。机器主动连进来，双方互验身份后，这条连接承载所有转发到那台机器的请求。
 * 每台机器同一时刻只有一条连接有效：新的通过验证后，旧的立刻断开。
 */
export class NodeHub {
  private readonly connections = new Map<string, Connection>();
  private readonly server = new WebSocketServer({ noServer: true, maxPayload: tunnelLimits.maxMessageBytes, perMessageDeflate: false });
  private readonly pending = new Set<WebSocket>();
  private closed = false;
  listener?: NodeSyncListener;

  constructor(private readonly registry: NodeRegistry, private readonly log: Pick<FastifyBaseLogger, 'info' | 'warn'>, private readonly timing: NodeHubTiming = defaultHubTiming) {}

  isOnline(id: string) { return this.connections.has(id); }

  summaries(): NodeSummary[] {
    return this.registry.list().map(({ id, name, createdAt, lastSeenAt, info }) => {
      const connection = this.connections.get(id);
      const seen = connection ? new Date(connection.seenAt).toISOString() : lastSeenAt;
      return { id, name, createdAt, online: Boolean(connection), ...(seen ? { lastSeenAt: seen } : {}), ...(info ? { info } : {}) };
    });
  }

  /** 开一条到那台机器的字节流，交给 http.request 使用。 */
  connect(id: string): Duplex {
    const node = this.registry.find(id);
    if (!node) throw new RuntimeError('INSTANCE_NOT_FOUND', `Unknown instance: ${id}`, 404);
    const connection = this.connections.get(id);
    if (!connection) throw new RuntimeError('NODE_OFFLINE', `机器「${node.name}」现在离线，正在执行的任务状态未知。它重新连上后会自动更新。`, 503);
    const stream = connection.tunnel.open();
    if (!stream) throw new RuntimeError('NODE_BUSY', `机器「${node.name}」同时处理的请求太多，请稍后再试。`, 503);
    return stream;
  }

  handleUpgrade(request: IncomingMessage, socket: Socket, head: Buffer) {
    if (this.closed) { socket.destroy(); return; }
    // 机器不会带 Origin；带了说明是网页脚本发起的。
    if (request.headers.origin !== undefined) { rejectUpgrade(socket, 403, 'Forbidden', 'origin not allowed'); return; }
    if (this.pending.size >= MAX_PENDING_HANDSHAKES) { rejectUpgrade(socket, 503, 'Service Unavailable', 'too many pending connections'); return; }
    this.server.handleUpgrade(request, socket, head, ws => this.handshake(ws));
  }

  private handshake(ws: WebSocket) {
    this.pending.add(ws);
    const timer = setTimeout(() => ws.terminate(), HANDSHAKE_TIMEOUT_MS);
    const settle = () => { clearTimeout(timer); this.pending.delete(ws); };
    ws.on('close', settle).on('error', () => ws.terminate());
    const reject = (code: string, message: string) => {
      settle();
      ws.off('message', onMessage);
      ws.send(JSON.stringify({ type: 'reject', code, message }), () => ws.close(4403, code));
      setTimeout(() => ws.terminate(), 1_000).unref();
    };
    let facts: HandshakeFacts | undefined;
    const onMessage = (data: RawData, binary: boolean) => {
      const bytes = data as Buffer;
      let parsed: z.infer<typeof nodeHandshakeMessageSchema>;
      try {
        if (binary || bytes.length > HANDSHAKE_MAX_BYTES) throw new Error();
        parsed = nodeHandshakeMessageSchema.parse(JSON.parse(bytes.toString()));
      } catch { reject('NODE_HANDSHAKE_INVALID', '连接请求的格式不正确。'); return; }
      if (parsed.type === 'hello') {
        if (facts) { reject('NODE_HANDSHAKE_INVALID', '连接请求的格式不正确。'); return; }
        const protocol = negotiateProtocol(parsed.protocol);
        if ('message' in protocol) { reject('NODE_PROTOCOL_UNSUPPORTED', protocol.message); return; }
        if (!this.registry.find(parsed.nodeId)) { reject('NODE_NOT_RECOGNIZED', '主服务不认识这台机器，可能已经被移除。需要重新接入时，请在主服务上签发新的加入口令。'); return; }
        facts = { protocol: protocol.version, nodeId: parsed.nodeId, installationId: parsed.installationId, nodeNonce: parsed.nonce, mainNonce: createNonce() };
        ws.send(JSON.stringify({ type: 'challenge', protocol: facts.protocol, nonce: facts.mainNonce, signature: signHandshake('main', facts, this.registry.identity.privateKey) }));
        return;
      }
      const node = facts && this.registry.find(facts.nodeId);
      if (!facts || !node || !verifyHandshake('node', facts, node.publicKey, parsed.signature)) { reject('NODE_NOT_RECOGNIZED', '这台机器的身份校验没有通过。'); return; }
      if (node.installationId && node.installationId !== facts.installationId) {
        reject('NODE_INSTALLATION_MISMATCH', '这份接入凭据属于另一套 Dutydeck 数据。请在这台机器上运行 dutydeck node leave，再用新的加入口令接入。');
        return;
      }
      settle();
      ws.off('message', onMessage);
      this.accept(ws, facts);
    };
    ws.on('message', onMessage);
  }

  private accept(ws: WebSocket, { nodeId, installationId }: HandshakeFacts) {
    if (this.closed) { ws.terminate(); return; }
    this.connections.get(nodeId)?.tunnel.close();
    const now = Date.now();
    const connection: Connection = { nodeId, tunnel: new Tunnel(ws), seenAt: now, savedAt: 0 };
    this.connections.set(nodeId, connection);
    ws.once('close', () => this.drop(connection));
    ws.send(JSON.stringify({ type: 'ready' }));
    this.log.info({ nodeId }, '远端机器已连接');
    void (async () => {
      await this.registry.bindInstallation(nodeId, installationId);
      await this.sync(connection);
    })().catch(error => { this.log.warn({ nodeId, err: error }, '登记远端机器连接失败，断开后等它重连'); connection.tunnel.close(); });
  }

  private drop(connection: Connection) {
    if (connection.timer) clearTimeout(connection.timer);
    if (this.connections.get(connection.nodeId) !== connection) return;
    this.connections.delete(connection.nodeId);
    this.log.info({ nodeId: connection.nodeId }, '远端机器已断开');
    if (!this.closed) void this.registry.recordSeen(connection.nodeId, connection.seenAt).catch(error => this.log.warn({ err: error }, '保存远端机器的最近在线时间失败'));
  }

  /** 心跳和对账是同一个请求：没有按时回应就断开，机器会自己重连。 */
  private async sync(connection: Connection): Promise<void> {
    const { nodeId } = connection;
    const current = () => this.connections.get(nodeId) === connection;
    if (!current()) return;
    if (!this.registry.find(nodeId)) { connection.tunnel.close(); return; }
    try {
      const asked = this.listener?.unsettled(nodeId) ?? [];
      const { status, json } = await this.request(nodeId, 'POST', NODE_SYNC_PATH, { dispatches: asked }, { timeoutMs: this.timing.syncTimeoutMs });
      if (status !== 200) throw new Error(`Node returned HTTP ${status}`);
      const response = syncResponseSchema.parse(json);
      if (!current()) return;
      connection.seenAt = Date.now();
      const info = JSON.stringify(response.info);
      if (info !== connection.info || connection.seenAt - connection.savedAt >= SEEN_SAVE_INTERVAL_MS) {
        await this.registry.recordSeen(nodeId, connection.seenAt, response.info);
        connection.info = info;
        connection.savedAt = connection.seenAt;
      }
      await this.listener?.synced(nodeId, response.dispatches, asked);
    } catch (error) {
      if (!current()) return;
      // 并发已满说明连接还在用，只是这一轮没排上；其余情况按断线处理。
      if (!(error instanceof RuntimeError && error.code === 'NODE_BUSY')) {
        this.log.warn({ nodeId, reason: error instanceof Error ? error.message : String(error) }, '远端机器没有按时回应，断开后等它重连');
        connection.tunnel.close();
        return;
      }
    }
    if (current()) connection.timer = setTimeout(() => void this.sync(connection), this.timing.syncIntervalMs);
  }

  async dispatch(nodeId: string, body: unknown): Promise<DispatchOutcome> {
    const { status, json } = await this.request(nodeId, 'POST', NODE_DISPATCH_PATH, body, { timeoutMs: this.timing.dispatchTimeoutMs });
    if (status === 400 || status === 413) throw new DispatchUnreadable(`Node returned HTTP ${status}`);
    if (status !== 200) throw new Error(`Node returned HTTP ${status}`);
    return dispatchOutcomeSchema.parse(json);
  }

  /** 主服务自己调用那台机器开放的接口。返回内容由对方决定，使用前要按不可信内容校验。 */
  request(nodeId: string, method: 'GET' | 'POST' | 'DELETE', path: string, body: unknown, { timeoutMs, maxBytes = CONTROL_RESPONSE_MAX_BYTES }: { timeoutMs: number; maxBytes?: number }): Promise<{ status: number; json: unknown }> {
    const stream = this.connect(nodeId);
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const request = httpRequest(`http://node.invalid${path}`, { method, createConnection: () => stream, ...(payload === undefined ? {} : { headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }) });
      const deadline = setTimeout(() => request.destroy(new Error('Node request timed out')), timeoutMs);
      const fail = (error: Error) => { clearTimeout(deadline); request.destroy(); reject(error); };
      request.on('error', fail);
      request.on('response', response => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('error', fail).on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) { fail(new ResponseTooLarge()); return; }
          chunks.push(chunk);
        });
        response.on('end', () => {
          clearTimeout(deadline);
          const status = response.statusCode!;
          // 出错的响应不一定带 JSON，状态码仍要交给调用方。
          try { resolve({ status, json: JSON.parse(Buffer.concat(chunks).toString()) }); } catch (error) { if (status >= 400) resolve({ status, json: undefined }); else reject(error as Error); }
        });
      });
      request.end(payload);
    });
  }

  disconnect(id: string) { this.connections.get(id)?.tunnel.close(); }

  close() {
    this.closed = true;
    for (const ws of this.pending) ws.terminate();
    for (const connection of [...this.connections.values()]) connection.tunnel.close();
  }
}
