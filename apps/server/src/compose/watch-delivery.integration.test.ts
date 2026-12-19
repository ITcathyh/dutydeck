import { createPtyCliProvider } from '@dutydeck/pty-driver';
import { createRepositories } from '@dutydeck/storage';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { larkBotsConfigKey, readLarkConfigs } from '../bots/config.js';
import { readWatchFindings, WATCH_FIRST_RUN_MS, WATCH_INTERVAL_MS, WATCH_PREFIX } from '../doctor/watch.js';
import { createLarkCardService, LarkServiceError } from '../lark/api/client.js';
import { collectWatchScopes, resolveWatchReceiver } from '../lark/delivery/watch-signals.js';
import { mountLarkRoutes } from '../lark/listener/routes.js';
import { createWorkbenchFetch } from '../platform/workbench-fetch.js';
import type { ComposeContext } from './context.js';
import { ServerLifecycle } from './lifecycle.js';
import { composeMaintenance } from './maintenance.js';

it('shows a missing receiver and user_id rejection in bot management, then delivers once to the configured app identity', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  const app = Fastify();
  const lifecycle = new ServerLifecycle(app.log);
  lifecycle.assembledCore();
  const bot = { appId: 'cli_watch_integration', appSecret: 'fixture', defaultAgentId: 'codex', permissionMode: 'ask', listening: true };
  const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetcher = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input));
    if (url.pathname.includes('/tenant_access_token/')) return response({ code: 0, tenant_access_token: 'fixture', expire: 7200 });
    if (url.pathname !== '/open-apis/im/v1/messages') throw new Error(`Unexpected request: ${url.pathname}`);
    if (url.searchParams.get('receive_id_type') === 'user_id') {
      return response({ code: 99991672, error: { permission_violations: [{ subject: 'contact:user.employee_id:readonly' }] } }, 400);
    }
    return response({ code: 0, data: { message_id: 'om_watch_receipt' } });
  });
  const http = createWorkbenchFetch(fetcher);
  try {
    await repos.config.set(larkBotsConfigKey, JSON.stringify([bot]));
    await mountLarkRoutes(app, { config: repos.config, fetcher });
    const context = { repos, log: app.log, env: { LARK_API_QPS: '10000' }, lifecycle,
      channel: { readLarkConfigs, createLarkCardService, LarkServiceError, collectWatchScopes, resolveWatchReceiver } } as ComposeContext;
    composeMaintenance(context, http, createPtyCliProvider(), '/tmp').watch();
    const sends = () => fetcher.mock.calls.filter(([input]) => new URL(String(input)).pathname === '/open-apis/im/v1/messages');
    const publicBot = async () => (await app.inject('/api/lark/config')).json().bots[0];

    await vi.advanceTimersByTimeAsync(WATCH_FIRST_RUN_MS);
    expect(sends()).toHaveLength(0);
    expect(await publicBot()).toMatchObject({ watchDeliveryWarning: expect.stringContaining('巡检无人接收') });

    await repos.config.set('lark.app_creation.job', JSON.stringify({ id: 'job', appId: bot.appId }));
    await repos.config.set('lark.app_creation_owner.job', JSON.stringify({ userId: 'creator_user_id', tenantId: '1' }));
    await vi.advanceTimersByTimeAsync(2 * WATCH_INTERVAL_MS);
    expect(sends()).toHaveLength(1);
    const rejected = await publicBot();
    expect(rejected.watchDeliveryWarning).toContain('接收人类型 user_id，错误码 99991672');
    expect(rejected.watchDeliveryWarning).toContain('contact:user.employee_id:readonly');
    expect(rejected.watchDeliveryWarning).not.toContain('creator_user_id');

    await repos.config.set(larkBotsConfigKey, JSON.stringify([{ ...bot, allowedUsers: [{ openId: 'ou_owner_for_this_app', name: '接收人' }] }]));
    await vi.advanceTimersByTimeAsync(2 * WATCH_INTERVAL_MS);
    expect(sends()).toHaveLength(2);
    const [url, init] = sends()[1]!;
    expect(new URL(String(url)).searchParams.get('receive_id_type')).toBe('open_id');
    expect(JSON.parse(String(init?.body))).toMatchObject({ receive_id: 'ou_owner_for_this_app', uuid: expect.any(String) });
    expect(readWatchFindings(await repos.config.list!(`${WATCH_PREFIX}${bot.appId}/`))).toEqual([
      expect.objectContaining({ notifiedAt: expect.any(String) })
    ]);
    expect(await publicBot()).not.toHaveProperty('watchDeliveryWarning');
  } finally {
    await lifecycle.close();
    http.close();
    await app.close();
    repos.close();
    vi.useRealTimers();
  }
});
