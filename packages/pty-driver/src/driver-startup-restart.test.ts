import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StartupNotReadyError, type CliAdapter } from '@dutydeck/cli-adapters';
import { PtyBackend, TmuxBackend, type SessionBackend } from '@dutydeck/session-backends';
import { PROMPT_NOT_WRITTEN, sleep, type AgentConfig } from '@dutydeck/shared';
import { PtyCliDriver } from './driver.js';

let home: string;
const drivers: PtyCliDriver[] = [];
const saved = { directory: process.env.TMUX_TMPDIR, tmux: process.env.TMUX };
const hasTmux = existsSync('/usr/bin/tmux');

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dd-startup-restart-'));
  process.env.TMUX_TMPDIR = home; delete process.env.TMUX;
  // 每次启动记一行；前 stuck 次停在不认识的画面，之后才显示输入框，收到的输入写进文件。
  writeFileSync(join(home, 'cli.mjs'), `
import { appendFileSync, readFileSync } from 'node:fs';
appendFileSync('launches', process.pid + '\\n');
const launch = readFileSync('launches', 'utf8').trim().split('\\n').length;
process.stdin.setRawMode?.(true);
process.stdin.on('data', data => { appendFileSync('input', data); if (String(data).includes('\\r')) process.stdout.write('\\r\\nDONE\\r\\n'); });
process.stdout.write(launch > Number(process.env.STUCK_LAUNCHES) ? 'READY\\r\\n' : 'something new\\r\\n');
`);
});
afterEach(async () => {
  await Promise.allSettled(drivers.splice(0).map(driver => driver.stop()));
  if (hasTmux) try { execFileSync('/usr/bin/tmux', ['kill-server'], { env: { ...process.env, TMUX_TMPDIR: home }, stdio: 'ignore' }); } catch { /* Already empty. */ }
  if (saved.directory === undefined) delete process.env.TMUX_TMPDIR; else process.env.TMUX_TMPDIR = saved.directory;
  if (saved.tmux !== undefined) process.env.TMUX = saved.tmux;
  rmSync(home, { recursive: true, force: true });
});

const read = (name: string) => { try { return readFileSync(join(home, name), 'utf8'); } catch { return ''; } };
const launches = () => read('launches').split('\n').filter(Boolean).map(Number);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function create(options: { stuck: number; backend?: SessionBackend; screen?: '未识别' | '登录页'; log?: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> } }) {
  const agent: AgentConfig = { id: 'startup-restart', name: 'Startup restart', command: process.execPath, args: [join(home, 'cli.mjs')], protocol: 'pty-cli', cwd: home,
    env: { HOME: home, STUCK_LAUNCHES: String(options.stuck) }, permissionMode: 'full-trust', timeout: 30, capabilities: { pause: false, resume: false }, builtin: false };
  const adapter: CliAdapter = {
    id: 'startup-restart', capabilities: {}, buildArgs: () => [], completionPattern: /DONE/,
    async prepareInput(backend) {
      for (let attempt = 0; attempt < 60; attempt++) {
        const screen = await backend.readScreen!();
        if (screen.includes('READY')) return;
        if (attempt > 20 && screen.includes('something new')) break;
        await sleep(25);
      }
      throw new StartupNotReadyError('Codex', options.screen ?? '未识别');
    },
    async writeInput(backend, prompt) { await backend.write(prompt); await backend.write('\r'); },
  };
  const exits: (number | null)[] = [];
  const driver = new PtyCliDriver({ agent, adapter, backend: options.backend ?? new PtyBackend(), sessionId: 'ses_startup_restart', onEvent() {}, onExit: code => exits.push(code), log: options.log as never,
    timings: { quiescenceMs: 50, turnGraceMs: 300 } });
  drivers.push(driver);
  return { driver, exits };
}

it.each([['pty', () => new PtyBackend()], ['tmux', () => new TmuxBackend('dd-startup-restart')]] as const)(
  'restarts a %s terminal that never became ready once and sends the prompt to the new process', async (kind, backend) => {
    if (kind === 'tmux' && !hasTmux) return;
    const log = { info: vi.fn(), warn: vi.fn() };
    const { driver, exits } = create({ stuck: 1, backend: backend(), log });
    await driver.start();
    await driver.send('hello');
    expect(launches()).toHaveLength(2);
    expect(read('input').match(/hello/g)).toHaveLength(1);
    await vi.waitFor(() => expect(!alive(launches()[0]!)).toBe(true), { timeout: 10_000 });
    expect(exits).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'ses_startup_restart' }), expect.stringContaining('重启终端'));
  }, 20_000);

it('fails after one restart, says so, and never writes the prompt', async () => {
  const { driver } = create({ stuck: 99 });
  await driver.start();
  await expect(driver.send('hello')).rejects.toMatchObject({ code: PROMPT_NOT_WRITTEN, message: expect.stringMatching(/启动尚未就绪（最后屏幕：未识别）.*已自动重启终端再试过一次/) });
  expect(launches()).toHaveLength(2);
  expect(read('input')).toBe('');
}, 20_000);

it('does not restart a screen that needs a person', async () => {
  const { driver } = create({ stuck: 99, screen: '登录页' });
  await driver.start();
  await expect(driver.send('hello')).rejects.toMatchObject({ code: PROMPT_NOT_WRITTEN, message: expect.not.stringContaining('已自动重启') });
  expect(launches()).toHaveLength(1);
}, 20_000);

it('does not restart a terminal somebody typed into', async () => {
  const { driver } = create({ stuck: 99 });
  await driver.start();
  await vi.waitFor(() => expect(launches().length === 1).toBe(true), { timeout: 10_000 });
  await driver.createTerminalStream().write('x');
  await expect(driver.send('hello')).rejects.toMatchObject({ code: PROMPT_NOT_WRITTEN });
  expect(launches()).toHaveLength(1);
}, 20_000);

it.skipIf(!hasTmux)('does not restart a surviving terminal it only reattached to', async () => {
  const first = create({ stuck: 99, backend: new TmuxBackend('dd-startup-restart') });
  await first.driver.start();
  await vi.waitFor(() => expect(launches().length === 1).toBe(true), { timeout: 10_000 });
  const second = create({ stuck: 99, backend: new TmuxBackend('dd-startup-restart') });
  await second.driver.start();
  await expect(second.driver.send('hello')).rejects.toMatchObject({ code: PROMPT_NOT_WRITTEN });
  expect(launches()).toHaveLength(1);
}, 20_000);

it('an interrupt during the restarted startup still ends the send without a prompt', async () => {
  const { driver } = create({ stuck: 99 });
  await driver.start();
  const sending = driver.send('hello');
  const rejected = expect(sending).rejects.toThrow('Driver interrupted');
  await vi.waitFor(() => expect(launches().length === 2).toBe(true), { timeout: 10_000 });
  await driver.interrupt();
  await rejected;
  await sleep(300);
  expect(launches()).toHaveLength(2);
  expect(read('input')).not.toContain('hello');
}, 20_000);
