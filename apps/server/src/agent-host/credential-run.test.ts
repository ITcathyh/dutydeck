import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { lazyBundleForTest } from '../../../../tests/support/bundle-for-test.js';

const cli = lazyBundleForTest('credential-run', fileURLToPath(new URL('../internal-agent-cli.ts', import.meta.url)));
afterAll(() => cli.cleanup());
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const work of cleanup.splice(0).reverse()) await work(); });
const secret = 'issued-token-0123456789';

async function harness(answer: { status: number; body: unknown } = { status: 200, body: { useId: 'use-1', env: { DOCS_TOKEN: secret }, publicEnv: { DOCS_URL: 'https://docs.example' }, clear: ['DOCS_TOKEN', 'DOCS_URL', 'DOCS_ACCOUNT'] } }) {
  const dir = await mkdtemp(join(tmpdir(), 'credential-run-')); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const calls: Array<{ path: string; turn: unknown; body: any }> = [];
  const server = createServer(async (request, response) => {
    if (!request.url?.startsWith('/api/lark/agent-tools/credentials')) { response.statusCode = 404; response.end(); return; }
    let text = ''; for await (const chunk of request) text += String(chunk);
    calls.push({ path: request.url.split('/credentials')[1]!, turn: request.headers['x-dutydeck-work-turn'], body: text ? JSON.parse(text) : undefined });
    const issue = request.url.endsWith('/issue');
    response.statusCode = issue ? answer.status : 200; response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(issue ? answer.body : { ok: true }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  const start = async (args: string[], env: Record<string, string> = {}) => spawn(process.execPath, [await cli.path(), 'agent', '--turn', 'turn-1', 'credential', 'run', 'docs/api', ...args], { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: dir, dutydeck_group_tools_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/lark/agent-tools`, dutydeck_group_tools_token: 'capability', ...env } });
  const run = async (args: string[], env?: Record<string, string>, input = '') => {
    const child = await start(args, env); child.stdin.end(input);
    let stdout = '', stderr = ''; child.stdout.on('data', chunk => { stdout += String(chunk); }); child.stderr.on('data', chunk => { stderr += String(chunk); });
    const [code] = await once(child, 'close'); return { code, stdout, stderr };
  };
  return { dir, calls, run, start };
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pidIn = (path: string) => vi.waitFor(async () => { const pid = Number(await readFile(path, 'utf8')); expect(pid).toBeGreaterThan(0); return pid; }, { timeout: 10_000 });

it('passes arguments verbatim, injects the credential only into the command and replaces inherited variables', async () => {
  const h = await harness();
  const script = 'process.stdin.on("data", d => console.log(JSON.stringify({ args: process.argv.slice(1), input: String(d), ok: process.env.DOCS_TOKEN === "issued-" + "token-0123456789", url: process.env.DOCS_URL, account: process.env.DOCS_ACCOUNT ?? null, keep: process.env.KEEP })))';
  const result = await h.run(['--write', '--', process.execPath, '-e', script, '--', '--write', '-x', 'a b', '$HOME;`id`'], { DOCS_TOKEN: 'owner-token-value', DOCS_URL: 'https://owner.example', DOCS_ACCOUNT: 'owner', KEEP: '1' }, 'piped');
  expect(result).toMatchObject({ code: 0, stderr: '' });
  expect(JSON.parse(result.stdout)).toEqual({ args: ['--write', '-x', 'a b', '$HOME;`id`'], input: 'piped', ok: true, url: 'https://docs.example', account: null, keep: '1' });
  expect(h.calls).toEqual([{ path: '/issue', turn: 'turn-1', body: { provider: 'docs/api', access: 'write', command: expect.any(Array), cwd: expect.stringMatching(/^\//) } }, { path: '/finish', turn: 'turn-1', body: { useId: 'use-1', exitCode: 0 } }]);
});

it('treats a command\'s own --write as an argument, not as the access level', async () => {
  const h = await harness();
  await h.run(['--', 'echo', '--write']);
  expect(h.calls[0]!.body).toEqual({ provider: 'docs/api', access: 'read', command: ['echo', '--write'], cwd: expect.any(String) });
});

it('keeps the credential out of echoes, errors and truncated output, and keeps the exit code', async () => {
  const h = await harness();
  const script = `env | grep DOCS_TOKEN; printf 'basic %s\\n' "$(printf 'u:%s' "$DOCS_TOKEN" | base64)"; printf '%s' "$DOCS_TOKEN" | cut -c1-9 | tr -d '\\n'; sleep 0.1; printf '%s' "$DOCS_TOKEN" | cut -c10-; echo "bad token $DOCS_TOKEN" >&2; printf 'cut %s' "$DOCS_TOKEN" | head -c 16 >&2; exit 7`;
  const result = await h.run(['--', 'sh', '-c', script]);
  expect(result.code).toBe(7);
  expect(result.stdout).toMatch(/^DOCS_TOKEN=\[REDACTED\]\nbasic \S*\[REDACTED\]\S*\n\[REDACTED\]\n$/);
  expect(result.stderr).toBe('bad token [REDACTED]\ncut [REDACTED]');
  expect(h.calls.at(-1)).toMatchObject({ path: '/finish', body: { useId: 'use-1', exitCode: 7 } });
});

it('does not start the command when the host refuses, and prints one JSON error', async () => {
  const h = await harness({ status: 403, body: { error: { code: 'CREDENTIAL_AUTHORIZATION_REQUIRED', message: '已私信本人授权说明。' } } });
  const result = await h.run(['--', 'sh', '-c', 'echo started']);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: { code: 'CREDENTIAL_AUTHORIZATION_REQUIRED' } });
  expect(h.calls).toHaveLength(1);
});

it('prints what the host ran, and never starts anything here for --hosted', async () => {
  const hosted = await harness({ status: 200, body: { hosted: { exitCode: 4, stdout: 'done\n', stderr: 'warn', info: { identity: 'owner' } } } });
  const args = ['--hosted', '--', 'sh', '-c', 'echo started > started.txt'];
  expect(await hosted.run(args)).toEqual({ code: 4, stdout: 'done\n', stderr: 'warn\n[dutydeck] {"identity":"owner"}\n' });
  expect(hosted.calls).toEqual([{ path: '/issue', turn: 'turn-1', body: { provider: 'docs/api', access: 'read', hosted: true, command: ['sh', '-c', 'echo started > started.txt'] } }]);
  const handedOut = await harness(), refused = await handedOut.run(args);
  expect(JSON.parse(refused.stdout).error.code).toBe('CREDENTIAL_NOT_HOSTED');
  for (const h of [hosted, handedOut]) await expect(readFile(join(h.dir, 'started.txt'))).rejects.toThrow();
});

it('asks for nothing on a dry run or without a command', async () => {
  const h = await harness();
  expect((await h.run([])).code).not.toBe(0);
  expect((await h.run(['--', ''])).code).not.toBe(0);
  const dry = await h.run(['--dry-run', '--', 'sh', '-c', 'echo started > started.txt']);
  expect(dry.code).toBe(0); expect(JSON.parse(dry.stdout).data.dryRun).toBe(true);
  await expect(readFile(join(h.dir, 'started.txt'))).rejects.toThrow();
  expect(h.calls).toEqual([]);
});

it('refuses a command that is not entirely after --, without asking for a credential', async () => {
  const h = await harness();
  for (const args of [['touch', 'started.txt'], ['--write', 'touch', 'started.txt'], ['touch', '--', 'started.txt'], ['touch', 'started.txt', '--', 'true'], ['--dry-run', 'touch', 'started.txt']]) {
    const result = await h.run(args);
    expect(result.code, args.join(' ')).toBe(1);
    expect(JSON.parse(result.stdout).error, args.join(' ')).toMatchObject({ code: 'INVALID_ARGUMENT', params: [{ name: '--', reason: '必填' }] });
  }
  expect(h.calls).toEqual([]);
  await expect(readFile(join(h.dir, 'started.txt'))).rejects.toThrow();
});

it('prints help for -h as for --help, without asking for a credential', async () => {
  const h = await harness();
  for (const args of [['-h'], ['--help'], ['--', 'echo', '-h']]) {
    const result = await h.run(args);
    expect(result.code, args.join(' ')).toBe(0);
    if (args[0] === '--') expect(result.stdout).toBe('-h\n'); else expect(result.stdout).toContain('Risk: write');
  }
  expect(h.calls.filter(call => call.path === '/issue')).toHaveLength(1);
});

it('reports a missing command as exit code 127', async () => {
  const h = await harness();
  expect((await h.run(['--', 'no-such-command-for-dutydeck'])).code).toBe(127);
  expect(h.calls.at(-1)!.body.exitCode).toBe(127);
});

it('leaves no process holding the credential after the command ends', async () => {
  const h = await harness();
  expect((await h.run(['--', 'sh', '-c', 'sleep 60 & echo $! > child.pid; echo done'])).stdout).toBe('done\n');
  const pid = await pidIn(join(h.dir, 'child.pid'));
  await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5_000 });
});

it.each(['SIGKILL', 'SIGTERM'] as const)('ends the command when the CLI receives %s', async signal => {
  const h = await harness();
  const child = await h.start(['--', 'sh', '-c', 'echo $$ > child.pid; exec sleep 60']);
  const pid = await pidIn(join(h.dir, 'child.pid'));
  const closed = once(child, 'exit'); child.kill(signal); await closed;
  await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5_000 });
});
