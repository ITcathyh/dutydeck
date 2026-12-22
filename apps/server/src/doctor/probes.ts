import { liveLarkSecretKey, LocalFileSecretProvider, secretDirectoryForDatabase, SecretProviderError } from '@dutydeck/secret-provider';
import { createConfigReader } from '@dutydeck/storage/helpers';
/**
 * doctor 的默认外部探针。
 *
 * 这里是整个体检模块唯一碰真实系统的地方，全部经 DoctorDependencies 注入，
 * 测试不会走到本文件。每个探针的副作用（有则必须写明）都记在各自注释里。
 */
import Database from 'better-sqlite3';
import { createServer } from 'node:net';
import { execFile, execFileSync } from 'node:child_process';
import type { AgentProbe, DatabaseProbe, DatabaseProbeResult, PortProbe, PortProbeOutcome } from './types.js';
import { existsSync, realpathSync } from 'node:fs';

const UNPRICED_USAGE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

interface VersionRow { version: number | null }

/** Represent file-backed credentials by presence alone for all read-only doctor checks. */
function inspectBotCredentials(database: string, raw: string): string {
  let bots: unknown;
  try { bots = JSON.parse(raw); } catch { return raw; }
  if (!Array.isArray(bots) || !bots.some(bot => bot?.appSecretRef)) return raw;
  for (const bot of bots) {
    if (!bot?.appSecretRef) continue;
    try {
      const provider = new LocalFileSecretProvider(secretDirectoryForDatabase(realpathSync(database)));
      const { availability } = provider.inspect(liveLarkSecretKey(bot.appId.trim(), bot.appSecretRef));
      if (availability === 'available') bot.appSecret = 'configured';
      if (availability === 'unreadable') delete bot.appSecret;
    } catch (error) {
      if (!(error instanceof SecretProviderError && error.code === 'SECRET_DIRECTORY_MISSING')) delete bot.appSecret;
    }
    delete bot.appSecretRef;
  }
  return JSON.stringify(bots);
}

/**
 * 只读打开数据库，一次读完需要的键后立刻关闭。
 *
 * 为什么不用 createRepositories：它会 mkdir、创建库文件、打开 WAL、可能
 * VACUUM INTO 出一份备份、并跑完所有 migration —— 体检做这些等于把「诊断」
 * 变成「改动」，一个只想看看哪里坏了的用户会被顺手改掉磁盘状态。
 *
 * ⚠️ 已知副作用（无法避免）：对 journal_mode=WAL 的库，即便 readonly 打开，
 * SQLite 也会创建 `-wal` / `-shm` 边车文件（实测确认）。这是 SQLite 自身行为，
 * `immutable=1` 虽能免除但会在正常库上直接 SQLITE_CANTOPEN，代价更大。
 * 这两个边车文件不改变库内数据，是本模块唯一容许的写入。
 */
export const defaultDatabaseProbe: DatabaseProbe = (path, keys, prefixes = []) => {
  // fileMustExist 之外再显式判存：体检绝不因为「检查了一下」而把库建出来。
  if (!existsSync(path)) return { exists: false };
  const result: DatabaseProbeResult = { exists: true };
  let db: Database.Database | undefined;
  try {
    db = new Database(path, { readonly: true, fileMustExist: true });
    try {
      const row = db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as VersionRow | undefined;
      if (row && row.version !== null) result.appliedVersion = row.version;
    } catch {
      // 表不存在（库尚未迁移过）不是错误，交由上层按 appliedVersion 缺失处理。
    }
    if (keys.length > 0 || prefixes.length > 0) {
      const values: Record<string, string | undefined> = {};
      const reader = createConfigReader(db);
      for (const key of keys) {
        try { values[key] = reader.get(key); }
        catch { values[key] = undefined; } // A partially initialized database can lack configs.
      }
      for (const prefix of prefixes) {
        try { for (const row of reader.list(prefix)) values[row.key] = row.value; }
        catch { /* Keep the remaining probe results when configs is unreadable. */ }
      }
      if (values['lark.bots']) values['lark.bots'] = inspectBotCredentials(path, values['lark.bots']);
      result.values = values;
    }
    // 空闲页：只读 pragma，读不到就不报。
    try {
      const pageSize = db.pragma('page_size', { simple: true });
      const pageCount = db.pragma('page_count', { simple: true });
      const freelistCount = db.pragma('freelist_count', { simple: true });
      if ([pageSize, pageCount, freelistCount].every(value => typeof value === 'number')) {
        result.pages = { pageSize: pageSize as number, pageCount: pageCount as number, freelistCount: freelistCount as number };
      }
    } catch {
      // 读不到页统计不影响其他检查。
    }
    // 账本实际计价失败的型号；表不存在（旧库）时不报这一项，库仍算可读。
    try {
      const since = new Date(Date.now() - UNPRICED_USAGE_WINDOW_MS).toISOString();
      const rows = db.prepare("SELECT DISTINCT model FROM usage_ledger WHERE recorded_at >= ? AND data_status = 'unpriced' AND unpriced_reason = 'unknown_model' AND model IS NOT NULL").all(since) as Array<{ model: string }>;
      result.unpricedUsageModels = rows.map(row => row.model);
    } catch {
      // 没有 usage_ledger 表。
    }
    try {
      const rows = db.prepare("SELECT DISTINCT channel_bot_id AS id FROM role_assignments WHERE role = 'admin' AND group_binding_id IS NULL AND state = 'active' AND (expires_at IS NULL OR expires_at > ?)").all(new Date().toISOString()) as Array<{ id: string }>;
      result.botsWithAdmin = rows.map(row => row.id);
    } catch {
      // 没有 role_assignments 表。
    }
    return result;
  } catch (error) {
    return { exists: true, error: error instanceof Error ? error.message : String(error) };
  } finally {
    // 无论成功失败都必须关掉：体检进程随后就退出，泄漏的句柄会让 WAL 边车滞留。
    try { db?.close(); } catch { /* 已经关了 */ }
  }
};

