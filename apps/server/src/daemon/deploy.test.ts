import { defaultDriverProviders } from '../driver-providers.js';
import { backupSqlite, createRepositories, latestSchemaVersion, type SqliteDriverCheck, type SqliteDriverCheckOptions } from '@dutydeck/storage';
import { DutydeckRuntime } from '@dutydeck/runtime';
import type { AgentConfig } from '@dutydeck/shared';
import Database from 'better-sqlite3';
import { fork, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { constants as osConstants, tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Worker, WorkerOptions } from 'node:worker_threads';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../../tests/support/wait-for-defaults.js';
import { lazyBundleForTest } from '../../../../tests/support/bundle-for-test.js';
import type { AutostartCommandOutput } from '../autostart/autostart.js';
import { DRAIN_INTERVAL_MS } from './command.js';
import { splitSystemdShowStrings } from './systemd-environment.js';
import { BUILD_OUTPUTS, keepProductionDependencyAsset, parseDeployWindows, runDeploy, runDeployPrune, shanghaiMinuteOfDay, withinDeployWindow, type DeployDeps, type DeployResult } from './deploy.js';

// The helper runs as a bundle: through the TypeScript loader each fork paid a cold start of a second or more.
const deployOwner = lazyBundleForTest('deploy-owner', fileURLToPath(new URL('./deploy-owner.test-helper.mjs', import.meta.url)));
afterAll(() => deployOwner.cleanup());

/** 装上后，下一个创建的工作线程（即数据库备份线程）改用 workerData 加载探针驱动；用一次就卸下。 */
const backupProbe = vi.hoisted(() => ({ next: undefined as undefined | { workerData(original: any): unknown; attach(worker: Worker): void } }));
vi.mock('node:worker_threads', async importOriginal => {
  const actual = await importOriginal<typeof import('node:worker_threads')>();
  class ProbedWorker extends actual.Worker {
    constructor(script: string | URL, options?: WorkerOptions) {
      const probe = backupProbe.next;
      backupProbe.next = undefined;
      super(script, probe ? { ...options, workerData: probe.workerData(options?.workerData) } : options);
      probe?.attach(this);
    }
  }
  return { ...actual, Worker: ProbedWorker };
});

/**
 * 备份线程加载的探针：包住真实 better-sqlite3。只读连接执行 VACUUM INTO 前通知主线程并停在共享内存闸门上，
 * 主线程在这条连接打开期间写完再放行；共享计数依次是：闸门、打开次数、写入后仍打开的次数、关闭次数。
 */
const BACKUP_PROBE_DRIVER = `const { parentPort, workerData } = require('node:worker_threads');
const Database = require(workerData.probe.driver);
const state = new Int32Array(workerData.probe.state);
const { exec, close } = Database.prototype;
Database.prototype.exec = function (sql) {
  if (sql.startsWith('VACUUM INTO')) {
    parentPort.postMessage({ open: this.open, readonly: this.readonly });
    if (Atomics.wait(state, 0, 0, 10000) === 'timed-out') throw new Error('backup probe gate was never released');
    if (this.open) Atomics.add(state, 2, 1);
    if (workerData.probe.fail) throw new Error('injected backup failure');
  }
  return exec.call(this, sql);
};
Database.prototype.close = function () {
  const result = close.call(this);
  Atomics.add(state, 3, 1);
  return result;
};
module.exports = function ProbedDatabase(...args) {
  const db = new Database(args[0], { ...args[1], ...workerData.probe.open });
  Atomics.add(state, 1, 1);
  return db;
};
`;

const passingSqlite = (options?: SqliteDriverCheckOptions): SqliteDriverCheck => ({ ok: true, execPath: options?.execPath ?? process.execPath });

function write(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function link(target: string, path: string) {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
}

interface AssetEntry { type: 'file' | 'symlink'; mode?: number; sha256?: string; target?: string }

function assetManifest(root: string): Record<string, AssetEntry> {
  const result: Record<string, AssetEntry> = {};
  const visit = (dir: string, prefix = '') => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name), name = prefix ? `${prefix}/${entry.name}` : entry.name;
      const stat = lstatSync(path);
      if (stat.isDirectory()) visit(path, name);
      else if (stat.isSymbolicLink()) result[name] = { type: 'symlink', target: readlinkSync(path) };
      else result[name] = { type: 'file', mode: stat.mode & 0o7777, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') };
    }
  };
  visit(root);
  return result;
}

function git(dir: string, ...args: string[]) {
  const result = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

const betterSqliteUrl = pathToFileURL(createRequire(import.meta.url).resolve('better-sqlite3')).href;

interface CliBehaviour {
  health?: number;
  activity?: number;
  versionExit?: number;
  /** 这个版本认识的最高迁移版本：启动时像真服务一样，库比它新就以 DATABASE_SCHEMA_TOO_NEW 退出，否则补上缺的迁移。 */
  knownSchema?: number;
  executeQueued?: boolean;
}

/** 假的 dist/cli.js：--version 前先加载 dep-a（它再加载 dep-b），否则起一个回答排空、任务数、健康检查的 HTTP 服务。 */
function cliSource(behaviour: CliBehaviour) {
  return `import a from 'dep-a';
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
if (process.argv.includes('--version')) { console.log('0.0.3'); process.exit(${behaviour.versionExit ?? 0}); }
${behaviour.knownSchema === undefined ? '' : `const { default: Database } = await import(${JSON.stringify(betterSqliteUrl)});
const db = new Database(process.argv[process.argv.indexOf('--database') + 1]);
db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
const applied = db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations').get().version;
if (applied > ${behaviour.knownSchema}) { console.error('DATABASE_SCHEMA_TOO_NEW'); process.exit(1); }
for (let version = applied + 1; version <= ${behaviour.knownSchema}; version++) db.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(version, 'test');
${behaviour.executeQueued ? `for (const task of db.prepare("SELECT id FROM tasks WHERE status = 'queued'").all()) {
  appendFileSync(process.argv[process.argv.indexOf('--database') + 1] + '.effects', task.id + '\\n');
  db.prepare("UPDATE tasks SET status = 'completed' WHERE id = ?").run(task.id);
}` : ''}
`}const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  const status = path === '/health' ? ${behaviour.health ?? 200} : path === '/api/system/activity' ? ${behaviour.activity ?? 200} : 200;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(path === '/health' ? { ok: status === 200, dep: a } : path === '/api/system/activity' ? { runningTasks: 0 } : { draining: true }));
}).listen(port, '127.0.0.1');
process.on('SIGTERM', () => process.exit(0));
`;
}

/** 检出目录模板：git init 和首次提交只做一次，每个用例复制一份。 */
const checkoutTemplate = mkdtempSync(join(tmpdir(), 'dutydeck-deploy-template-'));
let templateReady = false;
afterAll(() => { rmSync(checkoutTemplate, { recursive: true, force: true }); });

function fakeCheckout(root: string, behaviour: CliBehaviour = {}) {
  const template = join(checkoutTemplate, 'checkout');
  if (!templateReady) { buildCheckout(template); templateReady = true; }
  cpSync(template, root, { recursive: true, verbatimSymlinks: true });
  write(join(root, 'apps', 'server', 'dist', 'cli.js'), cliSource(behaviour));
  return root;
}

/** 按 pnpm 隔离布局造一个已构建的检出目录：dep-a 依赖 dep-b，dev-only 只是 devDependency。 */
function buildCheckout(root: string) {
  const server = join(root, 'apps', 'server');
  const store = join(root, 'node_modules', '.pnpm');
  write(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
  write(join(server, 'package.json'), JSON.stringify({ name: '@byted/dutydeck', version: '0.0.3', type: 'module', dependencies: { 'dep-a': '1.0.0' }, devDependencies: { 'dev-only': '1.0.0' } }));
  for (const [id, name, code] of [['dep-a@1.0.0', 'dep-a', "import b from 'dep-b'; export default `a+${b}`;"], ['dep-b@1.0.0', 'dep-b', "export default 'b';"], ['dev-only@1.0.0', 'dev-only', "export default 'dev';"]] as const) {
    write(join(store, id, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module', main: 'index.js' }));
    write(join(store, id, 'node_modules', name, 'index.js'), code);
  }
  link('../../dep-b@1.0.0/node_modules/dep-b', join(store, 'dep-a@1.0.0', 'node_modules', 'dep-b'));
  link('../dep-b@1.0.0/node_modules/dep-b', join(store, 'node_modules', 'dep-b'));
  link('../dev-only@1.0.0/node_modules/dev-only', join(store, 'node_modules', 'dev-only'));
  link('../../../node_modules/.pnpm/dep-a@1.0.0/node_modules/dep-a', join(server, 'node_modules', 'dep-a'));
  link('../../../node_modules/.pnpm/dev-only@1.0.0/node_modules/dev-only', join(server, 'node_modules', 'dev-only'));
  for (const output of BUILD_OUTPUTS) {
    if (output === 'dist/cli.js') continue;
    if (output === 'dist/internal-agent-cli.js') {
      write(join(server, output), "if (process.argv[2] === 'agent' && process.argv.includes('--help')) { console.log('QUICKSTART'); process.exit(0); } process.exit(1);\n");
      continue;
    }
    if (output === 'dist/builtin-plugins') mkdirSync(join(server, output), { recursive: true });
    else write(join(server, output), output === 'public/index.html' ? '<html></html>' : '');
  }
  write(join(server, 'src.txt'), 'v1');
  git(root, 'init', '-q');
  git(root, 'add', 'pnpm-workspace.yaml', 'apps/server/package.json', 'apps/server/src.txt');
  git(root, 'commit', '-q', '-m', 'initial');
}

/** 在同一检出里提交一次新改动并「重新构建」，得到一个新版本。 */
function nextCommit(root: string, behaviour: CliBehaviour = {}) {
  write(join(root, 'apps', 'server', 'src.txt'), String(Math.random()));
  git(root, 'commit', '-q', '-am', 'next');
  write(join(root, 'apps', 'server', 'dist', 'cli.js'), cliSource(behaviour));
}

async function freePort(): Promise<number> {
  return await new Promise(resolve => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => resolve(port));
    });
  });
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exited;
}

/** 可替换的进程管理：restart 停掉旧进程，再按 current 起一个新的。 */
function processService(releases: string, port: number, database: string) {
  let child: ChildProcess | undefined;
  const ran: string[] = [];
  return {
    ran,
    mainPid: async () => child && child.exitCode === null && child.signalCode === null ? child.pid : undefined,
    restart: async () => {
      if (child) await stop(child);
      ran.push(realpathSync(join(releases, 'current')));
      child = spawn(process.execPath, [realpathSync(join(releases, 'current', 'dist', 'cli.js')), '--port', String(port), '--database', database], { stdio: 'ignore' });
      return undefined;
    },
    stop: async () => {
      if (child) await stop(child);
      return undefined;
    }
  };
}

describe('部署窗口', () => {
  it('解析多段窗口，拒绝格式错误', () => {
    expect(parseDeployWindows('10:00-11:00, 16:00-17:30')).toEqual([{ start: 600, end: 660 }, { start: 960, end: 1050 }]);
    expect(parseDeployWindows('23:30-00:30')).toEqual([{ start: 1410, end: 30 }]);
    for (const bad of ['', '10-11', '10:00-10:00', '24:00-01:00', '10:00-11:60', '10:00-11:00,oops']) expect(parseDeployWindows(bad)).toBeUndefined();
  });

  it('按 Asia/Shanghai（UTC+8）判断，结束时刻不含在内，支持跨零点', () => {
    const windows = parseDeployWindows('10:00-11:00,16:00-17:00')!;
    expect(shanghaiMinuteOfDay(new Date('2026-09-25T02:00:00Z'))).toBe(600);
    expect(withinDeployWindow(windows, new Date('2026-09-25T02:00:00Z'))).toBe(true);
    expect(withinDeployWindow(windows, new Date('2026-09-25T02:59:59Z'))).toBe(true);
    expect(withinDeployWindow(windows, new Date('2026-09-25T03:00:00Z'))).toBe(false);
    expect(withinDeployWindow(windows, new Date('2026-09-25T08:30:00Z'))).toBe(true);
    const overnight = parseDeployWindows('23:30-00:30')!;
    expect(withinDeployWindow(overnight, new Date('2026-09-25T16:10:00Z'))).toBe(true);
    expect(withinDeployWindow(overnight, new Date('2026-09-25T15:00:00Z'))).toBe(false);
  });
});

describe('生产依赖资产过滤', () => {
  it.each([
    ['dep-a', 'index.d.ts', false],
    ['dep-a', 'nested/index.d.cts', false],
    ['dep-a', 'nested/index.d.mts', false],
    ['dep-a', 'index.d.ts.map', false],
    ['dep-a', 'nested/index.d.cts.map', false],
    ['dep-a', 'nested/index.d.mts.map', false],
    ['dep-a', 'index.js.map', true],
    ['fastify', 'test', false],
    ['fastify', 'docs/Reference/Server.md', false],
    ['fastify', 'examples/example.js', false],
    ['pino', 'benchmarks/basic.js', false],
    ['fast-json-stringify', 'benchmark/index.js', false],
    ['fastify', 'lib/test/index.js', true],
    ['fastify', 'test.js', true],
    ['fastify', 'LICENSE', true],
    ['dep-a', 'test/index.js', true],
    ['@larksuiteoapi/node-sdk', 'es/index.js', false],
    ['@larksuiteoapi/node-sdk', 'types/runtime.js', false],
    ['@larksuiteoapi/node-sdk', 'lib/index.js', true],
    ['@larksuiteoapi/node-sdk', 'lib/index.js.map', true],
    ['@larksuiteoapi/node-sdk', 'nested/es/index.js', true],
    ['@larksuiteoapi/node-sdk', 'esque/index.js', true],
    ['dep-a', 'es/index.js', true],
    ['dep-a', 'types/runtime.js', true],
    ['better-sqlite3', 'deps/sqlite3/sqlite3.c', false],
    ['better-sqlite3', 'deps/sqlite3/sqlite3.h', true],
    ['better-sqlite3', 'build/Release/better_sqlite3.node', true],
    ['dep-a', 'deps/sqlite3/sqlite3.c', true],
    ['dep-a', 'prebuilds/win32-x64/pty.node', true],
    ['dep-a', 'third_party/conpty/conpty.dll', true]
  ] as const)('%s 的 %s', (packageName, path, kept) => {
    expect(keepProductionDependencyAsset(packageName, path, 'linux', 'x64')).toBe(kept);
  });

  it.each([
    { platform: 'linux', arch: 'x64' },
    { platform: 'linux', arch: 'arm64' },
    { platform: 'darwin', arch: 'arm64' },
    { platform: 'win32', arch: 'x64' },
    { platform: 'win32', arch: 'arm64' }
  ] as const)('node-pty 只保留 $platform-$arch 的 prebuild，并仅在 Windows 保留 ConPTY', ({ platform, arch }) => {
    const current = `${platform}-${arch}`;
    for (const candidate of ['linux-x64', 'linux-arm64', 'darwin-arm64', 'win32-x64', 'win32-arm64']) {
      expect(keepProductionDependencyAsset('node-pty', `prebuilds/${candidate}/pty.node`, platform, arch)).toBe(candidate === current);
    }
    expect(keepProductionDependencyAsset('node-pty', `prebuilds/${current}/spawn-helper`, platform, arch)).toBe(true);
    expect(keepProductionDependencyAsset('node-pty', `prebuilds/${current}/conpty/OpenConsole.exe`, platform, arch)).toBe(true);
    expect(keepProductionDependencyAsset('node-pty', 'build/Release/pty.node', platform, arch)).toBe(true);
    expect(keepProductionDependencyAsset('node-pty', 'build/Debug/pty.node', platform, arch)).toBe(true);
    expect(keepProductionDependencyAsset('node-pty', 'third_party/conpty/1.0/win10-x64/conpty.dll', platform, arch)).toBe(platform === 'win32');
    expect(keepProductionDependencyAsset('node-pty', 'third_party/conpty-extra/keep', platform, arch)).toBe(true);
  });
});

