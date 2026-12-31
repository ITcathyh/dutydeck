import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCliAdapter } from '@dutydeck/cli-adapters';
import { claudeProjectDir } from '@dutydeck/cli-adapters/paths';
import * as pty from '@dutydeck/pty-driver';
import { createDutydeckPersistentBackend, createPtyCliProvider, PtyCliDriver } from '@dutydeck/pty-driver';
import { DutydeckRuntime } from '@dutydeck/runtime';
import { agentConfigSchema, isImportedSessionId } from '@dutydeck/shared';
import { TmuxBackend } from '@dutydeck/session-backends';
import { childProcessIdentity, createRepositories, observeProcess } from '@dutydeck/storage';
import { nativeResume } from '../compose/runtime.js';
import { defaultDriverProviders } from '../driver-providers.js';
import type { NativeProcess, ProcessSnapshot } from './processes.js';
import { NativeSessionImports } from './service.js';

const fixtures = {
  claude: fileURLToPath(new URL('../../../../packages/pty-driver/src/fixtures/claude-native-session.mjs', import.meta.url)),
  codex: fileURLToPath(new URL('./fake-codex.test-fixture.mjs', import.meta.url)),
};
const CLAUDE_ID = '11111111-1111-4111-8111-111111111111';
const CODEX_ID = '01900000-2222-7222-8222-222222222222';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const jsonl = (entries: unknown[]) => entries.map(entry => JSON.stringify(entry)).join('\n') + '\n';
const timings = { nativeDiscoveryRetryMs: 100, nativeObservationRetryMs: 100, quiescenceMs: 100, spinnerGuardMs: 100, terminalDrainMs: 300 };

let root: string, work: string, snapshot: ProcessSnapshot, stops: Array<() => Promise<void>>;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'dd-import-')));
  work = join(root, 'work'); mkdirSync(work);
  snapshot = { complete: true, processes: [] };
  stops = [];
  vi.stubEnv('HOME', root); vi.stubEnv('TMUX_TMPDIR', root); vi.stubEnv('TMUX', undefined);
});
/** 只关本用例临时目录里的 tmux，不碰宿主默认的。 */
function killTestTmux() {
  try { execFileSync('tmux', ['-S', join(root, `tmux-${process.getuid!()}`, 'default'), 'kill-server'], { stdio: 'ignore' }); } catch { /* 没有留下终端 */ }
}
const tmux = (...args: string[]) => execFileSync('tmux', ['-S', join(root, `tmux-${process.getuid!()}`, 'default'), ...args], { encoding: 'utf8' });
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  killTestTmux();
  vi.unstubAllEnvs(); vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const claudeRoot = () => join(root, '.claude'), codexRoot = () => join(root, '.codex');
function writeClaude(id = CLAUDE_ID, { cwd = work, text = '把登录页改成两栏', extra = {}, before = [] as unknown[], mtime = Date.now() } = {}) {
  const directory = claudeProjectDir(cwd, { CLAUDE_CONFIG_DIR: claudeRoot() }); mkdirSync(directory, { recursive: true });
  const path = join(directory, `${id}.jsonl`), base = { sessionId: id, cwd, isSidechain: false, entrypoint: 'cli', timestamp: new Date(mtime).toISOString(), ...extra };
  writeFileSync(path, jsonl([{ type: 'permission-mode', permissionMode: 'bypassPermissions', sessionId: id }, ...before,
    { ...base, type: 'user', uuid: `${id}-u`, message: { role: 'user', content: text } },
    { ...base, type: 'assistant', uuid: `${id}-a`, parentUuid: `${id}-u`, message: { id: `msg-${id}`, role: 'assistant', stop_reason: 'end_turn', usage: { input_tokens: 9000, output_tokens: 8000 }, content: [{ type: 'text', text: '原终端里的回答' }] } }]));
  utimesSync(path, new Date(mtime), new Date(mtime));
  return path;
}
function writeCodex(id = CODEX_ID, { cwd = work, source = 'cli' as unknown, text = '给接口补上分页', approval = 'never', mtime = Date.now() } = {}) {
  const directory = join(codexRoot(), 'sessions', '2026', '01', '02'); mkdirSync(directory, { recursive: true });
  const path = join(directory, `rollout-2026-01-02T03-04-05-${id}.jsonl`);
  writeFileSync(path, jsonl([{ type: 'session_meta', payload: { id, cwd, source, base_instructions: { text: 'x'.repeat(100_000) } } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] } },
    { type: 'turn_context', payload: { cwd, approval_policy: approval, sandbox_policy: { type: approval === 'never' ? 'danger-full-access' : 'workspace-write' } } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'old-turn' } },
    { type: 'event_msg', payload: { type: 'user_message', turn_id: 'old-turn', message: text } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'old-turn', last_agent_message: '原终端里的回答' } }]));
  utimesSync(path, new Date(mtime), new Date(mtime));
  return path;
}
const nativeProcess = (patch: Partial<NativeProcess>): NativeProcess => ({ pid: 4242, client: 'claude', args: ['claude'], cwd: work, transcripts: [], dutydeck: false, ...patch });

