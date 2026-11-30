import { createHash } from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentConfig, NormalizedDriverEvent } from '@dutydeck/shared';
import type { CliAdapter } from '@dutydeck/cli-adapters';
import { buildDutydeckRoutingBlock, createCliAdapter } from '@dutydeck/cli-adapters';
import { PtyBackend, type SessionBackend } from '@dutydeck/session-backends';
import { PtyCliDriver } from './driver.js';
import { PTY_AGENT_CONTRIBUTIONS } from './contributions.js';

/**
 * 假 CLI：打印 ready 标记 → 按行读 stdin → 回显 + 打印完成标记。
 * onData 是 raw 字节流，MOCK DONE 可能和 ECHO 行在同一 chunk——
 * 这正是 idle-detector 滚动 tail 要处理的场景。
 */
const MOCK_CLI_SOURCE = `
process.stdout.write('MOCK READY\\n');
let buf = '';
process.stdin.on('data', d => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    process.stdout.write('ECHO:' + line + '\\nMOCK DONE\\n');
  }
});
`;

/** 本地假 CLI / 确定性夹具专用的短检测窗口；completion marker 的 500ms 去抖不变。 */
const TEST_TIMINGS = { quiescenceMs: 100, spinnerGuardMs: 100, terminalDrainMs: 300 } as const;

function waitFor(description: string, cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    let timer: ReturnType<typeof setInterval> | undefined;
    const check = (): boolean => {
      if (cond()) {
        if (timer) clearInterval(timer);
        resolve();
        return true;
      }
      if (Date.now() - start > timeoutMs) {
        if (timer) clearInterval(timer);
        reject(new Error(`waitFor timed out: ${description}`));
        return true;
      }
      return false;
    };
    // 条件往往在调用前已成立（例如 send() 已等过 completed）：先立即检查一次，
    // 避免白等一个轮询周期。
    if (check()) return;
    timer = setInterval(check, 25);
  });
}

