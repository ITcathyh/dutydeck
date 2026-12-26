import { appendEventContent, isBackgroundFollowup, isChildDiagnostic, isTerminalTaskStatus, type DeferredQuestionStatus } from '@dutydeck/shared';
export { isChildDiagnostic };
import type { DockEvent, Task } from '../api';

export type TimelineEvent = DockEvent & { data: DockEvent['data'] & { role?: 'user' | 'assistant' } };
export type TimelineActivityGroup = { id: string; label: string; events: TimelineEvent[]; startedAt: string; completedAt?: string };
export type TimelineSection = (
  | { kind: 'event'; event: TimelineEvent; final: boolean }
  | { kind: 'activity'; id: string; groups: TimelineActivityGroup[]; hasAnswer: boolean; taskStatus: string; isLatestTurn: boolean; startedAt: string; completedAt?: string }
) & { turnEndedAt?: string; deferredQuestionStatus?: DeferredQuestionStatus };

export const startsTimelineTurn = (event: DockEvent) => event.type === 'text' && event.data.role === 'user' && !event.data.steering;

function turnTaskId(source: DockEvent[], user: DockEvent | undefined) {
  return user?.data.steering?.target?.taskId ?? user?.data.taskId
    ?? source.find(event => event.taskId || event.data.taskId)?.taskId ?? source.find(event => event.data.taskId)?.data.taskId;
}

const isActivity = (event: TimelineEvent) => event.type === 'thinking' || event.type === 'tool_call' || event.type === 'tool_result';
// 运行时留在会话里的提醒（state=notice）在时间线上显示，其余状态事件不显示。
const isInvisible = (event: DockEvent) => event.type === 'status' ? !isChildDiagnostic(event.data) && event.data?.state !== 'notice'
  : event.type === 'task' || event.type === 'completed' || event.type === 'raw_terminal';
const warningPrefix = /^warning:\s*/i;

function compactCommand(value: unknown) {
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim() || undefined;
  if (Array.isArray(value) && value.every(part => ['string', 'number', 'boolean'].includes(typeof part))) return value.map(String).join(' ').replace(/\s+/g, ' ').trim() || undefined;
}

export function toolCommand(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const record = input as Record<string, unknown>;
  return compactCommand(record.command) ?? compactCommand(record.cmd);
}

export function toolDisplayName(data: TimelineEvent['data']) {
  return toolCommand(data.input) ?? (typeof data.name === 'string' && data.name.trim() ? data.name.trim() : '工具调用');
}

export function toolDescription(data: TimelineEvent['data']) {
  const input = data.input && typeof data.input === 'object' && !Array.isArray(data.input) ? data.input as Record<string, unknown> : undefined;
  const value = input?.description ?? data.description;
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() || undefined : undefined;
}

function mergedToolName(previous: unknown, current: unknown) {
  const before = typeof previous === 'string' ? previous.trim() : '';
  const after = typeof current === 'string' ? current.trim() : '';
  const specificity = (name: string) => /^(?:tool(?: call)?)$/i.test(name) ? 0 : /^terminal$/i.test(name) ? 1 : name ? 2 : -1;
  if (!after || specificity(after) < specificity(before)) return before || after || '工具调用';
  return after;
}

function warningText(event: TimelineEvent) {
  if (event.type !== 'text' || event.data.role === 'user' || typeof event.data.text !== 'string') return;
  const text = event.data.text.trim();
  if (!warningPrefix.test(text)) return;
  return text.replace(warningPrefix, '').trim();
}

const skipsTaskPrompt = (task: Task) => task.status === 'queued' || (task.status === 'cancelled' && !task.deferredQuestionStatus);

