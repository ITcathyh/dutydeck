import { defaultDriverProviders } from '../driver-providers.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DutydeckRuntime } from '@dutydeck/runtime';
import { createRepositories } from '@dutydeck/storage';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { RelayCapabilityRegistry } from '@dutydeck/relay';
import { createCliAdapter } from '@dutydeck/cli-adapters';
import type { AgentConfig, AgentDriver, DriverPermissionDecision, PermissionRequestData, Session } from '@dutydeck/shared';
import { buildApp } from '../app.js';
import { lazyBundleForTest } from '../../../../tests/support/bundle-for-test.js';
import { HookPermissionRequests, claudePermissionFacts, claudeToolKind, permissionHookDeadlineMs, runPermissionHook } from './permission-hook.js';

const env = { dutydeck_relay_url: 'http://127.0.0.1/api/relay', dutydeck_relay_token: 'fixture-token' };
const payload = { hook_event_name: 'PermissionRequest', session_id: 'native', cwd: '/repo', permission_mode: 'default',
  tool_name: 'Bash', tool_input: { command: 'pnpm test', description: 'Run the unit tests', timeout: 10000 } };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); vi.useRealTimers(); });
const bundledCli = lazyBundleForTest('permission-hook', fileURLToPath(new URL('../cli.ts', import.meta.url)));
afterAll(() => bundledCli.cleanup());

const session = (patch: Partial<Session> = {}): Session => ({
  id: 'ses_hook', agentId: 'claude-code', state: 'running_tool', cwd: '/repo', runId: 'run_1', source: 'lark', protocol: 'pty-cli',
  permissionMode: 'ask', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...patch,
});

function deferred() {
  let resolve!: (decision: DriverPermissionDecision) => void;
  const decision = new Promise<DriverPermissionDecision>(done => { resolve = done; });
  return { decision, resolve };
}

function fakeRuntime(current: Session | null = session()) {
  const requests: Array<Omit<PermissionRequestData, 'id' | 'status'>> = [];
  const pending: Array<ReturnType<typeof deferred>> = [];
  return {
    requests, pending,
    async getSession(id: string) { return current?.id === id ? current : undefined; },
    requestDriverPermission: vi.fn((_sessionId: string, request: Omit<PermissionRequestData, 'id' | 'status'>) => {
      requests.push(request);
      const next = deferred();
      pending.push(next);
      return { id: `hook_${pending.length}`, decision: next.decision };
    }),
  };
}

const respond = (...bodies: unknown[]) => vi.fn(async () => new Response(JSON.stringify(bodies.length > 1 ? bodies.shift() : bodies[0]), { status: 200 }));
const decision = (output: string) => JSON.parse(output).hookSpecificOutput.decision;

