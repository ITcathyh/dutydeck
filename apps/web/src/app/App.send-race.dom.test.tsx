// @vitest-environment jsdom
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor as waitForImpl } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import App from './App';
import { api, type DockEvent, type Session, type Task } from '../api';
import { useDockStore } from '../sessions/store';
import { resetDrafts } from '../lark/draft-store';
import { resetComposerDrafts } from '../composer/composer-draft';
import type { EventWindow } from '../stream/event-history';
import { toastStore } from '../ui/useToasts';

// Only transport boundaries and unrelated endpoints are stubbed. App, send/tasks
// API methods, QueryClient, useSessionStream, SessionStream, and timeline are real.
class ControlledEventSource {
  static instances: ControlledEventSource[] = [];
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  listeners = new Map<string, (message: MessageEvent<string>) => void>();
  constructor(readonly url: string) { ControlledEventSource.instances.push(this); }
  addEventListener(type: string, listener: (message: MessageEvent<string>) => void) { this.listeners.set(type, listener); }
  close() {}
  emit(event: DockEvent) { this.listeners.get(event.type)?.(new MessageEvent(event.type, { data: JSON.stringify(event) })); }
}

// RTL 的 10s 异步超时由 apps/web/vitest.setup.ts 全局 configure；这里把 waitFor 轮询压到 5ms，语义不变。
const waitFor: typeof waitForImpl = (callback, options) => waitForImpl(callback, { interval: 5, ...options });

let client: QueryClient | undefined;
afterEach(() => {
  cleanup();
  client?.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useDockStore.setState({ activeSessionId: undefined, rawVisible: false });
  resetDrafts();
  resetComposerDrafts();
  toastStore.clear();
  window.history.replaceState(null, '', '/');
});

const at = (n: number) => `2026-10-20T00:00:${String(n).padStart(2, '0')}.000Z`;
const queued: Task = { id: 'task-race', sessionId: 's1', prompt: '请回答一加一', status: 'queued', createdAt: at(1), updatedAt: at(1) };
const completed = { ...queued, status: 'completed', updatedAt: at(9) };
const finalText = '一加一等于二，任务已经完成。' + '以下是返回给用户的完整解释和验证结果。'.repeat(12);
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

function unrelatedApi() {
  vi.spyOn(api, 'authStatus').mockResolvedValue({ authenticated: true, required: false });
  vi.spyOn(api, 'agents').mockResolvedValue([{ id: 'codex', name: 'Codex', protocol: 'acp', permissionMode: 'full-trust' }]);
  vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
  vi.spyOn(api, 'skills').mockResolvedValue([]);
  vi.spyOn(api, 'pluginCommands').mockResolvedValue([]);
  vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: false, bots: [], listeningDisabled: false });
  vi.spyOn(api, 'systemCapabilities').mockResolvedValue({ platform: 'linux', directoryPicker: false, filePicker: false });
  vi.spyOn(api, 'sessionCapabilities').mockResolvedValue({ observedAt: at(0), protocol: 'acp', structuredApproval: 'available', terminal: 'available', turnRecovery: 'available', verification: 'available', localFileDelivery: 'available' });
  vi.spyOn(api, 'verifications').mockResolvedValue([]);
  vi.spyOn(api, 'workItems').mockResolvedValue({ items: [], templates: [] });
  vi.spyOn(api, 'workItemRequests').mockResolvedValue([]);
  vi.spyOn(api, 'automation').mockResolvedValue({ schedules: [], subscriptions: [], occurrences: [] });
  vi.spyOn(api, 'workspaceGroups').mockResolvedValue({ organization: { groups: [], directoryGroups: {}, sessionGroups: {} }, workspaces: [] });
  vi.spyOn(api, 'instances').mockResolvedValue({ instances: [] });
  vi.spyOn(api, 'sessionUsage').mockResolvedValue({ own: { entries: 0 }, subSteps: { entries: 0 } } as never);
  vi.spyOn(api, 'turnDiffs').mockResolvedValue([]);
}

