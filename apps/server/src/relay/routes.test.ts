import { request } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../tests/support/wait-for-defaults.js';
import { buildApp } from '../app.js';
import { createRepositories } from '@dutydeck/storage';
import { createRelayAskStore } from './ask-store.js';
import { RelayAskBroker, RelayCapabilityRegistry, relayDiffDigest } from '@dutydeck/relay';
import type { AgentEvent, EventType, Session } from '@dutydeck/shared';

const apps: any[] = [];
const repositories: Array<ReturnType<typeof createRepositories>> = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
  for (const repository of repositories.splice(0)) repository.close();
});

/**
 * 最小 runtime 替身：只实现 relay 真正用到的三个方法
 * （publishSessionEvent / subscribe / getEvents），并保留真实的
 * 序号推进与 fan-out 语义，用来验证「消息确实进了事件流」。
 */
function fakeRuntime(sessions: Record<string, Session | undefined>) {
  const events: AgentEvent[] = [];
  const listeners = new Map<string, Set<(event: AgentEvent) => void>>();
  let sequence = 0;
  return {
    events,
    listeners,
    getActiveTaskContext() { return undefined; },
    captureSessionContinuation(id: string) {
      const runId = sessions[id]?.runId;
      return () => { const current = sessions[id]; return !current || current.runId !== runId || current.archivedAt || ['stopped', 'failed'].includes(current.state) ? 'ended' : 'available'; };
    },
    async getSession(id: string) { return sessions[id]; },
    async publishSessionEvent(sessionId: string, type: EventType, data: unknown) {
      const session = sessions[sessionId];
      if (!session) throw Object.assign(new Error('missing'), { statusCode: 404 });
      const event: AgentEvent = { id: `evt_${++sequence}`, sessionId, sequence, type, timestamp: new Date().toISOString(), data };
      events.push(event);
      for (const listener of listeners.get(sessionId) ?? []) listener(event);
      return event;
    },
    subscribe(sessionId: string, listener: (event: AgentEvent) => void) {
      const set = listeners.get(sessionId) ?? new Set();
      set.add(listener);
      listeners.set(sessionId, set);
      return () => set.delete(listener);
    },
    async getEvents(sessionId: string, after = 0) { return events.filter(e => e.sessionId === sessionId && e.sequence > after); }
  };
}

const session = (id: string, state = 'idle'): Session => ({
  id, agentId: 'claude-code', state: state as Session['state'], cwd: '/tmp',
  runId: 'run_1', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
});

async function harness(sessions: Record<string, Session | undefined> = { ses_a: session('ses_a') }) {
  const runtime = fakeRuntime(sessions);
  const capabilities = new RelayCapabilityRegistry(
    { async get(id) { const found = sessions[id]; return found && { id: found.id, state: found.state, archivedAt: found.archivedAt }; } },
    'http://127.0.0.1:4310',
    'test-secret'
  );
  const broker = new RelayAskBroker({
    async publish(sessionId, input) {
      await runtime.publishSessionEvent(sessionId, 'text', { text: input.text, relay: input.kind, ...(input.askId ? { askId: input.askId } : {}) });
    }
  });
  const app = await buildApp(runtime as any, { relay: { runtime: runtime as any, capabilities, broker } });
  apps.push(app);
  return { app, runtime, capabilities, broker };
}

