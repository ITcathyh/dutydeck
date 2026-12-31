import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { PTY_AGENT_CONTRIBUTIONS } from '@dutydeck/cli-adapters';
import { bundleForTest } from '../../../tests/support/bundle-for-test.js';

const cleanup: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const directory of cleanup.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function fixtureDirectory() {
  const directory = await mkdtemp(join(tmpdir(), 'dutydeck-version-probe-'));
  cleanup.push(directory);
  return directory;
}

/**
 * 每次被执行都在 log 里记一行参数；只认 `version` 子命令，前两种参数都失败，验证回退顺序不变。
 * 延迟只加在第一次探测参数 `--version` 上：并行/并发断言只需要首批探测在 timeline 上重叠，
 * 若三个回退参数各自 sleep，用例耗时会乘以回退次数，而重叠语义没有增强。
 * 有延迟时另在目录的 timeline 里记开始与结束，用来判断几个命令是不是同时在跑。
 */
async function cli(directory: string, name: string, delaySeconds = 0) {
  const path = join(directory, name);
  const timeline = join(directory, 'timeline');
  const timing = delaySeconds
    ? `if [ "$1" = "--version" ]; then echo "begin ${name}" >> "${timeline}"; /bin/sleep ${delaySeconds}; echo "end ${name}" >> "${timeline}"; fi\n`
    : '';
  await writeFile(path, `#!/bin/sh\necho "$*" >> "${path}.log"\n${timing}[ "$1" = version ] || exit 2\necho "${name} 1.2.3"\n`, { mode: 0o755 });
  return path;
}
const invocations = async (path: string) => (await readFile(`${path}.log`, 'utf8').catch(() => '')).split('\n').filter(Boolean);

it('refreshes missing ACP and terminal versions on the next successful scan', async () => {
  const directory = await fixtureDirectory();
  const codex = join(directory, 'custom-codex');
  await writeFile(codex, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  vi.stubEnv('PATH', '');
  vi.resetModules();
  const { loadConfigWithDiagnosticsAsync } = await import('./index.js');
  const load = () => loadConfigWithDiagnosticsAsync({ CODEX_PATH: codex, DUTYDECK_DEFAULT_CWD: directory }, PTY_AGENT_CONTRIBUTIONS);
  expect((await load()).config.agents.find(agent => agent.id === 'codex')?.version).toBeUndefined();
  await cli(directory, 'custom-codex');
  const agents = (await load()).config.agents;
  for (const id of ['codex', 'codex-cli', 'codex-acp']) expect(agents.find(agent => agent.id === id)?.version).toBe('custom-codex 1.2.3');
});

it('probes a CLI shared by ACP and terminal entries once per process', async () => {
  const directory = await fixtureDirectory();
  const codex = await cli(directory, 'custom-codex');
  vi.stubEnv('PATH', '');
  vi.stubEnv('CODEX_PATH', undefined);
  vi.resetModules();
  const { loadConfig } = await import('./index.js');
  const agents = loadConfig({ CODEX_PATH: codex, DUTYDECK_DEFAULT_CWD: directory }, PTY_AGENT_CONTRIBUTIONS).agents;
  for (const id of ['codex', 'codex-cli', 'codex-acp']) expect(agents.find(agent => agent.id === id)).toMatchObject({ version: 'custom-codex 1.2.3' });
  loadConfig({ CODEX_PATH: codex, DUTYDECK_DEFAULT_CWD: directory }, PTY_AGENT_CONTRIBUTIONS);
  // 一次完整的回退（--version、-V、version），不是每个入口各来一遍。
  expect(await invocations(codex)).toEqual(['--version', '-V', 'version']);
});

it('probes configured CLIs in parallel without blocking the event loop and returns the same config', async () => {
  const directory = await fixtureDirectory();
  const commands = await Promise.all(['slow-a', 'slow-b', 'slow-c'].map(name => cli(directory, name, 0.3)));
  const custom = commands.map((command, index) => ({ id: `slow-${index}`, name: `Slow ${index}`, command, protocol: 'acp' }));
  vi.stubEnv('PATH', '');
  vi.resetModules();
  const { loadConfigWithDiagnosticsAsync } = await import('./index.js');
  const env = { DUTYDECK_AGENTS_JSON: JSON.stringify(custom), DUTYDECK_DEFAULT_CWD: directory };
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 20);
  const loaded = await loadConfigWithDiagnosticsAsync(env);
  clearInterval(timer);
  // 同步 spawnSync 探测期间计时器一次都跑不了；串行时每个命令结束后下一个才开始。
  // 不按耗时判断：机器负载高时绝对时间不可靠。
  expect(ticks).toBeGreaterThan(0);
  const timeline = (await readFile(join(directory, 'timeline'), 'utf8')).split('\n').filter(Boolean);
  expect(timeline.slice(0, timeline.findIndex(line => line.startsWith('end '))).length).toBeGreaterThan(1);
  for (const [index, command] of commands.entries()) {
    expect(loaded.config.agents.find(agent => agent.id === `slow-${index}`)).toMatchObject({ command, version: `slow-${'abc'[index]} 1.2.3` });
    expect(await invocations(command)).toEqual(['--version', '-V', 'version']);
  }
  vi.resetModules();
  const { loadConfigWithDiagnostics } = await import('./index.js');
  expect(loaded).toEqual(loadConfigWithDiagnostics(env));
}, 20_000);