describe('PtyCliDriver（PtyBackend + 假 CLI 集成）', () => {
  let dir: string;
  let fixturePath: string;
  let claudeVersionPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pty-driver-test-'));
    fixturePath = join(dir, 'mock-cli.mjs');
    await writeFile(fixturePath, MOCK_CLI_SOURCE, 'utf8');
    claudeVersionPath = join(dir, 'claude-version');
    await writeFile(claudeVersionPath, `#!${process.execPath}\nif (process.argv.includes('--version')) process.stdout.write('2.1.295 (Claude Code)\\n');\n`, { mode: 0o755 });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it.each([false, true])('keeps the first-turn session marker without routing tools for frozen material analysis; adapter context=%s', async adapterContext => {
    const prompts: string[] = [];
    const events: NormalizedDriverEvent[] = [];
    const claude = createCliAdapter('claude-code');
    const adapter: CliAdapter = { id: 'claude-code', capabilities: {}, buildArgs: context => [fixturePath, ...claude.buildArgs(context)],
      prepareLaunch: async (context, env) => claude.prepareLaunch!({ ...context, command: claudeVersionPath }, env),
      ...(adapterContext ? { injectSessionContext: (context: Parameters<NonNullable<CliAdapter['injectSessionContext']>>[0]) => buildDutydeckRoutingBlock(context.locale, context.env) } : {}),
      writeInput: (backend, prompt) => { prompts.push(prompt); backend.write(prompt + '\n'); }, completionPattern: /MOCK DONE/ };
    const driver = new PtyCliDriver({ agent: { id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol: 'pty-cli',
      cwd: dir, env: { dutydeck_frozen_materials: 'true', dutydeck_session_permission_mode: 'ask', dutydeck_relay_url: 'http://127.0.0.1:1', dutydeck_relay_token: 'fixture' },
      permissionMode: 'deny-all', timeout: 600, capabilities: { pause: false, resume: false }, builtin: false },
      adapter, backend: new PtyBackend(), onEvent: event => events.push(event), onExit: () => {}, sessionId: 'frozen-session', timings: TEST_TIMINGS });
    try {
      await driver.start();
      await waitFor('ready', () => events.some(event => event.type === 'raw_terminal' && String(event.data?.text).includes('MOCK READY')));
      await driver.send('冻结材料任务');
      await waitFor('completed', () => events.some(event => event.type === 'completed'));
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain('frozen-session');
      expect(prompts[0]).toContain('冻结材料任务');
      expect(prompts[0]).not.toContain('<dutydeck_routing>');
      expect(prompts[0]).not.toContain('session send');
      expect(prompts[0]).not.toContain('session ask');
    } finally { await driver.stop(); }
  }, 30_000);

  it('awaits adapter.prepareLaunch with the cleaned spawn env before buildArgs on start and on resume respawn', async () => {
    const inherited = { BOTMUX_SESSION_ID: 'outer-turn', DUTYDECK_API_TOKEN: 'daemon-secret', ANTHROPIC_API_KEY: 'daemon-key' };
    const saved = Object.fromEntries(Object.keys(inherited).map(key => [key, process.env[key]]));
    Object.assign(process.env, inherited);
    const calls: string[] = [];
    const envs: Record<string, string>[] = [];
    let prepared = false;
    const adapter: CliAdapter = {
      id: 'mock', capabilities: { resume: true },
      prepareLaunch: async (_context, env) => {
        calls.push('prepare');
        envs.push(env);
        await new Promise(resolve => setTimeout(resolve, 20));
        prepared = true;
      },
      buildArgs: context => { calls.push(context.resume ? 'buildArgs:resume' : 'buildArgs'); expect(prepared).toBe(true); prepared = false; return [fixturePath]; },
      buildResumeCommand: id => ['--resume', id],
      writeInput: (backend, prompt) => { backend.write(prompt + '\n'); },
      completionPattern: /MOCK DONE/,
    };
    const driver = new PtyCliDriver({ agent: { id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol: 'pty-cli',
      cwd: dir, env: { KIMI_ACCOUNT: 'configured' }, permissionMode: 'full-trust', timeout: 600, capabilities: { pause: false, resume: true }, builtin: false },
      adapter, backend: new PtyBackend(), onEvent: () => {}, onExit: () => {}, sessionId: 'prepare-session', timings: TEST_TIMINGS });
    try {
      await driver.start();
      await driver.resume();
      expect(calls).toEqual(['prepare', 'buildArgs', 'prepare', 'buildArgs:resume']);
      for (const env of envs) {
        expect(env.KIMI_ACCOUNT).toBe('configured');
        expect(env.PATH).toBe(process.env.PATH);
        for (const key of Object.keys(inherited)) expect(env[key], key).toBeUndefined();
      }
    } finally {
      await driver.stop();
      for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    }
  });

  it('start 收 raw_terminal，每轮 send 恰好一次 completed，stop 触发生命周期回调', async () => {
    const events: NormalizedDriverEvent[] = [];
    let exitCode: number | null | undefined;
    let stopped = false;

    const prompts: string[] = [];
    const adapter: CliAdapter = {
      id: 'mock-cli',
      capabilities: {},
      buildArgs: () => [fixturePath],
      injectSessionContext: () => 'routing synthetic-secret-token',
      writeInput: (backend, prompt) => {
        prompts.push(prompt);
        backend.write(prompt + '\n');
      },
      completionPattern: /MOCK DONE/,
    };

    const agent: AgentConfig = {
      id: 'mock-agent',
      name: 'Mock Agent',
      command: process.execPath,
      args: [],
      protocol: 'pty-cli',
      env: {},
      permissionMode: 'full-trust',
      timeout: 600,
      capabilities: { pause: false, resume: false },
      builtin: false,
    };

    const driver = new PtyCliDriver({
      agent,
      adapter,
      backend: new PtyBackend(),
      onEvent: e => events.push(e),
      onExit: code => {
        exitCode = code;
      },
      onStopped: () => { stopped = true; },
      sessionId: 'test-session',
      timings: TEST_TIMINGS,
    });

    await driver.start();

    // 1. start 后收到含 MOCK READY 的 raw_terminal
    await waitFor(
      'raw_terminal with MOCK READY',
      () =>
        events.some(
          e => e.type === 'raw_terminal' && typeof e.data?.text === 'string' && e.data.text.includes('MOCK READY')
        )
    );

    const completedCount = () => events.filter(e => e.type === 'completed').length;

    // 2. send('hello') → 恰好一次 completed
    await driver.send('hello');
    await waitFor('first completed', () => completedCount() >= 1);
    expect(completedCount()).toBe(1);

    // 3. 再 send('world') → 第二次 completed（turnActive 复位正确）
    await driver.send('world');
    await waitFor('second completed', () => completedCount() >= 2);
    expect(completedCount()).toBe(2);

    const records = events.filter(event => event.data?.state === 'prompt_assembly');
    expect(records.map(event => event.data.stage)).toEqual(['pty_routing', 'pty_input', 'pty_input']);
    const prefix = prompts[0]!.slice(0, -'hello'.length);
    for (const [index, text] of [prefix, prompts[0]!, prompts[1]!].entries()) {
      expect(records[index]?.data).toMatchObject({ version: 1, mode: 'send', phase: 'written', chars: text.length, charUnit: 'utf16_code_units', sha256: createHash('sha256').update(text, 'utf8').digest('hex') });
    }
    expect(prompts[0]).toContain('routing synthetic-secret-token');
    expect(prompts[1]).toBe('world');
    expect(JSON.stringify(records)).not.toContain('synthetic-secret-token');
    expect(JSON.stringify(records)).not.toContain('hello');

    // 4. stop 后 onExit 触发
    await driver.stop();
    expect(stopped).toBe(true);
    await waitFor('onExit after stop', () => exitCode !== undefined);
  }, 30_000);

  it('leaves invisible codepoints in non-Claude prompts unchanged', async () => {
    const prompts: string[] = [];
    const events: NormalizedDriverEvent[] = [];
    const adapter: CliAdapter = {
      id: 'mock-cli', capabilities: {}, buildArgs: () => [fixturePath],
      writeInput: (backend, prompt) => { prompts.push(prompt); backend.write(prompt + '\n'); }, completionPattern: /MOCK DONE/,
    };
    const driver = new PtyCliDriver({
      agent: { id: 'mock-agent', name: 'Mock', command: process.execPath, args: [], protocol: 'pty-cli', cwd: dir,
        env: {}, permissionMode: 'full-trust', timeout: 600, capabilities: { pause: false, resume: false }, builtin: false },
      adapter, backend: new PtyBackend(), onEvent: event => events.push(event), onExit: () => {}, sessionId: 'non-claude-invisible-session',
      timings: TEST_TIMINGS,
    });
    try {
      await driver.start();
      await waitFor('ready', () => events.some(event => event.type === 'raw_terminal' && String(event.data?.text).includes('MOCK READY')));
      const prompt = '用户正文​‍﻿ ❤️ é';
      await driver.send(prompt);
      await waitFor('completed', () => events.some(event => event.type === 'completed'));
      expect(prompts[0]!.endsWith(prompt)).toBe(true);
    } finally { await driver.stop(); }
  }, 30_000);
});

