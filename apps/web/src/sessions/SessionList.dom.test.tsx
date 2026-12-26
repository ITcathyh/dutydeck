import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceOrganization } from '@dutydeck/shared';
import type { RunSummary, Session } from '../api';
import { workbenchViewLabels, workbenchViewOrder } from './workspace-model';
import { SessionList, type SessionListProps } from './SessionList';
import { EXPERIMENTAL_STORAGE_KEY, writeExperimental } from '../settings/experimental';
import { setInstance } from '../lib/instance';
import { viewPreferenceKey } from '../lib/view-preferences';
import { observeResults, reportResultShown, resetUnreadResults } from './unread-results';

const baseProps: SessionListProps = { open: false, onClose: () => {}, sessions: [], summaries: {}, sessionsLoading: false, agents: [], larkBots: [], view: 'all', onSelect: () => {}, onNewSession: () => {}, onOpenControlCenter: () => {}, onOpenLarkSetup: () => {}, onOpenGroups: () => {}, onOpenSchedules: () => {} };
const originalMatchMedia = window.matchMedia;

afterEach(() => { vi.restoreAllMocks(); window.localStorage.removeItem(EXPERIMENTAL_STORAGE_KEY); Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: originalMatchMedia }); });

describe('SessionList 会话置顶', () => {
  const name = 'pinned-sessions';
  const rows = ['旧任务', '中间任务', '新任务'].map((title, index): Session => ({
    id: `pin-${index}`, name: title, agentId: 'codex', cwd: '/repo/sample', state: 'idle', runId: `run-${index}`, createdAt: '', updatedAt: `2026-10-20T08:0${index}:00Z`
  }));
  const order = (root: HTMLElement) => [...root.querySelectorAll('.ui-session-row')].map(row => rows.find(session => row.textContent?.includes(session.name!))?.name);
  async function togglePin(root: HTMLElement, title: string, action: string) {
    const row = within(root).getByRole('button', { name: new RegExp(`^${title}`) }).parentElement!;
    await userEvent.click(within(row).getByRole('button', { name: /会话操作/ }));
    await userEvent.click(screen.getByRole('menuitem', { name: action }));
  }
  afterEach(() => {
    vi.restoreAllMocks();
    setInstance(undefined);
    localStorage.removeItem(viewPreferenceKey(name));
    localStorage.removeItem(viewPreferenceKey(name, 'test-instance'));
  });

  it('区分实例，归档后清除，并保留置顶项之间原有顺序', async () => {
    const view = render(<SessionList {...baseProps} open sessions={rows}/>);
    expect(order(view.container)).toEqual(['新任务', '中间任务', '旧任务']);
    await togglePin(view.container, '旧任务', '置顶');
    expect(order(view.container)).toEqual(['旧任务', '新任务', '中间任务']);
    await togglePin(view.container, '中间任务', '置顶');
    expect(order(view.container)).toEqual(['中间任务', '旧任务', '新任务']);
    view.unmount();

    setInstance('test-instance');
    const other = render(<SessionList {...baseProps} open sessions={rows}/>);
    expect(order(other.container)).toEqual(['新任务', '中间任务', '旧任务']);
    other.unmount();

    setInstance(undefined);
    const restored = render(<SessionList {...baseProps} open sessions={rows}/>);
    expect(order(restored.container)).toEqual(['中间任务', '旧任务', '新任务']);
    const archived = [{ ...rows[0]!, archivedAt: rows[0]!.updatedAt }, ...rows.slice(1)];
    restored.rerender(<SessionList {...baseProps} open sessions={archived}/>);
    expect(JSON.parse(localStorage.getItem(viewPreferenceKey(name))!)).toEqual(['pin-1']);
    await togglePin(restored.container, '中间任务', '取消置顶');
    expect(order(restored.container)).toEqual(['新任务', '中间任务']);
  });

  it('浏览器禁用存储时仍可在当前页面置顶', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('storage disabled'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage disabled'); });
    const view = render(<SessionList {...baseProps} open sessions={rows}/>);
    await togglePin(view.container, '旧任务', '置顶');
    expect(order(view.container)).toEqual(['旧任务', '新任务', '中间任务']);
  });

  it('进行中列表跨筛选显示，置顶后仍按待处理和更新时间排序', async () => {
    const live = rows.map((row, index) => ({ ...row, state: index === 2 ? 'thinking' : 'waiting_for_answer' }));
    render(<SessionList {...baseProps} open view="archived" sessions={live}/>);
    const section = screen.getByRole('region', { name: '进行中任务' });
    expect(order(section)).toEqual(['中间任务', '旧任务', '新任务']);
    await togglePin(section, '新任务', '置顶');
    expect(order(section)).toEqual(['新任务', '中间任务', '旧任务']);
    await togglePin(section, '旧任务', '置顶');
    expect(order(section)).toEqual(['旧任务', '新任务', '中间任务']);
  });

  it('keeps ordering and row status current when a session snapshot changes', () => {
    const view = render(<SessionList {...baseProps} open sessions={rows}/>);
    expect(order(view.container)).toEqual(['新任务', '中间任务', '旧任务']);
    const updated = [{ ...rows[0]!, updatedAt: '2026-10-20T08:05:00Z' }, ...rows.slice(1)];
    view.rerender(<SessionList {...baseProps} open sessions={updated}/>);
    expect(order(view.container)).toEqual(['旧任务', '新任务', '中间任务']);
    view.rerender(<SessionList {...baseProps} open sessions={[{ ...updated[0]!, state: 'waiting_for_answer' }, ...rows.slice(1)]}/>);
    const live = screen.getByRole('region', { name: '进行中任务' });
    expect(within(live).getByRole('button', { name: /旧任务.*等你回答/ })).toBeTruthy();
  });
});

