import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseProcStat, procStatExited } from '@dutydeck/shared';
import { childProcessIdentity, observeProcess } from '@dutydeck/storage/helpers';
import { HerdrBackend } from './herdr-backend.js';

const name = `dutydeck-${'f'.repeat(32)}`;
const probe = { identify: childProcessIdentity, observe: observeProcess };
const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'dd-herdr-unready-'));
  const binary = join(directory, 'herdr'), pidFile = join(directory, 'server.pid'), stateFile = join(directory, 'identity.json');
  // The fake server ignores SIGTERM and never shows up as running in the session list.
  writeFileSync(binary, `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('herdr 0.9.0');
else if (args.includes('server')) {
  process.on('SIGTERM', () => {});
  require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  setInterval(() => {}, 1000);
} else if (args.includes('list')) console.log(JSON.stringify({ sessions: [] }));
else process.exit(2);
`, { mode: 0o700 });
  cleanups.push(() => {
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8'));
      try { if (readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(binary)) process.kill(pid, 'SIGKILL'); } catch { /* Already gone. */ }
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const options = { binary, stateFile, ownerId: 'fixture', processProbe: probe, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } };
  return { directory, stateFile, options };
}

/** Shorten readiness and SIGTERM waits, then let the kernel process SIGKILL in real time. */
function fastClockUntilKill() {
  const kill = vi.spyOn(process, 'kill');
  const now = Date.now.bind(Date);
  let skew = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => now() + (skew += kill.mock.calls.some(([, signal]) => signal === 'SIGKILL') ? 0 : 3000));
}

function recordUnreadyServer(stateFile: string, identity: ReturnType<typeof childProcessIdentity>) {
  writeFileSync(stateFile, JSON.stringify({
    launch_id: '7'.repeat(64), owner: 'fixture', name, socket: '', dev: '', ino: '', server: identity, root: identity, pane: null,
    launching: true, process_cgroup: readFileSync(`/proc/${identity.pid}/cgroup`, 'utf8'), identities: [identity],
  }));
}

describe.skipIf(process.platform !== 'linux')('Herdr dedicated server that never becomes ready', () => {
  it('retires the spawned server and leaves a reservation that proves stopped', async () => {
    const f = fixture();
    vi.spyOn(HerdrBackend.prototype as any, 'ownedProcesses').mockReturnValue([]);
    fastClockUntilKill();
    const backend = new HerdrBackend(name, f.options);
    await expect(backend.spawn('/bin/sh', ['-c', 'true'], { cwd: f.directory, cols: 80, rows: 24, env: {} })).rejects.toThrow(/^Herdr dedicated server did not become ready$/);
    const state = JSON.parse(readFileSync(f.stateFile, 'utf8'));
    expect(state).toMatchObject({ launching: true, close_intent: true, pane: null, socket: '' });
    expect(await new HerdrBackend(name, f.options).isStopped()).toBe(true);
    expect(await backend.isStopped()).toBe(true);
    await vi.waitFor(() => expect(observeProcess(state.server)).toBe('dead'), { timeout: 10_000, interval: 25 });
  }, 30_000);

  it('stops a recorded unready server left behind by a controller that died while waiting', async () => {
    const f = fixture();
    vi.spyOn(HerdrBackend.prototype as any, 'ownedProcesses').mockReturnValue([]);
    const server = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000);'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const serverExit = once(server, 'exit');
    cleanups.unshift(() => { if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL'); });
    await new Promise(resolve => server.stdout!.once('data', resolve));
    const identity = childProcessIdentity(server.pid!);
    recordUnreadyServer(f.stateFile, identity);
    const backend = new HerdrBackend(name, f.options);
    expect(await backend.isStopped()).toBe(false);
    fastClockUntilKill();
    await backend.stopOwnedIdentity();
    expect(await backend.isStopped()).toBe(true);
    await serverExit;
    expect(observeProcess(identity)).toBe('dead');
    expect(server.signalCode).toBe('SIGKILL');
  }, 30_000);

  it('proves a recorded unready server has stopped while its launcher still holds a zombie', async () => {
    const f = fixture();
    vi.spyOn(HerdrBackend.prototype as any, 'ownedProcesses').mockReturnValue([]);
    // Keep the parent event loop blocked until stdin closes, delaying reaping.
    const launcher = spawn(process.execPath, ['-e', `
      const { spawn } = require('node:child_process');
      const { readSync, writeSync } = require('node:fs');
      const server = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
      writeSync(1, String(server.pid));
      readSync(0, Buffer.alloc(1));
    `], { stdio: ['pipe', 'pipe', 'ignore'] });
    const launcherExit = once(launcher, 'exit');
    let identity: ReturnType<typeof childProcessIdentity>;
    try {
      const [data] = await once(launcher.stdout, 'data');
      identity = childProcessIdentity(Number(String(data)));
      await vi.waitFor(() => expect(procStatExited(parseProcStat(readFileSync(`/proc/${identity.pid}/stat`, 'utf8')))).toBe(true), { timeout: 10_000, interval: 25 });
      expect(observeProcess(identity)).toBe('alive');
      recordUnreadyServer(f.stateFile, identity);
      const backend = new HerdrBackend(name, f.options);
      const kill = vi.spyOn(process, 'kill');
      await expect(backend.stopOwnedIdentity()).resolves.toMatchObject({ close_intent: true });
      expect(await backend.isStopped()).toBe(true);
      expect(observeProcess(identity)).toBe('alive');
      expect(kill).not.toHaveBeenCalled();
    } finally {
      launcher.stdin.end();
      await launcherExit;
    }
    expect(launcher.exitCode).toBe(0);
    expect(observeProcess(identity)).toBe('dead');
  }, 30_000);
});
