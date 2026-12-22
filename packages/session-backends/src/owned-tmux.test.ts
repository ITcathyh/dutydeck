import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync, readFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { childProcessIdentity, observeProcess } from '../../storage/src/process-identity.js';
import { parseProcStat, procStatExited } from '@dutydeck/shared';
import { descendantPids } from './descendant-pids.js';
import { captureOwnedTmuxAbsence, captureOwnedTmuxIdentity, stopOwnedTmux, verifyOwnedTmuxAbsence, verifyOwnedTmuxExit, type OwnedTmuxExitProof, type OwnedTmuxScope, type ProcessProbe } from './owned-tmux.js';

const probe: ProcessProbe = { identify: childProcessIdentity, observe: observeProcess };
let root: string;
let socket: string;
const env = { ...process.env, TMUX: '', TMUX_TMPDIR: '' };
function tmux(...args: string[]) { return execFileSync('tmux', ['-u', '-S', socket, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
function scope(name = 'owned'): OwnedTmuxScope { return { socketPath: socket, sessionName: name, ownerId: `dutydeck:${name}`, hostname: hostname(), uid: process.getuid!() }; }
function create(name = 'owned') {
  tmux('new-session', '-d', '-s', name, '/bin/sh');
  tmux('set-option', '-t', name, '@dutydeck_owner_id', `dutydeck:${name}`);
}
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'dd-owned-tmux-'))); socket = join(root, 'socket'); });
afterEach(() => { try { tmux('kill-server'); } catch {} rmSync(root, { recursive: true, force: true }); });

