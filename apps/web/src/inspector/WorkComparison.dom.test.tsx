import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { WorkItem } from '@dutydeck/shared';
import { WorkItemsPanel } from './WorkItemsPanel';
import type { Agent, Session } from '../api';

const time = '2026-09-12T00:00:00Z';
const session: Session = { id: 's1', agentId: 'a', cwd: '/project', state: 'completed', runId: 'r', createdAt: time, updatedAt: time };
const agents: Agent[] = ['a', 'b'].map(id => ({ id, name: `Agent ${id}`, protocol: 'acp', permissionMode: 'ask' }));
const attempt = (id: string) => ({ id, title: `尝试 ${id.at(-1)} · a`, kind: 'agent' as const, agentId: 'a', instruction: '独立完成', dependsOn: [], workspaceMode: 'worktree' as const });
const item = (patch: Partial<WorkItem> = {}): WorkItem => ({
  id: 'w1', parentSessionId: 's1', title: '多份对比（2 份）', goal: '加功能', revision: 7, status: 'waiting',
  plan: { title: '多份对比（2 份）', outputStepId: 'attempt_1', steps: [attempt('attempt_1'), attempt('attempt_2')] },
  steps: [{ id: 'attempt_1', status: 'completed', attempts: [] }, { id: 'attempt_2', status: 'blocked', attempts: [] }],
  compare: { baselineCommit: '0123456789abcdef', uncommittedFiles: 2, verificationCommand: 'make test', recommendation: { stepId: 'attempt_1', reason: '只有它通过了验证' }, results: {
    attempt_1: { outcome: 'completed', verification: 'passed', commit: 'c1', summary: { files: 1, additions: 3, deletions: 1 }, files: ['src/a.ts'], diff: { sessionId: 'child', taskId: 'task' }, durationMs: 65_000, tradeoffs: '改了入口' },
    attempt_2: { outcome: 'unknown', verification: 'not_run', note: '无法确认执行进程已经停止' }
  } },
  delivery: { status: 'pending', attempts: 0 }, createdAt: time, updatedAt: time, ...patch
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function serve(current: WorkItem) {
  const requests: Array<{ url: string; method: string; body?: any }> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const request = { url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined };
    requests.push(request);
    return new Response(JSON.stringify(request.method === 'GET' ? { items: [current], templates: [] } : current), { headers: { 'content-type': 'application/json' } });
  });
  return requests;
}
async function open() {
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}><WorkItemsPanel session={session} agents={agents} onSelectSession={vi.fn()}/></QueryClientProvider>);
  await userEvent.click(screen.getByRole('button', { name: '目标、步骤与成果' }));
  return screen.findByRole('region', { name: '多份对比' });
}

describe('多份对比', () => {
  it('列出每份的结果，只有能选的那份有按钮，应用时带上当前修订号', async () => {
    const requests = serve(item());
    const section = await open();
    expect(within(section).getByText(/从同一个提交 0123456789 开始/)).toBeTruthy();
    expect(within(section).getByText(/2 个未提交的文件，这些改动不会带入/)).toBeTruthy();
    const [first, second] = within(within(section).getByRole('list', { name: '尝试结果' })).getAllByRole('listitem');
    expect(within(first!).getByText('推荐')).toBeTruthy();
    expect(first!.textContent).toContain('1 个文件 +3 −1');
    expect(first!.textContent).toContain('1 分 5 秒');
    expect(first!.textContent).toContain('用量：未知');
    expect(within(first!).getByRole('link', { name: '查看改动' }).getAttribute('href')).toBe('/diff/child/task');
    expect(second!.textContent).toContain('结果未知');
    expect(within(second!).queryByRole('button')).toBeNull();
    expect(screen.queryByText('保存为流程模板')).toBeNull();
    expect(screen.queryByText('修改计划')).toBeNull();
    await userEvent.click(within(first!).getByRole('button', { name: '应用到源目录' }));
    expect(requests.find(request => request.method === 'POST')).toMatchObject({ url: expect.stringContaining('/work-items/w1/choose'), body: { expectedRevision: 7, stepId: 'attempt_1', mode: 'apply' } });
  });

  it('确认前只给开始和取消', async () => {
    const requests = serve(item({ status: 'awaiting_confirmation', compare: { baselineCommit: '0123456789abcdef', uncommittedFiles: 0, results: {} } }));
    const section = await open();
    expect(within(section).getByText(/没有验证命令/)).toBeTruthy();
    expect(within(section).queryByRole('button', { name: '应用到源目录' })).toBeNull();
    await userEvent.click(within(section).getByRole('button', { name: '开始对比' }));
    expect(requests.find(request => request.method === 'POST')!.url).toContain('/work-items/w1/confirm');
  });

  it('创建时提交份数、各自的 Agent 和验证命令', async () => {
    const requests = serve(item({ status: 'completed' }));
    await open();
    await userEvent.click(screen.getByText('新建目标或复用模板'));
    await userEvent.selectOptions(screen.getByLabelText('执行流程'), 'compare');
    await userEvent.selectOptions(screen.getByLabelText('尝试份数'), '3');
    await userEvent.selectOptions(screen.getByLabelText('尝试 2 的 Agent'), 'b');
    await userEvent.click(screen.getByLabelText('本次目标'));
    await userEvent.paste('修掉竞态');
    await userEvent.click(screen.getByLabelText('验证命令（可选）'));
    await userEvent.paste('make test');
    await userEvent.click(screen.getByRole('button', { name: '创建对比' }));
    expect(requests.find(request => request.method === 'POST')).toMatchObject({ url: expect.stringContaining('/work-items/compare'), body: { goal: '修掉竞态', agentIds: ['a', 'b', 'a'], verificationCommand: 'make test' } });
  });
});
