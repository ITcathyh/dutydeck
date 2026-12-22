import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDutydeckRoutingBlock, createCliAdapter, pinnedSessionUuid, type CliAdapter } from '@dutydeck/cli-adapters';
import type { NormalizedDriverEvent, PromptSegment, SessionPromptBlock } from '@dutydeck/shared';
import { PtyBackend, type SessionBackend } from '@dutydeck/session-backends';
import { ClaudeLaunchSettings } from '@dutydeck/cli-adapters/claude-terminal';
import { PtyCliDriver } from './driver.js';
import { buildSessionMarker } from './session-id/index.js';

const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const role = '[Dutydeck 角色]\n只回答值班问题。';
const preInject = '[Dutydeck 预注入 Prompt]\n先查手册。';
const head = '[Dutydeck 命令] 本轮完整 Agent 命令前缀是 /opt/dutydeck agent --turn turn-secret，下文的 dutydeck agent 都指此前缀。';
const fixed = (kind: string, content: string): SessionPromptBlock => ({ kind, digest: digest(content), content });
const segment = (text: string, block?: SessionPromptBlock): PromptSegment => block ? { text, fixed: { kind: block.kind, digest: block.digest } } : { text };

let directory: string, transcript: string, sessionId: string;
let drivers: PtyCliDriver[], spawns: string[][], prompts: string[], events: NormalizedDriverEvent[], logs: Array<[Record<string, unknown>, string]>;

beforeEach(() => {
  vi.useFakeTimers();
  directory = mkdtempSync(join(tmpdir(), 'dd-driver-system-prompt-'));
  sessionId = `ses_${randomUUID()}`;
  const project = join(directory, 'projects', realpathSync(directory).replace(/[^A-Za-z0-9-]/g, '-'));
  mkdirSync(project, { recursive: true });
  transcript = join(project, `${pinnedSessionUuid(sessionId)}.jsonl`);
  writeFileSync(transcript, '');
  drivers = []; spawns = []; prompts = []; events = []; logs = [];
});
afterEach(async () => {
  for (const driver of drivers) await driver.stop();
  vi.useRealTimers();
  rmSync(directory, { recursive: true, force: true });
});

function create(options: { systemPromptArgs?: CliAdapter['systemPromptArgs'] | null; blocks?: SessionPromptBlock[]; nativeForkSessionId?: string } = {}) {
  const backend: SessionBackend = { kind: 'pty', spawn(_command, args) { spawns.push(args); }, write() {}, resize() {}, kill() {}, onData() {}, onExit() {}, interrupt() {} };
  const adapter = createCliAdapter('claude-code');
  const systemPromptArgs = options.systemPromptArgs === null ? undefined
    : options.systemPromptArgs ?? ((continued: boolean) => (file: string) => ['--append-system-prompt-file', file, ...(continued ? ['--system-prompt-snapshot', 'off'] : [])]);
  const driver = new PtyCliDriver({
    agent: { id: 'claude-code', name: 'fixture', command: 'unused', args: [], protocol: 'pty-cli', cwd: directory,
      env: { CLAUDE_CONFIG_DIR: directory }, permissionMode: 'full-trust', timeout: 0, capabilities: { pause: false, resume: true }, builtin: false },
    adapter: { ...adapter, prepareLaunch: undefined, prepareInput: undefined, systemPromptArgs, writeInput(_backend, prompt) { prompts.push(prompt); } },
    backend, sessionId, onEvent(event) { events.push(event); }, onExit() {},
    log: { warn() {}, info(data, message) { logs.push([data, message]); } },
    ...(options.blocks ? { systemPrompt: async () => options.blocks } : {}),
    ...(options.nativeForkSessionId ? { nativeForkSessionId: options.nativeForkSessionId } : {}),
  });
  drivers.push(driver);
  return driver;
}

/** Start a turn and return the text handed to the adapter; the turn itself is left pending. */
async function typed(driver: PtyCliDriver, prompt: string, segments?: PromptSegment[]) {
  const before = prompts.length;
  void driver.send(prompt, segments ? { segments } : undefined).catch(() => {});
  for (let i = 0; i < 200 && prompts.length === before; i++) await vi.advanceTimersByTimeAsync(1);
  expect(prompts).toHaveLength(before + 1);
  return prompts.at(-1)!;
}

const fileArg = (args: string[]) => args[args.indexOf('--append-system-prompt-file') + 1]!;

