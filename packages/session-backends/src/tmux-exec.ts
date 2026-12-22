import { programStatusCommand } from './program-status-launch.js';
import { runCommand } from './command.js';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shellQuote as shellescape } from '@dutydeck/shared';
import { TmuxError, TmuxServerError, TmuxSessionMissingError, TmuxSessionExistsError, isServerLevelErrorText } from './tmux-errors.js';

/** True when a thrown exec*Sync error is the caller's own timeout deadline
 *  firing — regardless of the exit-status shape Node attached (a timed-out
 *  client can complete and exit cleanly in the same window the kill fires). */
function isTimeoutError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null | undefined)?.code === 'ETIMEDOUT';
}

/**
 * Keep the command passed to tmux short.  Even though tmux accepts argv, the
 * command is transported through its control socket and large prompts,
 * hooks, or provider arguments can exceed that message budget.  A private
 * executable script lets the pane open the complete argv without putting it
 * in the tmux command itself.  The script removes itself before exec so the
 * launch directory never accumulates credentials or stale arguments.
 *
 * The child environment is exported here too, so its values never travel in
 * a tmux client's argv where other local users could read them from
 * /proc/<pid>/cmdline. respawn-pane hands the pane the management client's
 * PATH, so the child's own PATH, including an empty one, is exported after
 * the cleanup commands and before exec. As with PtyBackend, a bare `bin` is
 * then resolved through that PATH.
 */
export async function writeLaunchScript(bin: string, args: string[], environment: Record<string, string>, programStatus?: boolean): Promise<{ path: string; directory: string }> {
  const exports = Object.entries(environment).map(([key, value]) => `${key}=${shellescape(value)}; export ${key}\n`).join('');
  const command = ['exec', ...programStatusCommand(bin, args, programStatus)].map(shellescape).join(' ');
  const directory = await mkdtemp(join(tmpdir(), 'dutydeck-tmux-launch-'));
  const path = join(directory, 'launch.sh');
  try {
    await writeFile(path, `#!/bin/sh\nrm -f -- "$0"\nrmdir -- "$(dirname -- "$0")" 2>/dev/null || true\n${exports}${command}\n`, { mode: 0o700 });
    await chmod(path, 0o700);
    return { path, directory };
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Environment for every `tmux` client invocation. Deliberately minimal:
 * the tmux SERVER seeds its global environment (and thus every future pane's
 * inherited env) from the first client that boots it, so anything
 * session-specific (opts.env / injectEnv) must never travel here.
 * TMUX/TMUX_PANE are stripped so a daemon started inside a tmux session
 * doesn't target that parent server's socket. TMUX_TMPDIR is different: it
 * selects the tmux socket root itself, so every client must preserve it or a
 * backend launched in an isolated namespace will silently create/query the
 * default server instead.
 */
export function tmuxClientEnv(): NodeJS.ProcessEnv {
  const allow = [
    'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG',
    'LC_ALL', 'LC_CTYPE', 'TERM', 'XDG_RUNTIME_DIR', 'TZ', 'TMUX_TMPDIR',
  ];
  const out: NodeJS.ProcessEnv = {};
  for (const key of allow) {
    const v = process.env[key];
    if (v !== undefined) out[key] = v;
  }
  return out;
}

/** Map a failed management command to the right typed error. */
export function classifyFailure(err: unknown, op: string): TmuxError {
  const e = err as (NodeJS.ErrnoException & {
    status?: number | null;
    signal?: string | null;
    stderr?: Buffer | string;
  }) | null | undefined;
  const stderrText = (e?.stderr?.toString?.() ?? '').trim();
  const detail = stderrText || e?.message || String(err);
  // Deadline first: a timed-out client can surface a clean numeric exit when
  // its completion races the kill — still "no answer", never deterministic.
  if (isTimeoutError(e)) return new TmuxServerError(`${op}: command timeout (${detail})`, stderrText);
  if (e && typeof e.status === 'number' && !e.signal) {
    if (/duplicate session/i.test(stderrText)) return new TmuxSessionExistsError(`${op}: ${detail}`, stderrText);
    if (/can't find session|can't find pane/i.test(stderrText)) return new TmuxSessionMissingError(`${op}: ${detail}`, stderrText);
    if (isServerLevelErrorText(stderrText) || /no server running/i.test(stderrText)) {
      return new TmuxServerError(`${op}: ${detail}`, stderrText);
    }
    // Server answered and rejected deterministically.
    return new TmuxError(`${op}: ${detail}`, stderrText);
  }
  // Signal-killed or spawn failure (ENOENT/EACCES/EMFILE) — no answer.
  return new TmuxServerError(`${op}: ${detail}`, stderrText);
}

/** Run a tmux command, capturing stdout. Throws a typed TmuxError on failure. */
export async function runTmux(args: string[], opts: { input?: string; timeout?: number; cwd?: string } = {}): Promise<string> {
  try { return await runCommand('tmux', ['-u', ...args], { ...opts, env: tmuxClientEnv(), maxBuffer: 16 * 1024 * 1024 }); }
  catch (err) { throw classifyFailure(err, `tmux ${args[0] ?? 'client'}`); }
}
