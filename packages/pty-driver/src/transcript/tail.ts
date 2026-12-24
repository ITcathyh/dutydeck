/**
 * Shared JSONL tail machinery for transcript event extraction.
 *
 * Polls a file (mtime/size, ~300ms), reads appended bytes, splits on line
 * boundaries (half lines stay buffered), JSON.parses each complete line
 * (malformed lines skipped), and hands parsed entries to a CLI-specific
 * mapper that emits NormalizedDriverEvents.
 *
 * Semantics:
 *  - Start at END for a file resolved at startup; if no transcript exists
 *    yet, read the first resolved file from 0 so the first answer is retained.
 *  - Rotation: when `watchForSwitch` is on, the path is re-resolved every
 *    tick; a newer file (session switch) becomes the tail target, again
 *    starting at its end.
 *  - Truncation: if the file shrinks under the cursor, reading restarts
 *    from byte 0 (defensive; Claude/Codex transcripts are append-only).
 *  - Transient fs errors never kill the poll loop.
 */
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { NormalizedDriverEvent } from '@dutydeck/shared';
import { normalizeInputText } from './input-receipt.js';

import type { TranscriptCursor, TranscriptEventSource, TranscriptPosition } from '@dutydeck/cli-adapters';
export type { TrackedSteering, TranscriptCursor, TranscriptEventSource, TranscriptPosition, TranscriptCompactionObservation } from '@dutydeck/cli-adapters';

/** Loose shape of a parsed JSONL entry — mappers narrow per CLI schema. */
export type TranscriptEntry = any;
export type InputTextMatcher = (text: string, prompt: string) => boolean;

export interface JsonlTailerOptions {
  /** Resolve the file to tail. Called on the first tick (until a file is
   *  found) and, when watchForSwitch is on, on every subsequent tick. */
  resolvePath: (currentPath?: string) => string | undefined;
  /** Map one parsed JSONL entry to zero or more normalized events. */
  mapEntry: (entry: TranscriptEntry, baseline?: boolean, position?: TranscriptPosition) => NormalizedDriverEvent[] | undefined;
  resetMapping?: () => void;
  /** Poll interval in ms. Default 300. */
  pollIntervalMs?: number;
  /** Re-resolve the path each tick and switch to a newer file. Default true. */
  watchForSwitch?: boolean;
  /** Verified segments of the same native session: drain old, read new from 0. */
  followSegments?: boolean;
  /** Same-session copied rollout generations: preserve mapping and exclude
   * previously consumed raw records before receipt matching or projection. */
  followGenerations?: boolean;
  generationScope?: () => string | undefined;
  generationRecordKey?: (entry: TranscriptEntry, rawLine: string) => string;
  validateRestorePath?: (path: string) => boolean;
  inputText?: (entry: TranscriptEntry) => string | undefined;
  inputTimestamp?: (entry: TranscriptEntry) => number;
  /** Maintenance observation stays separate from the business event mapper. */
  observeEntry?: (entry: TranscriptEntry, baseline: boolean, position?: TranscriptPosition) => void;
  /** Called only for a fresh exact receipt, before mapping that same record. */
  onInputReceipt?: (entry: TranscriptEntry) => void;
  /** Native tools can appear in both legacy and completed-item dialects. */
  deduplicateTools?: boolean;
  /** Rebuild native lifecycle metadata without publishing historical events. */
  baselineMapping?: boolean;
}

const DEFAULT_POLL_MS = 300;
const READ_CHUNK_BYTES = 64 * 1024;
const TURN_BYTE_BUDGET = 256 * 1024;
// Parsing one JSON record is indivisible. Fail visibly and retain the last
// complete cursor rather than silently discard records or grow without bound.
const MAX_RECORD_BYTES = 16 * 1024 * 1024;
const yieldLoop = () => new Promise<void>(resolve => setImmediate(resolve));

