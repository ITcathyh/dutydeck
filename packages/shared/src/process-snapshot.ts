import { readdirSync, readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { parseProcStat, procStatExited } from './proc-stat.js';

/**
 * Process tree of one Agent child spawned by ACPX, read from Linux /proc. Other platforms see only the root.
 * Members are identified by PID plus start time so a reused PID is never signalled or counted as alive.
 */
export interface ProcessStat { ppid: number; pgid: number; session: number; start: string; zombie: boolean; /** utime + stime + cutime + cstime, in USER_HZ ticks. */ ticks: number }
export type ProcessTable = Map<number, ProcessStat>;
export interface TreeMember { pid: number; start: string }

/** Read errors that mean the process is gone: ENOENT, or ESRCH while its /proc entry is torn down. */
const EXITED_CODES: readonly string[] = ['ENOENT', 'ESRCH'];
const vanished = (error: unknown, exited = EXITED_CODES) => exited.includes((error as NodeJS.ErrnoException).code ?? '');

function toProcessStat(raw: string): ProcessStat {
  const stat = parseProcStat(raw);
  return { ppid: stat.ppid, pgid: stat.pgid, session: stat.session, start: stat.start, zombie: procStatExited(stat), ticks: stat.cpuTicks };
}
export function readStat(pid: number): ProcessStat | undefined {
  try { return toProcessStat(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return undefined; }
}
/** Raw /proc/<pid>/stat; undefined when the read fails with one of the `exited` codes (default ENOENT, ESRCH). Any other read error throws. */
export function readProcStatRaw(pid: number, exited = EXITED_CODES): string | undefined {
  try { return readFileSync(`/proc/${pid}/stat`, 'utf8'); }
  catch (error) { if (vanished(error, exited)) return undefined; throw error; }
}
export interface ScanOptions {
  /** Receives each process's raw stat text by PID string, for callers that re-check identity later. */
  raw?: Map<string, string>;
  /** Throw when /proc cannot be listed (off Linux too) or a stat read fails for any reason but the process exiting. */
  strict?: boolean;
  /** Read error codes that count as the process exiting, so it is skipped; default ENOENT and ESRCH. */
  exited?: readonly string[];
}
/** Every readable process; by default empty off Linux or when /proc cannot be listed. One synchronous pass over /proc, so share it. */
export function scanProcesses({ raw, strict = false, exited }: ScanOptions = {}): ProcessTable {
  const table: ProcessTable = new Map();
  if (!strict && process.platform !== 'linux') return table;
  let names: string[];
  try { names = readdirSync('/proc'); } catch (error) { if (strict) throw error; return table; }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let text: string | undefined;
    try { text = readProcStatRaw(Number(name), exited); } catch (error) { if (strict) throw error; }
    if (text === undefined) continue;
    raw?.set(name, text);
    table.set(Number(name), toProcessStat(text));
  }
  return table;
}
/** The roots present in the table and all their descendants; `allRoots` also keeps roots the scan missed and the children still listed under them. */
export function processTreePids(table: ProcessTable, roots: number[], { allRoots = false } = {}): number[] {
  const children = new Map<number, number[]>();
  for (const [pid, stat] of table) { const list = children.get(stat.ppid); if (list) list.push(pid); else children.set(stat.ppid, [pid]); }
  const pending = allRoots ? [...roots] : roots.filter(pid => table.has(pid));
  const seen = new Set<number>();
  while (pending.length) {
    const pid = pending.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    pending.push(...children.get(pid) ?? []);
  }
  return [...seen];
}

/**
 * Whether any process in the group can still run; orphaned zombies may await PID 1 indefinitely, but can no longer execute.
 * Rejects when /proc cannot be listed or a member's stat read fails for any reason but the member exiting.
 */
export async function processGroupAlive(pgid: number): Promise<boolean> {
  try { process.kill(-pgid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; }
  const entries = (await readdir('/proc')).filter(entry => /^\d+$/.test(entry));
  const live = await Promise.all(entries.map(async pid => {
    try {
      const stat = parseProcStat(await readFile(`/proc/${pid}/stat`, 'utf8'));
      return stat.pgid === pgid && !procStatExited(stat);
    } catch (error) { if (vanished(error)) return false; throw error; }
  }));
  return live.some(Boolean);
}
