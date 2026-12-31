import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, LarkBotConfig, RunSummary, Session } from '../api';
import { useSessionStream } from '../stream/useSessionStream';
import { SessionBoard } from './SessionBoard';
import { WorkspaceOverview } from './WorkspaceOverview';

vi.mock('../stream/useSessionStream', () => ({
  useSessionStream: vi.fn(() => ({ transport: 'open', content: 'ready' }))
}));

const agents: Agent[] = [{ id: 'codex', name: 'Codex', protocol: 'acp', permissionMode: 'full-trust' }];
const session = (id: string, state: string): Session => ({ id, cwd: `/repo/${id}`, state, agentId: 'codex', runId: `run-${id}`, createdAt: '2026-08-20T00:00:00Z', updatedAt: '2026-08-20T00:00:00Z' });
const sessions = [session('pending', 'created'), session('active', 'thinking'), session('decision', 'waiting_for_answer'), session('done', 'completed'), session('failed', 'failed')];
const summaries: Record<string, RunSummary> = Object.fromEntries(sessions.map(item => [item.id, { sessionId: item.id, taskId: `task-${item.id}`, prompt: `任务 ${item.id}`, status: item.state === 'completed' ? 'completed' : 'running', queuedCount: 0, updatedAt: item.updatedAt }]));

describe('SessionBoard', () => {
  beforeEach(() => vi.mocked(useSessionStream).mockReturnValue({ transport: 'open', content: 'ready' }));

  it('按现有状态投影到四列，不改变任务状态', () => {
    render(<SessionBoard sessions={sessions} summaries={summaries} agents={agents} onSelect={() => {}}/>);
    expect(screen.getByRole('heading', { name: '待处理' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '执行中' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '等待决定' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '已完成' })).toBeTruthy();
    expect(screen.getByText('任务 pending')).toBeTruthy();
    expect(screen.getByText('任务 failed')).toBeTruthy();
    expect(screen.getByText('任务 active')).toBeTruthy();
    expect(screen.getByText('任务 decision')).toBeTruthy();
    expect(screen.getByText('任务 done')).toBeTruthy();
  });

  it('最多关注四个任务，移除后可以关注另一个任务', async () => {
    const user = userEvent.setup();
    render(<SessionBoard sessions={sessions} summaries={summaries} agents={agents} onSelect={() => {}}/>);
    const watchButtons = screen.getAllByRole('button', { name: /加入观察/ });
    for (const button of watchButtons.slice(0, 4)) await user.click(button);
    expect(screen.getByText('4/4')).toBeTruthy();
    const board = within(screen.getByTestId('session-board-columns'));
    expect(board.getAllByRole('button', { name: /取消关注/ })).toHaveLength(4);
    expect(board.getAllByRole('button', { name: /加入观察/ })).toHaveLength(1);
    await user.click(board.getAllByRole('button', { name: /取消关注/ })[0]!);
    expect(screen.getByText('3/4')).toBeTruthy();
    await user.click(board.getByRole('button', { name: /加入观察 任务 done/ }));
    expect(screen.getByText('4/4')).toBeTruthy();
  });

  it('使用按钮只调整本地卡片顺序', async () => {
    const user = userEvent.setup();
    render(<SessionBoard sessions={[sessions[0]!, sessions[4]!]} summaries={summaries} agents={agents} onSelect={() => {}}/>);
    const column = document.getElementById('board-column-pending')?.closest('section');
    expect(column).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '下移 任务 pending' }));
    const cards = within(column!).getAllByRole('button', { name: /任务 (pending|failed)/ }).filter(button => button.textContent?.startsWith('任务'));
    expect(cards.map(button => button.querySelector('span')?.textContent)).toEqual(['任务 failed', '任务 pending']);
  });

  it('实时流失败时明确显示连接失败', async () => {
    vi.mocked(useSessionStream).mockReturnValue({ transport: 'reconnecting', content: 'failed', retrying: false });
    const user = userEvent.setup();
    render(<SessionBoard sessions={[sessions[1]!]} summaries={summaries} agents={agents} onSelect={() => {}}/>);
    await user.click(screen.getByRole('button', { name: /加入观察 任务 active/ }));
    expect(screen.getByText('连接失败')).toBeTruthy();
  });
});

describe('WorkspaceOverview 的表格与看板入口', () => {
  const baseProps = { sessions: [session('one', 'thinking')], summaries: { one: { ...summaries.active!, sessionId: 'one', prompt: '任务 one' } }, agents, loading: false, larkBots: [] as LarkBotConfig[], view: 'all' as const, onViewChange: () => {}, onSelect: () => {}, onCreate: () => {}, onOpenAgentSetup: () => {}, onOpenLarkSetup: () => {} };

  it('默认仍是表格，切换后显示看板并可切回', async () => {
    const user = userEvent.setup();
    render(<WorkspaceOverview mode="tasks" {...baseProps}/>);
    expect(screen.getByTestId('tasks-view-table').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('region', { name: '任务列表' })).toBeTruthy();
    await user.click(screen.getByTestId('tasks-view-board'));
    expect(screen.getByTestId('tasks-view-board').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('region', { name: '任务看板' })).toBeTruthy();
    await user.click(screen.getByTestId('tasks-view-table'));
    expect(screen.getByRole('region', { name: '任务列表' })).toBeTruthy();
  });
});
