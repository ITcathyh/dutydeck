import { Duplex } from 'node:stream';
import type { RawData, WebSocket } from 'ws';

/**
 * 在一条 WebSocket 上复用多条双向字节流，每条流里跑普通的 HTTP/1.1。
 *
 * 帧是二进制消息：1 字节类型 + 4 字节流编号 + 内容。只有主服务一侧能开新流。
 * 每条流每个方向各有一个接收窗口，对方读多少才补多少额度，所以一条没人读的流最多占用一个窗口的内存，
 * 也不会挡住其他流；对方超出窗口、发来不认识的帧，都按协议错误断开整条连接。
 */
const OPEN = 1, DATA = 2, END = 3, RESET = 4, WINDOW = 5;
const HEADER_BYTES = 5;
const CHUNK_BYTES = 32 * 1024;
export const tunnelLimits = { windowBytes: 256 * 1024, maxStreams: 64, maxMessageBytes: 64 * 1024 } as const;

function frame(type: number, id: number, payload?: Buffer): Buffer {
  const message = Buffer.allocUnsafe(HEADER_BYTES + (payload?.length ?? 0));
  message.writeUInt8(type, 0);
  message.writeUInt32BE(id, 1);
  payload?.copy(message, HEADER_BYTES);
  return message;
}

class TunnelStream extends Duplex {
  private credit: number = tunnelLimits.windowBytes;
  private creditWaiter?: () => void;
  private readonly inbound: Buffer[] = [];
  private inboundBytes = 0;
  private consumed = 0;
  private inboundEnded = false;
  private remoteGone = false;
  private wanted = false;
  private idle?: { ms: number; timer: NodeJS.Timeout };

  constructor(readonly id: number, private readonly tunnel: Tunnel) {
    super({ highWaterMark: CHUNK_BYTES });
  }

  receive(chunk: Buffer): boolean {
    this.touch();
    this.inboundBytes += chunk.length;
    if (this.inboundEnded || this.inboundBytes + this.consumed > tunnelLimits.windowBytes) return false;
    this.inbound.push(chunk);
    this.flush();
    return true;
  }
  receiveEnd() { this.inboundEnded = true; this.flush(); }
  /**
   * 对方关掉了这条流。已经收到结束标记时，缓冲里的内容仍然完整（HTTP 服务端发完响应就会关流），
   * 继续让上层读完；之后写出的内容没有人收，直接丢弃。
   */
  receiveReset() {
    if (!this.inboundEnded) { this.destroy(Object.assign(new Error('Stream was reset'), { code: 'ECONNRESET' })); return; }
    this.remoteGone = true;
    this.resumeWrite();
  }
  addCredit(bytes: number): boolean {
    this.touch();
    this.credit += bytes;
    if (this.credit > tunnelLimits.windowBytes) return false;
    this.resumeWrite();
    return true;
  }
  private resumeWrite() {
    const resume = this.creditWaiter;
    this.creditWaiter = undefined;
    resume?.();
  }

  private flush() {
    while (this.wanted && this.inbound.length) {
      const chunk = this.inbound.shift()!;
      this.inboundBytes -= chunk.length;
      this.consumed += chunk.length;
      this.wanted = this.push(chunk);
    }
    if (this.wanted && this.inboundEnded && !this.inbound.length) { this.wanted = false; this.push(null); return; }
    if (this.consumed >= tunnelLimits.windowBytes / 2 && !this.inboundEnded) {
      const bytes = Buffer.allocUnsafe(4);
      bytes.writeUInt32BE(this.consumed);
      this.consumed = 0;
      this.tunnel.send(WINDOW, this.id, bytes);
    }
  }

