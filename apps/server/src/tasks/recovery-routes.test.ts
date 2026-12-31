import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { ZodError } from 'zod';
import { RuntimeError } from '@dutydeck/shared';
import type { DutydeckRuntime } from '@dutydeck/runtime';
import { buildApp } from '../app.js';
import { registerRecoveryRoutes } from './recovery-routes.js';
import { collectInbox } from '../work/inbox.js';
import { registerTaskRoutes } from './routes.js';
import { unknownTaskRuntime } from './resolution.test-helpers.js';

const body = { action: 'confirm_result', outcome: 'unknown', runId: 'run', taskId: 'task', attemptId: 'attempt', expectedRevision: 3, decisionId: 'decision', evidenceRefs: ['operator:reviewed'], resourceChecks: [] };
describe('execution recovery owner routes', () => {
  it('requires server-resolved installation owner and refuses client actor or unacknowledged retry', async () => {
    const runtime = { inspectExecutionRecovery: vi.fn().mockResolvedValue({ runId: 'run' }), probeExecutionRecovery: vi.fn().mockResolvedValue({ runId: 'run' }), confirmExecutionRecovery: vi.fn().mockResolvedValue({ replayed: false }), retirePtyExecution: vi.fn().mockResolvedValue({ replayed: false }), replaceNativeContext: vi.fn().mockResolvedValue({}) };
    const app = Fastify();
    app.setErrorHandler((error, _request, reply) => reply.code(error instanceof ZodError ? 400 : error instanceof RuntimeError ? error.statusCode : 500).send({ error: error.message }));
    registerRecoveryRoutes(app, runtime as unknown as DutydeckRuntime, { authorize: request => request.headers.authorization === 'Bearer owner' });
    try {
      const headers = { authorization: 'Bearer owner' };
      expect((await app.inject({ method: 'GET', url: '/api/sessions/session/recovery' })).statusCode).toBe(403);
      expect(runtime.inspectExecutionRecovery).not.toHaveBeenCalled();
      expect((await app.inject({ method: 'GET', url: '/api/sessions/session/recovery', headers })).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url: '/api/sessions/session/recovery/confirm', headers, payload: { ...body, actor: { kind: 'installation_owner', id: 'forged' } } })).statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url: '/api/sessions/session/recovery/confirm', headers, payload: { ...body, action: 'retry', outcome: undefined } })).statusCode).toBe(400);
      expect(runtime.confirmExecutionRecovery).not.toHaveBeenCalled();
      expect((await app.inject({ method: 'POST', url: '/api/sessions/session/recovery/confirm', headers, payload: body })).statusCode).toBe(200);
      const replacement = { runId: 'run', resourceId: 'native', expectedRevision: 2, decisionId: 'replace' };
      expect((await app.inject({ method: 'POST', url: '/api/sessions/session/recovery/replace-native', headers, payload: replacement })).statusCode).toBe(200);
      expect(runtime.replaceNativeContext).toHaveBeenCalledWith('session', { kind: 'installation_owner', id: 'installation_owner' }, 'native', 2, 'replace', 'run');
      expect((await app.inject({ method: 'POST', url: '/api/sessions/session/recovery/retire-pty', headers, payload: { ...replacement, evidenceRefs: ['reviewed'], gone: true } })).statusCode).toBe(400);
      expect(runtime.retirePtyExecution).not.toHaveBeenCalled();
      expect((await app.inject({ method: 'POST', url: '/api/sessions/session/recovery/retire-pty', headers, payload: { ...replacement, evidenceRefs: ['reviewed'] } })).statusCode).toBe(200);
      expect(runtime.confirmExecutionRecovery).toHaveBeenCalledWith('session', body, { kind: 'installation_owner', id: 'installation_owner' });
      expect((await app.inject({ method: 'POST', url: '/api/sessions/session/recovery/probe', headers, payload: { runId: 'run', gone: true } })).statusCode).toBe(400);
    } finally { await app.close(); }
  });
  it('restores an unknown native configuration for the exact run as the installation owner', async () => {
    const runtime = { restoreNativeConfiguration: vi.fn().mockResolvedValue({}), inspectExecutionRecovery: vi.fn().mockResolvedValue({ runId: 'run', blockers: [] }) };
    const app = Fastify();
    app.setErrorHandler((error, _request, reply) => reply.code(error instanceof ZodError ? 400 : error instanceof RuntimeError ? error.statusCode : 500).send({ error: error.message }));
    registerRecoveryRoutes(app, runtime as unknown as DutydeckRuntime, { authorize: request => request.headers.authorization === 'Bearer owner' });
    try {
      const url = '/api/sessions/session/recovery/restore-configuration', headers = { authorization: 'Bearer owner' };
      expect((await app.inject({ method: 'POST', url, payload: { runId: 'run' } })).statusCode).toBe(403);
      expect((await app.inject({ method: 'POST', url, headers, payload: {} })).statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url, headers, payload: { runId: 'run', actor: 'forged' } })).statusCode).toBe(400);
      expect(runtime.restoreNativeConfiguration).not.toHaveBeenCalled();
      const response = await app.inject({ method: 'POST', url, headers, payload: { runId: 'run' } });
      expect(response.statusCode).toBe(200); expect(response.json()).toEqual({ runId: 'run', blockers: [] });
      expect(runtime.restoreNativeConfiguration).toHaveBeenCalledWith('session', { kind: 'installation_owner', id: 'installation_owner' }, 'run');
    } finally { await app.close(); }
  });
  it('returns native restore conflicts and logs unexpected restore failures with code and stack', async () => {
    const failure = new RuntimeError('NATIVE_CONFIGURATION_RESTORE_FAILED', 'Original native context could not be loaded: Internal error', 409);
    const runtime = { restoreNativeConfiguration: vi.fn().mockRejectedValue(failure), inspectExecutionRecovery: vi.fn() };
    const app = await buildApp(runtime as unknown as DutydeckRuntime, { recovery: { authorize: request => request.headers.authorization === 'Bearer owner' } });
    const log = vi.spyOn(app.log, 'error');
    const request = { method: 'POST' as const, url: '/api/sessions/session/recovery/restore-configuration', headers: { authorization: 'Bearer owner' }, payload: { runId: 'run' } };
    try {
      const rejected = await app.inject(request);
      expect(rejected.statusCode).toBe(409);expect(rejected.json()).toEqual({ error: { code: failure.code, message: failure.message } });
      expect(runtime.inspectExecutionRecovery).not.toHaveBeenCalled();
      const unexpected = new Error('unexpected restore failure');runtime.restoreNativeConfiguration.mockRejectedValue(unexpected);
      expect((await app.inject(request)).statusCode).toBe(500);
      expect(log).toHaveBeenCalledWith(expect.objectContaining({ err: unexpected, code: 'INTERNAL_ERROR' }), expect.any(String));
      expect(unexpected.stack).toContain('unexpected restore failure');
    } finally { log.mockRestore();await app.close(); }
  });
  it('validates steering recovery and supplies only the server-resolved owner to runtime', async () => {
    const runtime = { confirmSteeringRecovery: vi.fn().mockResolvedValue({ replayed: false }) };
    const app = Fastify();
    app.setErrorHandler((error, _request, reply) => reply.code(error instanceof ZodError ? 400 : error instanceof RuntimeError ? error.statusCode : 500).send({ error: error.message }));
    registerRecoveryRoutes(app, runtime as unknown as DutydeckRuntime, { authorize: request => request.headers.authorization === 'Bearer owner' });
    const decision = { runId: 'run', taskId: 'task', operationId: 'operation', expectedRevision: 2, decisionId: 'decision', evidenceRefs: ['reviewed'], resourceChecks: [], action: 'delivered' };
    const url = '/api/sessions/session/recovery/steering', headers = { authorization: 'Bearer owner' };
    try {
      expect((await app.inject({ method: 'POST', url, payload: decision })).statusCode).toBe(403);
      for (const payload of [{ ...decision, actor: 'forged' }, { ...decision, expectedRevision: 0 }, { ...decision, evidenceRefs: [] }, { ...decision, action: 'not_delivered' }]) {
        expect((await app.inject({ method: 'POST', url, headers, payload })).statusCode).toBe(400);
      }
      expect(runtime.confirmSteeringRecovery).not.toHaveBeenCalled();
      for (const payload of [decision, { ...decision, action: 'abandon' }, { ...decision, action: 'not_delivered', allowDuplicateEffects: true }]) {
        expect((await app.inject({ method: 'POST', url, headers, payload })).statusCode).toBe(200);
        expect(runtime.confirmSteeringRecovery).toHaveBeenLastCalledWith('session', payload, { kind: 'installation_owner', id: 'installation_owner' });
      }
    } finally { await app.close(); }
  });
  it('adds the Lark result deliveries of the session that failed or are waiting to retry', async () => {
    const runtime = { inspectExecutionRecovery: vi.fn().mockResolvedValue({ runId: 'run' }) };
    const deliveries = [{ sessionId: 'session', messageId: 'om_request', taskName: '任务', state: 'failed', error: '飞书拒收（230002）' }];
    const larkResultDeliveries = vi.fn(async (sessionId: string) => sessionId === 'session' ? deliveries : []);
    const app = Fastify();
    registerRecoveryRoutes(app, runtime as unknown as DutydeckRuntime, { authorize: () => true, larkResultDeliveries });
    try {
      expect((await app.inject({ method: 'GET', url: '/api/sessions/session/recovery' })).json()).toEqual({ runId: 'run', larkResultDelivery: deliveries });
      expect((await app.inject({ method: 'GET', url: '/api/sessions/quiet/recovery' })).json()).toEqual({ runId: 'run' });
    } finally { await app.close(); }
  });
  it('denies recovery when the owner resolver was not installed', async () => {
    const app = Fastify(); registerRecoveryRoutes(app, {} as DutydeckRuntime);
    try { expect((await app.inject({ method: 'GET', url: '/api/sessions/session/recovery' })).statusCode).toBe(403); }
    finally { await app.close(); }
  });
});