it('clears unread markers when the answer is shown without a new session snapshot', () => {
  const session: Session = { id: 'read', agentId: 'codex', state: 'idle', cwd: '/repo/solo', runId: 'run', createdAt: '', updatedAt: '' };
  const summary: RunSummary = { sessionId: session.id, taskId: 'answer', prompt: '任务结果', status: 'completed', queuedCount: 0, updatedAt: '', result: { taskId: 'answer', sequence: 2, at: '2026-10-23' } };
  observeResults([{ ...summary, result: { taskId: 'older', sequence: 1, at: '2026-10-22' } }]);
  observeResults([summary]);
  const view = render(<SessionList {...baseProps} open sessions={[session]} summaries={{ read: summary }}/>);
  expect(screen.getByTestId('unread-dot')).toBeTruthy();
  act(() => reportResultShown('answer'));
  expect(screen.queryByTestId('unread-dot')).toBeNull();
  view.unmount();
  resetUnreadResults();
  localStorage.removeItem(viewPreferenceKey('seen-results'));
});

describe('SessionList mobile accessibility', () => {
  it('移动侧栏关闭时 inert 且从可访问树隐藏，打开后恢复', () => {
    const matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: matchMedia });
    const { container, rerender } = render(<SessionList {...baseProps}/>);
    const aside = container.querySelector('aside')!;
    expect(aside.hasAttribute('inert')).toBe(true);
    expect(aside.getAttribute('aria-hidden')).toBe('true');
    rerender(<SessionList {...baseProps} open/>);
    expect(aside.hasAttribute('inert')).toBe(false);
    expect(aside.hasAttribute('aria-hidden')).toBe(false);
  });

  /**
   * 侧栏只回答「按目录找任务」，状态筛选是总览页的职责。
   *
   * 侧栏在桌面端恒常可见（md:static），此前它自带一份 7 项状态导航，
   * 于是同一屏上必然出现两份筛选，且两份的口径还各自漂移。
   * 这条用例守的是「状态筛选在侧栏里不存在」，防止它再长回来。
   */
  it('侧栏只做工作区导航，不再重复渲染状态筛选', () => {
    const makeSession = (id: string, state: string): Session => ({ id, agentId: 'codex', state, cwd: `/repo/${id}`, runId: `run-${id}`, createdAt: '', updatedAt: '' });
    render(<SessionList {...baseProps} open sessions={[makeSession('alpha', 'failed'), makeSession('beta', 'thinking')]}/>);
    expect(screen.queryByRole('navigation', { name: '任务视图' })).toBeNull();
    for (const label of [...workbenchViewOrder.map(view => workbenchViewLabels[view]), '有排队的运行', '失败']) {
      expect(screen.queryByRole('button', { name: new RegExp(`^${label}`) })).toBeNull();
    }
    // 「绑定 Bot」也从侧栏移除：飞书入口只在总览页与设置里各留一处。
    expect(screen.queryByRole('button', { name: /绑定 Bot/ })).toBeNull();
    // 工作区分组仍然列任务，这是侧栏保留的那条检索路径。
    expect(screen.getByText('项目')).toBeTruthy();
    for (const name of ['alpha', 'beta']) expect(screen.getByText(name)).toBeTruthy();
  });

  it('创建任务按钮在 Agent 未就绪时不谎报，加载完成后才给出真实去向', async () => {
    const user = userEvent.setup();
    const onNewSession = vi.fn(); const onOpenControlCenter = vi.fn();
    const { rerender } = render(<SessionList {...baseProps} open agentsLoading onNewSession={onNewSession} onOpenControlCenter={onOpenControlCenter}/>);
    const detecting = screen.getByRole('button', { name: '正在检测 Agent…' });
    expect(detecting.hasAttribute('disabled')).toBe(true);

    // 加载完仍然没有 Agent：按钮如实改口，去向是「准备 Agent」而不是创建任务。
    rerender(<SessionList {...baseProps} open agents={[]} onNewSession={onNewSession} onOpenControlCenter={onOpenControlCenter}/>);
    await user.click(screen.getByRole('button', { name: '准备 Agent' }));
    expect(onOpenControlCenter).toHaveBeenCalledTimes(1);
    expect(onNewSession).not.toHaveBeenCalled();

    rerender(<SessionList {...baseProps} open agents={[{ id: 'codex', name: 'Codex', protocol: 'acp', permissionMode: 'full-trust' }]} onNewSession={onNewSession} onOpenControlCenter={onOpenControlCenter}/>);
    await user.click(screen.getByRole('button', { name: '创建任务' }));
    expect(onNewSession).toHaveBeenCalledTimes(1);
  });

  it('归档视图只展示已归档任务', () => {
    const makeSession = (id: string, archivedAt?: string): Session => ({ id, agentId: 'codex', state: 'completed', cwd: `/repo/${id}`, runId: `run-${id}`, createdAt: '', updatedAt: '', ...(archivedAt ? { archivedAt } : {}) });
    render(<SessionList {...baseProps} open view="archived" sessions={[makeSession('current'), makeSession('history', '2026-08-30T00:00:00Z')]}/>);
    expect(screen.getByText('history')).toBeTruthy();
    expect(screen.queryByText('current')).toBeNull();
  });

  it('以设置与接入承载低频配置，并明确受信开发机模式', async () => {
    const onOpenControlCenter = vi.fn();
    render(<SessionList {...baseProps} open authRequired={false} onOpenControlCenter={onOpenControlCenter}/>);
    await userEvent.click(screen.getByRole('button', { name: /Agent 与设置/ }));
    expect(onOpenControlCenter).toHaveBeenCalledOnce();
    expect(screen.getByText(/受信开发机模式 · 无需 token/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /开启监听/ })).toBeNull();
  });
});