  override _read() { this.wanted = true; this.flush(); }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    const next = (offset: number) => {
      if (this.destroyed) return;
      if (offset >= chunk.length || this.remoteGone) { callback(); return; }
      if (!this.credit) { this.creditWaiter = () => next(offset); return; }
      const part = chunk.subarray(offset, offset + Math.min(CHUNK_BYTES, this.credit));
      this.credit -= part.length;
      this.touch();
      // 等这一段交给系统再发下一段：慢连接上不堆积，多条流也能轮流发送。
      this.tunnel.send(DATA, this.id, part, error => { if (error) callback(error); else next(offset + part.length); });
    };
    next(0);
  }

  override _final(callback: (error?: Error | null) => void) { this.tunnel.send(END, this.id); callback(); }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void) {
    if (this.idle) clearTimeout(this.idle.timer);
    this.creditWaiter = undefined;
    this.inbound.length = 0;
    this.tunnel.release(this.id, !(this.inboundEnded && this.writableFinished));
    callback(error);
  }

  /** node:http 在一次请求结束后用它收尾：发完已写出的内容再关流，语义与 net.Socket 相同。 */
  destroySoon() {
    if (this.writable) this.end();
    if (this.writableFinished) this.destroy();
    else this.once('finish', () => this.destroy());
  }

  /** node:http 用 socket.setTimeout 实现请求超时；语义与 net.Socket 相同：空闲到期只发事件，不关流。 */
  setTimeout(ms: number, callback?: () => void): this {
    if (this.idle) clearTimeout(this.idle.timer);
    this.idle = undefined;
    if (ms > 0 && !this.destroyed) {
      if (callback) this.once('timeout', callback);
      this.idle = { ms, timer: setTimeout(() => this.emit('timeout'), ms) };
    }
    return this;
  }
  private touch() { this.idle?.timer.refresh(); }
}

export class Tunnel {
  private readonly streams = new Map<number, TunnelStream>();
  private lastId = 0;
  private closed = false;

  /** onStream 只在远端机器一侧提供；没有它的一侧收到开流请求即视为协议错误。 */
  constructor(private readonly socket: WebSocket, private readonly onStream?: (stream: Duplex) => void) {
    socket.on('message', (data, binary) => { if (!binary || !this.receive(data)) this.close(); });
    socket.on('error', () => this.close());
    socket.on('close', () => this.close());
  }

  get streamCount() { return this.streams.size; }

  /** 开一条新流；连接已断或并发已满时返回 undefined。 */
  open(): Duplex | undefined {
    if (this.closed || this.streams.size >= tunnelLimits.maxStreams) return undefined;
    const id = ++this.lastId;
    this.send(OPEN, id);
    return this.track(id);
  }

  send(type: number, id: number, payload?: Buffer, callback?: (error?: Error) => void) {
    if (this.closed) { callback?.(new Error('Tunnel is closed')); return; }
    this.socket.send(frame(type, id, payload), callback);
  }

  release(id: number, reset: boolean) {
    if (this.streams.delete(id) && reset) this.send(RESET, id);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.socket.terminate();
    for (const stream of [...this.streams.values()]) stream.destroy(Object.assign(new Error('Tunnel is closed'), { code: 'ECONNRESET' }));
  }

  private track(id: number) {
    const stream = new TunnelStream(id, this);
    // 流的错误由上层 HTTP 处理；没有监听时也不能让断线变成进程级异常。
    stream.on('error', () => {});
    this.streams.set(id, stream);
    return stream;
  }

  private receive(data: RawData): boolean {
    if (this.closed) return true;
    const message = data as Buffer;
    if (message.length < HEADER_BYTES) return false;
    const type = message.readUInt8(0), id = message.readUInt32BE(1), payload = message.subarray(HEADER_BYTES);
    if (type === OPEN) {
      if (!this.onStream || id <= this.lastId) return false;
      this.lastId = id;
      if (this.streams.size >= tunnelLimits.maxStreams) { this.send(RESET, id); return true; }
      this.onStream(this.track(id));
      return true;
    }
    if (type < DATA || type > WINDOW || id > this.lastId) return false;
    const stream = this.streams.get(id);
    if (!stream) return true; // 这一侧已经关掉的流，对方还没收到通知。
    if (type === DATA) return stream.receive(payload);
    if (type === END) stream.receiveEnd();
    else if (type === RESET) { this.streams.delete(id); stream.receiveReset(); }
    else return payload.length === 4 && stream.addCredit(payload.readUInt32BE(0));
    return true;
  }
}