const agents = () => (['claude-code', 'codex'] as const).map(id => agentConfigSchema.parse({ id, name: id === 'codex' ? 'Codex' : 'Claude Code', command: process.execPath, args: [], cwd: root,
  env: { CLAUDE_CONFIG_DIR: claudeRoot(), CODEX_HOME: codexRoot(), FIXTURE_ROLLOUT: join(codexRoot(), 'sessions', '2026', '01', '02', `rollout-2026-01-02T03-04-05-${CODEX_ID}.jsonl`) },
  permissionMode: 'ask', timeout: 30, protocol: 'pty-cli', capabilities: { resume: true } }));

/** 真实 runtime、账本、驱动和 tmux；只有 CLI 是假的，启动参数由真实适配器生成。 */
async function open() {
  const repos = createRepositories(join(root, 'state.db'), { newDatabaseAuthority: 'ledger_v1' });
  const runtime: DutydeckRuntime = new DutydeckRuntime(repos, { providers: defaultDriverProviders(createPtyCliProvider({ herdrBackend: () => { throw new Error('unused'); }, claudeResumeSource: () => undefined })), cleanupIntervalMs: 0, driverIdleTimeoutMs: 0, workspaceRoot: join(root, 'workspaces'),
    probe: () => ({ available: true, protocol: 'pty-cli', resume: true }),
    ptyDriverFactory: (agent, _protocol, onEvent, onExit, sessionId) => {
      const client = agent.id === 'codex' ? 'codex' as const : 'claude' as const, real = createCliAdapter(agent.id);
      return new PtyCliDriver({ agent, sessionId, onEvent, onExit, timings, processProbe: { identify: childProcessIdentity, observe: observeProcess },
        adapter: { ...real, prepareInput: undefined, prepareLaunch: undefined, systemPromptArgs: undefined, buildArgs: context => [fixtures[client], ...real.buildArgs(context)],
          writeInput: async (backend, prompt) => { await backend.write(JSON.stringify({ prompt }) + '\r'); } },
        backend: createDutydeckPersistentBackend(sessionId), ...nativeResume(repos, native, sessionId) });
    } });
  const native: NativeSessionImports = new NativeSessionImports({ repos, env: process.env, start: (input, id) => runtime.startImportedSession(input, id), rename: (id, name) => runtime.setSessionName(id, name), scan: async () => snapshot });
  let closed = false;
  const close = async () => { if (closed) return; closed = true; await runtime.shutdown(); repos.close(); };
  stops.push(close);
  await runtime.initialize(agents());
  return { repos, runtime, native, close };
}
const launches = (client: 'claude' | 'codex'): Array<{ args: string[] }> => {
  const path = join(client === 'claude' ? claudeRoot() : codexRoot(), 'launches.jsonl');
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
};
const waitForLaunchCount = (client: 'claude' | 'codex', count: number) =>
  expect.poll(() => launches(client).length).toBe(count);

describe('列出本机终端会话', () => {
  it('给出 Agent、目录、时间和截断的首句，跳过 Dutydeck 自己的、非交互的和损坏的文件', async () => {
    const { native, runtime } = await open();
    writeClaude(CLAUDE_ID, { text: `  第一行\n${'长'.repeat(300)}`, mtime: 5_000_000 });
    writeCodex(CODEX_ID, { mtime: 6_000_000 });
    writeClaude(uuid(1), { extra: { entrypoint: 'sdk-cli' } });
    writeClaude(uuid(2), { text: '<dutydeck_session_id>ses_00000000-0000-4000-8000-00000000abcd</dutydeck_session_id>\n做点事' });
    writeClaude(uuid(3), { extra: { isSidechain: true } });
    writeCodex(uuid(4), { source: 'exec' }); writeCodex(uuid(5), { source: { subagent: 'review' } });
    const project = claudeProjectDir(work, { CLAUDE_CONFIG_DIR: claudeRoot() });
    writeFileSync(join(project, `${uuid(6)}.jsonl`), '{"type":"user","mess'); writeFileSync(join(project, `${uuid(7)}.jsonl`), '');
    writeFileSync(join(codexRoot(), 'sessions', '2026', '01', '02', `rollout-2026-01-02T03-04-06-${uuid(8)}.jsonl`), 'not json\n');
    const list = await native.list();
    expect(list).toMatchObject({ skipped: 3, hasMore: false, supported: true });
    expect(list.sessions).toEqual([
      { client: 'codex', nativeSessionId: CODEX_ID, agents: [{ id: 'codex', name: 'Codex' }], cwd: work, directoryExists: true, lastActivityAt: new Date(6_000_000).toISOString(), title: '给接口补上分页', terminal: 'exited' },
      { client: 'claude', nativeSessionId: CLAUDE_ID, agents: [{ id: 'claude-code', name: 'Claude Code' }], cwd: work, directoryExists: true, lastActivityAt: new Date(5_000_000).toISOString(), title: `第一行 ${'长'.repeat(116)}…`, terminal: 'exited' },
    ]);
    expect((await native.list(1)).hasMore).toBe(true);
    const own = await runtime.start({ agentId: 'claude-code', cwd: work });
    writeClaude(own.id.slice(4));
    expect((await native.list()).sessions.map(item => item.nativeSessionId)).toEqual([CODEX_ID, CLAUDE_ID]);
  }, 20_000);

  it('大文件只读开头；列出和导入都不改写原文件', async () => {
    const { native } = await open();
    const path = writeClaude(), line = JSON.stringify({ type: 'assistant', sessionId: CLAUDE_ID, cwd: work, message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(1_000_000) }] } }) + '\n';
    for (let index = 0; index < 60; index++) appendFileSync(path, line);
    const before = statSync(path), used = process.memoryUsage().arrayBuffers;
    expect((await native.list()).sessions).toMatchObject([{ nativeSessionId: CLAUDE_ID, title: '把登录页改成两栏' }]);
    expect(process.memoryUsage().arrayBuffers - used).toBeLessThan(20 * 1024 * 1024);
    const { session } = await native.import({ nativeSessionId: CLAUDE_ID });
    expect((await native.history(session.id)).complete).toBe(false);
    expect(statSync(path)).toMatchObject({ size: before.size, mtimeMs: before.mtimeMs, ino: before.ino });
  }, 20_000);
});