it.each(['running', 'completed'] as const)('keeps the %s task from SSE/refetch when the queued acknowledgement arrives late', async status => {
  unrelatedApi();
  ControlledEventSource.instances = [];
  vi.stubGlobal('EventSource', ControlledEventSource);
  window.history.replaceState(null, '', '/sessions/s1');
  let serverSession: Session = { id: 's1', agentId: 'codex', state: 'idle', cwd: '/tmp/isolated-workspace', permissionMode: 'full-trust', runId: 'run-s1', createdAt: at(0), updatedAt: at(0) };
  let serverTasks: Task[] = [];
  let serverEvents: DockEvent[] = [];
  const calls: string[] = [];
  let releaseSend!: (value: Response) => void;
  let sentBody: unknown;
  let holdTaskRefresh = false;
  let releaseTasks!: (response: Response) => void;
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://localhost');
    calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    if (url.pathname === '/api/sessions') return response([serverSession]);
    if (url.pathname === '/api/sessions/summaries') return response(serverTasks.map(task => ({ sessionId: 's1', taskId: task.id, prompt: task.prompt, status: task.status, queuedCount: task.status === 'queued' ? 1 : 0, updatedAt: task.updatedAt })));
    if (url.pathname === '/api/sessions/s1/tasks') return holdTaskRefresh ? new Promise<Response>(resolve => { releaseTasks = resolve; }) : response(serverTasks);
    if (url.pathname === '/api/sessions/s1/events') return response(serverEvents.filter(event => event.sequence > Number(url.searchParams.get('after') ?? 0)));
    if (url.pathname === '/api/sessions/s1/send') {
      sentBody = JSON.parse(String(init?.body));
      return new Promise<Response>(resolve => { releaseSend = resolve; });
    }
    throw new Error(`Unexpected fetch ${input}`);
  }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><App/></QueryClientProvider>);
  await screen.findByRole('textbox', { name: '消息' });
  await waitFor(() => expect(ControlledEventSource.instances).toHaveLength(1));
  const stream = ControlledEventSource.instances[0]!;
  act(() => stream.onopen?.(new Event('open')));
  await waitFor(() => expect(client!.isFetching()).toBe(0));
  fireEvent.change(screen.getByRole('textbox', { name: '消息' }), { target: { value: queued.prompt } });
  await userEvent.click(await screen.findByRole('button', { name: /^(发送消息|加入队列|立即插话|停止当前执行并发送)$/ }));
  await waitFor(() => expect(sentBody).toEqual({ prompt: queued.prompt, mode: 'queue', idempotencyKey: expect.any(String) }));
  expect(client.isMutating()).toBe(1);

  let sequence = 0;
  const emit = (type: string, data: unknown) => {
    const event: DockEvent = { id: `event-${++sequence}`, sequence, type, timestamp: at(sequence), taskId: queued.id, data };
    serverEvents.push(event);
    stream.emit(event);
    return event;
  };
  serverTasks = [{ ...queued, status: 'running', updatedAt: at(2) }];
  serverSession = { ...serverSession, state: 'thinking', updatedAt: at(3) };
  act(() => {
    emit('task', { task: queued });
    emit('task', { task: serverTasks[0] });
    emit('text', { role: 'user', text: queued.prompt, taskId: queued.id });
    emit('status', { state: 'thinking' });
    emit('thinking', { text: '计算答案。' });
  });
  await waitFor(() => expect(client!.getQueryData<Task[]>(['tasks', 's1'])?.[0]?.status).toBe('running'));
  const latest = status === 'completed' ? completed : serverTasks[0]!;
  serverTasks = [latest];
  serverSession = { ...serverSession, state: status === 'completed' ? 'completed' : 'thinking', updatedAt: latest.updatedAt };
  act(() => {
    if (status === 'completed') emit('text', { role: 'assistant', text: finalText, taskId: queued.id });
    emit('task', { task: latest });
    emit('status', { state: serverSession.state });
  });
  await waitFor(() => expect(client!.getQueryData<EventWindow>(['events', 's1'])?.events).toHaveLength(serverEvents.length));
  if (status === 'completed') await screen.findByRole('article', { name: 'Codex 最终输出' });
  await waitFor(() => expect(client!.isFetching()).toBe(0));
  expect(client.getQueryData<Task[]>(['tasks', 's1'])?.[0]).toEqual(latest);
  expect(screen.queryByRole('button', { name: `取消排队：${queued.prompt}` })).toBeNull();
  const taskFetchCount = calls.filter(call => call.endsWith('/s1/tasks')).length;
  holdTaskRefresh = true;
  // Only network delivery changes order; all query writes come from the App/hooks.
  await act(async () => releaseSend(response({ accepted: true, task: queued }, 202)));
  await waitFor(() => expect(client!.isMutating()).toBe(0));
  expect(client.getQueryData<Task[]>(['tasks', 's1'])?.[0]).toEqual(latest);
  expect(screen.queryByRole('button', { name: `取消排队：${queued.prompt}` })).toBeNull();
  if (status === 'completed') {
    expect(screen.getByRole('article', { name: 'Codex 最终输出' }).textContent).toContain(finalText);
    expect(screen.queryByText('Agent 未返回最终输出。')).toBeNull();
  }
  await waitFor(() => expect(client!.isFetching()).toBe(1));
  expect(calls.filter(call => call.endsWith('/s1/tasks')).length).toBeGreaterThan(taskFetchCount);
  await act(async () => releaseTasks(response(serverTasks)));
  await waitFor(() => expect(client!.isFetching()).toBe(0));
  expect(client.getQueryData<Task[]>(['tasks', 's1'])?.[0]).toEqual(latest);
});

