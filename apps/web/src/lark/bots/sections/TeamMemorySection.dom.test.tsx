import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { teamMemoryNotice, type TeamMemoryOverview, type TeamMemoryStatus, type TeamMemoryView } from '@dutydeck/shared';
import { api, ApiError, type LarkBotConfig, type TeamMemoryFilters } from '../../../api';
import { ToastViewport } from '../../../ui/ToastViewport';
import { toastStore } from '../../../ui/useToasts';
import { resetDrafts } from '../../draft-store';
import { BotManagement } from '../BotManagement';
import { TeamMemorySection } from './TeamMemorySection';

beforeEach(() => resetDrafts());
afterEach(() => { cleanup(); vi.restoreAllMocks(); toastStore.clear(); resetDrafts(); });

const bot = { appId: 'cli_a', name: '示例助手', teamMemoryEnabled: true, allowedUsers: [] } as unknown as LarkBotConfig;
const at = Date.parse('2026-01-05T10:00:00+08:00');
const item = (number: number, patch: Partial<TeamMemoryView> = {}): TeamMemoryView => ({
  number, kind: 'fact', status: 'active', content: `示例说法 ${number}`, firstSeenAt: at, lastSeenAt: at, conflicts: [], revision: 3, createdAt: at, visible: true, outdated: false,
  sources: [{ chatId: 'oc_a', chatName: '示例群', messageId: `om_${number}`, senderName: '成员甲', quote: `示例原话 ${number}`, sentAt: at, visible: true }],
  ...patch
});
const overview = (patch: Partial<TeamMemoryOverview> = {}): TeamMemoryOverview => ({
  enabled: true, organizer: { ready: true }, running: false, nextRunAt: at + 86_400_000,
  queue: { pending: 4, unconfirmed: 1, failing: 0 }, groups: { on: 1, off: 0, external: 0, unconfirmed: 0 }, pendingGroups: [], failures: [], providers: [], ...patch
});