describe('dutydeck deploy', () => {
  let tmp: string;
  let source: string;
  let releases: string;
  let bot: string;
  let database: string;
  let port: number;
  let service: ReturnType<typeof processService>;
  const info = vi.fn();
  const warn = vi.fn();
  const children: ChildProcess[] = [];

  beforeEach(async () => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), 'dutydeck-deploy-')));
    source = fakeCheckout(join(tmp, 'checkout'));
    bot = join(tmp, 'bot');
    releases = join(bot, '.dutydeck', 'releases');
    database = join(bot, 'dutydeck.db');
    mkdirSync(bot, { recursive: true });
    const db = new Database(database);
    db.exec("CREATE TABLE configs (key TEXT PRIMARY KEY, value TEXT); INSERT INTO configs VALUES ('marker', 'before-deploy');");
    db.close();
    port = await freePort();
    writeFileSync(join(bot, 'deployment.json'), JSON.stringify({ address: `http://127.0.0.1:${port}`, databasePath: database, keep: 'me' }));
    service = processService(releases, port, database);
    info.mockClear();
    warn.mockClear();
  });

  afterEach(async () => {
    for (const child of children.splice(0)) await stop(child);
    await service.stop();
    rmSync(tmp, { recursive: true, force: true });
  });

  // 健康检查与排空等待在产品里按秒轮询；这里用真实时钟、缩短每次等待，截止时间与判定不变。
  const shortSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, Math.min(ms, 20)));
  const deps = (extra: Partial<DeployDeps> = {}): DeployDeps => ({ service, checkSqlite: passingSqlite, readToken: () => undefined, info, warn, healthTimeoutMs: 10_000, env: {}, sleep: shortSleep, ...extra });

  /** 新版明确答失败后把时钟拨过截止时间，不用真等超时；进程没起来（连接失败）时照常轮询，回滚后的健康检查重新算截止时间。 */
  const healthFailsFast = (extra: Partial<DeployDeps> = {}): Partial<DeployDeps> => {
    let skipped = 0;
    const inner = extra.fetch ?? fetch;
    return { ...extra, now: () => Date.now() + skipped, fetch: (async (url, init) => {
      const response = await inner(url, init);
      if (new URL(String(url)).pathname === '/health' && !response.ok) skipped += 60_000;
      return response;
    }) as typeof fetch };
  };

  async function owner(stage: string) {
    const messages: Array<{ type: string; result?: DeployResult; message?: string }> = [];
    const child = fork(await deployOwner.path(), [source, bot, releases, stage], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc']
    });
    children.push(child);
    let stderr = ''; child.stderr!.on('data', chunk => { stderr += chunk; });
    child.on('message', message => messages.push(message as typeof messages[number]));
    const wait = async (type: string) => { await vi.waitFor(() => {
      expect(messages.find(message => message.type === 'error'), stderr).toBeUndefined();
      expect(type === 'locked' && stage === 'no-restart' ? existsSync(join(bot, `locked-${child.pid}`)) : messages.some(message => message.type === type), stderr).toBe(true);
    }, { timeout: 10_000 }); };
    await wait('ready');
    child.send('start');
    return { child, wait, release: () => child.send('release'), result: async () => { await wait('result'); return messages.find(message => message.type === 'result')!.result!; } };
  }

  const lastDeployment = () => {
    const deployments = join(bot, '.dutydeck', 'deployments');
    const latest = readdirSync(deployments).filter(name => name !== 'units').sort().at(-1)!;
    return JSON.parse(readFileSync(join(deployments, latest, 'manifest.json'), 'utf8'));
  };

  it('激活前拒绝缺失的动态或 minified 静态 chunk，current 保持指向旧版本', async () => {
    const initial = await runDeploy({ source, runtime: bot, restart: false }, deps());
    expect(initial, initial.error).toMatchObject({ ok: true, status: 'staged' });
    const previous = realpathSync(join(releases, 'current'));
    nextCommit(source);
    const cli = join(source, 'apps/server/dist/cli.js');
    writeFileSync(cli, `${readFileSync(cli, 'utf8')}\nif (process.argv.includes('--load-service')) await import('./chunk-deferred.js');\nimport{deferred}from"./chunk-static-missing.js";\n`);
    for (const name of ['chunk-deferred.js', 'chunk-static-missing.js']) {
      write(join(source, 'apps/server/dist', name), 'export const deferred = true;\n');
      rmSync(join(source, 'apps/server/dist', name));
    }
    const result = await runDeploy({ source, runtime: bot, restart: false }, deps());
    expect(result).toMatchObject({ ok: false, status: 'failed', error: expect.stringContaining('chunk-deferred.js') });
    expect(result.error).toContain('chunk-static-missing.js');
    expect(result.error).toContain('相对 import 闭包不完整');
    expect(realpathSync(join(releases, 'current'))).toBe(previous);
    expect(existsSync(result.release!)).toBe(false);
    expect(service.ran).toEqual([]);
  });

  it('staged release 不复制已改为开发依赖的 acpx 和 drizzle-orm', async () => {
    const manifestPath = join(source, 'apps/server/package.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.devDependencies = { ...manifest.devDependencies, acpx: '0.13.0', 'drizzle-orm': '0.44.2' };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const result = await runDeploy({ source, runtime: bot, restart: false }, deps());
    expect(result, result.error).toMatchObject({ ok: true, status: 'staged' });
    expect(existsSync(join(result.release!, 'node_modules/acpx'))).toBe(false);
    expect(existsSync(join(result.release!, 'node_modules/drizzle-orm'))).toBe(false);
  });

  it('生产依赖只裁已知的非运行时资产，保留其余内容及元数据', async () => {
    const store = join(source, 'node_modules', '.pnpm');
    const serverModules = join(source, 'apps', 'server', 'node_modules');
    const manifestPath = join(source, 'apps', 'server', 'package.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    Object.assign(manifest.dependencies, { '@larksuiteoapi/node-sdk': '1.0.0', 'better-sqlite3': '1.0.0', 'node-pty': '1.0.0' });
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const addPackage = (id: string, name: string, files: Record<string, string>) => {
      const root = join(store, id, 'node_modules', name);
      write(join(root, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'lib/index.js' }));
      for (const [path, content] of Object.entries(files)) write(join(root, path), content);
      const linkPath = join(serverModules, name);
      link(relative(dirname(linkPath), root), linkPath);
    };
    const depA = 'dep-a@1.0.0', depB = 'dep-b@1.0.0';
    const lark = '@larksuiteoapi+node-sdk@1.0.0', larkName = '@larksuiteoapi/node-sdk';
    const sqlite = 'better-sqlite3@1.0.0', sqliteName = 'better-sqlite3';
    const pty = 'node-pty@1.0.0', ptyName = 'node-pty';
    const current = `${process.platform}-${process.arch}`, other = current === 'linux-x64' ? 'win32-x64' : 'linux-x64';
    const depARoot = join(store, depA, 'node_modules', 'dep-a');
    for (const path of ['index.d.ts', 'index.d.cts', 'index.d.mts', 'index.d.ts.map', 'index.js.map', 'nested/index.d.ts', 'es/index.js', 'types/runtime.js', 'prebuilds/win32-x64/keep', 'third_party/conpty/keep', 'bin/spawn-helper']) {
      write(join(depARoot, path), path);
    }
    chmodSync(join(depARoot, 'bin/spawn-helper'), 0o755);
    link('index.js', join(depARoot, 'alias.js'));
    write(join(store, depB, 'node_modules', 'dep-b', 'index.d.ts'), 'declare const value: string;');
    write(join(store, depB, 'node_modules', 'dep-b', 'index.js.map'), '{"version":3}');
    addPackage(lark, larkName, {
      'lib/index.js': 'module.exports = { Client: class {} };\n',
      'lib/index.js.map': '{"version":3}',
      'lib/index.d.ts': 'export class Client {}',
      'es/index.js': 'export class Client {}',
      'types/runtime.js': 'module.exports = {};',
      'types/index.d.ts': 'export class Client {}',
      'nested/es/keep.js': 'export const kept = true;',
      'LICENSE': 'license'
    });
    addPackage(sqlite, sqliteName, {
      'lib/index.js': 'module.exports = {};',
      'deps/sqlite3/sqlite3.c': 'compilation input',
      'deps/sqlite3/sqlite3.h': 'header',
      'deps/sqlite3/sqlite3ext.h': 'extension header',
      'build/Release/better_sqlite3.node': 'release-native',
      'LICENSE': 'license'
    });
    addPackage(pty, ptyName, {
      'lib/index.js': 'module.exports = {};',
      'lib/index.js.map': '{"version":3}',
      [`prebuilds/${current}/pty.node`]: 'current-native',
      [`prebuilds/${current}/spawn-helper`]: 'current-helper',
      [`prebuilds/${current}/conpty/OpenConsole.exe`]: 'current-conpty',
      [`prebuilds/${other}/pty.node`]: 'other-native',
      [`prebuilds/${other}/conpty/conpty.dll`]: 'other-conpty',
      'third_party/conpty/1.0/win10-x64/conpty.dll': 'conpty-source',
      'build/Release/pty.node': 'release-native',
      'build/Debug/pty.node': 'debug-native',
      'typings/node-pty.d.ts': 'export {};',
      'LICENSE': 'license'
    });
    chmodSync(join(store, pty, 'node_modules', ptyName, `prebuilds/${current}/spawn-helper`), 0o755);

    const ids = [depA, depB, lark, sqlite, pty];
    const inventory = (root: string) => Object.assign({}, ...ids.map(id => Object.fromEntries(
      Object.entries(assetManifest(join(root, id))).map(([path, value]) => [`${id}/${path}`, value])
    ))) as Record<string, AssetEntry>;
    const baseline = inventory(store);
    const key = (id: string, name: string, path: string) => `${id}/node_modules/${name}/${path}`;
    const omitted = [
      ...['index.d.ts', 'index.d.cts', 'index.d.mts', 'index.d.ts.map', 'nested/index.d.ts'].map(path => key(depA, 'dep-a', path)),
      key(depB, 'dep-b', 'index.d.ts'),
      ...['lib/index.d.ts', 'es/index.js', 'types/runtime.js', 'types/index.d.ts'].map(path => key(lark, larkName, path)),
      key(sqlite, sqliteName, 'deps/sqlite3/sqlite3.c'),
      key(pty, ptyName, `prebuilds/${other}/pty.node`),
      key(pty, ptyName, `prebuilds/${other}/conpty/conpty.dll`),
      key(pty, ptyName, 'typings/node-pty.d.ts'),
      ...(process.platform === 'win32' ? [] : [key(pty, ptyName, 'third_party/conpty/1.0/win10-x64/conpty.dll')])
    ];
    expect(Object.keys(baseline)).toEqual(expect.arrayContaining(omitted));

    const result = await runDeploy({ source, runtime: bot, restart: false }, deps());

    expect(result, result.error).toMatchObject({ ok: true, status: 'staged' });
    const copied = inventory(join(result.release!, 'node_modules', '.pnpm'));
    const expected = Object.fromEntries(Object.entries(baseline).filter(([path]) => !omitted.includes(path)));
    expect(copied).toEqual(expected);
    expect(inventory(store)).toEqual(baseline);
    expect(lstatSync(join(result.release!, 'node_modules', '.pnpm', depA, 'node_modules', 'dep-a', 'bin', 'spawn-helper')).mode & 0o777).toBe(0o755);
    expect(existsSync(join(result.release!, 'node_modules', '.pnpm', lark, 'node_modules', larkName, 'es'))).toBe(false);
    expect(existsSync(join(result.release!, 'node_modules', '.pnpm', lark, 'node_modules', larkName, 'types'))).toBe(false);
    expect(existsSync(join(result.release!, 'node_modules', '.pnpm', pty, 'node_modules', ptyName, 'prebuilds', other))).toBe(false);
    if (process.platform !== 'win32') expect(existsSync(join(result.release!, 'node_modules', '.pnpm', pty, 'node_modules', ptyName, 'third_party', 'conpty'))).toBe(false);
  });

  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)('排空后被 %s 打断：写失败清单、立即退出排空再退出进程', async signal => {
    const deploying = await owner('abort');
    await deploying.wait('locked'); // 已排空，卡在备份里
    const exited = new Promise<number | null>(resolve => deploying.child.once('exit', code => resolve(code)));
    deploying.child.kill(signal);
    expect(await exited).toBe(128 + osConstants.signals[signal]);
    expect(readFileSync(join(bot, 'drain-calls'), 'utf8').trim().split('\n').at(-1)).toBe('false');
    expect(lastDeployment()).toMatchObject({
      created_by: 'dutydeck deploy', status: 'failed', aborted_by: signal, error: expect.stringContaining(signal), completed_at: expect.any(String)
    });
    expect(existsSync(join(releases, 'current'))).toBe(false);
  });

  it('备份收尾时被打断：不再切换版本或重启，退出排空后结束进程', async () => {
    const deploying = await owner('abort-after-backup');
    const exited = new Promise<number | null>(resolve => deploying.child.once('exit', code => resolve(code)));
    expect(await exited).toBe(128 + osConstants.signals.SIGTERM);
    expect(readFileSync(join(bot, 'drain-calls'), 'utf8').trim().split('\n')).toEqual(['true', 'false']);
    expect(existsSync(join(bot, 'restart-calls'))).toBe(false);
    expect(existsSync(join(releases, 'current'))).toBe(false);
    expect(lastDeployment()).toMatchObject({ status: 'failed', aborted_by: 'SIGTERM' });
  });

  it('切换后重启抛异常：写失败清单并退出排空，异常照常抛出', async () => {
    await runDeploy({ source, runtime: bot }, deps());
    nextCommit(source);
    const requests = recordRequests();
    await expect(runDeploy({ source, runtime: bot }, deps({
      fetch: requests.fetch, now: () => Date.now() + 1000, // 与上一份记录不落在同一秒
      service: { ...service, restart: async () => { throw new Error('systemctl 无响应'); } }
    }))).rejects.toThrow('systemctl 无响应');
    expect(requests.calls.filter(call => call.includes('/api/system/drain')).at(-1)).toBe('drain /api/system/drain false');
    expect(lastDeployment()).toMatchObject({ status: 'failed', error: expect.stringContaining('systemctl 无响应') });
  }, 60_000);

  it('部署记录里只留最新 2 份数据库备份，更早的记录保留 manifest', async () => {
    const results: DeployResult[] = [];
    for (let index = 0; index < 3; index++) {
      if (index) nextCommit(source);
      // 记录目录按秒命名并排序：每次部署的时钟前移 1 秒，保证新旧顺序不取决于同一秒内的 commit。
      const result = await runDeploy({ source, runtime: bot }, deps({ now: () => Date.now() + index * 1000 }));
      expect(result, result.error).toMatchObject({ ok: true, status: 'deployed' });
      results.push(result);
    }
    const backups = results.map(result => JSON.parse(readFileSync(result.manifest!, 'utf8')).database_backup as string);
    expect(backups.map(file => existsSync(file))).toEqual([false, true, true]);
    expect(results[2]!.prunedRecords!.removed).toEqual([`${basename(dirname(backups[0]!))}/dutydeck.db`]);
    expect(existsSync(results[0]!.manifest!)).toBe(true);
  }, 60_000);

  it('同一发布根依次部署多个 unit：每个 unit 各留自己最新 2 份数据库备份', async () => {
    const units = await Promise.all(['web', 'cli-a'].map(async name => {
      const root = join(tmp, name), unitDatabase = join(root, 'dutydeck.db'), unitPort = await freePort();
      mkdirSync(root, { recursive: true });
      const db = new Database(unitDatabase);
      db.exec('CREATE TABLE configs (key TEXT PRIMARY KEY, value TEXT)');
      db.close();
      writeFileSync(join(root, 'deployment.json'), JSON.stringify({ unit: `dutydeck-${name}.service`, address: `http://127.0.0.1:${unitPort}`, databasePath: unitDatabase }));
      return { root, service: processService(releases, unitPort, unitDatabase), backups: [] as string[] };
    }));
    try {
      for (let round = 0; round < 3; round++) {
        if (round) nextCommit(source);
        for (const unit of units) {
          // 记录目录按秒命名并排序：每轮时钟前移 1 秒，保证新旧顺序不取决于同一秒内的 commit。
          const result = await runDeploy({ source, runtime: unit.root, releases }, deps({ service: unit.service, now: () => Date.now() + round * 1000 }));
          expect(result, result.error).toMatchObject({ ok: true, status: 'deployed' });
          unit.backups.push(JSON.parse(readFileSync(result.manifest!, 'utf8')).database_backup);
        }
      }
      for (const unit of units) expect(unit.backups.map(file => existsSync(file))).toEqual([false, true, true]);
    } finally {
      for (const unit of units) await unit.service.stop();
    }
  }, 120_000);

  it('拿不到健康检查地址或数据库路径时拒绝部署：不切 current，也不重启', async () => {
    for (const deployment of [{ databasePath: database }, { address: `http://127.0.0.1:${port}` }]) {
      writeFileSync(join(bot, 'deployment.json'), JSON.stringify(deployment));
      const restart = vi.fn(service.restart);
      const result = await runDeploy({ source, runtime: bot }, deps({ service: { ...service, restart } }));
      expect(result).toMatchObject({ ok: false, status: 'refused', error: expect.stringContaining('address' in deployment ? '数据库路径' : '健康检查地址') });
      expect(restart).not.toHaveBeenCalled();
      expect(existsSync(join(releases, 'current'))).toBe(false);
    }
    expect(existsSync(join(bot, '.dutydeck', 'deployments'))).toBe(false);
  });

  it.each(['read', 'restart', 'health', 'rollback'])('独立进程在 %s 阶段持有同根锁，完成后释放', async stage => {
    const first = await owner(stage);
    await first.wait('locked');
    try {
      const result = await runDeploy({ source, runtime: bot, restart: false }, deps());
      expect(result).toMatchObject({ status: 'refused', error: expect.stringContaining('正在') });
      expect(await runDeployPrune({ releases }, deps())).toMatchObject({ ok: false, error: expect.stringContaining('正在') });
      expect(service.ran).toEqual([]);
    } finally { first.release(); }
    expect(await first.result()).toMatchObject({ status: stage === 'rollback' ? 'failed' : 'deployed' });
    expect(await runDeploy({ source, runtime: bot, restart: false }, deps())).toMatchObject({ status: 'staged' });
    expect(existsSync(join(releases, '.deploy-lock.sqlite'))).toBe(true);
  });

  it.each(['restart', 'prune', 'no-restart'])('持锁 %s 进程被 SIGKILL 后新进程立即恢复部署，不删除锁文件', async stage => {
    if (stage === 'prune') {
      expect(await runDeploy({ source, runtime: bot, restart: false }, deps())).toMatchObject({ ok: true });
      oldReleases(7);
    }
    const first = await owner(stage);
    await first.wait('locked');
    expect(await runDeploy({ source, runtime: bot, restart: false }, deps())).toMatchObject({ status: 'refused' });
    await stop(first.child);
    expect(existsSync(join(releases, '.deploy-lock.sqlite'))).toBe(true);
    const next = await owner('staged');
    expect(await next.result()).toMatchObject({ status: 'staged' });
  });

  it.each(['copy', 'health', 'rollback'])('%s 异常也释放部署锁，随后能重试', async stage => {
    if (stage === 'rollback') expect(await runDeploy({ source, runtime: bot, restart: false }, deps())).toMatchObject({ ok: true });
    const broken = {
      mainPid: async () => undefined,
      restart: async () => { if (stage === 'health') throw new Error('restart failed'); return undefined; },
      stop: async () => undefined
    };
    if (stage === 'copy') {
      const dependency = join(source, 'apps/server/node_modules/dep-a');
      const original = readlinkSync(dependency);
      rmSync(dependency);
      symlinkSync(join(tmp, 'missing'), dependency);
      expect(await runDeploy({ source, runtime: bot, restart: false }, deps())).toMatchObject({ status: 'failed', error: expect.stringContaining('复制') });
      rmSync(dependency);
      symlinkSync(original, dependency);
    } else if (stage === 'health') {
      await expect(runDeploy({ source, runtime: bot }, deps({ service: broken }))).rejects.toThrow('restart failed');
    } else {
      let pid: number | undefined, clock = Date.now();
      await expect(runDeploy({ source, runtime: bot }, deps({
        service: { ...broken, mainPid: async () => pid, restart: async () => { pid = 1_000_000; }, stop: async () => { pid = undefined; } },
        healthTimeoutMs: 1, now: () => clock, sleep: async () => { clock += 10; },
        fetch: async () => Response.json({ ok: false }, { status: 503 }),
        info: text => { if (text.startsWith('服务已停止，数据库 schema 兼容')) throw new Error('rollback failed'); }
      }))).rejects.toThrow('rollback failed');
    }
    expect(await runDeploy({ source, runtime: bot, restart: false }, deps())).toMatchObject({ status: 'staged' });
  });

  it('共享 releases 的不同 unit 部署互斥，别名、no-restart 与手工 prune 也不能越过持锁部署', async () => {
    let entered!: () => void, resume!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const pending = runDeploy({ source, runtime: bot, unit: 'a.service' }, deps({ service: {
      ...service,
      restart: async () => { entered(); await gate; return service.restart(); }
    } }));
    await ready;
    const current = realpathSync(join(releases, 'current'));
    const alias = join(tmp, 'releases-alias');
    symlinkSync(releases, alias);
    const untouched = { mainPid: vi.fn(async () => undefined), restart: vi.fn(async () => undefined), stop: vi.fn(async () => undefined) };
    try {
      for (const root of [releases, alias]) for (const restart of [true, false]) {
        const contender = await runDeploy({ source, releases: root, unit: 'b.service', restart }, deps({ service: untouched }));
        expect(contender).toMatchObject({ status: 'refused', error: expect.stringContaining('正在') });
      }
      for (const dryRun of [true, false]) {
        expect(await runDeployPrune({ releases: alias, dryRun }, deps())).toMatchObject({ ok: false, error: expect.stringContaining('正在') });
      }
      expect(realpathSync(join(releases, 'current'))).toBe(current);
      expect(untouched.mainPid).not.toHaveBeenCalled();
      expect(untouched.restart).not.toHaveBeenCalled();
      expect(untouched.stop).not.toHaveBeenCalled();
      const independent = await runDeploy({ source, releases: join(tmp, 'independent/releases'), restart: false }, deps());
      expect(independent).toMatchObject({ ok: true, status: 'staged' });
    } finally { resume(); await pending; }
    const first = await pending;
    expect(first).toMatchObject({ ok: true, status: 'deployed' });
    expect(service.ran).toEqual([first.release]);
    expect(await runDeployPrune({ releases, dryRun: true }, deps())).toMatchObject({ ok: true });
    expect(await runDeploy({ source, runtime: bot, restart: false }, deps())).toMatchObject({ ok: true, previousRelease: first.release });
  });

  it('复制出只含生产依赖、脱离源检出也能加载的发布目录，排空、备份后切换 current，重启并通过健康检查', async () => {
    const first = await runDeploy({ source, runtime: bot }, deps());
    expect(first, first.error).toMatchObject({ ok: true, status: 'deployed' });
    expect(first.previousRelease).toBeUndefined();
    expect(realpathSync(join(releases, 'current'))).toBe(first.release);
    expect(readlinkSync(join(releases, 'current'))).not.toMatch(/^\//);
    expect(existsSync(join(first.release!, 'node_modules', 'dep-a'))).toBe(true);
    expect(existsSync(join(first.release!, 'node_modules', '.pnpm', 'dep-b@1.0.0'))).toBe(true);
    expect(existsSync(join(first.release!, 'node_modules', '.pnpm', 'dev-only@1.0.0'))).toBe(false);
    expect(existsSync(join(first.release!, 'node_modules', '.pnpm', 'node_modules', 'dev-only'))).toBe(false);

    nextCommit(source);
    const second = await runDeploy({ source, runtime: bot }, deps());
    expect(second, second.error).toMatchObject({ ok: true, status: 'deployed', previousRelease: first.release });
    expect(realpathSync(join(releases, 'current'))).toBe(second.release);
    expect(service.ran).toEqual([first.release, second.release]);
    expect(second.pid).toBe(await service.mainPid());
    expect(info).toHaveBeenCalledWith(expect.stringContaining('排空'));
    expect(second.pruned).toEqual({ removed: [], inUse: [], freedBytes: 0 });
    expect(second.prunedRecords).toEqual({ removed: [], freedBytes: 0 });

    const manifest = JSON.parse(readFileSync(second.manifest!, 'utf8'));
    expect(manifest).toMatchObject({
      created_by: 'dutydeck deploy', status: 'deployed', commit: git(source, 'rev-parse', 'HEAD'), release: second.release, previous_release: first.release,
      new_cli_sha256: expect.stringMatching(/^[0-9a-f]{64}$/), previous_cli_sha256: expect.stringMatching(/^[0-9a-f]{64}$/), previous_pid: expect.any(Number), new_pid: second.pid
    });
    expect(dirname(second.manifest!)).toBe(join(bot, '.dutydeck', 'deployments', manifest.release.split('/').at(-1)));
    const backup = new Database(manifest.database_backup, { readonly: true });
    expect(backup.prepare('SELECT value FROM configs WHERE key = ?').get('marker')).toEqual({ value: 'before-deploy' });
    backup.close();
    const deployment = JSON.parse(readFileSync(join(bot, 'deployment.json'), 'utf8'));
    expect(deployment).toMatchObject({ keep: 'me', commit: manifest.commit, release: second.release, runtimePath: join(releases, 'current'), deploymentRecord: second.manifest });

    // 源检出挪走后，发布目录仍能独立加载依赖。
    renameSync(source, `${source}-moved`);
    const version = spawnSync(process.execPath, [join(releases, 'current', 'dist', 'cli.js'), '--version'], { encoding: 'utf8' });
    expect(version.stdout.trim()).toBe('0.0.3');
  }, 60_000);

  it.each(['none', 'injected', 'locked'] as const)('WAL 库备份不阻塞写入者，快照含已提交写入，结束后释放读连接（中途失败：%s）', async failure => {
    const writer = new Database(database, { timeout: 0 });
    writer.pragma('journal_mode = WAL');
    writer.pragma('wal_autocheckpoint = 0');
    writer.exec("CREATE TABLE payload (data BLOB); INSERT INTO configs VALUES ('stamp', '0'), ('during', '0');");
    const insert = writer.prepare('INSERT INTO payload VALUES (zeroblob(4096))');
    writer.transaction(() => { for (let i = 0; i < 2048; i++) insert.run(); })();
    writer.pragma('wal_checkpoint(TRUNCATE)');
    // 已提交、只在 WAL 里的写入；locked 时写入者改持排他锁，备份连接一开始读就真实失败。
    if (failure === 'locked') writer.pragma('locking_mode = EXCLUSIVE');
    writer.prepare("UPDATE configs SET value = '1' WHERE key = 'stamp'").run();
    const during = writer.prepare("UPDATE configs SET value = ? WHERE key = 'during'");
    const driver = join(tmp, 'backup-probe-driver.cjs');
    writeFileSync(driver, BACKUP_PROBE_DRIVER);
    const state = new Int32Array(new SharedArrayBuffer(16));
    const events: string[] = [];
    let writes = 0;
    let exitCode: number | undefined;
    backupProbe.next = {
      // locked 时备份连接不必等 SQLite 默认的 5 秒才失败。
      workerData: original => ({ ...original, driver, probe: { driver: original?.driver, state: state.buffer, fail: failure === 'injected', open: failure === 'locked' ? { timeout: 0 } : {} } }),
      attach: worker => {
        worker.on('message', (reader: { open: boolean; readonly: boolean }) => {
          // 备份线程的只读连接已打开、停在 VACUUM INTO 之前：写入者（timeout 0，被锁住会直接抛错）此刻必须能提交。
          events.push(`reader ${reader.open ? 'open' : 'closed'}${reader.readonly ? ' readonly' : ''}`);
          try { during.run(String(++writes)); events.push('writer committed'); }
          catch (error) { events.push(`writer blocked: ${error}`); }
          finally { Atomics.store(state, 0, 1); Atomics.notify(state, 0); }
        });
        worker.once('exit', code => { exitCode = code; });
      }
    };
    try {
      const result = await runDeploy({ source, runtime: bot }, deps());
      expect(backupProbe.next).toBeUndefined();
      expect(events).toEqual(['reader open readonly', 'writer committed']);
      // 线程已退出；连接只打开一次，写入后仍打开，随后关闭；没有残留临时文件。
      expect(exitCode).toBe(failure === 'none' ? 0 : 1);
      expect([...state.subarray(1)]).toEqual([1, 1, 1]);
      expect(readdirSync(dirname(result.manifest!)).filter(name => name.endsWith('.tmp'))).toEqual([]);
      if (failure !== 'none') {
        expect(result).toMatchObject({ ok: false, status: 'failed' });
        expect(result.error).toContain(failure === 'injected' ? 'injected backup failure' : 'database is locked');
        expect(existsSync(join(releases, 'current'))).toBe(false);
        if (failure === 'locked') writer.pragma('locking_mode = NORMAL');
      } else {
        expect(result, result.error).toMatchObject({ ok: true, status: 'deployed' });
        const manifest = JSON.parse(readFileSync(result.manifest!, 'utf8'));
        const backup = new Database(manifest.database_backup, { readonly: true });
        try {
          expect(backup.pragma('integrity_check', { simple: true })).toBe('ok');
          expect(backup.prepare('SELECT COUNT(*) FROM payload').pluck().get()).toBe(2048);
          // 只在 WAL 里的提交和备份连接打开期间的提交都在快照里。
          expect(backup.prepare("SELECT value FROM configs WHERE key = 'stamp'").pluck().get()).toBe('1');
          expect(backup.prepare("SELECT value FROM configs WHERE key = 'during'").pluck().get()).toBe('1');
        } finally { backup.close(); }
      }
      expect(writer.prepare("SELECT value FROM configs WHERE key = 'stamp'").pluck().get()).toBe('1');
      expect(writer.prepare("SELECT value FROM configs WHERE key = 'during'").pluck().get()).toBe(String(writes));
      expect(writer.pragma('wal_checkpoint(TRUNCATE)')).toEqual([{ busy: 0, log: 0, checkpointed: 0 }]);
    } finally {
      backupProbe.next = undefined;
      writer.close();
    }
  });

  it('新版本健康检查不过时切回上一版并重启', async () => {
    const first = await runDeploy({ source, runtime: bot }, deps());
    expect(first.ok).toBe(true);
    nextCommit(source, { health: 503 });

    const broken = await runDeploy({ source, runtime: bot }, deps(healthFailsFast()));

    expect(broken).toMatchObject({ ok: false, status: 'rolled_back', previousRelease: first.release });
    expect(broken.error).toContain('HTTP 503');
    expect(realpathSync(join(releases, 'current'))).toBe(first.release);
    expect(service.ran).toEqual([first.release, broken.release, first.release]);
    // 库的迁移版本没变：只切回可执行文件，不动数据库
    expect(JSON.parse(readFileSync(broken.manifest!, 'utf8'))).toMatchObject({ status: 'rolled_back', new_pid: await service.mainPid(), database_restored: false });
    // deployment.json 仍记着上一版
    expect(JSON.parse(readFileSync(join(bot, 'deployment.json'), 'utf8')).release).toBe(first.release);
    expect(info).toHaveBeenCalledWith(expect.stringContaining('切回'));
    // 回滚后不清理旧发布目录和部署记录
    expect(broken.pruned).toBeUndefined();
    expect(broken.prunedRecords).toBeUndefined();
  }, 60_000);

  /** 记下每个请求发生在哪个阶段；排空请求带上 draining 的值。 */
  function recordRequests() {
    const calls: string[] = [];
    const recorder = { phase: 'drain', calls, fetch: (async (url, init) => {
      const path = new URL(String(url)).pathname;
      const body = path === '/api/system/drain' ? ` ${JSON.parse(String(init?.body)).draining}` : '';
      calls.push(`${recorder.phase} ${path}${body}`);
      return await fetch(url, init);
    }) as typeof fetch };
    return recorder;
  }

  it('从排空起一直续租到旧进程退出：备份、切换、重启期间都续租，旧进程退出后不再续到新进程上', async () => {
    await runDeploy({ source, runtime: bot }, deps());
    nextCommit(source);
    const requests = recordRequests();
    const tick = async (intervals: number) => {
      vi.advanceTimersByTime(intervals * DRAIN_INTERVAL_MS);
      await new Promise(resolve => setTimeout(resolve, 100));
    };
    const slowRestart = {
      ...service,
      restart: async () => {
        requests.phase = 'restart';
        await tick(1); // 停旧进程之前
        const error = await service.restart();
        requests.phase = 'after-restart';
        await tick(3); // 旧进程已退出，新进程在跑
        return error;
      }
    };
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const result = await runDeploy({ source, runtime: bot }, deps({
        service: slowRestart,
        fetch: requests.fetch,
        backupDatabase: async () => { requests.phase = 'backup'; await tick(3); } // 相当于备份跑了 15 秒
      }));
      expect(result, result.error).toMatchObject({ ok: true, status: 'deployed' });
    } finally {
      vi.useRealTimers();
    }
    // 备份期间 3 次定时续租，加上切换前复核时的 1 次。
    expect(requests.calls.filter(call => call === 'backup /api/system/drain true')).toHaveLength(4);
    expect(requests.calls.filter(call => call === 'restart /api/system/drain true')).toHaveLength(1);
    expect(requests.calls.filter(call => call.startsWith('after-restart /api/system/drain'))).toEqual([]);
  }, 60_000);

  it('备份失败时先停止续租再退出排空，之后不再续租', async () => {
    const first = await runDeploy({ source, runtime: bot }, deps());
    nextCommit(source);
    const requests = recordRequests();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const result = await runDeploy({ source, runtime: bot }, deps({
        fetch: requests.fetch,
        backupDatabase: async () => {
          vi.advanceTimersByTime(2 * DRAIN_INTERVAL_MS);
          await new Promise(resolve => setTimeout(resolve, 100));
          throw new Error('disk full');
        }
      }));
      expect(result).toMatchObject({ ok: false, status: 'failed' });
      expect(realpathSync(join(releases, 'current'))).toBe(first.release);
      expect(service.ran).toEqual([first.release]);
      requests.phase = 'after';
      vi.advanceTimersByTime(3 * DRAIN_INTERVAL_MS);
      await new Promise(resolve => setTimeout(resolve, 100));
    } finally {
      vi.useRealTimers();
    }
    expect(requests.calls.filter(call => call.includes('/api/system/drain'))).toEqual([
      'drain /api/system/drain true', 'drain /api/system/drain true', 'drain /api/system/drain true', 'drain /api/system/drain false'
    ]);
  }, 60_000);

  it('真实数据库备份不占住主线程：慢备份期间照常续租，结束后再续一次并复核任务数才重启', async () => {
    const seed = new Database(database);
    seed.exec('CREATE TABLE padding (payload BLOB NOT NULL); INSERT INTO padding SELECT randomblob(16 * 1024 * 1024)');
    seed.close();
    await runDeploy({ source, runtime: bot }, deps());
    nextCommit(source);
    const requests = recordRequests();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const result = await runDeploy({ source, runtime: bot }, deps({
        fetch: requests.fetch,
        backupDatabase: async (from, to) => {
          requests.phase = 'backup';
          let done = false;
          const backup = backupSqlite(from, to).finally(() => { done = true; });
          // 真实时间每过几毫秒推进一个续租周期：只有备份不阻塞主线程，这些周期才会在备份完成前触发。
          while (!done) {
            await new Promise(resolve => setTimeout(resolve, 5));
            if (!done) vi.advanceTimersByTime(DRAIN_INTERVAL_MS);
          }
          await backup;
          await new Promise(resolve => setTimeout(resolve, 100));
          requests.phase = 'after-backup';
        }
      }));
      expect(result, result.error).toMatchObject({ ok: true, status: 'deployed' });
    } finally {
      vi.useRealTimers();
    }
    expect(requests.calls.filter(call => call === 'backup /api/system/drain true').length).toBeGreaterThan(0);
    expect(requests.calls.filter(call => call.startsWith('after-backup /api/system/'))).toEqual([
      'after-backup /api/system/drain true', 'after-backup /api/system/activity'
    ]);
  }, 60_000);

  it.each([13, 0])('续租失败（备份跨 %i 个续租周期）时不切换、不重启，退出排空', async intervals => {
    const first = await runDeploy({ source, runtime: bot }, deps());
    nextCommit(source);
    const requests = recordRequests();
    let holds = 0;
    // 首次进入排空成功，之后的续租都失败：服务端租约到期会自己恢复执行排队任务。
    const fetcher = (async (url, init) => {
      if (new URL(String(url)).pathname === '/api/system/drain' && JSON.parse(String(init?.body)).draining && ++holds > 1) {
        requests.calls.push(`${requests.phase} renew 503`);
        return new Response('renewal unavailable', { status: 503 });
      }
      return await requests.fetch(url, init);
    }) as typeof fetch;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const result = await runDeploy({ source, runtime: bot }, deps({
        fetch: fetcher,
        backupDatabase: async () => {
          requests.phase = 'backup';
          vi.advanceTimersByTime(intervals * DRAIN_INTERVAL_MS); // 13 个周期约 65 秒，超过 60 秒租约
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      }));
      expect(result).toMatchObject({ ok: false, status: 'failed' });
      expect(result.error).toContain('续租');
      expect(JSON.parse(readFileSync(result.manifest!, 'utf8'))).toMatchObject({ status: 'failed' });
    } finally {
      vi.useRealTimers();
    }
    expect(realpathSync(join(releases, 'current'))).toBe(first.release);
    expect(service.ran).toEqual([first.release]);
    expect(requests.calls.filter(call => call === 'backup renew 503')).toHaveLength(intervals || 1);
    expect(requests.calls.at(-1)).toBe('backup /api/system/drain false');
  }, 60_000);

  it('备份期间有任务开始执行时不切换、不重启，退出排空', async () => {
    const first = await runDeploy({ source, runtime: bot }, deps());
    nextCommit(source);
    const requests = recordRequests();
    const fetcher = (async (url, init) => {
      if (requests.phase === 'backup' && new URL(String(url)).pathname === '/api/system/activity') {
        requests.calls.push('backup activity 1');
        return Response.json({ runningTasks: 1 });
      }
      return await requests.fetch(url, init);
    }) as typeof fetch;
    const result = await runDeploy({ source, runtime: bot }, deps({
      fetch: fetcher,
      backupDatabase: async () => { requests.phase = 'backup'; }
    }));
    expect(result).toMatchObject({ ok: false, status: 'failed' });
    expect(result.error).toContain('1 个任务');
    expect(realpathSync(join(releases, 'current'))).toBe(first.release);
    expect(service.ran).toEqual([first.release]);
    expect(requests.calls.filter(call => call.startsWith('backup '))).toEqual([
      'backup /api/system/drain true', 'backup activity 1', 'backup /api/system/drain false'
    ]);
  }, 60_000);

  it.each([
    ['复核发现备份期间开始的任务', 1, false],
    ['重叠的定时续租失败', 0, true]
  ] as const)('定时续租与复核续租重叠（%s）：两次续租都返回后才退出排空，之后不再续租', async (_case, runningTasks, timerFails) => {
    const first = await runDeploy({ source, runtime: bot }, deps());
    nextCommit(source);
    let phase = 'drain';
    const events: string[] = [];
    // 备份末尾到点的定时续租慢 200 ms；备份随即结束，复核续租立即返回，两次续租重叠。
    const fetcher = (async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === '/api/system/activity') {
        events.push(`activity ${phase}`);
        return Response.json({ runningTasks: phase === 'after-backup' ? runningTasks : 0 });
      }
      if (path !== '/api/system/drain') return await fetch(url, init);
      const draining = JSON.parse(String(init?.body)).draining;
      const kind = !draining ? 'release' : phase === 'drain' ? 'hold' : phase === 'backup' ? 'timer' : 'renew';
      events.push(`send ${kind}`);
      if (kind === 'timer') await new Promise(resolve => setTimeout(resolve, 200));
      events.push(`done ${kind}`);
      return kind === 'timer' && timerFails ? new Response('renewal unavailable', { status: 503 }) : Response.json({ draining });
    }) as typeof fetch;
    let settled: string[] = [];
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const result = await runDeploy({ source, runtime: bot }, deps({
        fetch: fetcher,
        backupDatabase: async () => {
          phase = 'backup';
          vi.advanceTimersByTime(DRAIN_INTERVAL_MS);
          await new Promise(resolve => setTimeout(resolve, 20));
          phase = 'after-backup';
        }
      }));
      expect(result).toMatchObject({ ok: false, status: 'failed' });
      expect(result.error).toContain(timerFails ? '续租' : '1 个任务');
      settled = [...events];
      vi.advanceTimersByTime(3 * DRAIN_INTERVAL_MS);
      await new Promise(resolve => setTimeout(resolve, 250));
    } finally {
      vi.useRealTimers();
    }
    expect(realpathSync(join(releases, 'current'))).toBe(first.release);
    expect(service.ran).toEqual([first.release]);
    expect(settled).toEqual([
      'send hold', 'done hold', 'activity drain', 'send timer', 'send renew', 'done renew', 'done timer',
      ...(timerFails ? [] : ['activity after-backup']), 'send release', 'done release'
    ]);
    expect(events).toEqual(settled);
  }, 60_000);

  it('新版本执行排队任务并迁移后健康失败：保留执行事实、停止服务且不切回旧版', async () => {
    const initial = new Database(database);
    initial.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT);");
    initial.close();
    nextCommit(source, { knownSchema: 24, executeQueued: true });
    const first = await runDeploy({ source, runtime: bot }, deps());
    expect(first, first.error).toMatchObject({ ok: true, status: 'deployed' });
    const queued = new Database(database);
    queued.exec("INSERT INTO tasks VALUES ('queued-before-deploy', 'queued');");
    queued.close();
    nextCommit(source, { knownSchema: 27, health: 503, executeQueued: true });
    const schema = (file: string) => {
      const db = new Database(file, { readonly: true, fileMustExist: true });
      try { return (db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as { version: number }).version; } finally { db.close(); }
    };
    // 新版已经执行过排队任务：旧快照不能覆盖这条执行事实。
    const order: string[] = [];
    const tracked = {
      ...service,
      restart: async () => { order.push(`restart ${schema(database)}`); return await service.restart(); },
      stop: async () => { order.push(`stop ${schema(database)}`); return await service.stop(); }
    };

    const broken = await runDeploy({ source, runtime: bot }, deps(healthFailsFast({ service: tracked })));

    expect(readFileSync(`${database}.effects`, 'utf8').trim().split('\n')).toEqual(['queued-before-deploy']);
    expect(broken, broken.error).toMatchObject({ ok: false, status: 'rollback_failed', previousRelease: first.release });
    expect(broken.error).toContain('人工恢复');
    expect(service.ran).toEqual([first.release, broken.release]);
    expect(order).toEqual(['restart 24', 'stop 27']);
    expect(await service.mainPid()).toBeUndefined();
    expect(realpathSync(join(releases, 'current'))).toBe(broken.release);
    expect(schema(database)).toBe(27);
    const latest = new Database(database, { readonly: true });
    expect(latest.prepare('SELECT status FROM tasks WHERE id = ?').get('queued-before-deploy')).toEqual({ status: 'completed' });
    latest.close();
    const manifest = JSON.parse(readFileSync(broken.manifest!, 'utf8'));
    expect(manifest).toMatchObject({
      status: 'rollback_failed', database_restored: false, schema_version_before: 24, schema_version_at_rollback: 27,
      database_before_rollback: join(dirname(broken.manifest!), 'dutydeck.db.before-rollback')
    });
    expect(schema(manifest.database_before_rollback)).toBe(27);
  }, 60_000);

  it('迁移失败保留备份之后收到的请求和配置，不发可能重复执行的重发提醒', async () => {
    nextCommit(source, { knownSchema: 24 });
    const first = await runDeploy({ source, runtime: bot }, deps());
    expect(first, first.error).toMatchObject({ ok: true, status: 'deployed' });
    nextCommit(source, { knownSchema: 27, health: 503 });
    const inbox = (messageId: string, chatId: string, state: string, createTime: string, threadId?: string) => [`lark.inbox.cli_deploy.${messageId}`, JSON.stringify({
      appId: 'cli_deploy', boot: 'boot', state, event: { messageId, chatId, chatType: 'group', messageType: 'text', content: '{"text":"请求"}', createTime, mentions: [], ...(threadId ? { threadId } : {}) }
    })] as const;
    const put = (file: string, rows: ReadonlyArray<readonly [string, string]>) => {
      const db = new Database(file);
      try { for (const row of rows) db.prepare('INSERT OR REPLACE INTO configs VALUES (?, ?)').run(...row); } finally { db.close(); }
    };
    const inboxKeys = (file: string) => {
      const db = new Database(file, { readonly: true });
      try { return (db.prepare("SELECT key FROM configs WHERE key LIKE 'lark.inbox.%' ORDER BY key").all() as Array<{ key: string }>).map(row => row.key); } finally { db.close(); }
    };
    put(database, [['lark.bots', JSON.stringify([{ appId: 'cli_deploy', appSecret: 'deploy-secret', listening: true }])], inbox('om_before', 'oc_a', 'accepted', '10')]);
    const replies: Array<{ path: string; body: Record<string, unknown> }> = [];
    const feishu: typeof fetch = async (url, init) => {
      const target = new URL(String(url));
      if (target.hostname !== 'open.feishu.cn') return await fetch(url, init);
      if (target.pathname.startsWith('/open-apis/auth/')) return Response.json({ code: 0, tenant_access_token: 'tenant-token', expire: 7200 });
      replies.push({ path: target.pathname, body: JSON.parse(String(init?.body)) });
      return Response.json({ code: 0, data: { message_id: `om_notice_${replies.length}` } });
    };
    let backups = 0;
    const broken = await runDeploy({ source, runtime: bot }, deps(healthFailsFast({
      fetch: feishu,
      backupDatabase: async (from, to) => {
        const db = new Database(from, { readonly: true });
        try { await db.backup(to); } finally { db.close(); }
        // 部署前的备份做完之后，旧进程在重启前照常收下的消息
        if (++backups === 1) {
          put(database, [
            inbox('om_a1', 'oc_a', 'received', '100'), inbox('om_a2', 'oc_a', 'accepted', '200'),
            inbox('om_t1', 'oc_a', 'command', '150', 'omt_topic'), inbox('om_denied', 'oc_c', 'failed', '120'),
            ['new-setting', 'after-backup']
          ]);
        }
      }
    })));

    expect(broken, broken.error).toMatchObject({ ok: false, status: 'rollback_failed' });
    const manifest = JSON.parse(readFileSync(broken.manifest!, 'utf8'));
    expect(manifest.database_restored).toBe(false);
    const expectedKeys = ['om_a1', 'om_a2', 'om_before', 'om_denied', 'om_t1'].map(id => `lark.inbox.cli_deploy.${id}`);
    expect(inboxKeys(database)).toEqual(expectedKeys);
    expect(inboxKeys(manifest.database_before_rollback)).toEqual(expectedKeys);
    const latest = new Database(database, { readonly: true });
    expect(latest.prepare('SELECT value FROM configs WHERE key = ?').get('new-setting')).toEqual({ value: 'after-backup' });
    latest.close();
    expect(replies).toEqual([]);
    expect(broken.error).not.toContain('重发');
    expect(service.ran).toEqual([first.release, broken.release]);
    expect(realpathSync(join(releases, 'current'))).toBe(broken.release);
    expect(JSON.stringify(manifest)).not.toContain('deploy-secret');
  }, 60_000);

  it.each([
    'reader-compatible', 'reader-too-new', 'reader-no-marker', 'reader-no-names', 'reader-diverged', 'reader-earlier-diverged', 'reader-bad-backup',
    'same-schema', 'ddl-during-stop', 'migration-set-changed', 'current-unreadable', 'current-missing',
    'backup-missing', 'backup-unreadable', 'backup-schema-changed', 'initial-schema-unknown', 'initial-database-missing',
    'preservation-failed', 'stop-failed', 'stop-still-running', 'stop-threw', 'stop-check-threw',
    'memory-database'
  ])('回滚边界：%s', async scenario => {
    const first = await runDeploy({ source, runtime: bot, restart: false }, deps());
    nextCommit(source);
    if (scenario === 'initial-database-missing') rmSync(database);
    // 部署元数据不能证明服务没有持久库；受控服务仍会写真实 database 文件。没记数据库路径的在切换前就被拒绝，见上面的用例。
    if (scenario === 'memory-database') {
      writeFileSync(join(bot, 'deployment.json'), JSON.stringify({ address: `http://127.0.0.1:${port}`, databasePath: ':memory:' }));
    }
    let clock = Date.now(), pid: number | undefined, backup: string | undefined, stopping = false;
    const ran: string[] = [], copies: Array<[string, string]> = [];
    const put = (sql: string) => { const db = new Database(database); try { db.exec(sql); } finally { db.close(); } };
    if (scenario.startsWith('reader-')) {
      put(`CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, compatible_reader_version INTEGER, name TEXT); INSERT INTO schema_migrations VALUES (${latestSchemaVersion}, ${latestSchemaVersion}, 'common')`);
      if (scenario !== 'reader-no-marker') {
        const schemaVersion = latestSchemaVersion + Number(scenario === 'reader-diverged');
        const migrationNames = { [latestSchemaVersion]: scenario === 'reader-earlier-diverged' ? 'different' : 'common', ...(scenario === 'reader-diverged' && { [schemaVersion]: 'other_branch' }) };
        writeFileSync(join(first.release!, 'dist/schema-reader.json'), JSON.stringify({ protocol: 1, schemaVersion, ...(scenario !== 'reader-no-names' && { migrationNames }) }));
      }
    }
    if (scenario === 'migration-set-changed') put('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY); INSERT INTO schema_migrations VALUES (1), (2)');
    const stopFailure = scenario.startsWith('stop-');
    const controlled = {
      mainPid: async () => {
        if (stopping && scenario === 'stop-check-threw') throw new Error('cannot inspect service');
        return pid;
      },
      restart: async () => {
        ran.push(realpathSync(join(releases, 'current')));
        pid = 1_000_000 + ran.length;
        if (ran.length === 1) {
          put("CREATE TABLE IF NOT EXISTS configs (key TEXT PRIMARY KEY, value TEXT); INSERT OR REPLACE INTO configs VALUES ('accepted-after-backup', 'retained')");
          if (scenario === 'current-unreadable') writeFileSync(database, 'unreadable current database');
          if (scenario === 'current-missing') rmSync(database);
          if (scenario === 'backup-missing') rmSync(backup!);
          if (scenario === 'backup-unreadable') writeFileSync(backup!, 'unreadable backup');
          if (scenario.startsWith('reader-')) put(`CREATE TABLE added(id); INSERT INTO schema_migrations VALUES (${latestSchemaVersion + 1}, ${latestSchemaVersion + Number(scenario === 'reader-too-new')}, 'added_table')`);
          if (scenario === 'backup-schema-changed' || scenario === 'reader-bad-backup') {
            const changed = new Database(backup!); changed.exec('CREATE TABLE changed_backup(id)'); changed.close();
          }
          if (scenario === 'preservation-failed') put('CREATE TABLE new_schema(id)');
          if (scenario === 'migration-set-changed') put('DELETE FROM schema_migrations WHERE version = 1');
        }
        return undefined;
      },
      stop: vi.fn(async () => {
        stopping = true;
        // A migration can finish after the health check but before stop completes.
        if (scenario === 'ddl-during-stop') put('CREATE TABLE late_schema(id)');
        if (scenario === 'stop-failed') return 'stop denied';
        if (scenario === 'stop-threw') throw new Error('stop failed');
        if (scenario !== 'stop-still-running') pid = undefined;
        return undefined;
      }),
      resetFailed: vi.fn(async () => {})
    };
    const result = await runDeploy({ source, runtime: bot }, deps({
      service: controlled, now: () => clock, healthTimeoutMs: 1,
      sleep: async () => { clock += 1000; },
      fetch: async () => Response.json({ ok: ran.length > 1 }, { status: ran.length > 1 ? 200 : 503 }),
      backupDatabase: async (from, to) => {
        copies.push([from, to]);
        if (copies.length === 1) backup = to;
        if (copies.length > 1 && scenario === 'preservation-failed') throw new Error('disk full');
        const db = new Database(from, { readonly: true, fileMustExist: true });
        try { await db.backup(to); } finally { db.close(); }
        if (copies.length === 1 && scenario === 'initial-schema-unknown') writeFileSync(to, 'unreadable initial backup');
      }
    }));
    const compatible = scenario === 'same-schema' || scenario === 'reader-compatible';
    expect(result.status, result.error).toBe(compatible ? 'rolled_back' : 'rollback_failed');
    expect(ran).toEqual(compatible ? [result.release, first.release] : [result.release]);
    expect(realpathSync(join(releases, 'current'))).toBe(compatible ? first.release : result.release);
    expect(controlled.stop).toHaveBeenCalledOnce();
    expect(controlled.resetFailed).toHaveBeenCalledTimes(compatible ? 1 : 0);
    expect(copies.every(([, to]) => to !== database)).toBe(true);
    const manifest = JSON.parse(readFileSync(result.manifest!, 'utf8'));
    expect(manifest.database_restored).toBe(false);
    if (!compatible) {
      expect(result.error).toContain('人工恢复');
      expect(result.error).not.toContain('已切回');
      expect(result.error).not.toContain('重发');
      expect(manifest.rollback_blocked_reason).toEqual(expect.any(String));
      if (scenario === 'reader-too-new') expect(manifest.rollback_blocked_reason).toContain('超过部署前的 schema 版本');
      if (scenario === 'reader-no-marker') expect(manifest.rollback_blocked_reason).toContain('无法核实上一版');
      if (scenario === 'reader-no-names') expect(manifest.rollback_blocked_reason).toContain('迁移名称');
      if (scenario === 'reader-diverged') expect(manifest.rollback_blocked_reason).toContain(`迁移 ${latestSchemaVersion + 1} 的名称与上一版不一致`);
      if (scenario === 'reader-earlier-diverged') expect(manifest.rollback_blocked_reason).toContain(`迁移 ${latestSchemaVersion} 的名称与上一版不一致`);
      if (scenario === 'reader-bad-backup') expect(manifest.rollback_blocked_reason).toContain('备份');
      expect(manifest.rollback_service_stopped).toBe(!stopFailure);
      if (!stopFailure) expect(await controlled.mainPid()).toBeUndefined();
    }
    if (stopFailure) {
      expect(copies).toHaveLength(1);
      expect(manifest.schema_version_at_rollback).toBeUndefined();
    }
    if (scenario === 'memory-database') {
      expect(result.error).toContain('无法验证目标数据库');
      expect(copies).toEqual([]);
      expect(manifest.schema_version_at_rollback).toBeUndefined();
    }
    if (scenario === 'preservation-failed') expect(manifest.database_preservation_error).toBe('disk full');
    if (scenario === 'current-unreadable') expect(readFileSync(database, 'utf8')).toBe('unreadable current database');
    else if (scenario === 'current-missing') expect(existsSync(database)).toBe(false);
    else {
      const db = new Database(database, { readonly: true });
      expect(db.prepare('SELECT value FROM configs WHERE key = ?').get('accepted-after-backup')).toEqual({ value: 'retained' });
      db.close();
    }
  });

  it('真实 Runtime 执行后部署失败：保留 attempt、提交事实及新请求，重开当前数据库不重放旧任务', async () => {
    rmSync(database);
    const agent: AgentConfig = { id: 'deploy-fixture', name: 'Deploy fixture', command: process.execPath, args: [], protocol: 'acp', cwd: tmp, env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
    const effects: string[] = [];
    let current: { runtime: DutydeckRuntime; repos: ReturnType<typeof createRepositories> } | undefined;
    const open = () => {
      const repos = createRepositories(database, { mode: 'runtime', newDatabaseAuthority: 'ledger_v1' });
      const runtime = new DutydeckRuntime(repos, {
        providers: defaultDriverProviders(),
        driverIdleTimeoutMs: 0,
        driverFactory: (_config, _protocol, emit, _exit, sessionId) => ({
          start: async () => {},
          send: async () => {
            effects.push(runtime.getActiveTaskContext(sessionId!)!.taskId);
            emit({ type: 'text', data: { text: 'done' } });
            emit({ type: 'completed', data: { stopReason: 'end_turn' } });
          },
          stop: async () => {}, isStopped: async () => true, interrupt: async () => {}, resume: async () => {}
        })
      });
      return current = { runtime, repos };
    };
    const close = async () => { if (current) { await current.runtime.shutdown(); current.repos.close(); current = undefined; } };
    try {
      const original = open();
      await original.runtime.initialize([agent]);
      original.runtime.setQueueHeld(true);
      const session = await original.runtime.start({ agentId: agent.id });
      const queued = await original.runtime.dispatch(session.id, 'execute once');
      expect(queued.status).toBe('queued');
      await close();
      const first = await runDeploy({ source, runtime: bot, restart: false }, deps());
      nextCommit(source);
      let pid: number | undefined, clock = Date.now(), addedId: string | undefined;
      let completedAttempt: unknown;
      const ran: string[] = [];
      const controlled = {
        mainPid: async () => pid,
        restart: async () => {
          ran.push(realpathSync(join(releases, 'current')));
          pid = 1_000_000 + ran.length;
          const upgraded = open();
          await upgraded.runtime.initialize([agent]);
          await vi.waitFor(() => expect(upgraded.repos.execution.getTaskExecution(queued.id)?.task.status).toBe('completed'));
          completedAttempt = upgraded.repos.execution.getTaskExecution(queued.id)!.currentAttempt;
          expect(completedAttempt).toMatchObject({ state: 'settled', outcome: 'completed' });
          expect(completedAttempt).not.toMatchObject({ submissionState: 'not_submitted' });
          upgraded.runtime.setQueueHeld(true);
          addedId = (await upgraded.runtime.dispatch(session.id, 'accepted after backup')).id;
          await upgraded.repos.config.set('session_name:after-backup', 'retained');
          const migration = new Database(database);
          migration.exec('CREATE TABLE deployment_new_schema (id INTEGER PRIMARY KEY)');
          migration.close();
          return undefined;
        },
        stop: async () => { await close(); pid = undefined; return undefined; }
      };
      const result = await runDeploy({ source, runtime: bot }, deps({
        service: controlled, now: () => clock, healthTimeoutMs: 1,
        sleep: async () => { clock += 1000; }, fetch: async () => Response.json({ ok: false }, { status: 503 })
      }));
      expect(result.status, result.error).toBe('rollback_failed');
      expect(ran).toEqual([result.release]);
      expect(result.previousRelease).toBe(first.release);
      expect(effects).toEqual([queued.id]);
      const recovered = open();
      recovered.runtime.setQueueHeld(true);
      await recovered.runtime.initialize([agent]);
      const execution = recovered.repos.execution.getTaskExecution(queued.id)!;
      expect(execution.task.status).toBe('completed');
      expect(execution.attempts).toHaveLength(1);
      expect(execution.currentAttempt).toEqual(completedAttempt);
      expect(await recovered.repos.config.get('session_name:after-backup')).toBe('retained');
      expect((await recovered.repos.tasks.get(addedId!))?.status).toBe('queued');
      recovered.runtime.setQueueHeld(false);
      await vi.waitFor(() => expect(recovered.repos.execution.getTaskExecution(addedId!)?.task.status).toBe('completed'));
      expect(effects).toEqual([queued.id, addedId]);
      expect(recovered.repos.execution.getTaskExecution(queued.id)!.currentAttempt).toEqual(completedAttempt);
    } finally { await close(); }
  });

  it('试加载失败时不切换、不重启，删掉这个发布目录', async () => {
    const first = await runDeploy({ source, runtime: bot }, deps());
    nextCommit(source, { versionExit: 1 });

    const result = await runDeploy({ source, runtime: bot }, deps());

    expect(result).toMatchObject({ ok: false, status: 'failed' });
    expect(result.error).toContain('试加载');
    expect(existsSync(result.release!)).toBe(false);
    expect(realpathSync(join(releases, 'current'))).toBe(first.release);
    expect(service.ran).toEqual([first.release]);
  }, 60_000);

  it('KillMode=process 时与 restart 一样只等不可恢复的任务，其他 KillMode 全量等待', async () => {
    await runDeploy({ source, runtime: bot }, deps());
    const activityQueries = async (killMode?: string) => {
      nextCommit(source);
      const queries: string[] = [];
      const fetcher = (async (url, init) => {
        const parsed = new URL(String(url));
        if (parsed.pathname === '/api/system/activity') queries.push(parsed.search);
        return await fetch(url, init);
      }) as typeof fetch;
      const result = await runDeploy({ source, runtime: bot }, deps({ service: { ...service, killMode }, fetch: fetcher }));
      expect(result, result.error).toMatchObject({ ok: true, status: 'deployed' });
      return queries;
    };
    // 排空时查一次，切换前按同一口径复核一次。
    expect(await activityQueries('process')).toEqual(['?restart=true', '?restart=true']);
    expect(await activityQueries('control-group')).toEqual(['', '']);
  }, 60_000);

  it('排空时查询任务数失败则不切换、不重启', async () => {
    const first = await runDeploy({ source, runtime: bot }, deps());
    // 让正在运行的旧版本换成一个任务数查询会失败的进程
    writeFileSync(join(first.release!, 'dist', 'cli.js'), cliSource({ activity: 500 }));
    await service.restart();
    nextCommit(source);

    const result = await runDeploy({ source, runtime: bot }, deps());

    expect(result).toMatchObject({ ok: false, status: 'failed' });
    expect(result.error).toContain('--force');
    expect(realpathSync(join(releases, 'current'))).toBe(first.release);
    expect(service.ran.every(path => path === first.release)).toBe(true);
  }, 60_000);

  it('--no-restart 只准备发布目录并切换 current', async () => {
    const result = await runDeploy({ source, runtime: bot, restart: false }, deps());
    expect(result).toMatchObject({ ok: true, status: 'staged' });
    expect(realpathSync(join(releases, 'current'))).toBe(result.release);
    expect(service.ran).toEqual([]);
  }, 60_000);

  it('同一时刻重复部署同一提交使用独立发布目录并保留原部署记录', async () => {
    const options = { source, runtime: bot, restart: false };
    const fixed = deps({ now: () => Date.parse('2026-10-18T08:00:00Z') });
    const first = await runDeploy(options, fixed);
    expect(first).toMatchObject({ ok: true, status: 'staged' });
    const original = readFileSync(first.manifest!, 'utf8');

    const second = await runDeploy(options, fixed);

    expect(second, second.error).toMatchObject({ ok: true, status: 'staged', previousRelease: first.release });
    expect(second.release).not.toBe(first.release);
    expect(second.manifest).not.toBe(first.manifest);
    expect(readFileSync(first.manifest!, 'utf8')).toBe(original);
    expect(realpathSync(join(releases, 'current'))).toBe(second.release);
  }, 60_000);

  it('配置了部署窗口时，窗口外拒绝执行，加 --now 才部署', async () => {
    const at = Date.parse('2026-09-25T03:30:00Z'); // 11:30 Asia/Shanghai
    const outside = await runDeploy({ source, runtime: bot, restart: false }, deps({ env: { DUTYDECK_DEPLOY_WINDOW: '10:00-11:00,16:00-17:00' }, now: () => at }));
    expect(outside).toMatchObject({ ok: false, status: 'refused' });
    expect(outside.error).toContain('11:30');
    expect(outside.error).toContain('--now');
    expect(existsSync(releases)).toBe(false);

    const forced = await runDeploy({ source, runtime: bot, restart: false, now: true }, deps({ env: { DUTYDECK_DEPLOY_WINDOW: '10:00-11:00' }, now: () => at }));
    expect(forced).toMatchObject({ ok: true, status: 'staged' });

    const malformed = await runDeploy({ source, runtime: bot, restart: false }, deps({ env: { DUTYDECK_DEPLOY_WINDOW: 'mornings' } }));
    expect(malformed).toMatchObject({ ok: false, status: 'refused' });
  }, 60_000);

  it('构建产物缺失或早于最新提交时拒绝部署', async () => {
    utimesSync(join(source, 'apps', 'server', 'dist', 'cli.js'), new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
    const stale = await runDeploy({ source, runtime: bot }, deps());
    expect(stale).toMatchObject({ ok: false, status: 'refused' });
    expect(stale.error).toContain('早于最新提交');
  });

  it.each(BUILD_OUTPUTS)('缺少关键构建产物 %s 时，在切换 current 或重启前拒绝部署', async output => {
    const first = await runDeploy({ source, runtime: bot }, deps());
    expect(first, first.error).toMatchObject({ ok: true, status: 'deployed' });
    const current = realpathSync(join(releases, 'current'));

    rmSync(join(source, 'apps', 'server', output), { recursive: true, force: true });
    const missing = await runDeploy({ source, runtime: bot }, deps());
    expect(missing).toMatchObject({ ok: false, status: 'refused' });
    expect(missing.error).toContain(output);
    expect(realpathSync(join(releases, 'current'))).toBe(current);
    expect(service.ran).toEqual([first.release]);
  });

  it('运行版本无法核实时拒绝部署，不把共享 current 当成该进程的版本', async () => {
    const first = await runDeploy({ source, runtime: bot, restart: false }, deps());
    await service.restart();
    nextCommit(source);
    const result = await runDeploy({ source, runtime: bot }, deps({ processRelease: () => undefined }));
    expect(result).toMatchObject({ ok: false, status: 'refused' });
    expect(result.error).toContain('实际运行的发布版本');
    expect(service.ran).toEqual([first.release]);
    expect(realpathSync(join(releases, 'current'))).toBe(first.release);
  });

  it.each([false, true])('--no-restart 不覆盖 unit 成功版本，启动失败仍回到 A（旧服务停止=%s）', async stopped => {
    const first = await runDeploy({ source, runtime: bot }, deps());
    nextCommit(source, { health: 503 });
    const staged = await runDeploy({ source, runtime: bot, restart: false }, deps());
    expect(staged.status).toBe('staged');
    const units = join(dirname(releases), 'deployments/units');
    const record = () => JSON.parse(readFileSync(join(units, readdirSync(units)[0]!), 'utf8'));
    expect(record().release).toBe(first.release);
    if (stopped) await service.stop();
    const result = await runDeploy({ source, runtime: bot }, deps({ healthTimeoutMs: 300 }));
    expect(result.status, result.error).toBe('rolled_back');
    expect(result.previousRelease).toBe(first.release);
    expect(service.ran).toEqual([first.release, result.release, first.release]);
    expect(record()).toMatchObject({ release: first.release, process_identity: { pid: await service.mainPid() } });
  }, 20_000);

  it('备份期间目标被另行重启时释放排空且不切换版本', async () => {
    const first = await runDeploy({ source, runtime: bot }, deps());
    nextCommit(source);
    const requests = recordRequests();
    const result = await runDeploy({ source, runtime: bot }, deps({
      fetch: requests.fetch,
      backupDatabase: async (from, to) => {
        const db = new Database(from, { readonly: true });
        try { await db.backup(to); } finally { db.close(); }
        await service.restart();
      }
    }));
    expect(result).toMatchObject({ ok: false, status: 'failed' });
    expect(result.error).toContain('主进程已变化');
    expect(realpathSync(join(releases, 'current'))).toBe(first.release);
    expect(service.ran).toEqual([first.release, first.release]);
    expect(requests.calls).toContain('drain /api/system/drain false');
  });

  it.each([false, true])('迁移失败后再次部署失败，不用旧 unit 记录把已升级的数据库交给 A（旧记录缺 schema=%s）', async legacyRecord => {
    nextCommit(source, { knownSchema: 24 });
    const first = await runDeploy({ source, runtime: bot }, deps());
    nextCommit(source, { knownSchema: 27, health: 503 });
    const broken = await runDeploy({ source, runtime: bot }, deps({ healthTimeoutMs: 300 }));
    expect(broken.status, broken.error).toBe('rollback_failed');
    expect(await service.mainPid()).toBeUndefined();
    const units = join(dirname(releases), 'deployments/units');
    const recordFile = join(units, readdirSync(units)[0]!);
    const record = JSON.parse(readFileSync(recordFile, 'utf8'));
    const before = JSON.parse(readFileSync(broken.manifest!, 'utf8'));
    expect(record).toMatchObject({ release: first.release, schema_fingerprint: before.schema_fingerprint_before });
    if (legacyRecord) { delete record.schema_fingerprint; writeFileSync(recordFile, JSON.stringify(record)); }
    const retried = await runDeploy({ source, runtime: bot }, deps({ healthTimeoutMs: 300 }));
    expect(retried.status, retried.error).toBe('rollback_failed');
    expect(retried.previousRelease).toBe(broken.release);
    expect(service.ran).toEqual([first.release, broken.release, retried.release, broken.release]);
    const after = JSON.parse(readFileSync(retried.manifest!, 'utf8'));
    expect(after.schema_fingerprint_at_rollback).toBe(after.schema_fingerprint_before);
    expect(after.database_restored).toBe(false);
    const db = new Database(database, { readonly: true });
    try { expect(db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()).toEqual({ version: 27 }); }
    finally { db.close(); }
  }, 20_000);

  /** 在 releases 下造几个更早的发布目录，版本名按时间递增。 */
  function oldReleases(count: number, suffix = '') {
    return Array.from({ length: count }, (_, index) => {
      const dir = join(releases, `2026010${index + 1}T000000Z-${String(index).repeat(7)}${suffix}`);
      write(join(dir, 'dist', 'cli.js'), 'x'.repeat(8192));
      return dir;
    });
  }

  it.each(['', '-ABC123', '-dirty-ABC123'])('部署成功后保留新旧格式最新 5 个目录及在用版本，清理 .partial（后缀 %s）', async (suffix) => {
    const old = oldReleases(7, suffix);
    symlinkSync(basename(old[0]!), join(releases, 'current'));
    mkdirSync(join(releases, '.20260108T000000Z-7777777.partial'));
    mkdirSync(join(releases, 'notes'));
    // old[1] 被一个进程的命令行引用；old[2] 只出现在名字更长的另一个目录里，不算引用
    const processPaths = vi.fn(() => ['/usr/bin/node', `${old[1]}/dist/cli.js`, `dutydeck_relay_command=${old[2]}-dirty/dist/cli.js`]);

    const result = await runDeploy({ source, runtime: bot, restart: false }, deps({ processPaths }));

    expect(result, result.error).toMatchObject({ ok: true, status: 'staged', previousRelease: old[0] });
    expect(result.pruned).toMatchObject({ removed: ['.20260108T000000Z-7777777.partial', basename(old[2]!)], inUse: [basename(old[1]!)] });
    expect(result.pruned!.freedBytes).toBeGreaterThanOrEqual(8192);
    const kept = [result.release!, ...old.slice(3), old[0]!, old[1]!].map(dir => basename(dir));
    expect(readdirSync(releases).sort()).toEqual([...kept, 'current', 'notes', '.deploy-lock.sqlite'].sort());
    expect(JSON.parse(readFileSync(result.manifest!, 'utf8'))).toMatchObject({ pruned_releases: result.pruned!.removed, releases_in_use: [basename(old[1]!)], freed_bytes: result.pruned!.freedBytes });
  }, 60_000);

  it.skipIf(process.platform !== 'linux')('默认读 /proc：cwd 或环境变量还在旧发布目录里的进程，其目录保留', async () => {
    const old = oldReleases(8);
    const sleepers = [
      spawn('sleep', ['60'], { cwd: join(old[0]!, 'dist'), stdio: 'ignore' }),
      spawn('sleep', ['60'], { env: { ...process.env, dutydeck_relay_command: join(old[1]!, 'dist', 'cli.js') }, stdio: 'ignore' })
    ];
    try {
      await Promise.all(sleepers.map(child => new Promise(resolve => child.once('spawn', resolve))));
      const result = await runDeploy({ source, runtime: bot, restart: false }, deps());

      expect(result.pruned?.inUse.sort()).toEqual([basename(old[0]!), basename(old[1]!)]);
      expect(result.pruned?.removed.sort()).toEqual([basename(old[2]!), basename(old[3]!)]);
      expect(old.map(dir => existsSync(dir))).toEqual([true, true, false, false, true, true, true, true]);
    } finally {
      for (const child of sleepers) await stop(child);
    }
  }, 60_000);

  it('只清 deploy 自己写的旧部署记录：保留最新 5 个和上一版的，手工部署留下的不动', async () => {
    const deployments = join(bot, '.dutydeck', 'deployments');
    const [previous] = oldReleases(1);
    symlinkSync(basename(previous!), join(releases, 'current'));
    const own = Array.from({ length: 7 }, (_, index) => {
      const name = `2026010${index + 1}T000000Z-${String(index).repeat(7)}`;
      write(join(deployments, name, 'manifest.json'), JSON.stringify({ created_by: 'dutydeck deploy', unit: 'dutydeck.service', status: 'deployed' }));
      write(join(deployments, name, 'dutydeck.db'), 'x'.repeat(8192));
      return name;
    });
    // 手工部署留下的：没有 manifest、manifest 不带 created_by、manifest 读不了（名字比 deploy 的记录都新）
    const manual = ['20250101T000000Z-aaaaaaa', '20250102T000000Z-bbbbbbb', '20260109T000000Z-ccccccc'];
    write(join(deployments, manual[0]!, 'database.before.sqlite'), 'manual');
    write(join(deployments, manual[1]!, 'manifest.json'), JSON.stringify({ status: 'verified' }));
    write(join(deployments, manual[2]!, 'manifest.json'), '{broken');

    const result = await runDeploy({ source, runtime: bot, restart: false }, deps());

    expect(result, result.error).toMatchObject({ ok: true, status: 'staged', previousRelease: previous });
    // 连同本次共 8 个 deploy 记录：留本次和 own[3..6]，own[0] 是上一版的记录也留下，删 own[1]、own[2]
    expect([...result.prunedRecords!.removed].sort()).toEqual([own[1], own[2]]);
    expect(result.prunedRecords!.freedBytes).toBeGreaterThanOrEqual(2 * 8192);
    expect(readdirSync(deployments).sort()).toEqual([basename(result.release!), ...own.slice(3), own[0]!, ...manual].sort());
    expect(JSON.parse(readFileSync(result.manifest!, 'utf8'))).toMatchObject({
      created_by: 'dutydeck deploy', pruned_records: result.prunedRecords!.removed, records_freed_bytes: result.prunedRecords!.freedBytes
    });
  }, 60_000);

  it('看不了运行中的进程时只清 .partial，不删旧发布目录', async () => {
    const old = oldReleases(6);
    mkdirSync(join(releases, '.x.partial'));

    const result = await runDeploy({ source, runtime: bot, restart: false }, deps({ processPaths: () => undefined }));

    expect(result.pruned).toMatchObject({ removed: ['.x.partial'], inUse: [] });
    expect(old.every(dir => existsSync(dir))).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('/proc'));
  }, 60_000);
});

