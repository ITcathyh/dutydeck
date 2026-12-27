import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, vi } from 'vitest';

export function useTestEnvironment(suite: string) {
  const roots: string[] = [];
  afterEach(() => {
    for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  function makeTempDir(prefix: string) {
    const dir = mkdtempSync(join(tmpdir(), `dutydeck-${suite}-${prefix}-`));
    roots.push(dir);
    return dir;
  }

  return { makeTempDir, setEnv: vi.stubEnv };
}
