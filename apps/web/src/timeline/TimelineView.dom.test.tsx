import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { api, type HistoryTurnPlace, type HistoryTurnSummary, type Task } from '../api';
import { BACKGROUND_FOLLOWUP } from '@dutydeck/shared';
import { buildTimeline, buildTimelineSections, timelineAnswerState, type TimelineEvent, type TimelineSection } from './timeline';
import { TimelineView } from './TimelineView';
import { ShareContext } from './ShareTurn';
import { getTimelineReadingState } from './timeline-reading-state';
import * as shareView from './share-view';

const event: TimelineEvent = { id: 'e1', sequence: 1, type: 'text', timestamp: '', data: { role: 'assistant', text: '当前结果' } };
const sections: TimelineSection[] = [{ kind: 'event', event, final: true }];

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('keeps the earlier share rows aligned without remeasuring historical dates on live turns', () => {
  const sessionId = 'share-history-live';
  getTimelineReadingState(sessionId, false).disclosures.set('share-earlier', true);
  const today = new Date().toISOString();
  const lastYear = `${new Date().getFullYear() - 1}-06-01T00:00:00.000Z`;
  const historyTurns: HistoryTurnSummary[] = Array.from({ length: 500 }, (_, index) => ({
    id: `history-${index}`, firstSequence: index + 1, lastSequence: index + 1, timestamp: index === 1 ? lastYear : today, status: 'completed',
    prompt: { text: `prompt ${index}`, truncated: false }, output: { text: '', truncated: false }, toolCount: 0, artifactReferences: []
  }));
  const momentWidth = vi.spyOn(shareView, 'turnMomentWidth');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const latest: TimelineEvent = { id: 'live-501', sequence: 501, type: 'text', timestamp: new Date().toISOString(), data: { role: 'user', text: 'First live turn' } };
  const next: TimelineEvent = { ...latest, id: 'live-502', sequence: 502, data: { role: 'user', text: 'Second live turn' } };
  const page = (timeline: TimelineEvent[]) => <QueryClientProvider client={client}>
    <ShareContext.Provider value={{ sessionId, title: 'Long share', modelLabel: 'Agent', status: { label: '执行中', tone: 'live' }, running: true, copied: false, copyConclusion() {} }}>
      <TimelineView activeSessionId={sessionId} variant="share" historyTurns={historyTurns}
        eventsLoading={false} timeline={timeline} timelineSections={buildTimelineSections(timeline)}
        awaitingAnswer={false} hasOngoingActivity={false} latestUserIndex={-1} activeOutputLabel="Agent"/>
    </ShareContext.Provider>
  </QueryClientProvider>;
  const view = render(page([latest]));
  const header = screen.getByRole('button', { name: /更早 500 轮/ });
  expect(header.getAttribute('aria-expanded')).toBe('true');
  expect(view.container.querySelector('[data-timeline-event="history-0"] .share-earlier-time')?.getAttribute('data-width')).toBe('year');
  expect(momentWidth.mock.calls).toEqual([[today], [lastYear]]);

  momentWidth.mockClear();
  view.rerender(page([latest, next]));
  expect(screen.getByRole('button', { name: /更早 501 轮/ })).toBe(header);
  expect(view.container.querySelector('[data-timeline-event="history-0"] .share-earlier-time')?.getAttribute('data-width')).toBe('year');
  expect(momentWidth).not.toHaveBeenCalled();

  const calendar = new Intl.DateTimeFormat().resolvedOptions();
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ ...calendar, timeZone: calendar.timeZone === 'UTC' ? 'Etc/GMT-1' : 'UTC' });
  view.rerender(page([latest, next]));
  expect(momentWidth.mock.calls).toEqual([[today], [lastYear]]);
});