describe('owned tmux physical exit proofs (real isolated server and process identity)', () => {
  it.skipIf(process.platform !== 'linux')('proves absence from a stale socket file after the server was killed', async () => {
    create('other');
    const server = childProcessIdentity(Number(tmux('display-message', '-p', '-t', 'other', '#{pid}')));
    const stat = statSync(socket, { bigint: true });
    process.kill(server.pid, 'SIGKILL');
    await vi.waitFor(() => expect(readFileSync('/proc/net/unix', 'utf8').split('\n').some(line => line.endsWith(` ${socket}`))).toBe(false), { timeout: 10_000, interval: 25 });
    expect(statSync(socket).isSocket()).toBe(true);
    const absence = (await captureOwnedTmuxAbsence(scope(), probe))!;
    expect(absence).toMatchObject({ absent: true, socket: { dev: String(stat.dev), ino: String(stat.ino) } });
    expect(await verifyOwnedTmuxAbsence(absence, probe)).toBe(true);
  });
  it('handles session names containing a separator without hiding a matching owner', async () => {
    create('unrelated|session');
    tmux('set-option', '-t', 'unrelated|session', '@dutydeck_owner_id', 'dutydeck:other');
    const absence = (await captureOwnedTmuxAbsence(scope(), probe))!;
    expect(absence).toMatchObject({ absent: true });
    expect(await verifyOwnedTmuxAbsence(absence, probe)).toBe(true);
    create(); tmux('rename-session', '-t', 'owned', 'renamed|session');
    expect(await captureOwnedTmuxAbsence(scope(), probe)).toBeUndefined();
    expect(await verifyOwnedTmuxAbsence(absence, probe)).toBe(false);
  });
  it.skipIf(process.getuid?.() === 0)('rejects an unrecognized tmux connection error instead of declaring absence', async () => {
    create('other');
    const absence = (await captureOwnedTmuxAbsence(scope(), probe))!;
    const mode = statSync(socket).mode & 0o7777;
    try {
      chmodSync(socket, 0);
      await expect(captureOwnedTmuxAbsence(scope(), probe)).rejects.toThrow();
      expect(await verifyOwnedTmuxAbsence(absence, probe)).toBe(false);
    } finally { chmodSync(socket, mode); }
  });
  it('does not prove absence when the owned session was renamed', async () => {
    create('other');
    const absence = (await captureOwnedTmuxAbsence(scope(), probe))!;
    create(); tmux('rename-session', '-t', 'owned', 'renamed');
    expect(tmux('show-options', '-v', '-t', 'renamed', '@dutydeck_owner_id')).toBe(scope().ownerId);
    expect(await captureOwnedTmuxAbsence(scope(), probe)).toBeUndefined();
    expect(await verifyOwnedTmuxAbsence(absence, probe)).toBe(false);
  });
  it.skipIf(process.platform !== 'linux')('proves absence for an initially absent socket only when no kernel binding remains', async () => {
    const absence = (await captureOwnedTmuxAbsence(scope(), probe))!;
    expect(absence).toMatchObject({ absent: true, scope: scope() });
    expect(await verifyOwnedTmuxAbsence(absence, probe)).toBe(true);
  });
  it.skipIf(process.platform !== 'linux')('does not prove absence for an absent socket still bound by a live server', async () => {
    create('other');
    const absence = (await captureOwnedTmuxAbsence(scope(), probe))!;
    const server = childProcessIdentity(Number(tmux('display-message', '-p', '-t', 'other', '#{pid}')));
    try {
      rmSync(socket);
      await expect(captureOwnedTmuxAbsence(scope(), probe)).rejects.toThrow('SOCKET_STILL_BOUND');
      expect(await verifyOwnedTmuxAbsence(absence, probe)).toBe(false);
    } finally {
      if (observeProcess(server) === 'alive') process.kill(server.pid, 'SIGTERM');
      await vi.waitFor(() => expect(readFileSync('/proc/net/unix', 'utf8').split('\n').some(line => line.endsWith(` ${socket}`))).toBe(false), { timeout: 10_000, interval: 25 });
    }
  });
  it('proves absence on a verified live socket and rechecks it before use', async () => {
    create('other');
    const absence = (await captureOwnedTmuxAbsence(scope(), probe))!;
    expect(absence).toMatchObject({ absent: true, scope: scope() });
    expect(await verifyOwnedTmuxAbsence(absence, probe)).toBe(true);
    create();
    expect(await captureOwnedTmuxAbsence(scope(), probe)).toBeUndefined();
    expect(await verifyOwnedTmuxAbsence(absence, probe)).toBe(false);
    tmux('kill-server');
    rmSync(socket, { force: true });
    await vi.waitFor(async () => expect(await verifyOwnedTmuxAbsence(absence, probe)).toBe(process.platform === 'linux'), { timeout: 10_000, interval: 25 });
  });
  it('stops only exact owned target, verifies proof again, and admits a later task', async () => {
    create(); create('other');
    const identity = (await captureOwnedTmuxIdentity(scope(), probe))!;
    expect(identity.identities.map(item => item.pid)).toEqual(identity.identities.map(item => item.pid).sort((a, b) => a - b));
    const proof = await stopOwnedTmux(identity, probe);
    expect(proof.identities.length).toBeGreaterThan(0);
    expect(proof.identities.every(item => observeProcess(item) === 'dead')).toBe(true);
    await waitForExitProof(proof);
    expect(tmux('has-session', '-t', '=other')).toBe('');
    create(); // replacement is not covered by the old proof
    expect((await verifyOwnedTmuxExit(proof, probe))).toBe(false);
    await stopOwnedTmux((await captureOwnedTmuxIdentity(scope(), probe))!, probe);
  });
  it('drives the server through the tmux found on PATH, not a fixed install path', async () => {
    create();
    const bin = join(root, 'bin'), log = join(root, 'client.log');
    const real = execFileSync('/bin/sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).trim();
    mkdirSync(bin);
    writeFileSync(join(bin, 'tmux'), `#!/bin/sh\necho "$4" >> '${log}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    try {
      const proof = await stopOwnedTmux((await captureOwnedTmuxIdentity(scope(), probe))!, probe);
      await waitForExitProof(proof);
      expect(readFileSync(log, 'utf8').split('\n')).toEqual(expect.arrayContaining(['has-session', 'if-shell']));
    } finally { vi.unstubAllEnvs(); }
  });
  it('refuses to capture a process set where /proc is unavailable, leaving the session alone', async () => {
    create();
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const fake: ProcessProbe = { identify: pid => ({ host: 'host', boot: 'boot', namespace: 'pid', pid, start: '1' }), observe: () => 'alive' };
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    try { await expect(captureOwnedTmuxIdentity(scope(), fake)).rejects.toThrow('LEGACY_TMUX_PLATFORM_UNSUPPORTED'); }
    finally { Object.defineProperty(process, 'platform', platform); }
    expect(tmux('has-session', '-t', '=owned')).toBe('');
  });
  it('rejects a missing initial socket and permits a batch missing target after the last verified stop', async () => {
    await expect(captureOwnedTmuxIdentity(scope(), probe)).rejects.toThrow('PATH_UNAVAILABLE');
    create();
    const proof = await stopOwnedTmux((await captureOwnedTmuxIdentity(scope(), probe))!, probe);
    expect((await captureOwnedTmuxIdentity(scope('next'), probe, proof))).toBeUndefined();
  });
  it('accepts already-proven natural exit of the last session before stop', async () => {
    create(); const identity = (await captureOwnedTmuxIdentity(scope(), probe))!;
    tmux('send-keys', '-t', 'owned', 'exit', 'Enter');
    const proof = { ...identity, stoppedAt: new Date().toISOString() };
    await waitForExitProof(proof);
    const stoppedProof = await stopOwnedTmux(identity, probe);
    await waitForExitProof(stoppedProof);
  });
  it('keeps an exact old exit proof valid after a new live server reuses the socket, without touching the replacement', async () => {
    create();
    const original = (await captureOwnedTmuxIdentity(scope(), probe))!;
    const proof = await stopOwnedTmux(original, probe);
    await vi.waitFor(() => expect(observeProcess(original.server)).toBe('dead'), { timeout: 10_000, interval: 25 });
    create();
    const replacement = (await captureOwnedTmuxIdentity(scope(), probe))!;
    expect(observeProcess(replacement.server)).toBe('alive');
    expect(replacement.server).not.toEqual(original.server);
    await waitForExitProof(proof);
    for (const state of ['alive', 'unknown'] as const) {
      const targetUncertain: ProcessProbe = { ...probe, observe: value => value.pid === proof.identities[0]!.pid ? state : probe.observe(value) };
      expect(await verifyOwnedTmuxExit(proof, targetUncertain)).toBe(false);
      const serverUncertain: ProcessProbe = { ...probe, observe: value => value.pid === proof.server.pid ? state : probe.observe(value) };
      expect(await verifyOwnedTmuxExit(proof, serverUncertain)).toBe(false);
    }
    expect(await verifyOwnedTmuxExit({ ...proof, identities: [] }, probe)).toBe(false);
    expect(await verifyOwnedTmuxExit({ ...proof, server: { ...proof.server, start: '' } }, probe)).toBe(false);
    // Repeated cleanup of the old identity cannot signal or query the replacement target.
    expect(await stopOwnedTmux(original, probe)).toMatchObject({ server: original.server, targetId: original.targetId });
    expect(tmux('has-session', '-t', '=owned')).toBe('');
    expect(observeProcess(replacement.server)).toBe('alive');
    expect(replacement.identities.every(value => observeProcess(value) === 'alive')).toBe(true);
  });
  it('does not release an old live server merely because another server replaces its unlinked socket', async () => {
    create(); create('other');
    const original = (await captureOwnedTmuxIdentity(scope(), probe))!;
    const proof = await stopOwnedTmux(original, probe);
    rmSync(socket);
    try {
      create('replacement');
      expect(observeProcess(original.server)).toBe('alive');
      expect(await verifyOwnedTmuxExit(proof, probe)).toBe(false);
      expect(tmux('has-session', '-t', '=replacement')).toBe('');
    } finally {
      if (observeProcess(original.server) === 'alive') process.kill(original.server.pid, 'SIGTERM');
    }
  });
  it('rejects owner mutation between capture and stop without killing the target', async () => {
    create(); const identity = (await captureOwnedTmuxIdentity(scope(), probe))!;
    tmux('set-option', '-t', 'owned', '@dutydeck_owner_id', 'foreign');
    await expect(stopOwnedTmux(identity, probe)).rejects.toThrow('OWNER_MISMATCH');
    expect(tmux('has-session', '-t', '=owned')).toBe('');
  });
  it('refuses unknown process observations and foreign namespaces', async () => {
    create(); const identity = (await captureOwnedTmuxIdentity(scope(), probe))!;
    await expect(stopOwnedTmux(identity, { ...probe, observe: () => 'unknown' })).rejects.toThrow('PROCESS_STATE_CHANGED');
    identity.server.namespace = 'foreign';
    await expect(stopOwnedTmux(identity, probe)).rejects.toThrow('PROCESS_STATE_CHANGED');
    expect(tmux('has-session', '-t', '=owned')).toBe('');
  });
  it('is independent of later TMUX/TMUX_TMPDIR namespace changes', async () => {
    create(); const identity = (await captureOwnedTmuxIdentity(scope(), probe))!;
    const saved = process.env.TMUX_TMPDIR;
    process.env.TMUX_TMPDIR = join(root, 'different');
    try { const proof = await stopOwnedTmux(identity, probe); await waitForExitProof(proof); }
    finally { if (saved === undefined) delete process.env.TMUX_TMPDIR; else process.env.TMUX_TMPDIR = saved; }
  });
  it('rechecks ownership after the durable pre-kill callback', async () => {
    create(); const identity = (await captureOwnedTmuxIdentity(scope(), probe))!;
    let saved = false;
    await expect(stopOwnedTmux(identity, probe, async captured => {
      expect(captured.identities.length).toBeGreaterThan(0);
      saved = true;
      tmux('set-option', '-t', 'owned', '@dutydeck_owner_id', 'foreign');
    })).rejects.toThrow('OWNER_MISMATCH');
    expect(saved).toBe(true);
    expect(tmux('has-session', '-t', '=owned')).toBe('');
  });
  it('re-records children created during the durable pre-kill callback before killing', async () => {
    create(); const identity = (await captureOwnedTmuxIdentity(scope(), probe))!;
    let child: ReturnType<typeof childProcessIdentity> | undefined;
    const records: number[][] = [];
    const { clock, kill } = untilSigterm();
    try {
      const error = await stopOwnedTmux(identity, probe, async captured => {
        records.push(captured.identities.map(item => item.pid));
        if (child) return;
        const pidFile = join(root, 'child-pid');
        tmux('send-keys', '-t', 'owned', `sleep 30 & echo $! > ${pidFile}; wait`, 'Enter');
        for (let tries = 0; tries < 100; tries++) {
          try { child = childProcessIdentity(Number(readFileSync(pidFile, 'utf8').trim())); break; }
          catch { await new Promise(resolve => setTimeout(resolve, 10)); }
        }
        expect(child).toBeDefined();
      }).then(() => undefined, (failure: { code?: string; proof?: Parameters<typeof verifyOwnedTmuxExit>[0] }) => failure);
      clock.mockRestore(); kill.mockRestore();
      // The child joined the durable record before kill-session, not only the in-memory proof.
      expect(records).toHaveLength(2);
      expect(records[0]).not.toContain(child!.pid);
      expect(records[1]).toContain(child!.pid);
      expect(() => tmux('has-session', '-t', '=owned')).toThrow();
      // The job-control background child survives the session hangup; being recorded, it is signalled once the session is gone.
      expect(error).toBeUndefined();
      expect(observeProcess(child!)).toBe('dead');
    } finally { clock.mockRestore(); kill.mockRestore(); if (child && observeProcess(child) === 'alive') process.kill(child.pid, 'SIGTERM'); }
  }, 20_000);
  // An agent running builds, tests or git keeps forking short-lived children:
  // a scanned child may exit before identify, and no two scans are identical.
  it.skipIf(process.platform !== 'linux')('captures and stops a pane that keeps forking short-lived children', async () => {
    for (let round = 0; round < 5; round++) {
      const name = `busy${round}`;
      tmux('new-session', '-d', '-s', name, 'while true; do sleep 0.03 & sleep 0.01; done');
      tmux('set-option', '-t', name, '@dutydeck_owner_id', `dutydeck:${name}`);
      // Fixed warm-up for the fork loop. A strict descendant-count gate here was
      // tried and reverted: under extreme host oversubscription the fresh pane
      // shell can be unscheduled long enough that no child is visible within
      // the gate, while this test's contract (stop absorbs continuous churn)
      // does not require a particular descendant count at capture.
      await new Promise(resolve => setTimeout(resolve, 100));
      const identity = (await captureOwnedTmuxIdentity(scope(name), probe))!;
      expect(identity.identities.length).toBeGreaterThan(0);
      const proof = await stopOwnedTmux(identity, probe);
      await waitForExitProof(proof);
      expect(() => tmux('has-session', '-t', `=${name}`)).toThrow();
    }
  }, 60_000);
  it.skipIf(process.platform !== 'linux')('skips a descendant that exits between the scan and identify, but not one still running', async () => {
    tmux('new-session', '-d', '-s', 'owned', 'sleep 30 & sleep 30 & wait');
    tmux('set-option', '-t', 'owned', '@dutydeck_owner_id', 'dutydeck:owned');
    const pane = Number(tmux('display-message', '-p', '-t', 'owned', '#{pane_pid}'));
    await vi.waitFor(() => expect(descendantPids([pane])).toHaveLength(3), { timeout: 10_000, interval: 25 });
    const [exiting, running] = descendantPids([pane]).filter(pid => pid !== pane) as [number, number];
    const exited = (pid: number) => { try { return procStatExited(parseProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8'))); } catch { return true; } };
    const identifyFailsFor = (target: number, before?: () => void): ProcessProbe => ({ ...probe, identify: pid => {
      if (pid !== target) return probe.identify(pid);
      before?.();
      throw new Error('identify failed');
    } });
    try {
      await expect(captureOwnedTmuxIdentity(scope(), identifyFailsFor(running))).rejects.toThrow('identify failed');
      // The scan has already listed this child: it exits only now, inside the window a busy pane hits by chance.
      const identity = (await captureOwnedTmuxIdentity(scope(), identifyFailsFor(exiting, () => {
        process.kill(exiting, 'SIGKILL');
        while (!exited(exiting)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      })))!;
      expect(identity.identities.map(item => item.pid)).toEqual(expect.arrayContaining([pane, running]));
      expect(identity.identities.map(item => item.pid)).not.toContain(exiting);
    } finally { for (const pid of [exiting, running]) try { process.kill(pid, 'SIGKILL'); } catch { /* Exited. */ } }
  });
  it.skipIf(process.platform !== 'linux')('stops a busy pane through the durable pre-kill callback', async () => {
    tmux('new-session', '-d', '-s', 'owned', 'while true; do sleep 0.03 & sleep 0.01; done');
    tmux('set-option', '-t', 'owned', '@dutydeck_owner_id', 'dutydeck:owned');
    const identity = (await captureOwnedTmuxIdentity(scope(), probe))!;
    let recorded: Set<string> = new Set();
    const proof = await stopOwnedTmux(identity, probe, async captured => { recorded = new Set(captured.identities.map(item => JSON.stringify(item))); });
    await waitForExitProof(proof);
    expect(identity.identities.every(item => recorded.has(JSON.stringify(item)))).toBe(true);
    expect(() => tmux('has-session', '-t', '=owned')).toThrow();
  }, 30_000);
  it.skipIf(process.platform !== 'linux')('stops a pane whose children outlive every pre-kill record round but then exit on their own', async () => {
    // Drive every durable record round with a fresh child born inside the
    // pre-kill callback and confirmed via its pid file: unlike a shell
    // busy-loop's implicit churn, the newcomer is guaranteed to exist before
    // the round's scan even when the host is heavily oversubscribed. The
    // round-5 child is short-lived enough to pass the 3s settle window and
    // exit on its own; earlier children live a little longer so they are
    // still observed alive at their own round's scan.
    create();
    const identity = (await captureOwnedTmuxIdentity(scope(), probe))!;
    const records: Array<Set<string>> = [];
    const roundChildren: Array<ReturnType<typeof childProcessIdentity>> = [];
    const spawnRoundChild = async (round: number, lifetimeSeconds: number) => {
      const pidFile = join(root, `round-child-${round}.pid`);
      tmux('send-keys', '-t', 'owned', `nohup sleep ${lifetimeSeconds} >/dev/null 2>&1 & echo $! > ${pidFile}`, 'Enter');
      for (let tries = 0; tries < 200; tries++) {
        try { return childProcessIdentity(Number(readFileSync(pidFile, 'utf8').trim())); }
        catch { await new Promise(resolve => setTimeout(resolve, 5)); }
      }
      throw new Error(`round ${round} child did not start`);
    };
    try {
      const proof = await stopOwnedTmux(identity, probe, async captured => {
        records.push(new Set(captured.identities.map(item => JSON.stringify(item))));
        // Invocations 1..5 are the bounded record rounds; invocation 6 is the
        // extra durable record taken after the settle wait. Lifetimes stay
        // well above one round's tmux+/proc scan latency but short enough that
        // the exit proof converges on the children's own exit (no escalation).
        const round = records.length;
        roundChildren.push(await spawnRoundChild(round, round === 5 ? 1 : 2));
      });
      // Five bounded rounds each saw a live newcomer, plus the post-settle record.
      expect(records).toHaveLength(6);
      expect(identity.identities.every(item => records.at(-1)!.has(JSON.stringify(item)))).toBe(true);
      // Every callback-born child joined the final proof (the proof is built
      // from the accumulated record set), so the stop accounted for it.
      const proofKeys = new Set(proof.identities.map(item => JSON.stringify(item)));
      for (const child of roundChildren) expect(proofKeys.has(JSON.stringify(child))).toBe(true);
      await waitForExitProof(proof);
      expect(() => tmux('has-session', '-t', '=owned')).toThrow();
    } finally {
      for (const child of roundChildren) if (observeProcess(child) === 'alive') process.kill(child.pid, 'SIGKILL');
    }
  }, 60_000);
  it('proves exit by session absence when the pane root had already exited at capture', async () => {
    create('other');
    tmux('set-option', '-g', 'remain-on-exit', 'on');
    tmux('new-session', '-d', '-s', 'owned', 'true');
    tmux('set-option', '-t', 'owned', '@dutydeck_owner_id', 'dutydeck:owned');
    await vi.waitFor(() => expect(tmux('display-message', '-p', '-t', 'owned', '#{pane_dead}')).toBe('1'), { timeout: 10_000, interval: 25 });
    // tmux marks the pane dead on PTY EOF, slightly before it reaps the root process.
    const identity = await vi.waitFor(async () => {
      const captured = (await captureOwnedTmuxIdentity(scope(), probe))!;
      expect(captured.identities).toEqual([]);
      return captured;
    }, { timeout: 10_000, interval: 25 });
    expect(await verifyOwnedTmuxExit({ ...identity, stoppedAt: new Date().toISOString() }, probe)).toBe(false);
    const proof = await stopOwnedTmux(identity, probe);
    expect(() => tmux('has-session', '-t', '=owned')).toThrow();
    await waitForExitProof(proof);
    // A new session with the original name is not covered by the empty proof.
    tmux('new-session', '-d', '-s', 'owned', '/bin/sh');
    expect(await verifyOwnedTmuxExit(proof, probe)).toBe(false);
  });
  it('rescans right before kill without a pre-kill callback and keeps a late detached child in the proof', async () => {
    create(); const identity = (await captureOwnedTmuxIdentity(scope(), probe))!;
    const pidFile = join(root, 'late-pid');
    let serverChecks = 0, child: ReturnType<typeof childProcessIdentity> | undefined;
    const { clock, kill } = untilSigterm();
    const spawning: ProcessProbe = { ...probe, observe: value => {
      if (value.pid === identity.server.pid && ++serverChecks === 2) {
        // Born after the earlier scans, survives kill-session's SIGHUP.
        tmux('send-keys', '-t', 'owned', `nohup sleep 30 >/dev/null 2>&1 & echo $! > ${pidFile}`, 'Enter');
        for (let tries = 0; tries < 200 && !child; tries++) {
          try { child = childProcessIdentity(Number(readFileSync(pidFile, 'utf8').trim())); }
          catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); }
        }
      }
      return probe.observe(value);
    } };
    try {
      const proof = await stopOwnedTmux(identity, spawning);
      clock.mockRestore(); kill.mockRestore();
      expect(child).toBeDefined();
      expect(proof.identities.map(item => item.pid)).toContain(child!.pid);
      // Only a recorded survivor of the hangup is signalled, so the late child had to join the proof to be ended.
      await vi.waitFor(() => expect(observeProcess(child!)).toBe('dead'), { timeout: 10_000, interval: 25 });
      await waitForExitProof(proof);
    } finally { clock.mockRestore(); kill.mockRestore(); if (child && observeProcess(child) === 'alive') process.kill(child.pid, 'SIGKILL'); }
  }, 20_000);
  it('refuses to kill unrecorded children that keep appearing after the last pre-kill record round', async () => {
    create(); const identity = (await captureOwnedTmuxIdentity(scope(), probe))!;
    const children: Array<ReturnType<typeof childProcessIdentity>> = [];
    const records: number[][] = [];
    const clock = virtualClock(() => 1_000); // Skips the real settle window; the children really stay alive.
    try {
      const failure = await stopOwnedTmux(identity, probe, async captured => {
        records.push(captured.identities.map(item => item.pid));
        const pidFile = join(root, `round-${records.length}`);
        tmux('send-keys', '-t', 'owned', `nohup sleep 30 >/dev/null 2>&1 & echo $! > ${pidFile}`, 'Enter');
        for (let tries = 0; tries < 200; tries++) {
          try { children.push(childProcessIdentity(Number(readFileSync(pidFile, 'utf8').trim()))); break; }
          catch { await new Promise(resolve => setTimeout(resolve, 10)); }
        }
      }).then(() => undefined, (error: { code?: string }) => error);
      clock.mockRestore();
      expect(failure?.code).toBe('LEGACY_TMUX_PROCESS_SET_CHANGED');
      // Nothing was killed: the child born after the last durable record is not in it.
      expect(() => tmux('has-session', '-t', '=owned')).not.toThrow();
      expect(records.at(-1)).not.toContain(children.at(-1)!.pid);
      for (const child of children) expect(observeProcess(child)).toBe('alive');
    } finally { clock.mockRestore(); for (const child of children) if (observeProcess(child) === 'alive') process.kill(child.pid, 'SIGKILL'); }
  }, 30_000);
  it('does not treat an unlinked live server socket as proof of target absence', async () => {
    create(); create('other');
    const identity = (await captureOwnedTmuxIdentity(scope(), probe))!;
    const proof = await stopOwnedTmux(identity, probe);
    create(); // a replacement pane lives on the still-running server
    rmSync(socket);
    expect(observeProcess(identity.server)).toBe('alive');
    expect((await verifyOwnedTmuxExit(proof, probe))).toBe(false);
    // SIGUSR1 is ignored by the tmux 3.3a server; this private server's socket
    // path was unlinked, so the afterEach kill-server client cannot reach it.
    // SIGTERM ends it directly and we wait for the physical process to vanish.
    process.kill(identity.server.pid, 'SIGTERM');
    await vi.waitFor(() => expect(observeProcess(identity.server)).toBe('dead'), { timeout: 10_000, interval: 25 });
  });
  // A Claude pane root (program-status relay) may take 5s+2s to escalate to SIGKILL.
  function createHupIgnoring() {
    tmux('new-session', '-d', '-s', 'owned', 'trap "" HUP; exec sleep 600');
    tmux('set-option', '-t', 'owned', '@dutydeck_owner_id', 'dutydeck:owned');
    return Number(tmux('display-message', '-p', '-t', 'owned', '#{pane_pid}'));
  }
  // Only the exit-proof deadline reads Date.now; advance a virtual clock per read instead of waiting 10s.
  function virtualClock(step: (elapsed: number) => number) {
    const start = Date.now(); let elapsed = 0;
    return vi.spyOn(Date, 'now').mockImplementation(() => { const now = start + elapsed; elapsed += step(elapsed); return now; });
  }
  // A recorded child that survives the hangup holds the stop for the whole exit wait: skip that wait, then let SIGTERM end it in real time.
  function untilSigterm() {
    const kill = vi.spyOn(process, 'kill');
    return { kill, clock: virtualClock(() => kill.mock.calls.some(([, signal]) => signal === 'SIGTERM') ? 1 : 1_000) };
  }
  // stopOwnedTmux returns once its own proof poll succeeds, but the tmux server shuts down asynchronously after the
  // last session is killed: the socket can be unlinked before the server process is reaped, or a management client can
  // hit the closing server. During that short window a single verifyOwnedTmuxExit recheck returns false even though
  // the physical identity proof is already valid. Poll the real proof condition with a bounded cap and dump process /
  // socket / tmux state if it never converges, so a regression is diagnosable instead of a one-shot race.
  async function waitForExitProof(proof: OwnedTmuxExitProof, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await verifyOwnedTmuxExit(proof, probe)) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const procState = (pid: number) => {
      try { return parseProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8')).state; }
      catch (error) { return `unreadable:${(error as NodeJS.ErrnoException).code}`; }
    };
    let sessions: string;
    try { sessions = tmux('list-sessions', '-F', '#{session_name}|#{session_id}'); }
    catch (error) { sessions = `tmux error: ${(error as Error).message}`; }
    throw new Error([
      `owned tmux exit proof not verified within ${timeoutMs}ms`,
      `socket exists=${existsSync(socket)} path=${socket}`,
      `server pid=${proof.server.pid} probe=${probe.observe(proof.server)} stat=${procState(proof.server.pid)} start=${proof.server.start}`,
      ...proof.identities.map(item => `identity pid=${item.pid} probe=${probe.observe(item)} stat=${procState(item.pid)} start=${item.start}`),
      `tmux sessions: ${sessions || '(none)'}`,
    ].join('\n'));
  }
  it('waits past the relay\'s worst-case exit before declaring the stop unproven', async () => {
    const pane = createHupIgnoring(), identity = (await captureOwnedTmuxIdentity(scope(), probe))!;
    let killed = false;
    const clock = virtualClock(elapsed => {
      if (!killed && elapsed >= 7_000) { killed = true; process.kill(pane, 'SIGKILL'); }
      return killed ? 1 : 250;
    });
    try {
      const proof = await stopOwnedTmux(identity, probe);
      clock.mockRestore();
      expect(killed).toBe(true);
      await waitForExitProof(proof);
    } finally { clock.mockRestore(); try { process.kill(pane, 'SIGKILL'); } catch { /* Exited. */ } }
  }, 20_000);
  it('attaches a re-verifiable proof when exit stays unproven', async () => {
    const pane = createHupIgnoring(), identity = (await captureOwnedTmuxIdentity(scope(), probe))!;
    // Signals that cannot end the survivor (for example one in uninterruptible sleep) leave its exit unproven.
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const clock = virtualClock(() => 1_000);
    try {
      const error = await stopOwnedTmux(identity, probe).then(() => undefined, (failure: { code?: string; proof?: Parameters<typeof verifyOwnedTmuxExit>[0] }) => failure);
      const signals = kill.mock.calls.filter(([pid]) => pid === pane).map(([, signal]) => signal);
      clock.mockRestore(); kill.mockRestore();
      expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
      expect(error?.code).toBe('LEGACY_TMUX_EXIT_UNPROVEN');
      expect(await verifyOwnedTmuxExit(error!.proof!, probe)).toBe(false);
      process.kill(pane, 'SIGKILL');
      await waitForExitProof(error!.proof!);
    } finally { clock.mockRestore(); kill.mockRestore(); try { process.kill(pane, 'SIGKILL'); } catch { /* Exited. */ } }
  }, 20_000);
  it.skipIf(process.platform !== 'linux')('sends SIGTERM, then SIGKILL, to a recorded child that outlives kill-session', async () => {
    create();
    const pidFile = join(root, 'survivor-pid');
    tmux('send-keys', '-t', 'owned', `nohup sh -c 'trap "" TERM; echo $$ > ${pidFile}; exec sleep 600' >/dev/null 2>&1 &`, 'Enter');
    let child: ReturnType<typeof childProcessIdentity> | undefined;
    await vi.waitFor(() => { child = childProcessIdentity(Number(readFileSync(pidFile, 'utf8').trim())); }, { timeout: 10_000, interval: 25 });
    const identity = (await captureOwnedTmuxIdentity(scope(), probe))!;
    expect(identity.identities.map(item => item.pid)).toContain(child!.pid);
    const kill = vi.spyOn(process, 'kill');
    // Fast-forward the exit waits until SIGKILL is sent, then give the kernel real time to reap the survivor.
    const clock = virtualClock(() => kill.mock.calls.some(([, signal]) => signal === 'SIGKILL') ? 1 : 1_000);
    try {
      const proof = await stopOwnedTmux(identity, probe);
      const signals = kill.mock.calls.filter(([pid]) => pid === child!.pid).map(([, signal]) => signal);
      clock.mockRestore(); kill.mockRestore();
      expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
      // The SIGKILLed survivor may still be a zombie until its reaper removes /proc; the raw probe reports a zombie
      // as alive, so wait for the physical entry to disappear instead of a one-shot race under load.
      await vi.waitFor(() => expect(observeProcess(child!)).toBe('dead'), { timeout: 10_000, interval: 25 });
      await waitForExitProof(proof);
    } finally { clock.mockRestore(); kill.mockRestore(); if (child && observeProcess(child) === 'alive') process.kill(child.pid, 'SIGKILL'); }
  }, 30_000);
  it.skipIf(process.platform !== 'linux')('ends a recorded survivor when a later stop finds the session already gone', async () => {
    create(); create('other');
    const pidFile = join(root, 'survivor-pid');
    tmux('send-keys', '-t', 'owned', `nohup sleep 600 >/dev/null 2>&1 & echo $! > ${pidFile}`, 'Enter');
    let child: ReturnType<typeof childProcessIdentity> | undefined;
    await vi.waitFor(() => { child = childProcessIdentity(Number(readFileSync(pidFile, 'utf8').trim())); }, { timeout: 10_000, interval: 25 });
    const identity = (await captureOwnedTmuxIdentity(scope(), probe))!;
    expect(identity.identities.map(item => item.pid)).toContain(child!.pid);
    try {
      tmux('send-keys', '-t', 'owned', 'exit', 'Enter');
      await vi.waitFor(() => expect(() => tmux('has-session', '-t', '=owned')).toThrow(), { timeout: 10_000, interval: 25 });
      expect(observeProcess(child!)).toBe('alive');
      const proof = await stopOwnedTmux(identity, probe);
      await vi.waitFor(() => expect(observeProcess(child!)).toBe('dead'), { timeout: 10_000, interval: 25 });
      await waitForExitProof(proof);
      expect(tmux('has-session', '-t', '=other')).toBe('');
    } finally { if (child && observeProcess(child) === 'alive') process.kill(child.pid, 'SIGKILL'); }
  }, 20_000);
  it('does not accept a socket path replaced by an ordinary file', async () => {
    create(); const identity = (await captureOwnedTmuxIdentity(scope(), probe))!;
    rmSync(socket); writeFileSync(socket, 'replacement');
    await expect(stopOwnedTmux(identity, probe)).rejects.toThrow('PATH_TYPE_MISMATCH');
    // Remove the replacement regular file, then end the private server directly:
    // its original socket inode was unlinked above, so the afterEach client cannot reach it.
    rmSync(socket);
    process.kill(identity.server.pid, 'SIGTERM');
    await vi.waitFor(() => expect(observeProcess(identity.server)).toBe('dead'), { timeout: 10_000, interval: 25 });
  });
});
