// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { NativeSessionList, NativeSessionSummary } from '@dutydeck/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { api, ApiError, type Session } from '../api';
import { ImportedHistoryPanel } from './ImportedHistoryPanel';
import { ImportSessionModal } from './ImportSessionModal';

const item = (patch: Partial<NativeSessionSummary> = {}): NativeSessionSummary => ({ client: 'claude', nativeSessionId: 'native-1', agents: [{ id: 'claude-code', name: 'Claude Code' }],
  cwd: '/repo/demo', directoryExists: true, lastActivityAt: '2026-01-02T03:04:05.000Z', title: '把登录页改成两栏', terminal: 'exited', ...patch });
const session = { id: 'ses_import_a', agentId: 'claude-code', state: 'idle', cwd: '/repo/demo', runId: 'r', createdAt: '', updatedAt: '' } as Session;
const imported = { session, created: true } as Awaited<ReturnType<typeof api.importNativeSession>>;
function open(sessions: NativeSessionSummary[], patch: Partial<NativeSessionList> = {}) {
  const list = vi.spyOn(api, 'nativeSessions').mockResolvedValue({ sessions, skipped: 0, hasMore: false, supported: true, ...patch });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  client.setQueryData<Session[]>(['sessions'], []);
  const onOpenSession = vi.fn();
  render(<QueryClientProvider client={client}><ImportSessionModal onClose={() => {}} onOpenSession={onOpenSession}/></QueryClientProvider>);
  return { list, client, onOpenSession };
}
const row = (name: string) => screen.findByRole('listitem', { name });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('列出 Agent、目录和首句，导入后打开新会话', async () => {
  const run = vi.spyOn(api, 'importNativeSession').mockResolvedValue(imported);
  const { client, onOpenSession } = open([item()], { skipped: 2 });
  const entry = await row('把登录页改成两栏');
  expect(entry.textContent).toContain('Claude Code'); expect(entry.textContent).toContain('/repo/demo'); expect(entry.textContent).toContain('原终端已退出');
  expect(screen.getByText('已跳过 2 个损坏或无法识别的会话文件。')).toBeTruthy();
  await userEvent.click(within(entry).getByRole('button', { name: '导入' }));
  await waitFor(() => expect(onOpenSession).toHaveBeenCalledWith('ses_import_a'));
  expect(run).toHaveBeenCalledWith({ nativeSessionId: 'native-1', agentId: 'claude-code' });
  // 会话列表刷新前就能打开，不会先闪一下「任务不存在」。
  expect(client.getQueryData<Session[]>(['sessions'])?.[0]?.id).toBe('ses_import_a');
});

it('原终端仍在使用或目录已不存在时不能导入，已导入的直接打开', async () => {
  const run = vi.spyOn(api, 'importNativeSession');
  const { onOpenSession } = open([item({ nativeSessionId: 'a', title: '还开着', terminal: 'running' }), item({ nativeSessionId: 'b', title: '目录没了', directoryExists: false }),
    item({ nativeSessionId: 'c', title: '导入过', importedSessionId: 'ses_import_c' })]);
  const running = await row('还开着'), missing = await row('目录没了');
  expect(running.textContent).toContain('请先在那里退出');
  for (const entry of [running, missing]) expect((within(entry).getByRole('button', { name: '导入' }) as HTMLButtonElement).disabled).toBe(true);
  await userEvent.click(within(await row('导入过')).getByRole('button', { name: '打开' }));
  expect(onOpenSession).toHaveBeenCalledWith('ses_import_c'); expect(run).not.toHaveBeenCalled();
});

it('判断不了原终端是否退出时，勾选确认后才发出导入', async () => {
  const run = vi.spyOn(api, 'importNativeSession').mockResolvedValue(imported);
  open([item({ terminal: 'unknown', agents: [{ id: 'claude-code', name: 'Claude Code' }, { id: 'claude-work', name: '工作账号' }] })]);
  const entry = await row('把登录页改成两栏');
  await userEvent.selectOptions(within(entry).getByLabelText('由哪个 Agent 续接'), 'claude-work');
  await userEvent.click(within(entry).getByRole('button', { name: '导入' }));
  const confirm = within(entry).getByRole('button', { name: '确认导入' }) as HTMLButtonElement;
  expect(run).not.toHaveBeenCalled(); expect(confirm.disabled).toBe(true);
  await userEvent.click(within(entry).getByRole('checkbox'));
  await userEvent.click(confirm);
  await waitFor(() => expect(run).toHaveBeenCalledWith({ nativeSessionId: 'native-1', agentId: 'claude-work', confirmExited: true }));
});