function appendMissingTaskPrompts(source: DockEvent[], tasks: Task[], projection?: {
  oldest?: string;
  cachedPrompt(id: string): DockEvent | undefined;
}) {
  if (!tasks.length) return;
  const oldest = projection?.oldest;
  const eventTaskIds = new Set<string>();
  const legacyPrompts = new Map<string, number>();
  for (const event of source) {
    if (event.data?.role !== 'user') continue;
    const { taskId, text } = event.data;
    // The projector has historically matched explicit empty task IDs too.
    if (taskId || projection) eventTaskIds.add(taskId);
    if (!taskId) legacyPrompts.set(text, (legacyPrompts.get(text) ?? 0) + 1);
  }
  for (const task of tasks) {
    if (skipsTaskPrompt(task) || eventTaskIds.has(task.id) || (oldest && task.createdAt < oldest)) continue;
    const legacyCount = legacyPrompts.get(task.prompt) ?? 0;
    if (legacyCount > 0) { legacyPrompts.set(task.prompt, legacyCount - 1); continue; }
    const id = `task-event-${task.id}`;
    const old = projection?.cachedPrompt(id);
    source.push(old?.data.text === task.prompt ? old : { id, sequence: -1, type: 'text', timestamp: task.createdAt, data: { text: task.prompt, role: 'user', taskId: task.id } });
  }
}

export function buildTimeline(events: DockEvent[] = [], tasks: Task[] = []): TimelineEvent[] {
  const timeline: TimelineEvent[] = [];
  const toolIndexes = new Map<string, number>();
  const seenWarnings = new Set<string>();
  const source = [...events];
  appendMissingTaskPrompts(source, tasks);
  source.sort((left, right) => left.timestamp.localeCompare(right.timestamp) || left.sequence - right.sequence);
  appendTimeline(timeline, source, toolIndexes, seenWarnings);
  return timeline;
}

/** Copy on write keeps every previously returned event and section immutable. */
function appendTimeline(timeline: TimelineEvent[], source: DockEvent[], toolIndexes: Map<string, number>, seenWarnings: Set<string>) {
  // 增量追加排除了权限事件。只有从空时间线构建时才会写这个索引。
  let permissionIndexes: Map<unknown, number> | undefined;
  for (let event of source) {
    if (event.type === 'status' && isChildDiagnostic(event.data)) event = { ...event, type: 'tool_result' };
    if (isInvisible(event)) continue;
    const current = { ...event, data: { ...event.data } } as TimelineEvent;
    const warning = warningText(current);
    if (warning) {
      const fingerprint = warning.toLocaleLowerCase();
      if (seenWarnings.has(fingerprint)) continue;
      seenWarnings.add(fingerprint);
      current.type = 'warning';
      current.data = { ...current.data, text: warning, warningKind: /\bskills?\b/i.test(warning) ? 'skill' : 'agent' };
    }
    const previous = timeline.at(-1);
    const role = current.data.role ?? 'assistant';

    // 插话并入正在执行的那一轮：不切断这一轮里的工具调用，也不和前后的消息拼成一条。
    if (startsTimelineTurn(current)) toolIndexes.clear();

    // 后台任务结果是整块到达的独立回答（不是流式片段），中间的工具调用又被丢掉了：相邻的两条不拼成一条。
    if ((current.type === 'text' || current.type === 'thinking') && previous?.type === current.type && !isBackgroundFollowup(current) && (previous.data.role ?? 'assistant') === role && !current.data.steering && !previous.data.steering && current.taskId === previous.taskId && current.attemptId === previous.attemptId && current.data.origin === previous.data.origin) {
      timeline[timeline.length - 1] = { ...previous, data: { ...previous.data, text: `${previous.data.text ?? ''}${current.data.text ?? ''}`, ...((previous.data.parts || current.data.parts) ? { parts: appendEventContent(previous.data.parts ?? [{ type: 'text', text: previous.data.text ?? '' }], current.data.parts ?? [{ type: 'text', text: current.data.text ?? '' }]) } : {}) }, sequence: current.sequence, timestamp: current.timestamp };
      continue;
    }

    if (current.type === 'tool_call' || current.type === 'tool_result') {
      const toolId = typeof current.data.id === 'string' && current.data.id ? current.data.id : undefined;
      const existingIndex = toolId === undefined ? undefined : toolIndexes.get(toolId);
      if (existingIndex !== undefined) {
        const existing = timeline[existingIndex];
        const completed = current.data.status === 'completed' || current.data.status === 'failed';
        timeline[existingIndex] = { ...existing, type: current.type, data: {
          ...existing.data,
          ...current.data,
          name: mergedToolName(existing.data.name, current.data.name),
          input: current.data.input ?? existing.data.input,
          output: current.data.output ?? existing.data.output,
          startedAt: existing.data.startedAt ?? existing.timestamp,
          ...(completed ? { completedAt: current.timestamp } : {})
        }, sequence: current.sequence };
        continue;
      }
      current.data.startedAt = current.timestamp;
      if (current.data.status === 'completed' || current.data.status === 'failed') current.data.completedAt = current.timestamp;
      if (toolId) toolIndexes.set(toolId, timeline.length);
    }

    if (current.type === 'permission_request' && !Number.isNaN(current.data.id)) {
      permissionIndexes ??= new Map();
      const existing = permissionIndexes.get(current.data.id);
      if (existing !== undefined) { timeline[existing] = current; continue; }
      permissionIndexes.set(current.data.id, timeline.length);
    }
    timeline.push(current);
  }
}