async function remoteHarness(sessions: Record<string, Session | undefined> = { ses_a: session('ses_a') }, mode: 'token' | 'open' = 'token') {
  const runtime = fakeRuntime(sessions);
  const capabilities = new RelayCapabilityRegistry(
    { async get(id) { const found = sessions[id]; return found && { id: found.id, state: found.state, archivedAt: found.archivedAt }; } },
    'http://127.0.0.1:4310', 'test-secret'
  );
  const app = await buildApp(runtime as any, {
    auth: { mode, getToken: async () => 'access-token', localOnly: false },
    relay: { runtime: runtime as any, capabilities }
  });
  apps.push(app);
  return { app, runtime, capabilities };
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

describe('relay routes — authentication', () => {
  it('uses the capability bearer directly in remote mode while human relay routes retain access auth', async () => {
    const { app, capabilities, runtime } = await remoteHarness();
    const capability = auth(capabilities.tokenFor('ses_a'));
    const sent = await app.inject({ method: 'POST', url: '/api/relay/sessions/self/send', headers: capability, payload: { text: 'remote child progress' }, remoteAddress: '203.0.113.7' });
    expect(sent.statusCode).toBe(200);
    expect(runtime.events).toHaveLength(1);

    expect((await app.inject({ method: 'GET', url: '/api/relay/sessions/ses_a/asks', headers: capability, remoteAddress: '203.0.113.7' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/relay/sessions/ses_a/asks', headers: auth('access-token'), remoteAddress: '203.0.113.7' })).statusCode).toBe(200);
  });

  it('rejects a request with no token, a garbage token, and another session\'s token', async () => {
    const { app, capabilities, runtime } = await harness({ ses_a: session('ses_a'), ses_b: session('ses_b') });

    const missing = await app.inject({ method: 'POST', url: '/api/relay/sessions/ses_a/send', payload: { text: 'hi' } });
    expect(missing.statusCode).toBe(401);
    expect(missing.json().error.code).toBe('RELAY_CONTEXT_REQUIRED');

    const garbage = await app.inject({ method: 'POST', url: '/api/relay/sessions/ses_a/send', headers: auth('nope'), payload: { text: 'hi' } });
    expect(garbage.statusCode).toBe(401);

    // 拿 B 的 token 打 A 的路径：必须 401
    const crossed = await app.inject({ method: 'POST', url: '/api/relay/sessions/ses_a/send', headers: auth(capabilities.tokenFor('ses_b')), payload: { text: 'hi' } });
    expect(crossed.statusCode).toBe(401);
    expect(crossed.json().error.code).toBe('RELAY_UNAUTHORIZED');

    // 三次被拒都不能有任何事件落进流里
    expect(runtime.events).toHaveLength(0);
  });

  it('keeps relay capability authentication in explicit open access mode', async () => {
    const { app, runtime } = await remoteHarness({ ses_a: session('ses_a') }, 'open');
    const rejected = await app.inject({ method: 'POST', url: '/api/relay/sessions/self/send', headers: auth('garbage'), payload: { text: 'must not land' } });
    expect(rejected.statusCode).toBe(401);
    expect(runtime.events).toHaveLength(0);
  });

  it('binds the message to the token\'s session even if the path claims another one', async () => {
    const { app, capabilities, runtime } = await harness({ ses_a: session('ses_a'), ses_b: session('ses_b') });
    // 用 self 占位（CLI 的实际形态）：会话完全由 token 决定
    const response = await app.inject({ method: 'POST', url: '/api/relay/sessions/self/send', headers: auth(capabilities.tokenFor('ses_b')), payload: { text: 'from b' } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ sessionId: 'ses_b' });
    expect(runtime.events.map(e => e.sessionId)).toEqual(['ses_b']);
  });
});

describe('relay send — reaches the event stream', () => {
  it('appends a text event carrying the relay marker', async () => {
    const { app, capabilities, runtime } = await harness();
    const response = await app.inject({ method: 'POST', url: '/api/relay/sessions/self/send', headers: auth(capabilities.tokenFor('ses_a')), payload: { text: '中途进度' } });

    expect(response.statusCode).toBe(200);
    expect(runtime.events).toHaveLength(1);
    expect(runtime.events[0]).toMatchObject({ sessionId: 'ses_a', type: 'text', sequence: 1, data: { text: '中途进度', relay: 'send' } });
    // 不能标成 user，否则 Web 时间线会把它当成新一轮的起点而切碎轮次
    expect((runtime.events[0]!.data as any).role).toBeUndefined();
  });

  it('is visible to a live subscriber (the SSE fan-out path)', async () => {
    const { app, capabilities, runtime } = await harness();
    const seen: AgentEvent[] = [];
    runtime.subscribe('ses_a', event => seen.push(event));

    await app.inject({ method: 'POST', url: '/api/relay/sessions/self/send', headers: auth(capabilities.tokenFor('ses_a')), payload: { text: 'live' } });

    expect(seen.map(e => (e.data as any).text)).toEqual(['live']);
  });

  it('rejects an empty message with 400 and writes nothing', async () => {
    const { app, capabilities, runtime } = await harness();
    const response = await app.inject({ method: 'POST', url: '/api/relay/sessions/self/send', headers: auth(capabilities.tokenFor('ses_a')), payload: { text: '  ' } });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('RELAY_MESSAGE_REQUIRED');
    expect(runtime.events).toHaveLength(0);
  });
});

describe('relay ask — blocking round trip over HTTP', () => {
  it('accepts text-only diffs from active Lark turns and blocks forged Web answers even with a correct digest', async () => {
    const sessions = { ses_a: { ...session('ses_a', 'running'), source: 'lark' as const } };
    const runtime = { ...fakeRuntime(sessions), getActiveTaskContext: () => ({ taskId: 'task', attemptId: 'attempt' }) };
    const capabilities = new RelayCapabilityRegistry({ get: async () => sessions.ses_a }, 'http://127.0.0.1:4310', 'test-secret');
    const repos = createRepositories(':memory:'); repositories.push(repos);
    const broker = new RelayAskBroker({ publish: async () => {} }, createRelayAskStore(repos.config));
    const app = await buildApp(runtime as any, { relay: { runtime: runtime as any, capabilities, broker } });
    apps.push(app);
    const headers = auth(capabilities.tokenFor('ses_a'));
    const post = (fields: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/relay/sessions/self/ask', headers,
      payload: { requestId: 'test', question: '采用吗？', choices: [{ label: '是' }], ...fields } });
    const diff = '--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n';
    for (const fields of [{ diffFile: '/tmp/a' }, { diff: '/tmp/a' }, { diff: diff.replace('new', 'TOKEN=example') }])
      expect((await post(fields)).statusCode).toBe(400);
    expect(broker.listPending()).toHaveLength(0);
    const waiting = post({ diff }).then(value => value.json());
    try {
      await vi.waitFor(() => expect(broker.listPending()).toHaveLength(1));
      const record = broker.listPending()[0]!;
      expect(record).toMatchObject({ diff, taskId: 'task', attemptId: 'attempt' });
      const reply = await app.inject({ method: 'POST', url: `/api/relay/sessions/ses_a/asks/${record.id}/answer`,
        payload: { answer: '是', diffDigest: relayDiffDigest(record) } });
      expect(reply.statusCode).toBe(409);
      expect(reply.json().error.code).toBe('RELAY_DIFF_REVIEW_REQUIRED');
      expect(broker.get(record.id)?.status).toBe('pending');
    } finally {
      broker.cancelSession('ses_a'); await broker.flush(); await waiting; broker.close();
    }
  });

  it.each([
    ['requiredContract', { question: 'q', requiredContract: 'approval' }, 'RELAY_INVALID_ASK'],
    ['approvers', { question: 'q', approvers: ['owner'] }, 'RELAY_INVALID_ASK'],
    ['array body', [], 'RELAY_INVALID_ASK'],
    ['string body', 'q', 'RELAY_INVALID_ASK'],
    ['number body', 1, 'RELAY_INVALID_ASK'],
    ['boolean body', true, 'RELAY_INVALID_ASK'],
    // The route's existing null-body fallback becomes an empty object, still rejected with 400.
    ['null body', null, 'RELAY_QUESTION_REQUIRED'],
    ['number question', { question: 1 }, 'RELAY_QUESTION_REQUIRED'],
    ['string multiple', { question: 'q', choices: [{ label: 'yes' }], multiple: 'true' }, 'RELAY_INVALID_MULTIPLE'],
    ['null timeout', { question: 'q', timeoutMs: null }, 'RELAY_INVALID_TIMEOUT']
  ])('returns 400 for %s without creating a question or event', async (_name, payload, code) => {
    const { app, capabilities, broker, runtime } = await harness();
    let settled = false;
    const response = app.inject({ method: 'POST', url: '/api/relay/sessions/self/ask', headers: { ...auth(capabilities.tokenFor('ses_a')), 'content-type': 'application/json' }, payload: JSON.stringify(payload) }).then(result => {
      settled = true;
      return result;
    });
    await vi.waitFor(() => expect(settled || broker.listPending().length > 0).toBe(true));
    try {
      expect(broker.listPending()).toEqual([]);
      expect(runtime.events).toEqual([]);
      const result = await response;
      expect(result.statusCode).toBe(400);
      expect(result.json().error.code).toBe(code);
      expect(runtime.listeners.get('ses_a')?.size ?? 0).toBe(0);
    } finally {
      broker.close();
      await response;
    }
  });

  it('keeps token and session authentication for invalid ask payloads', async () => {
    const { app, capabilities, broker, runtime } = await harness({ ses_a: session('ses_a'), ses_b: session('ses_b') });
    const payload = { question: 'q', approvers: ['owner'] };
    for (const headers of [{}, auth('garbage'), auth(capabilities.tokenFor('ses_b'))]) {
      const response = await app.inject({ method: 'POST', url: '/api/relay/sessions/ses_a/ask', headers, payload });
      expect(response.statusCode).toBe(401);
    }
    expect(broker.listPending()).toEqual([]);
    expect(runtime.events).toEqual([]);
  });

  it('holds the response open until the user answers, then returns the answer', async () => {
    const { app, capabilities, broker, runtime } = await harness();

    const inFlight = app.inject({ method: 'POST', url: '/api/relay/sessions/self/ask', headers: auth(capabilities.tokenFor('ses_a')), payload: { question: '继续吗？', timeoutMs: 30_000 } });
    let done = false;
    void inFlight.then(() => { done = true; });

    // 问题先落进事件流
    await vi.waitFor(() => expect(broker.listPending('ses_a')).toHaveLength(1));
    expect(runtime.events[0]).toMatchObject({ type: 'text', data: { relay: 'ask', text: '继续吗？' } });
    // 响应此刻仍被扣住
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(done).toBe(false);

    const askId = broker.listPending('ses_a')[0]!.id;
    const answered = await app.inject({ method: 'POST', url: `/api/relay/sessions/ses_a/asks/${askId}/answer`, payload: { answer: '继续' } });
    expect(answered.statusCode).toBe(200);

    const response = await inFlight;
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'answered', answer: '继续' });
    expect(runtime.events.map(e => (e.data as any).relay)).toEqual(['ask', 'answer']);
    expect(runtime.listeners.get('ses_a')?.size ?? 0).toBe(0);
  });

  it('returns expired (not an error) when nobody answers in time', async () => {
    const { app, capabilities, runtime } = await harness();
    const response = await app.inject({ method: 'POST', url: '/api/relay/sessions/self/ask', headers: auth(capabilities.tokenFor('ses_a')), payload: { question: '在吗', timeoutMs: 1_000 } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'expired' });
    expect(runtime.listeners.get('ses_a')?.size ?? 0).toBe(0);
  });

  it('keeps a shared listener until both concurrent asks finish', async () => {
    const { app, capabilities, broker, runtime } = await harness();
    const ask = (question: string) => app.inject({ method: 'POST', url: '/api/relay/sessions/self/ask', headers: auth(capabilities.tokenFor('ses_a')), payload: { question, timeoutMs: 30_000 } }).then(response => response.json());
    const first = ask('first');
    const second = ask('second');
    await vi.waitFor(() => expect(broker.listPending('ses_a')).toHaveLength(2));
    expect(runtime.listeners.get('ses_a')?.size).toBe(1);
    await broker.answer(broker.listPending('ses_a').find(item => item.question === 'first')!.id, 'ok');
    expect(await first).toMatchObject({ status: 'answered' });
    expect(runtime.listeners.get('ses_a')?.size).toBe(1);
    await runtime.publishSessionEvent('ses_a', 'status', { state: 'stopped' });
    expect(await second).toMatchObject({ status: 'cancelled' });
    expect(runtime.listeners.get('ses_a')?.size).toBe(0);
  });

  it('keeps the listener while another ask is still resolving its capability', async () => {
    const { app, capabilities, broker, runtime } = await harness();
    const ask = (question: string) => app.inject({ method: 'POST', url: '/api/relay/sessions/self/ask', headers: auth(capabilities.tokenFor('ses_a')), payload: { question, timeoutMs: 30_000 } }).then(response => response.json());
    const first = ask('first');
    await vi.waitFor(() => expect(broker.listPending('ses_a')).toHaveLength(1));
    let release!: () => void;
    const resolving = new Promise<void>(resolve => { release = resolve; });
    const resolve = capabilities.resolve.bind(capabilities);
    let calls = 0;
    vi.spyOn(capabilities, 'resolve').mockImplementation(async (...args) => {
      if (++calls === 2) await resolving;
      return resolve(...args);
    });
    const second = ask('second');
    try {
      await vi.waitFor(() => expect(calls).toBe(2));
      await broker.answer(broker.listPending('ses_a')[0]!.id, 'ok');
      expect(await first).toMatchObject({ status: 'answered' });
      expect(broker.listPending('ses_a')).toHaveLength(0);
      expect(runtime.listeners.get('ses_a')?.size).toBe(1);
      release();
      await vi.waitFor(() => expect(broker.listPending('ses_a')).toHaveLength(1));
      await runtime.publishSessionEvent('ses_a', 'status', { state: 'stopped' });
      expect(await second).toMatchObject({ status: 'cancelled' });
      expect(runtime.listeners.get('ses_a')?.size).toBe(0);
    } finally {
      release(); broker.close(); await Promise.allSettled([first, second]);
    }
  });

  it('does not let an old request release a new listener after a terminal event', async () => {
    const { app, capabilities, broker, runtime } = await harness();
    let release!: () => void;
    const settling = new Promise<void>(resolve => { release = resolve; });
    const register = broker.register.bind(broker);
    vi.spyOn(broker, 'register').mockImplementationOnce(async input => {
      const outcome = await register(input);
      await settling;
      return outcome;
    });
    const ask = (question: string) => app.inject({ method: 'POST', url: '/api/relay/sessions/self/ask', headers: auth(capabilities.tokenFor('ses_a')), payload: { question, timeoutMs: 30_000 } }).then(response => response.json());
    const first = ask('first');
    await vi.waitFor(() => expect(broker.listPending('ses_a')).toHaveLength(1));
    await runtime.publishSessionEvent('ses_a', 'status', { state: 'stopped' });
    await vi.waitFor(() => expect(broker.listPending('ses_a')).toHaveLength(0));
    const second = ask('second');
    try {
      await vi.waitFor(() => expect(broker.listPending('ses_a')).toHaveLength(1));
      release();
      expect(await first).toMatchObject({ status: 'cancelled' });
      expect(runtime.listeners.get('ses_a')?.size).toBe(1);
      await runtime.publishSessionEvent('ses_a', 'status', { state: 'stopped' });
      expect(await second).toMatchObject({ status: 'cancelled' });
      expect(runtime.listeners.get('ses_a')?.size).toBe(0);
    } finally {
      release(); broker.close(); await Promise.allSettled([first, second]);
    }
  });

  it('wakes a blocked ask when the session reaches a terminal state', async () => {
    const { app, capabilities, broker, runtime } = await harness();
    const inFlight = app.inject({ method: 'POST', url: '/api/relay/sessions/self/ask', headers: auth(capabilities.tokenFor('ses_a')), payload: { question: 'q', timeoutMs: 60_000 } });
    await vi.waitFor(() => expect(broker.listPending('ses_a')).toHaveLength(1));

    // 会话被 stop：status 事件经 runtime.subscribe 抵达 relay，必须唤醒等待者
    await runtime.publishSessionEvent('ses_a', 'status', { state: 'stopped' });

    const response = await inFlight;
    expect(response.json()).toMatchObject({ status: 'cancelled' });
  });

  it('withdraws the question when the asking client disconnects', async () => {
    const { app, capabilities, broker } = await harness();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as { port: number };
    const client = request({ host: '127.0.0.1', port, method: 'POST', path: '/api/relay/sessions/self/ask',
      headers: { ...auth(capabilities.tokenFor('ses_a')), 'content-type': 'application/json' } });
    client.on('error', () => {});
    client.end(JSON.stringify({ question: '还在吗？', timeoutMs: 60_000 }));
    await vi.waitFor(() => expect(broker.listPending('ses_a')).toHaveLength(1));
    const askId = broker.listPending('ses_a')[0]!.id;
    client.destroy();
    await vi.waitFor(() => expect(broker.listPending('ses_a')).toHaveLength(0));
    const late = await app.inject({ method: 'POST', url: `/api/relay/sessions/ses_a/asks/${askId}/answer`, payload: { answer: '在' } });
    expect(late.statusCode).not.toBe(200);
  });

  it('rejects answering an unknown ask and a cross-session answer', async () => {
    const { app, capabilities, broker } = await harness({ ses_a: session('ses_a'), ses_b: session('ses_b') });
    const inFlight = app.inject({ method: 'POST', url: '/api/relay/sessions/self/ask', headers: auth(capabilities.tokenFor('ses_a')), payload: { question: 'q', timeoutMs: 30_000 } });
    await vi.waitFor(() => expect(broker.listPending('ses_a')).toHaveLength(1));
    const askId = broker.listPending('ses_a')[0]!.id;

    expect((await app.inject({ method: 'POST', url: '/api/relay/sessions/ses_a/asks/ask_missing/answer', payload: { answer: 'x' } })).statusCode).toBe(404);
    // ses_b 想替 ses_a 的提问作答
    expect((await app.inject({ method: 'POST', url: `/api/relay/sessions/ses_b/asks/${askId}/answer`, payload: { answer: 'x' } })).statusCode).toBe(404);

    await app.inject({ method: 'POST', url: `/api/relay/sessions/ses_a/asks/${askId}/answer`, payload: { answer: 'ok' } });
    await inFlight;
    // 已结束的提问再答一次 → 409
    expect((await app.inject({ method: 'POST', url: `/api/relay/sessions/ses_a/asks/${askId}/answer`, payload: { answer: 'again' } })).statusCode).toBe(409);
  });

  it('lists pending asks for the session so the UI can render them', async () => {
    const { app, capabilities, broker } = await harness();
    void app.inject({ method: 'POST', url: '/api/relay/sessions/self/ask', headers: auth(capabilities.tokenFor('ses_a')), payload: { question: '待答', timeoutMs: 30_000 } });
    await vi.waitFor(() => expect(broker.listPending('ses_a')).toHaveLength(1));

    const listed = await app.inject({ method: 'GET', url: '/api/relay/sessions/ses_a/asks' });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().asks).toMatchObject([{ sessionId: 'ses_a', question: '待答', status: 'pending' }]);
    broker.close();
  });
});

describe('session report route', () => {
  it('uses the relay session capability and rejects another session or caller-selected task', async () => {
    const h = await remoteHarness({ ses_a: session('ses_a'), ses_b: session('ses_b') });
    Object.assign(h.runtime, { getActiveTaskContext: () => ({ taskId: 'task_a', attemptId: 'attempt_a' }), reportCurrentTask: vi.fn(async (sessionId, input, owner) => ({ sessionId, ...input, taskId: owner.taskId })) });
    const headers = { authorization: `Bearer ${h.capabilities.tokenFor('ses_a')}` };
    const body = { status: 'waiting', question: '今天发布吗？' };
    expect((await h.app.inject({ method: 'POST', url: '/api/relay/sessions/self/report', headers, payload: body })).json()).toMatchObject({ ok: true, report: { sessionId: 'ses_a', taskId: 'task_a', ...body } });
    expect((await h.app.inject({ method: 'POST', url: '/api/relay/sessions/ses_b/report', headers, payload: body })).statusCode).toBe(401);
    expect((await h.app.inject({ method: 'POST', url: '/api/relay/sessions/self/report', headers, payload: { ...body, taskId: 'other' } })).statusCode).toBe(400);
    expect((await h.app.inject({ method: 'POST', url: '/api/relay/sessions/self/report', headers, payload: { status: 'blocked' } })).statusCode).toBe(400);
    expect((await h.app.inject({ method: 'POST', url: '/api/relay/sessions/self/report', payload: body })).statusCode).toBe(401);
    Object.assign(h.runtime, { getActiveTaskContext: () => undefined });
    expect((await h.app.inject({ method: 'POST', url: '/api/relay/sessions/self/report', headers, payload: body })).statusCode).toBe(409);
  });
});
