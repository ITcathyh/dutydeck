import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TmuxBackend } from './tmux-backend.js';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'dd-cursor-row-')); vi.stubEnv('TMUX_TMPDIR', root); vi.stubEnv('TMUX', ''); });
afterEach(() => {
  try { execFileSync('/usr/bin/tmux', ['kill-server'], { env: { ...process.env, TMUX_TMPDIR: root }, stdio: 'ignore' }); } catch { /* Already empty. */ }
  vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true });
});

it.skipIf(!existsSync('/usr/bin/tmux')).each([
  ['the row under a visible cursor', '', '› hint'],
  ['null while the CLI hides the cursor', '\x1b[?25l', null],
])('reports %s', async (_label, prefix, expected) => {
  const backend = new TmuxBackend('dd-cursor-row');
  // 首行超过屏幕宽度会折行：光标行要按物理行取，不能按拼接后的行号取。
  const screen = `${prefix}${'x'.repeat(130)}\r\n› hint\r\n  footer\x1b[A\x1b[3G`;
  await backend.spawn(process.execPath, ['-e', `process.stdout.write(${JSON.stringify(screen)}); setInterval(() => {}, 1000)`],
    { cwd: root, cols: 120, rows: 40, env: { PATH: process.env.PATH!, HOME: root } });
  try {
    await vi.waitFor(async () => expect(await backend.captureCurrentScreen()).toContain('footer'), { timeout: 10_000 });
    expect(await backend.readCursorRow()).toBe(expected);
  } finally { await backend.kill(); }
}, 20_000);