describe('导入', () => {
  it('不启动 Agent；重复和并发导入得到同一个会话，归档后才会新建', async () => {
    const { native, runtime } = await open(); writeClaude();
    const results = await Promise.all([1, 2, 3].map(() => native.import({ nativeSessionId: CLAUDE_ID })));
    const id = results[0]!.session.id;
    expect(isImportedSessionId(id)).toBe(true);
    expect(results.map(result => [result.session.id, result.created])).toEqual([[id, true], [id, false], [id, false]]);
    expect(results[0]!.session).toMatchObject({ state: 'idle', cwd: work, permissionMode: 'ask', agentId: 'claude-code', name: '把登录页改成两栏' });
    expect(await runtime.listSessions()).toHaveLength(1);
    expect(launches('claude')).toEqual([]);
    expect((await native.list()).sessions).toMatchObject([{ nativeSessionId: CLAUDE_ID, importedSessionId: id }]);
    await runtime.archive(id);
    expect((await native.list()).sessions[0]).not.toHaveProperty('importedSessionId');
    const again = await native.import({ nativeSessionId: CLAUDE_ID });
    expect(again.created).toBe(true); expect(again.session.id).not.toBe(id);
  }, 20_000);

  it('原进程还在用这个会话时拒绝，不结束它；判断不了时要求明确确认', async () => {
    const { native, runtime } = await open(); writeClaude(); writeCodex();
    // Claude 自己登记的进程编号和启动时间对得上本机进程。
    const stat = readFileSync(`/proc/${process.pid}/stat`, 'utf8'), procStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    const record = join(claudeRoot(), 'sessions', `${process.pid}.json`); mkdirSync(join(claudeRoot(), 'sessions'));
    const kill = vi.spyOn(process, 'kill');
    writeFileSync(record, JSON.stringify({ pid: process.pid, procStart, sessionId: CLAUDE_ID, cwd: work }));
    await expect(native.import({ nativeSessionId: CLAUDE_ID, confirmExited: true })).rejects.toMatchObject({ code: 'NATIVE_SESSION_RUNNING', statusCode: 409 });
    snapshot.processes = [nativeProcess({ client: 'codex', args: ['codex'], cwd: '/elsewhere', transcripts: [`/x/rollout-2026-01-02T03-04-05-${CODEX_ID}.jsonl`] })];
    await expect(native.import({ nativeSessionId: CODEX_ID, confirmExited: true })).rejects.toMatchObject({ code: 'NATIVE_SESSION_RUNNING' });
    expect((await native.list()).sessions.map(item => item.terminal)).toEqual(['running', 'running']);
    expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);

    // 启动时间对不上（编号被复用）等于原进程已退出；登记来自别的机器则判断不了。
    writeFileSync(record, JSON.stringify({ pid: process.pid, procStart: '1', sessionId: CLAUDE_ID, cwd: work }));
    snapshot.processes = [nativeProcess({ client: 'codex', args: ['codex', 'app-server'], transcripts: [`/x/rollout-2026-01-02T03-04-05-${CODEX_ID}.jsonl`] })];
    expect((await native.list()).sessions.map(item => [item.client, item.terminal]).sort()).toEqual([['claude', 'exited'], ['codex', 'unknown']]);
    writeFileSync(record, JSON.stringify({ pid: process.pid, procStart, pidDomain: 'linux:another-machine:pid:[1]', sessionId: CLAUDE_ID, cwd: work }));
    for (const nativeSessionId of [CLAUDE_ID, CODEX_ID]) await expect(native.import({ nativeSessionId })).rejects.toMatchObject({ code: 'NATIVE_SESSION_UNVERIFIED' });
    expect(await runtime.listSessions()).toEqual([]);
    expect((await native.import({ nativeSessionId: CODEX_ID, confirmExited: true })).created).toBe(true);
  }, 20_000);

  it.each([
    ['看不全本机进程', () => { snapshot.complete = false; }, 'unknown'],
    ['同目录有对不上会话的 Claude 进程', () => { snapshot.processes = [nativeProcess({})]; }, 'unknown'],
    ['读不到目录的 Claude 进程', () => { snapshot.processes = [nativeProcess({ cwd: undefined })]; }, 'unknown'],
    ['命令行里写着这个会话', () => { snapshot.processes = [nativeProcess({ cwd: '/elsewhere', args: ['claude', '--resume', CLAUDE_ID] })]; }, 'running'],
    ['别的目录里的 Claude 进程', () => { snapshot.processes = [nativeProcess({ cwd: '/elsewhere' })]; }, 'exited'],
    ['Dutydeck 自己的 Claude 进程', () => { snapshot.processes = [nativeProcess({ dutydeck: true })]; }, 'exited'],
    ['同目录的 Codex 进程', () => { snapshot.processes = [nativeProcess({ client: 'codex' })]; }, 'exited'],
  ] as const)('%s', async (_name, arrange, state) => {
    const { native } = await open(); writeClaude(); arrange();
    expect((await native.list()).sessions[0]?.terminal).toBe(state);
  });

  it('目录不存在、非终端会话、Dutydeck 自己的会话和未知编号都拒绝，不留下会话', async () => {
    const { native, runtime } = await open();
    const gone = join(root, 'gone'); mkdirSync(gone); writeClaude(uuid(1), { cwd: gone }); rmSync(gone, { recursive: true });
    writeCodex(uuid(2), { source: 'exec' });
    writeCodex(uuid(3), { text: '<dutydeck_session_id>ses_00000000-0000-4000-8000-00000000abcd</dutydeck_session_id>\n做点事' });
    expect((await native.list()).sessions).toMatchObject([{ nativeSessionId: uuid(1), directoryExists: false }]);
    for (const [nativeSessionId, code] of [[uuid(1), 'NATIVE_SESSION_DIRECTORY_MISSING'], [uuid(2), 'NATIVE_SESSION_UNSUPPORTED'], [uuid(3), 'NATIVE_SESSION_MANAGED'],
      [uuid(9), 'NATIVE_SESSION_NOT_FOUND'], ['../../etc/passwd', 'INVALID_NATIVE_SESSION']] as const) {
      await expect(native.import({ nativeSessionId })).rejects.toMatchObject({ code });
    }
    writeClaude();
    await expect(native.import({ nativeSessionId: CLAUDE_ID, agentId: 'codex' })).rejects.toMatchObject({ code: 'NATIVE_SESSION_NOT_FOUND' });
    expect(await runtime.listSessions()).toEqual([]);
  });

  it('用首句给会话命名，过长时截断；再次导入不覆盖用户改过的名字', async () => {
    const { native, runtime } = await open(); writeClaude(CLAUDE_ID, { text: '😀'.repeat(100) });
    const { session } = await native.import({ nativeSessionId: CLAUDE_ID });
    expect(session.name).toBe(`${'😀'.repeat(39)}…`);
    await runtime.setSessionName(session.id, '我改的名字');
    expect(await native.import({ nativeSessionId: CLAUDE_ID })).toMatchObject({ created: false });
    expect((await runtime.listSessions())[0]!.name).toBe('我改的名字');
  });

  it('导入前的对话只作只读历史返回', async () => {
    const { native, runtime } = await open(); const path = writeClaude(); writeCodex();
    const { session } = await native.import({ nativeSessionId: CLAUDE_ID }), codex = await native.import({ nativeSessionId: CODEX_ID });
    appendFileSync(path, jsonl([{ type: 'user', sessionId: CLAUDE_ID, cwd: work, message: { role: 'user', content: '导入之后写入的' } }]));
    expect(await native.history(session.id)).toEqual({ client: 'claude', complete: true, messages: [{ role: 'user', text: '把登录页改成两栏' }, { role: 'assistant', text: '原终端里的回答' }] });
    expect((await native.history(codex.session.id)).messages).toEqual([{ role: 'user', text: '给接口补上分页' }, { role: 'assistant', text: '原终端里的回答' }]);
    expect((await runtime.getEvents(session.id)).filter(event => event.type !== 'status')).toEqual([]);
    await expect(native.history('ses_00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({ code: 'NATIVE_SESSION_NOT_IMPORTED' });
  });

  it.each([
    { client: 'claude' as const, id: CLAUDE_ID, write: writeClaude },
    { client: 'codex' as const, id: CODEX_ID, write: writeCodex },
  ])('$client：原记录换成别的会话后不展示它的内容，换回来照常展示', async ({ client, id, write }) => {
    const { native } = await open(); const path = write();
    const { session } = await native.import({ nativeSessionId: id });
    const original = readFileSync(path), other = write(uuid(9), { text: '别的会话里的话'.repeat(20) });
    renameSync(other, path);
    expect(await native.history(session.id)).toEqual({ client, messages: [], complete: false, mismatch: true });
    // 中间目录被换成指向别处的符号链接，也按打开的文件本身核对。
    const directory = dirname(path), elsewhere = `${directory}-elsewhere`;
    renameSync(directory, elsewhere); symlinkSync(elsewhere, directory);
    expect(await native.history(session.id)).toMatchObject({ messages: [], mismatch: true });
    writeFileSync(path, original);
    expect((await native.history(session.id)).messages).toHaveLength(2);
  });

  it('Claude 记录里夹着别的会话的消息时略过它们并标明', async () => {
    const said = (sessionId: string | undefined, role: 'user' | 'assistant', text: string) => ({ type: role, ...(sessionId ? { sessionId } : {}), cwd: work, entrypoint: 'cli', message: { role, content: [{ type: 'text', text }] } });
    const { native } = await open(); const path = writeClaude();
    appendFileSync(path, jsonl([said(uuid(9), 'user', '别的会话里的话'), said(uuid(9), 'assistant', '别的会话里的回答'), said(undefined, 'user', '没有编号的话'), said(CLAUDE_ID, 'assistant', '接着做')]));
    const { session } = await native.import({ nativeSessionId: CLAUDE_ID });
    const history = await native.history(session.id);
    expect(history.messages.map(message => message.text)).toEqual(['把登录页改成两栏', '原终端里的回答', '没有编号的话', '接着做']);
    expect(history.mixed).toBe(true);
  });

  it('discovers the newest underscored generation even with a recently touched old rollout', async () => {
    const { native } = await open();
    const path = writeCodex(CODEX_ID, { text: 'new generation' });
    renameSync(path, path.replace('03-04-05', '03-04-06').replace('.jsonl', `_${uuid(6)}.jsonl`));
    expect((await native.list()).sessions[0]?.nativeSessionId).toBe(CODEX_ID);
    writeCodex(CODEX_ID, { mtime: Date.now() + 1000 });
    const { session } = await native.import({ nativeSessionId: CODEX_ID });
    expect((await native.history(session.id)).messages[0]?.text).toBe('new generation');
  });

  it('keeps the first discovered rollout when the bounded generation lookup misses', async () => {
    const { native } = await open();
    const path = writeCodex();
    writeFileSync(path.replace('03-04-05', '03-04-06'), readFileSync(path));
    vi.spyOn(pty, 'findRolloutBySessionId').mockReturnValue(undefined);
    expect((await native.list()).sessions.map(item => item.nativeSessionId)).toEqual([CODEX_ID]);
  });

  it('filters Claude notices and session markers but keeps HTML with dashed attributes', async () => {
    const { native } = await open();
    const html = '<div data-type="example">hello</div>';
    const path = writeClaude(CLAUDE_ID, { text: html });
    appendFileSync(path, jsonl(['<task-notification>done', '<dutydeck_session_id>ses_00000000-0000-4000-8000-00000000abcd</dutydeck_session_id>']
      .map(content => ({ type: 'user', sessionId: CLAUDE_ID, message: { role: 'user', content } }))));
    const { session } = await native.import({ nativeSessionId: CLAUDE_ID });
    expect((await native.history(session.id)).messages.map(item => item.text)).toEqual([html, '原终端里的回答']);
  });

  it('imports a Codex user event without a title when its only input starts with a custom tag', async () => {
    const { native } = await open();
    writeCodex(CODEX_ID, { text: '<user-card>示例</user-card> 改成两列' });
    const systemOnly = writeCodex(uuid(9));
    writeFileSync(systemOnly, readFileSync(systemOnly, 'utf8').split('\n').slice(0, 3).join('\n') + '\n');
    const { sessions } = await native.list();
    expect(sessions.map(item => item.nativeSessionId)).toEqual([CODEX_ID]);
    expect(sessions[0]?.title).toBeUndefined();
    expect((await native.import({ nativeSessionId: CODEX_ID })).created).toBe(true);
  });

  it('filters Codex system tags from history', async () => {
    const { native } = await open();
    const path = writeCodex();
    appendFileSync(path, jsonl(['<guardian_context_omission>', '<user_action>', '<skill>', '<instructions>', '<permissions instructions>']
      .map(message => ({ type: 'event_msg', payload: { type: 'user_message', message } }))));
    const { session } = await native.import({ nativeSessionId: CODEX_ID });
    expect((await native.history(session.id)).messages).toHaveLength(2);
  });

  it('shows a long answer from two sources once', async () => {
    const { native } = await open();
    const path = writeCodex();
    const text = '答'.repeat(4100);
    appendFileSync(path, jsonl([
      { type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text }] } },
      { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: text } }
    ]));
    const { session } = await native.import({ nativeSessionId: CODEX_ID });
    const history = await native.history(session.id);
    expect(history.messages.slice(2).map(item => item.text)).toEqual([text.slice(0, 4000)]);
    expect(history.complete).toBe(false);
  });

  it('keeps user HTML and identical answers and questions in distinct turns', async () => {
    const { native } = await open();
    const path = writeCodex(CODEX_ID, { text: '<div>example</div>' });
    const messages = readFileSync(path, 'utf8').trim().split('\n').slice(-3);
    appendFileSync(path, messages.join('\n').replaceAll('old-turn', 'new-turn') + '\n');
    const { session } = await native.import({ nativeSessionId: CODEX_ID });
    const turn = ['<div>example</div>', '原终端里的回答'];
    expect((await native.history(session.id)).messages.map(item => item.text)).toEqual([...turn, ...turn]);
  });

  it('keeps the verified tail of a long single-session rollout', async () => {
    const { native } = await open();
    const path = writeCodex();
    appendFileSync(path, jsonl([{ type: 'tool', output: 'x'.repeat(540000) },
      { type: 'event_msg', payload: { type: 'user_message', message: 'still here' } }]));
    const { session } = await native.import({ nativeSessionId: CODEX_ID });
    expect(await native.history(session.id)).toMatchObject({ messages: [{ text: 'still here' }], complete: false });
  });

  it('excludes messages before a verified boundary when the history window starts in a foreign session', async () => {
    const { native } = await open();
    const path = writeCodex();
    appendFileSync(path, jsonl([{ type: 'session_meta', payload: { id: uuid(8) } }, { type: 'tool', output: 'x'.repeat(540000) },
      { type: 'event_msg', payload: { type: 'user_message', message: 'foreign' } },
      { type: 'session_meta', payload: { id: CODEX_ID } }, { type: 'event_msg', payload: { type: 'user_message', message: 'own' } }]));
    const { session } = await native.import({ nativeSessionId: CODEX_ID });
    expect(await native.history(session.id)).toMatchObject({ messages: [{ text: 'own' }], complete: false, mixed: true });
  });

  it('Codex 记录中途换成别的会话后略过那一段；开头带着上级会话说明的分叉照常展示', async () => {
    const meta = (id: string) => ({ type: 'session_meta', payload: { id, cwd: work, source: 'cli' } });
    const said = (text: string) => ({ type: 'event_msg', payload: { type: 'user_message', message: text } });
    const records = (path: string) => readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const { native } = await open(); const forked = writeCodex(), mixed = writeCodex(uuid(7));
    const [forkedHead, ...inherited] = records(forked);
    writeFileSync(forked, jsonl([forkedHead, meta(uuid(8)), ...inherited, meta(uuid(8)), said('分叉前的话')]));
    writeFileSync(mixed, jsonl([...records(mixed), meta(uuid(9)), said('别的会话里的话'), meta(uuid(7)), said('接着做')]));
    const read = async (nativeSessionId: string) => {
      const history = await native.history((await native.import({ nativeSessionId })).session.id);
      return [history.messages.map(message => message.text), history.mixed];
    };
    expect(await read(CODEX_ID)).toEqual([['给接口补上分页', '原终端里的回答', '分叉前的话'], undefined]);
    expect(await read(uuid(7))).toEqual([['给接口补上分页', '原终端里的回答', '接着做'], true]);
  });
});

