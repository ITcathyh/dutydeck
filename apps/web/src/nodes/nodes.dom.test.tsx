// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { NodeDispatch, NodeSummary } from '@dutydeck/shared';
import type { Agent } from '../api';
import { setInstance } from '../lib/instance';
import { newSessionDrafts, nodeDispatchDrafts } from '../sessions/new-session-drafts';
import { NewSessionModal } from '../sessions/NewSessionModal';
import { effectiveStatus } from '../sessions/status';
import { dispatchStatusText } from './node-display';
import { NodesPanel } from './NodesPanel';

const node = (patch: Partial<NodeSummary> = {}): NodeSummary => ({ id: 'node-00000001', name: '笔记本', online: true, createdAt: '2026-12-22T00:00:00.000Z', lastSeenAt: '2026-12-22T01:00:00.000Z',
  info: { version: '1.0.0', hostname: 'laptop.local', directories: ['/home/me/code'], allow: ['tasks'], agents: [{ id: 'codex', name: 'Codex', protocol: 'acp', permissionMode: 'ask' }] }, ...patch });
const dispatch = (patch: Partial<NodeDispatch> = {}): NodeDispatch => ({ id: 'dispatch-1', nodeId: 'node-00000001', nodeName: '笔记本', agentId: 'codex', prompt: '修复测试', state: 'accepted', sessionId: 'ses_1', taskStatus: 'running', createdAt: '2026-12-22T01:00:00.000Z', updatedAt: '2026-12-22T01:00:00.000Z', ...patch });

let nodes: NodeSummary[], dispatches: NodeDispatch[], reply: (method: string, url: string, body: any) => { status?: number; body: unknown } | undefined;
const calls: Array<{ method: string; url: string; body: any }> = [];
beforeEach(() => {
  nodes = [node()]; dispatches = []; reply = () => undefined; calls.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET', body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    const answer = reply(method, url, body) ?? { body: url === '/api/nodes' ? { nodes, dispatches, link: { joined: false } }
      : url === '/api/instances' ? { instances: nodes.map(({ id, name, online }) => ({ id, name, kind: 'node', online })) } : url.includes('/models') ? { models: [], reasoningEfforts: [] } : {} };
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 });
  }));
});
afterEach(() => { cleanup(); newSessionDrafts.clear(); nodeDispatchDrafts?.clear(); setInstance(undefined); vi.unstubAllGlobals(); });

const wrap = (child: React.ReactNode) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{child}</QueryClientProvider>);
const agents = [{ id: 'codex', name: 'Codex', protocol: 'acp', permissionMode: 'ask' }] as Agent[];
const openModal = (onCreated = vi.fn(), onClose = vi.fn()) => { wrap(<NewSessionModal open agents={agents} onClose={onClose} onCreated={onCreated}/>); return { onCreated, onClose }; };
const chooseMachine = async (label: RegExp) => {
  fireEvent.click(await screen.findByRole('button', { name: /主服务/ }));
  fireEvent.click(await screen.findByRole('option', { name: label }));
};

it('issues a join code and explains what joining hands over', async () => {
  reply = (method, url) => method === 'POST' && url === '/api/nodes/join-codes' ? { body: { code: 'secret.fingerprint', expiresAt: '2026-12-22T02:00:00.000Z' } } : undefined;
  wrap(<NodesPanel/>);
  fireEvent.change(await screen.findByLabelText(/机器名称/), { target: { value: ' 新机器 ' } });
  fireEvent.click(screen.getByRole('button', { name: '生成加入口令' }));
  expect((await screen.findByLabelText('加入口令')).textContent).toBe('secret.fingerprint');
  expect(calls.find(call => call.method === 'POST')).toMatchObject({ url: '/api/nodes/join-codes', body: { name: '新机器' } });
  expect(screen.getByText(/以你的身份执行命令/)).toBeTruthy();
  expect(screen.getByText(/dutydeck node join/).textContent).not.toContain('secret');
});

it('manages machines through the main service even while another machine is being viewed', async () => {
  setInstance('node-00000001');
  dispatches = [dispatch({ id: 'dispatch-2', state: 'queued', sessionId: undefined, taskStatus: undefined })];
  wrap(<NodesPanel/>);
  const card = within(await screen.findByRole('list', { name: '已接入的机器' }));
  expect(card.getByText('/home/me/code')).toBeTruthy();
  fireEvent.click(card.getByRole('button', { name: '改名' }));
  fireEvent.change(card.getByLabelText('新名称'), { target: { value: '开发机' } });
  fireEvent.click(card.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(calls).toContainEqual({ method: 'PATCH', url: '/api/nodes/node-00000001', body: { name: '开发机' } }));
  fireEvent.click(within(screen.getByRole('list', { name: '派给其他机器的任务' })).getByRole('button', { name: '取消' }));
  await waitFor(() => expect(calls).toContainEqual({ method: 'DELETE', url: '/api/nodes/dispatches/dispatch-2', body: undefined }));
  fireEvent.click(card.getByRole('button', { name: '移除' }));
  const confirm = await screen.findByRole('alertdialog');
  expect(calls.some(call => call.method === 'DELETE' && call.url === '/api/nodes/node-00000001')).toBe(false);
  fireEvent.click(within(confirm).getByRole('button', { name: '移除' }));
  await waitFor(() => expect(calls).toContainEqual({ method: 'DELETE', url: '/api/nodes/node-00000001', body: undefined }));
});