it('列出之后状态变了：服务端要求确认就补上确认，拒绝就说明原因并刷新', async () => {
  const run = vi.spyOn(api, 'importNativeSession').mockRejectedValueOnce(new ApiError('无法确认原终端是否已退出。', 'NATIVE_SESSION_UNVERIFIED', 409))
    .mockRejectedValueOnce(new ApiError('原终端里的 Claude Code 还在使用这个会话。', 'NATIVE_SESSION_RUNNING', 409));
  const { list, onOpenSession } = open([item()]);
  const entry = await row('把登录页改成两栏');
  await userEvent.click(within(entry).getByRole('button', { name: '导入' }));
  await userEvent.click(await within(entry).findByRole('checkbox'));
  await userEvent.click(within(entry).getByRole('button', { name: '确认导入' }));
  expect((await screen.findByRole('alert')).textContent).toContain('还在使用这个会话');
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  expect(run).toHaveBeenCalledTimes(2); expect(onOpenSession).not.toHaveBeenCalled();
});

it('读取失败时说明原因；还有更早的会话时可以继续列出', async () => {
  const { list } = open([item()], { hasMore: true });
  await row('把登录页改成两栏');
  await userEvent.click(screen.getByRole('button', { name: '显示更早的会话' }));
  await waitFor(() => expect(list).toHaveBeenLastCalledWith(200));
  cleanup();
  vi.spyOn(api, 'nativeSessions').mockRejectedValue(new ApiError('只有本机所有者能查看和导入终端里的会话。', 'NATIVE_SESSION_OWNER_REQUIRED', 403));
  render(<QueryClientProvider client={new QueryClient()}><ImportSessionModal onClose={() => {}} onOpenSession={() => {}}/></QueryClientProvider>);
  expect((await screen.findByRole('alert')).textContent).toContain('只有本机所有者');
});

it('导入前的对话单独展示并说明更早内容在哪；普通会话不请求', async () => {
  const history = vi.spyOn(api, 'importedHistory').mockResolvedValue({ client: 'codex', complete: false, messages: [{ role: 'user', text: '给接口补上分页' }, { role: 'assistant', text: '好的' }] });
  const { rerender } = render(<QueryClientProvider client={new QueryClient()}><ImportedHistoryPanel sessionId="ses_plain"/></QueryClientProvider>);
  expect(history).not.toHaveBeenCalled();
  rerender(<QueryClientProvider client={new QueryClient()}><ImportedHistoryPanel sessionId="ses_import_a"/></QueryClientProvider>);
  expect(await screen.findByText('导入前的对话（最近 2 条）')).toBeTruthy();
  expect(screen.getByText('更早的内容在原终端会话里。')).toBeTruthy(); expect(screen.getByText('Codex')).toBeTruthy(); expect(screen.getByText('好的')).toBeTruthy();
});

it('原记录已换成别的会话时说明原因，不说更早内容在原终端', async () => {
  vi.spyOn(api, 'importedHistory').mockResolvedValue({ client: 'claude', complete: false, messages: [], mismatch: true });
  render(<QueryClientProvider client={new QueryClient()}><ImportedHistoryPanel sessionId="ses_import_a"/></QueryClientProvider>);
  expect(await screen.findByText('原会话的记录文件已换成别的会话，为避免串看，这里不展示。')).toBeTruthy();
  expect(screen.queryByText('更早的内容在原终端会话里。')).toBeNull();
});

it('记录里夹着别的会话的内容时说明已略过', async () => {
  vi.spyOn(api, 'importedHistory').mockResolvedValue({ client: 'claude', complete: true, messages: [{ role: 'user', text: '给接口补上分页' }], mixed: true });
  render(<QueryClientProvider client={new QueryClient()}><ImportedHistoryPanel sessionId="ses_import_a"/></QueryClientProvider>);
  expect(await screen.findByText('这份记录里夹着别的会话的内容，已略过。')).toBeTruthy();
  expect(screen.getByText('给接口补上分页')).toBeTruthy();
});