it('passes routing and fixed blocks as a private system prompt file and types only what the process lacks', async () => {
  const roleBlock = fixed('role', role), preInjectBlock = fixed('pre_inject', preInject);
  const driver = create({ blocks: [roleBlock, preInjectBlock] });
  await driver.start();
  expect(spawns[0]).toContain('--append-system-prompt-file');
  expect(spawns[0]).not.toContain('--system-prompt-snapshot');
  const file = fileArg(spawns[0]!);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const content = readFileSync(file, 'utf8');
  const routing = buildDutydeckRoutingBlock(undefined, { CLAUDE_CONFIG_DIR: directory });
  for (const text of [routing, role, preInject, '命令前缀和本轮凭证见每轮消息']) expect(content).toContain(text);
  expect(content).not.toContain('turn-secret');

  // The pre-inject prompt changed mid-session: its new text is typed, the unchanged role is not.
  const changed = fixed('pre_inject', '[Dutydeck 预注入 Prompt]\n改为先查告警。');
  const prompt = `${head}\n\n${role}\n\n${changed.content}\n\n[用户请求]\n你是谁`;
  const text = await typed(driver, prompt, [segment(head), segment(`\n\n${role}`, roleBlock), segment(`\n\n${changed.content}`, changed), segment('\n\n[用户请求]\n你是谁')]);
  expect(text).toBe(`${buildSessionMarker(sessionId)}\n${head}\n\n${changed.content}\n\n[用户请求]\n你是谁`);

  const written = events.find(event => event.type === 'status' && event.data.state === 'prompt_assembly' && event.data.stage === 'pty_input');
  expect(written?.data.sha256).toBe(digest(text));
  expect(written?.data.systemPrompt).toEqual([
    { kind: 'dutydeck_routing', chars: routing.length, sha256: digest(routing) },
    { kind: 'role', chars: role.length, sha256: roleBlock.digest },
  ]);
  expect(JSON.stringify(events)).not.toContain('只回答值班问题');
  const launch = logs.find(([, message]) => message === '会话固定说明作为系统提示交付');
  expect(launch?.[0]).toMatchObject({ continued: false, blocks: [{ kind: 'dutydeck_routing' }, { kind: 'role' }, { kind: 'pre_inject' }] });
  expect(JSON.stringify(logs)).not.toContain('只回答值班问题');
});

it('keeps the credential line and the user request typed on every turn', async () => {
  const roleBlock = fixed('role', role);
  const driver = create({ blocks: [roleBlock] });
  await driver.start();
  const text = await typed(driver, `${head}\n\n${role}\n\n[用户请求]\n查一下`, [segment(head), segment(`\n\n${role}`, roleBlock), segment('\n\n[用户请求]\n查一下')]);
  expect(text).toContain('--turn turn-secret');
  expect(text).toContain('[用户请求]\n查一下');
  expect(text).not.toContain(role);
});

it('logs the size, write cycles and duration of each written prompt without its content', async () => {
  const driver = create({ systemPromptArgs: null });
  await driver.start();
  await typed(driver, '第一行\n第二行');
  const [data] = logs.find(([, message]) => message === '终端提示词已写入')!;
  expect(data).toMatchObject({ sessionId, adapter: 'claude-code', lines: expect.any(Number), bytes: expect.any(Number), writes: expect.any(Number), durationMs: expect.any(Number) });
  expect(data).not.toHaveProperty('systemPromptBlocks');
  expect(JSON.stringify(data)).not.toContain('第一行');
});

it('types the prompt exactly as before when the adapter cannot take a system prompt', async () => {
  const roleBlock = fixed('role', role);
  const prompt = `${head}\n\n${role}\n\n[用户请求]\n你是谁`;
  const segments = [segment(head), segment(`\n\n${role}`, roleBlock), segment('\n\n[用户请求]\n你是谁')];
  const unsupported = create({ systemPromptArgs: () => undefined, blocks: [roleBlock] });
  await unsupported.start();
  expect(spawns[0]).not.toContain('--append-system-prompt-file');
  const withSegments = await typed(unsupported, prompt, segments);
  const legacy = create({ systemPromptArgs: null });
  await legacy.start();
  // Each launch writes its own merged settings file; every other argument is the same.
  const withoutSettings = (args: string[]) => args.map((arg, index) => args[index - 1] === '--settings' ? '<settings>' : arg);
  expect(withoutSettings(spawns[1]!)).toEqual(withoutSettings(spawns[0]!));
  expect(await typed(legacy, prompt)).toBe(withSegments);
  expect(withSegments).toBe(`${buildDutydeckRoutingBlock(undefined, { CLAUDE_CONFIG_DIR: directory })}\n${buildSessionMarker(sessionId)}\n${prompt}`);
});

it('types the whole prompt when its segments do not reproduce it', async () => {
  const roleBlock = fixed('role', role);
  const driver = create({ blocks: [roleBlock] });
  await driver.start();
  const prompt = `${head}\n\n${role}\n\n[用户请求]\n你是谁`;
  const text = await typed(driver, prompt, [segment(head), segment(`\n\n${role}`, roleBlock), segment('\n\n[用户请求]\n别的')]);
  expect(text).toBe(`${buildSessionMarker(sessionId)}\n${prompt}`);
});

it('launches without a system prompt when the host source fails', async () => {
  const driver = create({});
  (driver as unknown as { systemPromptSource: () => Promise<never> }).systemPromptSource = async () => { throw new Error('source down'); };
  await driver.start();
  expect(spawns[0]).not.toContain('--append-system-prompt-file');
  const prompt = `${head}\n\n${role}`;
  expect(await typed(driver, prompt, [segment(head), segment(`\n\n${role}`, fixed('role', role))]))
    .toBe(`${buildDutydeckRoutingBlock(undefined, { CLAUDE_CONFIG_DIR: directory })}\n${buildSessionMarker(sessionId)}\n${prompt}`);
});