/** unlisted 里的编号列表接口不带（相当于排在一次取齐的范围之外），只能按编号取到。 */
function stub(items: TeamMemoryView[], status = overview(), unlisted: number[] = []) {
  const list = vi.spyOn(api, 'teamMemory').mockImplementation(async (_appId: string, { statuses, kind, q, limit = 50, offset = 0 }: TeamMemoryFilters) => {
    const found = items.filter(entry => !unlisted.includes(entry.number) && (!statuses || statuses.includes(entry.status)) && (!kind || entry.kind === kind) && (!q || entry.content.includes(q)));
    const counts = { active: 0, pending: 0, disputed: 0, ended: 0, removed: 0 } as Record<TeamMemoryStatus, number>;
    for (const entry of items) counts[entry.status]++;
    return { items: found.slice(offset, offset + limit), total: found.length, counts };
  });
  return {
    list,
    one: vi.spyOn(api, 'teamMemoryItem').mockImplementation(async (_appId, number) => {
      const found = items.find(entry => entry.number === number);
      if (!found) throw new ApiError(`没有 #${number} 这一条。`, 'TEAM_MEMORY_NOT_FOUND', 404);
      return { item: found };
    }),
    status: vi.spyOn(api, 'teamMemoryStatus').mockResolvedValue(status),
    act: vi.spyOn(api, 'actTeamMemory').mockResolvedValue({ item: item(1) }),
    organize: vi.spyOn(api, 'organizeTeamMemory').mockResolvedValue({ pending: 4 }),
    backfill: vi.spyOn(api, 'backfillTeamMemory').mockImplementation(async (_appId, { dryRun }) => ({ dryRun, total: 6, groups: [{ chatId: 'oc_a', name: '示例群', messages: 6 }] }))
  };
}
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
const wrap = (node: React.ReactNode) => render(<QueryClientProvider client={client()}>{node}<ToastViewport /></QueryClientProvider>);
const mount = (activeBot = bot) => wrap(<TeamMemorySection activeBot={activeBot} />);
const entry = (number: number) => screen.getByRole('listitem', { name: `条目 #${number}` });
const numbers = () => screen.queryAllByRole('listitem', { name: /^条目 #/ }).map(node => node.getAttribute('aria-label'));

describe('机器人页的团队记忆设置', () => {
  it('开关旁写明范围；整理用的 Agent 不能用时显示原因；开启和所选 Agent、模型随配置保存', async () => {
    const saved = { configured: true, appId: 'cli_a', name: '示例助手', defaultAgentId: 'agent_a', workspace: '/tmp/example', listening: true, allowedUsers: [], allowedEmails: [], allowedBots: [], highRiskAllowedUsers: [], highRiskAllowedEmails: [], revision: 3 } as unknown as LarkBotConfig;
    vi.spyOn(api, 'larkConfig').mockResolvedValue({ configured: true, bots: [saved], listeningDisabled: false });
    vi.spyOn(api, 'managementGroups').mockResolvedValue({ groups: [] });
    vi.spyOn(api, 'agentModels').mockResolvedValue({ models: [], reasoningEfforts: [] });
    stub([], overview({ organizer: { ready: false, reason: '「示例 Agent」没有关闭全部工具的启动方式。' } }));
    const save = vi.spyOn(api, 'saveLarkConfig').mockResolvedValue({ configured: true, bots: [{ ...saved, teamMemoryEnabled: true, revision: 4 } as LarkBotConfig], listeningDisabled: false });
    wrap(<BotManagement selectedAppId="cli_a" onSelectBot={() => {}} onOpenLarkSetup={() => {}} onSelectGroup={() => {}} agents={[{ id: 'agent_a', name: '示例 Agent', protocol: 'acp', permissionMode: 'ask' }]} />);
    const toggle = await screen.findByLabelText<HTMLInputElement>('启用团队记忆');
    expect(toggle.checked).toBe(false);
    expect(screen.getByText(teamMemoryNotice, { exact: false })).toBeTruthy();
    fireEvent.click(toggle);
    expect(await screen.findByText(/没有关闭全部工具的启动方式/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('团队记忆 Agent'), { target: { value: 'agent_a' } });
    fireEvent.change(screen.getByLabelText('团队记忆模型'), { target: { value: 'model-a' } });
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ teamMemoryEnabled: true, teamMemoryAgentId: 'agent_a', teamMemoryModel: 'model-a', expectedRevision: 3 })));
  });
});

