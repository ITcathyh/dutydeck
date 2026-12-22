// 从真实服务的 HTTP 接口保存巡检，一直走到飞书客户端发出预览；只有飞书是本地桩。
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { agentConfigSchema } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';
import { PluginStore } from '../plugins/store.js';
import { startLocalServer } from '../service.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
async function body(request: IncomingMessage) { const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk)); try { return JSON.parse(Buffer.concat(chunks).toString()) as Record<string, any>; } catch { return {}; } }

it('保存后只把预览私信给负责人，来源列表里有已绑定的插件；群外的人不能当负责人', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dutydeck-followup-service-')); cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const sent: Array<{ url: string; body: Record<string, any> }> = [];
  const lark = createServer(async (request, response) => {
    const url = request.url!, payload = await body(request); response.setHeader('content-type', 'application/json');
    const reply = (data: unknown, extra = {}) => response.end(JSON.stringify({ code: 0, data, ...extra }));
    if (url.includes('/auth/')) return void reply({}, { tenant_access_token: 'synthetic', expire: 3600 });
    if (/\/chats\/oc_team\/members/.test(url)) return void reply({ items: [{ member_id: 'ou_admin', name: '管理员', tenant_key: 't' }], has_more: false });
    if (/\/im\/v1\/chats(\?|$)/.test(url)) return void reply({ items: [{ chat_id: 'oc_team', name: '值班群', external: false }], has_more: false });
    if (/\/chats\/oc_team(\?|$)/.test(url)) return void reply({ name: '值班群', external: false, chat_mode: 'group', chat_status: 'normal' });
    if (/\/bot\/v3\/info/.test(url)) return void reply({}, { bot: { open_id: 'ou_bot', app_name: 'Bot' } });
    if (request.method === 'POST' && url.includes('/im/v1/messages')) { sent.push({ url, body: payload }); return void reply({ message_id: `om_${sent.length}`, chat_id: 'oc_private' }); }
    reply({ items: [], has_more: false });
  });
  lark.listen(0, '127.0.0.1'); await once(lark, 'listening'); cleanups.push(() => { lark.closeAllConnections(); lark.close(); });
  const probe = createNetServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening'); const { port } = probe.address() as AddressInfo; await new Promise(done => probe.close(done));
  const data = join(dir, 'data'), database = join(data, 'state.db'), base = `http://127.0.0.1:${port}`;
  await new PluginStore(data).install(resolve(import.meta.dirname, '../../../../examples/plugins/team-todos'), { yes: true });
  const repos = createRepositories(database, { newDatabaseAuthority: 'ledger_v1' }); cleanups.push(() => repos.close());
  await repos.config.set('lark.bots', JSON.stringify([{ appId: 'cli_team', appSecret: 'synthetic-secret', listening: true, workspace: dir, defaultAgentId: 'agent', allowedUsers: [], allowedEmails: [], riskControlMode: 'off', permissionMode: 'full-trust', fullTrustConfirmed: true }]));
  const agent = agentConfigSchema.parse({ id: 'agent', name: 'Agent', command: process.execPath, cwd: dir, protocol: 'pipe' });
  const larkBase = `http://127.0.0.1:${(lark.address() as AddressInfo).port}`;
  const server = await startLocalServer({ webRoot: dir, env: { ...process.env, HOME: dir, NODE_ENV: 'test', DUTYDECK_DATABASE_URL: database, DUTYDECK_DEFAULT_CWD: dir, DUTYDECK_PORT: String(port), DUTYDECK_HOST: '127.0.0.1', DUTYDECK_AGENTS_JSON: JSON.stringify([agent]), DUTYDECK_DISABLE_LARK_LISTENER: 'true', LARK_OPEN_API_BASE_URL: larkBase, LARK_API_QPS: '1000', LARK_API_BURST: '1000', LARK_API_RETRY_MAX_ATTEMPTS: '0' } });
  cleanups.push(() => server.close());
  const url = `${base}/api/lark/groups/cli_team/oc_team/followup-patrol`;
  const call = async (method: string, target: string, payload?: unknown) => { const response = await fetch(target, { method, ...(payload ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) } : {}) }); return { status: response.status, body: await response.json() as any }; };

  expect((await call('GET', url)).body).toMatchObject({ patrol: { state: 'none', sources: [{ id: 'local' }] } });
  expect(await call('PUT', `${base}/api/plugin-bindings`, { plugin: 'team-todos', botAppId: 'cli_team', chatId: 'oc_team', enabled: true, config: { file: join(dir, 'todos.json') }, secrets: {}, skills: [], expectedRevision: 0 })).toMatchObject({ status: 200 });
  expect((await call('GET', url)).body.patrol.sources).toMatchObject([{ id: 'local' }, { id: 'team-todos/todos', writable: false }]);
  expect(await call('PUT', url, { expectedRevision: 0, settings: { responsible: { openId: 'ou_outsider' } } })).toMatchObject({ status: 400, body: { error: { code: 'FOLLOWUP_RESPONSIBLE_INVALID' } } });
  const saved = await call('PUT', url, { expectedRevision: 0, settings: { responsible: { openId: 'ou_admin' } } }); expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  await vi.waitFor(async () => expect((await call('GET', url)).body.patrol).toMatchObject({ state: 'preview', lastRun: { outcome: 'sent' } }), { timeout: 10_000, interval: 50 });
  expect(sent).toHaveLength(1); expect(sent[0]!.url).toContain('receive_id_type=open_id'); expect(sent[0]!.body.receive_id).toBe('ou_admin'); expect(sent[0]!.body.content).toContain('开始发到群里'); expect(sent[0]!.body.content).toContain('值班群');
});
