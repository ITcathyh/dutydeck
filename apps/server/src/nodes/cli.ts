import { randomBytes } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { hostname } from 'node:os';
import { ZodError } from 'zod';
import { nodeCapabilities, nodeDispatchInputSchema, nodeDispatchStates, RuntimeError, type NodeCapability, type NodeDispatch, type NodeLinkStatus, type NodeSummary } from '@dutydeck/shared';
import { readConfigValue } from '../auth/access-token.js';
import { executeLocalRuntimeRequest, type LocalRuntimeRequestDependencies } from '../cli/local-runtime-request.js';
import { assertNodeLinkWritable, assertTransportAllowed, databaseIdentity, isLoopbackUrl, mainEndpoint, nodeLinkFile, readNodeLink, resolveAllowedDirectories, writeNodeLink } from './link-file.js';
import { createKeyPair, INSTALLATION_KEY, joinResponseSchema, NODE_JOIN_PATH, nodeProtocol, parseJoinCode, publicKeyFingerprint } from './protocol.js';

export class NodeCliError extends Error {
  constructor(public readonly code: string, message: string) { super(message); this.name = 'NodeCliError'; }
}
const argument = (message: string): never => { throw new NodeCliError('NODE_ARGUMENT_INVALID', message); };

export type NodeManageAction = 'invite' | 'list' | 'rename' | 'revoke' | 'dispatch' | 'cancel';
export interface NodeCliInput {
  url?: string; database?: string;
  name?: string; agent?: string; cwd?: string; prompt?: string; permissionMode?: string; workspace?: string; model?: string; waitOnline?: boolean; key?: string;
  allowDir?: string[]; allow?: string; insecureHttp?: boolean;
}

const localRequest = <T>(input: NodeCliInput, dependencies: LocalRuntimeRequestDependencies, method: string, endpoint: string, body?: unknown) => executeLocalRuntimeRequest({
  url: input.url, database: input.database, method, endpoint, body,
  errorSpec: { databaseRequired: 'NODE_DATABASE_REQUIRED', daemonUnavailable: 'NODE_DAEMON_UNAVAILABLE', localRuntimeRequired: 'NODE_LOCAL_RUNTIME_REQUIRED', requestFailed: 'NODE_REQUEST_FAILED',
    requestFailedMessage: (status, message) => message ?? `Request failed with HTTP ${status}` },
  createError: (code, message) => new NodeCliError(code, message)
}, dependencies) as Promise<T>;

/** 脚本里变量没取到值时会传空字符串，不能当成没写而落到默认实例上。 */
function assertNamedTarget(input: NodeCliInput) {
  for (const name of ['url', 'database'] as const) if (input[name] !== undefined && !input[name].trim()) argument(`--${name} 是空的，没有做任何改动。请写明目标，或去掉这个选项。`);
}

/** 用 --url 指名实例时，改本机凭据前先核实那个服务用的就是这个数据库；否则会改到同一台机器上的另一个实例。 */
async function assertSameInstance(input: NodeCliInput, database: string, dependencies: LocalRuntimeRequestDependencies = {}) {
  assertNamedTarget(input);
  if (input.url === undefined) return;
  const unverified = (reason: string) => new NodeCliError('NODE_INSTANCE_UNVERIFIED', `没有做任何改动：${reason}请核对 --url 和 --database；只想改这个数据库时可以去掉 --url。`);
  let same: boolean;
  try {
    const { databaseIdentity: served } = await localRequest<{ databaseIdentity?: string }>({ url: input.url, database: input.database === undefined ? undefined : database }, dependencies, 'GET', '/api/nodes');
    const installationId = readConfigValue(database, INSTALLATION_KEY);
    same = Boolean(served && installationId) && served === databaseIdentity(database, installationId!);
  } catch (error) {
    if (error instanceof NodeCliError && ['NODE_DATABASE_REQUIRED', 'NODE_LOCAL_RUNTIME_REQUIRED'].includes(error.code)) throw error;
    throw unverified(`无法核实 ${input.url} 上的服务用的是不是这个数据库（${error instanceof Error ? error.message : String(error)}）。`);
  }
  if (!same) throw unverified(`${input.url} 上的服务用的不是这个数据库，或它的版本不支持核对。`);
}