describe('PTY_AGENT_CONTRIBUTIONS', () => {
  it('入口 id 唯一，适配器绑定明确，字段齐备，pause 全 false', () => {
    // 不锁总条数：每移植一个适配器就要改一次数字的断言只会制造无谓冲突，
    // 且「数量对」并不能证明任何东西。锁的是每条都必须成立的不变量。
    expect(PTY_AGENT_CONTRIBUTIONS.length).toBeGreaterThan(0);
    const ids = PTY_AGENT_CONTRIBUTIONS.map(c => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const c of PTY_AGENT_CONTRIBUTIONS) {
      expect(c.adapterId).toBe(({ claude: 'claude-code', 'codex-cli': 'codex', 'grok-build': 'grok' } as Record<string, string>)[c.id] ?? c.id);
      expect(c.command).toBeTruthy();
      expect(c.name).toBeTruthy();
      expect(c.capabilities.pause).toBe(false);
    }
  });

  it('每条贡献的 adapterId 都能创建出适配器（防止登记了不存在的适配器）', () => {
    for (const c of PTY_AGENT_CONTRIBUTIONS) {
      expect(() => createCliAdapter(c.adapterId), `adapterId=${c.adapterId}`).not.toThrow();
    }
  });

  it('声明 resume 能力的贡献，其适配器必须真的实现 buildResumeCommand', () => {
    // driver.resume() 只在 buildResumeCommand 存在时才动作：声明 resume:true
    // 却不实现它 = 用户点恢复毫无反应的静默 no-op。
    for (const c of PTY_AGENT_CONTRIBUTIONS) {
      const adapter = createCliAdapter(c.adapterId);
      expect(
        typeof adapter.buildResumeCommand === 'function',
        `${c.id} 声明 resume=${c.capabilities.resume}，适配器 buildResumeCommand=${typeof adapter.buildResumeCommand}`,
      ).toBe(c.capabilities.resume);
    }
  });

  it('命令名与标准 CLI 约定一致', () => {
    const byId = Object.fromEntries(PTY_AGENT_CONTRIBUTIONS.map(c => [c.id, c.command]));
    expect(byId).toMatchObject({
      'claude-code': 'claude',
      codex: 'codex',
      'codex-cli': 'codex',
      gemini: 'gemini',
      opencode: 'opencode',
      grok: 'grok',
      cursor: 'cursor-agent',
      kimi: 'kimi',
      traex: 'traex',
    });
  });

  it('does not auto-discover the ambiguous system mtr executable as an AI Agent', () => {
    expect(PTY_AGENT_CONTRIBUTIONS.some(contribution => contribution.command === 'mtr')).toBe(false);
  });

  it('can retry after an initial spawn failure, including through send()', async () => {
    let spawnCalls = 0;
    const backend: SessionBackend = {
      kind: 'pty',
      spawn() { spawnCalls += 1; if (spawnCalls === 1) throw new Error('spawn failed'); },
      write() { return true; },
      resize() {},
      kill() {},
      onData() {},
      onExit() {},
    };
    const driver = new PtyCliDriver({
      agent: { id: 'retry-agent', name: 'Retry', command: 'unused', args: [], protocol: 'pty-cli', cwd: process.cwd(),
        env: {}, permissionMode: 'full-trust', timeout: 600, capabilities: { pause: false, resume: false }, builtin: false },
      adapter: { id: 'retry-adapter', capabilities: {}, buildArgs: () => [], writeInput() { throw new Error('write failed'); } },
      backend, onEvent: () => {}, onExit: () => {}, sessionId: 'retry-start', timings: TEST_TIMINGS,
    });
    await expect(driver.start()).rejects.toThrow('spawn failed');
    await expect(driver.send('retry')).rejects.toThrow('write failed');
    expect(spawnCalls).toBe(2);
    await driver.stop();
  });
});



