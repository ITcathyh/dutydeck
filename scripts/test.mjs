import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Process-group and crash recovery tests repeatedly inspect /proc. Keep unrelated
// host processes out when Linux supports it. Orphans need a reaping PID 1.
const namespace = ['--user', '--map-current-user', '--pid', '--fork', '--mount-proc', '--kill-child', 'dumb-init', '--'];
const isolated = process.platform === 'linux' &&
  spawnSync('unshare', [...namespace, 'true'], { stdio: 'ignore' }).status === 0;
const vitest = fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url));
const command = [process.execPath, vitest, 'run', ...process.argv.slice(2)];
if (isolated) command.unshift('unshare', ...namespace);

// Share compiled dependencies between workers and CLI invocations for this run only.
const cache = process.env.NODE_COMPILE_CACHE ? undefined : mkdtempSync(join(tmpdir(), 'dd-compile-'));
try {
  const result = spawnSync(command[0], command.slice(1), {
    stdio: 'inherit', env: cache ? { ...process.env, NODE_COMPILE_CACHE: cache } : process.env
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  if (cache) rmSync(cache, { recursive: true, force: true });
}