describe('result-unknown task routes', () => {
  const setup = async () => {
    const h = await unknownTaskRuntime();
    const app = Fastify();
    app.setErrorHandler((error, _request, reply) => reply.code(error instanceof ZodError ? 400 : error instanceof RuntimeError ? error.statusCode : 500).send({ error: { code: (error as RuntimeError).code, message: error.message } }));
    registerRecoveryRoutes(app, h.runtime, { authorize: request => request.headers.authorization === 'Bearer owner' });
    return { h, app, headers: { authorization: 'Bearer owner' }, list: `/api/sessions/${h.session.id}/unknown-tasks`, url: `/api/sessions/${h.session.id}/unknown-tasks/${h.task.id}` };
  };

  it('lists the stuck task with its facts and retries the original prompt only after acknowledgement', async () => {
    const { h, app, headers, list, url } = await setup();
    try {
      expect((await app.inject({ method: 'GET', url: list })).statusCode).toBe(403);
      const [item] = (await app.inject({ method: 'GET', url: list, headers })).json();
      expect(item).toMatchObject({ taskId: h.task.id, prompt: 'original', actionable: true, kind: 'attempt', reasonCode: 'AGENT_IDLE_TIMEOUT' });
      expect(item.factLines).toHaveLength(3);
      expect(item.factLines[0]).toContain('结果未知');
      expect((await app.inject({ method: 'POST', url, payload: { target: item.target, action: 'failed' } })).statusCode).toBe(403);
      const unacknowledged = await app.inject({ method: 'POST', url, headers, payload: { target: item.target, action: 'retry' } });
      expect(unacknowledged.statusCode).toBe(400);
      expect(await h.status()).toBe('reconcile_required');
      const retried = await app.inject({ method: 'POST', url, headers, payload: { target: item.target, action: 'retry', allowDuplicateEffects: true } });
      expect(retried.statusCode).toBe(200);
      expect(retried.json()).toMatchObject({ replayed: false, status: 'queued' });
      await vi.waitFor(async () => expect(await h.status()).toBe('completed'));
      expect(h.prompts).toEqual(['original', 'original']);
      // 同一个人再点一次只是回放；另一个动作被拒，写明谁在什么时候处理过。
      expect((await app.inject({ method: 'POST', url, headers, payload: { target: item.target, action: 'retry', allowDuplicateEffects: true } })).json()).toMatchObject({ replayed: true });
      const late = await app.inject({ method: 'POST', url, headers, payload: { target: item.target, action: 'failed' } });
      expect(late.statusCode).toBe(409);
      expect(late.json().error.message).toMatch(/^这一轮已经处理过：Web 管理员 于 .+ 已重新执行。$/);
      expect((await app.inject({ method: 'GET', url: list, headers })).json()).toEqual([]);
      expect(h.prompts).toEqual(['original', 'original']);
    } finally { await app.close(); await h.close(); }
  });

  it('keeps closed unknown history without blocking the inbox or newer tasks', async () => {
    const { h, app } = await setup();
    const owner = { kind: 'installation_owner', id: 'installation_owner' } as const;
    const inbox = () => collectInbox({ runtime: h.runtime }, [h.session], { actorFor: () => owner.id });
    try {
      registerTaskRoutes(app, h.runtime, { filterViewable: async (_req, sessions) => sessions, authorize: async () => {}, can: async () => true, source: async () => undefined });
      expect(await inbox()).toContainEqual(expect.objectContaining({ kind: 'reconcile' }));
      const recovery = await h.runtime.inspectExecutionRecovery(h.session.id, owner);
      const attempt = recovery.tasks[0]!.attempt!;
      await h.runtime.confirmExecutionRecovery(h.session.id, { runId: recovery.runId, taskId: h.task.id, attemptId: attempt.attemptId,
        expectedRevision: attempt.revision, decisionId: 'closed', action: 'confirm_result', outcome: 'unknown',
        evidenceRefs: ['fixture:reviewed'], resourceChecks: recovery.resourceChecks }, owner);
      expect(await h.status()).toBe('reconcile_required');
      expect(await inbox()).toEqual([]);
      expect((await app.inject('/api/tasks')).json().tasks[0].actions).toContain('send');
      await h.runtime.send(h.session.id, 'next');
      expect((await app.inject('/api/tasks?recent=true')).json().tasks[0]).toMatchObject({ status: 'done', actions: ['send'] });
    } finally { await app.close(); await h.close(); }
  });

  it('settles as failed or completed with the operator and time on record', async () => {
    for (const action of ['failed', 'completed'] as const) {
      const { h, app, headers, list, url } = await setup();
      try {
        const [item] = (await app.inject({ method: 'GET', url: list, headers })).json();
        expect((await app.inject({ method: 'POST', url, headers, payload: { target: item.target, action } })).json()).toMatchObject({ status: action });
        const settlement = h.repos.execution.getTaskExecution(h.task.id)!.currentAttempt!.settlement as any;
        expect(settlement.decision).toMatchObject({ decisionId: `manual:${item.target}:${action}:web:installation_owner`,
          evidenceRefs: ['manual_resolution', 'operator:web:installation_owner', expect.stringMatching(/^at:\d{4}-/)] });
        expect(h.prompts).toEqual(['original']);
      } finally { await app.close(); await h.close(); }
    }
  });
});
