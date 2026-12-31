import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunSummary, Session } from '../api';
import { useSessionStream } from '../stream/useSessionStream';
import { MonitorRoom } from './MonitorRoom';

vi.mock('../stream/useSessionStream', () => ({
  useSessionStream: vi.fn(() => ({ transport: 'open', content: 'ready' }))
}));

const session: Session = { id: 'watch', cwd: '/repo/watch', state: 'thinking', agentId: 'codex', runId: 'run-watch', createdAt: '2026-08-20T00:00:00Z', updatedAt: '2026-08-20T00:00:00Z' };
const summary: RunSummary = { sessionId: 'watch', taskId: 'task-watch', prompt: '观察中的任务', status: 'running', queuedCount: 0, updatedAt: session.updatedAt };

describe('MonitorRoom', () => {
  beforeEach(() => vi.mocked(useSessionStream).mockClear());

  it('展示关注任务的状态、最近活动并支持移除', async () => {
    const user = userEvent.setup();
    const onWatchIdsChange = vi.fn();
    render(<MonitorRoom sessions={[session]} summaries={{ watch: summary }} watchIds={['watch']} onWatchIdsChange={onWatchIdsChange}/>);
    expect(screen.getByRole('region', { name: '观察室' })).toBeTruthy();
    expect(screen.getByText('观察中的任务')).toBeTruthy();
    expect(screen.getByText('已连接')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '取消关注 观察中的任务' }));
    expect(onWatchIdsChange).toHaveBeenCalledWith([]);
  });

  it('没有关注项时提示从看板任务卡片加入观察', () => {
    render(<MonitorRoom sessions={[session]} summaries={{ watch: summary }}/>);
    expect(screen.getByText('在看板任务卡片上选择“加入观察”，这里会显示它的实时连接状态和最近活动。')).toBeTruthy();
    expect(vi.mocked(useSessionStream)).toHaveBeenCalledTimes(4);
  });
});
