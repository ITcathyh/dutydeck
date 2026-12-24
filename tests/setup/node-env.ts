import './transform-cache.js';
import { accessSync, constants, mkdtempSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, vi } from 'vitest';
import { mocks } from '@vitest/spy';
import { inheritedServiceKeys } from '@dutydeck/shared/child-environment';

// Tests may run inside an agent spawned by a live daemon, or in a shell carrying a unit's variables. Daemon commands
// called without an explicit dir or env, and children spawned with `{ ...process.env }`, would then reach that
// instance instead of the test's temp dirs. Tests that need one of these set it explicitly. Inherited GIT_* (git bisect
// run, hooks) would point the git commands tests run in temp dirs at the outer repository.
const serviceKeys = new Set([...inheritedServiceKeys, 'DUTYDECK_DATABASE_URL', 'DUTYDECK_SUPERVISOR', 'DUTYDECK_SYSTEMD_UNIT']);
for (const key of Object.keys(process.env)) {
  if (serviceKeys.has(key) || key.startsWith('DUTYDECK_DAEMON_RESTART_') || key.startsWith('GIT_')) delete process.env[key];
}

// Keep pristine SQLite images across file-level module resets, never across watch edits.
if (process.env.VITEST_MODE === 'RUN') {
  (globalThis as { __dutydeckTestImages?: Map<string, Buffer> }).__dutydeckTestImages ??= new Map();
}

// Native imports and process state outlive the per-file Vitest module registry.
const env = { ...process.env };
const exitCode = process.exitCode;
const timers = { setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate, Date };
// Vitest 3 installs this guard only when creating the executor and removes it
// after each file. A CLI parser must not terminate a reused worker on bad input.
process.exit = (code = process.exitCode ?? 0) => {
  throw new Error(`process.exit unexpectedly called with "${code}"`);
};

// Many tests create SQLite databases and Git worktrees. Use a private tmpfs directory
// when available, leaving user-selected, noexec and small container mounts alone.
function tempRoot() {
  if (process.platform !== 'linux' || process.env.TMPDIR || process.env.TMP || process.env.TEMP) return;
  // The command policy deliberately rejects output redirections below /dev.
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  if (!runtimeDir) return;
  let dir: string | undefined;
  try {
    const fs = statfsSync(runtimeDir);
    if (fs.bavail * fs.bsize < 2 ** 30) return;
    dir = mkdtempSync(join(runtimeDir, 'dd-'));
    const probe = dir + '/probe';
    writeFileSync(probe, '', { mode: 0o700 });
    accessSync(probe, constants.X_OK);
    rmSync(probe);
    return dir;
  } catch {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
const temp = tempRoot();
if (temp) process.env.TMPDIR = temp;
// A host tmux server sees different PIDs and can survive both the test and the worker.
const socketRoot = temp ?? mkdtempSync(join(tmpdir(), 'dd-'));
delete process.env.TMUX;
delete process.env.TMUX_PANE;
process.env.TMUX_TMPDIR = socketRoot;
afterAll(async () => {
  // Resolve pending vi.doMock calls in the file that registered them.
  await import('node:os');
  process.exitCode = exitCode;
  // Vitest 3 restores every spy ever created in the process, including those
  // installed on fake timers. Drop the finished file's registry after restoring it.
  vi.restoreAllMocks();
  mocks.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  Object.assign(globalThis, timers);
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
  Object.assign(process.env, env);
  rmSync(socketRoot, { recursive: true, force: true, maxRetries: 3 });
});