/**
 * 工作区分组的折叠。
 *
 * 起因：18 条任务全部平铺时，侧栏 248px 宽塞进 822 个字符，讲的全是主区已经讲过
 * 且更完整的事（桌面端两者同屏）。折叠让默认只剩「目录名 + 条数」。
 *
 * 但折叠本身也能变成负担，所以默认规则有三条边界，各在下面有一条用例：
 * 单任务的组折叠起来一行也不省、只多一次点击；当前打开任务藏进折叠区等于没有选中态；
 * 只剩一个工作区时折叠后侧栏只有一行组头，像是没有任务。
 */
describe('SessionList 工作区折叠', () => {
  const makeSession = (id: string, workspace: string): Session => ({ id, agentId: 'codex', state: 'idle', cwd: `/repo/${workspace}`, runId: `run-${id}`, createdAt: '', updatedAt: '' });
  const twoInAlpha = [makeSession('a1', 'alpha'), makeSession('a2', 'alpha'), makeSession('b1', 'beta')];
  // summaries 走真实类型而不是 `as never`：后者会让下面的 rerender 里那个 spread
  // 失去对象类型，`tsc -b` 报 TS2698。vitest 不做类型检查，只有 build 会拦。
  const summary = (id: string, prompt: string): RunSummary => ({ sessionId: id, taskId: `task-${id}`, prompt, status: 'idle', queuedCount: 0, updatedAt: '' });
  const summaries: Record<string, RunSummary> = { a1: summary('a1', '任务 A1'), a2: summary('a2', '任务 A2'), b1: summary('b1', '任务 B1') };

  it('多任务的组默认折叠，任务行不进 DOM；组头给出条数', () => {
    render(<SessionList {...baseProps} open sessions={twoInAlpha} summaries={summaries}/>);
    const header = screen.getByRole('button', { name: /^alpha/ });
    expect(header.getAttribute('aria-expanded')).toBe('false');
    // 断言「不在 DOM」而不是「不可见」：折叠是条件渲染，若改成 CSS 隐藏，读屏和
    // Tab 顺序里仍然躺着 18 条任务，降噪只对眼睛生效。
    expect(screen.queryByRole('button', { name: /任务 A1/ })).toBeNull();
    expect(header.textContent).toContain('2');
  });

  it('只有一条任务的组默认展开：折叠它一行也不省，只多一次点击', () => {
    render(<SessionList {...baseProps} open sessions={twoInAlpha} summaries={summaries}/>);
    expect(screen.getByRole('button', { name: /^beta/ }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('button', { name: /任务 B1/ })).toBeTruthy();
  });

  it('只有一个工作区时默认展开，不让侧栏只剩一行组头', () => {
    render(<SessionList {...baseProps} open sessions={twoInAlpha.slice(0, 2)} summaries={summaries}/>);
    expect(screen.getByRole('button', { name: /^alpha/ }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('button', { name: /任务 A1/ })).toBeTruthy();
  });

  it('当前打开任务所在的组默认展开，否则选中态藏进折叠区等于没有选中态', () => {
    render(<SessionList {...baseProps} open sessions={twoInAlpha} summaries={summaries} activeSessionId="a2"/>);
    expect(screen.getByRole('button', { name: /^alpha/ }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('button', { name: /任务 A2/ }).getAttribute('aria-current')).toBe('true');
  });

  it('点组头展开与收起，且用户的选择压过默认规则', async () => {
    const user = userEvent.setup();
    render(<SessionList {...baseProps} open sessions={twoInAlpha} summaries={summaries}/>);
    await user.click(screen.getByRole('button', { name: /^alpha/ }));
    expect(screen.getByRole('button', { name: /任务 A1/ })).toBeTruthy();
    // 单任务组默认展开，但用户手动收起后必须保持收起，不被默认规则夺回。
    await user.click(screen.getByRole('button', { name: /^beta/ }));
    expect(screen.getByRole('button', { name: /^beta/ }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('button', { name: /任务 B1/ })).toBeNull();
  });

  /**
   * 折叠状态只记「用户改过的那些」，不预填完整表。
   *
   * 预填会让 sessions 每次刷新（15 秒一次 refetch）都重算出一张新表，用户展开过的
   * 组随之收起。这条用例用 rerender 模拟那次刷新：新任务进来了，展开态必须还在。
   */
  it('任务列表刷新后不把用户展开的组重新收起', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<SessionList {...baseProps} open sessions={twoInAlpha} summaries={summaries}/>);
    await user.click(screen.getByRole('button', { name: /^alpha/ }));
    expect(screen.getByRole('button', { name: /任务 A1/ })).toBeTruthy();
    rerender(<SessionList {...baseProps} open sessions={[...twoInAlpha, makeSession('a3', 'alpha')]} summaries={{ ...summaries, a3: summary('a3', '任务 A3') }}/>);
    expect(screen.getByRole('button', { name: /^alpha/ }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('button', { name: /任务 A3/ })).toBeTruthy();
  });
});

/**
 * 独立 worktree 任务的项目聚合。
 *
 * 同一源仓库（workspaceSourceCwd）的两个任务，实际执行目录分别是
 * ~/.dutydeck/workspaces/ses_one 与 ses_two。若侧栏按执行目录分组，
 * 这两个任务会被显示成两个 ses_* 「项目」，项目导航失去意义。
 * 这里守的是：组按源目录聚合、组头标题与 title 显示源目录、展开后两条真实任务都在，
 * 且点击任务仍按真实 session id 选中。
 */
describe('SessionList 同源 worktree 项目聚合', () => {
  const worktreeSession = (id: string, source: string): Session => ({
    id,
    agentId: 'codex',
    state: 'idle',
    cwd: `/home/u/.dutydeck/workspaces/${id}`,
    workspaceMode: 'worktree',
    workspaceSourceCwd: source,
    runId: `run-${id}`,
    createdAt: '',
    updatedAt: ''
  });

  it('同源两个 worktree 归一个 project 组，两条任务都按真实 id 可选', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const sessions = [worktreeSession('ses_one', '/repo/project'), worktreeSession('ses_two', '/repo/project/')];
    const summaries: Record<string, RunSummary> = {
      ses_one: { sessionId: 'ses_one', taskId: 't1', prompt: '任务一', status: 'idle', queuedCount: 0, updatedAt: '' },
      ses_two: { sessionId: 'ses_two', taskId: 't2', prompt: '任务二', status: 'idle', queuedCount: 0, updatedAt: '' }
    };
    render(<SessionList {...baseProps} open sessions={sessions} summaries={summaries} onSelect={onSelect}/>);
    // 只有一个组，标题与 title 都指向源项目，而不是 ses_one / ses_two。
    const header = screen.getByRole('button', { name: /^project/ });
    expect(header.getAttribute('title')).toBe('/repo/project');
    expect(header.textContent).toContain('2');
    expect(screen.queryByRole('button', { name: /^ses_one/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^ses_two/ })).toBeNull();
    // 只剩一个工作区时默认展开，不必先点组头。
    expect(header.getAttribute('aria-expanded')).toBe('true');
    const first = screen.getByRole('button', { name: /任务一/ });
    const second = screen.getByRole('button', { name: /任务二/ });
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    await user.click(second);
    expect(onSelect).toHaveBeenCalledWith('ses_two');
  });

  it('不同源目录的 worktree 仍分成不同项目组', () => {
    render(<SessionList {...baseProps} open sessions={[worktreeSession('ses_one', '/repo/alpha'), worktreeSession('ses_two', '/repo/beta')]}/>);
    expect(screen.getByRole('button', { name: /^alpha/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^beta/ })).toBeTruthy();
  });
});

/**
 * 侧栏底部功能导航。
 *
 * 重做前整个侧栏只有三个可见字符串，一半的目的地（群与权限、定时任务）只能靠
 * 三层点击或深链到达，而其中一颗按钮在数据为空时根本不渲染。这组用例守的是
 * 「这些入口存在、可点、且不说谎」。
 */
describe('SessionList 功能导航区', () => {
  it('把原先只能深链或三层点击才能到的目的地做成常驻入口', async () => {
    writeExperimental(true);
    const user = userEvent.setup();
    const onOpenLarkSetup = vi.fn(); const onOpenGroups = vi.fn(); const onOpenSchedules = vi.fn();
    render(<SessionList {...baseProps} open onOpenLarkSetup={onOpenLarkSetup} onOpenGroups={onOpenGroups} onOpenSchedules={onOpenSchedules}/>);
    await user.click(screen.getByRole('button', { name: /飞书接入/ }));
    expect(onOpenLarkSetup).toHaveBeenCalledOnce();
    await user.click(screen.getByRole('button', { name: /群与权限/ }));
    expect(onOpenGroups).toHaveBeenCalledOnce();
    await user.click(screen.getByRole('button', { name: /定时任务/ }));
    expect(onOpenSchedules).toHaveBeenCalledOnce();
  });

  /**
   * 硬约束：导航项不得声称它不做的功能。
   *
   * 群与权限的 `runtimeWired` 在 api.ts 里是字面量 `false`——不是「暂未完成」
   * 而是类型层面写死的。本仓有过 /help 承诺「可用命令列表」却没有列表的教训，
   * composer-commands.ts 也记着两条因为空承诺被删掉的命令。这条用例把限制钉进
   * 可及名：措辞可以改，但「进去之后拿不到运行时」这件事必须在点进去之前就
   * 说清楚。
   *
   * 定时任务入口是真实 session 自动化总览：任务内计划会按时运行，只有导入定义
   * 是草稿，所以 hint 只说「任务执行计划与草稿」，不把整个入口统称「不会自动执行」。
   */
  it('实验功能默认关闭：不显示群与权限，定时任务的说明不提草稿', () => {
    render(<SessionList {...baseProps} open/>);
    expect(screen.queryByRole('button', { name: /群与权限/ })).toBeNull();
    expect(screen.getByRole('button', { name: /定时任务.*任务执行计划$/ })).toBeTruthy();
  });

  it('群与权限如实标注运行时限制；定时任务只标注导入草稿，不统称不执行', () => {
    writeExperimental(true);
    render(<SessionList {...baseProps} open/>);
    expect(screen.getByRole('button', { name: /群与权限.*尚未接入运行时/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /定时任务.*任务执行计划与草稿/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /定时任务.*不会自动执行/ })).toBeNull();
  });

  it('飞书入口按真实状态如实改口，拒绝虚假声明', () => {
    const { rerender } = render(<SessionList {...baseProps} open/>);
    expect(screen.getByRole('button', { name: /飞书接入.*尚未配置机器人/ })).toBeTruthy();
    // 只有 appId 但未配置完成（setupComplete: false）
    rerender(<SessionList {...baseProps} open larkBots={[{ appId: 'cli_a', name: '值班机器人', setupComplete: false } as never]}/>);
    expect(screen.getByRole('button', { name: /飞书接入.*配置未完成/ })).toBeTruthy();
    // 完整就绪并启动监听
    rerender(<SessionList {...baseProps} open larkBots={[{ appId: 'cli_a', name: '值班机器人', setupComplete: true, listening: true, activeListening: true } as never]}/>);
    expect(screen.getByRole('button', { name: /飞书接入.*1 个机器人 · 监听已启动/ })).toBeTruthy();
    // 本次禁用监听
    rerender(<SessionList {...baseProps} open larkListeningDisabled larkBots={[{ appId: 'cli_a', name: '值班机器人', setupComplete: true, listening: true, activeListening: true } as never]}/>);
    expect(screen.getByRole('button', { name: /飞书接入.*本次启动禁用监听/ })).toBeTruthy();
  });

  /**
   * 侧栏与总览页协作卡片同屏（桌面端 ≥768px），所以「读不到」这一态必须两处一致。
   */
  it('飞书接入状态未就绪时不谎报「尚未配置」，与总览页说法一致', () => {
    render(<SessionList {...baseProps} open larkBotsLoading/>);
    expect(screen.getByRole('button', { name: /飞书接入.*正在读取接入状态/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /尚未配置机器人/ })).toBeNull();
  });

  /**
   * 分组必须是「真 heading + 可点条目」的结构，不是平铺。
   *
   * 视觉验收脚本认的是 nav/section/ul 容器里的 h2/h3/h4/[role=heading]——裸 <span>
   * 标题不计入分组。平铺 4 个链接读不出层次，分组才是这块导航的价值（按业务域划分各组导航）。
   * 这条用例在 e2e 之外再守一次，因为 e2e 要起浏览器。
   */
  it('导航是分组结构：每组都有真 heading 和至少一个条目', () => {
    const { container } = render(<SessionList {...baseProps} open/>);
    const groups = [...container.querySelectorAll('nav')].map(nav => ({
      heading: nav.querySelector('h2,h3,h4,[role="heading"]')?.textContent?.trim() ?? '',
      items: nav.querySelectorAll('button').length
    }));
    expect(groups.length).toBeGreaterThanOrEqual(2);
    for (const group of groups) {
      expect(group.heading).not.toBe('');
      expect(group.items).toBeGreaterThan(0);
    }
    // 每个 <nav> 都要有可及名，否则读屏会连报数个无名「导航」地标。
    for (const nav of container.querySelectorAll('nav')) expect(nav.getAttribute('aria-labelledby')).toBeTruthy();
  });

  /**
   * 触控目标（契约 §9）：移动端侧栏是 fixed 抽屉，这里全是触控。
   * 导航项高度需满足移动端触控要求（不采用过窄的 36px 档位）。
   */
  it('导航项满足触控下限，且键盘可达', async () => {
    writeExperimental(true);
    render(<SessionList {...baseProps} open/>);
    for (const name of [/飞书接入/, /群与权限/, /定时任务/]) {
      const item = screen.getByRole('button', { name });
      expect(item.className).toMatch(/\bmin-h-10\b/);
      // 原生 <button> 天然可 Tab 到；这里守的是没人给它加 tabIndex={-1}。
      expect(item.getAttribute('tabindex')).toBeNull();
    }
    // focus 环走 index.css 的全局 button:focus-visible，所以组件不得覆盖 outline。
    expect(screen.getByRole('button', { name: /定时任务/ }).className).not.toMatch(/outline-none/);
    await userEvent.tab();
    expect(document.activeElement).toBeTruthy();
  });

  /**
   * 侧栏不得长出第二份状态筛选（与总览页正交）。上面那条老用例守的是旧的 7 项
   * 筛选不复活；这条守的是新导航区不把「已归档」这类状态视图混进来——它是总览页
   * 的筛选（数字键 5），放进侧栏就等于在侧栏里重建了状态筛选。
   */
  it('功能导航不混入状态视图', () => {
    const { container } = render(<SessionList {...baseProps} open/>);
    for (const nav of container.querySelectorAll('nav')) {
      for (const view of workbenchViewOrder) expect(nav.textContent).not.toContain(workbenchViewLabels[view]);
    }
  });
});

describe('SessionList 工作区自定义分组与整理入口', () => {
  const makeSession = (id: string, cwd: string, state = 'idle', archivedAt?: string): Session => ({
    id,
    agentId: 'codex',
    state,
    cwd,
    runId: `run-${id}`,
    createdAt: '2026-09-01T00:00:00Z',
    updatedAt: '2026-09-01T01:00:00Z',
    ...(archivedAt ? { archivedAt } : {})
  });

  it('点击「整理分组」按钮触发 onManageWorkspaces 回调，未传时不渲染按钮', async () => {
    const user = userEvent.setup();
    const onManageWorkspaces = vi.fn();
    const { rerender } = render(<SessionList {...baseProps} open onManageWorkspaces={onManageWorkspaces}/>);
    const manageButton = screen.getByRole('button', { name: '整理分组' });
    expect(manageButton).toBeTruthy();
    await user.click(manageButton);
    expect(onManageWorkspaces).toHaveBeenCalledOnce();

    rerender(<SessionList {...baseProps} open/>);
    expect(screen.queryByRole('button', { name: '整理分组' })).toBeNull();
  });

  it('传入 organization 后，侧栏渲染自定义组名与组内任务', () => {
    const organization: WorkspaceOrganization = {
      groups: [
        { id: 'wg_custom', name: '战略重点项目' }
      ],
      directoryGroups: {
        '/repo/team-a': 'wg_custom'
      },
      sessionGroups: {
        s_manual: 'wg_custom'
      }
    };
    const sessions = [
      makeSession('s_auto', '/repo/team-a'),
      makeSession('s_manual', '/repo/other-dir'),
      makeSession('s_default', '/repo/untouched')
    ];
    render(<SessionList {...baseProps} open organization={organization} sessions={sessions}/>);
    expect(screen.getByRole('button', { name: /^战略重点项目/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^untouched/ })).toBeTruthy();
    // 战略重点项目包含 s_auto 和 s_manual 共 2 条任务，默认折叠，组头数量为 2
    expect(screen.getByRole('button', { name: /^战略重点项目/ }).textContent).toContain('2');
  });

  it('在 all 视图下展示自定义空组，在 archived 视图下只展示已归档任务并过滤空组', () => {
    const organization: WorkspaceOrganization = {
      groups: [
        { id: 'wg_empty', name: '待开始规划组' },
        { id: 'wg_done', name: '已完成归档组' }
      ],
      directoryGroups: {},
      sessionGroups: {
        s_active: 'wg_empty',
        s_archived: 'wg_done'
      }
    };
    const sessions = [
      makeSession('s_active', '/repo/alpha', 'completed'),
      makeSession('s_archived', '/repo/beta', 'completed', '2026-09-02T00:00:00Z')
    ];

    // all 视图：s_active 归入 wg_empty，wg_done 下无未归档任务（变成自定义空组），两者均显示
    const { rerender } = render(<SessionList {...baseProps} open view="all" organization={organization} sessions={sessions}/>);
    expect(screen.getByRole('button', { name: /^待开始规划组/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^已完成归档组/ })).toBeTruthy();

    // archived 视图：过滤空组，wg_empty 没有归档任务被过滤，只展示有归档任务的 wg_done
    rerender(<SessionList {...baseProps} open view="archived" organization={organization} sessions={sessions}/>);
    expect(screen.queryByRole('button', { name: /^待开始规划组/ })).toBeNull();
    expect(screen.getByRole('button', { name: /^已完成归档组/ })).toBeTruthy();
  });
});


describe('Calm Workbench 当前任务定位', () => {
  const make = (id: string, state: string, archivedAt?: string): Session => ({ id, agentId: 'codex', name: `目标 ${id}`, cwd: '/repo/project', state, createdAt: '', updatedAt: '', runId: id, archivedAt });
  it('当前任务不匹配状态筛选时仍显示真实项目归属与解释，归档也可定位', () => {
    render(<SessionList {...baseProps} open view="attention" sessions={[make('current', 'completed', '2026-10-21'), make('waiting', 'waiting_for_permission')]} activeSessionId="current"/>);
    expect(screen.getByRole('button', { name: /^project/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /目标 current/ }).getAttribute('aria-current')).toBe('true');
    expect(screen.getByText('当前任务不在此筛选中')).toBeTruthy();
  });
  it('手动折叠所在项目后保持当前任务可见，其他任务仍被收起', async () => {
    const user = userEvent.setup();
    render(<SessionList {...baseProps} open sessions={[make('a', 'idle'), make('b', 'idle')]} activeSessionId="a"/>);
    await user.click(screen.getByRole('button', { name: /^project/ }));
    expect(screen.getByRole('button', { name: /^project/ }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByRole('button', { name: /目标 a/ }).getAttribute('aria-current')).toBe('true');
    expect(screen.queryByRole('button', { name: /目标 b/ })).toBeNull();
  });
  it('一级导航和管理入口常驻，折叠轨道保留完整可及名与展开入口', async () => {
    const onPrimaryNavChange = vi.fn(); const onToggleCollapsed = vi.fn();
    render(<SessionList {...baseProps} open collapsed primaryNav="home" onPrimaryNavChange={onPrimaryNavChange} onToggleCollapsed={onToggleCollapsed}/>);
    expect(screen.getByRole('button', { name: /^总览/ }).getAttribute('aria-current')).toBe('page');
    await userEvent.click(screen.getByRole('button', { name: /^任务/ }));
    expect(onPrimaryNavChange).toHaveBeenCalledWith('tasks');
    await userEvent.click(screen.getByRole('button', { name: /^待办/ }));
    expect(onPrimaryNavChange).toHaveBeenCalledWith('inbox');
    await userEvent.click(screen.getByRole('button', { name: /^自动化/ }));
    expect(onPrimaryNavChange).toHaveBeenCalledWith('automation');
    expect(screen.getAllByRole('button', { name: /^自动化/ })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /^定时任务/ })).toBeNull();
    expect(screen.getByRole('button', { name: /^Agent 与设置/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^机器人与群聊/ })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '展开侧栏' }));
    expect(onToggleCollapsed).toHaveBeenCalledOnce();
  });
});