const assistantDescription = (event: TimelineEvent) => event.type === 'text' && event.data.role !== 'user';
const stripPreviewLinks = (text: string) => text.replace(/\[([^\]]+)]\([^)]+\)/g, '$1');
const stripPreviewMarkup = (text: string) => stripPreviewLinks(text).replace(/<[^>]+>/g, '');
const normalizePreviewText = (text: string) => text
  .replace(/[*_~`>#]+/g, '')
  .replace(/^\s*(?:[-+]|\d+[.)])\s+/gm, '')
  .replace(/\s+/g, ' ').trim();
const previewText = (value: unknown, limit = 100) => {
  let text = '';
  if (typeof value === 'string') {
    const prefix = value.slice(0, 512), linked = stripPreviewLinks(prefix), stripped = linked.replace(/<[^>]+>/g, '');
    const unstyled = stripped.replace(/[*_~`>#]+/g, '');
    const lastLine = unstyled.slice(unstyled.lastIndexOf('\n') + 1);
    // A later chunk can close a link/tag or finish a list marker. In those
    // cases retain the full parser; otherwise a sufficient prefix is exact.
    if (!linked.includes('[') && !stripped.includes('<') && (unstyled.endsWith('\n') || !/^\s*(?:[-+]|\d+[.)]?)?\s*$/.test(lastLine))) {
      const candidate = normalizePreviewText(stripped);
      if (candidate.length > limit) text = candidate;
    }
    if (!text) text = normalizePreviewText(stripPreviewMarkup(value));
  }
  return text.length <= limit ? text : `${text.slice(0, Math.max(1, limit - 1)).trimEnd()}…`;
};

// Rebuilding a live turn relabels every earlier group; their events keep identity,
// so reuse the preview while the text is the same string.
const descriptionPreviews = new WeakMap<TimelineEvent, { text: unknown; preview: string }>();
const descriptionPreview = (event: TimelineEvent) => {
  const text = event.data.text, cached = descriptionPreviews.get(event);
  if (cached && cached.text === text) return cached.preview;
  const preview = previewText(text);
  descriptionPreviews.set(event, { text, preview });
  return preview;
};

function activityLabel(events: TimelineEvent[]) {
  let description: TimelineEvent | undefined;
  for (let index = events.length - 1; index >= 0 && !description; index--) {
    const event = events[index]!;
    if (event.type === 'text' && event.data.role !== 'user') description = event;
  }
  const descriptionText = description ? descriptionPreview(description) : '';
  if (descriptionText) return descriptionText;
  const tool = events.find(event => event.type === 'tool_call' || event.type === 'tool_result');
  if (tool) return toolDescription(tool.data) ?? toolDisplayName(tool.data);
  return events.some(event => event.type === 'thinking') ? '思考过程' : '执行过程';
}

