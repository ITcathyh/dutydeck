import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import { syntheticLark } from './e2e/acceptance/lark-restart.js';
import { bundleCliForTest } from './support/bundle-for-test.js';

/** 主服务和远端机器各是一个真实进程，各有自己的 HOME、数据库和端口；中间的转发器用来模拟断网。 */
let cli: string;
let cleanupBundle: () => Promise<void>;
beforeAll(async () => { ({ path: cli, cleanup: cleanupBundle } = await bundleCliForTest('remote-nodes')); }, 60_000);
afterAll(async () => { await cleanupBundle?.(); });
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }, 30_000);

async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  await new Promise(done => probe.close(done));
  return port;
}

async function machine(label: string, larkUrl?: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `dd-${label}-`)));
  const code = join(root, 'code'), callLog = join(root, 'agent-calls.jsonl');
  mkdirSync(code);
  const port = await freePort(), database = join(root, 'dutydeck.db'), url = `http://127.0.0.1:${port}`;
  const agent = { id: `${label}-agent`, name: `${label} agent`, command: process.execPath, args: [resolve('tests/fixtures/mock-acp-agent.mjs')], protocol: 'acp', cwd: code, permissionMode: 'ask', env: { HOME: root, mock_acp_call_log: callLog } };
  const env = { HOME: root, PATH: process.env.PATH, NODE_COMPILE_CACHE: join(dirname(cli), 'compile-cache'), DUTYDECK_DATABASE_URL: database, DUTYDECK_DEFAULT_CWD: code, DUTYDECK_DAEMON_DIR: join(root, 'daemon'),
    DUTYDECK_AGENTS_JSON: JSON.stringify([agent]), ...(larkUrl ? { LARK_OPEN_API_BASE_URL: larkUrl } : { DUTYDECK_DISABLE_LARK_LISTENER: 'true' }) };
  let child: ChildProcess | undefined;
  let output = '';
  const stop = async (signal: NodeJS.Signals = 'SIGTERM') => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill(signal);
    await exited;
  };
  cleanups.push(async () => { await stop('SIGKILL'); rmSync(root, { recursive: true, force: true }); });
  const start = async () => {
    child = spawn(process.execPath, [cli, '--local-only', '--port', String(port), ...(larkUrl ? [] : ['--no-lark-listen'])], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [child.stdout!, child.stderr!]) stream.on('data', chunk => { output += String(chunk); });
    await vi.waitFor(async () => { if (child!.exitCode !== null) throw new Error(output); expect((await fetch(`${url}/health/ready`)).ok).toBe(true); }, { timeout: 45_000, interval: 100 });
  };
  const run = async (args: string[], input = '') => {
    const process_ = spawn(process.execPath, [cli, ...args], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    process_.stdout.on('data', chunk => { stdout += chunk; });
    process_.stderr.on('data', chunk => { stderr += chunk; });
    process_.stdin.end(input);
    const [status] = await once(process_, 'close');
    return { ok: status === 0, json: JSON.parse((status === 0 ? stdout : stderr).trim()) };
  };
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    return { status: response.status, json: await response.json() as any };
  };
  const prompts = () => existsSync(callLog) ? readFileSync(callLog, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(call => call.method === 'session/prompt') : [];
  return { root, code, database, url, port, target: ['--url', url, '--database', database], start, stop, run, api, prompts, output: () => output };
}