it.each(['queue', 'steer'] as const)('shows a new %s acknowledgement immediately and preserves steering feedback', async mode => {
  unrelatedApi();
  ControlledEventSource.instances = [];
  vi.stubGlobal('EventSource', ControlledEventSource);
  window.history.replaceState(null, '', '/sessions/s1');
  const session: Session = { id: 's1', agentId: 'codex', state: 'thinking', cwd: '/tmp/isolated-workspace', permissionMode: 'full-trust', runId: 'run-s1', createdAt: at(0), updatedAt: at(0) };
  let sentBody: unknown;
  let holdTasks = false;
  let releaseTasks!: (response: Response) => void;
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://localhost');
    if (url.pathname === '/api/sessions') return response([session]);
    if (url.pathname === '/api/sessions/summaries' || url.pathname === '/api/sessions/s1/events') return response([]);
    if (url.pathname === '/api/sessions/s1/tasks') return holdTasks ? new Promise<Response>(resolve => { releaseTasks = resolve; }) : response([]);
    if (url.pathname === '/api/sessions/s1/send') {
      sentBody = JSON.parse(String(init?.body));
      holdTasks = true;
      return response({ accepted: true, task: queued, ...(mode === 'steer' ? { steering: { outcome: 'unsupported' } } : {}) }, 202);
    }
    throw new Error(`Unexpected fetch ${input}`);
  }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><App/></QueryClientProvider>);
  const input = await screen.findByRole('textbox', { name: '消息' });
  await waitFor(() => expect(client!.isFetching()).toBe(0));
  fireEvent.change(input, { target: { value: queued.prompt } });
  if (mode === 'steer') {
    await userEvent.click(screen.getByRole('button', { name: '排队' }));
    await userEvent.click(screen.getByRole('button', { name: '插话到当前这一轮' }));
  }
  await userEvent.click(screen.getByRole('button', { name: /^(发送消息|加入队列|立即插话|停止当前执行并发送)$/ }));
  await waitFor(() => expect(client!.isMutating()).toBe(0));
  expect(sentBody).toEqual({ prompt: queued.prompt, mode, ...(mode === 'queue' ? { idempotencyKey: expect.any(String) } : {}) });
  expect(await screen.findByRole('button', { name: `取消排队：${queued.prompt}` })).toBeTruthy();
  expect((input as HTMLTextAreaElement).value).toBe('');
  expect(client.getQueryData<Task[]>(['tasks', 's1'])).toEqual([queued]);
  if (mode === 'steer') expect(toastStore.getSnapshot().find(toast => toast.key === 'steering')?.title).toBe('没有插话，这条指令在排队');
  await waitFor(() => expect(client!.isFetching()).toBe(1));
  await act(async () => releaseTasks(response([queued])));
  await waitFor(() => expect(client!.isFetching()).toBe(0));
  expect(screen.getByRole('button', { name: `取消排队：${queued.prompt}` })).toBeTruthy();
});