/** 时间线里最新一条仍待处理的权限请求 id；同一请求后来的决议已在 buildTimeline 里合并成最终状态。 */
export function pendingPermissionId(timeline: TimelineEvent[]) {
  for (let index = timeline.length - 1; index >= 0; index--) {
    const event = timeline[index]!;
    if (event.type === 'permission_request' && event.data.status === 'pending') return String(event.data.id ?? event.id);
  }
  return undefined;
}

/** 插话也算最新用户消息，后台任务结果不算本轮回答。 */
export function timelineAnswerState(timeline: TimelineEvent[], sections: TimelineSection[], busy: boolean) {
  let hasAnswer = false;
  let latestUserIndex = timeline.length - 1;
  for (; latestUserIndex >= 0; latestUserIndex--) {
    const event = timeline[latestUserIndex]!;
    if (event.type !== 'text') continue;
    if (event.data.role === 'user') break;
    if (busy && !hasAnswer && !isBackgroundFollowup(event)) hasAnswer = true;
  }
  const awaitingAnswer = busy && latestUserIndex >= 0 && !hasAnswer;
  const hasOngoingActivity = awaitingAnswer && sections.some(section => section.kind === 'activity' && section.isLatestTurn);
  return { latestUserIndex, awaitingAnswer, hasOngoingActivity };
}

function activityGroup(events: TimelineEvent[]): TimelineActivityGroup {
  const last = events.at(-1)!;
  return {
    id: `group-${events[0]!.id}`, label: activityLabel(events), events,
    startedAt: events[0]!.timestamp,
    completedAt: typeof last.data.completedAt === 'string' ? last.data.completedAt : last.timestamp
  };
}

/** A continuation changes only the last activity's text and times. A tool result
 * in the same frame can replace any earlier group, so rebuild in that case. */
function continuedActivity(sections: TimelineSection[], before: TimelineEvent[], after: TimelineEvent[], changes: DockEvent[]) {
  const first = sections[0], activity = sections.at(-1);
  if (first?.kind !== 'event' || !startsTimelineTurn(first.event) || activity?.kind !== 'activity'
    || before.length !== after.length || !changes.every(event => event.type === 'text' || event.type === 'thinking' || isInvisible(event))) return;
  const group = activity.groups.at(-1)!;
  if (group.events.at(-1) !== before.at(-1)) return;
  const events = group.events.slice();
  events[events.length - 1] = after.at(-1)!;
  const updated = activityGroup(events);
  const groups = activity.groups.slice();
  groups[groups.length - 1] = updated;
  const next = sections.slice();
  const { completedAt, ...rest } = activity;
  next[next.length - 1] = { ...rest, groups, ...(updated.completedAt ? { completedAt: updated.completedAt } : {}) };
  return next;
}

