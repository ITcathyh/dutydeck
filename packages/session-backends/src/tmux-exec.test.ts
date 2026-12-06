import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { writeLaunchScript } from './tmux-exec.js';

const mocks = vi.hoisted(() => ({ chmod: vi.fn() }));
vi.mock('node:fs/promises', async importOriginal => ({ ...await importOriginal<typeof import('node:fs/promises')>(), chmod: mocks.chmod }));

it('removes an unpublished tmux launch script if setting its permissions fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tmux-exec-test-'));
  vi.stubEnv('TMPDIR', root);
  const failure = new Error('permission check failed');
  mocks.chmod.mockImplementationOnce(async (script: string) => {
    expect(await readFile(script, 'utf8')).toContain("TEST_VALUE='launch-fixture'");
    throw failure;
  });
  try {
    await expect(writeLaunchScript('node', [], { TEST_VALUE: 'launch-fixture' })).rejects.toBe(failure);
    expect(await readdir(root)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