describe.skipIf(process.platform !== 'linux')('续接', () => {
  it.each([
    { client: 'claude' as const, id: CLAUDE_ID, write: () => writeClaude(), pinned: ['--permission-mode', 'default'] },
    { client: 'codex' as const, id: CODEX_ID, write: () => writeCodex(), pinned: ['-c', 'approval_policy="on-request"', '-c', 'sandbox_mode="workspace-write"'] },
  ])('$client：重启前后都接着同一个原生会话，历史不算进新一轮', async ({ client, id, write, pinned }) => {
    const path = write();
    const first = await open();
    const { session } = await first.native.import({ nativeSessionId: id });
    await first.close();
    // 导入后还没发消息就重启，也要能续接。
    const second = await open();
    expect(launches(client)).toEqual([]);
    const task = await second.runtime.send(session.id, '继续做下一步');
    expect(task.status).toBe('completed');
    const texts = async (handle: typeof second) => (await handle.runtime.getEvents(session.id)).filter(event => event.type === 'text' && (event.data as any).role !== 'user').map(event => (event.data as any).text);
    expect(await texts(second)).toEqual(['ANSWER:继续做下一步']);
    expect((await second.runtime.getEvents(session.id)).filter(event => event.type === 'completed')).toHaveLength(1);
    expect(JSON.stringify((await second.runtime.getEvents(session.id)).filter(event => (event.data as any)?.state === 'turn_usage'))).not.toContain('9000');
    // 第一条 Dutydeck 消息带会话指纹，之后不再重复。
    expect(readFileSync(path, 'utf8').split(session.id).length - 1).toBe(1);
    // 终端进程结束后冷启动，仍续接同一个原生会话。
    await second.runtime.restart(session.id, { kind: 'installation_owner', id: 'installation_owner' });
    expect((await second.runtime.send(session.id, '再来一步')).status).toBe('completed');
    await second.close();
    // 机器重启：服务关闭时留下的终端也没了，只能按绑定冷启动。
    killTestTmux();
    const third = await open();
    expect((await third.runtime.send(session.id, '最后一步')).status).toBe('completed');
    expect(await texts(third)).toEqual(['ANSWER:继续做下一步', 'ANSWER:再来一步', 'ANSWER:最后一步']);
    expect(readFileSync(path, 'utf8').split(session.id).length - 1).toBe(1);
    expect(launches(client).length).toBeGreaterThanOrEqual(2);
    for (const { args } of launches(client)) {
      expect(client === 'claude' ? args.slice(0, 2) : [args.find(arg => arg === 'resume'), args.at(-1)]).toEqual(client === 'claude' ? ['--resume', id] : ['resume', id]);
      expect(args.join('\0')).toContain(pinned.join('\0'));
      expect(args.filter(arg => arg.startsWith('--dangerously'))).toEqual([]);
    }
    expect((await third.native.list()).sessions).toMatchObject([{ nativeSessionId: id, importedSessionId: session.id }]);
  }, 60_000);

  it('导入后用户又回到原终端：发消息时拒绝启动，退出后重发成功', async () => {
    writeClaude();
    const { native, runtime } = await open();
    const { session } = await native.import({ nativeSessionId: CLAUDE_ID });
    snapshot.processes = [nativeProcess({ args: ['claude', '--resume', CLAUDE_ID] })];
    const refused = await runtime.send(session.id, '第一次');
    expect(refused.status).toBe('failed');
    expect(launches('claude')).toEqual([]);
    expect(JSON.stringify(await runtime.getEvents(session.id))).toContain('请先在原终端退出它');
    snapshot.processes = [nativeProcess({})];
    expect((await runtime.send(session.id, '第二次')).status).toBe('failed');
    expect((await native.import({ nativeSessionId: CLAUDE_ID, confirmExited: true })).created).toBe(false);
    expect((await runtime.send(session.id, '第三次')).status).toBe('completed');
    await waitForLaunchCount('claude', 1);
  }, 40_000);

  it.each([
    { client: 'claude' as const, id: CLAUDE_ID, write: () => writeClaude() },
    { client: 'codex' as const, id: CODEX_ID, write: () => writeCodex() },
  ])('$client：导入后用户又回到原终端，恢复会话同样拒绝，退出后能恢复并继续', async ({ client, id, write }) => {
    write();
    const { native, runtime } = await open();
    const { session } = await native.import({ nativeSessionId: id });
    snapshot.processes = [nativeProcess({ client, args: [client, 'resume', id] })];
    await expect(runtime.resume(session.id)).rejects.toMatchObject({ code: 'NATIVE_SESSION_RUNNING' });
    expect(launches(client)).toEqual([]);
    snapshot.processes = [];
    await runtime.resume(session.id);
    await waitForLaunchCount(client, 1);
    // 已有自己的终端在跑时，恢复是接回它，不看原终端的状态，也不另起客户端。
    snapshot.processes = [nativeProcess({ client, args: [client, 'resume', id] })];
    await runtime.resume(session.id);
    expect(launches(client)).toHaveLength(1);
    expect((await runtime.send(session.id, '继续')).status).toBe('completed');
    expect(launches(client)).toHaveLength(1);
  }, 40_000);

  it('恢复被拒之后直接发消息：原终端还开着时仍拒绝，退出后照常执行', async () => {
    writeClaude();
    const { native, runtime } = await open();
    const { session } = await native.import({ nativeSessionId: CLAUDE_ID });
    snapshot.processes = [nativeProcess({ args: ['claude', '--resume', CLAUDE_ID] })];
    await expect(runtime.resume(session.id)).rejects.toMatchObject({ code: 'NATIVE_SESSION_RUNNING' });
    expect((await runtime.send(session.id, '第一次')).status).toBe('failed');
    expect(launches('claude')).toEqual([]);
    snapshot.processes = [];
    expect((await runtime.send(session.id, '第二次')).status).toBe('completed');
    await waitForLaunchCount('claude', 1);
  }, 40_000);

  it('自己的终端已经退出、原终端又打开时恢复被拒，会话状态不变，退出后能恢复并继续', async () => {
    writeClaude();
    const { native, runtime } = await open();
    const { session } = await native.import({ nativeSessionId: CLAUDE_ID });
    expect((await runtime.send(session.id, '第一次')).status).toBe('completed');
    killTestTmux();
    await expect.poll(async () => (await runtime.getSession(session.id))?.state, { timeout: 5_000 }).not.toBe('running');
    const before = (await runtime.getSession(session.id))!.state;
    snapshot.processes = [nativeProcess({ args: ['claude', '--resume', CLAUDE_ID] })];
    await expect(runtime.resume(session.id)).rejects.toMatchObject({ code: 'NATIVE_SESSION_RUNNING' });
    expect((await runtime.getSession(session.id))!.state).toBe(before);
    await waitForLaunchCount('claude', 1);
    snapshot.processes = [];
    await runtime.resume(session.id);
    await waitForLaunchCount('claude', 2);
    expect((await runtime.send(session.id, '第二次')).status).toBe('completed');
  }, 40_000);

  it('在终端里切换过会话之后，按实际要续接的那个会话核对原终端', async () => {
    const other = uuid(9);
    writeClaude(); writeClaude(other, { text: '另一个会话' });
    const { native, repos, runtime, close } = await open();
    const { session } = await native.import({ nativeSessionId: CLAUDE_ID });
    expect((await runtime.send(session.id, '第一次')).status).toBe('completed');
    tmux('send-keys', '-t', tmux('list-panes', '-a', '-F', '#{pane_id}').trim(), `/resume ${other}`, 'Enter');
    await expect.poll(() => repos.insight.listSources(session.id).at(-1)?.nativeSessionId, { timeout: 10_000 }).toBe(other);
    // 自己的终端还在时直接接回，不受别处进程影响。
    snapshot.processes = [nativeProcess({ args: ['claude', '--resume', other] })];
    await runtime.resume(session.id);
    await waitForLaunchCount('claude', 1);
    killTestTmux();
    await expect.poll(async () => (await runtime.getSession(session.id))?.state, { timeout: 5_000 }).not.toBe('running');
    await expect(runtime.resume(session.id)).rejects.toMatchObject({ code: 'NATIVE_SESSION_RUNNING' });
    await waitForLaunchCount('claude', 1);
    // 只有导入时的那个会话被占用时，不影响续接切换后的会话。
    snapshot.processes = [nativeProcess({ args: ['claude', '--resume', CLAUDE_ID] })];
    await runtime.resume(session.id);
    await waitForLaunchCount('claude', 2);
    expect(launches('claude').at(-1)!.args).toEqual(expect.arrayContaining(['--resume', other]));
    expect((await runtime.send(session.id, '再继续')).status).toBe('completed');
    // 服务重启后重新连接也按切换后的会话核对。
    await close(); killTestTmux();
    const second = await open();
    snapshot.processes = [nativeProcess({ args: ['claude', '--resume', other] })];
    expect((await second.runtime.send(session.id, '重启后继续')).status).toBe('failed');
    await waitForLaunchCount('claude', 2);
  }, 60_000);

  it('原会话文件没了就拒绝，不改起空白会话', async () => {
    const path = writeClaude(), { native, runtime } = await open();
    const { session } = await native.import({ nativeSessionId: CLAUDE_ID });
    rmSync(path);
    await expect(runtime.resume(session.id)).rejects.toMatchObject({ code: 'NATIVE_SESSION_MISSING' });
    expect((await runtime.send(session.id, '继续')).status).toBe('failed');
    expect(launches('claude')).toEqual([]);
  }, 20_000);
});