it('reuses a UUID for the same unknown queue submission, including a no-op mode selection, and rotates it after acceptance or editing', async () => {
  unrelatedApi();
  ControlledEventSource.instances = [];
  vi.stubGlobal('EventSource', ControlledEventSource);
  window.history.replaceState(null, '', '/sessions/s1');
  const session: Session = { id: 's1', agentId: 'codex', state: 'thinking', cwd: '/tmp/isolated-workspace', permissionMode: 'full-trust', runId: 'run-s1', createdAt: at(0), updatedAt: at(0) };
  let serverTasks: Task[] = [];
  const sendBodies: Array<Record<string, unknown>> = [];
  const unknownAttempts = new Set([1, 4]);
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://localhost');
    if (url.pathname === '/api/sessions') return response([session]);
    if (url.pathname === '/api/sessions/summaries') return response(serverTasks.map(task => ({ sessionId: 's1', taskId: task.id, prompt: task.prompt, status: task.status, queuedCount: 0, updatedAt: task.updatedAt })));
    if (url.pathname === '/api/sessions/s1/tasks') return response(serverTasks);
    if (url.pathname === '/api/sessions/s1/events') return response([]);
    if (url.pathname === '/api/sessions/s1/send') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sendBodies.push(body);
      if (sendBodies.length === 6) return response({ error: { code: 'INVALID_PROMPT', message: 'known rejection' } }, 400);
      if (unknownAttempts.has(sendBodies.length)) throw new TypeError('response lost');
      const task: Task = { ...queued, id: `task-${sendBodies.length}`, prompt: String(body.prompt) };
      serverTasks = [...serverTasks, task];
      return response({ accepted: true, task }, 202);
    }
    throw new Error(`Unexpected fetch ${input}`);
  }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: 1, retryDelay: 1 } } });
  render(<QueryClientProvider client={client}><App/></QueryClientProvider>);
  const input = await screen.findByRole('textbox', { name: '消息' });
  const submit = () => screen.getByRole('button', { name: '加入队列' });
  await waitFor(() => expect(client!.isFetching()).toBe(0));

  fireEvent.change(input, { target: { value: 'repeatable instruction' } });
  await userEvent.click(submit());
  await screen.findByRole('button', { name: '重试' });
  await userEvent.click(screen.getByRole('button', { name: '排队' }));
  await userEvent.click(screen.getByRole('button', { name: '排队发送' }));
  await userEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(sendBodies).toHaveLength(2));
  await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(''));
  expect(sendBodies[0]?.idempotencyKey).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(sendBodies[1]).toEqual(sendBodies[0]);

  fireEvent.change(input, { target: { value: 'repeatable instruction' } });
  await userEvent.click(submit());
  await waitFor(() => expect(sendBodies).toHaveLength(3));
  await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(''));
  expect(sendBodies[2]?.idempotencyKey).not.toBe(sendBodies[0]?.idempotencyKey);

  fireEvent.change(input, { target: { value: 'before editing' } });
  await userEvent.click(submit());
  await screen.findByRole('button', { name: '重试' });
  expect(sendBodies).toHaveLength(4);
  fireEvent.change(input, { target: { value: 'after editing' } });
  await userEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(sendBodies).toHaveLength(5));
  await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(''));
  expect(sendBodies[4]?.prompt).toBe('after editing');
  expect(sendBodies[4]?.idempotencyKey).not.toBe(sendBodies[3]?.idempotencyKey);

  fireEvent.change(input, { target: { value: 'definitely rejected' } });
  await userEvent.click(submit());
  await screen.findByText('known rejection');
  expect(sendBodies).toHaveLength(6);
  expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
  await userEvent.click(submit());
  await waitFor(() => expect(sendBodies).toHaveLength(7));
  await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(''));
  expect(sendBodies[6]?.idempotencyKey).not.toBe(sendBodies[5]?.idempotencyKey);
});

