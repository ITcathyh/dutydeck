import { api, type DockEvent, type HistoryOutline, type HistoryTurnSummary } from '../api';

export const EVENT_PAGE_SIZE = 200;
/** Completed turns summarized up front on the workbench, and per page when earlier turns scroll into view. */
export const HISTORY_TURN_PAGE_SIZE = 50;
/** Range reads return only once complete, so use the server's largest page (EVENT_WINDOW_MAX_LIMIT). */
export const HISTORY_RANGE_PAGE_SIZE = 1000;
export type EventWindow = {
  events: DockEvent[];
  outline?: HistoryOutline;
  highWaterMark?: number;
  hasOlder?: boolean;
  previousEvents?: DockEvent[];
  changes?: DockEvent[];
};

export function createEventWindow(events: DockEvent[], hasOlder = false): EventWindow {
  return { events: orderEvents(events, true), hasOlder };
}

function orderEvents(events: DockEvent[], copy = false): DockEvent[] {
  for (let index = 1; index < events.length; index++) {
    if (events[index - 1]!.sequence < events[index]!.sequence) continue;
    const bySequence = new Map<number, DockEvent>();
    for (const event of events) bySequence.set(event.sequence, event);
    return [...bySequence.values()].sort((left, right) => left.sequence - right.sequence);
  }
  return copy ? events.slice() : events;
}

export function eventIndexAtOrAfter(events: DockEvent[], sequence: number): number {
  let start = 0, end = events.length;
  while (start < end) {
    const middle = start + Math.floor((end - start) / 2);
    if (events[middle]!.sequence < sequence) start = middle + 1;
    else end = middle;
  }
  return start;
}

export function mergeLiveEvent(current: EventWindow | undefined, event: DockEvent): EventWindow {
  return mergeReconciledEvents(current, [event]);
}

/** One copy for an entire page/frame, preserving unchanged event references. */
export function mergeReconciledEvents(current: EventWindow | undefined, incoming: DockEvent[]): EventWindow {
  if (!current) return createEventWindow(incoming);
  // An outline refresh may already have removed a summarized prefix. Never
  // describe that snapshot with a delta from the preceding live frame.
  if (!incoming.length) return current.previousEvents ? { ...current, previousEvents: undefined, changes: undefined } : current;
  const page = orderEvents(incoming, true);
  const events = mergeOrderedEvents(current.events, page);
  return { ...current, events, previousEvents: current.events, changes: page };
}

function mergeOrderedEvents(current: DockEvent[], page: DockEvent[]): DockEvent[] {
  if (!page.length || page[0]!.sequence > (current.at(-1)?.sequence ?? -Infinity)) return current.concat(page);
  if (page.at(-1)!.sequence < (current[0]?.sequence ?? Infinity)) return page.concat(current);
  const events = current.slice();
  // Replayed sequences overwrite only the affected range. Insertions also shift the suffix.
  let read = eventIndexAtOrAfter(current, page[0]!.sequence);
  let write = read, index = 0;
  while (read < current.length && index < page.length) {
    const event = current[read]!;
    while (index < page.length && page[index]!.sequence < event.sequence) events[write++] = page[index++]!;
    events[write++] = page[index]?.sequence === event.sequence ? page[index++]! : event;
    read++;
  }
  if (write !== read) {
    while (read < current.length) events[write++] = current[read++]!;
  }
  while (index < page.length) events[write++] = page[index++]!;
  return events;
}

export const newestSequence = (window: EventWindow | undefined) => Math.max(window?.highWaterMark ?? 0, window?.events.at(-1)?.sequence ?? 0);

/**
 * Details are canonical, bounded requests; summaries never enter this event array.
 * Each page is every stored record after the cursor, so a short page ends the range. Holes
 * left by pruned raw terminal output are kept as holes; completeness is checked at the end.
 */