it('updates the recent time in the collapsed share heading after a same-day time zone change', () => {
  const sessionId = 'share-collapsed-time-zone';
  const timestamp = '2026-12-30T17:00:00.000Z';
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-30T18:00:00.000Z'));
  const offset = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(0);
  const hours = vi.spyOn(Date.prototype, 'getHours').mockReturnValue(17);
  vi.spyOn(Date.prototype, 'getMinutes').mockReturnValue(0);
  const timeZone = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions');
  const historyTurns: HistoryTurnSummary[] = [1, 2].map(sequence => ({
    id: `summary-${sequence}`, firstSequence: sequence, lastSequence: sequence, timestamp, status: 'completed',
    prompt: { text: `Prompt ${sequence}`, truncated: false }, output: { text: '', truncated: false }, toolCount: 0, artifactReferences: []
  }));
  const live: TimelineEvent = { id: 'live-prompt', sequence: 3, type: 'text', timestamp, data: { role: 'user', text: 'Live prompt' } };
  const context = { sessionId, title: 'Share', modelLabel: 'Agent', status: { label: '执行中', tone: 'live' as const }, running: false, copied: false, copyConclusion() {} };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = (timeline: TimelineEvent[]) => <QueryClientProvider client={client}>
    <ShareContext.Provider value={context}>
      <TimelineView activeSessionId={sessionId} variant="share" historyTurns={historyTurns}
        eventsLoading={false} timeline={timeline} timelineSections={buildTimelineSections(timeline)}
        awaitingAnswer={false} hasOngoingActivity={false} latestUserIndex={0} activeOutputLabel="Agent"/>
    </ShareContext.Provider>
  </QueryClientProvider>;
  const view = render(page([live]));
  const header = screen.getByRole('button', { name: /更早 2 轮 · 最近 .*17:00/ });
  expect(header.getAttribute('aria-expanded')).toBe('false');

  offset.mockReturnValue(-60);
  hours.mockReturnValue(18);
  view.rerender(page([live, { ...event, sequence: 4, timestamp }]));
  expect(screen.getByRole('button', { name: /更早 2 轮 · 最近 .*18:00/ })).toBe(header);
  expect(header.getAttribute('aria-expanded')).toBe('false');
  expect(timeZone).not.toHaveBeenCalled();
});

it('only renders the newly visible older share turn when scrolling by one row', () => {
  const sessionId = 'share-overlapping-viewport';
  const rowHeight = 56;
  const state = getTimelineReadingState(sessionId, false);
  state.disclosures.set('share-earlier', true);
  const timestamp = '2025-06-01T00:00:00Z';
  const tasks: Task[] = Array.from({ length: 120 }, (_, index) => ({
    id: `task-${index}`, sessionId, prompt: `Prompt ${index}`, status: 'completed', createdAt: timestamp, updatedAt: timestamp
  }));
  const historyTurns: HistoryTurnSummary[] = tasks.map((task, index) => {
    const id = `turn-${index}`;
    state.heights.set(id, rowHeight);
    return { id, taskId: task.id, firstSequence: index + 1, lastSequence: index + 1, timestamp, status: 'completed',
      prompt: { text: task.prompt, truncated: false }, output: { text: '', truncated: false }, toolCount: 0, artifactReferences: [] };
  });
  const findTask = vi.spyOn(tasks, 'find');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={client}>
    <ShareContext.Provider value={{ sessionId, tasks, title: 'Long share', modelLabel: 'Agent', status: { label: '已完成', tone: 'done' }, running: false, copied: false, copyConclusion() {} }}>
      <TimelineView activeSessionId={sessionId} variant="share" historyTurns={historyTurns}
        eventsLoading={false} timeline={[]} timelineSections={[]}
        awaitingAnswer={false} hasOngoingActivity={false} latestUserIndex={-1} activeOutputLabel="Agent"/>
    </ShareContext.Provider>
  </QueryClientProvider>);
  const scroll = view.container.querySelector<HTMLElement>('[data-timeline-scroll]')!;
  const start = view.container.querySelector<HTMLElement>('.share-main > div[aria-hidden="true"]')!;
  vi.spyOn(start, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, -scroll.scrollTop, 0, 0));
  Object.defineProperties(scroll, { scrollHeight: { value: historyTurns.length * rowHeight }, clientHeight: { value: 960 } });
  const mounted = () => [...view.container.querySelectorAll<HTMLElement>('[data-timeline-turn]')].map(turn => turn.dataset.timelineTurn);
  scroll.scrollTop = 65 * rowHeight;
  fireEvent.scroll(scroll);
  const before = mounted();
  findTask.mockClear();

  scroll.scrollTop = 66 * rowHeight;
  fireEvent.scroll(scroll);
  expect(mounted().slice(0, -1)).toEqual(before.slice(1));
  expect(mounted().at(-1)).not.toBe(before.at(-1));
  expect(findTask).toHaveBeenCalledTimes(1);
});