describe('Claude PermissionRequest hook over the session relay', () => {
  it('runs the generated hook as a real subprocess, polls through the relay route and returns the approval to Claude', async () => {
    const runtime = fakeRuntime();
    const capabilities = new RelayCapabilityRegistry({ async get(id) { return id === 'ses_hook' ? { id, state: 'running_tool' } : undefined; } },
      'http://127.0.0.1', 'test-secret');
    // 等待窗口压到 50ms，让 hook 至少经历一次 pending → 续等。
    const permissions = new HookPermissionRequests(runtime, { waitMs: 50 });
    const submit = vi.spyOn(permissions, 'submit');
    const app = await buildApp(runtime as any, { relay: { runtime: runtime as any, capabilities, permissions } });
    await app.listen({ port: 0, host: '127.0.0.1' });
    cleanup.push(() => app.close());
    const port = (app.server.address() as { port: number }).port;
    const hookEnv = { ...capabilities.environmentFor('ses_hook'), dutydeck_relay_url: `http://127.0.0.1:${port}/api/relay`,
      dutydeck_relay_command: `'${process.execPath}' '${await bundledCli.path()}'`, FIXTURE_API_KEY: 'fixture-key-value' };
    const args = createCliAdapter('claude-code').buildArgs({ sessionId: 'ses_hook', permissionMode: 'ask', env: hookEnv });
    const hook = JSON.parse(args[args.indexOf('--settings') + 1]!).hooks.PermissionRequest[0].hooks[0];
    expect(hook.command).not.toContain(hookEnv.dutydeck_relay_token);
    const run = (input: string) => new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      const child = execFile('/bin/sh', ['-c', hook.command], {
        cwd: fileURLToPath(new URL('../../../../', import.meta.url)),
        env: { ...process.env, ...hookEnv }, timeout: 15_000,
      }, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }));
      child.stdin!.end(input);
    });
    const approved = run(JSON.stringify({ ...payload, tool_input: { command: 'deploy --api-key fixture-key-value', description: 'Deploy' } }));
    // 与上一个子进程并发启动，省一次冷启动；它不经过 relay，不影响审批流程。
    const unreadable = run('not json');
    await vi.waitFor(() => expect(runtime.pending).toHaveLength(1), { timeout: 10_000 });
    // 第二次提交说明首轮已拿到 pending 并续等，再给出批准。
    await vi.waitFor(() => expect(submit.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 10_000, interval: 10 });
    runtime.pending[0]!.resolve({ approved: true });
    const result = await approved;
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
    expect(runtime.requests).toEqual([{ title: 'Deploy', operation: { source: 'claude_permission_hook', kind: 'execute', cwd: '/repo', command: 'deploy --api-key [REDACTED]', disclosure: 'credentials' } }]);
    expect(JSON.stringify(runtime.requests)).not.toContain('fixture-key-value');

    // stdin 读不懂也要明确拒绝，不能退回无人处理的终端确认。
    expect(decision((await unreadable).stdout).behavior).toBe('deny');
  }, 30_000);

  it.each(['ask', 'approve-reads'] as const)('checks real runtime session capability and risk before hook auto-approval in %s', async permissionMode => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-hook-agent-'));
    const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
    const requests: ReturnType<typeof deferred>[] = [];
    let finish!: () => void;
    const sending = new Promise<void>(resolve => { finish = resolve; });
    const driver: AgentDriver = {
      start: async () => {}, send: vi.fn(async () => sending), stop: async () => { finish(); }, interrupt: async () => { finish(); }, resume: async () => {},
      isStopped: async () => true, setPermissionMode: () => {},
      requestPermission: vi.fn(() => { const pending = deferred(); requests.push(pending); return { id: `hook_${requests.length}`, decision: pending.decision }; }),
    };
    const toolsEnv = { dutydeck_group_tools_url: 'http://localhost/unused', dutydeck_group_tools_token: 'fixture-tools', dutydeck_group_tools_command: 'node /x/cli.js' };
    let enabled = true;
    let pattern = 'never_matches';
    let approvedAttempt: string | undefined;
    const info = vi.fn();
    const runtime = new DutydeckRuntime(repos, { providers: defaultDriverProviders(), driverFactory: () => driver,
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      sessionEnvironment: current => enabled && current.source === 'lark' ? toolsEnv : {},
      resolveRiskPolicy: async () => ({ enabled: true, authorized: false, pattern, approvedAttempt }), log: { warn: vi.fn(), info } });
    const agent: AgentConfig = { id: 'mock', name: 'Mock', command: process.execPath, args: [], protocol: 'acp',
      cwd, env: {}, permissionMode, timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
    const capabilities = new RelayCapabilityRegistry(repos.sessions, 'http://localhost', 'test-secret');
    const app = await buildApp(runtime, { relay: { runtime, capabilities,
      permissions: new HookPermissionRequests(runtime, { waitMs: 5 }) } });
    cleanup.push(async () => { await app.close(); await runtime.shutdown(); repos.close(); await rm(cwd, { recursive: true, force: true }); });
    await runtime.initialize([agent]);
    const current = await runtime.start({ agentId: agent.id, source: 'lark', sourceId: 'cli_fixture:oc_fixture:p2p', permissionMode });
    expect(await runtime.autoApproveAgentCommand(current.id, 'execute', 'node /x/cli.js agent status')).toBe(false);
    await runtime.dispatch(current.id, 'test', 'queue', 'test', undefined, 'ou_fixture');
    await vi.waitFor(() => expect(driver.send).toHaveBeenCalled());
    const hookEnv = capabilities.environmentFor(current.id);
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const response = await app.inject({ method: 'POST', url: new URL(String(url)).pathname,
        headers: init?.headers as Record<string, string>, payload: JSON.parse(String(init?.body)) });
      return new Response(response.body, { status: response.statusCode });
    });
    const run = (command: string, toolName = 'Bash') => runPermissionHook({ ...payload, tool_name: toolName, tool_input: { command } }, { env: hookEnv, fetcher: fetcher as typeof fetch });
    expect(decision(await run('node /x/cli.js agent status'))).toEqual({ behavior: 'allow' });
    expect(driver.requestPermission).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(expect.objectContaining({ sessionId: current.id }), '因 dutydeck agent 命令自动放行');
    const held = async (command: string, toolName = 'Bash') => {
      const count = requests.length;
      const running = run(command, toolName);
      await vi.waitFor(() => expect(requests).toHaveLength(count + 1));
      requests[count]!.resolve({ approved: false });
      expect(decision(await running).behavior).toBe('deny');
    };
    await held('  node /x/cli.js agent status  ');
    await held('node /x/cli.js agent status && x');
    await held('node /x/cli.js agent status\nsh');
    await held('node /x/cli.js agent status --task ' + 'x'.repeat(1200) + '; sh');
    await held('node /x/cli.js agent status', 'Edit');
    enabled = false;
    await held('node /x/cli.js agent status');
    enabled = true;
    pattern = 'agent\\s+status';
    await held('node /x/cli.js agent status');
    expect(info).toHaveBeenCalledTimes(1);
    approvedAttempt = 'attempt_example';
    expect(decision(await run('node /x/cli.js agent status')).behavior).toBe('allow');
    await held('node /x/cli.js agent status --task .env');
    approvedAttempt = undefined;
    await held('node /x/cli.js agent status');
  });

  it('accepts the permission route only with the session capability', async () => {
    const runtime = fakeRuntime();
    const capabilities = new RelayCapabilityRegistry({ async get(id) { return { id, state: 'idle' }; } }, 'http://127.0.0.1', 'test-secret');
    const app = await buildApp(runtime as any, { auth: { mode: 'token', getToken: async () => 'access-token', localOnly: false },
      relay: { runtime: runtime as any, capabilities, permissions: new HookPermissionRequests(runtime, { waitMs: 10 }) } });
    cleanup.push(() => app.close());
    const url = '/api/relay/sessions/self/permission';
    expect((await app.inject({ method: 'POST', url, payload: { toolName: 'Bash' }, remoteAddress: '203.0.113.7' })).statusCode).toBe(401);
    const accepted = await app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${capabilities.tokenFor('ses_hook')}` },
      payload: { toolName: 'Bash', command: 'pnpm test' }, remoteAddress: '203.0.113.7' });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toMatchObject({ status: 'pending' });
  });

  it('keeps the native confirmation without relay credentials or for other hook events', async () => {
    const fetcher = vi.fn();
    expect(await runPermissionHook(payload, { env: {}, fetcher })).toBe('');
    expect(await runPermissionHook({ ...payload, hook_event_name: 'PreToolUse' }, { env, fetcher })).toBe('');
    expect(fetcher).not.toHaveBeenCalled();
    // 服务端答复 native（非飞书会话、没有进行中的轮次）时同样不输出。
    expect(await runPermissionHook(payload, { env, fetcher: respond({ status: 'native' }) })).toBe('');
  });

  it('denies with the reviewer reason, including the 24-hour timeout', async () => {
    const output = await runPermissionHook(payload, { env, fetcher: respond({ status: 'rejected', reason: '超过 24 小时未处理，已自动拒绝' }) });
    expect(decision(output)).toEqual({ behavior: 'deny', message: '超过 24 小时未处理，已自动拒绝' });
    expect(decision(await runPermissionHook(payload, { env, fetcher: respond({ status: 'rejected' }) })).message).toContain('用户拒绝');
  });

  it('fails closed when the relay is unavailable, errors, or the request expired', async () => {
    const thrown = await runPermissionHook(payload, { env, fetcher: vi.fn(async () => { throw new Error('connect fixture-secret'); }) });
    expect(decision(thrown).behavior).toBe('deny');
    expect(thrown).not.toContain('fixture-secret');
    const failed = await runPermissionHook(payload, { env, fetcher: vi.fn(async () => new Response('{}', { status: 503 })) });
    expect(decision(failed).behavior).toBe('deny');
    expect(decision(await runPermissionHook(payload, { env, fetcher: respond({ status: 'expired' }) })).message).toContain('失效');
    expect(decision(await runPermissionHook({ ...payload, tool_name: '' }, { env, fetcher: vi.fn() })).behavior).toBe('deny');
  });

  it('keeps polling while pending and stops with a denial after its own 24-hour deadline', async () => {
    let clock = 0;
    const fetcher = vi.fn(async () => { clock += permissionHookDeadlineMs / 2; return new Response(JSON.stringify({ status: 'pending', permissionId: 'p1' })); });
    const output = await runPermissionHook(payload, { env, fetcher, now: () => clock });
    expect(decision(output)).toEqual({ behavior: 'deny', message: expect.stringContaining('超过 24 小时未处理') });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.parse((fetcher.mock.calls[1] as unknown as [string, RequestInit])[1].body as string)).toEqual({ permissionId: 'p1' });
    const approved = respond({ status: 'pending', permissionId: 'p2' }, { status: 'approved' });
    expect(decision(await runPermissionHook(payload, { env, fetcher: approved }))).toEqual({ behavior: 'allow' });
    expect(approved).toHaveBeenCalledTimes(2);
  });
});

describe('HookPermissionRequests', () => {
  const facts = { toolName: 'Bash', title: 'Run tests', cwd: '/repo', command: 'pnpm test' };

  it('registers a Lark ask session request with the driver and returns the decision across polls', async () => {
    const runtime = fakeRuntime();
    const requests = new HookPermissionRequests(runtime, { waitMs: 5 });
    const first = await requests.submit('ses_hook', facts);
    expect(first).toEqual({ status: 'pending', permissionId: expect.any(String) });
    expect(runtime.requests).toEqual([{ title: 'Run tests', operation: { source: 'claude_permission_hook', kind: 'execute', cwd: '/repo', command: 'pnpm test' } }]);
    const permissionId = (first as { permissionId: string }).permissionId;
    // 别的会话拿不到这条请求的裁决。
    expect(await requests.submit('ses_other', { permissionId })).toEqual({ status: 'expired' });
    runtime.pending[0]!.resolve({ approved: false, reason: '超过 24 小时未处理，已自动拒绝' });
    expect(await requests.submit('ses_hook', { permissionId })).toEqual({ status: 'rejected', reason: '超过 24 小时未处理，已自动拒绝' });
    // 裁决只交一次；之后的轮询当作失效。
    expect(await requests.submit('ses_hook', { permissionId })).toEqual({ status: 'expired' });
  });

  it('marks the command exact only when the hook reported it as the unredacted original', async () => {
    const runtime = fakeRuntime();
    const requests = new HookPermissionRequests(runtime, { waitMs: 1 });
    await requests.submit('ses_hook', { ...facts, commandIsExact: true });
    await requests.submit('ses_hook', { ...facts, command: 'deploy --token=[REDACTED]', commandIsExact: false });
    expect(runtime.requests.map(request => request.operation)).toEqual([
      { source: 'claude_permission_hook', kind: 'execute', cwd: '/repo', command: 'pnpm test', commandExact: true },
      { source: 'claude_permission_hook', kind: 'execute', cwd: '/repo', command: 'deploy --token=[REDACTED]' }
    ]);
  });

  it.each([
    ['a non-Lark session', session({ source: 'web' })],
    ['a full-trust session', session({ permissionMode: 'full-trust' })],
    ['a missing session', null],
  ])('answers native for %s without registering anything', async (_label, current) => {
    const runtime = fakeRuntime(current);
    expect(await new HookPermissionRequests(runtime).submit('ses_hook', facts)).toEqual({ status: 'native' });
    expect(runtime.requestDriverPermission).not.toHaveBeenCalled();
  });

  it('answers native when the session has no running turn', async () => {
    const runtime = fakeRuntime();
    runtime.requestDriverPermission.mockReturnValueOnce(undefined as never);
    expect(await new HookPermissionRequests(runtime).submit('ses_hook', facts)).toEqual({ status: 'native' });
  });

  it('auto-approves only reads and searches in approve-reads sessions', async () => {
    const runtime = fakeRuntime(session({ permissionMode: 'approve-reads' }));
    const requests = new HookPermissionRequests(runtime, { waitMs: 5 });
    expect(await requests.submit('ses_hook', claudePermissionFacts({ ...payload, tool_name: 'Read', tool_input: { file_path: '/etc/hosts' } }, {}))).toEqual({ status: 'approved' });
    expect(await requests.submit('ses_hook', claudePermissionFacts({ ...payload, tool_name: 'Grep', tool_input: { pattern: 'TODO' } }, {}))).toEqual({ status: 'approved' });
    expect(runtime.requestDriverPermission).not.toHaveBeenCalled();
    expect((await requests.submit('ses_hook', { toolName: 'WebFetch', resource: 'https://example.com' })).status).toBe('pending');
    expect((await requests.submit('ses_hook', { toolName: 'Edit', resource: 'src/a.ts' })).status).toBe('pending');
    expect(runtime.requests.map(request => request.operation?.kind)).toEqual(['fetch', 'edit']);
  });

  it('shows the whole search scope and read range before permitting supported read-only tools', async () => {
    const runtime = fakeRuntime(session({ permissionMode: 'approve-reads' }));
    const requests = new HookPermissionRequests(runtime, { waitMs: 5 });
    const facts = (tool_name: string, tool_input: unknown) => claudePermissionFacts({ ...payload, tool_name, tool_input }, {});
    const grep = facts('Grep', { pattern: 'TODO', path: 'src' });
    const read = facts('Read', { file_path: 'src/index.ts', offset: 1, limit: 20 });
    expect(grep).toMatchObject({ disclosure: 'complete', resource: '目录 "src"，匹配 "TODO"' });
    expect(read).toMatchObject({ disclosure: 'complete', resource: '"src/index.ts"，起始行 1，最多 20 行' });
    for (const operation of [grep, read]) expect(await requests.submit('ses_hook', operation)).toEqual({ status: 'approved' });
    for (const operation of [facts('Read', { file_path: 'a', offset: -1 }), facts('Grep', { path: 'src' }),
      facts('Read', { file_path: 'a', limit: 20, other: 'unknown' }), facts('Grep', { path: 'src', pattern: 'TODO', extra: true })])
      expect(await requests.submit('ses_hook', operation)).toMatchObject({ status: 'pending' });
  });

  it('distinguishes exact hook commands from lost targets and never grants a cleaned or legacy read', async () => {
    const runtime = fakeRuntime(session({ permissionMode: 'approve-reads' }));
    const requests = new HookPermissionRequests(runtime, { waitMs: 5 });
    expect(claudePermissionFacts(payload, {})).toMatchObject({ command: 'pnpm test', commandIsExact: true, disclosure: 'complete' });
    const read = (file_path: string) => claudePermissionFacts({ ...payload, tool_name: 'Read', tool_input: { file_path } }, { API_TOKEN: 'secret-path' });
    for (const body of [{ toolName: 'Read', resource: '/work/file' }, read('/work/fi\x01le'), read('/work/secret-path'), read('a'.repeat(1500))])
      expect(await requests.submit('ses_hook', body)).toMatchObject({ status: 'pending' });
    expect(runtime.requests.map(request => request.operation?.disclosure)).toEqual([undefined, 'hidden', 'hidden', 'truncated']);
  });

  it('rejects malformed bodies before touching the session', async () => {
    const runtime = fakeRuntime();
    const requests = new HookPermissionRequests(runtime);
    await expect(requests.submit('ses_hook', [])).rejects.toMatchObject({ code: 'RELAY_INVALID_PERMISSION', statusCode: 400 });
    await expect(requests.submit('ses_hook', { toolName: '' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(requests.submit('ses_hook', { toolName: 'Bash', command: 'x'.repeat(1301) })).rejects.toMatchObject({ statusCode: 400 });
    expect(runtime.requestDriverPermission).not.toHaveBeenCalled();
  });

  it('maps Claude tools to ACP tool kinds', () => {
    expect(['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Read', 'Glob', 'Grep', 'LS', 'WebFetch', 'WebSearch', 'mcp__x__y'].map(claudeToolKind))
      .toEqual(['execute', 'edit', 'edit', 'edit', 'edit', 'read', 'search', 'search', 'search', 'fetch', 'fetch', 'other']);
  });
});
