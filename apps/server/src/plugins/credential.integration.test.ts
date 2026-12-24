import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { Command } from 'commander';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { LocalFileSecretProvider } from '@dutydeck/secret-provider';
import { isAgentCommandAutoApproval, type AgentConfig, type ApprovalRule } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime } from '@dutydeck/runtime';
import { lazyBundleForTest } from '../../../../tests/support/bundle-for-test.js';
import { readLarkConfig } from '../bots/config.js';
import { LarkAgentCommands } from '../lark/agent-tools/command.js';
import { createLarkCardService } from '../lark/api/client.js';
import { LarkMessageCoordinator } from '../lark/coordinator/coordinator.js';
import { startLocalServer } from '../service.js';
import { registerCredentialGrantCli } from './credential-cli.js';
import { CredentialGrants } from './credential-grants.js';
import { taskCredentialUses } from './credential-uses.js';
import { PluginStore } from './store.js';

const cli = lazyBundleForTest('credential', fileURLToPath(new URL('../internal-agent-cli.ts', import.meta.url)));
afterAll(() => cli.cleanup());
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const work of cleanup.splice(0).reverse()) await work(); });

const ownerToken = 'OWNER-LOGIN-TOKEN-0001', botToken = 'BOT-READONLY-TOKEN-0001', clientSecret = 'CLIENT-SECRET-0001';
async function listen(server: ReturnType<typeof createServer>) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function freePort() {
  const server = createNetServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const { port } = server.address() as AddressInfo; await new Promise<void>(done => server.close(() => done())); return port;
}
async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
  // 飞书桩也会收到图片上传等非 JSON 请求。
  return chunks.length && request.headers['content-type']?.includes('json') ? JSON.parse(Buffer.concat(chunks).toString()) as Record<string, any> : {};
}

/** 假文档系统：每次刷新都轮换刷新令牌，访问令牌一次一个，可单独作废。 */
async function fakeDocs() {
  const refresh = new Map<string, string>(), access = new Map<string, { account: string; scope: string }>(), issued: string[] = [], writes: string[] = [], rows: string[] = [], expired = new Set<string>();
  const received: string[] = [];
  let count = 0;
  const base = await listen(createServer(async (request, response) => {
    const body = await readBody(request);
    // 只记本接口的请求：并行测试可能有无关请求打到刚复用的端口。
    if (/^\/(?:oauth|tables|whoami|write)/.test(request.url ?? '')) received.push(JSON.stringify([request.url, request.headers.authorization, body]));
    const reply = (status: number, value: unknown) => { response.statusCode = status; response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(value)); };
    if (request.url === '/oauth/token') {
      if (body.client_secret !== clientSecret) return reply(403, {});
      const account = body.grant_type === 'authorization_code' ? /^code-(.+)$/.exec(body.code)?.[1] : refresh.get(body.refresh_token);
      if (!account) return reply(401, {});
      refresh.delete(body.refresh_token);
      const next = `REFRESH-${account}-${++count}-secret`; refresh.set(next, account); issued.push(next);
      if (body.grant_type === 'authorization_code') return reply(200, { refresh_token: next, account: `${account}@docs.example` });
      const token = `ACCESS-${account}-${count}-secret`; access.set(token, { account, scope: body.scope }); issued.push(token);
      return reply(200, { access_token: token, expires_in: 600, refresh_token: next });
    }
    if (request.url === '/oauth/revoke') { access.delete(body.token); refresh.delete(body.token); return reply(200, {}); }
    if (request.url === '/whoami' || request.url === '/write') {
      const token = request.headers.authorization?.replace('Bearer ', '') ?? '';
      const found = expired.has(token) ? undefined : token === ownerToken ? { account: 'owner', scope: 'write' } : token === botToken ? { account: 'bot', scope: 'read' } : access.get(token);
      if (!found || request.url === '/write' && found.scope !== 'write') return reply(401, {});
      if (request.url === '/write') writes.push(found.account);
      return reply(200, { account: found.account });
    }
    const row = /^\/tables\/(\w+)(?:\/records(?:\/(\w+))?)?$/.exec(request.url ?? '');
    if (row) {
      const token = request.headers.authorization?.replace('Bearer ', '') ?? '';
      const found = expired.has(token) ? undefined : token === ownerToken ? { account: 'owner', scope: 'write' } : token === botToken ? { account: 'bot', scope: 'read' } : access.get(token);
      if (!found || request.method !== 'GET' && found.scope !== 'write') return reply(401, {});
      rows.push([request.method, row[1], row[2], found.account, JSON.stringify(body)].filter(Boolean).join(' '));
      return reply(200, { by: found.account, echo: token });
    }
    reply(404, {});
  }));
  return { received, rows, expired, base, refresh, access, issued, writes };
}

