type Task = { id: string; toolUseId: string; kind: 'agent' | 'shell' | 'monitor'; originInputId?: string; attributedInputId?: string; state: string; expiresAt?: number };
type Generation = { sinceMs?: number; resumed: boolean };
type Run = { sinceMs?: number; endedAtMs?: number; endPosition?: TranscriptPosition; active: Generation[]; notices: NoticeIndex };
type NoticeShape = 'queue' | 'user' | 'attachment';
type NoticeOccurrence = { id: number; mask: number; natives: Set<string>; lineage: string };
type NoticeBucket = { pending: number; missing: Map<string, Map<number, NoticeOccurrence>>[] };
type NoticeIndex = { buckets: Map<string, NoticeBucket>; seen: Set<string>; nextId: number; pending: number };

const NOTICE_INDEX_MAX = 20_000;
const ORPHAN_NOTICES_MAX = 20_000;
const shapes: NoticeShape[] = ['queue', 'user', 'attachment'];
const shapeBit = (shape: NoticeShape) => 1 << shapes.indexOf(shape);

function emptyNoticeIndex(): NoticeIndex {
  return { buckets: new Map(), seen: new Set(), nextId: 0, pending: 0 };
}

function noticeLineage(natives: Set<string>): string {
  return natives.size === 1 ? natives.values().next().value! : `\0${JSON.stringify([...natives].sort())}`;
}

function addCandidate(bucket: NoticeBucket, occurrence: NoticeOccurrence, shape: NoticeShape): void {
  const groups = bucket.missing[shapes.indexOf(shape)]!;
  let queue = groups.get(occurrence.lineage);
  if (!queue) { queue = new Map(); groups.set(occurrence.lineage, queue); }
  queue.set(occurrence.id, occurrence);
}

function removeCandidate(bucket: NoticeBucket, occurrence: NoticeOccurrence, shape: NoticeShape): void {
  const groups = bucket.missing[shapes.indexOf(shape)]!;
  const queue = groups.get(occurrence.lineage);
  if (!queue) return;
  queue.delete(occurrence.id);
  if (queue.size === 0) groups.delete(occurrence.lineage);
}

function createOccurrence(index: NoticeIndex, bucket: NoticeBucket, shape: NoticeShape, nativeKey: string): NoticeOccurrence {
  const occurrence: NoticeOccurrence = { id: index.nextId++, mask: shapeBit(shape), natives: new Set([nativeKey]), lineage: nativeKey };
  for (const other of shapes) if (other !== shape) addCandidate(bucket, occurrence, other);
  bucket.pending++;
  index.pending++;
  return occurrence;
}

function taskNotificationText(entry: any): string | undefined {
  const content = entry?.message?.content;
  return entry?.type === 'queue-operation' && entry.operation === 'enqueue' ? entry.content
    : entry?.attachment?.type === 'queued_command' && entry.attachment.commandMode === 'task-notification' ? entry.attachment.prompt
    : entry?.turnOrigin === 'task_notification' || entry?.origin?.kind === 'task-notification'
      ? typeof content === 'string' ? content : content?.filter?.((block: any) => block.type === 'text').map((block: any) => block.text).join('\n') : undefined;
}

function taskNotificationIds(text: string): string[] {
  return [...text.matchAll(/<task-id>([^<]+)<\/task-id>/g)].map(match => match[1]!.trim());
}

function terminalTaskNotification(entry: any): { text: string; state: string } | undefined {
  if (entry?.type !== 'queue-operation' && entry?.type !== 'user' && entry?.type !== 'attachment') return undefined;
  const text = taskNotificationText(entry);
  if (typeof text !== 'string' || !text.trimStart().startsWith('<task-notification>')) return undefined;
  const state = /<status>(completed|failed|killed|stopped)<\/status>/.exec(text)?.[1];
  return state ? { text, state } : undefined;
}

/** Native Claude task lifecycle metadata; tool-result prose is never a launch receipt. */
export class ClaudeBackgroundTasks {
  private readonly calls = new Map<string, { name: string; originInputId?: string; attributedInputId?: string }>();
  private readonly unconfirmedLaunches = new Map<string, string>();
  private launchHistoryIncomplete = false;
  private readonly tasks = new Map<string, Task>();
  private readonly runs = new Map<string, Run>();
  private readonly observedPositions = new Set<string>();
  private readonly orphanNotices = new Map<string, NoticeIndex>();
  private orphanNoticeWeight = 0;
  private inputId?: string;
  private readonly inputEntries = new Set<string>();
  private readonly attributedEntries = new Set<string>();
  private readonly notificationEntries = new Set<string>();
  private notification = false;
  private ended = false;
  private inputEnded = false;
  private attributingInput = false;
  private snapshotSignature?: string;