/**
 * 端口占用探测：尝试 bind，EADDRINUSE 即占用。
 *
 * 三条硬约束：
 *   1. 一定关掉 socket —— 探针自己把端口占住的话，紧随其后的 `dutydeck start` 会失败。
 *   2. 超时兜底，绝不挂住整个体检。
 *   3. 探不出来就返回 'unknown'，不冒充 'free'。低端口 EACCES 属于这一类：
 *      绑不上不代表没人在听。
 */
export const defaultPortProbe: PortProbe = (host, port, timeoutMs) => new Promise<PortProbeOutcome>(resolve => {
  const server = createServer();
  let settled = false;
  const finish = (outcome: PortProbeOutcome) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    // close() 对未 listen 的 server 会回调 ERR_SERVER_NOT_RUNNING，忽略即可。
    try { server.close(() => resolve(outcome)); } catch { resolve(outcome); }
    // close 的回调在某些错误路径下不会触发，这里兜一层。
    setTimeout(() => resolve(outcome), 0);
  };
  const timer = setTimeout(() => finish('unknown'), timeoutMs);
  // 事件循环不该被这个探针拖住（体检可能在 CI 里跑）。
  timer.unref?.();
  server.once('error', (error: NodeJS.ErrnoException) => {
    finish(error.code === 'EADDRINUSE' ? 'occupied' : 'unknown');
  });
  server.once('listening', () => finish('free'));
  try {
    // 0.0.0.0 与 :: 语义上是「全部接口」，交给 node 自己选族，不要写死。
    server.listen(host === '0.0.0.0' || host === '::' ? { port } : { host, port });
  } catch {
    finish('unknown');
  }
});

/**
 * 执行一次 `<command> --version`，带超时。不传任何提示词、不连模型；
 * 超时用 SIGKILL 结束子进程，不会留下残余进程。
 */
export const defaultAgentProbe: AgentProbe = (command, timeoutMs) => new Promise(resolve => {
  execFile(command, ['--version'], {
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    maxBuffer: 64 * 1024,
    windowsHide: true,
    env: { ...process.env, NO_COLOR: '1' }
  }, (error, stdout, stderr) => {
    const firstLine = (text: string) => text.split(/\r?\n/).map(line => line.trim()).find(Boolean)?.slice(0, 100);
    if (!error) {
      resolve({ status: 'ok', version: firstLine(String(stdout)) ?? firstLine(String(stderr)) ?? '(无版本输出)' });
      return;
    }
    const failure = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
    if (failure.code === 'ENOENT') resolve({ status: 'not_found' });
    else if (failure.killed || failure.code === 'ETIMEDOUT') resolve({ status: 'timeout' });
    else {
      const reason = firstLine(String(stderr)) ?? firstLine(String(stdout));
      resolve({ status: 'failed', detail: `${typeof failure.code === 'number' ? `退出码 ${failure.code}` : failure.code ?? failure.message}${reason ? `：${reason}` : ''}` });
    }
  });
});

/** 读进程的有效 uid（`ps -o uid=`，Linux 与 macOS 都有）。进程不存在、没有 ps 或输出不是数字时返回 undefined。只读。 */
export function defaultProcessUid(pid: number): number | undefined {
  try {
    const output = execFileSync('ps', ['-o', 'uid=', '-p', String(pid)], { encoding: 'utf8', timeout: 1_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return /^\d+$/.test(output) ? Number(output) : undefined;
  } catch {
    return undefined;
  }
}