it('有一级自动化导航时实验策略独立标明，不恢复重复定时入口', () => {
  writeExperimental(true);
  const { container } = render(<SessionList {...baseProps} open primaryNav="automation" onPrimaryNavChange={() => {}}/>);
  const experimental = screen.getByRole('navigation', { name: '实验功能' });
  expect(experimental.textContent).toContain('策略草稿 · 尚未接入运行时');
  expect(experimental.textContent).toContain('群与权限');
  expect(screen.queryByRole('button', { name: /^定时任务/ })).toBeNull();
  expect(screen.getByRole('button', { name: /^自动化/ }).getAttribute('aria-current')).toBe('page');
  for (const nav of container.querySelectorAll('nav')) expect(nav.querySelectorAll('button').length).toBeGreaterThan(0);
});

describe('SessionList 上下文占用徽标', () => {
  const session = (id: string): Session => ({ id, agentId: 'codex', state: 'idle', cwd: '/repo/solo', runId: `run-${id}`, createdAt: '', updatedAt: '' });
  const summary = (id: string, used?: number): RunSummary => ({ sessionId: id, taskId: `task-${id}`, prompt: `任务 ${id}`, status: 'idle', queuedCount: 0, updatedAt: '', ...(used === undefined ? {} : { context: { used, size: 1000, observedAt: '2026-11-05T00:00:00.000Z' } }) });

  it('只有占用达到 80% 的会话行带徽标', () => {
    render(<SessionList {...baseProps} open sessions={[session('hot'), session('cool'), session('none')]} summaries={{ hot: summary('hot', 900), cool: summary('cool', 100), none: summary('none') }}/>);
    const badges = screen.getAllByTestId('context-badge');
    expect(badges).toHaveLength(1);
    expect(badges[0]!.closest('button')!.getAttribute('title')).toContain('任务 hot');
    expect(badges[0]!.textContent).toContain('上下文已用 90%');
  });
});