  observe(entry: any, position?: TranscriptPosition): boolean {
    return this.observeEntry(entry, position, false);
  }

  /** A sibling transcript can prove only lifecycle for identities already owned here. */
  observeLifecycle(entry: any, position?: TranscriptPosition): boolean {
    const notification = terminalTaskNotification(entry);
    if (!notification) return false;
    const { text } = notification;
    const toolUseId = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(text)?.[1]?.trim();
    const ids = taskNotificationIds(text);
    const task = ids.length === 1 ? this.tasks.get(ids[0]!) : undefined;
    if (!task || (toolUseId !== undefined && task.toolUseId !== toolUseId)) return false;
    return this.observeEntry(entry, position, true);
  }

  private observeEntry(entry: any, position: TranscriptPosition | undefined, lifecycleOnly: boolean): boolean {
    if (entry?.isSidechain === true) return false;
    // Main-file offsets are immutable within an epoch. Terminal lifecycle
    // notices share their content key with sibling scans; other records do not.
    const positionKey = position ? lifecycleOnly || terminalTaskNotification(entry)
      ? `lifecycle:${createHash('sha256').update(JSON.stringify([position, entry])).digest('base64')}`
      : `main:${position.path.length}:${position.path}:${position.dev}:${position.ino}:${position.epoch}:${position.offset}` : undefined;
    if (positionKey && this.observedPositions.has(positionKey)) return false;
    if (positionKey) {
      this.observedPositions.add(positionKey);
      while (this.observedPositions.size > 20_000) this.observedPositions.delete(this.observedPositions.values().next().value!);
    }
    const parsedAt = Date.parse(entry.timestamp);
    const atMs = Number.isFinite(parsedAt) ? parsedAt : undefined;
    const before = this.signature();
    const content = entry.message?.content;
    let newInput = false;
    if (!lifecycleOnly && entry.type === 'user' && (entry.turnOrigin === 'scheduled' || entry.turnOrigin === 'auto_continuation')) {
      this.attributingInput = false;
    }
    // A late notification can interleave with an already accepted input.
    // Parent ancestry takes precedence over the last no-parent legacy record.
    if (!lifecycleOnly) {
      if (this.inputEntries.has(entry.parentUuid)) this.notification = false;
      else if (this.notificationEntries.has(entry.parentUuid)) this.notification = true;
    }
    const notificationText = taskNotificationText(entry);
    if (typeof notificationText === 'string' && notificationText.trimStart().startsWith('<task-notification>')) {
      const ids = taskNotificationIds(notificationText);
      if (!lifecycleOnly && entry.type === 'user') this.notification = ids.some(id => {
        const task = this.tasks.get(id);
        return task && (this.ended || task.originInputId !== this.inputId);
      });
      const state = /<status>(completed|failed|killed|stopped)<\/status>/.exec(notificationText)?.[1];
      const toolUseId = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(notificationText)?.[1]?.trim();
      const nativeSessionId = typeof entry.sessionId === 'string' && entry.sessionId ? entry.sessionId
        : typeof entry.session_id === 'string' && entry.session_id ? entry.session_id : undefined;
      const sourceShape: NoticeShape = entry.type === 'queue-operation' ? 'queue' : entry.type === 'user' ? 'user' : 'attachment';
      if (state && ids.length > 0) {
        const canonicalKey = createHash('sha256').update(JSON.stringify([toolUseId ?? null, state, notificationText])).digest('base64');
        const observationKey = createHash('sha256').update(JSON.stringify([sourceShape, toolUseId ?? null, state, atMs ?? null, notificationText])).digest('base64');
        for (const id of ids) {
          const task = this.tasks.get(id);
          const run = task ? this.runs.get(id) : undefined;
          if (lifecycleOnly && (!task || !run)) continue;
          const outcome = run ? this.observeNotice(run.notices, canonicalKey, observationKey, sourceShape, nativeSessionId ?? '')
            : this.observeOrphanNotice(id, canonicalKey, observationKey, sourceShape, nativeSessionId ?? '');
          // A first, unambiguous observation may settle one generation. Mirrors,
          // same-shape replays and ambiguous owners only add structural evidence.
          if (outcome === 'new' && task && run && (!toolUseId || task.toolUseId === toolUseId)) {
            this.settle(task, state, atMs, position, false);
          }
        }
      }
    } else if (!lifecycleOnly && claudeInputText(entry) !== undefined && !entry.isMeta) {
      newInput = true;
      this.attributingInput = true;
      this.inputEnded = false;
      this.inputId = typeof entry.uuid === 'string' ? entry.uuid : undefined;
      this.snapshotSignature = undefined;
      this.notification = false; this.setEnded(false);
      this.inputEntries.clear();
      this.attributedEntries.clear();
    }
    const belongsToInput = !lifecycleOnly && !this.notification && this.attributingInput && this.inputId !== undefined
      && (newInput || this.attributedEntries.has(entry.parentUuid));
    if (!lifecycleOnly && typeof entry.uuid === 'string') {
      if (this.notification) this.notificationEntries.add(entry.uuid);
      else this.inputEntries.add(entry.uuid);
      if (belongsToInput) this.attributedEntries.add(entry.uuid);
    }
    if (!lifecycleOnly && entry.type === 'assistant' && Array.isArray(content)) {
      for (const block of content) {
        if (block.type !== 'tool_use' || typeof block.id !== 'string') continue;
        if (['Bash', 'Agent', 'Task', 'Monitor', 'SendMessage'].includes(block.name)) {
          if (this.unconfirmedLaunches.size >= 1000) this.launchHistoryIncomplete = true;
          else this.unconfirmedLaunches.set(block.id, block.name);
        }
        if (!this.notification) this.calls.set(block.id, {
          name: block.name, originInputId: this.inputId,
          ...(belongsToInput ? { attributedInputId: this.inputId } : {})
        });
      }
      if (!this.notification && entry.message?.stop_reason === 'end_turn' && content.some((block: any) => block.type === 'text' && block.text?.trim())) {
        if (belongsToInput && !this.inputEnded) {
          this.inputEnded = true;
          this.snapshotSignature = undefined;
        }
        this.setEnded(true);
      }
    }
    if (!lifecycleOnly && entry.type === 'user' && Array.isArray(content)) {
      const result = entry.toolUseResult;
      for (const block of content) {
        if (block.type !== 'tool_result') continue;
        const name = this.unconfirmedLaunches.get(block.tool_use_id);
        if (block.is_error) {
          this.unconfirmedLaunches.delete(block.tool_use_id);
          continue;
        }
        if (!result || typeof result !== 'object') continue;
        // Only structured native receipts can establish a foreground completion.
        if ((name === 'Bash' && !('backgroundTaskId' in result) && typeof result.stdout === 'string' && typeof result.stderr === 'string' && typeof result.interrupted === 'boolean')
          || ((name === 'Agent' || name === 'Task') && result.status === 'completed' && result.isAsync !== true)
          || (name === 'SendMessage' && result.success === false)) this.unconfirmedLaunches.delete(block.tool_use_id);
        const call = this.calls.get(block.tool_use_id);
        if (!call) continue;
        let task: { id: string; kind: Task['kind']; expiresAt?: number } | undefined;
        let resumed = false;
        if (['Agent', 'Task'].includes(call.name) && result.isAsync === true && typeof result.agentId === 'string') task = { id: result.agentId, kind: 'agent' };
        else if (call.name === 'Bash' && typeof result.backgroundTaskId === 'string') task = { id: result.backgroundTaskId, kind: 'shell' };
        else if (call.name === 'Monitor' && typeof result.taskId === 'string' && typeof result.persistent === 'boolean' && Number.isFinite(result.timeoutMs)) {
          task = { id: result.taskId, kind: 'monitor', ...(!result.persistent && result.timeoutMs > 0 && atMs !== undefined ? { expiresAt: atMs + result.timeoutMs } : {}) };
        } else if (call.name === 'SendMessage' && result.success !== false) {
          const id = typeof result.resumedAgentId === 'string' && result.resumedAgentId ? result.resumedAgentId
            : typeof result.revivedAgentId === 'string' && result.revivedAgentId ? result.revivedAgentId : undefined;
          if (id) { task = { id, kind: 'agent' }; resumed = true; }
        } else if (call.name === 'TaskStop' && typeof result.task_id === 'string' && typeof result.task_type === 'string') {
          const stopped = this.tasks.get(result.task_id); if (stopped) this.settle(stopped, 'stopped', atMs, position, stopped.kind === 'agent');
        }
        if (task?.id) {
          const existing = this.tasks.get(task.id);
          const run = this.runs.get(task.id) ?? { active: [], notices: this.adoptOrphanNotices(task.id) };
          if (resumed) {
            // Every accepted resume adds a generation and must be strictly
            // newer than both the latest start and latest end.
            if (atMs !== undefined && (run.sinceMs === undefined || atMs > run.sinceMs)
              && (run.endedAtMs === undefined || atMs > run.endedAtMs)
              && (existing?.state === 'running' || !existing || run.endedAtMs !== undefined)) {
              this.unconfirmedLaunches.delete(block.tool_use_id);
              this.setTask({
                ...task, toolUseId: existing ? existing.toolUseId : block.tool_use_id,
                originInputId: call.originInputId,
                ...(call.attributedInputId ? { attributedInputId: call.attributedInputId } : {}), state: 'running',
              });
              this.runs.set(task.id, { ...run, sinceMs: atMs, active: [...run.active, { sinceMs: atMs, resumed: true }] });
            }
          } else {
            this.unconfirmedLaunches.delete(block.tool_use_id);
            this.setTask({
              ...task, toolUseId: block.tool_use_id, originInputId: call.originInputId,
              ...(call.attributedInputId ? { attributedInputId: call.attributedInputId } : {}), state: 'running'
            });
            this.runs.set(task.id, { ...run, sinceMs: atMs, active: [{ sinceMs: atMs, resumed: false }] });
          }
        }
        this.calls.delete(block.tool_use_id);
      }
    }
    // Metadata is bounded independently of session length; retain live tasks.
    if (this.tasks.size > 1000) for (const [id, task] of this.tasks) {
      if (task.state !== 'running') {
        this.tasks.delete(id);
        this.runs.delete(id);
        this.snapshotSignature = undefined;
      }
      if (this.tasks.size <= 1000) break;
    }
    while (this.calls.size > 1000) this.calls.delete(this.calls.keys().next().value!);
    while (this.notificationEntries.size > 20_000) this.notificationEntries.delete(this.notificationEntries.values().next().value!);
    return this.tasks.size > 0 && before !== this.signature();
  }

