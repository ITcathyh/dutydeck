import { readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { parseProcStat, procStatExited, type NativeSessionClient, type NativeTerminalState } from '@dutydeck/shared';

/** 只读观察到的 Agent CLI 进程；这里从不向任何进程发信号。 */
export interface NativeProcess {
  pid: number;
  client: NativeSessionClient;
  args: string[];
  /** 读不到时为空，按判断不了处理。 */
  cwd?: string;
  /** 打开着的会话记录文件；读不到时为空。 */
  transcripts?: string[];
  /** 由 Dutydeck 启动的 Agent。 */
  dutydeck: boolean;
}
export interface ProcessSnapshot {
  /** 能看到本机全部进程。容器里、非 Linux 上看不全，不能据此说原终端已退出。 */
  complete: boolean;
  processes: NativeProcess[];
}

/** 宿主机初始 PID 命名空间的固定编号。 */
const INITIAL_PID_NAMESPACE = 'pid:[4026531836]';

function clientOf(args: string[]): NativeSessionClient | undefined {
  // `node /path/to/cli.js` 这类启动方式，第二个参数才是 CLI。
  for (const arg of args.slice(0, /^(?:node|bun|deno)(?:\.exe)?$/.test(basename(args[0] ?? '')) ? 2 : 1)) {
    const name = basename(arg).replace(/\.(?:js|mjs|cjs|exe)$/, '');
    if (name === 'claude' || /\/(?:claude-code|claude\/versions)\//.test(arg)) return 'claude';
    if (name === 'codex' || arg.includes('/@openai/codex')) return 'codex';
  }
}

export async function scanNativeProcesses(): Promise<ProcessSnapshot> {
  if (process.platform !== 'linux') return { complete: false, processes: [] };
  const complete = await readlink('/proc/self/ns/pid').then(namespace => namespace === INITIAL_PID_NAMESPACE, () => false);
  const pids = (await readdir('/proc').catch(() => [])).filter(name => /^\d+$/.test(name));
  const processes = await Promise.all(pids.map(async (pid): Promise<NativeProcess | undefined> => {
    const root = `/proc/${pid}`;
    try {
      const args = (await readFile(`${root}/cmdline`, 'utf8')).split('\0').filter(Boolean);
      const client = clientOf(args);
      if (!client) return undefined;
      // 其他普通用户的进程写不了本用户的会话文件。
      const owner = (await stat(root)).uid;
      if (owner !== process.getuid!() && owner !== 0) return undefined;
      if (procStatExited(parseProcStat(await readFile(`${root}/stat`, 'utf8')))) return undefined;
      const [cwd, transcripts, environment] = await Promise.all([
        readlink(`${root}/cwd`).catch(() => undefined),
        readdir(`${root}/fd`).then(async fds => (await Promise.all(fds.map(fd => readlink(`${root}/fd/${fd}`).catch(() => '')))).filter(path => path.endsWith('.jsonl')), () => undefined),
        readFile(`${root}/environ`, 'utf8').catch(() => ''),
      ]);
      return { pid: Number(pid), client, args, cwd, transcripts, dutydeck: /(?:^|\0)dutydeck_session_id=./.test(environment) };
    } catch { return undefined; } // 读取期间进程已退出。
  }));
  return { complete, processes: processes.filter(item => item !== undefined) };
}

export interface ClaudeProcessRecord { pid: number; sessionId: string; life: 'alive' | 'dead' | 'unknown' }

async function recordLife(pid: number, procStart: unknown, pidDomain: unknown, localDomain: string | undefined): Promise<ClaudeProcessRecord['life']> {
  // 登记文件来自别的容器或共用主目录的另一台机器，本机查不到那个进程。
  if (pidDomain !== undefined && pidDomain !== localDomain) return 'unknown';
  if (process.platform === 'linux') {
    let info;
    try { info = parseProcStat(await readFile(`/proc/${pid}/stat`, 'utf8')); }
    catch (error) { return ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '') ? 'dead' : 'unknown'; }
    if (procStatExited(info)) return 'dead';
    return typeof procStart !== 'string' ? 'unknown' : procStart === info.start ? 'alive' : 'dead';
  }
  // 信号 0 只查进程是否存在，不影响它；编号可能已被别的进程复用，所以存在也只算判断不了。
  try { process.kill(pid, 0); return 'unknown'; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'dead' : 'unknown'; }
}

/** Claude 在数据目录里为每个运行中的进程登记的会话编号。 */
export async function claudeProcessRecords(dataRoot: string): Promise<ClaudeProcessRecord[]> {
  const directory = join(dataRoot, 'sessions');
  const names = (await readdir(directory).catch(() => [])).filter(name => /^\d+\.json$/.test(name));
  const localDomain = await Promise.all([readFile('/etc/machine-id', 'utf8'), readlink('/proc/self/ns/pid')])
    .then(([machine, namespace]) => `linux:${machine.trim()}:${namespace}`, () => undefined);
  return (await Promise.all(names.map(async name => {
    try {
      const path = join(directory, name);
      if ((await stat(path)).size > 64 * 1024) return undefined;
      const { pid, sessionId, procStart, pidDomain } = JSON.parse(await readFile(path, 'utf8'));
      if (!Number.isSafeInteger(pid) || pid <= 0 || typeof sessionId !== 'string') return undefined;
      return { pid, sessionId: sessionId.toLowerCase(), life: await recordLife(pid, procStart, pidDomain, localDomain) };
    } catch { return undefined; } // 正在被 CLI 改写。
  }))).filter(record => record !== undefined);
}

export interface NativeSessionTarget { client: NativeSessionClient; nativeSessionId: string; cwd: string }
export interface TerminalObservation { state: NativeTerminalState; pid?: number }

/**
 * 原终端是否还在用这个会话。只有看得到全部进程、且没有任何对不上号的同类进程时才说已退出，
 * 其余情况一律是判断不了。
 */
export async function observeTerminal(target: NativeSessionTarget, snapshot: ProcessSnapshot, records: ClaudeProcessRecord[]): Promise<TerminalObservation> {
  const cwd = await realpath(target.cwd).catch(() => target.cwd);
  let unknown = !snapshot.complete;
  if (target.client === 'claude') for (const record of records) {
    if (record.sessionId !== target.nativeSessionId || record.life === 'dead') continue;
    if (record.life === 'alive') return { state: 'running', pid: record.pid };
    unknown = true;
  }
  for (const item of snapshot.processes) {
    if (item.client !== target.client) continue;
    const holds = [...item.args, ...item.transcripts ?? []].some(value => value.toLowerCase().includes(target.nativeSessionId));
    // Codex 的后台服务在终端退出后可能仍打开着会话文件，光凭它不能断定终端还在。
    const service = item.client === 'codex' && item.args.includes('app-server');
    if (holds && !service) return { state: 'running', pid: item.pid };
    if (holds) { unknown = true; continue; }
    // 已经对上别的会话的进程与这个会话无关。
    if (item.dutydeck || service || item.transcripts?.some(path => /\/rollout-[^/]+$/.test(path))) continue;
    if (records.some(record => record.pid === item.pid && record.life === 'alive')) continue;
    if (!item.cwd || !item.transcripts || item.cwd === cwd) unknown = true;
  }
  return { state: unknown ? 'unknown' : 'exited' };
}