/** 可以随时切断的本地转发，机器只认识它的地址。 */
async function relay(port: number) {
  const sockets = new Set<Socket>();
  let up = true;
  const server = createServer(client => {
    if (!up) { client.destroy(); return; }
    const upstream = connect(port, '127.0.0.1');
    for (const socket of [client, upstream]) { sockets.add(socket); socket.on('error', () => {}).on('close', () => { sockets.delete(socket); client.destroy(); upstream.destroy(); }); }
    client.pipe(upstream).pipe(client);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const cut = () => { up = false; for (const socket of sockets) socket.destroy(); };
  cleanups.push(() => { cut(); server.close(); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, cut, restore: () => { up = true; } };
}

it('joins a second machine, runs a task there, survives a lost connection and ends on revoke', async () => {
  const main = await machine('main'), remote = await machine('remote');
  await Promise.all([main.start(), remote.start()]);
  const wire = await relay(main.port);
  const wait = (check: () => Promise<void> | void) => vi.waitFor(check, { timeout: 30_000, interval: 100 });

  // 签发口令 → 加入 → 在线
  const invite = await main.run(['node', 'invite', '--name', 'laptop', ...main.target]);
  expect(invite.ok).toBe(true);
  const joinArgs = ['node', 'join', wire.url, '--allow-dir', remote.code, '--allow', 'tasks,approvals', '--code-fd', '0', '--database', remote.database];
  const joined = await remote.run(joinArgs, `${invite.json.code}\n`);
  expect(joined.json).toMatchObject({ ok: true, name: 'laptop', directories: [remote.code], allow: ['tasks', 'approvals'] });
  expect(statSync(`${remote.database}.node-link.json`).mode & 0o777).toBe(0o600);
  expect((await remote.run(joinArgs, invite.json.code)).json.error.code).toBe('NODE_ALREADY_JOINED');
  const id: string = joined.json.nodeId;
  const node = async () => (await main.api('GET', '/api/nodes')).json.nodes.find((item: { id: string }) => item.id === id);
  await wait(async () => expect(await node()).toMatchObject({ online: true, info: { agents: expect.arrayContaining([expect.objectContaining({ id: 'remote-agent' })]) } }));
  expect((await remote.run(['node', 'status', ...remote.target])).json).toMatchObject({ joined: true, state: 'connected' });

  // 在远端建任务：等审批，经主服务批准，流式收到结果
  const dispatched = await main.run(['node', 'dispatch', id, '--agent', 'remote-agent', '--cwd', remote.code, '--prompt', 'agent command permission: ls', '--key', 'dispatch-first', ...main.target]);
  expect(dispatched.json, main.output() + remote.output()).toMatchObject({ ok: true, dispatch: { state: 'accepted', workspaceMode: 'shared' } });
  const { sessionId } = dispatched.json.dispatch;
  const base = `/api/instances/${id}/sessions/${sessionId}`;
  const dispatch = async (key: string) => (await main.api('GET', '/api/nodes')).json.dispatches.find((item: { id: string }) => item.id === key);
  /** 读到会话里待处理的审批；读取和批准可以经主服务，也可以直接在远端机器上。 */
  const pendingPermission = async (read: () => Promise<{ json: any }>): Promise<string> => {
    let id: string | undefined;
    await wait(async () => { id = ((await read()).json as Array<{ type: string; data: any }>).find(event => event.type === 'permission_request')?.data.id; expect(id).toBeTruthy(); });
    return id!;
  };
  const permission = await pendingPermission(() => main.api('GET', `${base}/events`));
  const abort = new AbortController();
  const stream = (await fetch(`${main.url}${base}/stream`, { signal: abort.signal })).body!.getReader();
  let streamed = '';
  const reading = (async () => { for (;;) { const { done, value } = await stream.read(); if (done) return; streamed += new TextDecoder().decode(value); } })().catch(() => {});
  expect((await main.api('POST', `${base}/permissions/${permission}`, { approved: true })).status).toBe(200);
  await wait(() => expect(streamed).toContain('selected'));
  await wait(async () => expect(await dispatch('dispatch-first')).toMatchObject({ taskStatus: 'completed' }));
  abort.abort();
  await reading;
  expect(remote.prompts()).toHaveLength(1);
  expect(main.prompts()).toHaveLength(0);
  expect((await main.api('GET', '/api/sessions')).json).toEqual([]);

  // 目录不是 Git 仓库：写明要独立工作目录的任务不执行，不会改到原目录里去做。
  const isolated = await main.run(['node', 'dispatch', id, '--agent', 'remote-agent', '--cwd', remote.code, '--workspace', 'worktree', '--prompt', 'edit files', '--key', 'dispatch-isolated', ...main.target]);
  expect(isolated.json.dispatch).toMatchObject({ state: 'failed', error: expect.stringContaining('独立工作目录') });
  expect(remote.prompts()).toHaveLength(1);

  // 断线：正在执行的任务保持原状，新任务排队；重连后按远端账本对账，不重复执行
  await main.run(['node', 'dispatch', id, '--agent', 'remote-agent', '--prompt', 'agent command permission: pwd', '--key', 'dispatch-running', ...main.target]);
  await wait(async () => expect(await dispatch('dispatch-running')).toMatchObject({ state: 'accepted', taskStatus: 'running' }));
  await wait(() => expect(remote.prompts()).toHaveLength(2));
  wire.cut();
  await wait(async () => expect(await node()).toMatchObject({ online: false }));
  expect((await main.api('GET', base)).json.error).toMatchObject({ code: 'NODE_OFFLINE', message: expect.stringContaining('状态未知') });
  expect(await dispatch('dispatch-running')).toMatchObject({ state: 'accepted', taskStatus: 'running' });
  const refused = await main.run(['node', 'dispatch', id, '--agent', 'remote-agent', '--prompt', 'later', '--key', 'dispatch-later', ...main.target]);
  expect(refused.json.error).toMatchObject({ code: 'NODE_OFFLINE' });
  const queued = await main.run(['node', 'dispatch', id, '--agent', 'remote-agent', '--prompt', 'later', '--key', 'dispatch-later', '--wait-online', ...main.target]);
  expect(queued.json.dispatch).toMatchObject({ state: 'queued' });
  const running = await dispatch('dispatch-running');
  const local = `/api/sessions/${running.sessionId}`;
  expect((await remote.api('POST', `${local}/permissions/${await pendingPermission(() => remote.api('GET', `${local}/events`))}`, { approved: true })).status).toBe(200);
  await wait(async () => expect((await remote.api('GET', `${local}/tasks`)).json[0]).toMatchObject({ status: 'completed' }));
  // 断线期间主服务重启一次，排队的任务仍在。
  await main.stop();
  await main.start();
  wire.restore();
  await wait(async () => expect(await node()).toMatchObject({ online: true }));
  await wait(async () => expect(await dispatch('dispatch-running')).toMatchObject({ taskStatus: 'completed' }));
  await wait(async () => expect(await dispatch('dispatch-later')).toMatchObject({ state: 'accepted', taskStatus: 'completed' }));
  expect(remote.prompts()).toHaveLength(3);

  // 所选子目录还没提交：Web 直接创建和派活都被拒绝，不留会话，同一仓库的普通任务照常执行。
  const repository = join(remote.code, 'repository'), scratch = join(repository, 'scratch');
  mkdirSync(scratch, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args]);
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'baseline');
  const sessions = `/api/instances/${id}/sessions`;
  const before = (await remote.api('GET', '/api/sessions')).json.length;
  const rejected = await main.api('POST', sessions, { agentId: 'remote-agent', cwd: scratch, workspaceMode: 'worktree', fallbackToShared: true });
  expect(rejected).toMatchObject({ status: 422, json: { error: { message: expect.stringContaining('还没有提交到 Git') } } });
  const uncommitted = await main.run(['node', 'dispatch', id, '--agent', 'remote-agent', '--cwd', scratch, '--workspace', 'worktree', '--prompt', 'edit files', '--key', 'dispatch-uncommitted', ...main.target]);
  expect(uncommitted.json.dispatch).toMatchObject({ state: 'failed', error: expect.stringContaining('还没有提交到 Git') });
  expect((await remote.api('GET', '/api/sessions')).json).toHaveLength(before);
  const ordinary = (await main.api('POST', sessions, { agentId: 'remote-agent', cwd: repository, workspaceMode: 'shared' })).json;
  expect((await main.api('POST', `${sessions}/${ordinary.id}/send`, { prompt: 'ordinary work', mode: 'queue', idempotencyKey: 'ordinary-work' })).status).toBe(202);
  await wait(async () => expect((await main.api('GET', `${sessions}/${ordinary.id}/tasks`)).json).toMatchObject([{ status: 'completed' }]));
  expect(remote.prompts()).toHaveLength(4);

  // 吊销：立即断开，凭据不能再用
  expect((await main.run(['node', 'revoke', id, ...main.target])).json).toMatchObject({ ok: true, removed: true });
  expect((await main.api('GET', base)).status).toBe(404);
  await wait(async () => expect((await remote.run(['node', 'status', ...remote.target])).json).toMatchObject({ state: 'connecting', error: expect.stringContaining('主服务不认识这台机器') }));
  expect((await main.api('GET', '/api/nodes')).json.nodes).toEqual([]);
  // 地址指向另一个实例时不动本机凭据；核实是同一个实例才删除。
  expect((await remote.run(['node', 'leave', '--url', main.url, '--database', remote.database])).json.error.code).toBe('NODE_INSTANCE_UNVERIFIED');
  expect((await remote.run(['node', 'leave', '--url', main.url])).json.error.code).toBe('NODE_DATABASE_REQUIRED');
  expect((await remote.run(['node', 'leave', '--url', ''])).json.error.code).toBe('NODE_ARGUMENT_INVALID');
  expect(existsSync(`${remote.database}.node-link.json`)).toBe(true);
  expect((await remote.run(['node', 'leave', ...remote.target])).json).toMatchObject({ left: true });
  expect(existsSync(`${remote.database}.node-link.json`)).toBe(false);
  expect(main.output() + remote.output()).not.toContain(invite.json.code.split('.')[0]);
}, 120_000);

it('dispatches from Feishu, keeps one card through a lost connection and a restart, and approves over the tunnel', async () => {
  const platform = await syntheticLark({ external: false });
  cleanups.push(() => platform.close());
  const main = await machine('main', platform.base), remote = await machine('remote');
  const repos = createRepositories(main.database, { newDatabaseAuthority: 'ledger_v1' });
  await repos.config.set('lark.bots', JSON.stringify([{ appId: 'cli_0000000000000001', appSecret: 'synthetic', listening: true, name: 'Test bot', defaultAgentId: 'main-agent', workspace: main.code, fullTrustConfirmed: true,
    riskControlMode: 'off', memoryEnabled: false, groupToolsEnabled: false, groupCardMention: true, allowedUsers: [{ openId: 'ou_requester' }] }]));
  repos.close();
  await Promise.all([main.start(), remote.start()]);
  const wire = await relay(main.port);
  const wait = (check: () => Promise<void> | void) => vi.waitFor(check, { timeout: 40_000, interval: 100 });
  const invite = await main.run(['node', 'invite', '--name', 'laptop', ...main.target]);
  expect((await remote.run(['node', 'join', wire.url, '--allow-dir', remote.code, '--allow', 'tasks,approvals', '--code-fd', '0', '--database', remote.database], `${invite.json.code}\n`)).json.ok).toBe(true);
  const online = () => wait(async () => expect((await main.api('GET', '/api/nodes')).json.nodes).toMatchObject([{ online: true, info: { agents: expect.arrayContaining([expect.objectContaining({ id: 'remote-agent' })]) } }]));
  await online();
  await wait(() => expect(platform.connections(), main.output().slice(-6000)).toBe(1));
  const shown = () => JSON.stringify(platform.cards.map(card => card.content));
  const buttons = (card = platform.cards[0]!) => { const found: any[] = []; JSON.stringify(card.content, (_key, value) => { if (value?.dutydeck_node) found.push(value); return value; }); return found; };

  // 派活后等审批；同一条消息再送达一次不会多派，也不多发卡。
  const command = '/node laptop --cwd code --agent remote-agent -- agent command permission: ls';
  platform.mention('om_dispatch', command);
  await wait(() => expect(shown(), main.output() + remote.output()).toContain('等待审批'));
  expect(shown()).not.toContain(remote.root);
  platform.mention('om_dispatch', command);

  await wait(() => expect(platform.texts).toEqual([expect.stringContaining('<at user_id="ou_requester"></at> 机器「laptop」上的任务在等你处理 1 项审批')]));

  // 断线显示状态未知；期间主服务重启，连回来后还是原来那张卡。
  wire.cut();
  await wait(() => expect(shown()).toContain('机器离线，状态未知'));
  await main.stop();
  await main.start();
  await wait(() => expect(platform.connections()).toBe(2));
  wire.restore();
  await online();
  await wait(() => expect(buttons().map(value => value.dutydeck_node)).toContain('approve'));
  const approve = buttons().find(value => value.dutydeck_node === 'approve');
  platform.click('ou_other', platform.cards[0]!.id, approve);
  platform.click('ou_requester', platform.cards[0]!.id, approve);
  platform.click('ou_requester', platform.cards[0]!.id, approve);
  await wait(() => expect(shown()).toContain('已完成'));
  await wait(() => expect(shown()).toContain('selected'));
  expect(platform.cards).toHaveLength(1);
  expect(remote.prompts()).toHaveLength(1);
  // 等待和完成各提醒一次，断线和重启都没有多发。
  await wait(() => expect(platform.texts.filter(text => text.includes('已完成'))).toHaveLength(1));
  expect(platform.texts.filter(text => text.includes('在等你处理 1 项审批'))).toHaveLength(1);
  expect(main.prompts()).toHaveLength(0);

  // 续话接着同一个会话；普通消息仍由本机处理。
  platform.mention('om_continue', '/node continue 再说一遍');
  await wait(() => expect(remote.prompts()).toHaveLength(2));
  expect((await remote.api('GET', '/api/sessions')).json).toHaveLength(1);
  platform.mention('om_plain', '本机的问题');
  await wait(() => expect(main.prompts()).toHaveLength(1));
  expect(remote.prompts()).toHaveLength(2);

  // 停止以那台机器的记录为准；不写目录时在卡片上列出开放目录的下一层。
  const cardFor = (messageId: string) => { const card = platform.cards.find(item => item.target === messageId); expect(card).toBeDefined(); return card!; };
  platform.mention('om_stop', '/node laptop --cwd code --agent remote-agent -- wait for steering');
  await wait(() => { expect(remote.prompts()).toHaveLength(3); expect(JSON.stringify(cardFor('om_stop').content)).toContain('执行中'); });
  platform.click('ou_requester', cardFor('om_stop').id, buttons(cardFor('om_stop')).find(value => value.dutydeck_node === 'stop'));
  await wait(() => expect(JSON.stringify(cardFor('om_stop').content)).toContain('那台机器确认任务已经停止'));
  mkdirSync(join(remote.code, 'service'));
  platform.mention('om_pick', '/node laptop');
  await wait(() => expect(JSON.stringify(cardFor('om_pick').content)).toContain('"content":"service"'));
  expect(shown()).not.toContain(remote.root);
}, 180_000);