describe('TimelineView complete history', () => {
  it('renders history without a manual pagination button', () => {
    render(<TimelineView activeSessionId="s1" eventsLoading={false} onResolvePermission={() => {}} timeline={[event]} timelineSections={sections} awaitingAnswer={false} hasOngoingActivity={false} latestUserIndex={-1} activeOutputLabel="Codex"/>);
    expect(screen.getByText('当前结果')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '加载更早记录' })).toBeNull();
  });
  it('places goal progress after the latest events and before platform verification', () => {
    render(<TimelineView activeSessionId="s1" eventsLoading={false} onResolvePermission={() => {}} timeline={[event]} timelineSections={sections} awaitingAnswer={false} hasOngoingActivity={false} latestUserIndex={-1} activeOutputLabel="Codex" renderProgress={() => <p>目标进度占位</p>} footer={<p>平台验证占位</p>}/>);
    const progress = screen.getByText('目标进度占位');
    expect(screen.getByText('当前结果').compareDocumentPosition(progress) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(progress.compareDocumentPosition(screen.getByText('平台验证占位')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('follows asynchronously resized goals only while the user follows the latest content', () => {
    let resize!: () => void;
    vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { resize = callback; } observe() {} disconnect() {} });
    const view = render(<TimelineView activeSessionId="s1" eventsLoading={false} onResolvePermission={() => {}} timeline={[event]} timelineSections={sections} awaitingAnswer={false} hasOngoingActivity={false} latestUserIndex={-1} activeOutputLabel="Codex" renderProgress={() => <p>目标进度占位</p>}/>);
    const container = view.container.querySelector('.overflow-y-auto') as HTMLElement;
    Object.defineProperties(container, { scrollHeight: { configurable: true, value: 1000 }, clientHeight: { value: 300 } });
    act(() => resize());
    expect(container.scrollTop).toBe(1000);
    container.scrollTop = 100;
    fireEvent.scroll(container);
    act(() => resize());
    expect(container.scrollTop).toBe(100);
    expect(screen.getByRole('button', { name: '回到最新消息' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '回到最新消息' }));
    Object.defineProperty(container, 'scrollHeight', { value: 1500 });
    act(() => resize());
    expect(container.scrollTop).toBe(1500);
  });

  it('keeps following when content grows before the automatic scroll event, but stops on a real scroll', () => {
    const sessionId = 'late-scroll-event';
    const page = () => <TimelineView activeSessionId={sessionId} eventsLoading={false} timeline={[event]} timelineSections={[...sections]}
      awaitingAnswer={false} hasOngoingActivity={false} latestUserIndex={-1} activeOutputLabel="Codex"/>;
    const view = render(page());
    const container = view.container.querySelector<HTMLElement>('[data-timeline-scroll]')!;
    let height = 1200, top = 0;
    Object.defineProperties(container, {
      clientHeight: { value: 500 }, scrollHeight: { get: () => height },
      scrollTop: { get: () => top, set: (value: number) => { top = Math.min(value, height - 500); } }
    });

    view.rerender(page());
    expect(top).toBe(700);
    height += 100;
    fireEvent.scroll(container);
    expect(getTimelineReadingState(sessionId).following).toBe(true);
    view.rerender(page());
    expect(top).toBe(800);

    container.scrollTop -= 320;
    fireEvent.scroll(container);
    height += 100;
    view.rerender(page());
    expect(top).toBe(480);
    expect(getTimelineReadingState(sessionId).following).toBe(false);
    expect(screen.getByRole('button', { name: '回到最新消息' })).toBeTruthy();
  });

  it('does not render twice for a live update inside an unchanged viewport', () => {
    const renderProgress = vi.fn(() => null);
    const props = { activeSessionId: 'unchanged-viewport', eventsLoading: false, awaitingAnswer: false, hasOngoingActivity: false, latestUserIndex: -1, activeOutputLabel: 'Codex', renderProgress };
    const view = render(<TimelineView {...props} timeline={[event]} timelineSections={sections}/>);
    const container = view.container.querySelector('[data-timeline-scroll]') as HTMLElement;
    Object.defineProperties(container, { scrollHeight: { value: 1200 }, clientHeight: { value: 500 } });
    container.scrollTop = 1200;
    fireEvent.scroll(container);
    renderProgress.mockClear();

    const updated: TimelineEvent = { ...event, sequence: 2, data: { text: '流式更新' } };
    view.rerender(<TimelineView {...props} timeline={[updated]} timelineSections={[{ kind: 'event', event: updated, final: true }]}/>);
    expect(screen.getByText('流式更新')).toBeTruthy();
    expect(container.scrollTop).toBe(1200);
    expect(renderProgress).toHaveBeenCalledTimes(1);
  });

  it('follows sibling-driven viewport resizes only while visible and following', () => {
    const observers: Array<{ callback: () => void; active: boolean; observed?: Element }> = [];
    vi.stubGlobal('ResizeObserver', class {
      private readonly registration: { callback: () => void; active: boolean; observed?: Element };
      constructor(callback: () => void) { this.registration = { callback, active: true }; observers.push(this.registration); }
      observe(element: Element) { this.registration.observed = element; }
      disconnect() { this.registration.active = false; }
    });
    const props = { activeSessionId: 's1', eventsLoading: false, timeline: [event], timelineSections: sections, awaitingAnswer: false, hasOngoingActivity: false, latestUserIndex: -1, activeOutputLabel: 'Codex' };
    const view = render(<TimelineView {...props}/>);
    const container = view.container.querySelector('[data-timeline-scroll]') as HTMLElement;
    Object.defineProperties(container, { scrollHeight: { configurable: true, value: 1200 }, clientHeight: { configurable: true, value: 500 } });
    container.scrollTop = 700;
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 400 });
    act(() => { for (const observer of observers) if (observer.active) observer.callback(); });
    expect(container.scrollTop).toBe(1200);

    container.scrollTop = 100;
    fireEvent.scroll(container);
    act(() => { for (const observer of observers) if (observer.active) observer.callback(); });
    expect(container.scrollTop).toBe(100);

    fireEvent.click(screen.getByRole('button', { name: '回到最新消息' }));
    container.scrollTop = 100;
    view.rerender(<TimelineView {...props} visible={false}/>);
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 250 });
    act(() => { for (const observer of observers) if (observer.active) observer.callback(); });
    expect(container.scrollTop).toBe(100);
    expect(observers.filter(observer => observer.observed === container).every(observer => !observer.active)).toBe(true);
  });

});