export function buildTimelineSections(timeline: TimelineEvent[], tasks: Task[] = [], latestTurn = true): TimelineSection[] {
  if (!timeline.length) return [];
  const turns: TimelineEvent[][] = [];
  for (const event of timeline) {
    // 插话不另起一轮，留在它并入的那一轮里。
    if (startsTimelineTurn(event) || !turns.length) turns.push([]);
    turns.at(-1)!.push(event);
  }

  const tasksById = new Map(tasks.map(task => [task.id, task]));
  return turns.flatMap((turn, turnIndex) => {
    const userMessage = turn.find(event => event.type === 'text' && event.data.role === 'user');
    // 插话并入了正在执行的那一轮，这一段的状态跟着那一轮走。
    const task = tasksById.get(turnTaskId(turn, userMessage));
    const terminal = task ? isTerminalTaskStatus(task.status) : turnIndex < turns.length - 1 || !latestTurn;
    const turnEndedAt = terminal && task?.updatedAt;
    const markTurnEnd = (sections: TimelineSection[]) => {
      if (!turnEndedAt) return sections;
      for (let index = sections.length - 1; index >= 0; index--) {
        const section = sections[index]!;
        if (section.kind === 'event' && isBackgroundFollowup(section.event)) continue;
        sections[index] = { ...section, turnEndedAt };
        break;
      }
      return sections;
    };
    const lastActivityIndex = turn.reduce((latest, event, index) => isActivity(event) && !isChildDiagnostic(event.data) ? index : latest, -1);
    // 后台任务结束后的回答按到达时间留在时间线上，不算这一轮的结论。
    const lastAssistantTextIndex = turn.reduce((latest, event, index) => event.type === 'text' && event.data.role !== 'user' && !isBackgroundFollowup(event) ? index : latest, -1);
    const finalIndex = terminal && lastAssistantTextIndex > lastActivityIndex ? lastAssistantTextIndex : -1;
    const hasAnswer = finalIndex >= 0;
    type Piece = { kind: 'event'; event: TimelineEvent; final: boolean } | { kind: 'group'; group: TimelineActivityGroup };
    const pieces: Piece[] = [];
    let currentEvents: TimelineEvent[] = [];
    let pendingThinking: TimelineEvent[] = [];
    const flushActivity = () => {
      const events = currentEvents;
      if (events.length) pieces.push({ kind: 'group', group: activityGroup(events) });
      currentEvents = [];
    };
    const appendPendingThinking = () => {
      if (pendingThinking.length) currentEvents.push(...pendingThinking);
      pendingThinking = [];
    };
    for (const [eventIndex, event] of turn.entries()) {
      if (eventIndex === finalIndex) { appendPendingThinking(); flushActivity(); pieces.push({ kind: 'event', event, final: true }); continue; }
      if (assistantDescription(event) && !isBackgroundFollowup(event)) {
        flushActivity();
        currentEvents = [...pendingThinking, event];
        pendingThinking = [];
        continue;
      }
      if (event.type === 'thinking') { pendingThinking.push(event); continue; }
      if (isActivity(event)) { appendPendingThinking(); currentEvents.push(event); continue; }
      appendPendingThinking();
      flushActivity();
      pieces.push({ kind: 'event', event, final: false });
    }
    appendPendingThinking();
    flushActivity();
    const groups = pieces.flatMap(piece => piece.kind === 'group' ? [piece.group] : []);
    if (!groups.length) {
      const sections: TimelineSection[] = pieces.filter(piece => piece.kind === 'event');
      if (task?.deferredQuestionStatus) {
        const last = sections.at(-1);
        if (last) sections[sections.length - 1] = { ...last, deferredQuestionStatus: task.deferredQuestionStatus };
      }
      return markTurnEnd(sections);
    }
    const firstGroupIndex = pieces.findIndex(piece => piece.kind === 'group');
    const lastGroup = groups.at(-1)!;
    const completedAt = terminal && task?.updatedAt
      ? task.updatedAt
      : hasAnswer ? turn[finalIndex]?.timestamp : lastGroup.completedAt;
    const reportedTaskStatus = task?.status ?? (terminal ? 'completed' : 'running');
    const taskStatus = reportedTaskStatus === 'completed' && !hasAnswer ? 'incomplete' : reportedTaskStatus;
    const activity: TimelineSection = {
      kind: 'activity', id: `activity-${groups[0]!.id}`, groups, hasAnswer,
      taskStatus,
      ...(task?.deferredQuestionStatus ? { deferredQuestionStatus: task.deferredQuestionStatus } : {}),
      isLatestTurn: latestTurn && turnIndex === turns.length - 1,
      startedAt: userMessage?.timestamp ?? groups[0]!.startedAt,
      ...(completedAt ? { completedAt } : {})
    };
    const sections: TimelineSection[] = [];
    for (const [index, piece] of pieces.entries()) {
      if (index === firstGroupIndex) sections.push(activity);
      if (piece.kind === 'event') sections.push(piece);
    }
    return markTurnEnd(sections);
  });
}

/** Cache derived turns by their input references. Appending a token rebuilds
 * only its turn; old Markdown, tool groups and permission cards keep identity. */
