import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));

// The e2e copy guard is a standalone script; running it here keeps it in `pnpm test`.
it('finds every UI string the e2e scripts locate by in apps/web/src', () => {
  const result = spawnSync(process.execPath, ['scripts/check-e2e-copy.mjs'], { cwd: root, encoding: 'utf8', timeout: 30_000 });
  expect(result.status, `${result.stdout}${result.stderr}${result.error ?? ''}`).toBe(0);
});