export async function loadHistoryRange(sessionId: string, after: number, through?: number, signal?: AbortSignal): Promise<DockEvent[]> {
  const events: DockEvent[] = [];
  let cursor = after;
  while (true) {
    signal?.throwIfAborted();
    const page = await api.events(sessionId, { after: cursor, ...(through !== undefined ? { before: through + 1 } : {}), limit: HISTORY_RANGE_PAGE_SIZE, direction: 'forward' }, signal);
    signal?.throwIfAborted();
    if (!page.length) break;
    for (const event of page) {
      if (!(event.sequence > cursor && (through === undefined || event.sequence <= through))) throw new Error('分页结果异常，请重试读取');
      events.push(event); cursor = event.sequence;
    }
    if (through !== undefined && cursor >= through) break;
    if (page.length < HISTORY_RANGE_PAGE_SIZE) break;
  }
  if (through !== undefined && cursor < through) throw new Error('记录尚未读取完整，请重试');
  return events;
}

/** A complete read vouches for its own range, pruned holes included; live events after it must continue without a hole. */
export function completeEventHistory(complete: DockEvent[] | undefined, live: DockEvent[]): DockEvent[] | undefined {
  if (!complete) return undefined;
  const through = complete.at(-1)?.sequence ?? 0;
  const history = orderEvents(complete);
  const page = orderEvents(live);
  const events = mergeOrderedEvents(history, page);
  const start = history === complete && page === live ? eventIndexAtOrAfter(events, through) : 0;
  for (let index = start; index < events.length; index++) {
    const sequence = events[index]!.sequence;
    if (sequence > through && sequence !== (events[index - 1]?.sequence ?? 0) + 1) {
      events.length = index;
      break;
    }
  }
  return events;
}

/**
 * Same result as completeEventHistory, but a live window that only grew past the merged tail
 * appends that contiguous tail instead of rebuilding the whole history. The returned window
 * carries previousEvents/changes so downstream projectors can stay incremental too.
 */
export function createCompleteHistoryProjector() {
  let complete: DockEvent[] | undefined;
  let live: DockEvent[] | undefined;
  let result: EventWindow | undefined;
  return (nextComplete: DockEvent[] | undefined, liveWindow: EventWindow | undefined): EventWindow | undefined => {
    const nextLive = liveWindow?.events ?? [];
    if (!nextComplete) { complete = live = result = undefined; return undefined; }
    if (result && nextComplete === complete && nextLive === live) return result;
    const tail = result?.events.at(-1)?.sequence ?? 0;
    const appendOnly = result && nextComplete === complete && liveWindow?.previousEvents === live
      && liveWindow?.changes?.length && liveWindow.changes.every(event => event.sequence > tail);
    complete = nextComplete; live = nextLive;
    if (!appendOnly) return result = { events: completeEventHistory(nextComplete, nextLive)! };
    let start = nextLive.length;
    while (start > 0 && nextLive[start - 1]!.sequence > tail) start--;
    const appended: DockEvent[] = [];
    for (let index = start, expected = tail + 1; index < nextLive.length && nextLive[index]!.sequence === expected; index++, expected++) appended.push(nextLive[index]!);
    if (!appended.length) return result;
    return result = { events: result!.events.concat(appended), previousEvents: result!.events, changes: appended };
  };
}

export const loadTurnHistory = (sessionId: string, turn: HistoryTurnSummary, signal?: AbortSignal) =>
  loadHistoryRange(sessionId, turn.firstSequence - 1, turn.lastSequence, signal);

export async function loadProjectedHistory(sessionId: string, outline: HistoryOutline, signal?: AbortSignal): Promise<EventWindow> {
  const events = await loadHistoryRange(sessionId, outline.liveAfter, undefined, signal);
  if ((events.at(-1)?.sequence ?? outline.liveAfter) < outline.highWaterMark) throw new Error('活动记录尚未追平历史水位，请重试');
  const resumed: DockEvent[] = outline.backgroundWork ? [outline.backgroundWork] : [];
  const window = mergeReconciledEvents(createEventWindow(resumed), events);
  return { ...window, outline, highWaterMark: Math.max(outline.highWaterMark, events.at(-1)?.sequence ?? 0) };
}