it('never presents an unfinished task on an offline machine as failed or running', () => {
  expect(dispatchStatusText(dispatch(), true)).toBe('执行中');
  expect(dispatchStatusText(dispatch(), false)).toBe('机器离线，状态未知');
  expect(dispatchStatusText(dispatch({ state: 'delivering', taskStatus: undefined }), false)).toBe('机器离线，状态未知');
  expect(dispatchStatusText(dispatch({ taskStatus: 'completed' }), false)).toBe('已完成');
  expect(dispatchStatusText(dispatch({ state: 'queued', taskStatus: undefined }), false)).toBe('等机器上线后开始');
  expect(effectiveStatus({ state: 'machine_offline' } as never, { status: 'reconcile_required' } as never)).toMatchObject({ label: '机器离线，状态未知', busy: false, recoverable: false });
});

it('offers other machines when creating a task and sends the task to the chosen one', async () => {
  reply = (method, url) => method === 'POST' && url.endsWith('/dispatches') ? { status: 202, body: dispatch({ state: 'delivering', sessionId: undefined }) } : undefined;
  const { onClose, onCreated } = openModal();
  fireEvent.change(screen.getByLabelText('任务目标'), { target: { value: '修复测试' } });
  await chooseMachine(/笔记本/);
  expect((screen.getByLabelText('任务目标') as HTMLTextAreaElement).value).toBe('修复测试');
  expect(screen.queryByRole('option', { name: '完全信任' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '创建并执行' }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(calls.find(call => call.method === 'POST')).toMatchObject({ url: '/api/nodes/node-00000001/dispatches', body: { agentId: 'codex', prompt: '修复测试', permissionMode: 'ask', waitForNode: false } });
  expect(onCreated).not.toHaveBeenCalled();
});

it('requires an explicit choice to wait for an offline machine, and never picks another', async () => {
  nodes = [node({ online: false })];
  reply = (method, url) => method === 'POST' && url.endsWith('/dispatches') ? { status: 202, body: dispatch({ state: 'queued', sessionId: undefined }) } : undefined;
  openModal();
  fireEvent.change(screen.getByLabelText('任务目标'), { target: { value: '修复测试' } });
  await chooseMachine(/笔记本/);
  const submit = screen.getByRole('button', { name: '排队等待' }) as HTMLButtonElement;
  expect(submit.disabled).toBe(true);
  fireEvent.click(screen.getByRole('checkbox', { name: /等它上线后自动开始/ }));
  expect(submit.disabled).toBe(false);
  fireEvent.click(submit);
  await waitFor(() => expect(calls.find(call => call.method === 'POST')).toMatchObject({ url: '/api/nodes/node-00000001/dispatches', body: { waitForNode: true } }));
});

it('keeps the same dispatch id when retrying after a lost response, and a new one after a refusal', async () => {
  let attempt = 0;
  reply = (method, url) => {
    if (method !== 'POST' || !url.endsWith('/dispatches')) return undefined;
    attempt++;
    if (attempt === 1) throw new TypeError('network lost');
    return attempt === 2 ? { status: 202, body: dispatch({ state: 'failed', error: '目录不允许' }) } : { status: 202, body: dispatch({ state: 'delivering', sessionId: undefined }) };
  };
  openModal();
  fireEvent.change(screen.getByLabelText('任务目标'), { target: { value: '修复测试' } });
  await chooseMachine(/笔记本/);
  const submit = () => fireEvent.click(screen.getByRole('button', { name: '创建并执行' }));
  submit();
  await screen.findByText('network lost');
  submit();
  await screen.findByText('目录不允许');
  submit();
  await waitFor(() => expect(attempt).toBe(3));
  const ids = calls.filter(call => call.method === 'POST').map(call => call.body.id);
  expect(ids[0]).toBe(ids[1]);
  expect(ids[2]).not.toBe(ids[1]);
});

it('keeps the id of an unconfirmed task when the dialog is closed and opened again, until the task is changed or answered', async () => {
  let attempt = 0;
  reply = (method, url) => {
    if (method !== 'POST' || !url.endsWith('/dispatches')) return undefined;
    if (++attempt <= 3) throw new TypeError('network lost');
    return { status: 202, body: dispatch({ state: 'delivering', sessionId: undefined }) };
  };
  const ids = () => calls.filter(call => call.method === 'POST').map(call => call.body.id);
  const submit = async (goal: string | undefined, directory?: string) => {
    openModal();
    if (goal !== undefined) fireEvent.change(screen.getByLabelText('任务目标'), { target: { value: goal } });
    await chooseMachine(/笔记本/);
    if (directory) fireEvent.change(screen.getByLabelText(/工作目录/), { target: { value: directory } });
    const before = ids().length;
    fireEvent.click(screen.getByRole('button', { name: '创建并执行' }));
    await waitFor(() => expect(ids()).toHaveLength(before + 1));
    if (attempt <= 3) await screen.findByText('network lost');
    cleanup();
  };
  await submit('修复测试', '/home/me/code/app');
  // 重新打开时，上次填的目录还在，内容相同就沿用编号。
  await submit(undefined);
  expect(calls.filter(call => call.method === 'POST')[1]!.body).toMatchObject({ prompt: '修复测试', cwd: '/home/me/code/app' });
  expect(ids()[1]).toBe(ids()[0]);
  await submit('换个任务');
  expect(ids()[2]).not.toBe(ids()[0]);
  await submit(undefined);
  expect(ids()[3]).toBe(ids()[2]);
  await waitFor(() => expect(nodeDispatchDrafts.size).toBe(0));
  await submit('换个任务');
  expect(ids()[4]).not.toBe(ids()[3]);
});

it('restores the unconfirmed task when switching to another machine and back, and locks the choice while submitting', async () => {
  nodes = [node(), node({ id: 'node-00000002', name: '台式机' })];
  let attempt = 0, answer = () => {};
  const base = globalThis.fetch as unknown as (url: string, init?: RequestInit) => Promise<Response>;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST' && ++attempt === 2) await new Promise<void>(resolve => { answer = resolve; });
    return base(url, init);
  });
  reply = (method, url) => { if (method !== 'POST' || !url.endsWith('/dispatches')) return undefined; if (attempt === 1) throw new TypeError('network lost'); return { status: 202, body: dispatch({ state: 'delivering', sessionId: undefined }) }; };
  openModal();
  fireEvent.change(screen.getByLabelText('任务目标'), { target: { value: '修复测试' } });
  await chooseMachine(/笔记本/);
  fireEvent.change(screen.getByLabelText(/工作目录/), { target: { value: '/home/me/code/sub' } });
  fireEvent.click(screen.getByRole('button', { name: '创建并执行' }));
  await screen.findByText('network lost');
  cleanup();
  const { onClose } = openModal();
  const choose = async (from: RegExp, to: RegExp) => { fireEvent.click(await screen.findByRole('button', { name: from })); fireEvent.click(await screen.findByRole('option', { name: to })); };
  await choose(/主服务/, /台式机/);
  expect((screen.getByLabelText(/工作目录/) as HTMLInputElement).value).toBe('');
  await choose(/台式机/, /笔记本/);
  expect((screen.getByLabelText(/工作目录/) as HTMLInputElement).value).toBe('/home/me/code/sub');
  fireEvent.click(screen.getByRole('button', { name: '创建并执行' }));
  await waitFor(() => expect(attempt).toBe(2));
  expect((screen.getByRole('button', { name: /笔记本/ }) as HTMLButtonElement).disabled).toBe(true);
  answer();
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  const posts = calls.filter(call => call.method === 'POST');
  expect(posts[1]).toEqual(posts[0]);
});

