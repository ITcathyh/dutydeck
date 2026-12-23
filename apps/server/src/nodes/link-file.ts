import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, fstatSync, fsyncSync, constants, lstatSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { RuntimeError } from '@dutydeck/shared';
import { isPathInside } from '../prompt/skill-catalog.js';
import { nodeCapabilitySchema, nodeIdSchema, privateKeySchema, publicKeySchema } from './protocol.js';

export const nodeLinkConfigSchema = z.object({
  version: z.literal(1), url: z.string().url(), nodeId: nodeIdSchema, name: z.string(),
  privateKey: privateKeySchema, mainPublicKey: publicKeySchema, allowInsecure: z.boolean(),
  /** 真实路径；主服务只能看到、只能使用这些目录里的会话。 */
  directories: z.array(z.string().refine(isAbsolute)).min(1).max(64),
  allow: z.array(nodeCapabilitySchema)
}).strict();
export type NodeLinkConfig = z.infer<typeof nodeLinkConfigSchema>;
export type NodeLinkPolicy = Pick<NodeLinkConfig, 'directories' | 'allow'>;

/** 接入凭据放在数据库旁边的单独文件里，不进数据库，数据库备份不会带走它。文件名带上数据库名，同一目录里的几个实例互不影响。 */
export const nodeLinkFile = (databaseUrl: string) => `${databaseFile(resolve(databaseUrl))}.node-link.json`;
/** 首次启动前就接入时数据库还不存在：先按链接指向的位置算，建好之后得到的仍是同一个路径。 */
function databaseFile(path: string): string {
  const existing = <T>(read: () => T, absent: string[]) => { try { return read(); } catch (error) { if (absent.includes((error as NodeJS.ErrnoException).code!)) return undefined; throw error; } };
  const real = existing(() => realpathSync(path), ['ENOENT']);
  if (real) return real;
  const parent = existing(() => realpathSync(dirname(path)), ['ENOENT']) ?? dirname(path);
  const target = existing(() => readlinkSync(path), ['ENOENT', 'EINVAL']);
  return target === undefined ? join(parent, basename(path)) : databaseFile(resolve(parent, target));
}
/** 服务和命令行各自算出，相同才说明用的是同一个数据库文件：安装编号区分不同的库，文件编号区分同一个库的副本。 */
export function databaseIdentity(database: string, installationId: string) {
  const { dev, ino } = statSync(database, { bigint: true });
  return createHash('sha256').update(JSON.stringify([installationId, String(dev), String(ino)])).digest('hex');
}

export function readNodeLink(file: string): NodeLinkConfig | undefined {
  let descriptor: number;
  try { descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error(`接入凭据文件的权限过宽，请先执行 chmod 600 ${file}`);
    return nodeLinkConfigSchema.parse(JSON.parse(readFileSync(descriptor, 'utf8')));
  } finally { closeSync(descriptor); }
}

/** 名字长度固定：数据库文件名较长时，临时文件不能比凭据文件更早碰到系统的长度上限。 */
const temporaryFile = (file: string) => join(dirname(file), `.node-link-${randomBytes(6).toString('hex')}.tmp`);
/** 口令只能用一次，兑换之前先确认凭据写得进去。 */
export function assertNodeLinkWritable(file: string) {
  // 文件名太长时这里就会报错；还没有这个文件是正常的。
  lstatSync(file, { throwIfNoEntry: false });
  const temporary = temporaryFile(file);
  closeSync(openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600));
  rmSync(temporary);
}

export function writeNodeLink(file: string, config: NodeLinkConfig) {
  const temporary = temporaryFile(file);
  const descriptor = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    try { writeFileSync(descriptor, `${JSON.stringify(nodeLinkConfigSchema.parse(config), null, 2)}\n`); fsyncSync(descriptor); }
    finally { closeSync(descriptor); }
    chmodSync(temporary, 0o600);
    renameSync(temporary, file);
  } catch (error) { rmSync(temporary, { force: true }); throw error; }
}

export async function resolveAllowedDirectories(input: string[]): Promise<string[]> {
  const directories = await Promise.all(input.map(async directory => {
    const path = await realpath(resolve(directory)).catch(() => undefined);
    if (!path || !(await stat(path)).isDirectory()) throw new RuntimeError('NODE_DIRECTORY_INVALID', `目录不存在：${directory}`, 400);
    return path;
  }));
  return [...new Set(directories)];
}

/** 路径还不存在（会话目录已删）时，沿最近的现存上级解析链接，再接上剩余部分。 */
async function resolveLinks(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) {
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path) throw error;
    return join(await resolveLinks(parent), basename(path));
  }
}
/** 按真实路径判断，符号链接指到白名单外的不算在内。返回真实路径；不在白名单内返回 undefined。 */
export async function allowedPath(path: string, policy: Pick<NodeLinkPolicy, 'directories'>): Promise<string | undefined> {
  if (!isAbsolute(path) || path.includes('\0')) return undefined;
  const real = await resolveLinks(resolve(path)).catch(() => undefined);
  return real !== undefined && policy.directories.some(root => isPathInside(real, root)) ? real : undefined;
}

export function isLoopbackUrl(url: URL) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // 127.example.com 是普通域名，只有 127.0.0.0/8 的 IP 才是本机。
  return host === 'localhost' || host === '::1' || isIPv4(host) && host.startsWith('127.');
}
/** 非本机地址必须走 https；只有显式打开开关才允许明文。 */
export function assertTransportAllowed(url: URL, allowInsecure: boolean) {
  if (url.username || url.password || url.search || url.hash) throw new RuntimeError('NODE_URL_INVALID', '主服务地址不能带用户名、密码、查询参数或 # 片段。', 400);
  if (url.protocol === 'https:') return;
  if (url.protocol !== 'http:') throw new RuntimeError('NODE_URL_INVALID', '主服务地址必须以 https:// 开头。', 400);
  if (allowInsecure || isLoopbackUrl(url)) return;
  throw new RuntimeError('NODE_INSECURE_URL', '主服务不在本机，地址必须用 https://：明文连接会让同网络的人看到任务内容。确认网络可信时可以加 --insecure-http。', 400);
}
/** 主服务可能挂在反向代理的子路径下，保留地址里的路径前缀。 */
export const mainEndpoint = (base: string, path: string) => new URL(path.slice(1), base.endsWith('/') ? base : `${base}/`);
