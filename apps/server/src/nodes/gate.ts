import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { hostname } from 'node:os';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { z, ZodError } from 'zod';
import { nodeCapabilityLabels, permissionModes, RuntimeError, workspaceModes, type ConfigRepository, type InboxResponse, type NodeAgent, type NodeCapability, type NodeInfo, type PublicAgent, type RunSummary, type Session, type TaskStatus } from '@dutydeck/shared';
import { runSafeGit, safeGitEnvironment } from '@dutydeck/shared/safe-git';
import { rejectUpgrade } from '../terminal/terminal-ws.js';
import { listDirectories } from '../workspace/system-routes.js';
import { allowedPath, type NodeLinkPolicy } from './link-file.js';
import { DispatchRefused, NodeDispatchLedger } from './node-dispatches.js';
import { dispatchRequestSchema, NODE_DISPATCH_PATH, NODE_SYNC_PATH, syncRequestSchema } from './protocol.js';

const BODY_MAX_BYTES = 1024 * 1024;
/** 本机服务正在停止或还没就绪：什么都没执行，稍后用同一编号重试。 */
const TRANSIENT_CODES = new Set(['RUNTIME_SHUTTING_DOWN', 'RUNTIME_NOT_INITIALIZED']);

/**
 * 主服务能碰到的全部接口。没有列在这里的一律拒绝，包括设置、密钥、机器人、部署、定时计划和分享链接。
 * 第一个捕获组是会话编号；编号只接受普通字符，带百分号编码或 .. 的路径不会匹配。
 */
const segment = '[A-Za-z0-9_.:~-]+';
const session = '/api/sessions/([A-Za-z0-9_-]+)';
const routes: Array<{ methods: string[]; path: RegExp; needs?: NodeCapability; /** 让 Agent 继续干活的操作；完全信任的会话不会再逐项确认，另外要求 approvals。 */ drives?: true }> = [
  { methods: ['GET'], path: new RegExp(`^${session}(?:/(?:capabilities|workspace|workspace/cleanup|verifications|history|history/turns|events|tasks|stream|task-authorizations|usage|unknown-tasks|recovery|plan|diffs|automation|artifact-snapshots|artifact-snapshots/${segment}/(?:preview|download)|waiting/${segment}|tasks/${segment}/diff|tasks/${segment}/diff/file))?$`) },
  { methods: ['GET'], path: /^\/api\/relay\/sessions\/([A-Za-z0-9_-]+)\/asks$/ },
  { methods: ['POST'], path: new RegExp(`^${session}/(?:interrupt|pause|stop|archive|artifact-snapshots)$`), needs: 'tasks' },
  { methods: ['DELETE'], path: new RegExp(`^${session}/queue/${segment}$`), needs: 'tasks' },
  { methods: ['PATCH'], path: new RegExp(`^${session}/name$`), needs: 'tasks' },
  { methods: ['POST'], path: new RegExp(`^${session}/(?:send|plan|plan/${segment}|resume|restart|queue/${segment}/(?:steer|inject)|tasks/${segment}/diff/comments|unknown-tasks/${segment})$`), needs: 'tasks', drives: true },
  { methods: ['PATCH'], path: new RegExp(`^${session}/config$`), needs: 'tasks', drives: true },
  { methods: ['POST'], path: new RegExp(`^/api/relay/sessions/([A-Za-z0-9_-]+)/asks/${segment}/answer$`), needs: 'tasks', drives: true },
  { methods: ['POST'], path: new RegExp(`^${session}/(?:permissions/${segment}|workspace/cleanup)$`), needs: 'approvals' },
  { methods: ['POST'], path: new RegExp(`^${session}/verifications$`), needs: 'terminal' }
];
const globalReads = new RegExp(`^/api/agents(?:/${segment}/models)?$`);
const terminalPath = /^\/api\/terminal\/([A-Za-z0-9_-]+)$/;

