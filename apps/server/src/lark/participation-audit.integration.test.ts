import { afterAll, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { lazyBundleForTest } from '../../../../tests/support/bundle-for-test.js';

const fixture = lazyBundleForTest('participation-audit', fileURLToPath(new URL('./participation-audit.fixture.ts', import.meta.url)));
afterAll(() => fixture.cleanup());

// 两个变体各自启动独立子进程：fixture 用 :memory: 库、不监听端口、不写共享状态，
// 因此用 concurrent.each 并发跑，墙钟从两次子进程之和压到较慢的一次；每个变体的断言不变。
const runVariant = async (failure: 'audit' | 'timer') => {
  const bundlePath = await fixture.path();
  return await new Promise<{ status: number | null; stderr: string; stdout: string; timedOut: boolean }>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(process.execPath, ['--unhandled-rejections=strict', bundlePath, failure], {
      cwd: process.cwd(), env: { ...process.env, NODE_OPTIONS: '' },
    });
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve({ status: null, stderr, stdout, timedOut: true }); }, 10_000);
    child.stdout?.on('data', chunk => { stdout += String(chunk); });
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', status => { clearTimeout(timer); resolve({ status, stderr, stdout, timedOut: false }); });
  });
};

it.concurrent.each(['audit', 'timer'] as const)('survives a %s failure in the real timer and handles the next message in strict Node', async failure => {
  const result = await runVariant(failure);
  expect(result.timedOut).toBe(false);
  expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
  expect(result.stdout).toContain('survived-next-message');
});