describe('dutydeck deploy 与 systemd unit', () => {
  let tmp: string;

  beforeEach(() => { tmp = realpathSync(mkdtempSync(join(tmpdir(), 'dutydeck-deploy-unit-'))); });
  afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

  function systemctl(script: string, fragmentPath: string, environment = 'PATH=/usr/bin', execArgs = `--database ${tmp}/bot.db --local-only --port 4311`, initialPid = 4242) {
    let pid = initialPid;
    const calls: string[] = [];
    const runCommand = async (command: string, args: readonly string[]): Promise<AutostartCommandOutput> => {
      calls.push([command, ...args].join(' '));
      if (args[1] === 'restart') pid = 4243;
      if (args[1] !== 'show') return { status: 0, stdout: '', stderr: '' };
      return {
        status: 0, stderr: '',
        stdout: [
          'LoadState=loaded', 'SubState=running', `MainPID=${pid}`, `Environment=${environment}`, `WorkingDirectory=${tmp}`, `FragmentPath=${fragmentPath}`,
          `ExecStart={ path=/opt/node/bin/node ; argv[]=/opt/node/bin/node ${script} ${execArgs} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }`
        ].join('\n')
      };
    };
    return { calls, runCommand };
  }

  it.each(['unreadable', 'invalid'])('refuses deployment before staging when target .env is %s', async mode => {
    const releases = join(tmp, 'releases');
    if (mode === 'unreadable') mkdirSync(join(tmp, '.env'));
    else writeFileSync(join(tmp, '.env'), 'DUTYDECK_PORT=credential-invalid-port\n');
    const sys = systemctl(join(releases, 'current/dist/cli.js'), join(tmp, 'unit.service'), '', '');
    const result = await runDeploy({ unit: 'dutydeck-fixture.service', source: join(tmp, 'unused') }, {
      ...sys, platform: 'linux', env: {}, info: vi.fn(), warn: vi.fn(), fetch: vi.fn()
    });
    expect(result).toMatchObject({ ok: false, status: 'refused', error: expect.stringContaining(join(tmp, '.env')) });
    expect(result.error).not.toContain('credential');
    expect(sys.calls.some(call => call.includes(' restart '))).toBe(false);
    expect(existsSync(releases)).toBe(false);
  });

  it.each([false, true])('backs up the .env-only database and protects it from rollback after migration=%s', async migrate => {
    const source = fakeCheckout(join(tmp, 'checkout'));
    const releases = join(tmp, 'releases');
    const database = join(tmp, 'workspace', 'actual.db');
    const wrongDatabase = join(tmp, '.dutydeck', 'dutydeck.db');
    for (const [path, marker] of [[database, 'actual'], [wrongDatabase, 'wrong-default']] as const) {
      mkdirSync(dirname(path), { recursive: true });
      const db = new Database(path);
      db.exec('CREATE TABLE configs (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
      db.prepare('INSERT INTO configs VALUES (?, ?)').run('marker', marker);
      db.close();
    }
    writeFileSync(join(tmp, '.env'), 'DUTYDECK_DEFAULT_CWD=workspace\nDUTYDECK_DATABASE_URL=actual.db\nDUTYDECK_PORT=4311\nDUTYDECK_LOCAL_ONLY=true\n');
    const previous = join(releases, '20261021T000000Z-aaaaaaa');
    write(join(previous, 'dist/cli.js'), "console.log('old-version');\n");
    link('20261021T000000Z-aaaaaaa', join(releases, 'current'));
    const sys = systemctl(join(releases, 'current/dist/cli.js'), join(tmp, 'unit.service'), '', '--port 4311 --local-only', process.pid);
    let stopped = false;
    let restarts = 0;
    const requests: string[] = [];
    const result = await runDeploy({ unit: 'dutydeck-fixture.service', source, node: process.execPath }, {
      platform: 'linux', checkSqlite: passingSqlite, env: {}, processRelease: () => previous, processPaths: () => [], info: vi.fn(), warn: vi.fn(), healthTimeoutMs: 0,
      runCommand: async (command, args) => {
        if (args[1] === 'stop') stopped = true;
        if (args[1] === 'restart') {
          restarts++;
          if (migrate && restarts === 1) {
            const db = new Database(database);
            try { db.exec("ALTER TABLE configs ADD COLUMN migrated TEXT; INSERT INTO schema_migrations VALUES (999999, 'test')"); }
            finally { db.close(); }
          }
        }
        const shown = await sys.runCommand(command, args);
        return stopped && args[1] === 'show' ? { ...shown, stdout: shown.stdout.replace(/MainPID=\d+/, 'MainPID=0') } : shown;
      },
      fetch: async input => {
        const url = new URL(String(input));
        expect(url.origin).toBe('http://127.0.0.1:4311');
        requests.push(url.pathname);
        return new Response(JSON.stringify({ ok: !migrate, runningTasks: 0, draining: true }), { status: url.pathname === '/health' && migrate ? 503 : 200 });
      }
    });
    expect(result, result.error).toMatchObject({ ok: !migrate, status: migrate ? 'rollback_failed' : 'deployed' });
    const manifest = JSON.parse(readFileSync(result.manifest!, 'utf8'));
    expect(basename(manifest.database_backup)).toBe('actual.db');
    const backup = new Database(manifest.database_backup, { readonly: true });
    try {
      expect(backup.prepare('SELECT value FROM configs WHERE key=?').get('marker')).toEqual({ value: 'actual' });
      expect(backup.prepare('SELECT COUNT(*) FROM schema_migrations').pluck().get()).toBe(0);
    } finally { backup.close(); }
    expect(restarts).toBe(1);
    expect(realpathSync(join(releases, 'current'))).toBe(result.release);
    expect(requests).toContain('/api/system/drain');
    expect(requests).toContain('/api/system/activity');
    if (migrate) {
      expect(stopped).toBe(true);
      expect(manifest.rollback_blocked_reason).toContain('schema');
      expect(manifest.schema_fingerprint_before).not.toBe(manifest.schema_fingerprint_at_rollback);
      const db = new Database(database, { readonly: true });
      try { expect(db.prepare('SELECT MAX(version) FROM schema_migrations').pluck().get()).toBe(999999); }
      finally { db.close(); }
    }
  });

  it.each(['unit', 'directory', 'port'])('refuses another runtime before draining on a conflicting %s', async mismatch => {
    const source = fakeCheckout(join(tmp, 'checkout'));
    const runtime = mismatch === 'directory' ? join(tmp, 'other') : tmp;
    const unit = 'fixture.service';
    write(join(runtime, 'deployment.json'), JSON.stringify({ unit: mismatch === 'unit' ? 'other.service' : unit, address: mismatch === 'port' ? 'http://127.0.0.1:4312' : 'http://127.0.0.1:4311', databasePath: join(tmp, 'other.db') }));
    const sys = systemctl(join(tmp, 'releases/current/dist/cli.js'), join(tmp, 'unit.service'));
    const fetch = vi.fn();
    const result = await runDeploy({ unit, runtime, source }, { ...sys, platform: 'linux', fetch, checkSqlite: passingSqlite });
    expect(result).toMatchObject({ status: 'refused', error: expect.stringContaining('不一致') });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([false, true])('backs up the environment database, with deployment metadata priority=%s', async useMetadata => {
    const source = fakeCheckout(join(tmp, 'checkout'));
    const releases = join(tmp, 'releases');
    const custom = join(tmp, 'custom.db');
    const metadata = join(tmp, 'metadata.db');
    for (const [path, marker] of [[custom, 'environment'], [metadata, 'metadata'], [join(tmp, '.dutydeck/dutydeck.db'), 'wrong-default']] as const) {
      mkdirSync(dirname(path), { recursive: true });
      const db = new Database(path);
      db.exec('CREATE TABLE configs (key TEXT PRIMARY KEY, value TEXT)');
      db.prepare('INSERT INTO configs VALUES (?, ?)').run('marker', marker);
      db.close();
    }
    writeFileSync(join(tmp, 'deployment.json'), JSON.stringify({ databasePath: metadata, address: 'http://127.0.0.1:4311' }));
    const sys = systemctl(join(releases, 'current/dist/cli.js'), join(tmp, 'unit.service'), `DUTYDECK_DATABASE_URL=${custom}`, '--local-only --port 4311', 0);
    const result = await runDeploy({ unit: 'dutydeck-fixture.service', source, node: process.execPath, ...(useMetadata ? { runtime: tmp } : {}) }, {
      ...sys, platform: 'linux', checkSqlite: passingSqlite, env: {}, processPaths: () => [], info: vi.fn(), warn: vi.fn(),
      fetch: async () => new Response(JSON.stringify({ ok: true, runningTasks: 0, draining: true }))
    });
    expect(result, result.error).toMatchObject({ ok: true, status: 'deployed' });
    const manifest = JSON.parse(readFileSync(result.manifest!, 'utf8'));
    expect(basename(manifest.database_backup)).toBe(useMetadata ? 'metadata.db' : 'custom.db');
    const backup = new Database(manifest.database_backup, { readonly: true });
    try { expect(backup.prepare('SELECT value FROM configs WHERE key=?').get('marker')).toEqual({ value: useMetadata ? 'metadata' : 'environment' }); }
    finally { backup.close(); }
    expect(sys.calls.filter(call => call.includes(' restart '))).toEqual(['systemctl --user restart dutydeck-fixture.service']);
  });

  it('unit 还没改跑 releases/current 时拒绝部署，--print-unit 给出改写后的 unit', async () => {
    const unitFile = join(tmp, 'dutydeck-tag.service');
    const original = `[Service]\nWorkingDirectory=${tmp}\nExecStart=/opt/node/bin/node ${tmp}/runtime/dist/cli.js --database ${tmp}/bot.db --local-only --port 4311\nRestart=always\n`;
    writeFileSync(unitFile, original);
    const sys = systemctl(`${tmp}/runtime/dist/cli.js`, unitFile);
    const deps: DeployDeps = { runCommand: sys.runCommand, platform: 'linux', info: vi.fn(), warn: vi.fn() };

    const refusedResult = await runDeploy({ unit: 'dutydeck-tag.service', releases: join(tmp, 'releases'), source: join(tmp, 'nowhere') }, deps);
    expect(refusedResult).toMatchObject({ ok: false, status: 'refused' });
    expect(refusedResult.error).toContain('--print-unit');
    expect(sys.calls.some(call => call.includes(' restart '))).toBe(false);

    const lock = new Database(join(tmp, 'releases/.deploy-lock.sqlite'), { timeout: 0 });
    lock.exec('BEGIN IMMEDIATE');
    let printed: DeployResult;
    try { printed = await runDeploy({ unit: 'dutydeck-tag.service', releases: join(tmp, 'releases'), printUnit: true }, deps); }
    finally { lock.close(); }
    expect(printed).toMatchObject({ ok: true, status: 'unit', unitPath: unitFile });
    expect(printed.unitFile).toBe(original.replace(`${tmp}/runtime/dist/cli.js`, `${tmp}/releases/current/dist/cli.js`));
    expect(readFileSync(unitFile, 'utf8')).toBe(original);
  });

  it.each([false, true])('quotes a new release path containing spaces while preserving existing arguments (quoted original: %s)', async quoted => {
    const unitFile = join(tmp, 'fixture.service');
    const oldScript = join(tmp, 'runtime/dist/cli.js');
    const interpreter = quoted ? `"${process.execPath}"` : process.execPath;
    const originalScript = quoted ? `"${oldScript}"` : oldScript;
    const tail = ' --database "/tmp/database fixture.db" --local-only --port 4311';
    const original = `[Service]\nExecStart=${interpreter} ${originalScript}${tail}\nRestart=always\n`;
    writeFileSync(unitFile, original);
    const sys = systemctl(oldScript, unitFile);
    const result = await runDeploy({ unit: 'fixture.service', releases: join(tmp, 'release space'), printUnit: true }, {
      runCommand: sys.runCommand, platform: 'linux', info: vi.fn(), warn: vi.fn()
    });
    const script = join(tmp, 'release space/current/dist/cli.js');
    expect(result).toMatchObject({ ok: true, status: 'unit' });
    expect(result.unitFile).toBe(`[Service]\nExecStart=${interpreter} "${script}"${tail}\nRestart=always\n`);
    expect(readFileSync(unitFile, 'utf8')).toBe(original);
    expect(sys.calls.every(call => call.includes(' show '))).toBe(true);
  });

  it.skipIf(process.platform !== 'linux' || spawnSync('systemd-analyze', ['--version']).status !== 0)('systemd parses the printed entry as one path and the harmless entry receives the original arguments', async () => {
    const unitFile = join(tmp, 'parser.service');
    const oldScript = join(tmp, 'old/dist/cli.js');
    writeFileSync(unitFile, `[Unit]\nDefaultDependencies=no\n[Service]\nExecStart=${process.execPath} ${oldScript} --database "/tmp/database fixture.db" --local-only\n`);
    const sys = systemctl(oldScript, unitFile);
    const result = await runDeploy({ unit: 'parser.service', releases: join(tmp, 'release space'), printUnit: true }, {
      runCommand: sys.runCommand, platform: 'linux', info: vi.fn(), warn: vi.fn()
    });
    expect(result.ok).toBe(true);
    const script = join(tmp, 'release space/current/dist/cli.js');
    write(script, 'console.log(JSON.stringify({ reached: true, args: process.argv.slice(2) }))');
    writeFileSync(unitFile, result.unitFile!);
    const verification = spawnSync('systemd-analyze', ['--user', '--generators=no', 'verify', unitFile], {
      encoding: 'utf8', env: { ...process.env, HOME: tmp, XDG_RUNTIME_DIR: tmp, SYSTEMD_UNIT_PATH: tmp, SYSTEMD_LOG_LEVEL: 'debug' }
    });
    expect(verification.status, verification.stderr).toBe(0);
    const command = verification.stdout.split('\n').find(line => line.includes('Command Line:'))?.trim().replace(/^Command Line: /, '');
    expect(command).toBeDefined();
    // This fixture has ordinary paths and double quotes only; parse systemd's rendered argument boundaries.
    const argv = splitSystemdShowStrings(command!);
    expect(argv).toEqual([process.execPath, script, '--database', '/tmp/database fixture.db', '--local-only']);
    const child = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8', env: { HOME: tmp } });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({ reached: true, args: ['--database', '/tmp/database fixture.db', '--local-only'] });
  });

  it('unit 已跑 releases/current 时从 ExecStart 推出发布目录，不再以 unit 布局为由拒绝', async () => {
    const releases = join(tmp, 'releases');
    const script = join(releases, 'current', 'dist', 'cli.js');
    const unitFile = join(tmp, 'unit.service');
    writeFileSync(unitFile, `ExecStart=/opt/node/bin/node ${script} --port 4311\n`);
    const sys = systemctl(script, unitFile);
    const deps: DeployDeps = { runCommand: sys.runCommand, platform: 'linux', info: vi.fn(), warn: vi.fn() };

    const printed = await runDeploy({ unit: 'dutydeck-tag.service', printUnit: true }, deps);
    expect(printed.unitFile).toBe(`ExecStart=/opt/node/bin/node ${script} --port 4311\n`);
    const deployed = await runDeploy({ unit: 'dutydeck-tag.service', source: join(tmp, 'nowhere') }, deps);
    expect(deployed).toMatchObject({ ok: false, status: 'refused' });
    expect(deployed.error).toContain('不是 Dutydeck 检出目录');
  });
});

describe('dutydeck deploy prune', () => {
  let tmp: string;
  let releases: string;
  let deployments: string;
  const noProcesses = () => [] as string[];

  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), 'dutydeck-prune-')));
    releases = join(tmp, 'releases');
    deployments = join(tmp, 'deployments');
    mkdirSync(releases);
    mkdirSync(deployments);
  });
  afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

  const releaseName = (index: number) => `2026010${index}T000000Z-${String(index).repeat(7)}`;
  function makeReleases(count: number, size = 8192) {
    return Array.from({ length: count }, (_, index) => {
      const dir = join(releases, releaseName(index + 1));
      write(join(dir, 'dist', 'cli.js'), 'x'.repeat(size));
      return dir;
    });
  }
  const hoursAgo = (path: string, hours: number) => {
    const at = new Date(Date.now() - hours * 3_600_000);
    utimesSync(path, at, at);
  };
  const names = (dir: string) => readdirSync(dir).sort();

  it('protects unit references when a symlink lives under a different parent', async () => {
    const rel = makeReleases(2);
    write(join(deployments, 'units', 'example.json'), JSON.stringify({ release: rel[0] }));
    const alias = join(tmp, 'alias', 'releases');
    mkdirSync(dirname(alias));
    symlinkSync(releases, alias);
    const result = await runDeployPrune({ releases: alias, keep: '1', dryRun: true }, { processPaths: noProcesses });
    expect(result.ok).toBe(true);
    expect(result.items).toEqual([]);
    expect(result.deployments).toBe(realpathSync(deployments));
  });

  it('keeps the actual rollback release when pruning through a symlink', async () => {
    const [inUse, previous, skipped, current] = makeReleases(4);
    symlinkSync(releaseName(4), join(releases, 'current'));
    write(join(deployments, releaseName(4), 'manifest.json'), JSON.stringify({ release: current, previous_release: previous }));
    const alias = join(tmp, 'alias');
    symlinkSync(releases, alias);
    const result = await runDeployPrune({ releases: alias, keep: '1' }, { processPaths: () => [join(alias, basename(inUse), 'dist/cli.js')] });
    expect(result.ok).toBe(true);
    expect(existsSync(inUse)).toBe(true);
    expect(existsSync(previous)).toBe(true);
    expect(existsSync(skipped)).toBe(false);
    expect(existsSync(current)).toBe(true);
  });

  it('keeps the rollback release recorded beside the alias only', async () => {
    makeReleases(3);
    const alias = join(tmp, 'legacy', 'releases');
    mkdirSync(dirname(alias));
    symlinkSync(releases, alias);
    symlinkSync(releaseName(3), join(releases, 'current'));
    write(join(dirname(alias), 'deployments', releaseName(3), 'manifest.json'),
      JSON.stringify({ release: join(alias, releaseName(3)), previous_release: join(alias, releaseName(1)) }));
    const result = await runDeployPrune({ releases: alias, keep: '1', dryRun: true }, { processPaths: noProcesses });
    expect(result.items.map(item => item.name)).toEqual([releaseName(2)]);
  });

  it('protects a recent unmarked record with an empty manifest', async () => {
    const name = '20260901T000000Z';
    for (const id of [name, '20260902T000000Z']) write(join(deployments, id, 'manifest.json'), '{}');
    const result = await runDeployPrune({ releases, keep: '1', dryRun: true, includeUnmarked: true }, { processPaths: noProcesses });
    expect(result.skipped).toContain(name);
    expect(result.items).toEqual([]);
  });

  it('--dry-run 只报出会删什么和各自大小，不删任何东西', async () => {
    const rel = makeReleases(8);
    link(basename(rel[7]!), join(releases, 'current'));
    const before = names(releases);

    const result = await runDeployPrune({ releases, dryRun: true }, { processPaths: noProcesses });

    expect(result, result.error).toMatchObject({ ok: true, dryRun: true, keep: 5 });
    // 最新 5 个是 04..08；current=08，上一版取名字上紧邻的 07；03、02、01 超出，全部是预览项
    expect(result.items.map(item => item.name)).toEqual([releaseName(3), releaseName(2), releaseName(1)]);
    expect(result.items.every(item => item.kind === 'release' && item.bytes >= 8192)).toBe(true);
    expect(result.freedBytes).toBe(result.items.reduce((sum, item) => sum + item.bytes, 0));
    expect(names(releases)).toEqual([...before, '.deploy-lock.sqlite'].sort());
  });

  it('实删只删超出保留个数的旧版本，不删 current、它的上一版和仍被进程引用的', async () => {
    const rel = makeReleases(8);
    link(basename(rel[2]!), join(releases, 'current'));
    // current=03 的部署记录写明上一版是 01（不是名字上紧邻的 02）
    write(join(deployments, releaseName(3), 'manifest.json'), JSON.stringify({ created_by: 'dutydeck deploy', release: rel[2], previous_release: rel[0] }));
    // 02 被一个进程引用
    const processPaths = () => [`dutydeck_relay_command=${rel[1]}/dist/cli.js`];

    const result = await runDeployPrune({ releases }, { processPaths });

    expect(result, result.error).toMatchObject({ ok: true, dryRun: false, inUse: [releaseName(2)] });
    expect(result.items).toEqual([]);
    expect(names(releases)).toEqual([...rel.map(dir => basename(dir)), 'current', '.deploy-lock.sqlite'].sort());

    const tight = await runDeployPrune({ releases, keep: '2' }, { processPaths });
    // 保留 08、07；03 是 current、01 是上一版、02 被引用，04..06 删除
    expect(tight.items.map(item => item.name).sort()).toEqual([releaseName(4), releaseName(5), releaseName(6)]);
    expect(names(releases)).toEqual([releaseName(1), releaseName(2), releaseName(3), releaseName(7), releaseName(8), 'current', '.deploy-lock.sqlite'].sort());
  });

  it.each([false, true])('其他 unit 最近成功的 release 在无进程引用时也保留（发布根使用软链=%s）', async linked => {
    const old = join(releases, '20260901T100000Z-aaaaaaa');
    const current = join(releases, '20261001T100000Z-bbbbbbb');
    mkdirSync(old); mkdirSync(current);
    symlinkSync(basename(current), join(releases, 'current'));
    write(join(deployments, 'units/other.json'), JSON.stringify({ unit: 'other.service', release: old }));
    const alias = join(tmp, 'linked-releases');
    if (linked) symlinkSync(basename(releases), alias);
    const result = await runDeployPrune({ releases: linked ? alias : releases, keep: '1' }, { processPaths: noProcesses });
    expect(result.ok).toBe(true);
    expect(existsSync(old)).toBe(true);
    expect(result.items).toEqual([]);
  });

  it('看不了进程时不删旧版本；刚改过的 .partial 当作进行中的部署不动，陈旧的才清', async () => {
    makeReleases(7);
    mkdirSync(join(releases, '.fresh.partial'));
    mkdirSync(join(releases, '.stale.partial'));
    hoursAgo(join(releases, '.stale.partial'), 2);

    const result = await runDeployPrune({ releases }, { processPaths: () => undefined, warn: vi.fn() });

    expect(result.items.map(item => item.name)).toEqual(['.stale.partial']);
    expect(result.skipped).toEqual(['.fresh.partial']);
    expect(names(releases)).toEqual(['.deploy-lock.sqlite', '.fresh.partial', ...Array.from({ length: 7 }, (_, i) => releaseName(i + 1))].sort());
  });

  it('部署记录默认只清 deploy 写的；--include-unmarked 才算上手工部署的，进行中或仍被引用的不动', async () => {
    makeReleases(1);
    const own = Array.from({ length: 3 }, (_, i) => `2026020${i + 1}T000000Z-aaaaaaa`);
    for (const name of own) write(join(deployments, name, 'manifest.json'), JSON.stringify({ created_by: 'dutydeck deploy' }));
    const legacy = ['20260901T000000Z', '20260902T000000Z', '20260903T000000Z', '20260904T000000Z'];
    for (const name of legacy) { write(join(deployments, name, 'database.before.sqlite'), 'y'.repeat(4096)); hoursAgo(join(deployments, name), 48); }
    hoursAgo(join(deployments, legacy[3]!), 0); // 刚改过、没有 manifest：可能是进行中的部署
    write(join(deployments, 'current-deployment-path'), 'x');
    mkdirSync(join(deployments, 'notes'));
    const processPaths = () => [`cwd=${join(deployments, legacy[0]!)}/main`];

    const plain = await runDeployPrune({ releases, keep: '2' }, { processPaths });
    expect(plain.items.map(item => item.name)).toEqual([own[0]]);
    expect(names(deployments)).toEqual([...own.slice(1), ...legacy, 'current-deployment-path', 'notes'].sort());

    const all = await runDeployPrune({ releases, keep: '2', includeUnmarked: true }, { processPaths });
    // 按名字最新 2 个：legacy[3]（进行中，本就在保留里）、legacy[2]；其余 own[1]、own[2]、legacy[1] 删，legacy[0] 被进程引用
    expect(all.items.map(item => item.name).sort()).toEqual([own[1], own[2], legacy[1]].sort());
    expect(all.skipped).toEqual([legacy[0]]);
    expect(names(deployments)).toEqual([legacy[0]!, legacy[2]!, legacy[3]!, 'current-deployment-path', 'notes'].sort());
  });

  it('deploy 建的、超过 24 小时仍没有 manifest 的记录不占保留个数直接清；新的和手工部署的不动', async () => {
    makeReleases(1);
    const stale = '20261023T100214Z-0f4ecc6-62ohTW', fresh = '20261029T100214Z-0f4ecc6-AbCdEf', manual = '20250101T000000Z-aaaaaaa';
    for (const [name, hours] of [[stale, 25], [fresh, 23], [manual, 48]] as const) {
      write(join(deployments, name, 'dutydeck.db'), 'w'.repeat(8192));
      hoursAgo(join(deployments, name), hours);
    }

    const preview = await runDeployPrune({ releases, dryRun: true }, { processPaths: noProcesses });
    expect(preview.items).toEqual([{ kind: 'unfinished', name: stale, bytes: expect.any(Number) }]);
    expect(names(deployments)).toEqual([fresh, manual, stale].sort());

    const result = await runDeployPrune({ releases }, { processPaths: noProcesses });
    expect(result.items.map(item => item.name)).toEqual([stale]);
    expect(names(deployments)).toEqual([fresh, manual].sort());
  });

  it('数据库备份只留最新 2 份（current 的算一份），更早的只删 manifest 记下的备份文件', async () => {
    const rel = makeReleases(4);
    link(basename(rel[3]!), join(releases, 'current'));
    const outside = join(tmp, 'elsewhere.db');
    write(outside, 'keep');
    for (let index = 1; index <= 4; index++) {
      const name = releaseName(index);
      write(join(deployments, name, 'dutydeck.db'), 'b'.repeat(8192));
      write(join(deployments, name, 'manifest.json'), JSON.stringify({
        created_by: 'dutydeck deploy', unit: 'dutydeck.service', database_backup: join(deployments, name, 'dutydeck.db'),
        ...(index === 1 ? { database_before_rollback: outside } : {}), ...(index === 2 ? { database_before_rollback: join(deployments, name, 'dutydeck.db.before-rollback') } : {})
      }));
    }
    write(join(deployments, releaseName(2), 'dutydeck.db.before-rollback'), 'r'.repeat(4096));

    const result = await runDeployPrune({ releases }, { processPaths: noProcesses });

    expect(result, result.error).toMatchObject({ ok: true });
    expect(result.items.map(item => [item.kind, item.name])).toEqual([
      ['backup', `${releaseName(2)}/dutydeck.db`], ['backup', `${releaseName(2)}/dutydeck.db.before-rollback`], ['backup', `${releaseName(1)}/dutydeck.db`]
    ]);
    expect([1, 2, 3, 4].map(index => existsSync(join(deployments, releaseName(index), 'dutydeck.db')))).toEqual([false, false, true, true]);
    expect([1, 2, 3, 4].every(index => existsSync(join(deployments, releaseName(index), 'manifest.json')))).toBe(true);
    expect(existsSync(outside)).toBe(true);
  });

  it('没记 unit 的旧部署记录分不出属于哪个数据库，备份不按份数删', async () => {
    const rel = makeReleases(4);
    link(basename(rel[3]!), join(releases, 'current'));
    for (let index = 1; index <= 4; index++) {
      const name = releaseName(index);
      write(join(deployments, name, 'dutydeck.db'), 'b'.repeat(8192));
      write(join(deployments, name, 'manifest.json'), JSON.stringify({ created_by: 'dutydeck deploy', database_backup: join(deployments, name, 'dutydeck.db') }));
    }

    const result = await runDeployPrune({ releases }, { processPaths: noProcesses });

    expect(result, result.error).toMatchObject({ ok: true, items: [] });
    expect([1, 2, 3, 4].every(index => existsSync(join(deployments, releaseName(index), 'dutydeck.db')))).toBe(true);
  });

  it('--include-unmarked 看不了进程时不删手工部署的记录', async () => {
    makeReleases(1);
    for (const name of ['20260901T000000Z', '20260902T000000Z', '20260903T000000Z']) { write(join(deployments, name, 'f'), 'z'); hoursAgo(join(deployments, name), 48); }

    const result = await runDeployPrune({ releases, keep: '1', includeUnmarked: true }, { processPaths: () => undefined });

    expect(result.items).toEqual([]);
    expect(result.skipped).toEqual(['20260902T000000Z', '20260901T000000Z']);
    expect(readdirSync(deployments)).toHaveLength(3);
  });

  it.skipIf(process.getuid?.() === 0)('单项删不掉时继续清理其余的，并报失败', async () => {
    makeReleases(7);
    const stuck = join(releases, releaseName(1), 'dist');
    chmodSync(stuck, 0o500);
    try {
      const result = await runDeployPrune({ releases }, { processPaths: noProcesses });
      expect(result.ok).toBe(false);
      expect(result.error).toContain(releaseName(1));
      expect(result.items.map(item => item.name)).toEqual([releaseName(2)]);
    } finally {
      chmodSync(stuck, 0o700);
    }
  });

  it('--keep 只接受正整数；发布目录不存在时报错且不创建', async () => {
    expect(await runDeployPrune({ releases, keep: '0' })).toMatchObject({ ok: false, error: expect.stringContaining('--keep') });
    expect(await runDeployPrune({ releases, keep: 'x' })).toMatchObject({ ok: false });
    const missing = join(tmp, 'nope');
    expect(await runDeployPrune({ releases: missing })).toMatchObject({ ok: false, error: expect.stringContaining('不存在') });
    expect(existsSync(missing)).toBe(false);
  });
});