const FORWARDED_REQUEST_HEADERS = ['accept', 'accept-encoding', 'content-type', 'content-length', 'if-none-match', 'last-event-id', 'range', 'x-dutydeck-operation-id'];
const FORWARDED_UPGRADE_HEADERS = ['connection', 'upgrade', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol'];
const DROPPED_RESPONSE_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'set-cookie']);

const sessionInputSchema = z.object({
  agentId: z.string().min(1).max(200), cwd: z.string().max(4096).optional(), model: z.string().max(200).optional(), codexProfile: z.string().max(200).optional(),
  reasoningEffort: z.string().max(200).optional(), permissionMode: z.enum(permissionModes).optional(), workspaceMode: z.enum(workspaceModes).optional(), fallbackToShared: z.boolean().optional()
}).strict();
type SessionInput = z.infer<typeof sessionInputSchema>;

export interface NodeGateOptions {
  policy(): NodeLinkPolicy;
  /** 当前接入的身份：每次接入主服务都不同，派活账本按它分开。 */
  linkId(): string;
  version: string;
  config: ConfigRepository;
  /** 本机服务的回环地址与访问凭据；凭据只在本机这一跳使用，不发给主服务。 */
  localUrl(): string;
  localToken(): Promise<string | null>;
  sessions: { getSession(id: string): Promise<Session | undefined>; listSessions(): Promise<Session[]> };
}

const notAllowed = () => new RuntimeError('NODE_NOT_ALLOWED', '这台机器没有向主服务开放这项内容。需要时请直接在那台机器上操作。', 403);
const capabilityRequired = (capability: NodeCapability) => new RuntimeError('NODE_CAPABILITY_REQUIRED',
  `这台机器没有允许主服务${nodeCapabilityLabels[capability]}。需要时请在那台机器上运行 dutydeck node permissions 开放 ${capability}。`, 403);

/** 派活时写明的独立工作目录建不出来就不执行，不改用原目录。建会话之前先查：准备失败的会话会挡住同一仓库后面的任务。 */
async function requireWorktreeSource(cwd: string) {
  const git = async (...args: string[]) => (await runSafeGit(['-C', cwd], args, { env: safeGitEnvironment(process.env), timeout: 15_000 })).stdout.trim();
  try { await git('rev-parse', '--verify', 'HEAD^{commit}'); }
  catch { throw new RuntimeError('NODE_WORKTREE_UNAVAILABLE', `任务没有执行：「${cwd}」建不出独立工作目录（worktree），它不是 Git 仓库，或还没有任何提交。需要直接使用这个目录时，去掉 worktree 再派活。`, 422); }
  // 新的工作目录只有提交过的内容，所选子目录也要在那个提交里。
  if (await git('cat-file', '-t', 'HEAD:./').catch(() => undefined) !== 'tree') throw new RuntimeError('NODE_WORKTREE_UNAVAILABLE', `任务没有执行：「${cwd}」还没有提交到 Git，独立工作目录（worktree）里不会有它。请先提交，或去掉 worktree 直接使用这个目录。`, 422);
}

/**
 * 远端机器的门。主服务发来的每个请求都先在这里按本机设置检查，再由本机重新发给自己的服务；
 * 主服务即使被攻破，也只能做这里放行的事。
 */
export class NodeGate {
  readonly server: Server;
  private readonly ledger: NodeDispatchLedger;

