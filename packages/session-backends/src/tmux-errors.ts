import { unixSocketState } from './unix-socket.js';
import { existsSync } from 'node:fs';

// ─── Typed errors ──────────────────────────────────────────────────────────

/** Base class for every tmux failure this backend surfaces. */
export class TmuxError extends Error {
  constructor(message: string, readonly stderr?: string) {
    super(message);
    this.name = 'TmuxError';
  }
}

/**
 * The tmux server could not be reached or did not answer within the deadline
 * ("no server running", connection refused, "lost server", command timeout,
 * tmux binary missing). The session's state is UNKNOWN — the driver may retry
 * or re-spawn, but must NOT treat this as "session gone".
 */
export class TmuxServerError extends TmuxError {
  constructor(message: string, stderr?: string) {
    super(message, stderr);
    this.name = 'TmuxServerError';
  }
}

/**
 * The server answered and authoritatively reported the session/pane missing
 * ("can't find session" / "can't find pane"). Safe to re-spawn.
 */
export class TmuxSessionMissingError extends TmuxError {
  constructor(message: string, stderr?: string) {
    super(message, stderr);
    this.name = 'TmuxSessionMissingError';
  }
}

/** new-session failed because a session with this name already exists —
 *  the driver can re-attach instead of re-spawning. */
export class TmuxSessionExistsError extends TmuxError {
  constructor(message: string, stderr?: string) {
    super(message, stderr);
    this.name = 'TmuxSessionExistsError';
  }
}

/**
 * The tmux session exists, but it was not created for the Dutydeck session the
 * caller is trying to restore.  Treating an arbitrary same-named pane as ours
 * would attach user input to the wrong process, so ownership mismatch is a
 * hard failure and never triggers kill/respawn.
 */
export class TmuxOwnershipError extends TmuxError {
  constructor(message: string, stderr?: string) {
    super(message, stderr);
    this.name = 'TmuxOwnershipError';
  }
}

// ─── Classification helpers ────────────────────────────────────────────────

/**
 * CONNECTION-level failures — the client never got an answer from the shared
 * server, so the error proves nothing about any particular session/pane:
 *   - "error connecting to <socket>" (Linux fails unix-socket connect() with
 *     instant ECONNREFUSED when the server's accept backlog overflows — a
 *     busy-but-alive server looks exactly like a dead one)
 *   - "lost server" / "server exited unexpectedly"
 * Deliberately NOT matched: "no server running" — the client did determine
 * that no server owns the socket, and a not-running server provably has no
 * sessions (authoritative answer).
 */
export function isServerLevelErrorText(stderrText: string): boolean {
  return /error connecting to|lost server|server exited unexpectedly/i.test(stderrText);
}

/** A clean tmux client answer that its selected socket path does not exist.
 * Unlike ECONNREFUSED/lost-server, ENOENT proves there is no server (and
 * therefore no target session) in this namespace at the time of the probe.
 * This is the normal first-use result for a fresh TMUX_TMPDIR. */
export function isSocketMissingErrorText(stderrText: string): boolean {
  return /error connecting to .*\(No such file or directory\)/i.test(stderrText);
}

/**
 * The socket file is gone, yet the kernel still has a socket bound to that
 * path: the original server (and its panes) usually survives /tmp cleanup.
 * Starting a client command that creates a server there would put a second
 * CLI on the same conversation, so callers treat this as "state unknown".
 * Returns the orphaned path only on a definite `bound` answer; non-Linux or an
 * unreadable kernel table keeps the historical "no server" reading.
 */
export function orphanedSocketPath(stderrText: string): string | undefined {
  const path = /error connecting to (.+) \(No such file or directory\)/i.exec(stderrText)?.[1];
  // 先查绑定再查文件：has-session 没连上之后，并发启动可能刚建好 server，这时文件也已存在，不算残留。
  return path !== undefined && unixSocketState(path) === 'bound' && !existsSync(path) ? path : undefined;
}

/** User-facing explanation for a launch refused because of an orphaned tmux socket. */
export function orphanedTmuxSocketMessage(path: string): string {
  return `tmux socket ${path} 已被删除，但原 tmux server 仍在运行；为避免同一会话起两个 CLI，已拒绝启动。`
    + '处理办法：按 tmux 手册向原 tmux server 进程发送 SIGUSR1 让它重建 socket，或结束原 tmux server 后重新发送消息。';
}
