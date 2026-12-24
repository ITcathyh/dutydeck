import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { processGroupAlive } from './process-snapshot.js';

const fsFailure = vi.hoisted(() => ({ code: undefined as string | undefined }));
vi.mock('node:fs', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs')>();
  return { ...original, readdirSync: ((...args: Parameters<typeof original.readdirSync>) => {
    if (fsFailure.code) throw Object.assign(new Error(fsFailure.code), { code: fsFailure.code });
    return original.readdirSync(...args);
  }) as typeof original.readdirSync };
});
afterEach(() => { fsFailure.code = undefined; });

it.runIf(process.platform === 'linux')('answers whether a process group still has a runnable member, and rejects when /proc cannot be listed', async () => {
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  const pgid = child.pid!;
  try {
    expect(await processGroupAlive(pgid)).toBe(true);
    fsFailure.code = 'EACCES';
    await expect(processGroupAlive(pgid)).rejects.toMatchObject({ code: 'EACCES' });
    fsFailure.code = undefined;
  } finally {
    process.kill(-pgid, 'SIGKILL');
    await once(child, 'exit');
  }
  expect(await processGroupAlive(pgid)).toBe(false);
});