export function createTimelineProjector() {
  type Cached = { toolIndexes?: Map<string, number>; source: DockEvent[]; task?: Task; latest: boolean; timeline: TimelineEvent[]; sections: TimelineSection[] };
  let cache = new Map<string, Cached>();
  let lastEvents: DockEvent[] | undefined;
  let lastTasks: Task[] | undefined;
  let lastHasOlder = false;
  let entries: Cached[] = [];
  let byTask: Map<string, Task> | undefined;
  let hasSyntheticPrompts = false;
  let lastResult: { timeline: TimelineEvent[]; timelineSections: TimelineSection[] };
  const result = () => {
    let eventCount = 0, sectionCount = 0;
    for (let index = 0; index < entries.length; index++) {
      eventCount += entries[index]!.timeline.length; sectionCount += entries[index]!.sections.length;
    }
    const timeline = new Array<TimelineEvent>(eventCount), timelineSections = new Array<TimelineSection>(sectionCount);
    let eventIndex = 0, sectionIndex = 0;
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!;
      for (let offset = 0; offset < entry.timeline.length; offset++) timeline[eventIndex++] = entry.timeline[offset]!;
      for (let offset = 0; offset < entry.sections.length; offset++) timelineSections[sectionIndex++] = entry.sections[offset]!;
    }
    return lastResult = { timeline, timelineSections };
  };
  const taskFor = (source: DockEvent[]) => {
    if (!byTask) return;
    const user = source.find(event => event.data.role === 'user');
    return byTask.get(turnTaskId(source, user));
  };
  return (events: DockEvent[], tasks: Task[] = [], hasOlder = false, delta?: { previousEvents?: DockEvent[]; changes?: DockEvent[] }) => {
    const changes = delta?.changes;
    const previous = entries.at(-1);
    // Appends carry their exact delta from the event cache. Avoid sorting,
    // grouping and comparing every historical input again on each live frame.
    if (previous && lastTasks === tasks && lastHasOlder === hasOlder && delta?.previousEvents === lastEvents && changes?.length
      && changes.every((event, index) => (index === 0 || event.timestamp >= changes[index - 1]!.timestamp) && event.sequence > (lastEvents?.at(-1)?.sequence ?? 0) && event.timestamp >= previous.source.at(-1)!.timestamp
        && event.type !== 'permission_request' && !warningText(event as TimelineEvent)
        && !(hasSyntheticPrompts && event.data.role === 'user'))) {
      // Source arrays are private to this projector; only derived snapshots escape.
      const tail = [previous.source];
      const additions: DockEvent[][] = [[]];
      for (const event of changes) {
        if (startsTimelineTurn(event)) { tail.push([]); additions.push([]); }
        tail.at(-1)!.push(event); additions.at(-1)!.push(event);
      }
      cache.delete(previous.source[0]!.id);
      entries.pop();
      let unchanged = tail.length === 1;
      for (let index = 0; index < tail.length; index++) {
        const source = tail[index]!, task = index === 0 && previous.task && !additions[index]!.some(event => event.data.role === 'user') ? previous.task : taskFor(source), latest = index === tail.length - 1;
        let timeline: TimelineEvent[], toolIndexes: Map<string, number> | undefined;
        if (index === 0 && additions[index]!.every(isInvisible)) {
          timeline = previous.timeline;
          toolIndexes = previous.toolIndexes;
        } else if (index === 0) {
          timeline = previous.timeline.slice();
          toolIndexes = previous.toolIndexes ?? new Map(previous.timeline.flatMap((event, offset) =>
            (event.type === 'tool_call' || event.type === 'tool_result') && typeof event.data.id === 'string' && event.data.id ? [[event.data.id, offset] as const] : []));
          appendTimeline(timeline, additions[index]!, toolIndexes, new Set());
        } else timeline = buildTimeline(source);
        let sections: TimelineSection[] | undefined;
        if (index === 0 && latest && task === previous.task) {
          if (timeline === previous.timeline) sections = previous.sections;
          else if (!task || !isTerminalTaskStatus(task.status)) sections = continuedActivity(previous.sections, previous.timeline, timeline, additions[index]!);
        }
        sections ??= buildTimelineSections(timeline, task ? [task] : [], latest);
        unchanged &&= sections === previous.sections;
        const entry = { source, task, latest, timeline, toolIndexes, sections };
        entries.push(entry); cache.set(source[0]!.id, entry);
      }
      lastEvents = events;
      return unchanged ? lastResult! : result();
    }
    const first = entries[0];
    // Older pages only affect their new turns and the formerly partial first turn.
    // Legacy task synthesis and global warning/permission replacement use the full path.
    if (first && tasks === lastTasks && !hasSyntheticPrompts
      && tasks.every(task => skipsTaskPrompt(task) || task.createdAt >= lastEvents![0]!.timestamp || (hasOlder && task.createdAt < events[0]!.timestamp))
      && delta?.previousEvents === lastEvents && changes?.length
      && changes.every((event, index) => event.sequence < lastEvents![0]!.sequence
        && event.timestamp <= first.source[0]!.timestamp && (index === 0 || event.timestamp >= changes[index - 1]!.timestamp)
        && event.type !== 'permission_request' && !warningText(event as TimelineEvent))) {
      const turns: DockEvent[][] = [];
      for (const event of [...changes, ...first.source]) {
        if (!turns.length || startsTimelineTurn(event)) turns.push([]);
        turns.at(-1)!.push(event);
      }
      const prefix = turns.map((source, index) => {
        const latest = entries.length === 1 && index === turns.length - 1;
        if (source.length === first.source.length && source[0] === first.source[0] && latest === first.latest) return first;
        const timeline = buildTimeline(source), task = taskFor(source);
        return { source, task, latest, timeline, sections: buildTimelineSections(timeline, task ? [task] : [], latest) };
      });
      entries = [...prefix, ...entries.slice(1)];
      cache.delete(first.source[0]!.id);
      for (const entry of prefix) cache.set(entry.source[0]!.id, entry);
      lastEvents = events; lastHasOlder = hasOlder;
      return result();
    }
    byTask = tasks.length ? new Map(tasks.map(task => [task.id, task])) : undefined;
    const source = [...events];
    // Missing legacy user messages are only synthesized inside the loaded range.
    appendMissingTaskPrompts(source, tasks, {
      oldest: hasOlder ? events[0]?.timestamp : undefined,
      cachedPrompt: id => cache.get(id)?.source[0]
    });
    hasSyntheticPrompts = source.length > events.length;
    source.sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.sequence - b.sequence);
    const permissions = new Map<string, DockEvent>();
    for (const event of source) if (event.type === 'permission_request') permissions.set(String(event.data.id), event);
    const emittedPermissions = new Set<string>();
    const turns: DockEvent[][] = [];
    const warnings = new Set<string>();
    for (let event of source) {
      if (event.type === 'permission_request') {
        const permissionId = String(event.data.id);
        if (emittedPermissions.has(permissionId)) continue;
        emittedPermissions.add(permissionId); event = permissions.get(permissionId)!;
      }
      const warning = warningText(event as TimelineEvent)?.toLocaleLowerCase();
      if (warning && warnings.has(warning)) continue;
      if (warning) warnings.add(warning);
      if (!turns.length || startsTimelineTurn(event)) turns.push([]);
      turns.at(-1)!.push(event);
    }
    const next = new Map<string, Cached>();
    const timeline: TimelineEvent[] = [];
    const sections: TimelineSection[] = [];
    for (let index = 0; index < turns.length; index++) {
      const source = turns[index]!;
      const key = source[0]!.id;
      const task = taskFor(source);
      const latest = index === turns.length - 1;
      let entry = cache.get(key);
      if (!entry || entry.task !== task || entry.latest !== latest || entry.source.length !== source.length || source.some((event, i) => entry!.source[i] !== event)) {
        const derived = buildTimeline(source);
        entry = { source, task, latest, timeline: derived, sections: buildTimelineSections(derived, task ? [task] : [], latest) };
      }
      next.set(key, entry);
      for (const event of entry.timeline) timeline.push(event); for (const section of entry.sections) sections.push(section);
    }
    cache = next; entries = [...next.values()]; lastEvents = events; lastTasks = tasks; lastHasOlder = hasOlder;
    return lastResult = { timeline, timelineSections: sections };
  };
}