export class JsonlTailer implements TranscriptEventSource {
  private readonly resolvePath: (currentPath?: string) => string | undefined;
  private readonly mapEntry: (entry: TranscriptEntry, baseline?: boolean, position?: TranscriptPosition) => NormalizedDriverEvent[] | undefined;
  private readonly resetMapping?: () => void;
  private readonly pollIntervalMs: number;
  private readonly watchForSwitch: boolean;
  private readonly followSegments: boolean;
  private readonly followGenerations: boolean;
  private readonly generationScope?: () => string | undefined;
  private readonly generationRecordKey?: JsonlTailerOptions['generationRecordKey'];
  private readonly consumedRecords = new Map<string, number>();
  private readonly generationRecords = new Map<string, number>();
  private readonly validateRestorePath?: JsonlTailerOptions['validateRestorePath'];
  private readonly inputText?: JsonlTailerOptions['inputText'];
  private readonly inputTimestamp?: JsonlTailerOptions['inputTimestamp'];
  private readonly observeEntry?: JsonlTailerOptions['observeEntry'];
  private readonly onInputReceipt?: JsonlTailerOptions['onInputReceipt'];
  private readonly deduplicateTools: boolean;
  private readonly baselineMapping: boolean;
  private readonly toolEvents = new Set<string>();
  private readonly receipts = new Set<{ prompt: string; path?: string; offset: number; since: number; inputMatch?: InputTextMatcher; finish(error?: Error): void }>();
  private readonly callbacks = new Set<(e: NormalizedDriverEvent) => void>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private currentPath: string | undefined;
  private offset = 0;
  /** Bytes read after `pendingStartOffset` that do not yet end in a newline. */
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private pendingPosition: TranscriptPosition | undefined;
  private fileEpoch = 0;
  private lastParsedPosition?: TranscriptPosition;
  private incompleteHistory = false;
  private generation = 0;
  private work: Promise<void> = Promise.resolve();
  private polling = false;
  private failure: Error | undefined;
  private pendingStartOffset = 0;
  /** End of the last complete line. This is the only safe resume point. */
  private completedOffset = 0;
  private restoreCursor: TranscriptCursor | undefined;
  /** True while no path can be resolved or the resolved path does not exist yet. When the file is first
   *  created, reading starts at byte 0 — those bytes are the beginning of the
   *  session, not replayable history. Without this latch a file created
   *  between two ticks would be treated as "existing transcript" and its
   *  first (already-written) lines would be skipped. */
  private pendingBirth = false;
  private progressCallback?: () => void;

  constructor(opts: JsonlTailerOptions) {
    this.resolvePath = opts.resolvePath;
    this.mapEntry = opts.mapEntry;
    this.resetMapping = opts.resetMapping;
    this.pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_MS;
    this.watchForSwitch = opts.watchForSwitch ?? true;
    this.followSegments = opts.followSegments ?? false;
    this.followGenerations = opts.followGenerations ?? false;
    this.generationScope = opts.generationScope;
    this.generationRecordKey = opts.generationRecordKey;
    this.validateRestorePath = opts.validateRestorePath;
    this.inputText = opts.inputText;
    this.inputTimestamp = opts.inputTimestamp;
    this.observeEntry = opts.observeEntry;
    this.onInputReceipt = opts.onInputReceipt;
    this.deduplicateTools = opts.deduplicateTools ?? false;
    this.baselineMapping = opts.baselineMapping ?? false;
  }

  waitForInput(prompt: string, signal: AbortSignal, inputMatch?: InputTextMatcher): Promise<void> {
    return new Promise((resolve, reject) => {
      const receipt = {
        prompt: normalizeInputText(prompt), path: this.currentPath, offset: this.offset, since: Date.now(), inputMatch,
        finish: (error?: Error) => {
          this.receipts.delete(receipt); signal.removeEventListener('abort', abort);
          if (error) reject(error); else resolve();
        },
      };
      const abort = () => receipt.finish(signal.reason instanceof Error ? signal.reason : new Error('Native input receipt cancelled'));
      if (signal.aborted) { abort(); return; }
      this.receipts.add(receipt); signal.addEventListener('abort', abort, { once: true });
    });
  }

  onEvent(cb: (e: NormalizedDriverEvent) => void): void {
    this.callbacks.add(cb);
  }

  onProgress(cb: () => void): void { this.progressCallback = cb; }

  start(): void {
    if (this.timer) return;
    this.poll();
    this.timer = setInterval(() => this.poll(), this.pollIntervalMs);
  }

  /** Snapshot the file waterline now; later appends belong to a later drain. */
  async flush(): Promise<void> {
    const generation = this.generation;
    const path = this.currentPath && !this.watchForSwitch ? this.currentPath : this.resolvePath(this.currentPath);
    const size = path ? this.fileSize(path) : undefined;
    let previousSize: number | undefined;
    if (this.currentPath) previousSize = this.currentPath === path ? size : this.fileSize(this.currentPath);
    const work = this.work.then(async () => {
      if (generation !== this.generation) return;
      if (this.failure) throw this.failure;
      const before = this.checkpoint();
      await this.tick(path, size, generation, previousSize);
      if (generation === this.generation && (this.completedOffset !== before.offset || this.currentPath !== before.path)) this.progressCallback?.();
    });
    this.work = work.catch(() => {});
    return work;
  }

