import { afterEach, expect, it } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import type { PolicyAction } from '@dutydeck/shared';
import { buildApp } from '../app.js';
import { readQuotaResume, writeQuotaResume, type QuotaResumeRecord } from './quota-resume.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const record: QuotaResumeRecord = { version: 1, id: 'r1', status: 'waiting', appId: 'app', sessionId: 's1', agentId: 'claude', taskId: 't1', attemptId: 'a1', cardTaskId: 'om_1', turn: 1, requester: 'ou_alice',
  kind: 'reset', selfContinues: false, ordinal: 1, resetsAt: Date.parse('2026-03-02T15:00:00Z'), dueAt: Date.parse('2026-03-02T15:00:30Z') };

async function setup() {
  const repos = createRepositories(':memory:');
  const app = await buildApp({ getSession: async () => ({ id: 's1' }) } as unknown as Parameters<typeof buildApp>[0], { quotaResume: { store: repos.config }, executionPolicy: { authorize: async (request, _id, _boundary, action: PolicyAction) => {
    const denied = request.headers['x-deny'] === action;
    return { allowed: !denied, action, code: denied ? 'POLICY_DENIED' : 'allowed', reason: '', source: denied ? 'explicit_deny' : 'owner' };
  } } });
  cleanups.push(async () => { await app.close(); repos.close(); });
  const call = async (method: 'GET' | 'DELETE', deny?: string) => { const response = await app.inject({ method, url: '/api/sessions/s1/quota-resume', ...(deny ? { headers: { 'x-deny': deny } } : {}) }); return { status: response.statusCode, body: response.json() }; };
  return { repos, call };
}

it('看得到已排期的自动继续并能取消，取消后交给飞书侧重绘原卡', async () => {
  const h = await setup();
  expect(await h.call('GET')).toEqual({ status: 200, body: { state: 'none' } });
  await writeQuotaResume(h.repos.config, undefined, record);
  expect((await h.call('GET')).body).toEqual({ state: 'waiting', dueAt: '2026-03-02T15:00:30.000Z' });
  expect(await h.call('DELETE')).toEqual({ status: 200, body: { state: 'none' } });
  expect((await readQuotaResume(h.repos.config, 's1'))!.record).toMatchObject({ status: 'cancelling', note: '在 Web 上取消' });
  expect((await h.call('DELETE')).status).toBe(409);
});

it('还没点过按钮的不算排期；查看与取消各按自己的权限', async () => {
  const h = await setup();
  await writeQuotaResume(h.repos.config, undefined, { ...record, status: 'offered' });
  expect((await h.call('GET')).body).toEqual({ state: 'none' });
  const offered = (await readQuotaResume(h.repos.config, 's1'))!;
  await writeQuotaResume(h.repos.config, offered.raw, record);
  expect((await h.call('GET', 'task.view_result')).status).toBe(403);
  expect((await h.call('DELETE', 'run.interrupt')).status).toBe(403);
  expect((await readQuotaResume(h.repos.config, 's1'))!.record.status).toBe('waiting');
});