/** 在主服务所在机器上运行：签发口令、查看、改名、移除、派活。 */
export async function runNodeManage(action: NodeManageAction, args: string[], input: NodeCliInput, dependencies: LocalRuntimeRequestDependencies = {}): Promise<object> {
  assertNamedTarget(input);
  const request = <T>(method: string, endpoint: string, body?: unknown) => localRequest<T>(input, dependencies, method, endpoint, body);
  const path = `/api/nodes/${encodeURIComponent(args[0] ?? '')}`;
  switch (action) {
    case 'invite': {
      const created = await request<{ code: string; expiresAt: string }>('POST', '/api/nodes/join-codes', input.name ? { name: input.name } : {});
      return { ...created, next: '在要接入的机器上运行 dutydeck node join <主服务的 https 地址> --allow-dir <目录> [--allow tasks]，按提示粘贴 code。口令 10 分钟内有效，只能用一次。' };
    }
    case 'list': {
      const { nodes, dispatches } = await request<{ nodes: NodeSummary[]; dispatches: NodeDispatch[] }>('GET', '/api/nodes');
      return { nodes, dispatches };
    }
    case 'rename': return { node: await request<NodeSummary>('PATCH', path, { name: args[1] }) };
    case 'revoke': return request('DELETE', path);
    case 'cancel': return { dispatch: await request<NodeDispatch>('DELETE', `/api/nodes/dispatches/${encodeURIComponent(args[0] ?? '')}`) };
    case 'dispatch': {
      const body = { id: input.key ?? randomBytes(16).toString('hex'), agentId: input.agent, prompt: input.prompt, cwd: input.cwd, permissionMode: input.permissionMode, workspaceMode: input.workspace, model: input.model };
      try { nodeDispatchInputSchema.parse(body); }
      catch (error) { if (error instanceof ZodError) argument(error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')); throw error; }
      try {
        const dispatch = await request<NodeDispatch | null>('POST', `${path}/dispatches`, { ...body, waitForNode: input.waitOnline === true });
        if (dispatch?.id !== body.id || !nodeDispatchStates.includes(dispatch.state)) throw new Error('Incomplete dispatch receipt');
        return { dispatch };
      } catch (error) {
        // 请求可能已经被主服务收下，包括只收到半截回执：带上编号，重试时不会执行两次。
        if (error instanceof NodeCliError && error.code !== 'NODE_REQUEST_FAILED') throw error;
        throw new NodeCliError('NODE_DISPATCH_UNCONFIRMED', `没有收到主服务的完整回应，任务可能已经派出。先用 dutydeck node list 查看；重试时加 --key ${body.id}，不会重复执行。`);
      }
    }
  }
}

function capabilities(value: string | undefined): NodeCapability[] {
  const names = (value ?? '').split(',').map(item => item.trim()).filter(Boolean);
  const unknown = names.filter(name => !(nodeCapabilities as readonly string[]).includes(name));
  if (unknown.length) argument(`不认识的能力：${unknown.join('、')}。可选：${nodeCapabilities.join('、')}`);
  if (names.includes('approvals') && !names.includes('tasks')) argument('approvals 要和 tasks 一起开放');
  return nodeCapabilities.filter(name => names.includes(name));
}
async function directories(input: string[]) {
  try { return await resolveAllowedDirectories(input); }
  catch (error) { if (error instanceof RuntimeError) throw new NodeCliError(error.code, error.message); throw error; }
}

/** 在要接入的机器上运行：用口令换取本机凭据，写到数据库旁边的凭据文件（权限 0600）。 */
export async function runNodeJoin(url: string, input: NodeCliInput, context: { database: string; readCode(): Promise<string>; fetcher?: typeof fetch; runtime?: LocalRuntimeRequestDependencies }): Promise<object> {
  await assertSameInstance(input, context.database, context.runtime);
  const file = nodeLinkFile(context.database);
  if (existsSync(file)) throw new NodeCliError('NODE_ALREADY_JOINED', '这台机器已经接入一个主服务。先运行 dutydeck node leave，再重新接入。');
  if (!input.allowDir?.length) argument('用 --allow-dir 指定主服务可以使用的目录，可以写多次');
  const allowed = await directories(input.allowDir!);
  const allow = capabilities(input.allow);
  let base: URL;
  try { base = new URL(url); } catch { return argument('主服务地址不是有效的 URL'); }
  try { assertTransportAllowed(base, input.insecureHttp === true); }
  catch (error) { throw new NodeCliError((error as RuntimeError).code, (error as RuntimeError).message); }
  try { assertNodeLinkWritable(file); }
  catch (error) { throw new NodeCliError('NODE_CREDENTIAL_UNWRITABLE', `凭据写不到 ${file}，加入口令还没有使用。请检查目录是否存在、能不能写，或数据库文件名是否太长。原因：${error instanceof Error ? error.message : String(error)}`); }
  const code = parseJoinCode(await context.readCode());
  if (!code) throw new NodeCliError('NODE_JOIN_CODE_INVALID', '加入口令的格式不对，请完整复制主服务给出的 code。');
  const keys = createKeyPair();
  let response: Response;
  try {
    response = await (context.fetcher ?? fetch)(mainEndpoint(base.href, NODE_JOIN_PATH), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000), headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: code.secret, publicKey: keys.publicKey, name: input.name ?? hostname(), protocol: nodeProtocol })
    });
  } catch (error) { throw new NodeCliError('NODE_MAIN_UNREACHABLE', `连不上主服务 ${base.origin}：${error instanceof Error && error.cause instanceof Error ? error.cause.message : String(error)}`); }
  const result = await response.json().catch(() => undefined) as { error?: { code?: string; message?: string } } | undefined;
  if (!response.ok) throw new NodeCliError(result?.error?.code ?? 'NODE_JOIN_FAILED', result?.error?.message ?? `主服务返回 HTTP ${response.status}，请确认地址指向 Dutydeck 且版本支持接入机器。`);
  const joined = joinResponseSchema.safeParse(result);
  if (!joined.success || publicKeyFingerprint(joined.data.publicKey) !== code.fingerprint) throw new NodeCliError('NODE_MAIN_IDENTITY_MISMATCH', '回应的服务不是签发这个口令的主服务，没有保存任何凭据。请检查地址是否正确。');
  const { nodeId, name, publicKey } = joined.data;
  writeNodeLink(file, { version: 1, url: base.href, nodeId, name, privateKey: keys.privateKey, mainPublicKey: publicKey, allowInsecure: input.insecureHttp === true, directories: allowed, allow });
  return { nodeId, name, url: base.href, directories: allowed, allow, file,
    ...(base.protocol === 'http:' && !isLoopbackUrl(base) ? { warning: '正在用明文 http 连接：同一网络里能看到流量的人可以读到任务内容。' } : {}),
    next: '本机的 Dutydeck 服务会在几秒内自动连上；没有运行时先执行 dutydeck start。用 dutydeck node status 查看连接状态。' };
}