it('bounds rendered turns, restores disclosures after scrolling, and resets a changed session', async () => {
  const history: TimelineEvent[] = Array.from({ length: 100 }, (_, index) => ({ id: `user-${index}`, sequence: index + 1, type: 'text', timestamp: '', data: { role: 'user', text: `prompt ${index}` } }));
  const allSections: TimelineSection[] = history.flatMap((event, index): TimelineSection[] => [
    { kind: 'event', event, final: false },
    { kind: 'activity', id: `activity-${index}`, groups: [{ id: `group-${index}`, label: `phase ${index}`, events: [], startedAt: '' }], hasAnswer: true, taskStatus: 'completed', isLatestTurn: index === 99, startedAt: '' }
  ]);
  const props = { eventsLoading: false, timeline: history, timelineSections: allSections, awaitingAnswer: false, hasOngoingActivity: false, latestUserIndex: 99, activeOutputLabel: 'Codex' };
  const view = render(<TimelineView key="s1" activeSessionId="s1" {...props}/>);
  const container = view.container.querySelector('[data-timeline-scroll]') as HTMLElement;
  Object.defineProperties(container, { scrollHeight: { configurable: true, value: 18000 }, clientHeight: { value: 600 } });
  // Even a reduced-motion transition delays the spacer height until the next frame.
  const spacers = container.querySelectorAll<HTMLElement>(':scope > div > div[aria-hidden="true"]');
  expect([...spacers].map(spacer => spacer.style.transitionProperty)).toEqual(['none', 'none']);
  container.scrollTop = 0; fireEvent.scroll(container);
  expect(screen.getByText('prompt 0')).toBeTruthy();
  expect(view.container.querySelectorAll('[data-timeline-turn]').length).toBeLessThan(20);
  const details = view.container.querySelector('details')!;
  details.open = true; fireEvent(details, new Event('toggle'));
  expect(screen.getByText('phase 0')).toBeTruthy();
  container.scrollTop = 9000; fireEvent.scroll(container);
  expect(screen.queryByText('phase 0')).toBeNull();
  container.scrollTop = 0; fireEvent.scroll(container);
  expect(screen.getByText('phase 0')).toBeTruthy();
  Object.defineProperty(container, 'scrollHeight', { value: 23000 });
  container.scrollTop = 21000; fireEvent.scroll(container);
  expect(view.container.querySelectorAll('[data-timeline-turn]').length).toBeLessThan(20);
  view.rerender(<TimelineView key="s2" activeSessionId="s2" {...props}/>);
  expect(screen.getByText('prompt 99')).toBeTruthy();
  expect(screen.queryByText('phase 0')).toBeNull();
});

