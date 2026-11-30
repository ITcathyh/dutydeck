import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as command from './command.js';
import { TmuxBackend, TmuxServerError, isTmuxAvailable } from './tmux-backend.js';

// /tmp cleanup (systemd-tmpfiles, macOS periodic) can delete a long-lived
// server's socket file while the server and its CLI keep running.
const tmuxDescribe = (await isTmuxAvailable()) && process.platform === 'linux' ? describe : describe.skip;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** Listening sockets (SO_ACCEPTCON) bound to this path: one per tmux server. */
const listeners = (path: string) => readFileSync('/proc/net/unix', 'utf8').split('\n')
  .filter(line => line.endsWith(` ${path}`) && line.split(/\s+/)[3] === '00010000').length;

tmuxDescribe('TmuxBackend after its socket file is deleted', () => {
  let root: string, socket: string;
  // The watcher polls once a second and acts after three consecutive failures. Poll faster and count real polls instead of waiting seconds.
  const runCommand = vi.spyOn(command, 'runCommand');
  const polls = () => runCommand.mock.calls.filter(([, args]) => args[1] === 'list-panes').length;
  const interval = globalThis.setInterval;
  beforeAll(() => {
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void, ms: number, ...args: unknown[]) => interval(callback, ms === 1_000 ? 50 : ms, ...args)) as typeof setInterval);
    root = mkdtempSync(join(tmpdir(), 'dd-tmux-socket-gone-'));
    socket = join(root, `tmux-${process.getuid!()}`, 'default');
    vi.stubEnv('TMUX_TMPDIR', root);
    vi.stubEnv('TMUX', undefined);
    vi.stubEnv('TMUX_PANE', undefined);
  });
  afterAll(() => {
    vi.restoreAllMocks();
    try { execFileSync('tmux', ['-u', '-S', socket, 'kill-server'], { stdio: 'ignore' }); } catch { /* gone */ }
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('does not report exit while the known pane process still runs, and does once it exits', async () => {
    const backend = new TmuxBackend(`dd-socket-gone-${process.pid}`);
    const exit = vi.fn();
    backend.onExit(exit);
    await backend.spawn('/bin/sleep', ['1000'], { cwd: root, cols: 80, rows: 24, env: { HOME: root, PATH: process.env.PATH! } });
    const pid = (await backend.getPid())!;
    expect(alive(pid)).toBe(true);
    // Without a socket, kill-server cannot reach this server: clean up by PID.
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'), server = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    try {
      // Let the watcher see the pane through the live server at least once.
      await vi.waitFor(() => expect(polls()).toBeGreaterThanOrEqual(2), { timeout: 10_000, interval: 25 });
      expect(listeners(socket)).toBe(1);
      rmSync(socket);
      // The kernel still has the old server bound to the deleted path.
      expect(await TmuxBackend.probeSession(backend.sessionName)).toBe('unknown');
      expect(await TmuxBackend.orphanedServerSocket(backend.sessionName)).toBe(socket);
      // A same-name launch must not start a second server and CLI next to it.
      const duplicate = new TmuxBackend(backend.sessionName);
      const refused = await duplicate.spawn('/bin/sleep', ['1000'], { cwd: root, cols: 80, rows: 24, env: { HOME: root, PATH: process.env.PATH! } }).catch(error => error);
      expect(refused).toBeInstanceOf(TmuxServerError);
      expect(refused.message).toContain(socket);
      expect(refused.message).toContain('SIGUSR1');
      expect(existsSync(socket)).toBe(false);
      expect(listeners(socket)).toBe(1);
      // A poll starts only after the previous one was delivered, so this is five readings against the threshold of three.
      const before = polls();
      await vi.waitFor(() => expect(polls()).toBeGreaterThanOrEqual(before + 6), { timeout: 10_000 });
      expect(exit).not.toHaveBeenCalled();
      expect(alive(pid)).toBe(true);
      // The CLI really exits: with the socket still gone, the watcher reports it.
      process.kill(pid, 'SIGKILL');
      await vi.waitFor(() => expect(exit).toHaveBeenCalledTimes(1), { timeout: 8_000, interval: 100 });
    } finally { for (const target of [pid, server]) if (alive(target)) process.kill(target, 'SIGKILL'); }
  }, 30_000);
});
