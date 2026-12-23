// 外部群固定用本群记忆的服务装配回归：群上下文里的记忆背景和 Web 记忆管理，用真实 startLocalServer 的接线。
import { configureRuntime } from '../../../../tests/support/runtime-construction.js';
import { expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createRepositories } from '@dutydeck/storage';
import { agentConfigSchema } from '@dutydeck/shared';
import { startLocalServer } from '../service.js';
import { larkBotsConfigKey } from '../bots/config.js';
import { chatFactsKey } from '../bots/group-facts.js';
import { createCollaborationIntegration } from '../lark/integration/collaboration.js';
import { larkMemoryScope } from './scope.js';
import { LarkMemoryStore } from './store.js';

vi.mock('../lark/integration/collaboration.js', async importOriginal => {
  const original = await importOriginal<typeof import('../lark/integration/collaboration.js')>();
  return { ...original, createCollaborationIntegration: vi.fn(original.createCollaborationIntegration) };
});

it('switches the group context memory and the Web memory pool to the own pool as soon as the group is marked external', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dutydeck-external-memory-'));
  const database = join(root, 'state.db');
  const port = await new Promise<number>((resolve, reject) => {
    const server = createServer(); server.once('error', reject); server.listen(0, '127.0.0.1', () => { const { port } = server.address() as { port: number }; server.close(() => resolve(port)); });
  });
  // 假飞书：群详情默认读不到，之后改成返回内部群。
  let chat: Record<string, unknown> | undefined;
  const lark = createServer(async (request, response) => {
    const { pathname } = new URL(request.url!, 'http://lark.invalid');
    const body = pathname.includes('tenant_access_token') ? { code: 0, tenant_access_token: 'synthetic', expire: 7200 }
      : pathname === '/open-apis/im/v1/chats/oc_ext' && chat ? { code: 0, data: chat } : undefined;
    response.writeHead(body ? 200 : 400, { 'content-type': 'application/json' }).end(JSON.stringify(body ?? { code: 99991672, msg: 'no permission' }));
  });
  await new Promise<void>(resolve => lark.listen(0, '127.0.0.1', resolve));
  const repos = createRepositories(database, { newDatabaseAuthority: 'ledger_v1' });
  const at = new Date().toISOString();
  await repos.config.set(larkBotsConfigKey, JSON.stringify([{ appId: 'cli_bot', appSecret: 'synthetic', name: 'Bot', defaultAgentId: 'fake', memoryEnabled: true, listening: false }]));
  const store = new LarkMemoryStore(repos.config);
  await store.add(larkMemoryScope('cli_bot', 'oc_ext', 'group'), { content: '各群共用的发布约定', source: 'user', chatId: 'oc_ext' });
  await store.add(larkMemoryScope('cli_bot', 'oc_else', 'group'), { content: '别的群的报价规则', source: 'user', chatId: 'oc_else' });
  await store.add(larkMemoryScope('cli_bot', 'oc_ext', 'group', 'per-group'), { content: '本群自己的称呼习惯', source: 'user', chatId: 'oc_ext' });
  configureRuntime.mockImplementationOnce(options => {
    options.launchContext!.probe = () => ({ protocol: 'acp', available: true, pause: false, resume: true });
    options.launchContext!.driverFactory = () => ({ isIdle: () => true, hasBackgroundWork: () => false, start: async () => {}, resume: async () => {}, stop: async () => {}, isStopped: async () => true, interrupt: async () => {}, send: async () => {} });
  });
  const service = await startLocalServer({ webRoot: root, env: { PATH: process.env.PATH, HOME: root, NODE_ENV: 'test', DUTYDECK_HOST: '127.0.0.1', DUTYDECK_PORT: String(port), DUTYDECK_DEFAULT_CWD: root, DUTYDECK_DATABASE_URL: database, DUTYDECK_DAEMON_DIR: join(root, 'daemon'), DUTYDECK_AUTH: 'false', DUTYDECK_DISABLE_LARK_LISTENER: 'true', DUTYDECK_AGENTS_JSON: '[]', LARK_OPEN_API_BASE_URL: `http://127.0.0.1:${(lark.address() as { port: number }).port}` } });
  try {
    await repos.agents.save(agentConfigSchema.parse({ id: 'fake', name: 'Fake', command: 'fake', protocol: 'acp', cwd: root }));
    const session = await service.runtime.start({ agentId: 'fake', source: 'lark', sourceId: 'cli_bot:oc_ext:group' });
    const readMemory = vi.mocked(createCollaborationIntegration).mock.calls.at(-1)![0].readMemory!;
    const context = () => readMemory({ appId: 'cli_bot', chatId: 'oc_ext' });
    const pool = async () => {
      const response = await fetch(`http://127.0.0.1:${port}/api/sessions/${session.id}/memory-pool`);
      expect(response.status).toBe(200);
      const body = await response.json() as { scope: string; entries: Array<{ content: string }> };
      return { scope: body.scope, entries: body.entries.map(entry => entry.content) };
    };
    // 还没确认内外部：仍用各群共用的记忆，群上下文只带本群记下的；安装管理员管理的仍是整个池。
    expect(await context()).toContain('各群共用的发布约定');
    expect(await context()).not.toContain('别的群的报价规则');
    expect(await pool()).toEqual({ scope: '机器人共享群池', entries: ['各群共用的发布约定', '别的群的报价规则'] });
    await repos.config.set(chatFactsKey('cli_bot', 'oc_ext'), JSON.stringify({ external: false, observedAt: at }));
    expect(await context()).toContain('别的群的报价规则');

    // 记录过期、还在失败退避期内：只带本群的。
    const expired = JSON.stringify({ external: false, observedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() });
    await repos.config.set(chatFactsKey('cli_bot', 'oc_ext'), expired);
    expect(await context()).not.toContain('别的群的报价规则');
    // 记录过期、飞书读得到：先核实，仍是内部群就照常完整。退避记在内存里，换一个没查过的机器人来看。
    chat = { name: '示例群', external: false };
    await repos.config.set(larkBotsConfigKey, JSON.stringify(['cli_bot', 'cli_fresh'].map(appId => ({ appId, appSecret: 'synthetic', name: 'Bot', defaultAgentId: 'fake', memoryEnabled: true, listening: false }))));
    await repos.config.set(chatFactsKey('cli_fresh', 'oc_ext'), expired);
    await store.add(larkMemoryScope('cli_fresh', 'oc_else', 'group'), { content: '别的群的排期规则', source: 'user', chatId: 'oc_else' });
    expect(await readMemory({ appId: 'cli_fresh', chatId: 'oc_ext' })).toContain('别的群的排期规则');

    await repos.config.set(chatFactsKey('cli_bot', 'oc_ext'), JSON.stringify({ external: true, observedAt: at }));
    expect(await context()).toContain('本群自己的称呼习惯');
    expect(await context()).not.toContain('各群共用的发布约定');
    expect(await pool()).toEqual({ scope: '当前群', entries: ['本群自己的称呼习惯'] });
  } finally { await service.close(); lark.close(); lark.closeAllConnections(); repos.close(); rmSync(root, { recursive: true, force: true }); }
}, 30_000);