it.each([401, 408])('keeps the same key when a retry after a network failure returns HTTP %d', async status => {
  unrelatedApi();
  ControlledEventSource.instances = [];
  vi.stubGlobal('EventSource', ControlledEventSource);
  window.history.replaceState(null, '', '/sessions/s1');
  const session: Session = { id: 's1', agentId: 'codex', state: 'idle', cwd: '/tmp/isolated-workspace', permissionMode: 'full-trust', runId: 'run-s1', createdAt: at(0), updatedAt: at(0) };
  const sendBodies: Array<Record<string, unknown>> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://localhost');
    if (url.pathname === '/api/sessions') return response([session]);
    if (url.pathname === '/api/sessions/summaries' || url.pathname === '/api/sessions/s1/tasks' || url.pathname === '/api/sessions/s1/events') return response([]);
    if (url.pathname === '/api/sessions/s1/send') {
      sendBodies.push(JSON.parse(String(init?.body)));
      if (sendBodies.length === 1) throw new TypeError('response lost');
      if (sendBodies.length === 2) return response({ error: { code: status === 401 ? 'UNAUTHORIZED' : 'REQUEST_TIMEOUT', message: 'retry response may be lost' } }, status);
      return response({ accepted: true, task: queued }, 202);
    }
    throw new Error(`Unexpected fetch ${input}`);
  }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><App/></QueryClientProvider>);
  const input = await screen.findByRole('textbox', { name: '消息' });
  await waitFor(() => expect(client!.isFetching()).toBe(0));

  fireEvent.change(input, { target: { value: 'retry after an uncertain HTTP response' } });
  await userEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await screen.findByText(/发送结果未知/);
  await userEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(sendBodies).toHaveLength(2));
  await userEvent.click(await screen.findByRole('button', { name: '重试' }));
  await waitFor(() => expect(sendBodies).toHaveLength(3));
  await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(''));
  expect(sendBodies[0]?.idempotencyKey).toEqual(expect.any(String));
  expect(sendBodies.map(body => body.idempotencyKey)).toEqual([sendBodies[0]!.idempotencyKey, sendBodies[0]!.idempotencyKey, sendBodies[0]!.idempotencyKey]);
});