  private setTask(task: Task): void {
    this.tasks.set(task.id, task);
    this.snapshotSignature = undefined;
  }

  private setEnded(ended: boolean): void {
    if (this.ended === ended) return;
    this.ended = ended;
    this.snapshotSignature = undefined;
  }

  private signature(): string {
    if (this.snapshotSignature !== undefined) return this.snapshotSignature;
    const signature = JSON.stringify(this.snapshot());
    // Timed monitors can change the snapshot as the clock moves, including
    // between the two reads for an observation.
    for (const task of this.tasks.values()) {
      if (task.state === 'running' && task.expiresAt !== undefined) return signature;
    }
    this.snapshotSignature = signature;
    return signature;
  }

  private observeNotice(index: NoticeIndex, key: string, observation: string, shape: NoticeShape, nativeKey: string,
    orphan = false): 'new' | 'mirror' | 'replay' | 'ambiguous' | 'saturated' {
    const replay = index.seen.has(observation);
    if (!replay && index.seen.size >= NOTICE_INDEX_MAX) return 'saturated';
    let bucket = index.buckets.get(key);
    const groups = bucket?.missing[shapes.indexOf(shape)];
    const exact = groups?.get(nativeKey);
    const only = groups?.size === 1 ? groups.values().next().value! : undefined;
    const candidates = exact?.size ? exact : only;
    if (!replay && index.pending >= NOTICE_INDEX_MAX && !candidates) return 'saturated';
    if (replay && index.pending >= NOTICE_INDEX_MAX) return 'saturated';
    if (!replay) {
      index.seen.add(observation);
      if (orphan) this.orphanNoticeWeight++;
    }
    if (!bucket) {
      bucket = { pending: 0, missing: [new Map(), new Map(), new Map()] };
      index.buckets.set(key, bucket);
    }
    if (!replay && candidates) {
      const occurrence = candidates.values().next().value!;
      removeCandidate(bucket, occurrence, shape);
      occurrence.mask |= shapeBit(shape);
      occurrence.natives.add(nativeKey);
      const lineage = noticeLineage(occurrence.natives);
      if (lineage !== occurrence.lineage) {
        for (const other of shapes) if ((occurrence.mask & shapeBit(other)) === 0) removeCandidate(bucket, occurrence, other);
        occurrence.lineage = lineage;
        for (const other of shapes) if ((occurrence.mask & shapeBit(other)) === 0) addCandidate(bucket, occurrence, other);
      }
      if (occurrence.mask === 7) {
        bucket.pending--; index.pending--;
        if (orphan) this.orphanNoticeWeight--;
        if (bucket.pending === 0) index.buckets.delete(key);
      }
      return 'mirror';
    }
    createOccurrence(index, bucket, shape, nativeKey);
    if (orphan) this.orphanNoticeWeight++;
    return replay ? 'replay' : groups?.size && !candidates ? 'ambiguous' : 'new';
  }