describe('SessionList 导航分层与进行中实时任务', () => {
  const session = (id: string, state: string): Session => ({
    id,
    name: `任务 ${id}`,
    agentId: 'codex',
    state,
    cwd: '/repo/active',
    runId: `run-${id}`,
    createdAt: '2026-11-08T00:00:00Z',
    updatedAt: '2026-11-08T00:01:00Z'
  });

  it('一级导航只保留总览、任务、待办、自动化四个工作入口', () => {
    const onPrimaryNavChange = vi.fn();
    render(<SessionList {...baseProps} open primaryNav="home" onPrimaryNavChange={onPrimaryNavChange}/>);
    const workNav = screen.getByRole('navigation', { name: '工作' });
    const buttons = within(workNav).getAllByRole('button');
    expect(buttons.map(button => button.querySelector('span:not(.sr-only)')?.textContent)).toEqual(['总览', '任务', '待办', '自动化']);
  });

  it('有正在执行或需要决定的任务时，侧栏展示「进行中」实时任务列表并可点击', async () => {
    const onSelect = vi.fn();
    const live = [
      session('live-1', 'thinking'),
      session('live-2', 'waiting_for_permission'),
      session('idle-1', 'idle')
    ];
    const { rerender } = render(<SessionList {...baseProps} open sessions={live} onSelect={onSelect} onPrimaryNavChange={() => {}}/>);

    const liveSection = screen.getByRole('region', { name: '进行中任务' });
    expect(within(liveSection).getByText('进行中')).toBeTruthy();
    expect(within(liveSection).getByText('2')).toBeTruthy();

    const liveButtons = within(liveSection).getAllByRole('button', { name: /任务 live-/ });
    expect(liveButtons).toHaveLength(2);
    expect(within(liveSection).getAllByRole('button', { name: '会话操作' })).toHaveLength(2);
    for (const id of ['live-1', 'live-2']) expect(screen.getAllByRole('button', { name: new RegExp(`任务 ${id}`) })).toHaveLength(1);
    const project = screen.getByRole('button', { name: /^active/ }).closest('section')!;
    expect(within(project).getByRole('button', { name: /任务 idle-1/ })).toBeTruthy();
    expect(within(project).queryByRole('button', { name: /任务 live-/ })).toBeNull();
    // 需要决定的 live-2 排在正在推进的 live-1 前面
    await userEvent.click(liveButtons[0]!);
    expect(onSelect).toHaveBeenCalledWith('live-2');

    rerender(<SessionList {...baseProps} open sessions={live.map(item => item.id === 'live-1' ? { ...item, state: 'idle' } : item)} onSelect={onSelect} onPrimaryNavChange={() => {}}/>);
    expect(within(screen.getByRole('region', { name: '进行中任务' })).queryByRole('button', { name: /任务 live-1/ })).toBeNull();
    expect(within(project).getByRole('button', { name: /任务 live-1/ })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /任务 live-1/ })).toHaveLength(1);
  });
});