it('treats a first HTTP 401 as a definite rejection and clears its operation key', async () => {
  unrelatedApi();
  ControlledEventSource.instances = [];
  vi.stubGlobal('EventSource', ControlledEventSource);
  window.history.replaceState(null, '', '/sessions/s1');
  const session: Session = { id: 's1', agentId: 'codex', state: 'idle', cwd: '/tmp/isolated-workspace', permissionMode: 'full-trust', runId: 'run-s1', createdAt: at(0), updatedAt: at(0) };
  const sendBodies: Array<Record<string, unknown>> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://localhost');
    if (url.pathname === '/api/sessions') return response([session]);
    if (url.pathname === '/api/sessions/summaries' || url.pathname === '/api/sessions/s1/tasks' || url.pathname === '/api/sessions/s1/events') return response([]);
    if (url.pathname === '/api/sessions/s1/send') {
      sendBodies.push(JSON.parse(String(init?.body)));
      if (sendBodies.length === 1) return response({ error: { code: 'UNAUTHORIZED', message: 'Authentication required' } }, 401);
      return response({ accepted: true, task: queued }, 202);
    }
    throw new Error(`Unexpected fetch ${input}`);
  }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><App/></QueryClientProvider>);
  const input = await screen.findByRole('textbox', { name: '消息' });
  await waitFor(() => expect(client!.isFetching()).toBe(0));

  fireEvent.change(input, { target: { value: 'first request is rejected' } });
  await userEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await waitFor(() => expect(client!.isMutating()).toBe(0));
  expect(screen.getByText('Authentication required')).toBeTruthy();
  expect(screen.queryByText(/发送结果未知/)).toBeNull();
  expect(screen.queryByRole('button', { name: '重试' })).toBeNull();

  await userEvent.click(screen.getByRole('button', { name: '发送消息' }));
  await waitFor(() => expect(sendBodies).toHaveLength(2));
  await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(''));
  expect(sendBodies[1]?.idempotencyKey).not.toBe(sendBodies[0]?.idempotencyKey);
});

it('does not generate a retry key or automatically retry steer after an unknown response', async () => {
  unrelatedApi();
  ControlledEventSource.instances = [];
  vi.stubGlobal('EventSource', ControlledEventSource);
  window.history.replaceState(null, '', '/sessions/s1');
  const session: Session = { id: 's1', agentId: 'codex', state: 'thinking', cwd: '/tmp/isolated-workspace', permissionMode: 'full-trust', runId: 'run-s1', createdAt: at(0), updatedAt: at(0) };
  const sendBodies: Array<Record<string, unknown>> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://localhost');
    if (url.pathname === '/api/sessions') return response([session]);
    if (url.pathname === '/api/sessions/summaries' || url.pathname === '/api/sessions/s1/tasks' || url.pathname === '/api/sessions/s1/events') return response([]);
    if (url.pathname === '/api/sessions/s1/send') {
      sendBodies.push(JSON.parse(String(init?.body)));
      throw new TypeError('response lost');
    }
    throw new Error(`Unexpected fetch ${input}`);
  }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: 1, retryDelay: 1 } } });
  render(<QueryClientProvider client={client}><App/></QueryClientProvider>);
  const input = await screen.findByRole('textbox', { name: '消息' });
  await waitFor(() => expect(client!.isFetching()).toBe(0));
  fireEvent.change(input, { target: { value: 'steer exactly once' } });
  await userEvent.click(screen.getByRole('button', { name: '排队' }));
  await userEvent.click(screen.getByRole('button', { name: '插话到当前这一轮' }));
  await userEvent.click(screen.getByRole('button', { name: '立即插话' }));
  await screen.findByText(/插话结果未知.*核对现有任务.*不会自动重发/);
  expect(sendBodies).toHaveLength(1);
  expect(sendBodies[0]).toEqual({ prompt: 'steer exactly once', mode: 'steer' });
  expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
});

beforeEach(() => { vi.spyOn(api, 'sessionHistory').mockResolvedValue({ turns: [], highWaterMark: 0, liveAfter: 0 }); });

vi.mock('../api/skills', async () => { const { api } = await import('../api'); return { fetchSkillCatalog: async (...args: Parameters<typeof api.skills>) => ({ skills: await api.skills(...args), diagnostics: [], partial: false }) }; });

