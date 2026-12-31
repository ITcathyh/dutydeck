import { errorMessage, escapeRegExp } from '@dutydeck/shared';
import { backupSqlite, readerVersions } from '@dutydeck/storage';
import type { ProcessIdentity } from '@dutydeck/storage';
import { checkSqliteDriver, childProcessIdentity, describeSqliteDriverFailure, observeProcess } from '@dutydeck/storage/helpers';
import Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AUTOSTART_LINUX_UNIT, systemdQuote } from '../autostart/autostart.js';
import type { DeployCliOptions, DeployPruneCliOptions } from '../cli-program.js';
import { defaultDaemonDir, pidAlive } from './daemon.js';
import { DRAIN_INTERVAL_MS, drainRuntime, healthCheckUrl, systemdServiceControl, unitRuntime, waitForServiceHealth, type DaemonCommandDeps, type DrainResult, type RuntimeEndpoint, type ServiceControl, type UnitRuntime } from './command.js';
import { writeFileAtomicSync } from '../platform/atomic-file.js';
import { missingRelativeImports } from './import-closure.mjs';

/**
 * `dutydeck deploy`：把一个已构建好的检出目录做成不可变的发布目录，排空后切换 `current` 并重启，
 * 健康检查不过时，停服务并确认数据库 schema 兼容才切回上一版；始终保留当前数据库。
 * unit 的 ExecStart 须运行 `<releases>/current/dist/cli.js`，
 * `--print-unit` 按现有 unit 生成这样一份。
 *
 *   <releases>/<时间>-<sha>/                  dist、public、package.json 与生产依赖
 *   <releases>/current                        指向当前版本的相对符号链接
 *   <releases>/../deployments/<时间>-<sha>/   manifest.json 与重启前的数据库备份
 *
 * 部署失败、抛异常或被 Ctrl-C / kill / ssh 断开打断时，都写 status=failed 的 manifest 并退出排空。
 */

export interface DeployDeps extends DaemonCommandDeps {
  /** 控制目标服务；默认按 unit 走 systemctl。测试与演练换成直接起进程。 */
  service?: ServiceControl;
  /** 健康检查最长等待（毫秒），默认 90 秒。 */
  healthTimeoutMs?: number;
  /** DUTYDECK_DEPLOY_WINDOW 的来源，默认 process.env。 */
  env?: NodeJS.ProcessEnv;
  /** 重启前备份数据库，默认 SQLite 在线备份。 */
  backupDatabase?: (source: string, target: string) => Promise<void>;
  /** 运行中进程的 cwd、命令行、环境变量与已映射文件路径，清理旧发布目录前用来判断还有没有进程在用；默认读 /proc。 */
  processPaths?: () => string[] | undefined;
  /** 目标 PID 实际加载的不可变 release；默认读取 /proc，不能解析 current 来代替运行版本。 */
  processRelease?: (pid: number, releases: string) => string | undefined;
}

export type DeployStatus = 'deployed' | 'staged' | 'rolled_back' | 'rollback_failed' | 'failed' | 'refused' | 'unit';

export interface DeployResult {
  ok: boolean;
  status: DeployStatus;
  commit?: string;
  release?: string;
  previousRelease?: string;
  manifest?: string;
  pid?: number;
  error?: string;
  /** --print-unit：改写后的 unit 文件内容与它原来的路径。 */
  unitFile?: string;
  unitPath?: string;
  /** 部署成功后清理旧发布目录的结果。 */
  pruned?: PruneResult;
  /** 部署成功后清理 deploy 自己写的旧部署记录（含数据库备份）的结果。 */
  prunedRecords?: { removed: string[]; freedBytes: number };
}

export interface PruneResult { removed: string[]; inUse: string[]; freedBytes: number }

const defaultInfo = (message: string) => { process.stderr.write(`${message}\n`); };
const defaultWarn = (message: string) => { process.stderr.write(`警告：${message}\n`); };
const refused = (error: string): DeployResult => ({ ok: false, status: 'refused', error });
const ABORT_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/** 同一真实 releases 根共用锁；连接关闭或进程退出时释放，不能删除持久锁文件。 */
function acquireDeployLock(releases: string): Database.Database | { error: string } {
  mkdirSync(releases, { recursive: true });
  const lock = new Database(join(realpathSync(releases), '.deploy-lock.sqlite'), { timeout: 0 });
  try {
    lock.exec('BEGIN IMMEDIATE');
    return lock;
  } catch (error) {
    lock.close();
    if ((error as { code?: string }).code === 'SQLITE_BUSY') return { error: `发布目录 ${releases} 正在被另一个部署或清理操作使用，请稍后重试。` };
    throw error;
  }
}

// ─── 部署窗口 ────────────────────────────────────────────────────────────────

/** 解析部署窗口，例如 `10:00-11:00,16:00-17:00`；结束早于开始表示跨过零点。格式不对返回 undefined。 */
export function parseDeployWindows(spec: string): Array<{ start: number; end: number }> | undefined {
  const windows: Array<{ start: number; end: number }> = [];
  for (const part of spec.split(',').map(item => item.trim()).filter(Boolean)) {
    const match = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(part);
    if (!match) return undefined;
    const [startHour, startMinute, endHour, endMinute] = match.slice(1).map(Number) as [number, number, number, number];
    if (startHour > 23 || endHour > 23 || startMinute > 59 || endMinute > 59) return undefined;
    const start = startHour * 60 + startMinute;
    const end = endHour * 60 + endMinute;
    if (start === end) return undefined;
    windows.push({ start, end });
  }
  return windows.length > 0 ? windows : undefined;
}

/** Asia/Shanghai 当天的第几分钟。该时区自 1991 年起没有夏令时，固定 UTC+8。 */
export function shanghaiMinuteOfDay(at: Date): number {
  return (at.getUTCHours() * 60 + at.getUTCMinutes() + 8 * 60) % (24 * 60);
}

export function withinDeployWindow(windows: Array<{ start: number; end: number }>, at: Date): boolean {
  const minute = shanghaiMinuteOfDay(at);
  return windows.some(({ start, end }) => start < end ? minute >= start && minute < end : minute >= start || minute < end);
}

// ─── 构建产物与发布目录 ──────────────────────────────────────────────────────

export const BUILD_OUTPUTS = [
  'dist/cli.js',
  'dist/internal-agent-cli.js',
  'dist/lark-sdk.mjs',
  'dist/program-status-relay.js',
  'dist/assets/plugin-validation/cli.js',
  'dist/assets/session-insight/cli.js',
  'dist/assets/dutydeck-bouncing-ball.webp',
  'dist/assets/SVG-SPINNERS-LICENSE.txt',
  'dist/assets/THIRD_PARTY_NOTICES.md',
  'dist/builtin-plugins',
  'dist/agents/claude-acp.mjs',
  'dist/agents/claude-guard.mjs',
  'dist/agents/env-launcher.mjs',
  'dist/agents/codex-permission-bridge.mjs',
  'dist/agents/child-environment.mjs',
  'dist/agents/secret-guard.mjs',
  'dist/agents/role-boundary.mjs',
  'dist/agents/launcher-process.mjs',
  'public/index.html'
] as const;

interface BuiltCheckout { source: string; server: string; version: string; commit: string; dirty: boolean }