it('keeps concurrent asynchronous assembly version lookups isolated', async () => {
  const directory = await fixtureDirectory();
  const [codexA, codexB, customA, customB] = await Promise.all(['codex-a', 'codex-b', 'custom-a', 'custom-b'].map(name => cli(directory, name, 0.2)));
  vi.stubEnv('PATH', '');
  vi.resetModules();
  const { loadConfigWithDiagnosticsAsync } = await import('./index.js');
  const contributions = PTY_AGENT_CONTRIBUTIONS.filter(agent => ['codex', 'codex-cli'].includes(agent.id));
  const load = (label: string, codex: string, custom: string) => loadConfigWithDiagnosticsAsync({
    CODEX_PATH: codex,
    DUTYDECK_DEFAULT_CWD: directory,
    DUTYDECK_AGENTS_JSON: JSON.stringify([{ id: `custom-${label}`, name: `Custom ${label}`, command: custom, protocol: 'acp' }])
  }, contributions);
  const [loadedA, loadedB] = await Promise.all([load('a', codexA, customA), load('b', codexB, customB)]);
  for (const [label, loaded, codex, custom] of [['a', loadedA, codexA, customA], ['b', loadedB, codexB, customB]] as const) {
    for (const id of ['codex', 'codex-cli', 'codex-acp']) expect(loaded.config.agents.find(agent => agent.id === id)).toMatchObject({ version: `codex-${label} 1.2.3` });
    expect(loaded.config.agents.find(agent => agent.id === `custom-${label}`)).toMatchObject({ version: `custom-${label} 1.2.3` });
    expect(await invocations(codex)).toEqual(['--version', '-V', 'version']);
    expect(await invocations(custom)).toEqual(['--version', '-V', 'version']);
  }
}, 20_000);

it('does not execute custom terminal wrappers to read a version', async () => {
  const directory = await fixtureDirectory();
  const wrapper = await cli(directory, 'wrapper');
  vi.stubEnv('PATH', '');
  vi.resetModules();
  const { loadConfigWithDiagnosticsAsync } = await import('./index.js');
  const loaded = await loadConfigWithDiagnosticsAsync({ DUTYDECK_DEFAULT_CWD: directory, DUTYDECK_AGENTS_JSON: JSON.stringify([{ id: 'wrapped', name: 'Wrapped', command: wrapper, protocol: 'pty-cli', adapterId: 'claude-code' }]) });
  expect(loaded.config.agents.find(agent => agent.id === 'wrapped')?.version).toBeUndefined();
  expect(await invocations(wrapper)).toEqual([]);
});