/** 只改本机放行的范围；没写的选项保持原值。 */
export async function runNodePermissions(input: NodeCliInput, database: string, dependencies?: LocalRuntimeRequestDependencies): Promise<object> {
  await assertSameInstance(input, database, dependencies);
  const file = nodeLinkFile(database);
  const config = readNodeLink(file);
  if (!config) throw new NodeCliError('NODE_NOT_JOINED', '这台机器还没有接入主服务。');
  const next = { ...config, ...(input.allowDir?.length ? { directories: await directories(input.allowDir) } : {}), ...(input.allow === undefined ? {} : { allow: capabilities(input.allow) }) };
  if (input.allowDir?.length || input.allow !== undefined) writeNodeLink(file, next);
  return { directories: next.directories, allow: next.allow };
}

export async function runNodeLeave(input: NodeCliInput, database: string, dependencies?: LocalRuntimeRequestDependencies): Promise<object> {
  await assertSameInstance(input, database, dependencies);
  const file = nodeLinkFile(database);
  if (!existsSync(file)) throw new NodeCliError('NODE_NOT_JOINED', '这台机器还没有接入主服务。');
  rmSync(file);
  return { left: true, next: '本机的连接会在几秒内断开。请在主服务上再执行 dutydeck node revoke，删除这台机器的记录。' };
}

export async function runNodeStatus(input: NodeCliInput, database: string, dependencies: LocalRuntimeRequestDependencies = {}): Promise<object> {
  assertNamedTarget(input);
  const config = readNodeLink(nodeLinkFile(database));
  if (!config) return { joined: false };
  const saved = { joined: true, url: config.url, nodeId: config.nodeId, name: config.name, directories: config.directories, allow: config.allow };
  try {
    const { link } = await localRequest<{ link: NodeLinkStatus }>({ ...input, database: input.database === undefined ? undefined : database }, dependencies, 'GET', '/api/nodes');
    return { ...saved, state: link.state ?? 'connecting', ...(link.error ? { error: link.error } : {}) };
  } catch { return { ...saved, state: 'service-unavailable', error: '本机的 Dutydeck 服务没有运行或没有响应，暂时连不上主服务。' }; }
}