  private poll(): void {
    if (this.polling || this.failure) return;
    this.polling = true;
    const generation = this.generation;
    void this.flush().catch(() => {}).finally(() => {
      if (generation === this.generation) this.polling = false;
    });
  }

  checkpoint(): TranscriptCursor {
    return this.currentPath
      ? { path: this.currentPath, offset: this.completedOffset }
      : { offset: 0 };
  }

  hasCompleteHistory(): boolean {
    const end = this.captureWatermark();
    const last = this.lastParsedPosition;
    return !!this.timer && !this.failure && !this.incompleteHistory && !!end && !!last && last.path === end.path &&
      last.dev === end.dev && last.ino === end.ino && this.completedOffset === end.offset && !this.pendingBytes;
  }

  captureWatermark(): TranscriptPosition | undefined {
    const followed = this.currentPath ?? this.restoreCursor?.path;
    let path = this.currentPath && !this.watchForSwitch ? this.currentPath : this.resolvePath(this.currentPath);
    if (!path) return undefined;
    // Positions are compared by path: name the followed file as its records do, also when a symlink resolves it differently.
    if (followed && this.sameFile(path, followed)) path = followed;
    try {
      const { size, dev, ino } = statSync(path);
      return { path, offset: size, dev, ino, epoch: this.fileEpoch };
    } catch { return undefined; }
  }

  restore(cursor: TranscriptCursor): void {
    if (this.timer) throw new Error('Transcript cursor can only be restored before start()');
    if (!cursor || !Number.isSafeInteger(cursor.offset) || cursor.offset < 0
      || (cursor.path !== undefined && typeof cursor.path !== 'string')
      || (cursor.path === undefined && cursor.offset !== 0)) {
      throw new Error('Invalid transcript cursor');
    }
    if (cursor.path) {
      const path = this.resolvePath();
      if (!(path && this.sameFile(path, cursor.path)) && !this.validateRestorePath?.(cursor.path)) {
        throw new TranscriptRestoreError(`Transcript restore rejected: cursor path ${cursor.path} differs from resolved path ${path ?? 'undefined'}`);
      }
      const size = this.fileSize(cursor.path);
      if (size === undefined) {
        throw new TranscriptRestoreError(`Transcript restore rejected: cursor file is unavailable at ${path}`);
      }
      if (size < cursor.offset) {
        throw new TranscriptRestoreError(`Transcript restore rejected: ${path} is ${size} bytes, before cursor offset ${cursor.offset}`);
      }
    }
    this.currentPath = undefined;
    this.offset = 0;
    this.pending = []; this.pendingBytes = 0; this.pendingPosition = undefined;
    this.pendingStartOffset = 0;
    this.completedOffset = 0;
    this.pendingBirth = false;
    this.restoreCursor = { ...cursor };
  }

  stop(): void {
    for (const receipt of this.receipts) receipt.finish(new Error('Transcript stopped before native input receipt'));
    this.toolEvents.clear();
    this.consumedRecords.clear(); this.generationRecords.clear();
    this.resetMapping?.();
    this.generation++;
    this.polling = false;
    this.failure = undefined;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.currentPath = undefined;
    this.offset = 0;
    this.pending = []; this.pendingBytes = 0; this.pendingPosition = undefined;
    this.pendingStartOffset = 0;
    this.completedOffset = 0;
    this.pendingBirth = false;
    this.restoreCursor = undefined;
  }

