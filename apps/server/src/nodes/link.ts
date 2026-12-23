import type { FastifyBaseLogger } from 'fastify';
import { WebSocket, type RawData } from 'ws';
import type { z } from 'zod';
import type { NodeLinkStatus } from '@dutydeck/shared';
import type { NodeGate } from './gate.js';
import { assertTransportAllowed, mainEndpoint, readNodeLink, type NodeLinkConfig, type NodeLinkPolicy } from './link-file.js';
import { createNonce, HANDSHAKE_MAX_BYTES, HANDSHAKE_TIMEOUT_MS, mainHandshakeMessageSchema, NODE_CONNECT_PATH, nodeProtocol, signHandshake, verifyHandshake, type HandshakeFacts } from './protocol.js';
import { Tunnel, tunnelLimits } from './tunnel.js';

export interface NodeLinkTiming { fileCheckMs: number; retryMinMs: number; retryMaxMs: number; silenceMs: number }
/** 主服务每 10 秒来问一次；超过 45 秒没有任何消息就当作断线重连。 */
export const defaultLinkTiming: NodeLinkTiming = { fileCheckMs: 2_000, retryMinMs: 1_000, retryMaxMs: 60_000, silenceMs: 45_000 };

/**
 * 远端机器一侧：按凭据文件主动连到主服务并保持连接，本机不为此开放任何端口。
 * 凭据或权限文件变化后重新连接，已打开的画面和终端随之断开，新设置立即对所有请求生效。
 */
export class NodeLink {
  private text = '';
  private config?: NodeLinkConfig;
  private socket?: WebSocket;
  private connected = false;
  private error?: string;
  private attempts = 0;
  private stopped = true;
  private fileTimer?: NodeJS.Timeout;
  private retryTimer?: NodeJS.Timeout;

  constructor(private readonly options: { file: string; installationId: string; log: Pick<FastifyBaseLogger, 'info' | 'warn'>; timing?: NodeLinkTiming }, private readonly gate: () => NodeGate) {}
  private get timing() { return this.options.timing ?? defaultLinkTiming; }

  policy(): NodeLinkPolicy { return this.config ?? { directories: [], allow: [] }; }
  id() { return this.config?.nodeId ?? ''; }

  status(): NodeLinkStatus {
    if (!this.config) return { joined: false, ...(this.error ? { error: this.error } : {}) };
    const { url, nodeId, name, directories, allow } = this.config;
    return { joined: true, url, nodeId, name, directories, allow, state: this.connected ? 'connected' : 'connecting', ...(this.error ? { error: this.error } : {}) };
  }

  start() {
    this.stopped = false;
    this.reload();
    this.fileTimer = setInterval(() => this.reload(), this.timing.fileCheckMs);
    this.fileTimer.unref();
  }
  stop() {
    this.stopped = true;
    this.text = '';
    clearInterval(this.fileTimer);
    this.disconnect();
  }

  private reload() {
    let config: NodeLinkConfig | undefined;
    let text: string;
    try { config = readNodeLink(this.options.file); text = JSON.stringify(config) ?? ''; }
    catch (error) { text = `invalid:${error instanceof Error ? error.message : String(error)}`; }
    if (text === this.text) return;
    this.text = text;
    this.disconnect();
    this.config = config;
    this.attempts = 0;
    this.error = text.startsWith('invalid:') ? text.slice('invalid:'.length) : undefined;
    if (this.error) this.options.log.warn({ reason: this.error }, '读取接入主服务的凭据失败，已断开');
    if (config) this.connect();
  }

  private disconnect() {
    clearTimeout(this.retryTimer);
    const socket = this.socket;
    this.socket = undefined;
    this.connected = false;
    socket?.terminate();
  }

  private connect() {
    const config = this.config!;
    let url: URL;
    try {
      url = mainEndpoint(config.url, NODE_CONNECT_PATH);
      assertTransportAllowed(new URL(config.url), config.allowInsecure);
    } catch (error) { this.error = error instanceof Error ? error.message : String(error); return; }
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url, { handshakeTimeout: HANDSHAKE_TIMEOUT_MS, maxPayload: tunnelLimits.maxMessageBytes, perMessageDeflate: false, followRedirects: false });
    this.socket = socket;
    let failure: string | undefined;
    let watchdog = setTimeout(() => { failure = '主服务没有完成身份校验。'; socket.terminate(); }, 2 * HANDSHAKE_TIMEOUT_MS);
    const fail = (message: string) => { failure = message; socket.terminate(); };
    const facts: HandshakeFacts = { protocol: 0, nodeId: config.nodeId, installationId: this.options.installationId, nodeNonce: createNonce(), mainNonce: '' };
    socket.on('error', error => { failure ??= error.message; });
    socket.on('open', () => socket.send(JSON.stringify({ type: 'hello', protocol: nodeProtocol, nodeId: facts.nodeId, installationId: facts.installationId, nonce: facts.nodeNonce })));
    const onMessage = (data: RawData, binary: boolean) => {
      let message: z.infer<typeof mainHandshakeMessageSchema>;
      try {
        if (binary || (data as Buffer).length > HANDSHAKE_MAX_BYTES) throw new Error();
        message = mainHandshakeMessageSchema.parse(JSON.parse((data as Buffer).toString()));
      } catch { fail('对方不是可用的 Dutydeck 主服务，或版本不匹配。'); return; }
      if (message.type === 'reject') { fail(message.message); return; }
      if (message.type === 'challenge') {
        facts.protocol = message.protocol;
        facts.mainNonce = message.nonce;
        if (message.protocol < nodeProtocol.min || message.protocol > nodeProtocol.max || !verifyHandshake('main', facts, config.mainPublicKey, message.signature)) {
          fail('主服务的身份与接入时登记的不一致，已拒绝连接。若主服务换过数据库，请重新接入。');
          return;
        }
        socket.send(JSON.stringify({ type: 'auth', signature: signHandshake('node', facts, config.privateKey) }));
        return;
      }
      if (!facts.mainNonce) { fail('主服务没有证明自己的身份，已拒绝连接。'); return; }
      socket.off('message', onMessage);
      clearTimeout(watchdog);
      watchdog = setTimeout(() => fail('太久没有收到主服务的消息。'), this.timing.silenceMs);
      const tunnel = new Tunnel(socket, stream => this.gate().accept(stream));
      socket.on('message', () => watchdog.refresh()).once('close', () => tunnel.close());
      this.connected = true;
      this.error = undefined;
      this.attempts = 0;
      this.options.log.info({ url: config.url, nodeId: config.nodeId }, '已连接主服务');
    };
    socket.on('message', onMessage);
    socket.on('close', () => {
      clearTimeout(watchdog);
      if (this.socket !== socket) return;
      this.socket = undefined;
      const wasConnected = this.connected;
      this.connected = false;
      this.error = failure ?? '与主服务的连接已断开，正在重连。';
      if (this.stopped) return;
      const delay = Math.min(this.timing.retryMaxMs, this.timing.retryMinMs * 2 ** Math.min(this.attempts++, 16));
      if (wasConnected || this.attempts === 1) this.options.log.warn({ url: config.url, reason: this.error }, '没有连上主服务，稍后重试');
      // 加随机量，主服务重启后各台机器不会同时涌回来。
      this.retryTimer = setTimeout(() => this.connect(), delay * (0.5 + Math.random() / 2));
      this.retryTimer.unref();
    });
  }
}
