import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import type { RuntimeError } from '@dutydeck/shared';
import { registerFollowupRoutes } from './routes.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
const url = '/api/lark/groups/cli_a/oc_team/followup-patrol', settings = { responsible: { openId: 'ou_admin' } };
function setup() {
  let allowed = true; const view = { revision: 0, state: 'none', message: '', sources: [] }, service = { view: vi.fn(async () => view), save: vi.fn(async () => view), preview: vi.fn(async () => view) } as any, app = Fastify(); cleanups.push(() => app.close());
  app.setErrorHandler((error, _request, reply) => reply.code((error as RuntimeError).statusCode ?? 500).send({ error: { code: (error as RuntimeError).code, message: (error as Error).message } }));
  registerFollowupRoutes(app, { service, authorize: async () => allowed });
  return { app, service, deny: () => { allowed = false; } };
}
it('读、存、重新预览都落在路径里的机器人和群', async () => {
  const { app, service } = setup(); expect((await app.inject(url)).json()).toMatchObject({ patrol: { state: 'none' } });
  expect((await app.inject({ method: 'PUT', url, payload: { expectedRevision: 0, settings } })).statusCode).toBe(200); expect(service.save).toHaveBeenCalledWith({ appId: 'cli_a', chatId: 'oc_team' }, expect.objectContaining({ source: 'local', weekday: 1, time: '10:00' }), 0);
  expect((await app.inject({ method: 'POST', url: `${url}/preview` })).statusCode).toBe(200);
});
it('不是安装管理员、或带着任务凭证的请求一律拒绝，Agent 不能替人开启巡检', async () => {
  const { app, service, deny } = setup(); const send = (headers: Record<string, string> = {}) => Promise.all([app.inject({ url, headers }), app.inject({ method: 'PUT', url, headers, payload: { expectedRevision: 0, settings } }), app.inject({ method: 'POST', url: `${url}/preview`, headers })]);
  for (const response of await send({ 'x-dutydeck-work-turn': 'turn' })) expect(response.statusCode).toBe(403);
  deny(); for (const response of await send()) expect(response.statusCode).toBe(403);
  expect(service.save).not.toHaveBeenCalled(); expect(service.preview).not.toHaveBeenCalled();
});
it.each([[{ settings }], [{ expectedRevision: 0, settings: { ...settings, weekday: 8 } }], [{ expectedRevision: 0, settings: { ...settings, time: '25:00' } }], [{ expectedRevision: 0, settings: { ...settings, checks: [] } }], [{ expectedRevision: 0, settings: { ...settings, signalDays: 20 } }],
  [{ expectedRevision: 0, settings: { ...settings, owners: { alice: 'alice' } } }], [{ expectedRevision: 0, settings: { ...settings, stage: 'live' } }], [{ expectedRevision: 0, settings: { responsible: { openId: 'admin' } } }]])('不合格的设置被拒：%j', async payload => {
  const { app, service } = setup(); expect((await app.inject({ method: 'PUT', url, payload })).statusCode).toBe(400); expect(service.save).not.toHaveBeenCalled();
});