  constructor(private readonly options: NodeGateOptions) {
    this.ledger = new NodeDispatchLedger(options.config, {
      createSession: async input => {
        const { id, workspaceMode } = await this.refusable(async () => {
          const checked = await this.checkedSessionInput({ agentId: input.agentId, cwd: input.cwd, permissionMode: input.permissionMode, model: input.model, workspaceMode: input.workspaceMode });
          if (checked.workspaceMode === 'worktree') await requireWorktreeSource(checked.cwd!);
          return this.local<Session>('POST', '/api/sessions', checked);
        });
        return { id, workspaceMode };
      },
      send: async (sessionId, prompt, idempotencyKey) => (await this.refusable(() => this.local<{ task: { id: string } }>('POST', `/api/sessions/${sessionId}/send`, { prompt, mode: 'queue', idempotencyKey }))).task.id,
      // 会话已被本机清理时只是查不到状态，不能让整次同步失败。
      taskStatus: async (sessionId, taskId) => (await this.local<Array<{ id: string; status: TaskStatus }>>('GET', `/api/sessions/${sessionId}/tasks`).catch(error => { if (error instanceof RuntimeError && !TRANSIENT_CODES.has(error.code)) return []; throw error; }))
        .find(task => task.id === taskId)?.status
    }, () => options.linkId());
    this.server = createServer({ maxHeaderSize: 16 * 1024 }, (request, response) => {
      this.handle(request, response).catch(error => {
        if (response.headersSent) { response.destroy(); return; }
        const known = error instanceof ZodError ? new RuntimeError('INVALID_INPUT', error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; '), 400)
          : error instanceof RuntimeError ? error : new RuntimeError('NODE_LOCAL_UNAVAILABLE', '这台机器上的 Dutydeck 服务暂时没有响应，请稍后再试。', 503);
        this.reply(response, known.statusCode, { error: { code: known.code, message: known.message } });
      });
    });
    this.server.on('upgrade', (request, socket, head) => { this.upgrade(request, socket, head).catch(() => socket.destroy()); });
    this.server.on('clientError', (_error, socket) => socket.destroy());
  }

  accept(stream: Duplex) { this.server.emit('connection', stream); }

  private allows(capability: NodeCapability) { return this.options.policy().allow.includes(capability); }
  private require(capability: NodeCapability) { if (!this.allows(capability)) throw capabilityRequired(capability); }

  private async visible(item: Session): Promise<boolean> {
    // 记忆整理等后台会话不属于用户任务；受管 worktree 按它的来源目录判断。
    return item.source !== 'lark-memory' && await allowedPath(item.workspaceSourceCwd ?? item.cwd, this.options.policy()) !== undefined;
  }
  private async requireSession(id: string): Promise<Session> {
    const found = await this.options.sessions.getSession(id);
    // 白名单外的会话与不存在的会话回答相同，不透露它存在。
    if (!found || !await this.visible(found)) throw new RuntimeError('SESSION_NOT_FOUND', '没有这个会话，或它不在这台机器允许主服务访问的目录里。', 404);
    return found;
  }

  private parseTarget(request: IncomingMessage): URL {
    const raw = request.url ?? '';
    if (!raw.startsWith('/') || /[\\\s]/.test(raw)) throw notAllowed();
    const url = new URL(raw, 'http://node.invalid');
    // 检查的路径与转发的路径必须是同一个，不接受会被归一化的写法。分享参数会改变本机的鉴权方式。
    if (url.host !== 'node.invalid' || url.pathname !== raw.split('?')[0] || url.searchParams.has('share')) throw notAllowed();
    return url;
  }

  private async handle(request: IncomingMessage, response: ServerResponse) {
    const url = this.parseTarget(request);
    const { pathname } = url;
    const method = request.method === 'HEAD' ? 'GET' : request.method!;
    if (method === 'POST' && pathname === NODE_SYNC_PATH) { this.reply(response, 200, await this.sync(await this.body(request))); return; }
    if (method === 'POST' && pathname === NODE_DISPATCH_PATH) { this.reply(response, 200, await this.ledger.dispatch(dispatchRequestSchema.parse(await this.body(request)))); return; }
    if (method === 'POST' && pathname === '/api/sessions') {
      const input = await this.checkedSessionInput(sessionInputSchema.parse(await this.body(request)));
      this.reply(response, 200, await this.local('POST', '/api/sessions', input));
      return;
    }
    if (method === 'GET') {
      const list = await this.list(url);
      if (list !== undefined) { this.reply(response, 200, list, request.headers['if-none-match']); return; }
      if (globalReads.test(pathname)) { await this.forward(request, response, url); return; }
    }
    for (const route of routes) {
      const match = route.methods.includes(method) ? route.path.exec(pathname) : null;
      if (!match) continue;
      if (route.needs) this.require(route.needs);
      const target = await this.requireSession(match[1]!);
      if (route.drives && target.permissionMode === 'full-trust') this.require('approvals');
      await this.forward(request, response, url);
      return;
    }
    throw notAllowed();
  }

  /** 汇总类接口由本机读完整结果，再去掉白名单外的会话。 */
  private async list({ pathname, searchParams }: URL): Promise<unknown> {
    const visibleIds = async () => {
      const checked = await Promise.all((await this.options.sessions.listSessions()).map(async item => await this.visible(item) ? item.id : undefined));
      return new Set(checked);
    };
    switch (pathname) {
      case '/api/sessions': {
        const [items, ids] = await Promise.all([this.local<Array<Session & { matter?: unknown }>>('GET', pathname), visibleIds()]);
        // 事项标题可能来自白名单外的来源会话。
        return items.filter(item => ids.has(item.id)).map(({ matter: _matter, ...item }) => item);
      }
      case '/api/sessions/summaries': {
        const [items, ids] = await Promise.all([this.local<RunSummary[]>('GET', pathname), visibleIds()]);
        return items.filter(item => ids.has(item.sessionId));
      }
      case '/api/inbox': {
        const [inbox, ids] = await Promise.all([this.local<InboxResponse>('GET', pathname), visibleIds()]);
        return { ...inbox, items: inbox.items.filter(item => ids.has(item.sessionId)) };
      }
      case '/api/system/capabilities': return { platform: process.platform, directoryPicker: false, filePicker: false };
      case '/api/system/directories': {
        const { directories } = this.options.policy();
        const path = searchParams.get('path');
        if (path !== null && await allowedPath(path, { directories }) === undefined) throw new RuntimeError('DIRECTORY_OUTSIDE_ROOTS', `这台机器只允许主服务使用这些目录：${directories.join('、')}`, 403);
        try { return await listDirectories(path ?? undefined, directories); }
        catch (error) { if (error instanceof RuntimeError) throw error; throw new RuntimeError('DIRECTORY_NOT_FOUND', '目录不存在或无法读取，请检查路径。', 404); }
      }
      default: return undefined;
    }
  }

  private async checkedSessionInput(input: SessionInput): Promise<SessionInput> {
    this.require('tasks');
    const { directories } = this.options.policy();
    // 不用 Agent 自己的默认目录：它可能在白名单外。
    const cwd = await allowedPath(input.cwd ?? directories[0]!, { directories });
    if (!cwd) throw new RuntimeError('NODE_DIRECTORY_NOT_ALLOWED', `这台机器只允许主服务在这些目录里工作：${directories.join('、')}`, 403);
    if (!(await stat(cwd).catch(() => undefined))?.isDirectory()) throw new RuntimeError('NODE_DIRECTORY_NOT_FOUND', `这台机器上没有这个目录：${input.cwd}`, 400);
    const agent = (await this.local<PublicAgent[]>('GET', '/api/agents')).find(item => item.id === input.agentId);
    if (!agent) throw new RuntimeError('AGENT_NOT_FOUND', `这台机器上没有 Agent「${input.agentId}」。`, 404);
    if ((input.permissionMode ?? agent.permissionMode) === 'full-trust') this.require('approvals');
    return { ...input, cwd };
  }

  private async sync(body: unknown) {
    const { dispatches } = syncRequestSchema.parse(body);
    const { directories, allow } = this.options.policy();
    const agents = (await this.local<PublicAgent[]>('GET', '/api/agents')).slice(0, 200)
      .map(({ id, name, protocol, permissionMode }): NodeAgent => ({ id, name: name.slice(0, 200), protocol, permissionMode }));
    const info: NodeInfo = { version: this.options.version, hostname: hostname(), directories, allow, agents };
    return { info, dispatches: await this.ledger.outcomes(dispatches) };
  }

  private async body(request: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > BODY_MAX_BYTES) throw new RuntimeError('REQUEST_TOO_LARGE', '请求内容超过 1 MB。', 413);
      chunks.push(chunk);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString()); }
    catch { throw new RuntimeError('INVALID_INPUT', '请求内容不是有效的 JSON。', 400); }
  }

  private reply(response: ServerResponse, status: number, value: unknown, ifNoneMatch?: string) {
    const body = JSON.stringify(value);
    const etag = `"${createHash('sha256').update(body).digest('base64url')}"`;
    if (status === 200 && ifNoneMatch === etag) { response.writeHead(304, { etag }).end(); return; }
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'private, no-cache', ...(status === 200 ? { etag } : {}) });
    response.end(body);
  }

  private async headers(source: IncomingHttpHeaders, names: string[]) {
    const token = await this.options.localToken();
    return { ...Object.fromEntries(names.flatMap(name => source[name] === undefined ? [] : [[name, source[name]]])), ...(token ? { authorization: `Bearer ${token}` } : {}) };
  }

  /** 本机自己发起的请求，读完整 JSON。 */
  private async local<T>(method: string, path: string, body?: unknown): Promise<T> {
    const token = await this.options.localToken();
    const response = await fetch(new URL(path, this.options.localUrl()), {
      method, redirect: 'error', headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const result = await response.json() as T & { error?: { code?: string; message?: string } };
    if (!response.ok) throw new RuntimeError(result.error?.code ?? 'NODE_LOCAL_REQUEST_FAILED', result.error?.message ?? `HTTP ${response.status}`, response.status);
    return result;
  }
  private async refusable<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (error) { throw error instanceof RuntimeError && !TRANSIENT_CODES.has(error.code) ? new DispatchRefused(error.message) : error; }
  }

  private async forward(request: IncomingMessage, response: ServerResponse, url: URL) {
    const headers = await this.headers(request.headers, FORWARDED_REQUEST_HEADERS);
    await new Promise<void>((resolve, reject) => {
      const upstream = httpRequest(new URL(url.pathname + url.search, this.options.localUrl()), { method: request.method, headers });
      response.once('close', () => { upstream.destroy(); resolve(); });
      request.once('error', () => upstream.destroy());
      upstream.on('error', error => { if (response.headersSent) response.destroy(); reject(error); });
      upstream.on('response', incoming => {
        response.writeHead(incoming.statusCode!, Object.fromEntries(Object.entries(incoming.headers).filter(([name]) => !DROPPED_RESPONSE_HEADERS.has(name))));
        incoming.once('error', () => response.destroy()).pipe(response);
      });
      request.pipe(upstream);
    });
  }

  private async upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on('error', () => {});
    let pathname: string;
    try {
      pathname = this.parseTarget(request).pathname;
      const match = terminalPath.exec(pathname);
      if (!match) throw notAllowed();
      this.require('terminal');
      await this.requireSession(match[1]!);
    } catch { rejectUpgrade(socket as Socket, 403, 'Forbidden', 'this machine does not allow terminal access'); return; }
    const upstream = httpRequest(new URL(pathname, this.options.localUrl()), { headers: await this.headers(request.headers, FORWARDED_UPGRADE_HEADERS) });
    socket.once('close', () => upstream.destroy());
    if (socket.destroyed) { upstream.destroy(); return; }
    upstream.on('error', () => socket.destroy());
    upstream.on('response', response => { response.resume(); rejectUpgrade(socket as Socket, response.statusCode!, response.statusMessage!, 'terminal is not available'); });
    upstream.on('upgrade', (response, local, localHead) => {
      const close = () => { local.destroy(); socket.destroy(); };
      local.on('error', close).once('close', close);
      socket.once('close', close);
      const lines = ['upgrade', 'connection', 'sec-websocket-accept', 'sec-websocket-extensions', 'sec-websocket-protocol']
        .flatMap(name => response.headers[name] === undefined ? [] : [`${name}: ${String(response.headers[name])}\r\n`]).join('');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines}\r\n`);
      if (localHead.length) socket.write(localHead);
      if (head.length) local.write(head);
      local.pipe(socket).pipe(local);
    });
    upstream.end();
  }
}
