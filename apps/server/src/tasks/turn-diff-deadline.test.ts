import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const stall = vi.hoisted(() => ({ release: undefined as (() => void) | undefined, on: false }));
vi.mock('node:fs/promises', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, copyFile: async (...args: Parameters<typeof original.copyFile>) => {
    // 磁盘卡住时文件操作和被杀掉的 git 都可能迟迟不返回，单个命令的超时管不到这里。
    if (stall.on) await new Promise<void>(resolve => { stall.release = resolve; });
    return original.copyFile(...args);
  } };
});
const { createTurnDiffObserver, snapshotWorkingTree } = await import('./turn-diff.js');

let dir: string | undefined;
afterEach(() => { stall.on = false; stall.release?.(); if (dir) rmSync(dir, { recursive: true, force: true }); });

it('gives up at the time limit even when a step never returns, so the turn can start', async () => {
  dir = mkdtempSync(join(tmpdir(), 'turn-diff-deadline-'));
  execFileSync('git', ['init', '-q'], { cwd: dir }); writeFileSync(join(dir, 'a.txt'), 'a\n');
  expect(await snapshotWorkingTree(dir)).toBeDefined();
  execFileSync('git', ['add', '.'], { cwd: dir });
  stall.on = true;
  const warn = vi.fn(), set = vi.fn();
  const observe = createTurnDiffObserver({ get: async () => undefined, set } as never, { timeoutMs: 1_000, log: { warn } });
  const outcome = await Promise.race([
    observe({ id: 'session', cwd: dir }, 'task', 'start').then(() => 'returned'),
    new Promise(resolve => setTimeout(resolve, 8_000, 'still waiting')),
  ]);
  expect(outcome).toBe('returned');
  expect(set).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledWith(expect.objectContaining({ phase: 'start', reason: expect.stringContaining('超过 1000 毫秒时限') }), '这一轮没有记录改动范围');
  // 卡住的那一步之后才返回：不再补记，也不再报一次。
  stall.on = false; stall.release!();
  await new Promise(resolve => setTimeout(resolve, 200));
  expect(set).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledOnce();
}, 20_000);