function findCheckout(from: string): string | undefined {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml')) && existsSync(join(dir, 'apps', 'server', 'package.json'))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

function git(source: string, args: string[]): string | undefined {
  const result = spawnSync('git', ['-C', source, ...args], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

function checkBuild(source: string): BuiltCheckout | { error: string } {
  const server = join(source, 'apps', 'server');
  let pkg: { name?: string; version?: string };
  try {
    pkg = JSON.parse(readFileSync(join(server, 'package.json'), 'utf8'));
  } catch {
    return { error: `${source} 不是 Dutydeck 检出目录：读不到 apps/server/package.json。` };
  }
  if (pkg.name !== '@byted/dutydeck' || !pkg.version) return { error: `${server}/package.json 不是 Dutydeck 服务包（name=${pkg.name ?? '未知'}）。` };
  const missing = BUILD_OUTPUTS.filter(file => !existsSync(join(server, file)));
  if (missing.length > 0) return { error: `${server} 缺少构建产物 ${missing.join('、')}。先在 ${source} 里执行 pnpm install --frozen-lockfile && pnpm build。` };
  if (!existsSync(join(source, 'node_modules', '.pnpm'))) return { error: `${source} 没有安装依赖（缺 node_modules/.pnpm）。先执行 pnpm install --frozen-lockfile。` };
  const commit = git(source, ['rev-parse', 'HEAD']);
  if (!commit) return { error: `读不到 ${source} 的 git 提交，无法给发布目录定版本。` };
  const committedAt = Number(git(source, ['log', '-1', '--format=%ct'])) * 1000;
  if (statSync(join(server, 'dist', 'cli.js')).mtimeMs < committedAt) {
    return { error: `${server}/dist/cli.js 早于最新提交 ${commit.slice(0, 7)}，构建产物可能是旧的。先在 ${source} 里重新 pnpm build。` };
  }
  const dirty = (git(source, ['status', '--porcelain', '--untracked-files=no']) ?? '') !== '';
  return { source, server, version: pkg.version, commit, dirty };
}

/** node_modules 目录下的符号链接名（含 `@scope/name`）；实体目录（包自身）和 `.bin` 之类跳过。 */
function linkedNames(modules: string): string[] {
  if (!existsSync(modules)) return [];
  const names: string[] = [];
  for (const entry of readdirSync(modules, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (entry.name.startsWith('@') && entry.isDirectory()) {
      for (const child of readdirSync(join(modules, entry.name), { withFileTypes: true })) {
        if (child.isSymbolicLink()) names.push(`${entry.name}/${child.name}`);
      }
    } else if (entry.isSymbolicLink()) names.push(entry.name);
  }
  return names;
}

// 仅对已核对过运行入口的依赖跳过包根的测试、文档和示例目录。
const packagesWithDevAssets = new Set(['fastify', 'fast-json-stringify', 'pino', 'find-my-way', 'fast-uri', 'avvio', 'thread-stream', 'qs']);

/** 只裁运行时用不到的包内资产；relativePath 是包根以下、统一使用 `/` 的相对路径。 */
export function keepProductionDependencyAsset(packageName: string, relativePath: string, platform = process.platform, arch = process.arch): boolean {
  if (packagesWithDevAssets.has(packageName) && /^(?:test|docs|examples|benchmarks?)(?:\/|$)/.test(relativePath)) return false;
  if (/\.d\.[cm]?ts(?:\.map)?$/.test(relativePath)) return false;
  if (packageName === '@larksuiteoapi/node-sdk' && /^(?:es|types)(?:\/|$)/.test(relativePath)) return false;
  // 部署使用已编译的 SQLite 原生模块，此文件只在检出目录编译时使用。
  if (packageName === 'better-sqlite3' && relativePath === 'deps/sqlite3/sqlite3.c') return false;
  if (packageName === 'node-pty') {
    const prebuild = /^prebuilds\/([^/]+)(?:\/|$)/.exec(relativePath);
    if (prebuild && prebuild[1] !== `${platform}-${arch}`) return false;
    if (platform !== 'win32' && /^third_party\/conpty(?:\/|$)/.test(relativePath)) return false;
  }
  return true;
}

/**
 * 按 pnpm 的隔离布局复制服务的生产依赖闭包：`.pnpm/<id>` 里的相对符号链接原样保留，
 * 顶层 `node_modules/<name>` 与提升的 `.pnpm/node_modules/<name>` 只重建闭包内的链接。工作区包已经
 * 打进 dist/cli.js，devDependencies 不带。
 * 不用 `pnpm deploy --prod`：它会把源检出的安装状态改成 production，之后在那里跑任何 pnpm 命令都会删 devDependencies。
 */
function copyProductionModules(build: BuiltCheckout, target: string): void {
  const store = realpathSync(join(build.source, 'node_modules', '.pnpm'));
  const entryOf = (modules: string, name: string): string => {
    const link = join(modules, name);
    const text = readlinkSync(link);
    if (isAbsolute(text)) throw new Error(`${link} 是绝对路径链接（${text}），复制后会指回源检出。`);
    const path = relative(store, realpathSync(link));
    if (path.startsWith('..') || isAbsolute(path)) throw new Error(`依赖 ${name} 不在 ${store} 里，无法复制。`);
    return path.split(sep)[0]!;
  };
  const entries = new Set<string>();
  const visit = (id: string) => {
    if (entries.has(id)) return;
    entries.add(id);
    const modules = join(store, id, 'node_modules');
    for (const name of linkedNames(modules)) visit(entryOf(modules, name));
  };
  const pkg = JSON.parse(readFileSync(join(build.server, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
  const serverModules = join(build.server, 'node_modules');
  const roots = Object.keys(pkg.dependencies ?? {}).map(name => [name, entryOf(serverModules, name)] as const);
  for (const [, id] of roots) visit(id);

  const targetStore = join(target, 'node_modules', '.pnpm');
  mkdirSync(targetStore, { recursive: true });
  for (const id of entries) {
    const source = join(store, id);
    cpSync(source, join(targetStore, id), {
      recursive: true, verbatimSymlinks: true,
      filter: file => {
        const parts = relative(source, file).split(sep).join('/').split('/');
        if (parts[0] !== 'node_modules' || !parts[1]) return true;
        const end = parts[1].startsWith('@') ? 3 : 2;
        return keepProductionDependencyAsset(parts.slice(1, end).join('/'), parts.slice(end).join('/'));
      }
    });
  }
  const link = (path: string, destination: string) => {
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(relative(dirname(path), destination), path);
  };
  for (const [name, id] of roots) link(join(target, 'node_modules', name), join(targetStore, id, 'node_modules', name));
  const hoisted = join(store, 'node_modules');
  for (const name of linkedNames(hoisted)) {
    let id: string;
    try { id = entryOf(hoisted, name); } catch { continue; }
    if (entries.has(id)) link(join(targetStore, 'node_modules', name), join(targetStore, id, 'node_modules', name));
  }
}

/** 先写到同级的 `.<id>.partial`，完整后再改名，半成品不会以正式版本名出现。 */
function copyRelease(build: BuiltCheckout, release: string): void {
  if (existsSync(release)) throw new Error(`发布目录 ${release} 已存在。`);
  const partial = join(dirname(release), `.${basename(release)}.partial`);
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { recursive: true });
  try {
    for (const entry of ['dist', 'public', 'package.json']) cpSync(join(build.server, entry), join(partial, entry), { recursive: true });
    copyProductionModules(build, partial);
    renameSync(partial, release);
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw error;
  }
}

/** 激活前递归核对静态与动态相对 import，再用目标 node 试加载两个入口并打开 SQLite。 */
function trialLoad(execPath: string, release: string, version: string, deps: DeployDeps): string | undefined {
  const cli = join(release, 'dist', 'cli.js');
  const agentCli = join(release, 'dist', 'internal-agent-cli.js');
  const missing = [cli, agentCli].flatMap(entry => missingRelativeImports(entry));
  if (missing.length) return `发布目录的相对 import 闭包不完整：${missing.join('、')}`;
  const probe = spawnSync(execPath, [cli, '--version'], { cwd: release, encoding: 'utf8', timeout: 60_000 });
  if (probe.status !== 0 || probe.stdout.trim() !== version) {
    const detail = (probe.stderr || probe.stdout || '').trim().split('\n').at(-1) || probe.error?.message || `退出码 ${probe.status ?? '未知'}`;
    return `用 ${execPath} 试加载 ${cli} 失败：${detail}`;
  }
  const agentProbe = spawnSync(execPath, [agentCli, 'agent', '--help'], { cwd: release, encoding: 'utf8', timeout: 60_000 });
  if (agentProbe.status !== 0 || !agentProbe.stdout.startsWith('QUICKSTART')) {
    const detail = (agentProbe.stderr || agentProbe.stdout || '').trim().split('\n').at(-1) || agentProbe.error?.message || `退出码 ${agentProbe.status ?? '未知'}`;
    return `用 ${execPath} 试加载 ${agentCli} 失败：${detail}`;
  }
  const sqlite = (deps.checkSqlite ?? checkSqliteDriver)({ execPath, resolveFrom: cli });
  return sqlite.ok ? undefined : `SQLite 预检失败：${describeSqliteDriverFailure(sqlite)}`;
}

function currentRelease(releases: string): string | undefined {
  try { return resolve(releases, readlinkSync(join(releases, 'current'))); } catch { return undefined; }
}

interface UnitRelease { unit: string; release: string; process_identity?: ProcessIdentity; schema_fingerprint?: string }

function unitReleaseFile(deployments: string, unit: string): string {
  return join(deployments, 'units', `${createHash('sha256').update(unit).digest('hex')}.json`);
}

function readUnitRelease(deployments: string, unit: string, releases: string): UnitRelease | undefined {
  try {
    const record = JSON.parse(readFileSync(unitReleaseFile(deployments, unit), 'utf8')) as UnitRelease;
    return record.unit === unit && typeof record.release === 'string' && realpathSync(dirname(record.release)) === realpathSync(releases) && existsSync(join(record.release, 'dist/cli.js')) ? record : undefined;
  } catch { return undefined; }
}

function writeUnitRelease(deployments: string, unit: string, release: string, pid: number | undefined, schema: string | undefined): void {
  let identity: ProcessIdentity | undefined;
  try { if (pid !== undefined) identity = childProcessIdentity(pid); } catch { /* 已退出的成功版本仍可供停服后的恢复使用 */ }
  const file = unitReleaseFile(deployments, unit);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomicSync(file, `${JSON.stringify({ unit, release, process_identity: identity, schema_fingerprint: schema })}\n`);
}

/** 旧版没有自报 release：本 PID 映射的原生依赖路径仍指向启动时的真实 release，不受 current 切换影响。 */
function readProcessRelease(pid: number, releases: string): string | undefined {
  try {
    const identity = childProcessIdentity(pid);
    const root = realpathSync(releases);
    const paths = readFileSync(`/proc/${pid}/maps`, 'utf8').split('\n').flatMap(line => {
      const at = line.indexOf(' /');
      const path = at < 0 ? '' : line.slice(at + 1).replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
      return path.endsWith('.node') ? [path] : [];
    });
    // 显式使用不可变 cli.js 的进程也可核实；current 参数只能表示启动入口，不能表示加载版本。
    const cli = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[1];
    try { if (cli?.endsWith('/dist/cli.js') && realpathSync(cli) === cli) paths.push(cli); } catch { /* 入口已被移除，仍可从映射核实 */ }
    const found = new Set(paths.flatMap(path => {
      const local = relative(root, path), name = local.split(sep)[0];
      if (!name || !RELEASE_NAME.test(name) || local.startsWith('..') || isAbsolute(local)) return [];
      const release = join(root, name);
      return existsSync(join(release, 'dist/cli.js')) ? [release] : [];
    }));
    return found.size === 1 && observeProcess(identity) === 'alive' ? [...found][0] : undefined;
  } catch { return undefined; }
}

function recordedReleases(deployments: string): string[] {
  try {
    return readdirSync(join(deployments, 'units')).flatMap(name => {
      try {
        const record = JSON.parse(readFileSync(join(deployments, 'units', name), 'utf8')) as UnitRelease;
        return typeof record.release === 'string' ? [resolve(record.release)] : [];
      } catch { return []; }
    });
  } catch { return []; }
}

/** 新链接先建在临时名下，再 rename 覆盖 `current`：切换是原子的。 */
function pointCurrent(releases: string, release: string): void {
  const temp = join(releases, `.current.${process.pid}.tmp`);
  rmSync(temp, { force: true });
  symlinkSync(relative(releases, release), temp);
  renameSync(temp, join(releases, 'current'));
}


const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** 比较持久 schema 和迁移集合，不比较任务、配置等运行数据；打不开或迁移记录非法时拒绝自动回滚。 */
function databaseSchema(file: string) {
  try {
    const db = new Database(file, { readonly: true, fileMustExist: true });
    try {
      return db.transaction(() => {
        const schema = db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all();
        const versions = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get()
          ? (db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{ version: number }>).map(row => row.version)
          : [];
        if (versions.some(version => !Number.isSafeInteger(version) || version < 0)) return undefined;
        const compatibility = versions.length ? readerVersions(db) : { required: 0, invalid: 0 };
        if (compatibility.invalid) return undefined;
        const metadata = (db.pragma('table_info(schema_migrations)') as Array<{ name: string }>).some(col => col.name === 'compatible_reader_version')
          ? db.prepare('SELECT * FROM schema_migrations ORDER BY version').all() as Array<{ version: number; name?: string | null }> : undefined;
        const userVersion = db.pragma('user_version', { simple: true });
        return {
          version: versions.at(-1) ?? 0, required: compatibility.required, migrations: metadata,
          fingerprint: createHash('sha256').update(JSON.stringify({ schema, versions, userVersion, metadata })).digest('hex')
        };
      })();
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

/** 部署成功后按版本名保留最新的几个发布目录和部署记录；current、上一版和仍被运行中进程引用的另外保留。 */
export const RELEASES_TO_KEEP = 5;
/** 写进 manifest.json 的来源标记：只有带它的部署记录才会被自动清理，手工部署留下的记录不动。 */
export const DEPLOY_RECORD_CREATOR = 'dutydeck deploy';
/** 数据库备份只留最新这么多份（含本次）：更早的部署记录只删备份文件，manifest 留着。 */
export const DATABASE_BACKUPS_TO_KEEP = 2;
/** deploy 建的记录没有 manifest 又超过这么久，就是中途被杀的部署留下的；部署锁保证清理时没有进行中的部署。 */
const UNFINISHED_RECORD_MS = 24 * 60 * 60 * 1000;
const RELEASE_NAME = /^\d{8}T\d{6}Z-[0-9a-f]{7}(-dirty)?(-[A-Za-z0-9]{6})?$/;
/** deploy 用 mkdtemp 建的部署记录名，末尾一定有 6 位随机后缀；手工部署的记录没有。 */
const DEPLOY_RECORD_NAME = /^\d{8}T\d{6}Z-[0-9a-f]{7}(-dirty)?-[A-Za-z0-9]{6}$/;
const PARTIAL_NAME = /^\..+\.partial$/;

function diskUsage(path: string): number {
  const stat = lstatSync(path);
  const own = stat.blocks * 512;
  return stat.isDirectory() ? readdirSync(path).reduce((total, name) => total + diskUsage(join(path, name)), own) : own;
}

/** 所有读得到的进程的 cwd、命令行参数、环境变量和已映射文件路径。读不了 /proc（非 Linux）返回 undefined。 */
function readProcessPaths(): string[] | undefined {
  let pids: string[];
  try { pids = readdirSync('/proc').filter(name => /^\d+$/.test(name)); } catch { return undefined; }
  const paths = new Set<string>();
  const collect = (read: () => string[]) => {
    try { for (const path of read()) if (path) paths.add(path); } catch { /* 进程已退出，或属于别的用户 */ }
  };
  for (const pid of pids) {
    collect(() => [readlinkSync(`/proc/${pid}/cwd`)]);
    collect(() => readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'));
    collect(() => readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0'));
    collect(() => readFileSync(`/proc/${pid}/maps`, 'utf8').split('\n').map(line => line.includes(' /') ? line.slice(line.indexOf(' /') + 1) : ''));
  }
  return [...paths];
}

export interface PruneItem { kind: 'release' | 'partial' | 'record' | 'unfinished' | 'backup'; name: string; bytes: number }

/** 手工清理（`deploy prune`）才用的选项；部署成功后的自动清理不传。 */
interface PruneOptions {
  /** 保留最新几个，默认 RELEASES_TO_KEEP。 */
  keep?: number;
  /** 只统计，不删除。 */
  dryRun?: boolean;
  /** 部署记录里也算上手工部署留下的（没有 deploy 的 created_by 标记），这些只在确认没有进程引用时才删。 */
  includeUnmarked?: boolean;
  /** 设了就保护这么久以内改过的 `.partial` 和没有 manifest 的部署记录：它们可能是另一次正在进行的部署。 */
  protectRecentMs?: number;
  now?: number;
  /** 收集逐项明细、跳过的项和删除失败；设了之后单项删除失败不抛出，继续清理其余的。 */
  report?: { items: PruneItem[]; skipped: string[]; errors: string[] };
}

const RECORD_NAME = /^\d{8}[T-]/;

function removeEntry(path: string, name: string, kind: PruneItem['kind'], result: { removed: string[]; freedBytes: number }, opts: PruneOptions): void {
  const bytes = diskUsage(path);
  if (!opts.dryRun) {
    try {
      rmSync(path, { recursive: true, force: true });
    } catch (error) {
      if (!opts.report) throw error;
      opts.report.errors.push(`${name}：${errorMessage(error)}`);
      return;
    }
  }
  result.freedBytes += bytes;
  result.removed.push(name);
  opts.report?.items.push({ kind, name, bytes });
}

const recentlyModified = (path: string, opts: PruneOptions): boolean =>
  opts.protectRecentMs !== undefined && (opts.now ?? Date.now()) - statSync(path).mtimeMs < opts.protectRecentMs;

function referencedBy(paths: string[], dirs: string[]): boolean {
  return dirs.some(dir => {
    const pattern = new RegExp(`${escapeRegExp(dir)}(?![\\w.-])`);
    return paths.some(path => pattern.test(path));
  });
}

/**
 * 删掉更早的发布目录和复制中断留下的 `.<id>.partial`。服务重启后，tmux 里保留下来的 Agent 进程环境变量中
 * 仍是旧版本 cli.js 的路径（dutydeck_relay_command），所以任何运行中进程的 cwd、命令行、环境变量或已映射
 * 文件还引用着的目录都不删；看不了进程就只清 `.partial`。
 */
function pruneReleases(releases: string, previous: string | undefined, processPaths: () => string[] | undefined, warn: (message: string) => void, opts: PruneOptions = {}, alias = releases): PruneResult {
  const result: PruneResult = { removed: [], inUse: [], freedBytes: 0 };
  const names = readdirSync(releases, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
  for (const name of names.filter(name => PARTIAL_NAME.test(name))) {
    if (recentlyModified(join(releases, name), opts)) opts.report?.skipped.push(name);
    else removeEntry(join(releases, name), name, 'partial', result, opts);
  }
  const real = realpathSync(releases);
  const records = [...new Set([dirname(real), dirname(alias)])].flatMap(root => recordedReleases(join(root, 'deployments')));
  const keep = new Set([currentRelease(releases), previous, ...records].flatMap(path => {
    try { return path ? [realpathSync(path)] : []; } catch { return []; }
  }));
  const candidates = names.filter(name => RELEASE_NAME.test(name)).sort().reverse().slice(opts.keep ?? RELEASES_TO_KEEP).filter(name => !keep.has(join(real, name)));
  if (candidates.length === 0) return result;
  const paths = processPaths();
  if (!paths) {
    warn(`读不到 /proc，确认不了 ${candidates.length} 个旧发布目录是否仍被运行中的进程引用，这次不删。`);
    return result;
  }
  for (const name of candidates) {
    if (referencedBy(paths, [join(alias, name), join(real, name)])) result.inUse.push(name);
    else removeEntry(join(releases, name), name, 'release', result, opts);
  }
  return result;
}

/**
 * 删掉更早的部署记录（manifest 与数据库备份）。默认只算 manifest.json 里 created_by 是 DEPLOY_RECORD_CREATOR 的，
 * 按 manifest 的 unit 分组，每组按名字保留最新 RELEASES_TO_KEEP 个；本次的记录还没写 manifest，算进 `unit` 那组，它和上一版的记录总是保留。
 * 每组留下的记录里只有最新 DATABASE_BACKUPS_TO_KEEP 份数据库备份（本次的总算一份），更早的只删 manifest 记下的备份文件；
 * 没记 unit 的记录不按份数删备份。
 * deploy 建的、超过 24 小时仍没有 manifest 的记录是中途被杀的部署，不占保留个数，直接删。
 * `includeUnmarked` 时手工部署留下的记录（名字以日期开头）也参与排序，但只在确认没有进程引用、也不是刚改过时才删。
 */
function pruneRecords(deployments: string, current: string, previous: string | undefined, unit: string | undefined, opts: PruneOptions = {}, processPaths?: () => string[] | undefined): { removed: string[]; freedBytes: number } {
  const result = { removed: [] as string[], freedBytes: 0 };
  const readManifest = (name: string): Record<string, unknown> | undefined => {
    try { return JSON.parse(readFileSync(join(deployments, name, 'manifest.json'), 'utf8')); } catch { return undefined; }
  };
  const marked = (name: string) => readManifest(name)?.created_by === DEPLOY_RECORD_CREATOR;
  const names = readdirSync(deployments, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
  const unfinished = new Set(names.filter(name => name !== current && DEPLOY_RECORD_NAME.test(name) && !existsSync(join(deployments, name, 'manifest.json'))
    && (opts.now ?? Date.now()) - statSync(join(deployments, name)).mtimeMs >= UNFINISHED_RECORD_MS));
  for (const name of unfinished) removeEntry(join(deployments, name), name, 'unfinished', result, opts);
  const eligible = names.filter(name => !unfinished.has(name))
    .filter(name => name === current || marked(name) || (opts.includeUnmarked === true && RECORD_NAME.test(name)));
  // 同一发布根下的几个 unit 各留各的：按 manifest 记的 unit 分组，本次的记录还没写 manifest，用本次的 unit。
  const groupOf = (name: string): string | undefined => {
    const recorded = readManifest(name)?.unit;
    return typeof recorded === 'string' && recorded ? recorded : name === current ? unit : undefined;
  };
  const groups = new Map<string | undefined, string[]>();
  for (const name of eligible.sort().reverse()) groups.set(groupOf(name), [...groups.get(groupOf(name)) ?? [], name]);
  let paths: string[] | undefined;
  let pathsRead = false;
  for (const name of [...groups.values()].flatMap(group => group.slice(opts.keep ?? RELEASES_TO_KEEP))) {
    if (name === current || name === previous) continue;
    const path = join(deployments, name);
    if (!marked(name)) {
      // 没有 deploy 的标记：内容不明。刚改过的可能是正在进行的部署；还被进程引用的也不动。
      if (recentlyModified(path, opts)) { opts.report?.skipped.push(name); continue; }
      if (!pathsRead) { paths = processPaths?.(); pathsRead = true; }
      if (!paths || referencedBy(paths, [path, join(realpathSync(deployments), name)])) { opts.report?.skipped.push(name); continue; }
    }
    removeEntry(path, name, 'record', result, opts);
  }
  const backups = new Map<string, number>();
  for (const name of eligible.filter(name => name === current || marked(name)).sort().reverse()) {
    if (result.removed.includes(name)) continue;
    // 没记 unit 的记录分不出是哪个数据库的备份，不按份数删。
    const group = groupOf(name);
    if (group === undefined) continue;
    const manifest = name === current ? undefined : readManifest(name);
    const files = [manifest?.database_backup, manifest?.database_before_rollback]
      .filter((file): file is string => typeof file === 'string' && dirname(resolve(file)) === resolve(deployments, name) && existsSync(file));
    if (name !== current && files.length === 0) continue;
    const count = (backups.get(group) ?? 0) + 1;
    backups.set(group, count);
    if (count <= DATABASE_BACKUPS_TO_KEEP) continue;
    for (const file of files) removeEntry(file, `${name}/${basename(file)}`, 'backup', result, opts);
  }
  return result;
}

// ─── 目标 ────────────────────────────────────────────────────────────────────

interface DeployTarget {
  unit: string;
  releases: string;
  deployments: string;
  endpoint: RuntimeEndpoint;
  execPath: string;
  /** bot 运行时目录：部署成功后更新其中的 deployment.json。 */
  runtime?: string;
  service?: UnitRuntime;
}

/**
 * 目标服务的信息按「命令行 > deployment.json > unit」取：unit 的 ExecStart 给出解释器和入口脚本，
 * 入口脚本是 `<X>/current/dist/cli.js` 时 X 就是发布目录；否则默认 `<运行时根目录>/.dutydeck/releases`，
 * 根目录是 --runtime，没给就是 unit 的 WorkingDirectory。
 */
async function resolveTarget(options: DeployCliOptions, deps: DeployDeps): Promise<DeployTarget | { error: string }> {
  let deployment: Record<string, unknown> | undefined;
  if (options.runtime) {
    try {
      deployment = JSON.parse(readFileSync(join(options.runtime, 'deployment.json'), 'utf8'));
    } catch {
      return { error: `读不到 ${join(options.runtime, 'deployment.json')}。` };
    }
  }
  const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
  const unit = options.unit ?? text(deployment?.unit) ?? AUTOSTART_LINUX_UNIT;
  if (options.unit && text(deployment?.unit) && deployment?.unit !== options.unit) {
    return { error: `运行记录属于 ${deployment?.unit}，与指定的 unit ${unit} 不一致。` };
  }
  const found = deps.service ? undefined : await unitRuntime(unit, deps);
  if (found && 'error' in found && (options.restart !== false || options.printUnit)) return { error: found.error };
  const service = found && !('error' in found) ? found : undefined;
  if (service && options.runtime && (!existsSync(service.root) || realpathSync(options.runtime) !== realpathSync(service.root))) {
    return { error: `--runtime 与 unit ${unit} 的工作目录不一致。` };
  }
  const address = text(deployment?.address);
  if (options.unit && address && service?.endpoint.address && !options.port && URL.parse(address)?.port !== URL.parse(service.endpoint.address)?.port) {
    return { error: `运行记录中的端口与 unit ${unit} 不一致。` };
  }
  const script = service?.script;
  const fromUnit = script && script.endsWith(join(sep, 'current', 'dist', 'cli.js')) ? resolve(script, '../../..') : undefined;
  const root = options.runtime ?? service?.root;
  const releases = options.releases ?? fromUnit ?? (root ? join(root, '.dutydeck', 'releases') : undefined);
  if (!releases) return { error: '确定不了发布目录，用 --releases 指定。' };
  const endpoint: RuntimeEndpoint = deployment
    ? { address, database: text(deployment.databasePath), authEnabled: service?.endpoint.authEnabled }
    : { ...service?.endpoint };
  if (options.port !== undefined) {
    const port = Number(options.port);
    if (!/^\d+$/.test(options.port) || port < 1 || port > 65535) return { error: `--port 只接受 1 到 65535 的端口号（收到 ${JSON.stringify(options.port)}）。` };
    const url = new URL(endpoint.address ?? 'http://127.0.0.1');
    url.port = String(port);
    endpoint.address = url.origin;
  }
  return {
    unit,
    releases: resolve(releases),
    deployments: join(dirname(existsSync(releases) ? realpathSync(releases) : resolve(releases)), 'deployments'),
    endpoint,
    execPath: options.node ?? service?.execPath ?? process.execPath,
    ...(options.runtime ? { runtime: resolve(options.runtime) } : {}),
    ...(service ? { service } : {})
  };
}

/** 按现有 unit 文件生成一份 ExecStart 改跑 `<releases>/current/dist/cli.js` 的版本，其余行原样保留。 */
function printUnit(target: DeployTarget): DeployResult {
  const path = target.service?.fragmentPath;
  if (!path) return refused(`读不到 unit ${target.unit} 的文件路径（FragmentPath）。`);
  const script = join(target.releases, 'current', 'dist', 'cli.js');
  let original: string;
  try { original = readFileSync(path, 'utf8'); } catch (error) { return refused(`读不到 unit 文件 ${path}：${errorMessage(error)}`); }
  let replaced = 0;
  const unitFile = original.split('\n').map(line => {
    const match = /^(ExecStart=(?:"(?:[^"\\]|\\.)*"|'[^']*'|\S+)\s+)(?:"(?:[^"\\]|\\.)*"|'[^']*'|\S+)(.*)$/.exec(line);
    if (!match) return line;
    replaced++;
    return `${match[1]}${systemdQuote(script)}${match[2]}`;
  }).join('\n');
  if (replaced !== 1) return refused(`${path} 里应当正好有一行 ExecStart=<node> <cli.js> ...（找到 ${replaced} 行），没法自动改写。`);
  return { ok: true, status: 'unit', unitFile, unitPath: path };
}

function updateDeploymentFile(target: DeployTarget, release: string, commit: string, manifest: string, at: Date): void {
  if (!target.runtime) return;
  const file = join(target.runtime, 'deployment.json');
  let previous: Record<string, unknown> = {};
  try { previous = JSON.parse(readFileSync(file, 'utf8')); } catch { /* 首次部署 */ }
  writeFileAtomicSync(file, `${JSON.stringify({
    ...previous, commit, deployedAt: at.toISOString(), runtimePath: join(target.releases, 'current'), release,
    databasePath: target.endpoint.database, address: target.endpoint.address, deploymentRecord: manifest, unit: target.unit
  }, null, 2)}\n`);
}

// ─── 部署 ────────────────────────────────────────────────────────────────────

/**
 * 排空成功后每 DRAIN_INTERVAL_MS 续一次租约，直到旧进程退出或调用返回的 stop：备份（Tag 库备份可能超过
 * 60 秒的租约）、切换、重启期间旧进程都不会开始执行排队的任务。旧进程一退出就不再续，免得续到新进程上。
 * failure 返回第一次续租失败的原因：租约可能已到期、旧进程已恢复执行排队任务，调用方据此放弃重启。
 * renew 立即续一次，等所有已发出的续租（含与它重叠的定时续租）返回后返回 failure。
 * stop 之后不再发起续租，并等所有已发出的续租返回：调用方随后退出排空，迟到的续租不会把旧服务重新暂停。
 */
function keepDraining(drain: DrainResult, pid: number | undefined): { stop: () => Promise<void>; failure: () => string | undefined; renew: () => Promise<string | undefined> } {
  const renew = drain.ok ? drain.renew : undefined;
  if (!renew || pid === undefined) return { stop: async () => {}, failure: () => undefined, renew: async () => undefined };
  const renewals = new Set<Promise<void>>();
  let stopped = false;
  let failure: string | undefined;
  const renewNow = () => {
    if (stopped) return;
    const renewal = renew().then(error => { failure ??= error; }).finally(() => renewals.delete(renewal));
    renewals.add(renewal);
  };
  const timer = setInterval(() => {
    if (pidAlive(pid)) renewNow();
    else clearInterval(timer);
  }, DRAIN_INTERVAL_MS);
  timer.unref();
  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await Promise.all(renewals);
    },
    failure: () => failure,
    renew: async () => { renewNow(); await Promise.all(renewals); return failure; }
  };
}

/**
 * 备份等步骤结束、停旧进程前复核排空：期间续租失败过就不重启；否则再续一次，确保此刻起不会开始新任务，
 * 再按排空时的口径查任务数，仍有任务（例如租约失效期间开始的）也不重启。返回不能重启的原因。
 */
async function confirmDrained(drain: DrainResult, renewing: ReturnType<typeof keepDraining>): Promise<string | undefined> {
  if (!drain.ok) return undefined;
  const failure = renewing.failure() ?? await renewing.renew();
  if (failure) return `排空续租失败（${failure}），旧服务可能已在租约到期后开始执行排队任务，没有切换版本，旧服务继续运行；确认服务正常后重新部署。`;
  const current = await drain.queryRunningTasks?.();
  if (!current) return undefined;
  if (!current.ok) return `重启前复核正在执行的任务数失败（${current.error}），没有切换版本，旧服务继续运行；若确认可以中断正在执行的任务，加 --force 跳过等待。`;
  if (current.runningTasks > 0) return `备份期间有 ${current.runningTasks} 个任务开始执行，没有切换版本，旧服务继续运行；等任务结束后重新部署，若确认可以中断这些任务，加 --force。`;
  return undefined;
}

function rollbackReaderError(release: string, current: NonNullable<ReturnType<typeof databaseSchema>>): string | undefined {
  let marker;
  try {
    marker = JSON.parse(readFileSync(join(release, 'dist/schema-reader.json'), 'utf8'));
  } catch { /* Older releases have no reader capability marker. */ }
  if (marker?.protocol !== 1 || !Number.isSafeInteger(marker.schemaVersion) || marker.schemaVersion < current.required) {
    return `无法核实上一版支持兼容读版本 ${current.required}。`;
  }
  const names = marker.migrationNames;
  if (!names || typeof names !== 'object' || Array.isArray(names) || !current.migrations) return '无法核实上一版与当前数据库的迁移名称。';
  for (const { version, name } of current.migrations) {
    if (version > marker.schemaVersion) continue;
    if (typeof name !== 'string' || typeof names[version] !== 'string') return `无法核实迁移 ${version} 的名称。`;
    if (names[version] !== name) return `迁移 ${version} 的名称与上一版不一致。`;
  }
}

/** 已确认停服后才调用；部署前快照只用于兼容检查和人工恢复，绝不覆盖当前数据库。 */
async function checkDatabaseForRollback(
  database: string, record: string, previousRelease: string, manifest: Record<string, unknown>, deps: DeployDeps
): Promise<string | undefined> {
  const current = databaseSchema(database);
  manifest.schema_version_at_rollback = current?.version ?? null;
  manifest.schema_fingerprint_at_rollback = current?.fingerprint ?? null;
  const backup = typeof manifest.database_backup === 'string' ? manifest.database_backup : undefined;
  const before = backup ? databaseSchema(backup) : undefined;
  let reason: string | undefined;
  if (!before || before.fingerprint !== manifest.schema_fingerprint_before) reason = `部署前的数据库 schema 无法核实（备份：${backup ?? '缺失'}）。`;
  else if (!current) reason = `读不出当前数据库 ${database} 的 schema。`;
  else if (current.fingerprint !== before.fingerprint) {
    const changed = `数据库 schema 已变化（迁移版本 ${before.version} → ${current.version}）。`;
    if (current.version <= before.version) reason = changed + '无法核实新增迁移的兼容读版本。';
    else if (current.required > before.version) reason = changed + `兼容读版本 ${current.required} 超过部署前的 schema 版本。`;
    else {
      const readerError = rollbackReaderError(previousRelease, current);
      if (readerError) reason = changed + readerError;
    }
  }
  if (!reason) return undefined;

  // 另存供排障使用；失败也绝不恢复旧快照或启动旧版。
  const beforeRollback = join(record, `${basename(database)}.before-rollback`);
  try {
    await (deps.backupDatabase ?? backupSqlite)(database, beforeRollback);
    manifest.database_before_rollback = beforeRollback;
  } catch (error) {
    manifest.database_preservation_error = errorMessage(error);
    reason += `另存当前数据库失败：${errorMessage(error)}。`;
  }
  return reason;
}

async function restartAndCheck(service: ServiceControl, previousPid: number | undefined, address: string | undefined, deps: DeployDeps) {
  const error = await service.restart();
  if (error) return { ok: false as const, error };
  return await waitForServiceHealth(service, previousPid, address, deps, deps.healthTimeoutMs);
}

export async function runDeploy(options: DeployCliOptions, deps: DeployDeps = {}): Promise<DeployResult> {
  const now = () => new Date((deps.now ?? Date.now)());

  if (options.printUnit) {
    const target = await resolveTarget(options, deps);
    return 'error' in target ? refused(target.error) : printUnit(target);
  }

  const window = (deps.env ?? process.env).DUTYDECK_DEPLOY_WINDOW?.trim();
  if (window && !options.now) {
    const windows = parseDeployWindows(window);
    if (!windows) return refused(`DUTYDECK_DEPLOY_WINDOW 格式不对（${window}），应形如 10:00-11:00,16:00-17:00。`);
    const minute = shanghaiMinuteOfDay(now());
    const clock = `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
    if (!withinDeployWindow(windows, now())) return refused(`现在（Asia/Shanghai ${clock}）不在部署窗口 ${window} 内，已拒绝部署。确需立即部署，加 --now。`);
  }

  const target = await resolveTarget(options, deps);
  if ('error' in target) return refused(target.error);
  const lock = acquireDeployLock(target.releases);
  if ('error' in lock) return refused(lock.error);
  try { return await deployLocked(options, deps, target); }
  finally { lock.close(); }
}

async function deployLocked(options: DeployCliOptions, deps: DeployDeps, target: DeployTarget): Promise<DeployResult> {
  const info = deps.info ?? defaultInfo;
  const warn = deps.warn ?? defaultWarn;
  const now = () => new Date((deps.now ?? Date.now)());
  const restart = options.restart !== false;
  const script = join(target.releases, 'current', 'dist', 'cli.js');
  if (restart && !deps.service && (!target.service?.script || resolve(target.service.script) !== script)) {
    return refused(`unit ${target.unit} 的 ExecStart 运行的是 ${target.service?.script ?? '（读不到）'}，不是 ${script}，切换 current 不会生效。首次切换：先 dutydeck deploy --no-restart 准备发布目录，再按 dutydeck deploy --print-unit 的输出改写 unit，daemon-reload 后 dutydeck restart --unit ${target.unit}。`);
  }

  // 地址或数据库没记录（例如 unit 被 stop 清掉了状态）：切过去既验不了新版本，也核不了回滚用的数据库，最后只会把服务停掉。
  const missing = [
    ...(!healthCheckUrl(target.endpoint.address, deps) ? [`健康检查地址（${target.endpoint.address ?? '未记录'}）`] : []),
    ...(!target.endpoint.database ? ['数据库路径'] : [])
  ];
  if (restart && missing.length > 0) {
    return refused(`确定不了 unit ${target.unit} 的${missing.join('和')}，没有切换版本，也没有重启。先启动该 unit 让它记下监听地址和数据库，或用 --runtime 指向写有 address、databasePath 的 deployment.json 后重试。`);
  }

  const source = options.source ? resolve(options.source) : findCheckout(process.cwd());
  if (!source) return refused('当前目录不在 Dutydeck 仓库里，用 --source 指定已构建好的检出目录。');
  info(`校验构建产物：${source}`);
  const build = checkBuild(source);
  if ('error' in build) return refused(build.error);
  if (build.dirty) warn(`${source} 有未提交的改动；发布目录按提交 ${build.commit.slice(0, 7)} 命名，内容包含这些改动。`);

  const service = deps.service ?? systemdServiceControl(target.unit, deps, target.service?.foreground ? defaultDaemonDir(target.service.root) : undefined);
  const previousPid = restart ? await service.mainPid() : undefined;
  const recorded = readUnitRelease(target.deployments, target.unit, target.releases);
  const recordedRunning = previousPid !== undefined && recorded?.process_identity?.pid === previousPid && observeProcess(recorded.process_identity) === 'alive';
  // 停服可能是上一次迁移失败所致；历史成功版本必须仍认识当前 schema，才能代替 current。
  const recordedStopped = restart && previousPid === undefined && recorded?.schema_fingerprint && target.endpoint.database &&
    recorded.schema_fingerprint === databaseSchema(target.endpoint.database)?.fingerprint;
  const previousRelease = !restart ? currentRelease(target.releases)
    : previousPid !== undefined
      ? recordedRunning ? recorded!.release : (deps.processRelease ?? readProcessRelease)(previousPid, target.releases)
      : recordedStopped ? recorded!.release : currentRelease(target.releases);
  if (restart && previousPid !== undefined && (!previousRelease || await service.mainPid() !== previousPid)) {
    return refused(`无法核实 unit ${target.unit} 主进程 ${previousPid} 实际运行的发布版本，已拒绝切换 current。确认该进程的不可变 release 路径及读取 /proc 的权限后重试。`);
  }

  const startedAt = now();
  const prefix = `${startedAt.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')}-${build.commit.slice(0, 7)}${build.dirty ? '-dirty' : ''}`;
  mkdirSync(target.deployments, { recursive: true, mode: 0o700 });
  const record = mkdtempSync(join(target.deployments, `${prefix}-`));
  const id = basename(record);
  const release = join(target.releases, id);
  const manifestPath = join(record, 'manifest.json');
  const manifest: Record<string, unknown> = {
    created_by: DEPLOY_RECORD_CREATOR, commit: build.commit, dirty: build.dirty, source, unit: target.unit, release, previous_release: previousRelease ?? null,
    backup: record, status: 'preparing', started_at: startedAt.toISOString()
  };
  let pruned: PruneResult | undefined;
  let prunedRecords: DeployResult['prunedRecords'];
  const remember = (path: string, pid: number | undefined) => {
    try { writeUnitRelease(target.deployments, target.unit, path, pid, target.endpoint.database ? databaseSchema(target.endpoint.database)?.fingerprint : undefined); }
    catch (error) { warn(`记录 ${target.unit} 的成功运行版本失败：${errorMessage(error)}`); }
  };
  const finish = (status: DeployStatus, extra: Record<string, unknown> = {}): DeployResult => {
    Object.assign(manifest, { status, completed_at: now().toISOString() }, extra);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    const pid = typeof manifest.new_pid === 'number' ? manifest.new_pid : undefined;
    return {
      ok: status === 'deployed' || status === 'staged', status, commit: build.commit, release,
      ...(previousRelease ? { previousRelease } : {}), manifest: manifestPath,
      ...(pid !== undefined ? { pid } : {}), ...(typeof extra.error === 'string' ? { error: extra.error } : {}), ...(pruned ? { pruned } : {}),
      ...(prunedRecords ? { prunedRecords } : {})
    };
  };
  const prune = () => {
    try {
      pruned = pruneReleases(target.releases, previousRelease, deps.processPaths ?? readProcessPaths, warn);
      Object.assign(manifest, { pruned_releases: pruned.removed, releases_in_use: pruned.inUse, freed_bytes: pruned.freedBytes });
    } catch (error) {
      warn(`清理旧发布目录失败：${errorMessage(error)}`);
    }
    try {
      prunedRecords = pruneRecords(target.deployments, id, previousRelease && basename(previousRelease), target.unit);
      Object.assign(manifest, { pruned_records: prunedRecords.removed, records_freed_bytes: prunedRecords.freedBytes });
    } catch (error) {
      warn(`清理旧部署记录失败：${errorMessage(error)}`);
    }
  };

  // 部署被 Ctrl-C、kill 或 ssh 断开打断时：写失败清单、停续租并退出排空，旧进程立即恢复接单，不等租约到期。
  let drain: DrainResult = { ok: true };
  let renewing: ReturnType<typeof keepDraining> = { stop: async () => {}, failure: () => undefined, renew: async () => undefined };
  let released = false;
  const releaseDrain = async () => {
    if (released || !drain.ok) return;
    released = true;
    await drain.release?.();
  };
  let waitingForDrain = false;
  let abortedBy: NodeJS.Signals | undefined;
  let aborting: Promise<never> | undefined;
  const exitAborted = (signal: NodeJS.Signals): Promise<never> => aborting ??= (async () => {
    await renewing.stop();
    await releaseDrain();
    process.exit(128 + osConstants.signals[signal]);
  })();
  const onSignal = (signal: NodeJS.Signals) => {
    if (abortedBy) process.exit(128 + osConstants.signals[signal]);
    abortedBy = signal;
    finish('failed', { aborted_by: signal, error: `部署被 ${signal} 中断，中断时 current 指向 ${currentRelease(target.releases) ?? '（无）'}。` });
    // 排空等待中：drainRuntime 收到 Ctrl-C 会自己退出排空并结束进程，否则它返回后由下面接着退出。
    if (!waitingForDrain) void exitAborted(signal);
  };
  // 被打断后不再切换版本、重启或回滚：停在这里等退出排空后结束进程。
  const haltIfAborted = async () => { if (abortedBy) await exitAborted(abortedBy); };
  for (const signal of ABORT_SIGNALS) process.on(signal, onSignal);
  try {
    info(`复制到发布目录：${release}`);
    try {
      mkdirSync(target.releases, { recursive: true });
      copyRelease(build, release);
    } catch (error) {
      return finish('failed', { error: `复制发布目录失败：${errorMessage(error)}` });
    }
    manifest.new_cli_sha256 = sha256(join(release, 'dist', 'cli.js'));
    if (previousRelease && existsSync(join(previousRelease, 'dist', 'cli.js'))) manifest.previous_cli_sha256 = sha256(join(previousRelease, 'dist', 'cli.js'));

    info(`试加载：${target.execPath} ${join(release, 'dist', 'cli.js')} --version；${target.execPath} ${join(release, 'dist', 'internal-agent-cli.js')} agent --help`);
    const trial = trialLoad(target.execPath, release, build.version, deps);
    if (trial) {
      rmSync(release, { recursive: true, force: true });
      return finish('failed', { error: trial });
    }

    if (!restart) {
      await haltIfAborted();
      pointCurrent(target.releases, release);
      info(`已切换 current → ${id}（未重启）`);
      prune();
      return finish('staged');
    }

    if (await service.mainPid() !== previousPid) return finish('failed', { error: '准备发布目录期间目标主进程已变化，没有切换版本；重新执行部署以核实它的运行版本。' });
    manifest.previous_pid = previousPid ?? null;
    if (previousPid !== undefined) {
      // 与 restart 同一套保留策略：已验证可恢复的 tmux 任务留在原 CLI 里，新版本启动后接回原轮。
      const keepRecoverable = (deps.service ? deps.service.killMode : target.service?.killMode) === 'process';
      info(keepRecoverable ? '排空：新消息照常入队，等不可跨重启保留的任务结束…' : '排空：新消息照常入队，等正在执行的任务结束…');
      waitingForDrain = true;
      drain = await drainRuntime(target.endpoint, options, deps, keepRecoverable, 'deploy');
      waitingForDrain = false;
      await haltIfAborted();
      if (!drain.ok) return finish('failed', { error: drain.error });
    }
    renewing = keepDraining(drain, previousPid);
    const database = target.endpoint.database;
    if (database && existsSync(database)) {
      const backup = join(record, basename(database));
      info(`备份数据库：${backup}`);
      try {
        await (deps.backupDatabase ?? backupSqlite)(database, backup);
        manifest.database_backup = backup;
        const schema = databaseSchema(backup);
        manifest.schema_version_before = schema?.version ?? null;
        manifest.schema_fingerprint_before = schema?.fingerprint ?? null;
      } catch (error) {
        await renewing.stop();
        await releaseDrain();
        return finish('failed', { error: `备份数据库失败，没有切换版本：${errorMessage(error)}` });
      }
    }

    if (await service.mainPid() !== previousPid) {
      await renewing.stop();
      await releaseDrain();
      return finish('failed', { error: '排空或备份期间目标主进程已变化，没有切换版本；重新执行部署以核实它的运行版本。' });
    }
    // 备份期间被打断的，不再复核续租：退出排空后又续上，旧服务就得等租约到期才恢复接单。
    await haltIfAborted();
    const notDrained = await confirmDrained(drain, renewing);
    if (notDrained) {
      await renewing.stop();
      await releaseDrain();
      return finish('failed', { error: notDrained });
    }
    if (previousPid !== undefined && previousRelease) remember(previousRelease, previousPid);

    await haltIfAborted();
    info(`切换 current → ${id}，重启 ${target.unit}`);
    pointCurrent(target.releases, release);
    const started = await restartAndCheck(service, previousPid, target.endpoint.address, deps);
    await renewing.stop();
    if (started.ok) {
      info(`健康检查通过（pid ${started.pid}）`);
      updateDeploymentFile(target, release, build.commit, manifestPath, now());
      remember(release, started.pid);
      prune();
      return finish('deployed', { new_pid: started.pid });
    }
    manifest.database_restored = false;
    manifest.rollback_service_stopped = false;
    const blocked = (reason: string) => finish('rollback_failed', {
      rollback_blocked_reason: reason,
      error: `新版本没有通过健康检查：${started.error}自动回滚已停止：${reason}未切回上一版，数据库未恢复旧快照。需要人工恢复；数据库路径：${database ?? '未知'}，部署前备份：${manifest.database_backup ?? '无'}，部署记录：${manifestPath}。`
    });
    await haltIfAborted();
    warn(`新版本没有通过健康检查，先停服务并检查回滚兼容性。原因：${started.error}`);
    try {
      const stopped = await service.stop();
      if (stopped) return blocked(`停服务失败：${stopped}。`);
      const remainingPid = await service.mainPid();
      if (remainingPid !== undefined) return blocked(`停服务后仍有主进程 ${remainingPid}。`);
    } catch (error) {
      return blocked(`无法确认服务已停止：${errorMessage(error)}。`);
    }
    manifest.rollback_service_stopped = true;
    if (!previousRelease) return finish('failed', { error: `新版本没有通过健康检查，服务已停止，也没有上一版可以切回。保留当前数据库，需要人工恢复。原因：${started.error}` });

    const databaseError = database && database !== ':memory:'
      ? await checkDatabaseForRollback(database, record, previousRelease, manifest, deps)
      : '无法验证目标数据库路径及其 schema，不能据此认定没有持久数据库。';
    if (databaseError) return blocked(databaseError);

    await haltIfAborted();
    info(`服务已停止，数据库 schema 兼容；切回 ${basename(previousRelease)}，使用当前数据库重启。`);
    pointCurrent(target.releases, previousRelease);
    await service.resetFailed?.();
    const back = await restartAndCheck(service, undefined, target.endpoint.address, deps);
    if (back.ok) remember(previousRelease, back.pid);
    return back.ok
      ? finish('rolled_back', { new_pid: back.pid, error: `新版本 ${id} 没有通过健康检查，已切回 ${basename(previousRelease)}，保留当前数据库。原因：${started.error}` })
      : finish('rollback_failed', { error: `新版本没有通过健康检查，切回 ${basename(previousRelease)} 后仍不健康，数据库未恢复旧快照。新版本：${started.error}上一版：${back.error}` });
  } catch (error) {
    if (!abortedBy) finish('failed', { error: `部署中途出错：${errorMessage(error)}` });
    throw error;
  } finally {
    for (const signal of ABORT_SIGNALS) process.off(signal, onSignal);
    if (!abortedBy && manifest.status !== 'deployed') {
      await renewing.stop();
      await releaseDrain();
    }
  }
}

// ─── 手工清理 ────────────────────────────────────────────────────────────────

export interface DeployPruneResult {
  ok: boolean;
  dryRun: boolean;
  keep: number;
  releases?: string;
  deployments?: string;
  /** 已删除（dry-run 时是将删除）的项和各自占用的磁盘字节数。 */
  items: PruneItem[];
  freedBytes: number;
  /** 仍被运行中的进程引用而保留的发布目录。 */
  inUse: string[];
  /** 可能是正在进行的部署，或内容不明又确认不了有没有进程在用，这次没动。 */
  skipped: string[];
  error?: string;
}

/** 最近改过的 `.partial` 和没有 manifest 的部署记录视为正在进行的部署，手工清理不碰。 */
const IN_PROGRESS_WINDOW_MS = 60 * 60 * 1000;

/** current 指向的版本的上一版：优先取它的部署记录里写的 previous_release，没有就取名字上紧邻的更早一个。 */
function rollbackTarget(releases: string, alias: string): string | undefined {
  const current = currentRelease(releases);
  if (!current) return undefined;
  for (const root of new Set([dirname(releases), dirname(alias)])) {
    const deployments = join(root, 'deployments');
    let entries;
    try { entries = readdirSync(deployments, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries.filter(entry => entry.isDirectory())) {
      try {
        const manifest = JSON.parse(readFileSync(join(deployments, entry.name, 'manifest.json'), 'utf8')) as Record<string, unknown>;
        if (typeof manifest.release === 'string' && typeof manifest.previous_release === 'string' && realpathSync(manifest.release) === realpathSync(current)) return manifest.previous_release;
      } catch { /* 手工部署的记录，没有可读的 manifest */ }
    }
  }
  return readdirSync(releases, { withFileTypes: true }).filter(entry => entry.isDirectory() && RELEASE_NAME.test(entry.name))
    .map(entry => join(releases, entry.name)).sort().reverse().find(path => path < current);
}

/**
 * `dutydeck deploy prune`：对指定目标做一次和部署成功后相同的清理，可指定保留个数，可以只预览。
 * 永远不删 current、它的上一版和仍被进程引用的版本；不碰 current 以外也不在 releases/deployments 下的任何东西。
 */
export async function runDeployPrune(options: DeployPruneCliOptions, deps: DeployDeps = {}): Promise<DeployPruneResult> {
  const warn = deps.warn ?? defaultWarn;
  const dryRun = options.dryRun === true;
  const base: DeployPruneResult = { ok: false, dryRun, keep: RELEASES_TO_KEEP, items: [], freedBytes: 0, inUse: [], skipped: [] };
  if (options.keep !== undefined) {
    if (!/^\d+$/.test(options.keep) || Number(options.keep) < 1) return { ...base, error: `--keep 只接受正整数（收到 ${JSON.stringify(options.keep)}）。` };
    base.keep = Number(options.keep);
  }
  let releases: string;
  if (options.releases) {
    releases = resolve(options.releases);
  } else {
    const target = await resolveTarget({ unit: options.unit, runtime: options.runtime, restart: false }, deps);
    if ('error' in target) return { ...base, error: target.error };
    releases = target.releases;
  }
  if (!existsSync(releases)) return { ...base, releases, deployments: join(dirname(releases), 'deployments'), error: `发布目录 ${releases} 不存在。` };

  const alias = releases;
  releases = realpathSync(releases);
  const deployments = join(dirname(releases), 'deployments');
  const lock = acquireDeployLock(releases);
  if ('error' in lock) return { ...base, releases, deployments, error: lock.error };
  try {
    const report: NonNullable<PruneOptions['report']> = { items: [], skipped: [], errors: [] };
    const opts: PruneOptions = {
      keep: base.keep, dryRun, includeUnmarked: options.includeUnmarked === true,
      protectRecentMs: IN_PROGRESS_WINDOW_MS, now: (deps.now ?? Date.now)(), report
    };
    const processPaths = deps.processPaths ?? readProcessPaths;
    const previous = rollbackTarget(releases, alias);
    const current = currentRelease(releases);
    let inUse: string[] = [];
    try {
      inUse = pruneReleases(releases, previous, processPaths, warn, opts, alias).inUse;
      if (existsSync(deployments)) pruneRecords(deployments, current ? basename(current) : '', previous && basename(previous), undefined, opts, processPaths);
    } catch (error) {
      report.errors.push(errorMessage(error));
    }
    return {
      ...base, ok: report.errors.length === 0, releases, deployments, items: report.items, inUse, skipped: report.skipped,
      freedBytes: report.items.reduce((total, item) => total + item.bytes, 0),
      ...(report.errors.length > 0 ? { error: `有 ${report.errors.length} 项没清理成功：${report.errors.join('；')}` } : {})
    };
  } finally { lock.close(); }
}