it('starts a new task when the unconfirmed one turns out to have been cancelled', async () => {
  let attempt = 0;
  reply = (method, url) => method === 'POST' && url.endsWith('/dispatches') ? { status: 202, body: dispatch({ state: ++attempt === 1 ? 'cancelled' : 'delivering', sessionId: undefined, taskStatus: undefined }) } : undefined;
  const { onClose } = openModal();
  fireEvent.change(screen.getByLabelText('任务目标'), { target: { value: '修复测试' } });
  await chooseMachine(/笔记本/);
  const submit = () => fireEvent.click(screen.getByRole('button', { name: '创建并执行' }));
  submit();
  await screen.findByText(/已经取消/);
  expect(onClose).not.toHaveBeenCalled();
  submit();
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  const ids = calls.filter(call => call.method === 'POST').map(call => call.body.id);
  expect(ids[1]).not.toBe(ids[0]);
});

it('explains why a read-only machine cannot take tasks', async () => {
  nodes = [node({ info: { ...node().info!, allow: [] } })];
  openModal();
  await chooseMachine(/笔记本/);
  expect(screen.getByText(/只允许查看/)).toBeTruthy();
  expect((screen.getByRole('button', { name: '创建并执行' }) as HTMLButtonElement).disabled).toBe(true);
});