it('probes a CLI again on the next load after its version probe failed', async () => {
  const directory = await fixtureDirectory();
  const marker = join(directory, 'installed');
  const command = join(directory, 'late-cli');
  await writeFile(command, `#!/bin/sh\necho "$*" >> "${command}.log"\n[ -e "${marker}" ] || exit 1\necho "late-cli 2.0.0"\n`, { mode: 0o755 });
  vi.stubEnv('PATH', '');
  vi.resetModules();
  const { loadConfig, loadConfigWithDiagnosticsAsync } = await import('./index.js');
  const env = { DUTYDECK_DEFAULT_CWD: directory, DUTYDECK_AGENTS_JSON: JSON.stringify([{ id: 'late', name: 'Late', command, protocol: 'acp' }]) };
  expect(loadConfig(env).agents.find(agent => agent.id === 'late')?.version).toBeUndefined();
  await writeFile(`${command}.log`, '');
  expect((await loadConfigWithDiagnosticsAsync(env)).config.agents.find(agent => agent.id === 'late')?.version).toBeUndefined();
  // The startup assembly reuses the asynchronous failure instead of blocking on spawnSync for the same command.
  expect(await invocations(command)).toEqual(['--version', '-V', 'version']);
  await writeFile(marker, '');
  expect(loadConfig(env).agents.find(agent => agent.id === 'late')?.version).toBe('late-cli 2.0.0');
});

it('reads the same version asynchronously as synchronously from a CLI that reads stdin', async () => {
  const directory = await fixtureDirectory();
  const command = join(directory, 'stdin-cli');
  // Waits for end of input before answering; an open stdin pipe would hang it until the probe timeout.
  await writeFile(command, `#!/bin/sh\ncat >/dev/null\necho "stdin-cli 3.1.0"\n`, { mode: 0o755 });
  // Bundle the child entry once: repeatedly starting a TypeScript loader adds avoidable cold-start time.
  const script = join(directory, 'probe.mts');
  await writeFile(script, `const config = await import(${JSON.stringify(resolve('packages/config/src/index.ts'))});\nprocess.stdout.write(JSON.stringify({ async: await config.cliVersionAsync(process.argv[2]) ?? null, sync: config.cliVersion(process.argv[2]) ?? null }));\n`);
  const bundled = await bundleForTest('version-probe-stdin', script);
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [bundled.path, command], { encoding: 'utf8', timeout: 20_000 });
    expect(JSON.parse(stdout)).toEqual({ async: 'stdin-cli 3.1.0', sync: 'stdin-cli 3.1.0' });
  } finally { await bundled.cleanup(); }
}, 30_000);

it('kills synchronous and asynchronous probes that ignore SIGTERM, then falls back to the next version argument', async () => {
  const directory = await fixtureDirectory();
  // 两种探测路径各用一个命令和 pid 文件：并发跑时互不覆盖，且每个模式的杀进程/回收都独立验证。
  const termCli = async (name: string, pidFile: string) => {
    const command = join(directory, name);
    await writeFile(command, `#!${process.execPath}\nif (process.argv[2] === '--version') {\n  require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n  process.on('SIGTERM', () => {});\n  setInterval(() => {}, 100);\n} else {\n  console.log('agent 1.0.0');\n}\n`, { mode: 0o755 });
    return command;
  };
  const syncPidFile = join(directory, 'probe-sync.pid');
  const asyncPidFile = join(directory, 'probe-async.pid');
  const syncCommand = await termCli('term-sync-cli', syncPidFile);
  const asyncCommand = await termCli('term-async-cli', asyncPidFile);
  const script = join(directory, 'bounded-probe.mts');
  await writeFile(script, `const config = await import(${JSON.stringify(resolve('packages/config/src/index.ts'))});\nconst version = process.argv[2] === 'sync' ? config.cliVersion(process.argv[3]) : await config.cliVersionAsync(process.argv[3]);\nprocess.stdout.write(JSON.stringify({ version: version ?? null }));\n`);
  const bundled = await bundleForTest('version-probe-kill', script);
  const runMode = async (mode: 'sync' | 'async', command: string, pidFile: string) => {
    let completed = false;
    try {
      // An outer bound turns a regression into a test failure instead of hanging the Vitest worker.
      const { stdout } = await promisify(execFile)(process.execPath, [bundled.path, mode, command], { encoding: 'utf8', timeout: 8_000 });
      completed = true;
      expect(JSON.parse(stdout), mode).toEqual({ version: 'agent 1.0.0' });
      const pid = Number(await readFile(pidFile, 'utf8'));
      expect(() => process.kill(pid, 0), `${mode} probe process must be reaped`).toThrow();
    } finally {
      if (!completed) {
        const pid = Number(await readFile(pidFile, 'utf8').catch(() => '0'));
        if (pid) try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
      }
    }
  };
  try {
    // 两条探测路径的 1500ms 超时各自真实等待；并发执行让墙钟取两者最大值而不是之和。
    await Promise.all([runMode('sync', syncCommand, syncPidFile), runMode('async', asyncCommand, asyncPidFile)]);
  } finally { await bundled.cleanup(); }
}, 30_000);