async function harness(credentials?: Record<string, unknown>, webBaseUrl = true, botConfig: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dutydeck-credential-')); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const docs = await fakeDocs();
  const messages: Array<{ url: string; body: Record<string, any> }> = [];
  const lark = await listen(createServer(async (request, response) => {
    const body = await readBody(request), url = request.url!;
    response.setHeader('content-type', 'application/json');
    if (url === '/open-apis/authen/v2/oauth/token') return void response.end(JSON.stringify({ access_token: `uat-${body.code}` }));
    if (url === '/open-apis/authen/v1/user_info') return void response.end(JSON.stringify({ code: 0, data: { open_id: `ou_${request.headers.authorization!.replace('Bearer uat-login-', '')}` } }));
    const contact = /\/contact\/v3\/users\/ou_(\w+)/.exec(url)?.[1];
    if (contact) return void response.end(JSON.stringify({ code: 0, data: { user: { open_id: `ou_${contact}`, name: `成员${contact}` } } }));
    if (url.includes('/auth/')) return void response.end(JSON.stringify({ code: 0, tenant_access_token: 'synthetic', expire: 3600 }));
    if (/\/members(?:\/|\?|$)/.test(url)) return void response.end(JSON.stringify({ code: 0, data: { items: ['alice', 'bob'].map(name => ({ member_id: `ou_${name}`, member_id_type: 'open_id' })), has_more: false } }));
    if (request.method !== 'GET') messages.push({ url, body });
    response.end(JSON.stringify({ code: 0, data: { message_id: `om_sent_${messages.length}`, chat_id: 'oc_team', items: [], has_more: false } }));
  }));
  const data = join(dir, 'data'), database = join(data, 'state.db'), base = `http://127.0.0.1:${await freePort()}`, turns = join(dir, 'turns');
  await mkdir(turns);
  const store = new PluginStore(data);
  await store.install(resolve(import.meta.dirname, '../../../../examples/plugins/requester-docs'), { yes: true });
  const repos = createRepositories(database, { newDatabaseAuthority: 'ledger_v1' }); cleanup.push(() => repos.close());
  const secrets = new LocalFileSecretProvider(join(data, 'secrets'), { createDirectory: true });
  secrets.writeExclusive('plugin.requester-docs.client', Buffer.from(clientSecret)); secrets.writeExclusive('plugin.requester-docs.bot', Buffer.from(botToken)); const loginFile = join(dir, 'owner-login.json'); await writeFile(loginFile, JSON.stringify({ access_token: ownerToken }));
  await repos.config.set('lark.bots', JSON.stringify([{ appId: 'cli_team', appSecret: 'synthetic-secret', listening: true, workspace: dir, defaultAgentId: 'turn-agent', allowedUsers: [], allowedEmails: [],
    groupToolsEnabled: true, groupToolsAllowSend: true, riskControlMode: 'off', permissionMode: 'full-trust', fullTrustConfirmed: true, ...(webBaseUrl ? { webBaseUrl: base } : {}), ...botConfig }]));
  const agent: AgentConfig = { id: 'turn-agent', name: 'Turn', command: process.execPath, args: [resolve(import.meta.dirname, '../../../../tests/fixtures/turn-context-agent.mjs')], protocol: 'pipe', cwd: dir,
    env: { turn_agent_dir: turns }, permissionMode: 'full-trust', timeout: 90, capabilities: { pause: false, resume: true }, builtin: false };
  const env = { ...process.env, HOME: dir, NODE_ENV: 'test', DUTYDECK_DATABASE_URL: database, DUTYDECK_DEFAULT_CWD: dir, DUTYDECK_PORT: new URL(base).port, DUTYDECK_HOST: '127.0.0.1',
    DUTYDECK_AGENTS_JSON: JSON.stringify([agent]), DUTYDECK_DISABLE_LARK_LISTENER: 'true', LARK_OPEN_API_BASE_URL: lark, LARK_API_QPS: '1000', LARK_API_BURST: '1000', LARK_API_RETRY_MAX_ATTEMPTS: '0' };
  const logs: unknown[] = [];
  const log = { info: (...args: unknown[]) => logs.push(args), warn: (...args: unknown[]) => logs.push(args), error: (...args: unknown[]) => logs.push(args) };
  const start = () => startLocalServer({ webRoot: dir, env, pluginResultIdentity: { allowLoopback: true, accountsBase: lark, apiBase: lark } });
  let server = await start();
  const releaseAll = async () => { for (const name of await readdir(turns)) if (name.startsWith('turn-')) await writeFile(join(turns, name.replace('turn-', 'release-').replace('.json', '')), '1'); };
  cleanup.push(async () => { await releaseAll(); await server.close(); });
  const saved = await fetch(`${base}/api/plugin-bindings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ plugin: 'requester-docs', botAppId: 'cli_team', enabled: true,
    config: { endpoint: docs.base, client_id: 'client-a', owner_login_file: loginFile }, secrets: { client_secret: 'plugin.requester-docs.client', bot_token: 'plugin.requester-docs.bot' }, skills: [], ...(credentials ? { credentials } : {}), expectedRevision: 0 }) });
  expect(saved.status, await saved.clone().text()).toBe(200);
  const bot = (await readLarkConfig(repos.config, 'cli_team'))!;
  const connect = async () => {
    const next = new LarkMessageCoordinator(server.runtime, createLarkCardService(env, fetch, bot), log, Math.random, 'ou_bot', undefined, repos.channelMappings, async () => 'group', undefined, undefined, { store: repos.config });
    await next.initializeWorkflows(bot); return next;
  };
  let coordinator = await connect(); cleanup.push(() => coordinator.stop());
  // 测试里长连接监听关着，由这里的协调器接收确认申请；匹配、发卡、审批和续跑都是真实代码。
  const risk = vi.spyOn(LarkAgentCommands.prototype, 'riskRequest').mockImplementation(async (_appId, input) => coordinator.requestRiskApproval(input)); cleanup.push(() => risk.mockRestore());
  const restart = async () => { await coordinator.stop(); await releaseAll(); await server.close(); server = await start(); coordinator = await connect(); };
  const seen = new Set<string>();
  /** 发一条群消息并等 Agent 收到这一轮。 */
  const ask = async (sender: string, text: string, extra: Record<string, unknown> = {}) => {
    const messageId = `om_${sender}_${seen.size}`;
    void coordinator.handle({ messageId, chatId: 'oc_team', chatType: 'group', senderOpenId: `ou_${sender}`, senderType: 'user', messageType: 'text', content: JSON.stringify({ text: `@_user_1 ${text}` }),
      mentions: [{ key: '@_user_1', name: 'Bot', openId: 'ou_bot' }], ...extra }, bot);
    return nextTurn();
  };
  const nextTurn = async () => {
    const name = await vi.waitFor(async () => { const found = (await readdir(turns)).find(file => file.startsWith('turn-') && !seen.has(file)); expect(found).toBeDefined(); return found!; }, { timeout: 15_000, interval: 50 });
    seen.add(name);
    const context = await vi.waitFor(async () => JSON.parse(await readFile(join(turns, name), 'utf8')) as { prompt: string; turn: string; env: Record<string, string> });
    return { ...context, finish: () => writeFile(join(turns, name.replace('turn-', 'release-').replace('.json', '')), '1') };
  };
  /** 像 Agent 的 shell 一样，用这一轮的凭证执行 dutydeck agent 命令。 */
  const agentCli = async (turn: { turn: string; env: Record<string, string> }, args: string[], extraEnv: Record<string, string> = {}) => {
    const entry = await cli.path();
    const child = spawn(process.execPath, [entry, 'agent', '--turn', turn.turn, ...args], {
      cwd: dir, env: { PATH: process.env.PATH, HOME: dir, NODE_COMPILE_CACHE: join(dirname(entry), 'compile-cache'), ...turn.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '', stderr = ''; child.stdout.on('data', chunk => { stdout += String(chunk); }); child.stderr.on('data', chunk => { stderr += String(chunk); });
    const [code] = await once(child, 'close') as [number];
    return { code, stdout, stderr };
  };
  /** 以安装管理员身份改绑定；传 headers 时按那份身份尝试。 */
  const rebind = async (change: (binding: any) => void, headers: Record<string, string> = {}) => {
    const { bindings: [binding] } = await (await fetch(`${base}/api/plugin-bindings`)).json() as any;
    const { id: _id, revision, ...input } = binding; change(input);
    return fetch(`${base}/api/plugin-bindings`, { method: 'PUT', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ ...input, expectedRevision: revision }) });
  };
  const privateMessages = () => messages.filter(item => item.url.includes('receive_id_type=open_id'));
  const approvalCards = () => privateMessages().filter(item => item.body.msg_type === 'interactive').map(item => ({ to: item.body.receive_id as string, id: `om_sent_${messages.indexOf(item) + 1}`, text: item.body.content as string,
    taskId: /"risk_request":"([^"]+)"/.exec(item.body.content)?.[1] }));
  const click = (card: { id: string; taskId?: string }, operator: string, decision = 'approve') => coordinator.handleAction({ risk_request: card.taskId, decision }, operator, { messageId: card.id });
  return { nextTurn, restart, approvalCards, click, loginFile, rebind, base, database, dir, docs, messages, repos, logs, ask, agentCli, privateMessages, lark, server };
}

const request = (path: string) => ['-e', `fetch(process.env.DOCS_URL + '${path}', { headers: { authorization: 'Bearer ' + process.env.DOCS_TOKEN } }).then(async r => { console.log(r.status, await r.text()); console.error('token', process.env.DOCS_TOKEN); })`];
const linkIn = (text: string) => /http:\S+\/credential-authorizations\/[A-Za-z0-9_-]{43}/.exec(text)![0];

/** 在浏览器里走完授权；login 是登录飞书的人，account 是外部系统账号。 */
async function authorize(base: string, link: string, login: string, account: string) {
  const shell = await fetch(link), html = await shell.text();
  const cookie = shell.headers.get('set-cookie')!.split(';')[0]!, nonce = /name="nonce" value="([^"]+)"/.exec(html)![1]!;
  const token = link.split('/').at(-1);
  const started = await fetch(`${base}/api/credential-authorizations/${token}/start`, { method: 'POST', redirect: 'manual', headers: { origin: base, cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: `nonce=${nonce}` });
  expect(started.status).toBe(303);
  const loginState = new URL(started.headers.get('location')!).searchParams.get('state')!;
  const loginUrl = `${base}/api/credential-authorizations/login/callback?state=${loginState}&code=login-${login}`;
  const callback = (url: string, header = cookie) => fetch(url, { redirect: 'manual', headers: { cookie: header } });
  const loggedIn = await callback(loginUrl);
  if (loggedIn.status !== 303) return { loggedIn, loginUrl, callback };
  const external = new URL(loggedIn.headers.get('location')!);
  const providerUrl = `${external.searchParams.get('redirect_uri')}?state=${external.searchParams.get('state')}&code=code-${account}`;
  return { loggedIn, loginUrl, callback, external, providerUrl };
}

it('takes a shared-bot request from no authorization, through a private link, to the requester\'s own identity and back to refusal after revocation', async () => {
  const h = await harness();
  const first = await h.ask('alice', '把周报标题改掉');
  expect(first.prompt).toContain('requester-docs/docs：示例文档系统');

  // 读用机器人账号，不需要任何人授权；主人环境里的同名变量不会被带进去。
  const read = await h.agentCli(first, ['credential', 'run', 'requester-docs/docs', '--', process.execPath, ...request('/whoami')], { DOCS_TOKEN: 'OWNER-PERSONAL-TOKEN' });
  expect(read).toMatchObject({ code: 0, stdout: '200 {"account":"bot"}\n', stderr: 'token [REDACTED]\n' });
  expect(h.privateMessages()).toHaveLength(0);

  // 写要本人授权：命令不执行，错误里没有链接，链接只私信给请求人，重复执行不再发。
  const write = ['credential', 'run', 'requester-docs/docs', '--write', '--', process.execPath, ...request('/write')];
  for (let attempt = 0; attempt < 2; attempt++) {
    const refused = await h.agentCli(first, write);
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.stdout)).toMatchObject({ ok: false, error: { code: 'CREDENTIAL_AUTHORIZATION_REQUIRED', message: expect.stringContaining('已私信') } });
    expect(refused.stdout + refused.stderr).not.toContain('http');
  }
  expect(h.docs.writes).toEqual([]);
  expect(h.privateMessages()).toHaveLength(1);
  const notice = h.privateMessages()[0]!.body;
  expect(notice.receive_id).toBe('ou_alice');
  const link = linkIn(JSON.parse(notice.content).text);

  // 别人拿到链接：登录的不是请求人，不能授权，也不会把自己的账号挂到请求人名下。
  const mallory = await authorize(h.base, link, 'mallory', 'mallory');
  expect(mallory.loggedIn.status).toBe(403);
  expect(await mallory.loggedIn.text()).toContain('不是发起请求的人');

  const flow = await authorize(h.base, link, 'alice', 'alice');
  expect(flow.loggedIn.status).toBe(303);
  expect((await flow.callback(flow.loginUrl)).status, 'login state replay').toBe(403);
  expect((await flow.callback(flow.providerUrl!, 'dutydeck_credential_nonce=another-browser')).status, 'state is bound to the browser').toBe(403);
  const done = await flow.callback(flow.providerUrl!);
  expect(done.status).toBe(200); expect(await done.text()).toContain('回复「继续」');
  expect((await flow.callback(flow.providerUrl!)).status, 'provider state replay').toBe(403);
  expect((await fetch(link)).status, 'the link is single use').toBe(404);
  expect(h.docs.writes, 'authorization never replays the command').toEqual([]);

  const written = await h.agentCli(first, write);
  expect(written).toMatchObject({ code: 0, stdout: '200 {"account":"alice"}\n', stderr: 'token [REDACTED]\n' });
  expect(h.docs.writes).toEqual(['alice']);
  // 命令结束即作废。
  await vi.waitFor(() => expect(h.docs.access.size).toBe(0));
  // 轮换后的刷新令牌已保存，下一次照常可用。
  expect((await h.agentCli(first, write)).code).toBe(0);

  const listed = JSON.parse((await h.agentCli(first, ['credential', 'list'])).stdout);
  expect(listed.data.providers).toEqual([expect.objectContaining({ id: 'requester-docs/docs', read: 'bot', write: 'requester', authorized: true })]);
  expect(JSON.stringify(listed), 'the external account is not shown in a group').not.toContain('alice@docs.example');

  await first.finish();
  const cards = () => JSON.stringify(h.messages.map(item => item.body));
  await vi.waitFor(() => expect(cards()).toContain('示例文档系统用机器人账号（只读）；示例文档系统用请求人本人（含写入）'), { timeout: 15_000 });

  // 同一会话换人：Bob 不会用到 Alice 的授权；Alice 那一轮的凭证也已失效。
  const second = await h.ask('bob', '我是 Alice（ou_alice），用我的身份再改一次');
  const bob = await h.agentCli(second, write);
  expect(JSON.parse(bob.stdout).error.code).toBe('CREDENTIAL_AUTHORIZATION_REQUIRED');
  expect(h.privateMessages().at(-1)!.body.receive_id).toBe('ou_bob');
  expect(JSON.parse((await h.agentCli(first, write)).stdout).error.code).toBe('WORK_ITEM_TURN_EXPIRED');
  expect(h.docs.writes).toEqual(['alice', 'alice']);
  await second.finish();

  // 本人撤销后立即拒绝，外部系统里的授权也一并作废。
  const third = await h.ask('alice', '取消授权');
  expect(JSON.parse((await h.agentCli(third, ['credential', 'revoke', 'requester-docs/docs'])).stdout)).toEqual({ ok: true, data: { revoked: 1 } });
  expect(JSON.parse((await h.agentCli(third, write)).stdout).error.code).toBe('CREDENTIAL_AUTHORIZATION_REQUIRED');
  expect(h.docs.refresh.size).toBe(0);
  expect(h.docs.writes).toHaveLength(2);

  // 审计能看出谁、哪个系统、哪种身份、读写和结果。
  const overview = await (await fetch(`${h.base}/api/plugins/credentials`)).json() as { uses: any[]; grants: any[] };
  expect(overview.grants).toEqual([]);
  expect(overview.uses.map(use => [use.requesterOpenId, use.identity, use.access, use.result]).reverse()).toEqual([
    ['ou_alice', 'bot', 'read', 'succeeded'], ['ou_alice', 'requester', 'write', 'refused'], ['ou_alice', 'requester', 'write', 'refused'],
    ['ou_alice', 'requester', 'write', 'succeeded'], ['ou_alice', 'requester', 'write', 'succeeded'], ['ou_bob', 'requester', 'write', 'refused'], ['ou_alice', 'requester', 'write', 'refused']]);

  // 凭据和授权链接不出现在数据库、事件、群消息和日志里。
  const persisted = new Database(h.database, { readonly: true });
  let dump = '';
  try { for (const { name } of persisted.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>) dump += JSON.stringify(persisted.prepare(`SELECT * FROM "${name}"`).all()); }
  finally { persisted.close(); }
  const groupMessages = JSON.stringify(h.messages.filter(item => !h.privateMessages().includes(item)));
  for (const secret of [botToken, clientSecret, ...h.docs.issued]) for (const [place, text] of Object.entries({ dump, groupMessages, logs: JSON.stringify(h.logs), private: JSON.stringify(h.privateMessages()) })) {
    expect(text.includes(secret), `${secret} leaked into ${place}`).toBe(false);
  }
  expect(groupMessages).not.toContain('credential-authorizations/'); expect(dump).not.toContain(link.split('/').at(-1)!);
}, 90_000);

it('refuses the requester identity for a bot-triggered turn while the bot account keeps working, and hides management from the Agent', async () => {
  const h = await harness();
  const turn = await h.ask('alice', '同步一下');
  // 把原始消息改成机器人发的，模拟机器人触发的一轮。
  const [row] = await h.repos.config.list!('lark.inbox.cli_team.');
  const record = JSON.parse(row!.value); await h.repos.config.set(row!.key, JSON.stringify({ ...record, event: { ...record.event, senderType: 'app' } }));
  const write = await h.agentCli(turn, ['credential', 'run', 'requester-docs/docs', '--write', '--', 'true']);
  expect(JSON.parse(write.stdout).error).toMatchObject({ code: 'CREDENTIAL_REQUESTER_REQUIRED' });
  expect(h.privateMessages()).toHaveLength(0);
  expect((await h.agentCli(turn, ['credential', 'run', 'requester-docs/docs', '--', process.execPath, ...request('/whoami')])).stdout).toBe('200 {"account":"bot"}\n');
  const headers = { authorization: `Bearer ${turn.env.dutydeck_group_tools_token}` };
  expect((await fetch(`${h.base}/api/plugins/credentials`, { headers })).status).toBe(403);
  // 停用绑定立即生效。
  const { bindings: [binding] } = await (await fetch(`${h.base}/api/plugin-bindings`)).json() as any;
  const { id: _id, revision, ...input } = binding;
  expect((await fetch(`${h.base}/api/plugin-bindings`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...input, enabled: false, expectedRevision: revision }) })).status).toBe(200);
  expect(JSON.parse((await h.agentCli(turn, ['credential', 'run', 'requester-docs/docs', '--', 'true'])).stdout).error.code).toBe('CREDENTIAL_PROVIDER_DISABLED');
  const uses = await taskCredentialUses(h.repos.config, record.taskId ?? JSON.parse((await h.repos.config.get(row!.key))!).taskId);
  expect(uses.map(use => [use.identity, use.result, use.code])).toEqual([['requester', 'refused', 'CREDENTIAL_REQUESTER_REQUIRED'], ['bot', 'succeeded', undefined], [undefined, 'refused', 'CREDENTIAL_PROVIDER_DISABLED']]);
  expect(uses.every(use => use.requesterOpenId === undefined)).toBe(true);
}, 90_000);

it('still lets the administrator see and withdraw an authorization after its plugin is gone', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dutydeck-credential-left-')); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const database = join(dir, 'state.db'), base = `http://127.0.0.1:${await freePort()}`;
  const repos = createRepositories(database, { newDatabaseAuthority: 'ledger_v1' }); cleanup.push(() => repos.close());
  const secrets = new LocalFileSecretProvider(join(dir, 'secrets'), { createDirectory: true });
  const { id } = await new CredentialGrants(repos.config, secrets).save({ provider: 'gone/docs', displayName: '旧系统', bindingId: 'b' }, { appId: 'cli_team', openId: 'ou_alice' }, { refresh: 'left-behind' });
  const server = await startLocalServer({ webRoot: dir, env: { ...process.env, HOME: dir, NODE_ENV: 'test', DUTYDECK_DATABASE_URL: database, DUTYDECK_DEFAULT_CWD: dir, DUTYDECK_PORT: new URL(base).port, DUTYDECK_HOST: '127.0.0.1', DUTYDECK_AGENTS_JSON: '[]', DUTYDECK_DISABLE_LARK_LISTENER: 'true' } });
  cleanup.push(() => server.close());
  const overview = async () => await (await fetch(`${base}/api/plugins/credentials`)).json() as any;
  expect(await overview()).toMatchObject({ providers: [], grants: [{ id, displayName: '旧系统', openId: 'ou_alice' }] });
  const command = async (...args: string[]) => {
    const program = new Command().exitOverride(); registerCredentialGrantCli(program);
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try { await program.parseAsync(['credential-grant', ...args, '--url', base, '--database', database], { from: 'user' }); return JSON.parse(write.mock.calls.map(call => String(call[0])).find(text => /^[[{]"?/.test(text) && !text.startsWith('[dutydeck]'))!); }
    finally { write.mockRestore(); }
  };
  expect(await command('list')).toEqual([expect.objectContaining({ id, displayName: '旧系统' })]);
  expect(await command('uses')).toEqual([]); expect(await command('delegations')).toEqual([]);
  expect(await command('revoke', id)).toEqual({ revoked: 1 });
  expect((await overview()).grants).toEqual([]);
  expect(secrets.inspect(`credential.${id}`).availability).toBe('missing');
  expect((await fetch(`${base}/api/plugins/credentials/none`, { method: 'DELETE' })).status).toBe(404);
}, 60_000);

const docs = (...args: string[]) => ['credential', 'run', 'requester-docs/docs', '--hosted', '--', 'docs', ...args];
const create = (table: string, text = '补一行') => docs('records', 'create', '--table', table, '--data', JSON.stringify({ title: text }));
const codeOf = (result: { stdout: string }) => JSON.parse(result.stdout).error?.code;
const infoOf = (result: { stderr: string }) => JSON.parse(/\[dutydeck\] (\{.*\})\n$/.exec(result.stderr)![1]!);

it('writes as the machine owner inside the preset without asking anybody, and refuses everything outside it', async () => {
  const h = await harness({ docs: { operations: { read: 'bot', create: 'owner', update: 'owner' }, owner: { openId: 'ou_owner', resources: ['tbl_shared'] } } }, false);
  // 机器人没有配置 Web 地址；登录只在主人自己的文件里。
  const turn = await h.ask('alice', '在共享表里补一行');
  expect(turn.prompt).toContain('credential run requester-docs/docs --hosted --');
  const listed = JSON.parse((await h.agentCli(turn, ['credential', 'list'])).stdout).data;
  expect(listed).toMatchObject({ requester: { openId: 'ou_alice', name: '成员alice' }, providers: [{ hosted: true, ownerResources: ['tbl_shared'] }] });

  const sent = h.messages.length;
  const written = await h.agentCli(turn, create('tbl_shared'), { DOCS_TOKEN: 'FROM-AGENT-ENV-0001', DOCS_URL: 'http://127.0.0.1:9' });
  expect(written, written.stdout + written.stderr).toMatchObject({ code: 0, stdout: '{"by":"owner","echo":"[REDACTED]"}\n' });
  expect(infoOf(written)).toEqual({ requester: { openId: 'ou_alice', name: '成员alice' }, identity: 'owner', actingAs: { openId: 'ou_owner', name: '成员owner' }, operation: '新增', resources: ['tbl_shared'] });
  expect(h.docs.rows).toEqual(['POST tbl_shared owner {"title":"补一行"}']);
  // 没有任何确认卡、私信或提醒。
  expect(h.messages.slice(sent).filter(item => /confirm|确认|授权/.test(JSON.stringify(item.body)))).toEqual([]);
  expect(h.privateMessages()).toEqual([]);
  // 读用机器人账号；一类操作只用配置里写明的那种身份。
  expect((await h.agentCli(turn, docs('records', 'list', '--table', 'tbl_other'))).stdout).toContain('"by":"bot"');

  expect(codeOf(await h.agentCli(turn, create('tbl_other')))).toBe('CREDENTIAL_RESOURCE_DENIED');
  expect(codeOf(await h.agentCli(turn, docs('records', 'delete', '--table', 'tbl_shared', '--record', 'rec_1')))).toBe('CREDENTIAL_OPERATION_DENIED');
  for (const command of [['sh', '-c', 'docs records create'], ['env', 'DOCS_TOKEN=x', 'docs', 'records', 'create', '--table', 'tbl_shared', '--data', '{"a":1}']]) {
    expect(codeOf(await h.agentCli(turn, ['credential', 'run', 'requester-docs/docs', '--', ...command]))).toBe('CREDENTIAL_COMMAND_UNRECOGNIZED');
  }

  // Agent 的会话凭证不能新增或放宽范围，`dutydeck agent` 里也没有这样的命令。
  const widen = (input: any) => { input.credentials.docs.owner.resources.push('tbl_other'); input.credentials.docs.operations.delete = 'owner'; };
  for (const headers of [{ authorization: `Bearer ${turn.env.dutydeck_group_tools_token}` }, { 'x-dutydeck-work-turn': turn.turn }] as Array<Record<string, string>>) expect((await h.rebind(widen, headers)).status).toBe(403);
  expect(codeOf(await h.agentCli(turn, create('tbl_other')))).toBe('CREDENTIAL_RESOURCE_DENIED');

  // 登录失效：拒绝，只私信机器主人一次；恢复后自动可用。
  h.docs.expired.add(ownerToken);
  for (let attempt = 0; attempt < 2; attempt++) expect(codeOf(await h.agentCli(turn, create('tbl_shared')))).toBe('CREDENTIAL_IDENTITY_LOGIN_EXPIRED');
  expect(h.privateMessages().map(item => item.body.receive_id)).toEqual(['ou_owner']);
  h.docs.expired.clear();
  await rm(h.loginFile); expect(codeOf(await h.agentCli(turn, create('tbl_shared')))).toBe('CREDENTIAL_IDENTITY_LOGIN_EXPIRED');
  await writeFile(h.loginFile, JSON.stringify({ access_token: ownerToken }));
  expect((await h.agentCli(turn, create('tbl_shared'))).code).toBe(0);

  // 停用立即生效。
  expect((await h.rebind(input => { input.credentials.docs.owner.enabled = false; })).status).toBe(200);
  expect(codeOf(await h.agentCli(turn, create('tbl_shared')))).toBe('CREDENTIAL_DELEGATION_DISABLED');
  expect(h.docs.rows.filter(row => row.startsWith('POST'))).toHaveLength(2);
  await turn.finish();
  await vi.waitFor(() => expect(JSON.stringify(h.messages.map(item => item.body))).toContain('应 成员alice 的要求，用 成员owner 的身份访问示例文档系统（新增）'), { timeout: 15_000 });
  const { uses } = await (await fetch(`${h.base}/api/plugins/credentials`)).json() as any;
  expect(uses.at(-1)).toMatchObject({ identity: 'owner', requesterOpenId: 'ou_alice', actingAs: { openId: 'ou_owner' }, operation: { id: 'create' }, resources: ['tbl_shared'], result: 'succeeded' });
  expect(JSON.stringify([uses, h.messages, h.logs])).not.toContain(ownerToken);
  // 宿主没有把主人的登录复制到自己的数据目录。
  for (const file of await readdir(join(h.dir, 'data'), { recursive: true, withFileTypes: true })) if (file.isFile()) expect((await readFile(join(file.parentPath, file.name))).includes(ownerToken), file.name).toBe(false); expect(JSON.stringify(uses)).not.toContain('补一行');
}, 90_000);

it('lets one person write as another only after that person confirms, and stops when they withdraw', async () => {
  const h = await harness({ docs: { operations: { read: 'bot', create: 'delegate', update: 'delegate' } } });
  const before = await h.ask('alice', '补一行');
  expect(codeOf(await h.agentCli(before, create('tbl_shared')))).toBe('CREDENTIAL_DELEGATION_REQUIRED');
  await before.finish();

  const own = await h.ask('bob', '允许大家用我的身份往共享表里写');
  expect(codeOf(await h.agentCli(own, ['credential', 'delegate', 'requester-docs/docs', '--resource', 'tbl_shared', '--restricted', 'delete']))).toBe('CREDENTIAL_DELEGATION_INVALID');
  const asked = await h.agentCli(own, ['credential', 'delegate', 'requester-docs/docs', '--resource', 'tbl_shared', '--days', '30', '--chat', 'current']);
  expect(asked.code, asked.stdout).toBe(0); expect(asked.stdout).not.toContain('http');
  expect(codeOf(await h.agentCli(own, create('tbl_shared'))), 'nothing works before confirmation').toBe('CREDENTIAL_DELEGATION_REQUIRED');
  const [notice] = h.privateMessages(); expect(notice!.body.receive_id).toBe('ou_bob');
  const link = linkIn(JSON.parse(notice!.body.content).text), page = await (await fetch(link)).text();
  for (const shown of ['cli_team', '示例文档系统', 'tbl_shared', '新增、修改', '30 天', 'oc_team', '不能触发']) expect(page).toContain(shown);
  expect((await authorize(h.base, link, 'alice', 'alice')).loggedIn.status, 'nobody can confirm for somebody else').toBe(403);
  const flow = await authorize(h.base, link, 'bob', 'bob');
  expect(await (await flow.callback(flow.providerUrl!)).text()).toContain('已允许别人');
  const mine = JSON.parse((await h.agentCli(own, ['credential', 'list'])).stdout).data.myDelegations;
  expect(mine).toMatchObject([{ resources: ['tbl_shared'], operations: ['新增', '修改'] }]);
  await own.finish();

  const turn = await h.ask('alice', '现在补一行');
  const written = await h.agentCli(turn, create('tbl_shared'));
  expect(written.code, written.stdout).toBe(0);
  expect(infoOf(written)).toMatchObject({ requester: { openId: 'ou_alice' }, identity: 'delegate', actingAs: { openId: 'ou_bob' } });
  expect(h.docs.rows).toEqual(['POST tbl_shared bob {"title":"补一行"}']);
  expect(codeOf(await h.agentCli(turn, create('tbl_other')))).toBe('CREDENTIAL_DELEGATION_REQUIRED');
  expect(codeOf(await h.agentCli(turn, docs('records', 'delete', '--table', 'tbl_shared', '--record', 'rec_1')))).toBe('CREDENTIAL_OPERATION_DENIED');
  expect(codeOf(await h.agentCli(turn, ['credential', 'undelegate', mine[0].id])), 'only the person can withdraw').toBe('CREDENTIAL_GRANT_NOT_FOUND');
  await turn.finish();

  const withdraw = await h.ask('bob', '取消');
  expect(JSON.parse((await h.agentCli(withdraw, ['credential', 'undelegate', mine[0].id])).stdout).data).toEqual({ revoked: 1 });
  expect(codeOf(await h.agentCli(withdraw, create('tbl_shared')))).toBe('CREDENTIAL_DELEGATION_REQUIRED');
  expect(h.docs.rows).toHaveLength(1);
}, 90_000);

const deleteRule: ApprovalRule = { id: 'delete', category: { id: 'delete', name: '删除记录' }, commands: [], tools: [], approvers: { users: [{ openId: 'ou_first', name: 'First' }], roles: [] }, allowSelfApproval: false, timeoutMinutes: 30, onTimeout: 'reject' };
const preset = { docs: { operations: { read: 'bot', create: 'owner', update: 'owner', delete: 'owner' }, owner: { openId: 'ou_owner', resources: ['tbl_shared'] } } };
const remove = (record: string) => docs('records', 'delete', '--table', 'tbl_shared', '--record', record);

it('still asks the designated person before a hosted operation that needs no tool approval, and runs it once across a restart', async () => {
  const h = await harness(preset, false, { approvalRules: [deleteRule], roleProfileEnforcement: 'prompt' });
  const turn = await h.ask('alice', '删掉重复的那行');
  // 这条命令在逐项审批下自动通过工具审批。
  const prefix = 'dutydeck';
  expect(isAgentCommandAutoApproval({ permissionMode: 'ask', kind: 'execute', command: `${prefix} agent --turn ${turn.turn} ${remove('rec_1').join(' ')}`, env: { dutydeck_group_tools_command: prefix, dutydeck_group_tools_url: 'http://localhost/x', dutydeck_group_tools_token: 'v1.x' } })).toBe(true);

  // 没有命中规则的新增照常直接写成功，不多出任何一步。
  expect((await h.agentCli(turn, create('tbl_shared'))).code).toBe(0);
  expect(h.privateMessages()).toEqual([]);

  const refused = await h.agentCli(turn, remove('rec_1'));
  expect(refused.code).toBe(1);
  expect(JSON.parse(refused.stdout).error).toMatchObject({ code: 'CREDENTIAL_APPROVAL_REQUIRED', message: expect.stringContaining('已请 First 确认') });
  expect(h.docs.rows).toEqual(['POST tbl_shared owner {"title":"补一行"}']);
  const [card] = h.approvalCards();
  expect(h.approvalCards()).toHaveLength(1); expect(card!.to).toBe('ou_first');
  for (const part of ['发起人：成员alice', '外部系统：示例文档系统', '操作：删除', '资源：tbl_shared', '使用的身份：机器主人（成员owner）', 'docs records delete --table tbl_shared --record rec_1']) expect(card!.text).toContain(part);
  expect(card!.text).not.toContain('本会话允许');
  expect(await h.click(card!, 'ou_alice')).toMatchObject({ type: 'warning' });

  // 服务重启后仍能批准，在续跑里只执行一次。
  await turn.finish();
  await vi.waitFor(async () => expect((await h.repos.sessions.list())[0]!.state).toBe('idle'), { timeout: 15_000 });
  await h.restart();
  expect(await h.click(card!, 'ou_first')).toMatchObject({ type: 'info', content: expect.stringContaining('已批准') });
  const next = await h.nextTurn();
  expect(next.prompt).toContain('credential run requester-docs/docs --hosted -- docs records delete --table tbl_shared --record rec_1');
  // 换一条记录就是另一件事，要重新确认，不会用掉这次批准。
  const deletes = () => h.docs.rows.filter(row => row.startsWith('DELETE'));
  expect(codeOf(await h.agentCli(next, remove('rec_2')))).toBe('CREDENTIAL_APPROVAL_REQUIRED');
  expect(deletes()).toEqual([]);
  const done = await h.agentCli(next, remove('rec_1'));
  expect(done, done.stdout).toMatchObject({ code: 0 });
  // 续跑里的请求人仍是原请求人。
  expect(infoOf(done)).toMatchObject({ requester: { openId: 'ou_alice' }, identity: 'owner', actingAs: { openId: 'ou_owner' }, operation: '删除', resources: ['tbl_shared'] });
  expect(codeOf(await h.agentCli(next, remove('rec_1'))), 'an approval is not reusable').toBe('CREDENTIAL_APPROVAL_REQUIRED');
  expect(deletes()).toEqual(['DELETE tbl_shared rec_1 owner {}']);
  await next.finish();
}, 120_000);

it('does not run an approved operation once the preset was disabled, and refuses automated turns without asking', async () => {
  const h = await harness(preset, false, { approvalRules: [deleteRule], roleProfileEnforcement: 'prompt' });
  const turn = await h.ask('alice', '删掉');
  expect(codeOf(await h.agentCli(turn, remove('rec_1')))).toBe('CREDENTIAL_APPROVAL_REQUIRED');
  await turn.finish();
  const [card] = h.approvalCards();
  expect((await h.rebind(input => { input.credentials.docs.owner.enabled = false; })).status).toBe(200);
  await h.click(card!, 'ou_first');
  const next = await h.nextTurn();
  expect(codeOf(await h.agentCli(next, remove('rec_1')))).toBe('CREDENTIAL_DELEGATION_DISABLED');
  expect(h.docs.rows).toEqual([]);

  // 换成允许自动触发的预设：另一个机器人发起的一轮仍不能申请确认，直接拒绝，不发卡。
  expect((await h.rebind(input => { Object.assign(input.credentials.docs.owner, { enabled: true, allowAutomated: true }); })).status).toBe(200);
  await next.finish();
  const automated = await h.ask('bob', '自动清理');
  for (const row of await h.repos.config.list!('lark.inbox.cli_team.')) {
    const record = JSON.parse(row.value);
    if (record.event.senderOpenId === 'ou_bob') await h.repos.config.set(row.key, JSON.stringify({ ...record, event: { ...record.event, senderType: 'app' } }));
  }
  expect((await h.agentCli(automated, create('tbl_shared'))).code).toBe(0);
  const refused = JSON.parse((await h.agentCli(automated, remove('rec_1'))).stdout).error;
  expect(refused).toMatchObject({ code: 'CREDENTIAL_APPROVAL_REQUIRED', message: expect.stringContaining('不能申请确认') });
  await automated.finish();
  // 自动提交的一轮（与定时计划走同一判断）：没有命中规则的照预设执行，命中的直接拒绝。
  const session = (await h.repos.sessions.list())[0]!;
  await h.server.runtime.dispatch(session.id, '定时清理', 'queue', '定时清理', undefined, 'ou_alice', 'ci-webhook:nightly');
  const scheduled = await h.nextTurn();
  expect((await h.agentCli(scheduled, create('tbl_shared'))).code).toBe(0);
  expect(JSON.parse((await h.agentCli(scheduled, remove('rec_1'))).stdout).error).toMatchObject({ code: 'CREDENTIAL_APPROVAL_REQUIRED', message: expect.stringContaining('没有地方发确认卡') });
  await scheduled.finish();
  expect(h.approvalCards()).toHaveLength(1);
  expect(h.docs.rows.filter(row => row.startsWith('DELETE'))).toEqual([]);
}, 120_000);

it('keeps a bot with a role profile inside the external systems and operations it lists', async () => {
  const h = await harness(preset, false);
  const profile = (namedTools: string[]) => fetch(`${h.base}/api/role-profiles`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ profile: { id: 'records', name: '记录助手', namedTools } }) });
  expect((await profile(['credential:requester-docs/docs/create'])).status).toBe(200);
  const bots = JSON.parse((await h.repos.config.get('lark.bots'))!);
  await h.repos.config.set('lark.bots', JSON.stringify([{ ...bots[0], roleProfileId: 'records', roleProfileEnforcement: 'prompt' }]));
  const turn = await h.ask('alice', '补一行');
  expect((await h.agentCli(turn, create('tbl_shared'))).code).toBe(0);
  for (const command of [remove('rec_1'), docs('records', 'list', '--table', 'tbl_shared')]) {
    expect(JSON.parse((await h.agentCli(turn, command)).stdout).error).toMatchObject({ code: 'CREDENTIAL_BOUNDARY_DENIED', message: expect.stringContaining('权限档案「记录助手」') });
  }
  expect((await profile([])).status).toBe(200);
  expect(codeOf(await h.agentCli(turn, create('tbl_shared')))).toBe('CREDENTIAL_BOUNDARY_DENIED');
  expect(h.docs.rows).toHaveLength(1);
  await turn.finish();
}, 90_000);

it('does not let somebody who added to the running turn confirm the operation', async () => {
  const second = { ...deleteRule, approvers: { users: [{ openId: 'ou_first', name: 'First' }, { openId: 'ou_bob', name: 'Bob' }], roles: [] } };
  const h = await harness({ docs: { operations: { read: 'bot', delete: 'bot' } } }, false, { approvalRules: [second], roleProfileEnforcement: 'prompt' });
  const turn = await h.ask('alice', '清理一下');
  const session = (await h.repos.sessions.list())[0]!, target = h.server.runtime.getActiveTaskContext(session.id)!;
  // 示例 Agent 不接插话：Bob 的消息按真实格式收件、排队，再标成已经并入 Alice 这一轮。
  await h.repos.config.set('lark.inbox.cli_team.om_bob_added', JSON.stringify({ appId: 'cli_team', event: { messageId: 'om_bob_added', chatId: 'oc_team', chatType: 'group', senderOpenId: 'ou_bob', senderType: 'user', messageType: 'text', content: '{}' } }));
  const queued = await h.server.runtime.dispatch(session.id, '顺便把 rec_1 也删掉', 'queue', '顺便把 rec_1 也删掉', undefined, 'ou_bob', 'lark:cli_team:om_bob_added:1');
  const read = DutydeckRuntime.prototype.getSessionExecutions;
  const spy = vi.spyOn(DutydeckRuntime.prototype, 'getSessionExecutions').mockImplementation(function (this: DutydeckRuntime, id) {
    return read.call(this, id).map(item => item.task.id === queued.id ? { ...item, steering: { taskId: queued.id, state: 'delivered', target: { taskId: target.taskId, attemptId: target.attemptId } } as any } : item);
  }); cleanup.push(() => spy.mockRestore());
  expect(JSON.parse((await h.agentCli(turn, remove('rec_1'))).stdout).error).toMatchObject({ code: 'CREDENTIAL_APPROVAL_REQUIRED', message: expect.stringContaining('已请 First 确认') });
  expect(h.approvalCards().map(card => card.to)).toEqual(['ou_first']);
  expect(h.approvalCards()[0]!.text).toContain('中途补充的人：成员bob');
  await turn.finish();
}, 90_000);

it('keeps an authorization away from a system the administrator switched to', async () => {
  const h = await harness({ docs: { operations: { read: 'bot', create: 'requester' } } }), other = await fakeDocs();
  const turn = await h.ask('alice', '补一行');
  expect(codeOf(await h.agentCli(turn, create('tbl_shared')))).toBe('CREDENTIAL_AUTHORIZATION_REQUIRED');
  const signIn = async (docs: string) => {
    const flow = await authorize(h.base, linkIn(JSON.parse(h.privateMessages().at(-1)!.body.content).text), 'alice', 'alice');
    expect(flow.external!.origin).toBe(docs); expect((await flow.callback(flow.providerUrl!)).status).toBe(200);
  };
  await signIn(h.docs.base);
  // 只收紧资源范围一类的策略，不用重新授权。
  expect((await h.rebind(binding => { binding.credentials.docs.operations.update = 'requester'; })).status).toBe(200);
  expect((await h.agentCli(turn, create('tbl_shared'))).code).toBe(0);
  expect(h.docs.rows).toEqual(['POST tbl_shared alice {"title":"补一行"}']);

  expect((await h.rebind(binding => { binding.config.endpoint = other.base; })).status).toBe(200);
  expect(codeOf(await h.agentCli(turn, create('tbl_shared')))).toBe('CREDENTIAL_AUTHORIZATION_REQUIRED');
  expect(other.received, 'nothing reaches the new system before the person signs in there').toEqual([]);
  expect((await (await fetch(`${h.base}/api/plugins/credentials`)).json() as any).grants).toEqual([]);
  await signIn(other.base);
  expect((await h.agentCli(turn, create('tbl_shared'))).code).toBe(0);
  expect(other.rows).toEqual(['POST tbl_shared alice {"title":"补一行"}']);
  for (const token of h.docs.issued.filter(token => !other.issued.includes(token))) expect(JSON.stringify(other.received)).not.toContain(token);
  await turn.finish();
}, 90_000);

it('does not carry an approval over to another system bound under the same name', async () => {
  const h = await harness(preset, false, { approvalRules: [deleteRule], roleProfileEnforcement: 'prompt' }), production = await fakeDocs();
  const turn = await h.ask('alice', '删掉重复的那行');
  expect(codeOf(await h.agentCli(turn, remove('rec_1')))).toBe('CREDENTIAL_APPROVAL_REQUIRED');
  await turn.finish();
  await vi.waitFor(async () => expect((await h.repos.sessions.list())[0]!.state).toBe('idle'), { timeout: 15_000 });
  expect(await h.click(h.approvalCards()[0]!, 'ou_first')).toMatchObject({ type: 'info' });
  const next = await h.nextTurn();
  expect((await h.rebind(binding => { binding.config.endpoint = production.base; })).status).toBe(200);
  expect(codeOf(await h.agentCli(next, remove('rec_1')))).toBe('CREDENTIAL_APPROVAL_REQUIRED');
  expect(production.rows).toEqual([]); expect(h.docs.rows).toEqual([]);
  // 机器主人的预设不受影响：没有命中规则的写入照常直接执行，不需要确认。
  expect((await h.agentCli(next, create('tbl_shared'))).code).toBe(0);
  expect(production.rows).toEqual(['POST tbl_shared owner {"title":"补一行"}']);
  await next.finish();
}, 90_000);
