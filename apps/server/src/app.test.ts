import { defaultDriverProviders } from './driver-providers.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzip, gzipSync } from 'node:zlib';
import { get as httpGet, type IncomingMessage, type ServerResponse } from 'node:http';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { buildApp, createAppLogger } from './app.js';
import { createRepositories } from '@dutydeck/storage';
import { larkBotsConfigKey } from './bots/config.js';
import { LoginLinkStore, signSessionShareToken } from './auth/auth.js';
import { RuntimeError, type AgentConfig, type AgentDriver } from '@dutydeck/shared';
import { DutydeckRuntime } from '@dutydeck/runtime';

vi.mock('node:fs/promises', async importOriginal => ({ ...await importOriginal<typeof import('node:fs/promises')>() }));
vi.mock('node:zlib', async importOriginal => {
  const zlib = await importOriginal<typeof import('node:zlib')>();
  return { ...zlib, gzip: vi.fn(zlib.gzip) };
});

const apps: any[] = [];
const tempDirectories: string[] = [];
const repositories: Array<ReturnType<typeof createRepositories>> = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
  for (const repository of repositories.splice(0)) repository.close();
  await Promise.all(tempDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

/** 写进内存的服务日志实例；createAppLogger 按建实例时的 NODE_ENV 决定是否输出。 */
function memoryLogger(nodeEnv: string) {
  const lines: string[] = [];
  const sink = new Writable({ write(chunk, _encoding, done) { lines.push(String(chunk)); done(); } });
  vi.stubEnv('NODE_ENV', nodeEnv);
  try { return { logger: createAppLogger(sink), lines }; }
  finally { vi.unstubAllEnvs(); }
}

describe('injected service logger', () => {
  it('derives request logs from the injected instance and still redacts share tokens', async () => {
    const { logger, lines } = memoryLogger('production');
    const app = await buildApp({} as any, { loggerInstance: logger }); apps.push(app);
    expect((await app.inject({ method: 'GET', url: '/health?share=secret-share-token' })).statusCode).toBe(200);
    const entries = lines.map(line => JSON.parse(line));
    expect(entries.filter(entry => entry.req).map(entry => entry.req.url)).toEqual(['/health?share=[redacted]']);
    expect(entries.some(entry => entry.res?.statusCode === 200)).toBe(true);
    expect(lines.join('')).not.toContain('secret-share-token');
  });

  it('redacts share tokens even when the injected instance has no serializers of its own', async () => {
    const lines: string[] = [];
    const logger = pino(new Writable({ write(chunk, _encoding, done) { lines.push(String(chunk)); done(); } }));
    const app = await buildApp({} as any, { loggerInstance: logger }); apps.push(app);
    expect((await app.inject({ method: 'GET', url: '/health?share=secret-share-token' })).statusCode).toBe(200);
    const entries = lines.map(line => JSON.parse(line));
    expect(entries.filter(entry => entry.req).map(entry => entry.req.url)).toEqual(['/health?share=[redacted]']);
    expect(lines.join('')).not.toContain('secret-share-token');
  });

  it('keeps the default instance silent under NODE_ENV=test', async () => {
    const { logger, lines } = memoryLogger('test');
    const app = await buildApp({} as any, { loggerInstance: logger }); apps.push(app);
    expect((await app.inject({ method: 'GET', url: '/health?share=secret-share-token' })).statusCode).toBe(200);
    app.log.warn({ code: 'FIXTURE' }, 'must not be written');
    logger.warn({ code: 'FIXTURE' }, 'must not be written');
    expect(lines).toEqual([]);
  });
});

describe('HTTP API boundary', () => {
  it('reports observed driver support without claiming recovery or attaching a process', async () => {
    const driver = { createTerminalStream: vi.fn(), recover: vi.fn() };
    const runtime = { getSession: vi.fn(async () => ({ id: 's1', protocol: 'pty-cli' })), getDriver: vi.fn(() => driver), supportsSteering: vi.fn(() => true), getTerminalDriver: vi.fn() } as any;
    const app = await buildApp(runtime); apps.push(app);
    const response = await app.inject({ method: 'GET', url: '/api/sessions/s1/capabilities' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ terminal: 'available', structuredApproval: 'unavailable', turnRecovery: 'unverified' });
    expect(response.json().steering).toBe('available');
    expect(runtime.supportsSteering).toHaveBeenCalledWith('s1');
    runtime.supportsSteering.mockReturnValue(false);
    expect((await app.inject({ method: 'GET', url: '/api/sessions/s1/capabilities' })).json().steering).toBe('unavailable');
    expect(runtime.getTerminalDriver).not.toHaveBeenCalled();
    expect(driver.createTerminalStream).not.toHaveBeenCalled();
    runtime.getDriver.mockReturnValue(undefined);
    expect((await app.inject({ method: 'GET', url: '/api/sessions/s1/capabilities' })).json()).toMatchObject({ terminal: 'unverified', structuredApproval: 'unverified', steering: 'unverified' });
    const denied = await buildApp(runtime, { executionPolicy: { authorize: async () => ({ allowed: false, action: 'task.view_result', code: 'forbidden', reason: 'denied', source: 'integration' }) } }); apps.push(denied);
    runtime.getDriver.mockClear();
    expect((await denied.inject({ method: 'GET', url: '/api/sessions/s1/capabilities' })).statusCode).toBe(403);
    expect(runtime.getDriver).not.toHaveBeenCalled();
  });

  it('checks the session execution adapter before invoking runtime mutations', async () => {
    const runtime = { dispatch: vi.fn() } as any;
    const authorize = vi.fn(async (_request: any, _sessionId: string, _boundary: any, action: any) => ({
      allowed: false, action, code: 'channel_bot_disabled', reason: 'staged GroupBinding runtime is blocked', source: 'integration' as const
    }));
    const app = await buildApp(runtime, { executionPolicy: { authorize } }); apps.push(app);

    const response = await app.inject({ method: 'POST', url: '/api/sessions/ses_managed/send', payload: { prompt: 'must not execute' } });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'channel_bot_disabled' } });
    expect(authorize).toHaveBeenCalledWith(expect.any(Object), 'ses_managed', 'session', 'turn.append');
    expect(runtime.dispatch).not.toHaveBeenCalled();
  });

  it('returns /api/agents through an allowlist without launch secrets or PII', async () => {
    const privateAgent = {
      id: 'private-agent',
      name: 'Safe display name',
      command: 'private-command-canary',
      args: ['private-arg-canary'],
      protocol: 'acp',
      model: 'model-a',
      reasoningEffort: 'private-reasoning-canary',
      version: '1.2.3',
      cwd: '/private/alice@example.com',
      env: { PRIVATE_TOKEN: 'private-env-canary' },
      systemPrompt: 'private-system-canary for alice@example.com',
      permissionMode: 'ask',
      timeout: 600,
      capabilities: { pause: false, resume: true },
      builtin: true
    };
    const app = await buildApp({ listAgents: vi.fn(async () => [privateAgent]) } as any); apps.push(app);

    const response = await app.inject({ method: 'GET', url: '/api/agents' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([{
      id: 'private-agent',
      name: 'Safe display name',
      version: '1.2.3',
      model: 'model-a',
      protocol: 'acp',
      permissionMode: 'ask',
      remoteApproval: true
    }]);
    for (const canary of ['private-command-canary', 'private-arg-canary', 'private-reasoning-canary', '/private/', 'alice@example.com', 'PRIVATE_TOKEN', 'private-env-canary', 'private-system-canary']) {
      expect(response.body).not.toContain(canary);
    }
    for (const privateField of ['command', 'args', 'cwd', 'env', 'systemPrompt', 'reasoningEffort', 'timeout', 'capabilities', 'builtin']) {
      expect(response.json()[0]).not.toHaveProperty(privateField);
    }
  });

  it('mounts optional Lark status, send, and update routes', async () => {
    const lark: any = { send: vi.fn(async () => ({ messageId: 'om_sent', chatId: 'oc_chat' })), update: vi.fn(async () => ({ messageId: 'om_sent' })) };
    const app = await buildApp({} as any, { lark: { env: { LARK_APP_ID: 'cli_test', LARK_APP_SECRET: 'secret_test', LARK_AGENT_NAME: 'My Agent' }, service: lark } }); apps.push(app);
    expect((await app.inject({ method: 'GET', url: '/api/lark/status' })).json()).toMatchObject({ configured: true, listening: false, defaultAgentName: 'My Agent' });
    expect((await app.inject({ method: 'POST', url: '/api/lark/send', payload: { receiveId: 'user@example.com', markdown: 'done' } })).json()).toEqual({ messageId: 'om_sent', chatId: 'oc_chat' });
    expect((await app.inject({ method: 'POST', url: '/api/lark/update', payload: { messageId: 'om_sent', markdown: 'updated' } })).json()).toEqual({ messageId: 'om_sent' });
    expect(lark.send).toHaveBeenCalledWith(expect.objectContaining({ markdown: 'done' }));
    expect(lark.update).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_sent', markdown: 'updated' }));
  });

  it('starts and polls a secret-free Lark Open Platform configuration job', async () => {
    const completed = {
      id: 'job-test', appId: 'cli_auto', status: 'completed',
      createdAt: '2026-08-30T00:00:00.000Z', updatedAt: '2026-08-30T00:00:01.000Z',
      accountName: '测试账号', tenantName: '测试企业',
      result: { status: 'ready', scopeCount: 16, eventCount: 1, callbackCount: 1, versionId: 'version-test' }
    } as const;
    const jobs = {
      start: vi.fn(() => ({ ...completed, status: 'preparing' as const, result: undefined })),
      get: vi.fn((id: string) => id === completed.id ? completed : undefined)
    };
    const app = await buildApp({} as any, { lark: { env: {}, openPlatformJobs: jobs } }); apps.push(app);

    const invalid = await app.inject({ method: 'POST', url: '/api/lark/open-platform/configure', payload: {} });
    expect(invalid.statusCode).toBe(400);
    const invalidPath = await app.inject({ method: 'POST', url: '/api/lark/open-platform/configure', payload: { appId: 'cli_test/versions?draft=1' } });
    expect(invalidPath.statusCode).toBe(400);
    expect(invalidPath.json().error.code).toBe('INVALID_LARK_APP_ID');
    expect(jobs.start).not.toHaveBeenCalled();
    const started = await app.inject({ method: 'POST', url: '/api/lark/open-platform/configure', payload: { appId: ' cli_auto ', forceLogin: true } });
    expect(started.statusCode).toBe(202);
    expect(started.headers['cache-control']).toBe('no-store');
    expect(started.json()).toMatchObject({ id: 'job-test', appId: 'cli_auto', status: 'preparing' });
    expect(jobs.start).toHaveBeenCalledWith('cli_auto', { forceLogin: true });
    const polled = await app.inject({ method: 'GET', url: '/api/lark/open-platform/jobs/job-test' });
    expect(polled.headers['cache-control']).toBe('no-store');
    expect(polled.json()).toEqual(completed);
    expect(polled.body).not.toMatch(/secret|cookie|csrf|token/i);
    expect((await app.inject({ method: 'GET', url: '/api/lark/open-platform/jobs/missing' })).statusCode).toBe(404);
  });

  it('keeps Dutydeck available when Lark is not configured', async () => {
    const app = await buildApp({} as any, { lark: { env: {} } }); apps.push(app);
    expect((await app.inject({ method: 'GET', url: '/api/lark/status' })).json()).toMatchObject({ configured: false, missing: ['LARK_APP_ID', 'LARK_APP_SECRET'] });
    const response = await app.inject({ method: 'POST', url: '/api/lark/send', payload: { receiveId: 'user@example.com', markdown: 'done' } });
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('LARK_NOT_CONFIGURED');
  });

  it('serves workspace cleanup preview and executes cleanup with valid fingerprint', async () => {
    const runtime = {
      getWorkspaceCleanupPreview: vi.fn(async (id: string) => ({ sessionId: id, canClean: true, fingerprint: 'fp_123' })),
      cleanWorkspace: vi.fn(async (id: string, fp: string) => ({ sessionId: id, cleaned: true, fingerprint: fp }))
    } as any;
    const app = await buildApp(runtime); apps.push(app);

    const preview = await app.inject({ method: 'GET', url: '/api/sessions/s1/workspace/cleanup' });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({ sessionId: 's1', canClean: true, fingerprint: 'fp_123' });
    expect(runtime.getWorkspaceCleanupPreview).toHaveBeenCalledWith('s1');

    const invalid = await app.inject({ method: 'POST', url: '/api/sessions/s1/workspace/cleanup', payload: {} });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('INVALID_FINGERPRINT');

    const cleaned = await app.inject({ method: 'POST', url: '/api/sessions/s1/workspace/cleanup', payload: { fingerprint: 'fp_123' } });
    expect(cleaned.statusCode).toBe(200);
    expect(cleaned.json()).toMatchObject({ sessionId: 's1', cleaned: true, fingerprint: 'fp_123' });
    expect(runtime.cleanWorkspace).toHaveBeenCalledWith('s1', 'fp_123');
  });

  it('selects the requested persisted bot for service card calls', async () => {
    const repos = createRepositories(':memory:'); repositories.push(repos);
    await repos.config.set(larkBotsConfigKey, JSON.stringify([
      { appId: 'cli_one', appSecret: 'secret_one', defaultAgentId: 'codex', listening: false, pushIntervalMs: 1000, hideTraceOnComplete: false },
      { appId: 'cli_two', appSecret: 'secret_two', defaultAgentId: 'codex', listening: false, pushIntervalMs: 1000, hideTraceOnComplete: false }
    ]));
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, tenant_access_token: 'token_two', expire: 7200 }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { message_id: 'om_two', chat_id: 'oc_group' } }), { status: 200 }));
    const app = await buildApp({} as any, { lark: { env: {}, config: repos.config, fetcher: fetcher as typeof fetch } }); apps.push(app);
    expect((await app.inject({ method: 'POST', url: '/api/lark/send', payload: { botAppId: 'cli_two', chatId: 'oc_group', markdown: 'hello', state: 'completed' } })).json()).toMatchObject({ messageId: 'om_two' });
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({ app_id: 'cli_two', app_secret: 'secret_two' });
    const missing = await app.inject({ method: 'POST', url: '/api/lark/send', payload: { botAppId: 'cli_missing', chatId: 'oc_group', markdown: 'hello' } });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('LARK_BOT_NOT_FOUND');
  });

  it('exposes the real macOS directory picker through a guarded system API', async () => {
    const selectDirectory = vi.fn(async () => '/Users/test/project');
    const selectFile = vi.fn(async () => '/Users/test/project/App.tsx');
    const discoverSkills = vi.fn(async () => [{ name: 'review', description: 'Review code', path: '/Users/test/.codex/skills/review/SKILL.md', source: 'user' as const }]);
    const app = await buildApp({} as any, { system: { platform: 'darwin', selectDirectory, selectFile, discoverSkills } }); apps.push(app);
    expect((await app.inject({ method: 'GET', url: '/api/system/capabilities' })).json()).toEqual({ platform: 'darwin', directoryPicker: true, filePicker: true });
    expect((await app.inject({ method: 'POST', url: '/api/system/select-directory' })).json()).toEqual({ path: '/Users/test/project' });
    expect((await app.inject({ method: 'POST', url: '/api/system/select-file' })).json()).toEqual({ path: '/Users/test/project/App.tsx' });
    expect((await app.inject({ method: 'GET', url: '/api/system/skills?cwd=%2Frepo' })).json()).toEqual([{ name: 'review', description: 'Review code', path: '/Users/test/.codex/skills/review/SKILL.md', source: 'user' }]);
    expect(selectDirectory).toHaveBeenCalledOnce();
    expect(selectFile).toHaveBeenCalledOnce();
    expect(discoverSkills).toHaveBeenCalledWith('/repo', { botAppId: undefined, chatId: undefined, pluginWorkspaceRoot: undefined });
  });

  it('routes lifecycle actions exclusively through Runtime', async () => {
    const session = { id: 's1', agentId: 'mock', state: 'idle', cwd: '/tmp', permissionMode: 'full-trust', runId: 'r1', createdAt: '', updatedAt: '' };
    const task = { id: 't1', sessionId: 's1', prompt: 'hello', status: 'queued', createdAt: '', updatedAt: '' };
    const runtime: any = { listAgents: vi.fn(async () => []), listSessions: vi.fn(async () => [session]), start: vi.fn(async () => session), getSession: vi.fn(async () => session), getEvents: vi.fn(async () => []), subscribe: vi.fn(() => () => {}), dispatch: vi.fn(async () => task), setModel: vi.fn(async () => ({ ...session, model: 'model-b' })), setReasoningEffort: vi.fn(async () => ({ ...session, reasoningEffort: 'high' })), cancelQueued: vi.fn(async () => ({ ...task, status: 'cancelled' })), steerQueued: vi.fn(async () => task), interrupt: vi.fn(async () => {}), pause: vi.fn(async () => {}), resume: vi.fn(async () => {}), stop: vi.fn(async () => {}), restart: vi.fn(async () => session), archive: vi.fn(async () => ({ ...session, archivedAt: 'now' })), resolvePermission: vi.fn() };
    const app = await buildApp(runtime); apps.push(app);
    const invalidPermission = await app.inject({ method: 'POST', url: '/api/sessions', payload: { agentId: 'mock', permissionMode: 'sudo-everything' } });
    expect(invalidPermission.statusCode).toBe(400);
    expect(invalidPermission.json().error).toMatchObject({ code: 'INVALID_PERMISSION_MODE' });
    expect(runtime.start).not.toHaveBeenCalled();
    expect((await app.inject({ method: 'POST', url: '/api/sessions', payload: { agentId: 'mock', model: 'model-selected-in-web', reasoningEffort: 'high' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/sessions/s1/send', payload: { prompt: 'hello' } })).statusCode).toBe(202);
    expect((await app.inject({ method: 'PATCH', url: '/api/sessions/s1/config', payload: { model: 'model-b' } })).json()).toMatchObject({ model: 'model-b' });
    expect((await app.inject({ method: 'PATCH', url: '/api/sessions/s1/config', payload: { reasoningEffort: 'high' } })).json()).toMatchObject({ reasoningEffort: 'high' });
    expect((await app.inject({ method: 'DELETE', url: '/api/sessions/s1/queue/t1' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/sessions/s1/queue/t1/steer' })).statusCode).toBe(200);
    for (const action of ['interrupt', 'pause', 'resume', 'stop', 'restart']) expect((await app.inject({ method: 'POST', url: `/api/sessions/s1/${action}` })).statusCode).toBe(200);
    // 不带任务编号时停当前一轮；带了就只停那一轮。
    expect(runtime.interrupt.mock.lastCall[1]).toBeUndefined();
    expect((await app.inject({ method: 'POST', url: '/api/sessions/s1/interrupt', payload: { taskId: 'task_1' } })).statusCode).toBe(200);
    expect(runtime.interrupt.mock.lastCall.slice(0, 2)).toEqual(['s1', 'task_1']);
    expect((await app.inject({ method: 'POST', url: '/api/sessions/s1/interrupt', payload: { taskId: 1 } })).statusCode).toBe(400);
    expect(runtime.interrupt).toHaveBeenCalledTimes(2);
    expect((await app.inject({ method: 'POST', url: '/api/sessions/s1/archive' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'PUT', url: '/api/sessions/s1/permission-mode', payload: { mode: 'ask' } })).statusCode).toBe(404);
    expect(runtime.start).toHaveBeenCalledWith({ agentId: 'mock', model: 'model-selected-in-web', reasoningEffort: 'high' }); expect(runtime.dispatch).toHaveBeenCalledWith('s1', 'hello', 'queue', 'hello', undefined, undefined, undefined, undefined); expect(runtime.setModel).toHaveBeenCalledWith('s1', 'model-b'); expect(runtime.setReasoningEffort).toHaveBeenCalledWith('s1', 'high'); expect(runtime.cancelQueued).toHaveBeenCalledWith('s1', 't1', undefined); expect(runtime.steerQueued).toHaveBeenCalledWith('s1', 't1', undefined); expect(runtime.stop).toHaveBeenCalledOnce();
  });

  it('accepts a steer-mode send as a queued Task, then tries to inject it and reports what happened', async () => {
    const task = { id: 't2', sessionId: 's1', prompt: 'also check logs', status: 'queued', createdAt: '', updatedAt: '' };
    const runtime: any = { dispatch: vi.fn(async () => task), injectQueued: vi.fn(async () => ({ task: { ...task, status: 'completed' }, outcome: 'injected' })) };
    const app = await buildApp(runtime); apps.push(app);
    const sent = await app.inject({ method: 'POST', url: '/api/sessions/s1/send', payload: { prompt: 'also check logs', mode: 'steer' } });
    expect(sent.statusCode).toBe(202);
    expect(sent.json()).toMatchObject({ accepted: true, task: { id: 't2', status: 'completed' }, steering: { outcome: 'injected' } });
    expect(runtime.dispatch).toHaveBeenCalledWith('s1', 'also check logs', 'queue', 'also check logs', undefined, undefined, undefined, undefined);
    expect(runtime.injectQueued).toHaveBeenCalledWith('s1', 't2', undefined);
    runtime.injectQueued.mockResolvedValueOnce({ task, outcome: 'unsupported' });
    expect((await app.inject({ method: 'POST', url: '/api/sessions/s1/queue/t2/inject' })).json()).toMatchObject({ task: { status: 'queued' }, outcome: 'unsupported' });
    // 这一条直接开跑（前面没有正在执行的一轮）时不插话，按正常新一轮回报。
    runtime.dispatch.mockResolvedValueOnce({ ...task, status: 'running' });
    expect((await app.inject({ method: 'POST', url: '/api/sessions/s1/send', payload: { prompt: 'start', mode: 'steer' } })).json()).toMatchObject({ steering: { outcome: 'promptRequired' } });
    expect(runtime.injectQueued).toHaveBeenCalledTimes(2);
    // 派发时还在排队、插话前已经开跑：按它此刻的状态回报，而不是说「接不了插话」。
    runtime.injectQueued.mockRejectedValueOnce(new RuntimeError('QUEUED_TASK_NOT_FOUND', 'Queued task is missing', 404));
    runtime.getTasks = vi.fn(async () => [{ ...task, status: 'running' }]);
    expect((await app.inject({ method: 'POST', url: '/api/sessions/s1/send', payload: { prompt: 'also check logs', mode: 'steer' } })).json()).toMatchObject({ task: { id: 't2', status: 'running' }, steering: { outcome: 'moved' } });
  });

  it('checks only live task states for strict steering and reloads the exact receipt on delivery errors', async () => {
    const queued = { id: 't2', sessionId: 's1', prompt: 'check', status: 'queued' };
    const moved = { ...queued, status: 'running', currentAttemptId: 'a2' };
    const runtime = {
      getDriver: () => ({ steer: vi.fn() }), getTasks: vi.fn(), getTask: vi.fn(async () => moved),
      getQueueTaskStates: vi.fn(async () => [{ id: 't1', status: 'running' }]),
      dispatch: vi.fn(async () => queued), injectQueued: vi.fn(async () => { throw new RuntimeError('QUEUED_TASK_NOT_FOUND', 'Task moved', 404); })
    };
    const app = await buildApp(runtime as any); apps.push(app);
    const request = { method: 'POST' as const, url: '/api/sessions/s1/send', payload: { prompt: 'check', mode: 'steer', strictSteer: true } };
    runtime.getQueueTaskStates.mockResolvedValueOnce([{ id: 't1', status: 'queued' }]);
    expect((await app.inject(request)).statusCode).toBe(400);
    expect(runtime.dispatch).not.toHaveBeenCalled();
    expect((await app.inject(request)).json()).toEqual({ accepted: true, task: moved, steering: { outcome: 'moved' } });
    expect(runtime.getQueueTaskStates).toHaveBeenCalledWith('s1');
    expect(runtime.getTask).toHaveBeenCalledExactlyOnceWith('s1', 't2');
    expect(runtime.getTasks).not.toHaveBeenCalled();
  });

  it('reports the persisted unknown steering state after a send exception instead of the queued acceptance snapshot', async () => {
    const task = { id: 't2', sessionId: 's1', prompt: 'also check logs', status: 'queued', createdAt: '', updatedAt: '' };
    const runtime: any = { dispatch: vi.fn(async () => task), injectQueued: vi.fn(async () => { throw new Error('acknowledgement unavailable'); }), getTasks: vi.fn(async () => [{ ...task, status: 'reconcile_required' }]) };
    const app = await buildApp(runtime); apps.push(app);
    const sent = await app.inject({ method: 'POST', url: '/api/sessions/s1/send', payload: { prompt: task.prompt, mode: 'steer' } });
    expect(sent.statusCode).toBe(202);
    expect(sent.json()).toMatchObject({ accepted: true, task: { id: task.id, status: 'reconcile_required' }, steering: { outcome: 'failed', error: 'acknowledgement unavailable' } });
    runtime.getTasks.mockRejectedValueOnce(new Error('persisted state unavailable'));
    const unavailable = await app.inject({ method: 'POST', url: '/api/sessions/s1/send', payload: { prompt: task.prompt, mode: 'steer' } });
    expect(unavailable.statusCode).toBe(500);
    expect(unavailable.json().task).toBeUndefined();
  });

  it('passes exact selected Skill paths and enforces shell authority for verification', async () => {
    const runtime = { dispatch: vi.fn(async () => ({ id: 't1' })), runVerification: vi.fn(async () => ({ status: 'passed' })) };
    const authorize = vi.fn(async (_request: unknown, _id: string, _boundary: string, action: string) => ({ allowed: action !== 'terminal.write', source: 'owner', code: 'denied_shell', reason: 'terminal access required' }));
    const app = await buildApp(runtime as any, { executionPolicy: { authorize } as any }); apps.push(app);
    const path = '/project/.agents/skills/check/SKILL.md';
    expect((await app.inject({ method: 'POST', url: '/api/sessions/s1/send', payload: { prompt: 'check', skillRequests: [path] } })).statusCode).toBe(202);
    expect(runtime.dispatch).toHaveBeenCalledWith('s1', 'check', 'queue', 'check', undefined, 'installation_owner', undefined, [path]);
    expect((await app.inject({ method: 'POST', url: '/api/sessions/s1/send', payload: { prompt: 'check', skillRequests: ['/ok', 3] } })).statusCode).toBe(400);
    expect(runtime.dispatch).toHaveBeenCalledTimes(1);
    expect((await app.inject({ method: 'POST', url: '/api/sessions/s1/verifications', payload: { command: 'echo unsafe' } })).statusCode).toBe(403);
    expect(runtime.runVerification).not.toHaveBeenCalled();
  });

  it('uses bulk summaries and revalidates only the permission-filtered representation', async () => {
    const visible = { sessionId: 's1', taskId: 't1', prompt: 'goal', status: 'completed', queuedCount: 0, updatedAt: '1' };
    let rows = [visible, { ...visible, sessionId: 'hidden' }];
    let allowed = true;
    const runtime = { listRunSummaries: vi.fn(async () => rows), getTasks: vi.fn(), listSessions: vi.fn() };
    const app = await buildApp(runtime as any, { executionPolicy: { authorize: async (_request: unknown, id: string) => ({ allowed: allowed && id === 's1' }) } as any }); apps.push(app);
    const first = await app.inject({ method: 'GET', url: '/api/sessions/summaries' });
    expect(first.json()).toEqual([visible]);
    const headers = { 'if-none-match': String(first.headers.etag) };
    expect((await app.inject({ method: 'GET', url: '/api/sessions/summaries', headers })).statusCode).toBe(304);
    allowed = false;
    const revoked = await app.inject({ method: 'GET', url: '/api/sessions/summaries', headers });
    expect(revoked.statusCode).toBe(200); expect(revoked.json()).toEqual([]);
    allowed = true; rows = [];
    expect((await app.inject({ method: 'GET', url: '/api/sessions/summaries', headers })).json()).toEqual([]);
    expect(runtime.getTasks).not.toHaveBeenCalled(); expect(runtime.listSessions).not.toHaveBeenCalled();
  });

  it('returns redacted excerpts only for viewable sessions and never the raw lines', async () => {
    const row = { sessionId: 's1', taskId: 't1', prompt: 'goal', status: 'completed', queuedCount: 0, updatedAt: '1' };
    const secret = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123';
    const rows = [
      { ...row, answerLine: `已修复，密钥是 ${secret}。` },
      { ...row, sessionId: 'hidden', answerLine: '不可见会话的结论。', questionLine: '不可见的提问？' }
    ];
    const runtime = { listRunSummaries: vi.fn(async () => rows), getTasks: vi.fn(), listSessions: vi.fn() };
    const asks = [
      { sessionId: 's1', question: '第二个问题：要不要部署？', createdAt: '2026-01-01T00:00:02.000Z' },
      { sessionId: 's1', question: '## 请确认\n\n第一个问题：发布到哪个环境？', createdAt: '2026-01-01T00:00:01.000Z' },
      { sessionId: 'hidden', question: '不可见的提问？', createdAt: '2026-01-01T00:00:00.000Z' }
    ];
    const app = await buildApp(runtime as any, { relay: { broker: { listPending: () => asks, setContinuationChecker: () => {}, close: () => {} } } as any,
      executionPolicy: { authorize: async (_request: unknown, id: string) => ({ allowed: id === 's1' }) } as any }); apps.push(app);
    const response = await app.inject({ method: 'GET', url: '/api/sessions/summaries' });
    expect(response.json()).toEqual([{ ...row, answerExcerpt: '已修复，密钥是 [REDACTED]。', questionExcerpt: '第一个问题：发布到哪个环境？' }]);
    expect(response.body).not.toContain(secret);
    expect(response.body).not.toContain('不可见');
  });

  it('revalidates the complete session list after session metadata and access checks', async () => {
    const session = { id: 's1', agentId: 'codex', state: 'idle', cwd: '/project', runId: 'run1', name: 'First', updatedAt: '1' };
    const runtime = { listSessions: async () => [session] };
    let allowed = true;
    let token = 'owner-token';
    const app = await buildApp(runtime as any, {
      auth: { mode: 'token', getToken: async () => token, localOnly: false },
      executionPolicy: { authorize: async (_request, _id, _boundary, action) => ({ allowed, action, source: 'owner', code: 'test', reason: '' }) }
    }); apps.push(app);
    const get = (etag?: string) => app.inject({ url: '/api/sessions', remoteAddress: '8.8.8.8', headers: { authorization: 'Bearer owner-token', ...(etag ? { 'if-none-match': etag } : {}) } });
    const first = await get();
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual([session]);
    expect(first.headers.etag).toMatch(/^"[\w-]+"$/);
    const cached = await get(String(first.headers.etag));
    expect(cached.statusCode).toBe(304);
    expect(cached.body).toBe('');
    for (const response of [first, cached]) {
      expect(response.headers).toMatchObject({ 'cache-control': 'private, no-cache', vary: 'Cookie, Authorization, Accept-Encoding', etag: first.headers.etag });
    }

    session.name = 'Renamed';
    const renamed = await get(String(first.headers.etag));
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toEqual([session]);
    expect(renamed.headers.etag).not.toBe(first.headers.etag);

    allowed = false;
    const revoked = await get(String(renamed.headers.etag));
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json()).toEqual([]);
    token = 'rotated-token';
    const unauthorized = await get(String(revoked.headers.etag));
    expect(unauthorized.statusCode).toBe(401);
    expect(unauthorized.headers.etag).toBeUndefined();
  });

  it('filters list routes with one batched authorization that keeps per-session decisions and order', async () => {
    const summary = (sessionId: string) => ({ sessionId, taskId: `t_${sessionId}`, prompt: 'goal', status: 'completed', queuedCount: 0, updatedAt: '1' });
    const sessions = ['s3', 'hidden', 's1'].map(id => ({ id, agentId: 'codex', state: 'idle', cwd: '/tmp', createdAt: '1', updatedAt: '1' }));
    const runtime = { listRunSummaries: vi.fn(async () => sessions.map(session => summary(session.id))), listSessions: vi.fn(async () => sessions), getTasks: vi.fn() };
    const authorize = vi.fn();
    const authorizeMany = vi.fn(async (_request: unknown, ids: string[]) => ids.map(id => ({ allowed: id !== 'hidden' })));
    const app = await buildApp(runtime as any, { executionPolicy: { authorize, authorizeMany } as any }); apps.push(app);
    expect((await app.inject({ method: 'GET', url: '/api/sessions/summaries' })).json()).toEqual([summary('s3'), summary('s1')]);
    expect(runtime.listSessions).not.toHaveBeenCalled();
    expect((await app.inject({ method: 'GET', url: '/api/sessions' })).json().map((session: { id: string }) => session.id)).toEqual(['s3', 's1']);
    expect(authorizeMany.mock.calls.map(call => call.slice(1, 4))).toEqual([
      [['s3', 'hidden', 's1'], 'session', 'task.view_result'],
      [['s3', 'hidden', 's1'], 'session', 'task.view_result']
    ]);
    // Summaries leave the session read to the policy; /api/sessions hands over the one list it already read.
    expect(authorizeMany.mock.calls[0]![4]).toBeUndefined();
    expect(runtime.listSessions).toHaveBeenCalledTimes(1);
    expect(authorizeMany.mock.calls[1]![4]).toBe(await runtime.listSessions.mock.results[0]!.value);
    expect(authorize).not.toHaveBeenCalled();
  });

  it('attaches the latest context usage to run summaries and batches one lookup per request and leaves rows unchanged when it is missing or fails', async () => {
    const row = (sessionId: string) => ({ sessionId, taskId: `t-${sessionId}`, prompt: 'goal', status: 'completed', queuedCount: 0, updatedAt: '1' });
    const context = { used: 850, size: 1000, observedAt: '2026-11-05T00:00:00.000Z' };
    const runtime = { listRunSummaries: vi.fn(async () => [row('hot'), row('none'), row('broken')]), getTasks: vi.fn(), listSessions: vi.fn() };
    const contexts = vi.fn(async () => new Map([['hot', context], ['unlisted', context]]));
    const app = await buildApp(runtime as any, { usage: { ledger: {}, authorize: () => false, contexts } as any }); apps.push(app);
    expect((await app.inject({ method: 'GET', url: '/api/sessions/summaries' })).json()).toEqual([{ ...row('hot'), context }, row('none'), row('broken')]);
    expect(contexts).toHaveBeenCalledTimes(1);
    contexts.mockRejectedValueOnce(new Error('db busy'));
    expect((await app.inject({ method: 'GET', url: '/api/sessions/summaries' })).json()).toEqual([row('hot'), row('none'), row('broken')]);
  });

  it('projects the first task goal and current queued count as a cross-session run summary', async () => {
    const sessions = [
      { id: 's1', updatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 's2', updatedAt: '2026-01-02T00:00:00.000Z' },
      { id: 'empty', updatedAt: '2026-01-03T00:00:00.000Z' }
    ];
    const runtime: any = {
      listSessions: vi.fn(async () => sessions),
      getTasks: vi.fn(async (id: string) => id === 's1'
        ? [{ id: 'cancelled', sessionId: id, prompt: 'ignore', status: 'cancelled', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }, { id: 't1', sessionId: id, prompt: '  修复登录超时  ', status: 'completed', createdAt: '2026-01-01T00:00:01.000Z', updatedAt: '2026-01-01T00:00:02.000Z' }, { id: 'queued-1', sessionId: id, prompt: '补充回归', status: 'queued', createdAt: '2026-01-01T00:00:03.000Z', updatedAt: '2026-01-01T00:00:03.000Z' }]
        : id === 's2' ? [{ id: 't2', sessionId: id, prompt: '补齐测试', status: 'running', createdAt: '2026-01-02T00:00:00.000Z', updatedAt: '2026-01-02T00:00:01.000Z' }] : [])
    };
    const app = await buildApp(runtime); apps.push(app);
    expect((await app.inject({ method: 'GET', url: '/api/sessions/summaries' })).json()).toEqual([
      { sessionId: 's1', taskId: 't1', prompt: '修复登录超时', status: 'completed', queuedCount: 1, updatedAt: '2026-01-01T00:00:03.000Z' },
      { sessionId: 's2', taskId: 't2', prompt: '补齐测试', status: 'running', queuedCount: 0, updatedAt: '2026-01-02T00:00:01.000Z' }
    ]);
  });

  it('validates queued send input before handing it to Runtime', async () => {
    const runtime: any = { dispatch: vi.fn() };
    const app = await buildApp(runtime); apps.push(app);
    expect((await app.inject({ method: 'POST', url: '/api/sessions/s1/send', payload: { prompt: '   ' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/sessions/s1/send', payload: { prompt: 'hello', mode: 'later' } })).statusCode).toBe(400);
    expect(runtime.dispatch).not.toHaveBeenCalled();
  });

  it('replays the accepted HTTP task for the same key and isolates different keys and actors', async () => {
    const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' }); repositories.push(repos);
    let stopped = false;
    const runtime = new DutydeckRuntime(repos, {
      providers: defaultDriverProviders(),
      cleanupIntervalMs: 0,
      driverIdleTimeoutMs: 0,
      probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
      driverFactory: (_config, _protocol, emit): AgentDriver => ({
        start: async () => {}, resume: async () => {}, interrupt: async () => {},
        send: async () => {
          emit({ type: 'text', data: { text: 'done' } });
          emit({ type: 'completed', data: { stopReason: 'end_turn' } });
        },
        stop: async () => { stopped = true; emit({ type: 'completed', data: { stopReason: 'cancelled' } }); },
        isStopped: async () => stopped
      })
    });
    const app = await buildApp(runtime); apps.push(app);
    const ownerApp = await buildApp(runtime, { executionPolicy: { authorize: async (_request, _id, _boundary, action) => ({ allowed: true, action, source: 'owner' }) } }); apps.push(ownerApp);
    const directory = await mkdtemp(join(tmpdir(), 'http-send-idempotency-')); tempDirectories.push(directory);
    const agent: AgentConfig = { id: 'fixture', name: 'Fixture', command: 'unused', args: [], protocol: 'acp', cwd: directory, env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
    try {
      await runtime.initialize([agent]);
      const session = await runtime.start({ agentId: agent.id });
      const post = (target: typeof app, key: string) => target.inject({ method: 'POST', url: `/api/sessions/${session.id}/send`, payload: { prompt: 'only once', mode: 'queue', idempotencyKey: key } });
      const first = await post(app, 'http-key-1');
      const replay = await post(app, 'http-key-1');
      expect(first.statusCode).toBe(202);
      expect(replay.statusCode).toBe(202);
      expect(replay.json().task.id).toBe(first.json().task.id);
      const differentKey = await post(app, 'http-key-2');
      expect(differentKey.statusCode).toBe(202);
      expect(differentKey.json().task.id).not.toBe(first.json().task.id);
      const differentActor = await post(ownerApp, 'http-key-1');
      expect(differentActor.statusCode).toBe(409);
      expect(differentActor.json().error.code).toBe('TASK_IDEMPOTENCY_CONFLICT');
      const independentActor = await post(ownerApp, 'http-key-3');
      expect(independentActor.statusCode).toBe(202);
      expect(independentActor.json().task.id).not.toBe(first.json().task.id);
      expect(await runtime.getTasks(session.id)).toHaveLength(3);
    } finally {
      await runtime.shutdown();
    }
  });

  it('validates idempotency keys and rejects them for steer before dispatch', async () => {
    const task = { id: 't1', sessionId: 's1', prompt: 'hello', status: 'queued', createdAt: '', updatedAt: '' };
    const runtime: any = { dispatch: vi.fn(async () => task) };
    const app = await buildApp(runtime); apps.push(app);
    for (const idempotencyKey of ['', '   ', 'x'.repeat(129), 42, null]) {
      const response = await app.inject({ method: 'POST', url: '/api/sessions/s1/send', payload: { prompt: 'hello', idempotencyKey } });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('INVALID_IDEMPOTENCY_KEY');
    }
    const steering = await app.inject({ method: 'POST', url: '/api/sessions/s1/send', payload: { prompt: 'hello', mode: 'steer', idempotencyKey: 'not-supported' } });
    expect(steering.statusCode).toBe(400);
    expect(steering.json().error.code).toBe('STEER_IDEMPOTENCY_UNSUPPORTED');
    expect(runtime.dispatch).not.toHaveBeenCalled();
    expect((await app.inject({ method: 'POST', url: '/api/sessions/s1/send', payload: { prompt: 'hello', mode: 'interrupt', idempotencyKey: 'valid-key' } })).statusCode).toBe(202);
    expect(runtime.dispatch).toHaveBeenCalledWith('s1', 'hello', 'interrupt', 'hello', undefined, undefined, 'valid-key', undefined);
  });

  it('validates the optional rejection reason of a permission decision before handing it to Runtime', async () => {
    const runtime: any = { resolvePermission: vi.fn(async (_id: string, permissionId: string, approved: boolean, reason?: string) => ({ id: permissionId, status: approved ? 'approved' : 'rejected', ...(reason ? { reason } : {}) })) };
    const app = await buildApp(runtime); apps.push(app);
    const post = (payload: unknown) => app.inject({ method: 'POST', url: '/api/sessions/s1/permissions/p1', payload: payload as Record<string, unknown> });
    // 批准不能带说明；超长、非字符串直接 400，Runtime 不会被调用。
    expect(await post({ approved: true, reason: '不该有' })).toMatchObject({ statusCode: 400 });
    expect(await post({ approved: false, reason: '长'.repeat(1001) })).toMatchObject({ statusCode: 400 });
    // 伪造请求：1 个字素但超过 64 KB 字节上限。
    const forged = await post({ approved: false, reason: `e${'́'.repeat(40000)}` });
    expect(forged.statusCode).toBe(400);
    expect(forged.json().error.message).toContain('bytes');
    expect(await post({ approved: false, reason: 42 })).toMatchObject({ statusCode: 400 });
    expect(runtime.resolvePermission).not.toHaveBeenCalled();
    // 空白视为没有说明；批准加空白说明也只是普通批准。
    expect((await post({ approved: false, reason: ' \n\t ' })).statusCode).toBe(200);
    expect(runtime.resolvePermission).toHaveBeenLastCalledWith('s1', 'p1', false, undefined, { handledBy: 'Web' });
    expect((await post({ approved: true, reason: '  ' })).statusCode).toBe(200);
    expect(runtime.resolvePermission).toHaveBeenLastCalledWith('s1', 'p1', true, undefined, { handledBy: 'Web' });
    expect((await post({ approved: false })).statusCode).toBe(200);
    expect(runtime.resolvePermission).toHaveBeenLastCalledWith('s1', 'p1', false, undefined, { handledBy: 'Web' });
    // 按字素计数：1000 个组合 emoji（11000 个 UTF-16 码元）照常接受。
    const emoji = '\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}'.repeat(1000);
    expect((await post({ approved: false, reason: emoji })).statusCode).toBe(200);
    expect(runtime.resolvePermission).toHaveBeenLastCalledWith('s1', 'p1', false, emoji, { handledBy: 'Web' });
    // 去首尾空白与控制字符（保留换行）；恰好 1000 字可以通过。
    expect(await post({ approved: false, reason: '  先别动\u0007配置\n改用 /tmp  ' })).toMatchObject({ statusCode: 200 });
    expect(runtime.resolvePermission).toHaveBeenLastCalledWith('s1', 'p1', false, '先别动配置\n改用 /tmp', { handledBy: 'Web' });
    expect((await post({ approved: false, reason: ` ${'x'.repeat(1000)} ` })).statusCode).toBe(200);
    expect(runtime.resolvePermission).toHaveBeenLastCalledWith('s1', 'p1', false, 'x'.repeat(1000), { handledBy: 'Web' });
  });

  it('replays missed SSE events after Last-Event-ID reconnect', async () => {
    const missed = { id: 'e2', sessionId: 's1', sequence: 2, type: 'text', timestamp: new Date().toISOString(), data: { text: 'replayed' } };
    const runtime: any = { listAgents: async () => [], listSessions: async () => [], getSession: async () => undefined, start: vi.fn(), send: vi.fn(), interrupt: vi.fn(), pause: vi.fn(), resume: vi.fn(), stop: vi.fn(), restart: vi.fn(), resolvePermission: vi.fn(), getEventWindow: vi.fn(async (_id: string, options: any) => options.afterSequence === 1 ? [missed] : []), subscribe: vi.fn(() => () => {}) };
    const app = await buildApp(runtime); apps.push(app); await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address(); if (!address || typeof address === 'string') throw new Error('No port');
    const controller = new AbortController(); const response = await fetch(`http://127.0.0.1:${address.port}/api/sessions/s1/stream`, { headers: { 'Last-Event-ID': '1' }, signal: controller.signal });
    const reader = response.body!.getReader(); const decoder = new TextDecoder(); let chunk = '';
    while (!chunk.includes('id: 2')) { const next = await reader.read(); if (next.done) break; chunk += decoder.decode(next.value); }
    controller.abort();
    expect(chunk).toContain('id: 2'); expect(chunk).toContain('replayed'); expect(runtime.getEventWindow).toHaveBeenCalledWith('s1', { afterSequence: 1, direction: 'forward', limit: 1_000 });
  });

  it('sends timestamp heartbeats outside the persisted SSE sequence', async () => {
    const intervals: Array<() => void> = [];
    const originalInterval = globalThis.setInterval;
    const intervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void, delay: number, ...args: unknown[]) => {
      if (delay === 15_000) intervals.push(callback);
      return originalInterval(callback, delay, ...args);
    }) as typeof setInterval);
    const stored = [{ id: 'e7', sessionId: 's1', sequence: 7, type: 'text', timestamp: '', data: { text: 'persisted' } }];
    let deliver!: (event: any) => void;
    const runtime: any = {
      getEventWindow: vi.fn(async () => [...stored]),
      subscribe: vi.fn((_id: string, listener: typeof deliver) => { deliver = listener; return () => {}; }),
      appendEvent: vi.fn()
    };
    const app = await buildApp(runtime); apps.push(app); await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address(); if (!address || typeof address === 'string') throw new Error('No port');
    const controller = new AbortController();
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/sessions/s1/stream?after=6`, { signal: controller.signal });
      const reader = response.body!.getReader(); const decoder = new TextDecoder(); let content = '';
      while (!content.includes('id: 7')) { const next = await reader.read(); content += decoder.decode(next.value); }
      await vi.waitFor(() => expect(intervals).toHaveLength(1));
      const before = Date.now();
      intervals[0]!(); intervals[0]!();
      deliver({ ...stored[0], id: 'e8', sequence: 8, data: { text: 'live' } });
      while (!content.includes('id: 8')) { const next = await reader.read(); content += decoder.decode(next.value); }
      const heartbeats = content.split('\n\n').filter(frame => frame.includes('event: heartbeat'));
      expect(heartbeats).toHaveLength(2);
      for (const frame of heartbeats) {
        expect(frame).not.toMatch(/(?:^|\n)id:/);
        const data = JSON.parse(frame.split('data: ')[1]!);
        expect(Object.keys(data)).toEqual(['ts']);
        expect(data.ts).toBeGreaterThanOrEqual(before);
        expect(data.ts).toBeLessThanOrEqual(Date.now());
      }
      expect(content.match(/(?:^|\n)id: \d+/g)).toEqual(['\nid: 7', '\nid: 8']);
      expect(stored).toHaveLength(1);
      expect(runtime.appendEvent).not.toHaveBeenCalled();
      expect(runtime.getEventWindow).toHaveBeenCalledOnce();
      expect(runtime.getEventWindow).toHaveBeenCalledWith('s1', { afterSequence: 6, direction: 'forward', limit: 1_000 });
    } finally {
      controller.abort();
      intervalSpy.mockRestore();
    }
  });

  it('pages long SSE reconnect gaps in bounded batches', async () => {
    const event = (sequence: number) => ({ id: `e${sequence}`, sessionId: 's1', sequence, type: 'text', timestamp: '2026-01-01T00:00:00.000Z', data: {
      text: sequence === 500 ? '长输出🧪\n'.repeat(16_384) : String(sequence)
    } });
    const runtime: any = {
      getEventWindow: vi.fn(async (_id: string, options: any) => {
        if (options.afterSequence === 1) return Array.from({ length: 1_000 }, (_, index) => event(index + 2));
        if (options.afterSequence === 1_001) return [event(1_002)];
        return [];
      }),
      subscribe: vi.fn(() => () => {})
    };
    const app = await buildApp(runtime); apps.push(app); await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address(); if (!address || typeof address === 'string') throw new Error('No port');
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${address.port}/api/sessions/s1/stream?after=1`, { signal: controller.signal });
    const reader = response.body!.getReader(); const decoder = new TextDecoder(); let chunk = '';
    const events = Array.from({ length: 1_001 }, (_, index) => event(index + 2));
    const frame = (item: ReturnType<typeof event>) => `id: ${item.sequence}\nevent: ${item.type}\ndata: ${JSON.stringify(item)}\n\n`;
    try {
      const last = frame(events.at(-1)!);
      while (!chunk.endsWith(last)) {
        const next = await reader.read();
        if (next.done) break;
        chunk += decoder.decode(next.value, { stream: true });
      }
      expect(chunk).toBe(`: connected\n\n${events.map(frame).join('')}`);
    } finally { controller.abort(); }
    expect(runtime.getEventWindow).toHaveBeenNthCalledWith(1, 's1', { afterSequence: 1, direction: 'forward', limit: 1_000 });
    expect(runtime.getEventWindow).toHaveBeenNthCalledWith(2, 's1', { afterSequence: 1_001, direction: 'forward', limit: 1_000 });
  });

  it('waits for socket drain before loading another SSE replay batch', async () => {
    const largeText = 'x'.repeat(8 * 1_024);
    const runtime: any = {
      getEventWindow: vi.fn(async (_id: string, options: any) => options.afterSequence >= 20_001 ? []
        : Array.from({ length: 1_000 }, (_, index) => {
            const sequence = options.afterSequence + index + 1;
            return { id: `e${sequence}`, sessionId: 's1', sequence, type: 'text', timestamp: '2026-01-01T00:00:00.000Z', data: { text: largeText } };
          })),
      subscribe: vi.fn(() => () => {})
    };
    const app = await buildApp(runtime); apps.push(app); await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address(); if (!address || typeof address === 'string') throw new Error('No port');
    let response: IncomingMessage | undefined;
    const request = httpGet(`http://127.0.0.1:${address.port}/api/sessions/s1/stream?after=1`, next => { response = next; next.pause(); });
    await vi.waitFor(() => expect(response).toBeDefined());
    try {
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(runtime.getEventWindow.mock.calls.length).toBeLessThan(10);
    } finally {
      response?.destroy(); request.destroy();
    }
  });

  it('continues after the newest SSE cursor without replaying acknowledged events', async () => {
    const runtime: any = { listAgents: async () => [], listSessions: async () => [], getSession: async () => undefined, start: vi.fn(), send: vi.fn(), interrupt: vi.fn(), pause: vi.fn(), resume: vi.fn(), stop: vi.fn(), restart: vi.fn(), resolvePermission: vi.fn(), getEventWindow: vi.fn(async () => []), subscribe: vi.fn(() => () => {}) };
    const app = await buildApp(runtime); apps.push(app); await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address(); if (!address || typeof address === 'string') throw new Error('No port');
    const controller = new AbortController(); await fetch(`http://127.0.0.1:${address.port}/api/sessions/s1/stream?after=4`, { headers: { 'Last-Event-ID': '9' }, signal: controller.signal }); controller.abort();
    expect(runtime.getEventWindow).toHaveBeenCalledWith('s1', { afterSequence: 9, direction: 'forward', limit: 1_000 });
  });

  it('buffers live SSE events emitted while persisted replay is being read', async () => {
    const replayed = { id: 'e2', sessionId: 's1', sequence: 2, type: 'text', timestamp: new Date().toISOString(), data: { text: 'replayed' } };
    const live = { id: 'e3', sessionId: 's1', sequence: 3, type: 'task', timestamp: new Date().toISOString(), data: { task: { id: 't1', status: 'completed' } } };
    let listener: ((event: typeof live) => void) | undefined;
    const runtime: any = {
      getEventWindow: vi.fn(async () => { listener?.(live); return [replayed]; }),
      subscribe: vi.fn((_id: string, next: typeof listener) => { listener = next; return () => {}; })
    };
    const app = await buildApp(runtime); apps.push(app); await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address(); if (!address || typeof address === 'string') throw new Error('No port');
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${address.port}/api/sessions/s1/stream?after=1`, { signal: controller.signal });
    const reader = response.body!.getReader(); const decoder = new TextDecoder(); let chunk = '';
    while (!chunk.includes('id: 3')) { const next = await reader.read(); if (next.done) break; chunk += decoder.decode(next.value); }
    controller.abort();
    expect(chunk.indexOf('id: 2')).toBeGreaterThanOrEqual(0);
    expect(chunk.indexOf('id: 3')).toBeGreaterThan(chunk.indexOf('id: 2'));
    expect(runtime.subscribe.mock.invocationCallOrder[0]).toBeLessThan(runtime.getEventWindow.mock.invocationCallOrder[0]);
  });

  it('writes the first live SSE frame immediately and batches queued frames in order', async () => {
    const event = (sequence: number) => ({ id: `e${sequence}`, sessionId: 's1', sequence, type: 'text', timestamp: '', data: { text: 'q'.repeat(512) } });
    let listener!: (event: ReturnType<typeof event>) => void;
    const runtime: any = {
      getEventWindow: vi.fn(async () => []),
      subscribe: (_id: string, next: typeof listener) => { listener = next; return () => {}; }
    };
    const app = await buildApp(runtime); apps.push(app); await app.listen({ host: '127.0.0.1', port: 0 });
    let raw!: ServerResponse;
    app.server.once('request', (_request, response) => { raw = response; });
    const address = app.server.address(); if (!address || typeof address === 'string') throw new Error('No port');
    const controller = new AbortController();
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/sessions/s1/stream`, { signal: controller.signal });
      await vi.waitFor(() => expect(runtime.getEventWindow).toHaveBeenCalledOnce());
      const write = vi.spyOn(raw, 'write');
      listener(event(1));
      expect(write).toHaveBeenCalledOnce();
      expect(write.mock.calls[0]![0]).toMatch(/^id: 1\n/);
      for (let sequence = 2; sequence <= 100; sequence++) listener(event(sequence));
      const reader = response.body!.getReader(); const decoder = new TextDecoder();
      let content = '';
      while (!content.includes('id: 100\n')) {
        const next = await reader.read(); if (next.done) break;
        content += decoder.decode(next.value, { stream: true });
      }
      expect(Array.from(content.matchAll(/^id: (\d+)$/gm), match => Number(match[1]))).toEqual(Array.from({ length: 100 }, (_, index) => index + 1));
      expect(write.mock.calls.length).toBeGreaterThan(2);
      expect(write.mock.calls.length).toBeLessThan(10);
    } finally {
      controller.abort();
    }
  });

  it('unsubscribes immediately when the client disconnects during a slow SSE replay', async () => {
    let finishReplay: ((events: any[]) => void) | undefined;
    const replay = new Promise<any[]>(resolve => { finishReplay = resolve; });
    const unsubscribe = vi.fn();
    const runtime: any = {
      getEventWindow: vi.fn(() => replay),
      subscribe: vi.fn(() => unsubscribe)
    };
    const app = await buildApp(runtime); apps.push(app); await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address(); if (!address || typeof address === 'string') throw new Error('No port');
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${address.port}/api/sessions/s1/stream`, { signal: controller.signal });
    expect(response.status).toBe(200);
    controller.abort();
    await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalledOnce());
    finishReplay?.([]);
    // 中止后的 fetch 连接会挂到 keep-alive 超时（约 4s）才让 app.close 返回；断言已完成，直接断开以免拖慢清理。
    app.server.closeAllConnections();
  });

  it('serves bounded event windows by default and for forward cursors', async () => {
    const runtime: any = { getEventWindow: vi.fn(async () => ['window']) };
    const app = await buildApp(runtime); apps.push(app);
    expect((await app.inject({ method: 'GET', url: '/api/sessions/s1/events' })).json()).toEqual(['window']);
    expect(runtime.getEventWindow).toHaveBeenNthCalledWith(1, 's1', { afterSequence: undefined, beforeSequence: undefined, limit: undefined, direction: 'backward' });
    await app.inject({ method: 'GET', url: '/api/sessions/s1/events?after=42' });
    expect(runtime.getEventWindow).toHaveBeenNthCalledWith(2, 's1', { afterSequence: 42, beforeSequence: undefined, limit: undefined, direction: 'forward' });
    const windowed = await app.inject({ method: 'GET', url: '/api/sessions/s1/events?before=42&limit=20&direction=backward' });
    expect(windowed.json()).toEqual(['window']);
    expect(runtime.getEventWindow).toHaveBeenNthCalledWith(3, 's1', { afterSequence: undefined, beforeSequence: 42, limit: 20, direction: 'backward' });
    expect((await app.inject({ method: 'GET', url: '/api/sessions/s1/events?limit=-1' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/sessions/s1/events?limit=0' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/sessions/s1/events?limit=1001' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/sessions/s1/events?limit=20&direction=sideways' })).statusCode).toBe(400);
  });

  it('revalidates compressed session lists after filtering without recompressing unchanged JSON', async () => {
    const text = '多行内容\n'.repeat(1500);
    const sessions = [{ id: 's1', name: text }, { id: 'hidden', name: 'private' }];
    const summaries = sessions.map(({ id, name }) => ({ sessionId: id, taskId: 't1', prompt: name }));
    let allowed = true;
    const app = await buildApp({ listSessions: async () => sessions, listRunSummaries: async () => summaries } as any, {
      executionPolicy: { authorize: async (_request, id, _boundary, action) => ({ allowed: allowed && id === 's1', action, source: 'owner', code: 'test', reason: '' }) }
    });
    apps.push(app);
    const headers = { 'accept-encoding': 'gzip' };
    for (const [url, row] of [['/api/sessions', sessions[0]], ['/api/sessions/summaries', summaries[0]]] as const) {
      allowed = true;
      const plain = await app.inject({ url });
      expect(plain.json()).toEqual([row]);
      const zipped = await app.inject({ url, headers });
      expect(zipped.headers['content-encoding']).toBe('gzip');
      expect(gunzipSync(zipped.rawPayload).equals(plain.rawPayload)).toBe(true);
      expect(zipped.headers.etag).toBe(`W/${plain.headers.etag}`);
      const head = await app.inject({ method: 'HEAD', url, headers });
      expect(head.rawPayload).toHaveLength(0);
      for (const name of ['content-type', 'content-length', 'content-encoding', 'etag', 'vary']) expect(head.headers[name]).toBe(zipped.headers[name]);

      const conditional = { ...headers, 'if-none-match': String(zipped.headers.etag) };
      vi.mocked(gzip).mockClear();
      const cached = await app.inject({ url, headers: conditional });
      expect(cached.statusCode).toBe(304);
      expect(cached.rawPayload).toHaveLength(0);
      expect(gzip).not.toHaveBeenCalled();
      for (const response of [plain, zipped, cached]) {
        expect(response.headers).toMatchObject({ 'cache-control': 'private, no-cache', vary: 'Cookie, Authorization, Accept-Encoding' });
      }
      expect(cached.headers.etag).toBe(zipped.headers.etag);

      allowed = false;
      const revoked = await app.inject({ url, headers: conditional });
      expect(revoked.statusCode).toBe(200);
      expect(revoked.json()).toEqual([]);
      expect(revoked.headers.etag).not.toBe(zipped.headers.etag);
    }
  });

  it('revalidates task JSON after authorization and deferred confirmation lookup, excluding share links', async () => {
    const task = { id: 't1', sessionId: 's1', status: 'cancelled', prompt: '请确认'.repeat(3000) };
    const record = { appId: 'app', sessionId: 's1', taskId: 't1', kind: 'ask', durable: {}, state: 'pending', expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const repos = createRepositories(':memory:'); repositories.push(repos);
    const save = () => repos.config.set('lark.interaction.app.question', JSON.stringify(record));
    await save();
    let allowed = true;
    const runtime = { getTasks: vi.fn(async () => [task]), getSession: async () => ({ source: 'lark', sourceId: 'app:chat:group' }) };
    const app = await buildApp(runtime as any, {
      lark: { config: repos.config }, auth: { mode: 'open', localOnly: false, getToken: async () => undefined, getShareSecret: async () => 'secret' },
      executionPolicy: { authorize: async (_request, _id, _boundary, action) => ({ allowed, action, code: 'denied', reason: 'denied', source: 'owner' }) }
    });
    apps.push(app);
    const url = '/api/sessions/s1/tasks';
    const first = await app.inject({ url, headers: { 'accept-encoding': 'gzip' } });
    expect(first.headers.etag).toMatch(/^W\//);
    expect(JSON.parse(gunzipSync(first.rawPayload).toString())).toEqual([{ ...task, deferredQuestionStatus: 'awaiting_answer' }]);
    const headers = { 'accept-encoding': 'gzip', 'if-none-match': String(first.headers.etag) };
    vi.mocked(gzip).mockClear();
    const unchanged = await app.inject({ url, headers });
    expect(unchanged.statusCode).toBe(304);
    expect(unchanged.rawPayload).toHaveLength(0);
    expect(gzip).not.toHaveBeenCalled();
    expect(unchanged.headers).toMatchObject({ etag: first.headers.etag, 'cache-control': 'private, no-cache', vary: 'Cookie, Authorization, Accept-Encoding' });
    const shared = await app.inject({ url: url + '?share=' + signSessionShareToken('secret', 's1'), headers });
    expect(shared.statusCode).toBe(200);
    expect(shared.headers.etag).toBeUndefined();
    expect(shared.headers.vary).toBe('Accept-Encoding');
    expect(shared.rawPayload).toEqual(first.rawPayload);
    record.expiresAt = new Date(0).toISOString();
    await save();
    const changed = await app.inject({ url, headers });
    expect(changed.statusCode).toBe(200);
    expect(changed.headers.etag).not.toBe(first.headers.etag);
    expect(JSON.parse(gunzipSync(changed.rawPayload).toString())).toEqual([{ ...task, deferredQuestionStatus: 'expired' }]);
    allowed = false;
    const denied = await app.inject({ url, headers: { 'if-none-match': String(changed.headers.etag) } });
    expect(denied.statusCode).toBe(403);
    expect(denied.headers.etag).toBeUndefined();
    expect(runtime.getTasks).toHaveBeenCalledTimes(4);
  });

  it('compresses large history and task responses without changing JSON, HEAD or encoding preferences', async () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ sequence: i + 1, type: 'text', data: { text: '完整回复\n'.repeat(80) } }));
    const app = await buildApp({
      getEventWindow: async () => rows,
      getHistoryOutline: async () => ({ highWaterMark: 200, turns: rows }),
      getHistoryTurns: async () => rows,
      getTasks: async () => rows
    } as any);
    apps.push(app);
    const headers = { 'accept-encoding': 'gzip' };
    for (const suffix of ['events?limit=200', 'history?tail=200', 'history/turns?from=1&through=200', 'tasks']) {
      const url = `/api/sessions/s1/${suffix}`;
      const plain = await app.inject({ url });
      const zipped = await app.inject({ url, headers });
      expect(zipped.statusCode).toBe(200);
      expect(zipped.headers['content-encoding']).toBe('gzip');
      expect(zipped.headers['content-length']).toBe(String(zipped.rawPayload.length));
      expect(zipped.headers['content-type']).toBe(plain.headers['content-type']);
      expect(gunzipSync(zipped.rawPayload).equals(plain.rawPayload)).toBe(true);
      expect(zipped.rawPayload.length).toBeLessThan(plain.rawPayload.length);
      expect(plain.headers.vary).toBe(suffix === 'tasks' ? 'Cookie, Authorization, Accept-Encoding' : 'Accept-Encoding');
      expect(zipped.headers.vary).toBe(plain.headers.vary);
      const head = await app.inject({ method: 'HEAD', url, headers });
      expect(head.statusCode).toBe(200);
      expect(head.rawPayload).toHaveLength(0);
      for (const name of ['content-type', 'content-length', 'content-encoding', 'vary']) expect(head.headers[name]).toBe(zipped.headers[name]);
    }

    const url = '/api/sessions/s1/events';
    for (const accept of [
      '', 'br', 'gzip;q=0, *;q=1', 'identity;q=.8, gzip;q=.5',
      'gzip ;q=0, *;q=1', 'identity ;q=1, gzip;q=.5', 'gzip; q = 0, *;q=1'
    ]) {
      const response = await app.inject({ url, headers: { 'accept-encoding': accept } });
      expect(response.headers['content-encoding'], accept).toBeUndefined();
      expect(response.json()).toEqual(rows);
    }
    for (const accept of ['*', 'gzip;q=0.5, identity;q=0', 'GZIP ; q = 0.5, *;q=0']) {
      const response = await app.inject({ url, headers: { 'accept-encoding': accept } });
      expect(response.headers['content-encoding'], accept).toBe('gzip');
    }
    expect((await app.inject({ url, headers: { ...headers, range: 'bytes=0-7' } })).headers['content-encoding']).toBeUndefined();
  });

  it('keeps small history pages and failed authorization or validation responses uncompressed', async () => {
    const getEventWindow = vi.fn(async () => []);
    const app = await buildApp({ getEventWindow } as any, { executionPolicy: { authorize: async (_request, id) =>
      id === 's1' ? { allowed: true, action: 'task.view_result', code: 'allowed', reason: '', source: 'owner' }
        : { allowed: false, action: 'task.view_result', code: 'forbidden', reason: 'denied', source: 'integration' } } });
    apps.push(app);
    const headers = { 'accept-encoding': 'gzip' };
    for (const [url, status] of [['/api/sessions/denied/events', 403], ['/api/sessions/s1/events?limit=-1', 400], ['/api/sessions/s1/events', 200]] as const) {
      const response = await app.inject({ url, headers });
      expect(response.statusCode).toBe(status);
      expect(response.headers['content-encoding']).toBeUndefined();
    }
    expect(getEventWindow).toHaveBeenCalledOnce();
  });

  it('compresses a small history page when the client accepts gzip and excludes identity', async () => {
    const app = await buildApp({ getEventWindow: async () => [] } as any);
    apps.push(app);
    const url = '/api/sessions/s1/events';
    for (const accept of ['gzip, identity;q=0', 'gzip, *;q=0']) {
      const headers = { 'accept-encoding': accept };
      const response = await app.inject({ url, headers });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-encoding']).toBe('gzip');
      expect(response.rawPayload.length).toBeGreaterThan(2);
      expect(gunzipSync(response.rawPayload).toString()).toBe('[]');
      const head = await app.inject({ method: 'HEAD', url, headers });
      expect(head.statusCode).toBe(200);
      expect(head.rawPayload).toHaveLength(0);
      for (const name of ['content-type', 'content-length', 'content-encoding', 'vary']) expect(head.headers[name]).toBe(response.headers[name]);
    }
    for (const headers of [
      { 'accept-encoding': 'gzip, *;q=0, identity;q=1' },
      { 'accept-encoding': 'gzip;q=0, *;q=1, identity;q=0' },
      { 'accept-encoding': 'gzip, identity;q=0', range: 'bytes=0-1' }
    ]) {
      const response = await app.inject({ url, headers });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-encoding']).toBeUndefined();
      expect(response.body).toBe('[]');
    }
  });

  it('bounds gzip by the UTF-8 response size even when identity is excluded', async () => {
    const maxBytes = 4 * 1024 * 1024;
    // JSON framing is four bytes. A CJK character is three bytes in UTF-8.
    const within = '界'.repeat((maxBytes - 4) / 3);
    const over = within + 'a';
    const app = await buildApp({ getEventWindow: async (id: string) => [id === 'within' ? within : over] } as any);
    apps.push(app);
    const headers = { 'accept-encoding': 'gzip, identity;q=0' };
    const zipped = await app.inject({ url: '/api/sessions/within/events', headers });
    const plain = await app.inject({ url: '/api/sessions/over/events', headers });
    expect(zipped.statusCode).toBe(200);
    expect(zipped.headers['content-encoding']).toBe('gzip');
    const decoded = gunzipSync(zipped.rawPayload);
    expect(decoded.length).toBe(maxBytes);
    expect(decoded.equals(Buffer.from(JSON.stringify([within])))).toBe(true);
    expect(plain.statusCode).toBe(200);
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.rawPayload.length).toBe(maxBytes + 1);
    expect(plain.body === JSON.stringify([over])).toBe(true);
  });

  it('reserves two history compressions when session lists arrive first and caps lists at one', async () => {
    const app = await buildApp({
      listSessions: async () => [], listRunSummaries: async () => [], getTasks: async () => [],
      getEventWindow: async () => [], getHistoryOutline: async () => [], getHistoryTurns: async () => []
    } as any);
    apps.push(app);
    const get = (url: string) => app.inject({ url, headers: { 'accept-encoding': 'gzip, identity;q=0' } });
    const compress = vi.mocked(gzip).mockClear();
    const callbacks: Array<() => void> = [];
    const hold = (...[payload, options, callback]: Parameters<typeof gzip>) => {
      callbacks.push(() => callback(null, gzipSync(payload, options)));
    };
    compress.mockImplementationOnce(hold);
    const occupied = [get('/api/sessions')];
    try {
      await vi.waitFor(() => expect(callbacks).toHaveLength(1));
      const summaries = await get('/api/sessions/summaries');
      expect(summaries.statusCode).toBe(200);
      expect(summaries.headers['content-encoding']).toBeUndefined();
      expect(summaries.body).toBe('[]');

      compress.mockImplementationOnce(hold).mockImplementationOnce(hold);
      occupied.push(get('/api/sessions/s1/events'), get('/api/sessions/s1/history'));
      await vi.waitFor(() => expect(callbacks).toHaveLength(3));
      for (const [url, body] of [['/api/sessions/s1/tasks', '[]'], ['/api/sessions/s1/history/turns?from=1&through=1', '{"turns":[]}']]) {
        const overflow = await get(url);
        expect(overflow.statusCode).toBe(200);
        expect(overflow.headers['content-encoding']).toBeUndefined();
        expect(overflow.body).toBe(body);
      }
      expect(compress).toHaveBeenCalledTimes(3);
    } finally {
      for (const resume of callbacks) resume();
    }
    for (const response of await Promise.all(occupied)) {
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-encoding']).toBe('gzip');
      expect(gunzipSync(response.rawPayload).toString()).toBe('[]');
    }
    expect((await get('/api/sessions/s1/tasks')).headers['content-encoding']).toBe('gzip');
  });

  it('returns the original history while both compression slots are busy or when gzip fails', async () => {
    const app = await buildApp({ getEventWindow: async () => [] } as any);
    apps.push(app);
    const request = { url: '/api/sessions/s1/events', headers: { 'accept-encoding': 'gzip, identity;q=0' } };
    const compress = vi.mocked(gzip).mockClear();
    const callbacks: Array<() => void> = [];
    const hold = (...[payload, options, callback]: Parameters<typeof gzip>) => {
      callbacks.push(() => callback(null, gzipSync(payload, options)));
    };
    compress.mockImplementationOnce(hold).mockImplementationOnce(hold);
    const occupied = Promise.all([app.inject(request), app.inject(request)]);
    try {
      await vi.waitFor(() => expect(callbacks).toHaveLength(2));
      const overflow = await app.inject(request);
      expect(overflow.statusCode).toBe(200);
      expect(overflow.headers['content-encoding']).toBeUndefined();
      expect(overflow.body).toBe('[]');
      expect(compress).toHaveBeenCalledTimes(2);
    } finally {
      for (const resume of callbacks) resume();
    }
    for (const response of await occupied) {
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-encoding']).toBe('gzip');
      expect(gunzipSync(response.rawPayload).toString()).toBe('[]');
    }
    compress.mockImplementationOnce((_payload, _options, callback) => {
      callback(new Error('gzip unavailable'), Buffer.alloc(0));
    });
    const failed = await app.inject(request);
    expect(failed.statusCode).toBe(200);
    expect(failed.headers['content-encoding']).toBeUndefined();
    expect(failed.body).toBe('[]');
    const recovered = await app.inject(request);
    expect(recovered.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(recovered.rawPayload).toString()).toBe('[]');
  });

  it('serves the bundled Web UI while preserving API 404 responses', async () => {
    const webRoot = await mkdtemp(join(tmpdir(), 'dutydeck-web-')); tempDirectories.push(webRoot);
    await mkdir(join(webRoot, 'assets'));
    await writeFile(join(webRoot, 'index.html'), '<main>Dutydeck UI</main>');
    await writeFile(join(webRoot, 'assets', 'app.js'), 'globalThis.dutydeck = true;');
    const runtime: any = { listAgents: async () => [], listSessions: async () => [], getSession: async () => undefined, start: vi.fn(), send: vi.fn(), interrupt: vi.fn(), pause: vi.fn(), resume: vi.fn(), stop: vi.fn(), restart: vi.fn(), resolvePermission: vi.fn(), getEvents: vi.fn(async () => []), getTasks: vi.fn(async () => []), subscribe: vi.fn(() => () => {}) };
    const app = await buildApp(runtime, { webRoot }); apps.push(app);

    const index = await app.inject({ method: 'GET', url: '/' });
    expect(index.statusCode).toBe(200); expect(index.headers['content-type']).toContain('text/html'); expect(index.body).toContain('Dutydeck UI');
    const asset = await app.inject({ method: 'GET', url: '/assets/app.js' });
    expect(asset.statusCode).toBe(200); expect(asset.headers['cache-control']).toContain('immutable');
    expect((await app.inject({ method: 'GET', url: '/sessions/s1' })).body).toContain('Dutydeck UI');
    // Agent 输出里的外部图片不能在页面打开时被加载；SPA 壳（含分享页）都带同一份 img-src 限制。
    for (const url of ['/', '/sessions/s1', '/share/ses_1']) {
      for (const method of ['GET', 'HEAD'] as const) expect((await app.inject({ method, url })).headers['content-security-policy'], `${method} ${url}`).toBe("img-src 'self' data: blob:");
    }
    const api = await app.inject({ method: 'GET', url: '/api/not-real' });
    expect(api.statusCode).toBe(404); expect(api.json().error.code).toBe('NOT_FOUND');
  });

  it('serves precompressed static sidecars by Accept-Encoding and keeps HEAD metadata identical to GET', async () => {
    const webRoot = await mkdtemp(join(tmpdir(), 'dutydeck-web-')); tempDirectories.push(webRoot);
    await mkdir(join(webRoot, 'assets'));
    const source = '/* static asset 中文 */'.repeat(4096);
    await writeFile(join(webRoot, 'index.html'), '<main>UI</main>');
    await writeFile(join(webRoot, 'index.html.gz'), gzipSync('<main>UI</main>'));
    await writeFile(join(webRoot, 'assets/app.js'), source);
    await writeFile(join(webRoot, 'assets/app.js.gz'), gzipSync(source));
    await writeFile(join(webRoot, 'assets/app.js.br'), brotliCompressSync(source));
    await writeFile(join(webRoot, 'assets/plain.js'), source);
    const app = await buildApp({} as any, { webRoot }); apps.push(app);
    const decode = (payload: Buffer, encoding: unknown) => (encoding === 'br' ? brotliDecompressSync(payload) : encoding === 'gzip' ? gunzipSync(payload) : payload).toString();
    // [Accept-Encoding, 两种副本都有的资源, 只有 gzip 副本的 index.html]；plain.js 没有副本，始终回原文件。
    const cases: Array<[Record<string, string>, string | undefined, string | undefined]> = [
      [{}, undefined, undefined],
      [{ 'accept-encoding': 'gzip' }, 'gzip', 'gzip'],
      [{ 'accept-encoding': 'gzip, deflate, br' }, 'br', 'gzip'],
      [{ 'accept-encoding': 'gzip;q=1, br;q=0.5' }, 'gzip', 'gzip'],
      [{ 'accept-encoding': '*' }, 'br', 'gzip'],
      [{ 'accept-encoding': 'gzip;q=0' }, undefined, undefined],
      [{ 'accept-encoding': '*;q=0' }, undefined, undefined],
      [{ 'accept-encoding': 'br, identity;q=0' }, 'br', undefined],
      // 不实现 Range：照旧回完整 200，并且回原文件，字节区间不会落在压缩数据上。
      [{ 'accept-encoding': 'gzip, br', range: 'bytes=0-9' }, undefined, undefined]
    ];
    const read = vi.spyOn(fs, 'readFile');
    try {
      for (const [headers, assetEncoding, indexEncoding] of cases) {
        for (const url of ['/assets/app.js', '/assets/plain.js', '/', '/sessions/s1']) {
          const expected = url === '/assets/app.js' ? assetEncoding : url === '/assets/plain.js' ? undefined : indexEncoding;
          read.mockClear();
          const get = await app.inject({ method: 'GET', url, headers });
          expect(get.statusCode).toBe(200);
          expect(get.headers['content-encoding'], `${url} ${JSON.stringify(headers)}`).toBe(expected);
          expect(get.headers.vary).toBe('Accept-Encoding');
          expect(decode(get.rawPayload, get.headers['content-encoding'])).toBe(url.startsWith('/assets/') ? source : '<main>UI</main>');
          expect(get.headers['content-type']).toContain(url.startsWith('/assets/') ? 'text/javascript' : 'text/html');
          // 发压缩副本时不再读原文件正文；回原文件时只读一次。
          const original = join(webRoot, url.startsWith('/assets/') ? url : 'index.html');
          expect(read.mock.calls.filter(([file]) => String(file) === original)).toHaveLength(expected ? 0 : 1);
          read.mockClear();
          const head = await app.inject({ method: 'HEAD', url, headers });
          expect(head.statusCode).toBe(200); expect(head.rawPayload.length).toBe(0);
          for (const name of ['content-type', 'content-length', 'cache-control', 'content-encoding', 'vary']) expect(head.headers[name]).toBe(get.headers[name]);
          expect(Number(head.headers['content-length'])).toBe(get.rawPayload.length);
          expect(read).not.toHaveBeenCalled();
        }
      }
    } finally { read.mockRestore(); }
  });

  it('preserves static HEAD symlinks, directory rejection, SPA errors, and path boundaries', async () => {
    const webRoot = await mkdtemp(join(tmpdir(), 'dutydeck-web-')); tempDirectories.push(webRoot);
    await mkdir(join(webRoot, 'assets'));
    await writeFile(join(webRoot, 'index.html'), '<main>UI</main>');
    await writeFile(join(webRoot, 'assets/app.js'), 'asset');
    await symlink(join(webRoot, 'assets/app.js'), join(webRoot, 'assets/link.js'));
    await mkdir(join(webRoot, 'assets/directory.js'));
    const app = await buildApp({} as any, { webRoot }); apps.push(app);
    for (const method of ['GET', 'HEAD'] as const) {
      const link = await app.inject({ method, url: '/assets/link.js' });
      expect(link.statusCode).toBe(200); expect(link.headers['content-length']).toBe('5');
      expect(link.body).toBe(method === 'GET' ? 'asset' : '');
      for (const url of ['/assets/directory.js', '/assets/missing.js', '/api/not-real', '/%2e%2e%2fsecret']) expect((await app.inject({ method, url })).statusCode).toBe(404);
      expect((await app.inject({ method, url: '/%zz' })).statusCode).toBe(400);
    }
    expect((await app.inject({ method: 'POST', url: '/sessions/s1' })).statusCode).toBe(404);
    await rm(join(webRoot, 'index.html'));
    for (const method of ['GET', 'HEAD'] as const) {
      const missing = await app.inject({ method, url: '/sessions/s1' });
      expect(missing.statusCode).toBe(404);
      if (method === 'GET') expect(missing.json().error.code).toBe('WEB_UI_NOT_FOUND');
    }
  });

  it('keeps unreadable originals unavailable and closes HEAD handles when metadata fails', async () => {
    const webRoot = await mkdtemp(join(tmpdir(), 'dutydeck-web-')); tempDirectories.push(webRoot);
    await mkdir(join(webRoot, 'assets'));
    const original = join(webRoot, 'assets/app.js');
    await writeFile(original, 'asset');
    const app = await buildApp({} as any, { webRoot }); apps.push(app);
    const realOpen = fs.open; const realRead = fs.readFile;
    const denied = Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    const open = vi.spyOn(fs, 'open'); const read = vi.spyOn(fs, 'readFile');
    try {
      open.mockImplementation(((path: string, ...args: any[]) => path === original ? Promise.reject(denied) : (realOpen as any)(path, ...args)) as any);
      read.mockImplementation(((path: string, ...args: any[]) => path === original ? Promise.reject(denied) : (realRead as any)(path, ...args)) as any);
      for (const method of ['GET', 'HEAD'] as const) expect((await app.inject({ method, url: '/assets/app.js' })).statusCode).toBe(404);
      const close = vi.fn(async () => {});
      open.mockResolvedValueOnce({ stat: async () => { throw new Error('metadata failure'); }, close } as any);
      read.mockClear();
      expect((await app.inject({ method: 'HEAD', url: '/assets/app.js' })).statusCode).toBe(404);
      expect(read).not.toHaveBeenCalled(); expect(close).toHaveBeenCalledOnce();
    } finally { open.mockRestore(); read.mockRestore(); }
  });

  it('中央豁免名单：静态壳、自鉴权 agent-tools 与 relay capability 放行，其余 /api/* 要 token', async () => {
    // 守的是 app.ts 里那份 exempt 规则本身（auth 中间件的通用逻辑另有测试）。
    // 名单是"谁可以不带 token 就访问"，加一条就等于开一个口子，必须显式对拍。
    //
    // relay 只有 POST /send、/ask 可用会话 HMAC 自鉴权；人类查看/回答 ask 仍需 access token。
    const repos = createRepositories(':memory:'); repositories.push(repos);
    const app = await buildApp({} as any, {
      auth: { getToken: async () => 'secret-token', localOnly: false },
    }); apps.push(app);

    const remote = { remoteAddress: '8.8.8.8' } as const;
    // 豁免：静态壳（不含会话数据）
    expect((await app.inject({ method: 'GET', url: '/', ...remote })).statusCode).not.toBe(401);
    // 豁免：lark agent-tools 自带 Bearer 机制
    expect((await app.inject({ method: 'GET', url: '/api/lark/agent-tools/self', ...remote })).statusCode).not.toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/relay/sessions/self/send', ...remote })).statusCode).not.toBe(401);
    // 豁免：CI 回调前缀，路由自己校验签名
    expect((await app.inject({ method: 'POST', url: '/api/hooks/ci', ...remote })).statusCode).not.toBe(401);
    // 浏览器认证入口公开，但只返回认证状态；登录后 cookie 才能访问业务 API。
    expect((await app.inject({ method: 'GET', url: '/api/auth/status', ...remote })).json()).toEqual({ authenticated: false, required: true });
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: 'dutydeck.test' }, payload: { token: 'secret-token' }, ...remote });
    expect(login.statusCode).toBe(200);
    expect(login.headers['set-cookie']).toContain('dutydeck_access=secret-token');
    expect((await app.inject({ method: 'GET', url: '/api/sessions', headers: { cookie: login.headers['set-cookie'] }, ...remote })).statusCode).not.toBe(401);

    // 非豁免：这些必须 401
    for (const url of ['/api/sessions', '/api/agents', '/api/relay/sessions/self/asks']) {
      expect(
        (await app.inject({ method: 'GET', url, ...remote })).statusCode,
        `${url} 不在豁免名单里，无 token 的远程请求必须 401`,
      ).toBe(401);
    }
  });

  it('分享 token 只能读绑定会话的详情、事件和任务，其他会话和写接口仍要登录', async () => {
    const runtime: any = {
      getSession: vi.fn(async (id: string) => ({ id })), getHistoryOutline: vi.fn(async () => ({ turns: [], highWaterMark: 0, liveAfter: 0 })), getEventWindow: vi.fn(async () => []), getTasks: vi.fn(async () => []),
      send: vi.fn(), archive: vi.fn(), listSessions: vi.fn(async () => [])
    };
    const app = await buildApp(runtime, {
      auth: { mode: 'token', getToken: async () => 'secret-token', localOnly: false, getShareSecret: async () => 'share-secret' },
    }); apps.push(app);
    const remote = { remoteAddress: '8.8.8.8' } as const;
    const share = signSessionShareToken('share-secret', 'ses_1');
    for (const url of ['/api/sessions/ses_1', '/api/sessions/ses_1/history', '/api/sessions/ses_1/events', '/api/sessions/ses_1/tasks']) {
      expect((await app.inject({ method: 'GET', url: `${url}?share=${share}`, ...remote })).statusCode, url).toBe(200);
    }
    for (const request of [
      { method: 'GET', url: `/api/sessions/ses_2?share=${share}` },
      { method: 'GET', url: `/api/sessions/ses_2/history?share=${share}` },
      { method: 'GET', url: `/api/sessions?share=${share}` },
      { method: 'GET', url: `/api/sessions/ses_1/workspace?share=${share}` },
      { method: 'POST', url: `/api/sessions/ses_1/send?share=${share}`, payload: { prompt: 'hi' } },
      { method: 'POST', url: `/api/sessions/ses_1/archive?share=${share}` },
    ] as const) {
      expect((await app.inject({ ...request, ...remote })).statusCode, `${request.method} ${request.url}`).toBe(401);
    }
    expect(runtime.getSession).toHaveBeenCalledTimes(1);
    expect(runtime.send).not.toHaveBeenCalled();
    expect(runtime.archive).not.toHaveBeenCalled();
  });

  it('一次性登录链接免 token：GET/HEAD 只回确认页，POST 兑换出能访问业务 API 的 cookie；其他方法照常鉴权', async () => {
    const loginLinks = new LoginLinkStore();
    const app = await buildApp({ listSessions: async () => [] } as any, {
      auth: { mode: 'token', getToken: async () => 'secret-token', localOnly: false, loginLinks },
    }); apps.push(app);
    const remote = { remoteAddress: '8.8.8.8' } as const;
    expect((await app.inject({ method: 'GET', url: '/api/auth/link?code=forged', ...remote })).statusCode).toBe(400);
    const code = loginLinks.issue('ses_1');
    for (const method of ['GET', 'HEAD'] as const) {
      const page = await app.inject({ method, url: `/api/auth/link?code=${code}`, ...remote });
      expect(page.statusCode).toBe(200);
      expect(page.headers['set-cookie']).toBeUndefined();
    }
    for (const method of ['PUT', 'PATCH', 'DELETE'] as const) {
      expect((await app.inject({ method, url: `/api/auth/link?code=${code}`, ...remote })).statusCode).toBe(401);
    }
    const redeemed = await app.inject({ method: 'POST', url: '/api/auth/link', headers: { host: 'dutydeck.test', 'content-type': 'application/x-www-form-urlencoded' },
      payload: `code=${code}`, ...remote });
    expect(redeemed.statusCode).toBe(303);
    expect(redeemed.headers.location).toBe('/sessions/ses_1');
    expect(redeemed.headers['set-cookie']).toContain('dutydeck_access=secret-token');
    expect((await app.inject({ method: 'GET', url: '/api/sessions', headers: { cookie: redeemed.headers['set-cookie'] as string }, ...remote })).statusCode).toBe(200);
  });

});

it('includes reported attention in summary polling and changes its ETag after clearing', async () => {
  const taskReport = { schemaVersion: 1, taskId: 't', sessionId: 's', status: 'waiting', question: '今天发布吗？', reportedAt: '2026-11-01T00:00:00.000Z' };
  let report: typeof taskReport | undefined = taskReport;
  const runtime = { listRunSummaries: async () => [{ sessionId: 's', taskId: 't' }], getSessionTaskReport: async () => report };
  const app = await buildApp(runtime as any); apps.push(app);
  const response = await app.inject({ method: 'GET', url: '/api/sessions/summaries' });
  expect(response.json()[0].taskReport).toEqual(taskReport);
  report = undefined;
  const cleared = await app.inject({ method: 'GET', url: '/api/sessions/summaries', headers: { 'if-none-match': String(response.headers.etag) } });
  expect(cleared.statusCode).toBe(200); expect(cleared.json()[0].taskReport).toBeUndefined();
});