/*
  真实 PtyCliDriver + 真实 PTY 进程，验证 runtime 那条超时兜底所依赖的前提。

  为什么单独写：功能 e2e 的回归测试（runtime.test.ts）用的是 mock driver，
  `driver.stop` 立即 resolve 是照抄实测行为写死的常量。它能复现挂起，但
  **证明不了修好了**——真实 PTY 的进程退出时序、onExit 回调时机在 mock 里都不存在。
  CLAUDE.md 里 ACPX 那条（仅 mock ACP 客户端覆盖不了持久化键名校验）是同一类道理。

  这里断言的是 runtime 修复的立足点：轮次真的在跑时，driver.stop() 自己会**及时返回**。
  它成立，"runtime 挂起不是 driver 的锅"才成立；它不成立，2s 上限就只是在掩盖问题。
*/
describe('PtyCliDriver 在忙碌轮次中的 stop 行为（2026-09-03）', () => {
  let dir: string;

  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pty-driver-busy-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('轮次未完成时 stop() 仍然及时返回，并回调 onExit', async () => {
    // 只打 ready，收到输入后什么都不回——完成标记永远不出现，轮次一直挂着
    const neverDone = join(dir, 'never-done.mjs');
    await writeFile(neverDone, `process.stdout.write('MOCK READY\\n');\nprocess.stdin.on('data', () => {});\nsetInterval(() => {}, 1000);\n`, 'utf8');

    const events: NormalizedDriverEvent[] = [];
    let exited = false;
    const driver = new PtyCliDriver({
      agent: { id: 'busy-agent', name: 'Busy', command: process.execPath, args: [], protocol: 'pty-cli', env: {}, permissionMode: 'full-trust', timeout: 600, capabilities: { pause: false, resume: false }, builtin: false },
      adapter: { id: 'mock-cli', capabilities: {}, buildArgs: () => [neverDone], writeInput: (backend, prompt) => backend.write(prompt + '\n'), completionPattern: /MOCK DONE/ },
      backend: new PtyBackend(),
      onEvent: event => events.push(event),
      onExit: () => { exited = true; },
      sessionId: 'busy-session',
      timings: TEST_TIMINGS,
    });

    await driver.start();
    await waitFor('CLI ready', () => events.some(e => e.type === 'raw_terminal' && String(e.data?.text ?? '').includes('MOCK READY')));

    // 这一轮不会结束：send 的 promise 一直悬着
    let sendSettled = false;
    void driver.send('work that never finishes').then(() => { sendSettled = true; }, () => { sendSettled = true; });
    await new Promise(done => setTimeout(done, 200));
    expect(sendSettled, '前提检查：轮次必须真的还在跑，否则这条测试什么都没验').toBe(false);

    const began = Date.now();
    await driver.stop();
    const elapsed = Date.now() - began;

    // 实测量级是个位数毫秒；给到 2s 是留足 CI 抖动，同时仍能抓住"永久挂起"这个缺陷形态
    expect(elapsed, `driver.stop() 在忙碌轮次中耗时 ${elapsed}ms，不应接近挂起`).toBeLessThan(2_000);
    await waitFor('onExit 回调', () => exited);
    // 挂着的 send 必须被了结，否则调用方永远等不到答复
    await waitFor('挂起的 send 被 settle', () => sendSettled);
  }, 20_000);
});