it('runs at most four version probes at once during startup', async () => {
  const directory = await fixtureDirectory();
  const names = Array.from({ length: 8 }, (_, index) => `slow-${index}`);
  const commands = await Promise.all(names.map(name => cli(directory, name, 0.3)));
  vi.stubEnv('PATH', '');
  vi.resetModules();
  const { loadConfigWithDiagnosticsAsync } = await import('./index.js');
  const loaded = await loadConfigWithDiagnosticsAsync({ DUTYDECK_DEFAULT_CWD: directory, DUTYDECK_AGENTS_JSON: JSON.stringify(commands.map((command, index) => ({ id: names[index], name: names[index], command, protocol: 'acp' }))) });
  for (const name of names) expect(loaded.config.agents.find(agent => agent.id === name)?.version).toBe(`${name} 1.2.3`);
  let running = 0, peak = 0;
  for (const line of (await readFile(join(directory, 'timeline'), 'utf8')).split('\n').filter(Boolean)) {
    running += line.startsWith('begin ') ? 1 : -1;
    peak = Math.max(peak, running);
  }
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(4);
}, 30_000);

it('runs version probes with the agent child environment, without service configuration or Lark secrets', async () => {
  const directory = await fixtureDirectory();
  const probe = async (name: string) => {
    const path = join(directory, name);
    await writeFile(path, `#!/bin/sh\necho "agents=$DUTYDECK_AGENTS_JSON database=$DUTYDECK_DATABASE_URL lark=$LARK_APP_SECRET feishu=$FEISHU_APP_SECRET provider=$OPENAI_API_KEY color=$NO_COLOR" > "${path}.env"\necho "${name} 1.0.0"\n`, { mode: 0o755 });
    return path;
  };
  vi.stubEnv('DUTYDECK_AGENTS_JSON', '[{"id":"x","env":{"API_KEY":"agent-account-placeholder"}}]');
  vi.stubEnv('DUTYDECK_DATABASE_URL', 'postgres://user:password-placeholder@db.example.invalid/dutydeck');
  vi.stubEnv('LARK_APP_SECRET', 'lark-secret-placeholder');
  vi.stubEnv('FEISHU_APP_SECRET', 'feishu-secret-placeholder');
  vi.stubEnv('OPENAI_API_KEY', 'provider-key-placeholder');
  vi.resetModules();
  const { cliVersion, cliVersionAsync } = await import('./index.js');
  const sync = await probe('sync-cli'), async = await probe('async-cli');
  expect(cliVersion(sync)).toBe('sync-cli 1.0.0');
  expect(await cliVersionAsync(async)).toBe('async-cli 1.0.0');
  for (const path of [sync, async]) {
    expect((await readFile(`${path}.env`, 'utf8')).trim()).toBe('agents= database= lark= feishu= provider=provider-key-placeholder color=1');
  }
});