describe.skipIf(process.platform !== 'linux')('恢复时看不清终端还在不在', () => {
  const blur = () => vi.spyOn(TmuxBackend, 'probeSession').mockResolvedValue('unknown');
  const terminals = () => tmux('list-panes', '-a', '-F', '#{pane_id} #{pane_pid}');
  /** 留下一个账本里没有记录、但其实还开着的终端。 */
  const leaveTerminal = async (id: string) => {
    const backend = createDutydeckPersistentBackend(id);
    await backend.spawn(process.execPath, [fixtures.claude, '--resume', CLAUDE_ID], { cwd: work, cols: 120, rows: 30, env: { ...process.env, CLAUDE_CONFIG_DIR: claudeRoot() } as Record<string, string> });
    await waitForLaunchCount('claude', 1);
    await backend.persistent!.detach();
    return terminals();
  };
  const imported = async () => {
    writeClaude();
    const opened = await open();
    return { ...opened, id: (await opened.native.import({ nativeSessionId: CLAUDE_ID })).session.id };
  };

  it('每次都返回最初的探测错误，不动可能还在的终端；看清后再次恢复直接接回', async () => {
    const { runtime, id } = await imported();
    const pane = await leaveTerminal(id);
    const probe = blur();
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(runtime.resume(id)).rejects.toThrow('Cannot determine whether persistent tmux session');
      expect(await runtime.getSession(id)).toMatchObject({ state: 'failed', error: expect.stringContaining('Cannot determine') });
    }
    // 同时点两次也只核对一次，另一次不会另起终端。
    expect((await Promise.allSettled([runtime.resume(id), runtime.resume(id)])).map(result => result.status)).toEqual(['rejected', 'rejected']);
    await runtime.cleanupIdleDrivers(Date.now() + 24 * 60 * 60_000);
    expect(terminals()).toBe(pane);
    probe.mockRestore();
    // 恢复成功后不再带着上次的失败原因，否则工作台一直把它列为待恢复。
    expect((await runtime.resume(id)).error ?? undefined).toBeUndefined();
    const resumed = (await runtime.getSession(id))!;
    expect([resumed.state, resumed.error ?? undefined]).toEqual(['idle', undefined]);
    expect((await runtime.send(id, '第一次')).status).toBe('completed');
    await waitForLaunchCount('claude', 1);
    expect(terminals()).toBe(pane);
  }, 60_000);

  it('服务重启也不动可能还在的终端', async () => {
    const { runtime, id, close } = await imported();
    const pane = await leaveTerminal(id);
    const probe = blur();
    await expect(runtime.resume(id)).rejects.toThrow('Cannot determine');
    await close();
    probe.mockRestore();
    expect(terminals()).toBe(pane);
    await open();
    expect(terminals()).toBe(pane);
    await waitForLaunchCount('claude', 1);
  }, 60_000);

  it('之后确认终端已经没了：原终端还开着时照常拒绝，退出后拉起新的', async () => {
    const { runtime, id } = await imported();
    const probe = blur();
    await expect(runtime.resume(id)).rejects.toThrow('Cannot determine');
    probe.mockRestore();
    snapshot.processes = [nativeProcess({ args: ['claude', '--resume', CLAUDE_ID] })];
    await expect(runtime.resume(id)).rejects.toMatchObject({ code: 'NATIVE_SESSION_RUNNING' });
    expect(launches('claude')).toEqual([]);
    snapshot.processes = [];
    await runtime.resume(id);
    await waitForLaunchCount('claude', 1);
    expect((await runtime.send(id, '第一次')).status).toBe('completed');
  }, 60_000);
});