  private async tick(resolvedPath: string | undefined, waterline: number | undefined, generation: number, previousSize?: number): Promise<void> {
    try {
      if (!this.currentPath) {
        let path = (this.followSegments || this.followGenerations) && this.restoreCursor?.path && this.validateRestorePath?.(this.restoreCursor.path)
          ? this.restoreCursor.path : resolvedPath;
        if (!path) {
          if (this.restoreCursor?.path) {
            throw new TranscriptRestoreError(`Transcript restore rejected: resolver did not return ${this.restoreCursor.path}`);
          }
          this.pendingBirth = true;
          return;
        }
        if (this.restoreCursor?.path && this.sameFile(path, this.restoreCursor.path)) path = this.restoreCursor.path;
        if (this.restoreCursor?.path && path !== this.restoreCursor.path) {
          throw new TranscriptRestoreError(`Transcript restore rejected: cursor path ${this.restoreCursor.path} differs from resolved path ${path}`);
        }
        const size = path === resolvedPath ? waterline : this.fileSize(path);
        if (size === undefined) {
          if (this.restoreCursor?.path) {
            throw new TranscriptRestoreError(`Transcript restore rejected: cursor file is unavailable at ${path}`);
          }
          // File not created yet — keep resolving; read from 0 once it appears.
          this.pendingBirth = true;
          return;
        }
        this.currentPath = path;
        if (this.restoreCursor) {
          const restoreOffset = this.restoreCursor.offset;
          if (size < restoreOffset) {
            throw new TranscriptRestoreError(`Transcript restore rejected: ${path} is ${size} bytes, before cursor offset ${restoreOffset}`);
          }
          // Rebuild only the native tool identity set, without publishing old
          // events. A legacy call before the durable cursor can have its modern
          // mirror after it. Chunked reads keep restore memory and I/O bounded.
          if (this.deduplicateTools || this.baselineMapping || this.followGenerations) await this.drain(restoreOffset, generation, true);
          if (generation !== this.generation) return;
          this.offset = restoreOffset;
          this.completedOffset = restoreOffset;
          this.pendingStartOffset = restoreOffset;
          this.pending = []; this.pendingBytes = 0; this.pendingPosition = undefined;
          this.pendingBirth = false;
          this.restoreCursor = undefined;
          // A recovered tailer must replay bytes appended while it was down
          // on its first tick, rather than wait for the next poll.
          await this.drain(size, generation);
          return;
        }
        if ((this.deduplicateTools || this.baselineMapping || this.followGenerations) && !this.pendingBirth) {
          await this.drain(size, generation, true);
          return;
        }
        // Start at END for an existing transcript (never replay history);
        // start at 0 for a file we watched being born.
        this.offset = this.pendingBirth ? 0 : size;
        if (this.pendingBirth) {
          this.completedOffset = 0;
          this.pendingStartOffset = 0;
          this.pending = []; this.pendingBytes = 0; this.pendingPosition = undefined;
        } else {
          // EOF is not necessarily a JSONL boundary: a CLI can be in the
          // middle of writing a multibyte character or its trailing newline.
          // Retain only that unfinished suffix. History before its last
          // newline remains intentionally unobserved, while a later restore
          // resumes at a real complete-line boundary.
          const partial = await this.trailingPartial(path, size, generation);
          if (generation !== this.generation) return;
          this.completedOffset = partial.offset;
          this.pendingStartOffset = partial.offset;
          this.pending = partial.bytes; this.pendingPosition = undefined;
          this.pendingBytes = size - partial.offset;
        }
        const newlyCreated = this.pendingBirth;
        this.pendingBirth = false;
        if (newlyCreated) await this.drain(size, generation);
        return;
      }
      if (this.watchForSwitch) {
        const path = resolvedPath;
        // One file can be reached under two names (a home directory behind a symlink); only another file is a switch.
        if (path && !this.sameFile(path, this.currentPath)) {
          if (this.followGenerations) {
            // A generation can replace an already-unlinked old file, or copy
            // its unfinished UTF-8 suffix as a complete new record. Drain all
            // available complete old lines, then reread the new file from 0.
            if (previousSize !== undefined) await this.drain(previousSize, generation);
            if (generation !== this.generation || waterline === undefined) return;
            this.currentPath = path;
            this.offset = this.completedOffset = this.pendingStartOffset = 0;
            this.pending = []; this.pendingBytes = 0; this.pendingPosition = undefined;
            this.generationRecords.clear();
            for (const receipt of this.receipts) { receipt.path = path; receipt.offset = 0; }
            await this.drain(waterline, generation);
            return;
          }
          if (this.followSegments) {
            await this.drain(previousSize, generation);
            if (generation !== this.generation || this.pendingBytes || waterline === undefined) return;
            this.currentPath = path;
            this.offset = this.completedOffset = this.pendingStartOffset = 0;
            this.pending = []; this.pendingBytes = 0; this.pendingPosition = undefined;
            for (const receipt of this.receipts) { receipt.path = path; receipt.offset = 0; }
            await this.drain(waterline, generation);
            return;
          }
          if (previousSize !== undefined) await this.drain(previousSize, generation);
          if (generation !== this.generation) return;
          this.toolEvents.clear();
          this.resetMapping?.();
          this.currentPath = path;
          if (this.deduplicateTools || this.baselineMapping) {
            this.offset = this.completedOffset = this.pendingStartOffset = 0;
            this.pending = []; this.pendingBytes = 0; this.pendingPosition = undefined;
            await this.drain(waterline ?? 0, generation, true);
            return;
          }
          this.offset = waterline ?? 0;
          const partial = waterline === undefined ? { offset: 0, bytes: [] } : await this.trailingPartial(path, waterline, generation);
          if (generation !== this.generation) return;
          this.completedOffset = this.pendingStartOffset = partial.offset;
          this.pending = partial.bytes; this.pendingPosition = undefined;
          this.pendingBytes = this.offset - partial.offset;
          return;
        }
      }
      await this.drain(waterline, generation);
    } catch (err) {
      if (err instanceof TranscriptRestoreError) this.failure = err;
      // Poll catches transient failures; an explicit final drain must fail so
      // the driver cannot report completion before its records are delivered.
      throw err;
    }
  }