describe('团队记忆内容', () => {
  it('没开启时收起且不读取，展开后显示空列表', async () => {
    const api_ = stub([], overview({ queue: { pending: 0, unconfirmed: 0, failing: 0 } }));
    mount({ ...bot, teamMemoryEnabled: false } as LarkBotConfig);
    expect(api_.list).not.toHaveBeenCalled();
    expect(api_.status).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '查看条目与整理情况' }));
    expect(await screen.findByText('还没有条目')).toBeTruthy();
    expect(screen.getByText(/上次整理：还没有整理过/)).toBeTruthy();
  });

  it('待处理的排在最前、冲突的放在一组；来源写明原话、群名，看不到的来源标出来', async () => {
    stub([
      item(1, { visible: false, sources: [{ chatId: 'oc_b', chatName: '另一个群', messageId: 'om_b', senderName: '成员乙', quote: '另一句原话', sentAt: at, visible: false }] }),
      item(2, { kind: 'rule', status: 'pending' }),
      item(3, { status: 'disputed', conflicts: [4] }),
      item(4, { status: 'disputed', conflicts: [3], outdated: true })
    ]);
    mount();
    await screen.findByRole('listitem', { name: '条目 #1' });
    expect(numbers()).toEqual(['条目 #3', '条目 #4', '条目 #2', '条目 #1']);
    const group = screen.getByRole('group', { name: '说法冲突 #3 #4' });
    expect(within(group).getByText('示例原话 3')).toBeTruthy();
    expect(within(group).getByText('可能过时')).toBeTruthy();
    expect(within(entry(1)).getByText('另一句原话')).toBeTruthy();
    expect(within(entry(1)).getByText(/另一个群 · 成员乙/)).toBeTruthy();
    expect(within(entry(1)).getByText('来源群已关闭或是外部群')).toBeTruthy();
    expect(within(entry(2)).queryByText('来源群已关闭或是外部群')).toBeNull();
  });

  it('按状态、类型和关键词筛选；冲突里有一条命中就整组留下', async () => {
    const api_ = stub([
      item(1), item(2, { kind: 'change', until: '2026-02-01' }), item(3, { status: 'ended', closeReason: 'expired' }),
      item(5, { status: 'disputed', conflicts: [6], content: '压测安排在周三' }), item(6, { status: 'disputed', conflicts: [5] })
    ]);
    mount();
    await screen.findByRole('listitem', { name: '条目 #1' });
    fireEvent.change(screen.getByLabelText('类型'), { target: { value: 'change' } });
    await waitFor(() => expect(numbers()).toEqual(['条目 #2']));
    expect(within(entry(2)).getByText('有效到 2026-02-01')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('类型'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('状态'), { target: { value: 'ended' } });
    await waitFor(() => expect(numbers()).toEqual(['条目 #3']));
    expect(within(entry(3)).queryByRole('button', { name: '恢复使用 #3' })).toBeNull();
    fireEvent.change(screen.getByLabelText('状态'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('搜索'), { target: { value: '压测' } });
    await waitFor(() => expect(numbers()).toEqual(['条目 #5', '条目 #6']));
    expect(api_.list).toHaveBeenLastCalledWith('cli_a', expect.objectContaining({ q: '压测' }));
    fireEvent.change(screen.getByLabelText('搜索'), { target: { value: '没有这个词' } });
    expect(await screen.findByText('没有符合条件的条目')).toBeTruthy();
  });

  it('超过一页时分页读取', async () => {
    const api_ = stub(Array.from({ length: 25 }, (_, index) => item(index + 1)));
    mount();
    expect(await screen.findByText('第 1–20 条，共 25 条')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    expect(await screen.findByText('第 21–25 条，共 25 条')).toBeTruthy();
    expect(api_.list).toHaveBeenLastCalledWith('cli_a', expect.objectContaining({ limit: 20, offset: 20 }));
  });

  it('确认、不采用、结束、恢复、冲突保留一条或都不要，都带上看到的版本', async () => {
    const api_ = stub([
      item(1), item(2, { kind: 'rule', status: 'pending', revision: 7 }), item(3, { status: 'disputed', conflicts: [4] }), item(4, { status: 'disputed', conflicts: [3] }),
      item(5, { status: 'removed', closeReason: 'disputed' })
    ]);
    mount();
    await screen.findByRole('listitem', { name: '条目 #1' });
    for (const [name, number, action, revision] of [
      ['确认 #2', 2, 'confirm', 7], ['不采用 #2', 2, 'reject', 7], ['结束 #1', 1, 'end', 3], ['保留这条 #4', 4, 'confirm', 3], ['都不要', 3, 'drop', 3], ['恢复使用 #5', 5, 'confirm', 3]
    ] as const) {
      const button = screen.getByRole<HTMLButtonElement>('button', { name });
      await waitFor(() => expect(button.disabled).toBe(false));
      fireEvent.click(button);
      await waitFor(() => expect(api_.act).toHaveBeenLastCalledWith('cli_a', number, action, revision));
    }
  });

  it('条目被别人改过时重新读取并提示，之后按新版本操作', async () => {
    const items = [item(2, { kind: 'rule', status: 'pending' })];
    const api_ = stub(items);
    api_.act.mockImplementationOnce(async () => {
      items[0] = item(2, { kind: 'rule', status: 'pending', content: '改过的约定', revision: 4 });
      throw new ApiError('#2 刚刚被改过', 'TEAM_MEMORY_CHANGED', 409);
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '确认 #2' }));
    expect(await screen.findByText('#2 或相关条目刚刚被改过')).toBeTruthy();
    expect(await screen.findByText('改过的约定')).toBeTruthy();
    const again = screen.getByRole<HTMLButtonElement>('button', { name: '确认 #2' });
    await waitFor(() => expect(again.disabled).toBe(false));
    fireEvent.click(again);
    await waitFor(() => expect(api_.act).toHaveBeenLastCalledWith('cli_a', 2, 'confirm', 4));
  });

  it('三条一组、其中一条来源看不到时整组展示并说明；组里任意一条变过就不提交，重读后按新版本处理', async () => {
    const hidden = { chatId: 'oc_b', chatName: '另一个群', messageId: 'om_b', senderName: '成员乙', quote: '看不到的原话', sentAt: at, visible: false };
    const items = [
      item(1, { status: 'disputed', conflicts: [2, 3] }),
      item(2, { status: 'disputed', conflicts: [1, 3] }),
      item(3, { status: 'disputed', conflicts: [1, 2], visible: false, sources: [hidden] })
    ];
    const api_ = stub(items);
    mount();
    const group = await screen.findByRole('group', { name: '说法冲突 #1 #2 #3' });
    expect(within(group).getByText(/不会出现在每周确认卡上，只能在这里处理/)).toBeTruthy();
    expect(within(group).getByText('来源群已关闭或是外部群')).toBeTruthy();
    // 页面打开后，另一条多了一句原话；被点的这条版本没变。
    items[1] = item(2, { status: 'disputed', conflicts: [1, 3], content: '又被提到的说法', revision: 4 });
    fireEvent.click(within(group).getByRole('button', { name: '保留这条 #3' }));
    expect(await screen.findByText('#3 或相关条目刚刚被改过')).toBeTruthy();
    expect(await screen.findByText('又被提到的说法')).toBeTruthy();
    expect(api_.act).not.toHaveBeenCalled();
    const keep = screen.getByRole<HTMLButtonElement>('button', { name: '保留这条 #3' });
    await waitFor(() => expect(keep.disabled).toBe(false));
    fireEvent.click(keep);
    await waitFor(() => expect(api_.act).toHaveBeenCalledWith('cli_a', 3, 'confirm', 3));
  });

  it('删除要再确认一次，取消则什么都不做', async () => {
    const api_ = stub([item(1)]);
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '删除 #1' }));
    const dialog = screen.getByRole('alertdialog', { name: '删除 #1？' });
    expect(dialog.textContent).toContain('近 7 天的原始群消息');
    expect(dialog.textContent).toContain('仍可能被引用');
    expect(dialog.textContent).toContain('已撤回');
    expect(api_.act).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(api_.act).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '删除 #1' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(api_.act).toHaveBeenCalledWith('cli_a', 1, 'delete', 3));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('回填先看数量，确认后才写入；改了天数要重新看', async () => {
    const api_ = stub([]);
    mount();
    await screen.findByText(/待整理 4 条消息，其中 1 条所在的群还没确认是内部群/);
    fireEvent.click(screen.getByRole('button', { name: '先看数量' }));
    expect(await screen.findByText(/最近 7 天有 6 条消息可以回填，来自 1 个群：示例群 6 条/)).toBeTruthy();
    expect(api_.backfill.mock.calls).toEqual([['cli_a', { days: 7, dryRun: true }]]);
    fireEvent.change(screen.getByLabelText('回填最近几天（1–90）'), { target: { value: '91' } });
    expect(screen.queryByRole('button', { name: '确认回填 6 条' })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '先看数量' }).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('回填最近几天（1–90）'), { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: '先看数量' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认回填 6 条' }));
    await waitFor(() => expect(api_.backfill).toHaveBeenLastCalledWith('cli_a', { days: 30, dryRun: false }));
    expect(await screen.findByText('已放进待整理 6 条消息')).toBeTruthy();
  });

  it('整理情况写明最近的失败；这次整理跑完就停止刷新，之后新到的消息不算', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const api_ = stub([], overview({ queue: { pending: 4, unconfirmed: 0, failing: 0, lastError: '超时没有返回。', lastErrorAt: at }, failures: [{ id: 1, at, messages: 2, chats: 1, error: '一直超时' }] }));
      mount();
      expect(await screen.findByText(/最近一次失败.*超时没有返回。/)).toBeTruthy();
      expect(screen.getByText(/2 条消息一直没整理成，已丢弃。原因：一直超时/)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '立即整理' }));
      expect(await screen.findByText('开始整理 4 条消息')).toBeTruthy();
      api_.status.mockResolvedValue(overview({ running: true }));
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(await screen.findByText('正在整理…')).toBeTruthy();
      // 跑完了，又来了两条新消息：队列没清空，但这次整理已经完成。
      api_.status.mockResolvedValue(overview({ queue: { pending: 2, unconfirmed: 0, failing: 0, lastRunAt: at, organizedThrough: at, lastErrorAt: at } }));
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(await screen.findByText(/待整理 2 条消息/)).toBeTruthy();
      const calls = api_.status.mock.calls.length;
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(api_.status.mock.calls.length).toBe(calls);
    } finally { vi.useRealTimers(); }
  });

  it('整理失败在等重试时，连续几次没在跑就停止刷新', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const api_ = stub([]);
      mount();
      fireEvent.click(await screen.findByRole('button', { name: '立即整理' }));
      expect(await screen.findByText('开始整理 4 条消息')).toBeTruthy();
      for (let round = 0; round < 4; round++) await act(() => vi.advanceTimersByTimeAsync(5_000));
      const calls = api_.status.mock.calls.length;
      expect(calls).toBeGreaterThan(2);
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(api_.status.mock.calls.length).toBe(calls);
    } finally { vi.useRealTimers(); }
  });

  it('冲突的另一方没带出来时按编号取回；读到之后整组才能选', async () => {
    const api_ = stub([item(1, { status: 'disputed', conflicts: [2] }), item(2, { status: 'disputed', conflicts: [1] })], overview(), [2]);
    mount();
    const group = await screen.findByRole('group', { name: '说法冲突 #1 #2' });
    expect(api_.one).toHaveBeenCalledWith('cli_a', 2);
    fireEvent.click(within(group).getByRole('button', { name: '保留这条 #1' }));
    await waitFor(() => expect(api_.act).toHaveBeenCalledWith('cli_a', 1, 'confirm', 3));
  });

  it('冲突的另一方取不到时写明原因，不给保留、都不要、不采用', async () => {
    stub([item(1, { status: 'disputed', conflicts: [9] })]);
    mount();
    const group = await screen.findByRole('group', { name: '说法冲突 #1' });
    expect(await within(group).findByText(/冲突的另一方 #9 没有读到：没有 #9 这一条。。?读到之前不能处理这一组/)).toBeTruthy();
    expect(within(group).queryByRole('button', { name: /保留这条|都不要|不采用/ })).toBeNull();
    expect(within(group).getByRole('button', { name: '删除 #1' })).toBeTruthy();
    expect(within(group).getByRole('button', { name: '重试' })).toBeTruthy();
  });

  it('按编号能搜到没带出来的待处理条目', async () => {
    const api_ = stub([item(1, { kind: 'rule', status: 'pending' }), item(2, { kind: 'rule', status: 'pending' })], overview(), [2]);
    mount();
    await screen.findByRole('listitem', { name: '条目 #1' });
    expect(numbers()).toEqual(['条目 #1']);
    fireEvent.change(screen.getByLabelText('搜索'), { target: { value: '#2' } });
    await waitFor(() => expect(numbers()).toEqual(['条目 #2']));
    expect(within(entry(2)).getByRole('button', { name: '确认 #2' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('搜索'), { target: { value: '#7' } });
    expect(await screen.findByText('没有符合条件的条目')).toBeTruthy();
    expect(screen.queryByText(/读取条目失败/)).toBeNull();
    expect(api_.one).toHaveBeenCalledWith('cli_a', 7);
  });

  it('看过回填数量之后机器人设置或群名规则保存过，要重新看', async () => {
    const api_ = stub([]);
    const queries = client();
    const view = (revision: number) => <QueryClientProvider client={queries}><TeamMemorySection activeBot={{ ...bot, revision } as LarkBotConfig} /></QueryClientProvider>;
    const { rerender } = render(view(3));
    fireEvent.click(await screen.findByRole('button', { name: '先看数量' }));
    expect(await screen.findByRole('button', { name: '确认回填 6 条' })).toBeTruthy();
    rerender(view(4));
    expect(screen.queryByRole('button', { name: '确认回填 6 条' })).toBeNull();
    expect(screen.queryByText(/条消息可以回填/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '先看数量' }));
    expect(await screen.findByRole('button', { name: '确认回填 6 条' })).toBeTruthy();
    expect(api_.backfill.mock.calls.every(([, body]) => body.dryRun)).toBe(true);
  });

  it('写最近一次的说法是谁、什么时候说的，跳过提问和前面的铺垫；全是提问时写最后一条；管理员确认不算说过', async () => {
    const source = (senderName: string, quote: string, sentAt: number) => ({ chatId: 'oc_a', messageId: `om_${senderName}`, senderName, quote, sentAt, visible: true });
    const asked = { ...source('提问的人', '很长的提问被截断了…', at), question: true as const }, lead = source('铺垫的人', '辛苦看下导出，一直报错', at - 60_000), answered = source('回答的人', '最多五万行', at + 60_000);
    stub([item(1, { sources: [lead, asked, answered], lastSeenAt: at + 5 * 86_400_000, confirmedAt: at + 5 * 86_400_000 }), item(2, { sources: [asked, answered, source('后来的人', '还是五万行', at + 86_400_000)] }), item(3, { sources: [asked, { ...asked, messageId: 'om_again', senderName: '又问的人', sentAt: at + 60_000 }] })]);
    mount();
    await screen.findByRole('listitem', { name: '条目 #1' });
    const said = (number: number) => within(entry(number)).getByText(/ 于 .* 说/).textContent!;
    const time = (value: number) => new Date(value).toLocaleString('zh-CN', { hour12: false });
    expect([said(1), said(2), said(3)]).toEqual([`回答的人 于 ${time(at + 60_000)} 说`, `后来的人 于 ${time(at + 86_400_000)} 说`, `又问的人 于 ${time(at + 60_000)} 说`]);
  });

  it('整理用的 Agent 不能用时不能立即整理', async () => {
    stub([], overview({ organizer: { ready: false, reason: '机器人没有设置 Agent。' } }));
    mount();
    expect(await screen.findByText(/整理用的 Agent 现在不能用/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '立即整理' }).disabled).toBe(true);
  });

  it('没有权限时只说明原因', async () => {
    const api_ = stub([]);
    api_.status.mockRejectedValue(new ApiError('查看和管理团队记忆需要安装管理员权限。', 'TEAM_MEMORY_FORBIDDEN', 403));
    mount();
    expect(await screen.findByText('查看和管理团队记忆需要安装管理员权限。')).toBeTruthy();
    expect(screen.queryByLabelText('状态')).toBeNull();
    expect(screen.queryByRole('button', { name: '立即整理' })).toBeNull();
  });

  it('读取失败时可以重试', async () => {
    const api_ = stub([item(1)]);
    api_.list.mockRejectedValue(new ApiError('服务出错', 'REQUEST_FAILED', 500));
    mount();
    expect(await screen.findByText('读取条目失败：服务出错')).toBeTruthy();
    expect(screen.queryByText('还没有条目')).toBeNull();
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
  });
});