it.each([
  ['acp', 'steer', '立即插话'],
  ['pty-cli', 'queue', '加入队列']
] as const)('applies the remembered 插话 default for a %s agent', async (protocol, mode, label) => {
  unrelatedApi();
  vi.spyOn(api, 'agents').mockResolvedValue([{ id: 'codex', name: 'Codex', protocol, permissionMode: 'full-trust' }]);
  ControlledEventSource.instances = [];
  vi.stubGlobal('EventSource', ControlledEventSource);
  localStorage.setItem('dutydeck.send-default', 'steer');
  window.history.replaceState(null, '', '/sessions/s1');
  const session: Session = { id: 's1', agentId: 'codex', state: 'thinking', cwd: '/tmp/isolated-workspace', permissionMode: 'full-trust', runId: 'run-s1', createdAt: at(0), updatedAt: at(0) };
  let sentBody: unknown;
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://localhost');
    if (url.pathname === '/api/sessions') return response([session]);
    if (url.pathname === '/api/sessions/summaries' || url.pathname === '/api/sessions/s1/events' || url.pathname === '/api/sessions/s1/tasks') return response([]);
    if (url.pathname === '/api/sessions/s1/send') {
      sentBody = JSON.parse(String(init?.body));
      return response({ accepted: true, task: queued }, 202);
    }
    throw new Error(`Unexpected fetch ${input}`);
  }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><App/></QueryClientProvider>);
  const input = await screen.findByRole('textbox', { name: '消息' });
  await waitFor(() => expect(client!.isFetching()).toBe(0));
  fireEvent.change(input, { target: { value: queued.prompt } });
  expect(screen.queryByText(/当前 Agent 不支持插话/) !== null).toBe(mode === 'queue');
  await userEvent.click(screen.getByRole('button', { name: label }));
  await waitFor(() => expect(sentBody).toMatchObject({ mode }));
  localStorage.removeItem('dutydeck.send-default');
});

it.each(['the retry button after another tab changes the default', 'a plain send after a reload with a changed default'] as const)('replays an unknown submission with its original mode and key through %s', async route => {
  unrelatedApi();
  ControlledEventSource.instances = [];
  vi.stubGlobal('EventSource', ControlledEventSource);
  window.history.replaceState(null, '', '/sessions/s1');
  const session: Session = { id: 's1', agentId: 'codex', state: 'thinking', cwd: '/tmp/isolated-workspace', permissionMode: 'full-trust', runId: 'run-s1', createdAt: at(0), updatedAt: at(0) };
  const sendBodies: Array<Record<string, unknown>> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://localhost');
    if (url.pathname === '/api/sessions') return response([session]);
    if (url.pathname === '/api/sessions/summaries' || url.pathname === '/api/sessions/s1/tasks' || url.pathname === '/api/sessions/s1/events') return response([]);
    if (url.pathname === '/api/sessions/s1/send') {
      sendBodies.push(JSON.parse(String(init?.body)));
      if (sendBodies.length === 1) throw new TypeError('response lost');
      return response({ accepted: true, task: queued }, 202);
    }
    throw new Error(`Unexpected fetch ${input}`);
  }));
  const mount = () => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><App/></QueryClientProvider>);
    return screen.findByRole('textbox', { name: '消息' });
  };
  const input = await mount();
  await waitFor(() => expect(client!.isFetching()).toBe(0));
  fireEvent.change(input, { target: { value: 'run this exactly once' } });
  await userEvent.click(screen.getByRole('button', { name: '加入队列' }));
  await screen.findByRole('button', { name: '重试' });

  const changeDefault = () => act(() => {
    localStorage.setItem('dutydeck.send-default', 'steer');
    window.dispatchEvent(new StorageEvent('storage', { key: 'dutydeck.send-default' }));
  });
  try {
    if (route.startsWith('a plain send')) {
      cleanup();
      client!.clear();
      changeDefault();
      await mount();
      await userEvent.click(await screen.findByRole('button', { name: '立即插话' }));
    } else {
      changeDefault();
      await screen.findByRole('button', { name: '立即插话' });
      await userEvent.click(screen.getByRole('button', { name: '重试' }));
    }
    await waitFor(() => expect(sendBodies).toHaveLength(2));
    expect(sendBodies[0]).toEqual({ prompt: 'run this exactly once', mode: 'queue', idempotencyKey: expect.any(String) });
    expect(sendBodies[1]).toEqual(sendBodies[0]);
  } finally { localStorage.removeItem('dutydeck.send-default'); }
});