it('reports a launch that lacks blocks the current task adds only while its conversation is still empty', async () => {
  const roleBlock = fixed('role', role), preInjectBlock = fixed('pre_inject', preInject);
  const source = { blocks: [roleBlock] };
  const driver = create(source);
  await driver.start();
  expect(await driver.systemPromptOutdated()).toBe(false);
  // The task registered after launch contributes a block the process never received.
  source.blocks = [roleBlock, preInjectBlock];
  expect(await driver.systemPromptOutdated()).toBe(true);
  expect(logs.find(([, message]) => message === '启动时的系统提示缺少本轮固定说明，首轮提交前重新启动进程')?.[0])
    .toMatchObject({ sessionId, missing: [{ kind: 'pre_inject', chars: preInject.length }] });
  // Once any input reached the process, relaunching could drop it.
  await typed(driver, `${head}\n\n[用户请求]\n你是谁`);
  expect(await driver.systemPromptOutdated()).toBe(false);

  const fork = create({ blocks: [roleBlock, preInjectBlock], nativeForkSessionId: randomUUID() });
  await fork.start();
  (fork as unknown as { systemPromptSource: () => Promise<SessionPromptBlock[]> }).systemPromptSource = async () => [fixed('role', '[Dutydeck 角色]\n改了')];
  expect(await fork.systemPromptOutdated()).toBe(false);
  const unsupported = create({ systemPromptArgs: null, blocks: [roleBlock] });
  await unsupported.start();
  expect(await unsupported.systemPromptOutdated()).toBe(false);
});

it('asks for a continued-conversation system prompt on a fork launch', async () => {
  const calls: boolean[] = [];
  const driver = create({ blocks: [fixed('role', role)], nativeForkSessionId: randomUUID(),
    systemPromptArgs: continued => { calls.push(continued); return file => ['--append-system-prompt-file', file, '--system-prompt-snapshot', 'off']; } });
  await driver.start();
  expect(calls).toEqual([true]);
  expect(spawns[0]).toEqual(expect.arrayContaining(['--fork-session', '--append-system-prompt-file', '--system-prompt-snapshot', 'off']));
});

it('asks for a continued-conversation system prompt when resume respawns the CLI', async () => {
  vi.useRealTimers();
  const argvDump = join(directory, 'argv.jsonl');
  const wrapper = join(directory, 'wrapper.mjs');
  writeFileSync(wrapper, `
    import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(argvDump)}, JSON.stringify(process.argv.slice(2)) + '\\n');
    process.stdout.write('Claude Code v2.1.325 (mock)\\n❯ \\n');
    setInterval(() => {}, 1000);
  `, 'utf8');
  const calls: boolean[] = [];
  const driver = new PtyCliDriver({
    agent: { id: 'claude-code', name: 'fixture', command: process.execPath, args: [wrapper], protocol: 'pty-cli', cwd: directory,
      env: {}, permissionMode: 'full-trust', timeout: 600, capabilities: { pause: false, resume: true }, builtin: false },
    adapter: { ...createCliAdapter('claude-code'), prepareLaunch: undefined,
      systemPromptArgs: continued => { calls.push(continued); return file => ['--append-system-prompt-file', file]; } },
    backend: new PtyBackend(), sessionId, onEvent() {}, onExit() {}, systemPrompt: async () => [fixed('role', role)],
  });
  drivers.push(driver);
  const launches = () => existsSync(argvDump) ? readFileSync(argvDump, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]) : [];
  await driver.start();
  await vi.waitFor(() => expect(launches()).toHaveLength(1), { timeout: 30_000 });
  await driver.resume();
  await vi.waitFor(() => expect(launches()).toHaveLength(2), { timeout: 30_000 });
  expect(calls).toEqual([false, true]);
  const [first, second] = launches();
  expect(second).toEqual(expect.arrayContaining(['--resume', '--append-system-prompt-file']));
  expect(fileArg(second!)).not.toBe(fileArg(first!));
  expect(readFileSync(fileArg(second!), 'utf8')).toContain(role);
});

it('records the delivered blocks for an adopting driver and removes the files on cleanup', () => {
  const block = fixed('role', role);
  const launched = new ClaudeLaunchSettings(sessionId);
  const file = launched.writeSystemPrompt(role);
  launched.recordLaunch(['--append-system-prompt-file', file], directory, false, [{ kind: block.kind, digest: block.digest, chars: role.length }]);
  const adopting = new ClaudeLaunchSettings(sessionId);
  expect(adopting.launchGuardWiring()?.systemPrompt).toEqual([{ kind: 'role', digest: block.digest, chars: role.length }]);
  adopting.cleanup();
  expect(existsSync(file)).toBe(false);
});