  private async drain(size: number | undefined, generation: number, baseline = false): Promise<void> {
    const path = this.currentPath;
    if (!path) return;
    if (size === undefined) {
      throw new Error('Transcript file became unavailable before its drain completed');
    }
    if (size < this.offset) {
      this.fileEpoch++;
      this.incompleteHistory = true;
      this.toolEvents.clear();
      this.resetMapping?.();
      this.offset = this.completedOffset = this.pendingStartOffset = 0;
      this.pending = []; this.pendingBytes = 0; this.pendingPosition = undefined;
    }
    if (size === this.offset) return;
    const fd = openSync(path, 'r');
    let budget = 0;
    let started = performance.now();
    try {
      const { dev, ino } = fstatSync(fd);
      while (this.offset < size && generation === this.generation) {
        const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, size - this.offset));
        const bytesRead = readSync(fd, buf, 0, buf.length, this.offset);
        if (!bytesRead) throw new Error('Transcript file was truncated during its drain');
        let start = 0;
        while (start < bytesRead) {
          const newline = buf.indexOf(0x0a, start);
          const end = newline >= 0 && newline < bytesRead ? newline : bytesRead;
          if (this.pendingBytes === 0) this.pendingPosition = { path, offset: this.pendingStartOffset, dev, ino, epoch: this.fileEpoch };
          else if (this.pendingPosition?.dev !== dev || this.pendingPosition?.ino !== ino) this.pendingPosition = undefined;
          if (end === bytesRead) {
            this.appendSegment(buf.subarray(start, end));
            this.offset += end - start;
            break;
          }
          const lineOffset = this.pendingStartOffset;
          const position = this.pendingPosition;
          // Only a record split across reads needs a joined buffer.
          let raw: string;
          if (this.pendingBytes) {
            this.appendSegment(buf.subarray(start, end));
            raw = Buffer.concat(this.pending, this.pendingBytes).toString('utf8');
            this.pending = [];
            this.pendingBytes = 0;
          } else {
            raw = buf.toString('utf8', start, end);
          }
          this.pendingPosition = undefined;
          this.offset += end - start + 1;
          this.completedOffset = this.pendingStartOffset = this.offset;
          this.handleLine(raw, lineOffset, baseline, position);
          start = end + 1;
        }
        budget += bytesRead;
        if (budget >= TURN_BYTE_BUDGET || performance.now() - started >= 8) {
          await yieldLoop();
          budget = 0; started = performance.now();
        }
      }
    } finally { closeSync(fd); }
  }

  private appendSegment(bytes: Buffer): void {
    if (this.pendingBytes + bytes.length > MAX_RECORD_BYTES) {
      this.failRecord();
    }
    if (bytes.length) this.pending.push(bytes);
    this.pendingBytes += bytes.length;
  }

  private failRecord(): never {
    this.failure = new Error(`Transcript record exceeds ${MAX_RECORD_BYTES} bytes at offset ${this.pendingStartOffset}`);
    for (const cb of this.callbacks) cb({ type: 'error', data: {
      code: 'transcript_record_too_large', message: this.failure.message, retryable: false,
    } });
    throw this.failure;
  }

  private handleLine(rawLine: string, lineOffset: number, baseline = false, position?: TranscriptPosition): void {
    const line = rawLine.trim();
    if (!line) return;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      this.incompleteHistory = true;
      return; // Ordinary transcript projection can skip a malformed line.
    }
    if (!entry || typeof entry !== 'object') { this.incompleteHistory = true; return; }
    this.lastParsedPosition = position;
    let recordIdentity: string | undefined;
    if (this.followGenerations) {
      const hash = createHash('sha256').update(this.generationRecordKey?.(entry, rawLine) ?? rawLine).digest('hex');
      const occurrence = (this.generationRecords.get(hash) ?? 0) + 1;
      this.generationRecords.set(hash, occurrence);
      if (occurrence <= (this.consumedRecords.get(hash) ?? 0)) return;
      this.consumedRecords.set(hash, occurrence);
      recordIdentity = `${this.generationScope?.() ?? ''}\0${hash}\0${occurrence}`;
    }
    if (!baseline && this.inputText && this.receipts.size) {
      const input = this.inputText(entry);
      if (input !== undefined) {
        const text = normalizeInputText(input);
        const timestamp = this.inputTimestamp ? this.inputTimestamp(entry) : Date.parse((entry as any).timestamp);
        for (const receipt of this.receipts) {
          if ((!receipt.path || receipt.path === this.currentPath)
            && (!receipt.path || lineOffset >= receipt.offset)
            // Without an initial file waterline a late resolver might have
            // found old history. Only a fresh timestamp can prove receipt.
            && (Number.isFinite(timestamp) ? timestamp >= receipt.since - 1000 : receipt.path !== undefined)
            && (receipt.inputMatch ? receipt.inputMatch(text, receipt.prompt) : text === receipt.prompt)) {
            this.onInputReceipt?.(entry);
            receipt.finish();
          }
        }
      }
    }
    let events: NormalizedDriverEvent[] | undefined;
    try {
      this.observeEntry?.(entry as TranscriptEntry, baseline, position);
      events = this.mapEntry(entry as TranscriptEntry, baseline, position);
    } catch {
      return; // A mapper hiccup must not kill the loop.
    }
    if (!events) return;
    for (let eventIndex = 0; eventIndex < events.length; eventIndex++) {
      const ev = events[eventIndex]!;
      if (this.deduplicateTools && (ev.type === 'tool_call' || ev.type === 'tool_result') && typeof ev.data?.id === 'string') {
        const key = `${ev.type}\0${ev.data.id}`;
        if (this.toolEvents.has(key)) continue;
        this.toolEvents.add(key);
      }
      if (baseline) continue;
      // A mapper-chosen identity survives transcript moves; the rest derive theirs from the record.
      const sourceId = ev.sourceId ?? createHash('sha256')
        .update(recordIdentity ?? `${this.currentPath ?? ''}\0${lineOffset}\0${rawLine}`)
        .update('\0')
        .update(String(eventIndex))
        .digest('hex');
      for (const cb of this.callbacks) cb({ ...ev, sourceId } as NormalizedDriverEvent);
    }
  }

  private sameFile(path: string, other: string): boolean {
    if (path === other) return true;
    try {
      const a = statSync(path), b = statSync(other);
      return a.dev === b.dev && a.ino === b.ino;
    } catch { return false; }
  }

  private fileSize(path: string): number | undefined {
    try {
      return statSync(path).size;
    } catch {
      return undefined;
    }
  }

  /** Read bytes after the last newline without replaying complete history. */
  private async trailingPartial(path: string, size: number, generation: number): Promise<{ offset: number; bytes: Buffer[] }> {
    const fd = openSync(path, 'r');
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      let end = size;
      let budget = 0;
      while (end > 0 && generation === this.generation) {
        const start = Math.max(0, end - READ_CHUNK_BYTES);
        const block = Buffer.alloc(end - start);
        const bytesRead = readSync(fd, block, 0, block.length, start);
        const newline = block.subarray(0, bytesRead).lastIndexOf(0x0a);
        const suffix = block.subarray(newline + 1, bytesRead);
        total += suffix.length;
        if (total > MAX_RECORD_BYTES) {
          this.pendingStartOffset = Math.max(0, size - total);
          this.failRecord();
        }
        if (suffix.length) chunks.push(suffix);
        if (newline >= 0) return { offset: start + newline + 1, bytes: chunks.reverse() };
        end = start;
        budget += bytesRead;
        if (budget >= TURN_BYTE_BUDGET) { await yieldLoop(); budget = 0; }
      }
      return { offset: 0, bytes: chunks.reverse() };
    } finally { closeSync(fd); }
  }
}

/** Errors that would otherwise turn a recovery into a silent wrong replay. */
class TranscriptRestoreError extends Error {}