it('keeps an expanded single-turn tool mounted when an older fragment is prepended', async () => {
  const tool = (sequence: number): TimelineEvent => ({ id: `tool-${sequence}`, sequence, type: 'tool_result', timestamp: '', data: { id: `tool-${sequence}`, name: `tool ${sequence}`, status: 'completed', output: `output ${sequence}` } });
  const tail = [tool(201), tool(202)];
  const activity = (events: TimelineEvent[]): TimelineSection => ({ kind: 'activity', id: `activity-${events[0]!.id}`, groups: [{ id: `group-${events[0]!.id}`, label: 'tools', events, startedAt: '' }], hasAnswer: true, taskStatus: 'completed', isLatestTurn: true, startedAt: '' });
  const props = { activeSessionId: 'single', eventsLoading: false, awaitingAnswer: false, hasOngoingActivity: false, latestUserIndex: -1, activeOutputLabel: 'Codex' };
  const view = render(<TimelineView {...props} timeline={tail} timelineSections={[activity(tail)]}/>);
  const details = view.container.querySelector('details')!;
  details.open = true; fireEvent(details, new Event('toggle'));
  fireEvent.click(screen.getByText('tools'));
  const firstTool = view.container.querySelector('[data-timeline-event="tool-201"]')!;
  fireEvent.click(firstTool.querySelector('button')!);
  expect(screen.getByText(/output 201/)).toBeTruthy();
  const expanded = view.container.querySelector('[data-timeline-event="tool-201"]');
  const full = [tool(199), tool(200), ...tail];
  view.rerender(<TimelineView {...props} timeline={full} timelineSections={[activity(full)]}/>);
  expect(view.container.querySelector('details')?.open).toBe(true);
  expect(view.container.querySelector('[data-timeline-event="tool-201"]')).toBe(expanded);
  expect(screen.getByText(/output 201/)).toBeTruthy();
});