  private observeOrphanNotice(id: string, key: string, observation: string, shape: NoticeShape, nativeKey: string): 'new' | 'mirror' | 'replay' | 'ambiguous' | 'saturated' {
    let index = this.orphanNotices.get(id);
    if (!index) {
      if (this.orphanNoticeWeight >= ORPHAN_NOTICES_MAX) return 'saturated';
      index = emptyNoticeIndex();
      this.orphanNotices.set(id, index);
    }
    // Unknown-task compatibility is bounded without evicting old evidence. A
    // task launch adopts its index; known runs never share this global limit.
    if (this.orphanNoticeWeight >= ORPHAN_NOTICES_MAX) return 'saturated';
    return this.observeNotice(index, key, observation, shape, nativeKey, true);
  }

  private adoptOrphanNotices(id: string): NoticeIndex {
    const orphan = this.orphanNotices.get(id);
    if (!orphan) return emptyNoticeIndex();
    this.orphanNoticeWeight -= orphan.seen.size + orphan.pending;
    this.orphanNotices.delete(id);
    return orphan;
  }

  private settle(task: Task, state: string, atMs: number | undefined, position: TranscriptPosition | undefined, allAgentGenerations = false): Generation | undefined {
    const run = this.runs.get(task.id);
    if (!run) return undefined;
    let settled: Generation | undefined;
    if (allAgentGenerations) {
      if (run.active.length === 0) return undefined;
      run.active.length = 0;
    } else {
      // Assign a notice to the oldest generation its own timestamp can settle.
      const generationIndex = run.active.findIndex(generation => generation.resumed
        ? atMs !== undefined && generation.sinceMs !== undefined && atMs > generation.sinceMs
        : generation.sinceMs === undefined || atMs === undefined || atMs >= generation.sinceMs);
      if (generationIndex < 0) return undefined;
      settled = run.active.splice(generationIndex, 1)[0];
    }
    if (allAgentGenerations || run.endedAtMs === undefined || (atMs !== undefined && atMs > run.endedAtMs)) {
      run.endedAtMs = atMs;
      run.endPosition = position;
    }
    const nextState = run.active.length > 0 ? 'running' : state;
    if (task.state !== nextState) {
      task.state = nextState;
      this.snapshotSignature = undefined;
    }
    return settled;
  }

  snapshot() {
    const tasks = [...this.tasks.values()].map(task => task.state === 'running' && task.expiresAt !== undefined && task.expiresAt <= Date.now() ? { ...task, state: 'expired' } : { ...task });
    return {
      state: 'background_work', count: tasks.filter(task => task.state === 'running').length, mainTurnEnded: this.ended,
      ...(this.inputId ? { nativeInputId: this.inputId } : {}), ...(this.inputEnded ? { nativeInputEnded: true } : {}), tasks
    };
  }
  isShell(id: string): boolean { return this.tasks.get(id)?.kind === 'shell'; }
  isNotificationContinuation(): boolean { return this.notification; }
  /** A monitor deadline alone cannot establish that its native process has stopped. */
  cleared(): boolean {
    return !this.launchHistoryIncomplete && !this.unconfirmedLaunches.size && [...this.tasks.values()].every(task => task.state !== 'running');
  }
  independent(): boolean { return this.ended && this.snapshot().count > 0; }
}
import { createHash } from 'node:crypto';
import { claudeInputText } from './input-receipt.js';
import type { TranscriptPosition } from './tail.js';
