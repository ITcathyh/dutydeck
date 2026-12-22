import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { QuotaResumeView } from '@dutydeck/shared';
import { QuotaResumeNotice } from './QuotaResumeNotice';
import { api, type Session, type Task } from '../api';
import { toastStore } from '../ui/useToasts';

afterEach(() => { cleanup(); vi.restoreAllMocks(); toastStore.clear(); });
const session: Session = { id: 's1', agentId: 'claude', cwd: '/project', state: 'idle', runId: 'r', source: 'lark', createdAt: '2026-03-02T00:00:00Z', updatedAt: '2026-03-02T00:00:00Z' };
const task = (status: string): Task => ({ id: 'task_1', sessionId: 's1', prompt: '修一下构建', status, createdAt: '2026-03-02T00:00:00Z', updatedAt: '2026-03-02T00:00:00Z' });
function mount(view: QuotaResumeView, status = 'failed', target = session) {
  const load = vi.spyOn(api, 'quotaResume').mockResolvedValue(view);
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><QuotaResumeNotice session={target} tasks={[task(status)]}/></QueryClientProvider>);
  return load;
}

it('显示预计时间并能取消', async () => {
  const load = mount({ state: 'waiting', dueAt: '2026-03-02T15:00:30Z' });
  const cancel = vi.spyOn(api, 'cancelQuotaResume').mockResolvedValue({ state: 'none' });
  expect(await screen.findByRole('region', { name: '已安排自动继续' })).toBeTruthy();
  load.mockResolvedValue({ state: 'none' });
  await userEvent.setup({ delay: null }).click(screen.getByRole('button', { name: '取消自动继续' }));
  await waitFor(() => expect(screen.queryByRole('region', { name: '已安排自动继续' })).toBeNull());
  expect(cancel).toHaveBeenCalledWith('s1');
});

it('没有排期时不显示；最近一轮没失败或不是飞书会话时不查询', async () => {
  const load = mount({ state: 'none' });
  await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('region')).toBeNull();
  cleanup(); load.mockClear();
  mount({ state: 'waiting', dueAt: '2026-03-02T15:00:30Z' }, 'completed');
  mount({ state: 'waiting', dueAt: '2026-03-02T15:00:30Z' }, 'failed', { ...session, source: undefined });
  expect(load).not.toHaveBeenCalled();
});