it('shows progress and retries failed background history only on explicit retry', () => {
  const loadOlder = vi.fn(async () => {});
  const view = render(<TimelineView activeSessionId="empty-tail" eventsLoading={false} timeline={[]} timelineSections={[]} awaitingAnswer={false} hasOngoingActivity={false} latestUserIndex={-1} activeOutputLabel="Codex" hasOlder loadedEventCount={200} olderError="offline" loadOlder={loadOlder}/>);
  expect(screen.getByText('已加载 200 条，历史加载中断')).toBeTruthy();
  fireEvent.wheel(view.container.querySelector('[data-timeline-scroll]')!, { deltaY: -100 });
  expect(loadOlder).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '重试加载历史' }));
  expect(loadOlder).toHaveBeenCalledTimes(1);
});


it('keeps the running turn in progress when a background-task result arrives mid-turn', () => {
  const timeline = buildTimeline([
    { id: 'u', sequence: 1, type: 'text', timestamp: '', data: { role: 'user', text: '检查一下' } },
    { id: 't', sequence: 2, type: 'tool_call', timestamp: '', data: { id: 't1', name: 'Bash', status: 'running' } },
    { id: 'f', sequence: 3, type: 'text', timestamp: '', data: { text: '后台任务结果', origin: BACKGROUND_FOLLOWUP } }
  ]);
  const timelineSections = buildTimelineSections(timeline, [{ id: 'task-1', sessionId: 's1', prompt: '检查一下', status: 'running', createdAt: '', updatedAt: '' }]);
  const answerState = timelineAnswerState(timeline, timelineSections, true);
  expect(answerState.awaitingAnswer).toBe(true);
  render(<TimelineView activeSessionId="mid-turn" eventsLoading={false} timeline={timeline} timelineSections={timelineSections} {...answerState} activeOutputLabel="Claude"/>);
  expect(screen.getByRole('article', { name: '后台任务结果' })).toBeTruthy();
  expect(screen.getByLabelText('Claude 执行过程').textContent).toContain('执行中');
});

it('updates an existing turn and a new live turn without mutating retained sections', () => {
  const user: TimelineEvent = { id: 'user', sequence: 1, type: 'text', timestamp: '', data: { role: 'user', text: 'prompt' } };
  const answer: TimelineEvent = { id: 'answer', sequence: 2, type: 'text', timestamp: '', data: { role: 'assistant', text: 'first answer' } };
  const userSection: TimelineSection = { kind: 'event', event: user, final: false };
  const firstSections: TimelineSection[] = [userSection, { kind: 'event', event: answer, final: true }];
  Object.freeze(firstSections);
  const props = { activeSessionId: 'live', eventsLoading: false, awaitingAnswer: false, hasOngoingActivity: false, latestUserIndex: 0, activeOutputLabel: 'Codex' };
  const view = render(<TimelineView {...props} timeline={[user, answer]} timelineSections={firstSections}/>);
  const changedAnswer = { ...answer, data: { ...answer.data, text: 'updated answer' } };
  const updatedSections: TimelineSection[] = [userSection, { kind: 'event', event: changedAnswer, final: true }];
  view.rerender(<TimelineView {...props} timeline={[user, changedAnswer]} timelineSections={updatedSections}/>);
  expect(screen.getByText('updated answer')).toBeTruthy();
  expect(screen.queryByText('first answer')).toBeNull();
  expect(firstSections[1]).toMatchObject({ event: { data: { text: 'first answer' } } });
  const nextUser = { ...user, id: 'next-user', sequence: 3, data: { role: 'user', text: 'next prompt' } };
  view.rerender(<TimelineView {...props} timeline={[user, changedAnswer, nextUser]} timelineSections={[...updatedSections, { kind: 'event', event: nextUser, final: false }]}/>);
  expect(screen.getByText('updated answer')).toBeTruthy();
  expect(screen.getByText('next prompt')).toBeTruthy();
});

