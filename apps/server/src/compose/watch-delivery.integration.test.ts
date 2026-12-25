import { createPtyCliProvider } from '@dutydeck/pty-driver';
import { createRepositories } from '@dutydeck/storage';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { larkBotsConfigKey, readLarkConfigs } from '../bots/config.js';
import { ownerKey, principalId } from '../bots/projection.js';
import { readWatchFindings, WATCH_FIRST_RUN_MS, WATCH_INTERVAL_MS, WATCH_PREFIX } from '../doctor/watch.js';
import { createLarkCardService, LarkServiceError } from '../lark/api/client.js';
import { collectWatchScopes, resolveWatchReceiver } from '../lark/delivery/watch-signals.js';
import { mountLarkRoutes } from '../lark/listener/routes.js';
import { createWorkbenchFetch } from '../platform/workbench-fetch.js';
import type { ComposeContext } from './context.js';
import { ServerLifecycle } from './lifecycle.js';
import { composeMaintenance } from './maintenance.js';

it.each(['允许名单', '管理员', '发送前撤销管理员'])('巡检提示无人接收和创建人权限不足，接收人变化后按本应用的最新身份投递（%s）', async source => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  const app = Fastify();
  const lifecycle = new ServerLifecycle(app.log);
  lifecycle.assembledCore();
  const bot = { appId: 'cli_watch_integration', appSecret: 'fixture', defaultAgentId: 'codex', permissionMode: 'ask', listening: true };
  let revokeBeforeSend = false;
  const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetcher = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input));
    if (url.pathname.includes('/tenant_access_token/')) {
      if (revokeBeforeSend) await repos.roleAssignments.update('admin', { expectedRevision: 1, state: 'revoked' });
      return response({ code: 0, tenant_access_token: 'fixture', expire: 7200 });
    }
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

    const openId = 'ou_owner_for_this_app';
    const { appId } = bot, channelBotId = 'bot';
    await repos.channelBots.create({ id: channelBotId, channel: 'lark', externalAppId: appId, displayName: '巡检', brand: 'feishu', state: 'staged' });
    await repos.config.set(ownerKey(appId), JSON.stringify({ channelBotId }));
    for (const [id, user] of [['a1', 'ou_foreign'], ['a2', 'invalid'], ['a3', 'ou_expired'], ['admin', openId], ['backup', 'ou_backup']] as const) {
      const principal = principalId(appId, user);
      await repos.config.set('lark.principal.' + principal, JSON.stringify({ appId: id === 'a1' ? 'cli_other' : appId, openId: user }));
      await repos.roleAssignments.create({ id, channelBotId, principalId: principal, role: 'admin', operateScope: 'none',
        expiresAt: id === 'a3' ? new Date(0).toISOString() : undefined });
    }
    await repos.config.set(`lark.inbox.${appId}.sample`, JSON.stringify({ appId, state: 'received', receivedAt: new Date(0).toISOString(),
      event: { chatId: 'oc_private', messageId: 'sample' } }));
    await repos.config.set('lark.app_creation.job', JSON.stringify({ id: 'job', appId: bot.appId }));
    await repos.config.set('lark.app_creation_owner.job', JSON.stringify({ userId: 'creator_user_id', tenantId: '1' }));
    await vi.advanceTimersByTimeAsync(2 * WATCH_INTERVAL_MS);
    expect(sends()).toHaveLength(1);
    const rejected = await publicBot();
    expect(rejected.watchDeliveryWarning).toContain('接收人类型 user_id，错误码 99991672');
    expect(rejected.watchDeliveryWarning).toContain('contact:user.employee_id:readonly');
    expect(rejected.watchDeliveryWarning).not.toContain('creator_user_id');

    if (source === '允许名单') {
      await repos.config.set(larkBotsConfigKey, JSON.stringify([{ ...bot, allowedUsers: [{ openId, name: '接收人' }] }]));
    } else {
      await repos.config.set('lark.app_creation.job', '');
      revokeBeforeSend = source === '发送前撤销管理员';
    }
    await vi.advanceTimersByTimeAsync(2 * WATCH_INTERVAL_MS);
    if (revokeBeforeSend) {
      expect((await repos.roleAssignments.get('admin'))?.state).toBe('revoked');
      expect(sends()).toHaveLength(1);
      return;
    }
    expect(sends()).toHaveLength(2);
    const [url, init] = sends()[1]!;
    expect(new URL(String(url)).searchParams.get('receive_id_type')).toBe('open_id');
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ receive_id: openId, uuid: expect.any(String) });
    if (source === '管理员') {
      expect(body.content).toContain('入站消息等待处理超过 1 小时 1 项');
      expect(body.content).toContain('dutydeck doctor');
      expect(body.content).not.toMatch(/oc_private|openChatId|守护进程日志/);
      await repos.channelBots.update(channelBotId, { expectedRevision: 1, externalAppId: 'cli_other' });
      expect(await resolveWatchReceiver(repos, (await readLarkConfigs(repos.config, { readOnly: true }))[0]!)).toBeUndefined();
    } else expect(body.content).toContain('oc_private');
    expect(readWatchFindings(await repos.config.list!(`${WATCH_PREFIX}${bot.appId}/`))).toEqual([
      expect.objectContaining({ notifiedAt: expect.any(String) }), expect.objectContaining({ notifiedAt: expect.any(String) })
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