it('lays out every completed turn from its place, reads earlier summaries by page and lists turns only while jumping', async () => {
  const momentWidth = vi.spyOn(shareView, 'turnMomentWidth');
  const summary = (turn: number): HistoryTurnSummary => ({ id: `p${turn}`, taskId: 't', firstSequence: 2 * turn - 1, lastSequence: 2 * turn, timestamp: '', status: 'completed',
    prompt: { text: `prompt ${turn}`, truncated: false }, output: { text: `answer ${turn}`, truncated: false }, toolCount: 0, artifactReferences: [] });
  const places: HistoryTurnPlace[] = Array.from({ length: 120 }, (_, index) => [`p${index + 1}`, 2 * index + 1, 2 * index + 2, 't', `prompt ${index + 1}`]);
  const pages = vi.spyOn(api, 'sessionHistoryTurns').mockImplementation(async (_id, from, through) => ({ turns: places.map((_, index) => summary(index + 1)).filter(turn => turn.firstSequence >= from && turn.lastSequence <= through) }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><TimelineView activeSessionId="long" historyPlaces={places} historyTurns={places.slice(-50).map((_, index) => summary(71 + index))}
    eventsLoading={false} timeline={[]} timelineSections={[]} awaitingAnswer={false} hasOngoingActivity={false} latestUserIndex={-1} activeOutputLabel="Codex" loadedEventCount={0} hasOlder={false}/></QueryClientProvider>);
  // The newest turns arrive summarized with the outline; nothing earlier is read up front.
  expect(view.container.querySelector('[data-history-summary="p120"]')).toBeTruthy();
  expect(screen.getByText('已加载 120 轮摘要、0 条原始记录')).toBeTruthy();
  expect(pages).not.toHaveBeenCalled();
  expect(momentWidth).not.toHaveBeenCalled();
  const container = view.container.querySelector('[data-timeline-scroll]') as HTMLElement;
  Object.defineProperties(container, { scrollHeight: { configurable: true, value: 120 * 180 }, clientHeight: { value: 600 } });
  container.scrollTop = 0; fireEvent.scroll(container);
  // An earlier turn shows its prompt at once and reads its page of summaries, once for all its rows.
  expect(view.container.querySelector('[data-history-pending="p1"]')?.textContent).toContain('prompt 1');
  expect(await screen.findByText('answer 1')).toBeTruthy();
  expect(pages).toHaveBeenCalledTimes(1);
  expect(pages).toHaveBeenCalledWith('long', 1, 100, expect.any(AbortSignal));
  // Tens of thousands of idle options would be re-laid out on every live event: they exist only while the picker is in use.
  const picker = screen.getByRole('combobox', { name: '跳到轮次' });
  expect(picker.querySelectorAll('option')).toHaveLength(1);
  fireEvent.focus(picker);
  expect(picker.querySelectorAll('option')).toHaveLength(121);
  expect(screen.getByRole('option', { name: '第 60 轮 · prompt 60' })).toBeTruthy();
  fireEvent.change(picker, { target: { value: 'p60' } });
  expect(container.scrollTop).toBe(59 * 180);
  expect(await screen.findByText('answer 60')).toBeTruthy();
  expect(pages).toHaveBeenLastCalledWith('long', 101, 200, expect.any(AbortSignal));
  fireEvent.blur(picker);
  expect(picker.querySelectorAll('option')).toHaveLength(1);
});

it('reuses completed-turn heights during live updates and still positions jumps after a history row resizes', () => {
  const sessionId = 'history-prefix';
  const historyTurns: HistoryTurnSummary[] = Array.from({ length: 80 }, (_, index) => ({
    id: `history-${index}`, firstSequence: index + 1, lastSequence: index + 1, timestamp: '', status: 'completed',
    prompt: { text: `prompt ${index}`, truncated: false }, output: { text: '', truncated: false }, toolCount: 0, artifactReferences: []
  }));
  const observers = new Map<Element, () => void>();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private update: () => void) {}
    observe(element: Element) { observers.set(element, this.update); }
    disconnect() { for (const [element, update] of observers) if (update === this.update) observers.delete(element); }
  });
  const historyRect = new DOMRect(0, 0, 500, 220);
  const liveRect = new DOMRect(0, 0, 500, 240);
  const originalRect = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.dataset.timelineTurn === 'history-0') return historyRect;
    if (this.dataset.timelineTurn === 'live-tail') return liveRect;
    return originalRect.call(this);
  });
  const props = { activeSessionId: sessionId, historyTurns, eventsLoading: false, awaitingAnswer: false, hasOngoingActivity: false, latestUserIndex: -1, activeOutputLabel: 'Codex' };
  const client = new QueryClient();
  const live = { ...event, id: 'live-tail', sequence: 81 };
  const viewFor = (current: TimelineEvent) => <QueryClientProvider client={client}><TimelineView {...props}
    timeline={[current]} timelineSections={[{ kind: 'event', event: current, final: true }]}/></QueryClientProvider>;
  const view = render(viewFor(live));
  const container = view.container.querySelector<HTMLElement>('[data-timeline-scroll]')!;
  Object.defineProperties(container, { scrollHeight: { value: 15_000 }, clientHeight: { value: 600 } });
  const heights = getTimelineReadingState(sessionId).heights;
  const readHeight = vi.spyOn(heights, 'get');

  view.rerender(viewFor({ ...live, sequence: 82, data: { ...live.data, text: 'live result updated' } }));
  liveRect.height = 280;
  act(() => observers.get(view.container.querySelector('[data-timeline-turn="live-tail"]')!)!());
  expect(screen.getByText('live result updated')).toBeTruthy();
  expect(heights.get('live-tail')).toBe(280);
  expect(readHeight.mock.calls.filter(([id]) => id.startsWith('history-'))).toHaveLength(0);

  const picker = screen.getByRole('combobox', { name: '跳到轮次' });
  fireEvent.focus(picker);
  expect(screen.getByRole('option', { name: '第 81 轮 · 当前记录' })).toBeTruthy();
  fireEvent.change(picker, { target: { value: 'history-0' } });
  historyRect.height = 260;
  act(() => observers.get(view.container.querySelector('[data-timeline-turn="history-0"]')!)!());
  fireEvent.change(picker, { target: { value: 'history-1' } });
  expect(container.scrollTop).toBe(260);
});

it('普通回答按已有任务结束时间标注，执行中的轮次不显示结束时间', () => {
  const sentAt = '2026-10-20T08:00:00.000Z';
  const endedAt = '2026-10-20T08:01:00.000Z';
  const user: TimelineEvent = { id: 'prompt', sequence: 1, type: 'text', timestamp: sentAt, data: { role: 'user', taskId: 'started', text: '指令' } };
  const answer: TimelineEvent = { id: 'answer', sequence: 2, type: 'text', timestamp: sentAt, data: { role: 'assistant', text: '回答' } };
  const timeline = [user, answer];
  const task = { id: 'started', sessionId: 's1', prompt: '指令', status: 'running', createdAt: sentAt, updatedAt: sentAt };
  const props = { activeSessionId: 'end-time', eventsLoading: false, timeline, awaitingAnswer: false, hasOngoingActivity: false, latestUserIndex: 0, activeOutputLabel: 'Agent' };
  const view = render(<TimelineView {...props} timelineSections={buildTimelineSections(timeline, [task])}/>);
  expect(screen.queryByLabelText(/^本轮结束时间/)).toBeNull();
  view.rerender(<TimelineView {...props} timelineSections={buildTimelineSections(timeline, [{ ...task, status: 'completed', updatedAt: endedAt }])}/>);
  const end = screen.getByLabelText(/^本轮结束时间/);
  expect(end.getAttribute('datetime')).toBe(endedAt);
  expect(screen.getByText('回答').compareDocumentPosition(end) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
