/**
 * Claude Code transcript tailer.
 *
 * Claude stores sessions at <dataDir>/projects/<projectKey>/<sessionId>.jsonl
 * where dataDir = $CLAUDE_CONFIG_DIR (or ~/.claude) and projectKey = the
 * REALPATH of cwd with every non-[A-Za-z0-9-] char replaced by '-'
 * (realpath-not-lexical rule: a symlinked cwd must resolve to the same key the CLI used).
 * Third-party attribution: see THIRD_PARTY_NOTICES.md.
 *
 * Entry mapping (per dutydeck driver contract):
 *   assistant message.content[]:
 *     thinking block  → { type:'thinking',  data:{ text } }
 *     text block      → { type:'text',      data:{ text } }
 *     tool_use block  → { type:'tool_call', data:{ id, name, input, status:'running' } }
 *   user message.content[]:
 *     tool_result     → { type:'tool_result', data:{ id, status, output } }
 *   system turn_duration → no event; feeds pendingBackgroundWork()
 *                          (see claudePendingBackgroundWork)
 *   system compact_boundary → { type:'status', data:{ state:'compaction', phase:'completed' } }
 *
 * Token usage: every assistant line carries message.usage, and one API message is written once per
 * content block with the same message.id and usage, so usage is de-duplicated by message.id and
 * reported once per turn as status/turn_usage (see tallyUsage / takeTurnUsage). Sub-agent (Task,
 * Explore, workflow) messages are billed too. Claude Code 2.1.x keeps them in separate files under
 * <session>/subagents/ (see claude-subagents.ts), older versions as isSidechain lines of the main
 * transcript; both are counted there even though they produce no events.
 *
 * Sidechain (Task tool internals) lines are skipped. API-error assistant lines
 * are not model output either: the tailer holds the latest one back as the
 * turn's failure reason (see claudeApiError / takeTurnError).
 */
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { NormalizedDriverEvent } from '@dutydeck/shared';
import { claudeProjectDir, type CliPathEnv } from '@dutydeck/cli-adapters/paths';
import { JsonlTailer, type TranscriptCursor, type TrackedSteering, type TranscriptEventSource, type TranscriptPosition, type TranscriptCompactionObservation } from './tail.js';
import { claudeInputText, claudePastedText, normalizeInputText } from './input-receipt.js';
import { ClaudePromptHooks } from './claude-prompt-hook.js';
import { ClaudeSubagentReader } from './claude-subagents.js';
import { ClaudeBackgroundTasks } from './claude-background.js';
import { ClaudeSessionTranscriptLocator, resolveClaudeTranscriptPath } from './claude-locator.js';
import { backgroundFollowupText, claudeEntryHasToolUse, claudePendingBackgroundWork, mapClaudeEntry } from './claude-entry.js';
import { claudeApiError } from './claude-api-error.js';
import { REPORTED_USAGE_IDS_MAX, claudeMessageUsage, claudeUsageUnreadable, type ClaudeMessageUsage } from './claude-usage.js';

export { resolveClaudeTranscriptPath } from './claude-locator.js';
export { claudeEntryHasToolUse, mapClaudeEntry, claudePendingBackgroundWork } from './claude-entry.js';
export { claudeApiError, claudeUsageLimitMayContinue, claudeUsageLimitWithoutContinue } from './claude-api-error.js';
export { claudeMessageUsage } from './claude-usage.js';

export interface ClaudeTranscriptTailerOptions {
  cwd: string;
  nativeSessionPath?: string;
  nativeSession?: () => import('@dutydeck/cli-adapters/claude-terminal').ClaudeNativeSession | undefined;
  onNativeSession?: (source: import('@dutydeck/cli-adapters/claude-terminal').ClaudeNativeSession) => void;
  onNativeSessionSwitch?: () => void;
  /** Explicit transcript path. When given, directory scanning and file
   *  switching are disabled — handy for tests and for callers that already
   *  resolved the session file. */
  transcriptPath?: string;
  /**
   * dutydeck's session id. Required for correctness whenever more than one
   * session may share `cwd`: without it resolution falls back to "newest
   * jsonl in the project dir", which is a sibling session's transcript as
   * often as it is this one's. See resolveClaudeTranscriptPath.
   */
  sessionId?: string;
  /** Poll interval in ms (default 300). */
  pollIntervalMs?: number;
  /** The environment the CLI child was spawned with. Defaults to the current
   *  process env; the driver passes `spawnEnv()` so a `CLAUDE_CONFIG_DIR` that
   *  only the child sees (or only the daemon sees) resolves correctly. */
  env?: CliPathEnv;
}

interface ClaudeCompactionEvidence {
  nativeSessionId: string;
  position: TranscriptPosition;
  armedAt: number;
  nextArmedAt?: number;
  promptId?: string;
  inputParentUuid?: string;
  readonly boundaryUuids?: Set<string>;
}

interface ClaudeCompactionWait extends ClaudeCompactionEvidence {
  observation: TranscriptCompactionObservation;
  readonly commandUuids: Set<string>;
  readonly boundaryUuids: Set<string>;
  finish(outcome?: 'completed' | 'failed', error?: Error): void;
}

interface RetiredCompaction extends ClaudeCompactionEvidence {
  generation: number;
}

const RETIRED_COMPACTIONS_MAX = 64;
const COMPACTION_EVIDENCE_IDS_MAX = 20_000;

/** `removed` and `attached` are the two records Claude leaves for one absorbed message; `own` is its digest when this driver typed it. */
interface QueuedInput { text: string; own: string | undefined; removed?: boolean; attached?: boolean; used?: boolean }
interface SteeredInput { digest: string; entry?: QueuedInput; received: boolean; finish(error?: Error): void }
const steeringDigest = (text: string) => createHash('sha256').update(normalizeInputText(text)).digest('hex').slice(0, 16);

export class ClaudeTranscriptTailer implements TranscriptEventSource {
  private readonly tailer: JsonlTailer;
  private readonly promptHooks = new ClaudePromptHooks();
  private inputCount = 0;
  private readonly locator?: ClaudeSessionTranscriptLocator;
  private backgroundWork = 0;
  private backgroundReported = false;
  private backgroundCountValid = false;
  private nativeScheduleSeen = false;
  private readonly backgroundTasks = new ClaudeBackgroundTasks();
  private observedInputId?: string;
  private readonly memoryCalls = new Map<string, string>();
  private readonly backgroundCallbacks = new Set<(event: NormalizedDriverEvent) => void>();
  private readonly backgroundOffsets = new Map<string, { dev: number; ino: number; offset: number }>();
  private backgroundSnapshot = '';
  private backgroundTimer?: NodeJS.Timeout;
  private backgroundGeneration = 0;
  private backgroundStopped = false;
  /** Latest API error of this turn not yet superseded by model output. */
  private turnError: NormalizedDriverEvent | undefined;
  /** Type of this turn's latest model activity, ranked as the runtime ranks it. */
  private lastActivity: NormalizedDriverEvent['type'] | undefined;
  private inputUuid: string | undefined;
  /** A business input was handed to the terminal and its native record has not been read yet. */
  private awaitingInput = false;
  private readonly inputEntries = new Set<string>();
  /** Records of turns Claude started itself from a session scheduled task (CronCreate). */
  private readonly scheduledEntries = new Set<string>();
  private inputError: NormalizedDriverEvent | undefined;
  private terminalScope = false;
  private turnTerminal = false;
  /** Learned from both historical and live main-thread records. */
  private durationMarkerSeen = false;
  private readonly durationUuids = new Set<string>();
  private durationComplete = false;
  private inputAssistantSeen = false;
  private terminalRevision = 0;
  private terminalPosition: TranscriptPosition | undefined;
  private recoveredInput = false;
  private readonly terminalUuids = new Set<string>();
  private restoringTurn = false;
  /** Human messages Claude queued since the bound input, oldest first. Only this driver's own can continue the turn. */
  private queuedInputs: QueuedInput[] = [];
  /** Digests of messages this driver typed into the turn that no native record has shown yet. */
  private ownInputs: string[] = [];
  /** The latest message this driver typed into the bound turn. It outlives its wait: Claude can still run it afterwards. */
  private steering: SteeredInput | undefined;
  private lostSteering = false;
  private inputContinued?: (text: string) => void;
  private receiptEntry: unknown;
  /** Usage of the API messages seen since the last takeTurnUsage(), by message.id (insertion order = transcript order). */
  private readonly pendingUsage = new Map<string, ClaudeMessageUsage>();
  private readonly reportedUsageIds = new Set<string>();
  private readonly subagents: ClaudeSubagentReader;
  private subagentsBaselined = false;
  private restored = false;
  /** Some usage of the turn could not be read (sub-agent files), so the reading is a lower bound. */
  private usagePartial = false;
  private observedNativeSessionId: string | undefined;
  private compaction: ClaudeCompactionWait | undefined;
  /** Retired waits retain only the structural evidence needed to isolate a late input/boundary. */
  private readonly retiredCompactions = new Map<number, RetiredCompaction>();
  /** Baseline, live and retired /compact receipts are never fresh again. */
  private readonly compactionInputUuids = new Set<string>();
  /** A boundary has exactly one owner; null is a retired or completed tombstone. */
  private readonly compactionBoundaryOwners = new Map<string, ClaudeCompactionWait | null>();
  private compactionEvidenceSaturated = false;

  constructor(opts: ClaudeTranscriptTailerOptions) {
    const explicit = opts.transcriptPath;
    let resolved: string | undefined = opts.nativeSessionPath;
    let nativeId: string | undefined;
    const locator = this.locator = opts.sessionId ? new ClaudeSessionTranscriptLocator(opts.cwd, opts.env, opts.sessionId) : undefined;
    const resolvePath = () => {
      if (explicit) return explicit;
      if (!opts.sessionId && !opts.nativeSession) return resolveClaudeTranscriptPath(opts.cwd, opts.env);
      const source = opts.nativeSession?.();
      if (source) {
        let previousPath = resolved;
        try { if (previousPath) previousPath = realpathSync(previousPath); } catch { /* Missing old files still represent a switch. */ }
        if ((nativeId && nativeId !== source.nativeSessionId) || (previousPath && previousPath !== source.path)) {
          // The driver fences the old attempt before any new-source events.
          opts.onNativeSessionSwitch?.();
        }
        nativeId = source.nativeSessionId;
        resolved = source.path;
        opts.onNativeSession?.(source);
      }
      return resolved ??= locator ? locator.resolve() : resolveClaudeTranscriptPath(opts.cwd, opts.env);
    };
    this.subagents = new ClaudeSubagentReader(resolvePath);
    const memoryRoot = resolve(claudeProjectDir(opts.cwd, opts.env), 'memory') + sep;
    const decorateMemory = (events: NormalizedDriverEvent[] | undefined) => {
      for (const event of events ?? []) {
        if (!['text', 'tool_call', 'tool_result'].includes(event.type) || !this.observedInputId) continue;
        Object.assign(event.data, { nativeSource: 'claude', nativeTurnId: this.observedInputId });
        if (event.type === 'tool_call') {
          const path = event.data.input?.file_path;
          if (['Write', 'Edit'].includes(event.data.name) && typeof path === 'string' && isAbsolute(path) && resolve(path).startsWith(memoryRoot)) {
            this.memoryCalls.set(event.data.id, this.observedInputId);
            event.data.memoryPostprocess = true;
          }
        } else if (event.type === 'tool_result') {
          event.data.memoryPostprocess = event.data.status === 'completed' && this.memoryCalls.get(event.data.id) === this.observedInputId;
          this.memoryCalls.delete(event.data.id);
        }
      }
      return events;
    };
    this.tailer = new JsonlTailer({
      resolvePath,
      baselineMapping: true,
      mapEntry: (entry, baseline, position) => {
        const backgroundChanged = this.backgroundTasks.observe(entry, position);
        if (entry?.turnOrigin === 'scheduled' || entry?.subtype === 'scheduled_task_fire' ||
          Array.isArray(entry?.message?.content) && entry.message.content.some((block: any) => block.type === 'tool_use' && block.name === 'CronCreate')) this.nativeScheduleSeen = true;
        const nativeInput = claudeInputText(entry) !== undefined && entry.isSidechain !== true;
        const notification = entry.turnOrigin === 'task_notification' || entry.origin?.kind === 'task-notification';
        if (nativeInput) this.inputCount++;
        if (nativeInput && !notification) { this.observedInputId = entry.uuid; this.memoryCalls.clear(); this.backgroundReported = false; }
        // A scheduled-task turn answers no business input: its prose is a
        // run-level follow-up, and it neither confirms, scopes nor ends a receipt.
        if (this.observeScheduledTurn(entry, nativeInput && !notification)) {
          if (baseline) return undefined;
          this.tallyUsage(entry);
          const events: NormalizedDriverEvent[] = backgroundFollowupText(entry);
          if (backgroundChanged) {
            const data = this.backgroundStatus();
            this.backgroundSnapshot = JSON.stringify(data);
            events.unshift({ type: 'status', data });
          }
          return events.length > 0 ? events : undefined;
        }
        const reportedBackground = claudePendingBackgroundWork(entry);
        if (reportedBackground !== undefined) {
          this.durationMarkerSeen = true;
          if (typeof entry.uuid === 'string') {
            const replay = this.durationUuids.has(entry.uuid);
            this.durationUuids.add(entry.uuid);
            if (replay && !baseline) return backgroundChanged ? [{ type: 'status', data: this.backgroundStatus() }] : undefined;
          }
          this.backgroundCountValid = [entry.pendingBackgroundAgentCount, entry.pendingWorkflowCount].every(count =>
            count === undefined || Number.isSafeInteger(count) && count >= 0);
          this.backgroundReported = true;
          if (baseline) this.backgroundWork = reportedBackground;
        }
        if (baseline) { decorateMemory(mapClaudeEntry(entry)); return undefined; }
        // Another input's answer is not this turn's usage.
        if (!this.receiptEntry || this.terminalScope) this.tallyUsage(entry);
        const previousCount = this.backgroundWork;
        const observedCount = this.backgroundCountValid ? reportedBackground : undefined;
        const backgroundEvent: NormalizedDriverEvent | undefined = backgroundChanged
          || observedCount !== undefined && (observedCount > 0 || previousCount > 0)
          ? { type: 'status', data: this.backgroundStatus(observedCount) }
          : undefined;
        if (backgroundEvent) this.backgroundSnapshot = JSON.stringify(backgroundEvent.data);
        // Native background follow-ups belong to their launch, never to the
        // business input that happens to be active when the notice arrives.
        // Their answers surface as run-level events outside every turn result.
        if (this.backgroundTasks.isNotificationContinuation() && this.backgroundWork === 0 && (!this.terminalScope || !!this.inputUuid)) {
          const events = [...(backgroundEvent ? [backgroundEvent] : []), ...backgroundFollowupText(entry)];
          return events.length > 0 ? events : undefined;
        }
        // A recovery cursor is captured before submission. Its first fresh
        // business input supplies the same boundary as an exact live receipt.
        if (this.restoringTurn && nativeInput && !notification) {
          this.bindInput(entry); this.restoringTurn = false; this.recoveredInput = true;
        } else if (nativeInput && !notification && entry !== this.receiptEntry) {
          // Claude's own "[Request interrupted by user]" record closes the scope before the queue runs, so an open scope is not required.
          if (this.takeContinuation(entry)) {
            const recovered = this.recoveredInput;
            this.bindInput(entry); this.recoveredInput = recovered;
            this.inputContinued?.(claudeInputText(entry)!);
          } else if (!this.sharesNativeTurn(entry)) {
            if (this.ownInputs.length) this.lostSteering = true;
            this.terminalScope = false; this.turnTerminal = false; this.recoveredInput = false;
          }
        }
        // A newer human input closes this receipt's output scope. The driver
        // may still be draining its previous screen; never attach the new
        // input's answer or failure to that original Attempt.
        if (this.receiptEntry && !this.terminalScope) {
          this.inputEntries.clear();
          return backgroundEvent ? [backgroundEvent] : undefined;
        }
        if (this.inputUuid && entry.isSidechain !== true && typeof entry.uuid === 'string'
          && (this.inputEntries.has(entry.parentUuid)
            // Some native dialects omit parentUuid on every record. Their
            // physical user boundary scopes output; a parentless duration
            // still needs this input's assistant evidence before it can end it.
            || (this.terminalScope && entry.parentUuid === undefined && this.observedInputId === this.inputUuid
              && (entry.type === 'assistant' || (reportedBackground !== undefined && this.inputAssistantSeen))))) {
          this.inputEntries.add(entry.uuid);
        }
        const pending = reportedBackground;
        if (pending !== undefined) this.backgroundWork = pending;
        const synthetic = entry.message?.model === '<synthetic>';
        const terminal = pending === 0 || (entry.type === 'assistant'
          && ((!synthetic && !this.durationMarkerSeen && ['end_turn', 'stop_sequence'].includes(entry.message?.stop_reason))
            // Claude gives up at the output limit without writing a duration marker.
            || (synthetic && !claudeEntryHasToolUse(entry)
              && (entry.isApiErrorMessage !== true || entry.error === 'max_output_tokens'))));
        const bound = this.terminalScope && entry.isSidechain !== true
          && (this.inputUuid ? this.inputEntries.has(entry.uuid)
            : entry.parentUuid === undefined || this.inputEntries.has(entry.parentUuid));
        // Legacy inputs can lack UUIDs. Keep their fresh non-terminal chain,
        // but never let an unrelated terminal introduce its own ancestry.
        if (this.terminalScope && !this.inputUuid && entry.isSidechain !== true && typeof entry.uuid === 'string' && (!terminal || bound)) {
          this.inputEntries.add(entry.uuid);
        }
        if (bound) {
          if (entry.type === 'assistant') this.inputAssistantSeen = true;
          if (pending !== undefined) this.durationComplete = true;
          else if (entry.type === 'assistant') this.durationComplete = false;
          if (notification || (pending !== undefined && pending > 0)) this.turnTerminal = false;
          else if (terminal) {
            const uuid = typeof entry.uuid === 'string' ? entry.uuid : undefined;
            if (uuid ? !this.terminalUuids.has(uuid) : !this.turnTerminal) {
              this.terminalRevision++; this.terminalPosition = position;
            }
            if (uuid) this.terminalUuids.add(uuid);
            this.turnTerminal = true;
          } else if (entry.type === 'assistant') {
            this.turnTerminal = false;
          }
        }
        const apiError = claudeApiError(entry);
        if (apiError) {
          // In marker dialects a Stop hook can fail after partial text. Keep
          // that failure on this input until its complete turn boundary.
          // Legacy dialects retain their existing last-text compatibility.
          if (!this.inputUuid || this.inputEntries.has(entry.uuid)) {
            // An answer Claude gave up on at the output limit always follows text and is never complete.
            this.turnError = !this.durationMarkerSeen && this.lastActivity === 'text' && entry.error !== 'max_output_tokens' ? undefined : apiError;
            this.inputError = this.inputUuid ? this.turnError : undefined;
          }
          return undefined;
        }
        // Before it records a new input, Claude closes an interrupted turn with a
        // synthetic "No response requested." record. That belongs to the earlier
        // turn; it is no failure of the input still being submitted.
        if ((this.awaitingInput || this.restoringTurn) && entry.type === 'assistant' && entry.message?.model === '<synthetic>') {
          return backgroundEvent ? [backgroundEvent] : undefined;
        }
        const events = decorateMemory(mapClaudeEntry(entry));
        const activity = events?.filter(event => ['text', 'thinking', 'tool_call', 'tool_result'].includes(event.type)).at(-1);
        if (activity) {
          // The model carried on, so that error no longer explains the turn's end.
          this.turnError = undefined; this.inputError = undefined;
          this.lastActivity = activity.type;
        }
        return backgroundEvent ? [...events ?? [], backgroundEvent] : events;
      },
      observeEntry: (entry, baseline, position) => {
        this.promptHooks.observe(entry, baseline);
        if (!baseline) this.observeQueuedInput(entry);
        this.observeCompaction(entry, baseline, position);
      },
      inputText: claudeInputText,
      onInputReceipt: entry => {
        this.bindInput(entry);
      },
      pollIntervalMs: opts.pollIntervalMs,
      watchForSwitch: !explicit,
      resetMapping: () => {
        this.terminalScope = false; this.turnTerminal = false; this.terminalUuids.clear();
        this.terminalPosition = undefined; this.recoveredInput = false;
        this.inputUuid = undefined; this.inputEntries.clear(); this.receiptEntry = undefined; this.restoringTurn = false;
        this.scheduledEntries.clear();
        this.resetSteering();
        this.resetCompactionEvidence();
      },
    });
  }

  compactionNativeSession(): string | undefined { return this.observedNativeSessionId; }

  waitForCompaction(observation: TranscriptCompactionObservation): Promise<'completed' | 'failed'> {
    if (this.compaction) return Promise.reject(new Error('Another compaction maintenance generation is already active'));
    if (this.compactionEvidenceSaturated || this.retiredCompactions.size >= RETIRED_COMPACTIONS_MAX) {
      return Promise.reject(new Error('Claude compaction evidence capacity exhausted; start a new session before compacting'));
    }
    if (!observation.position || observation.nativeSessionId !== this.observedNativeSessionId) {
      return Promise.reject(new Error('Claude compaction evidence is unavailable for this native session'));
    }
    const armedAt = Date.now();
    for (const retired of this.retiredCompactions.values()) retired.nextArmedAt ??= armedAt;
    return new Promise((resolve, reject) => {
      const wait: ClaudeCompactionWait = {
        observation, nativeSessionId: observation.nativeSessionId, position: observation.position!, armedAt,
        commandUuids: new Set(), boundaryUuids: new Set(),
        finish: (outcome, error) => {
          if (this.compaction !== wait) return;
          this.compaction = undefined;
          observation.signal.removeEventListener('abort', abort);
          for (const uuid of wait.boundaryUuids) this.compactionBoundaryOwners.set(uuid, null);
          if (error && (wait.promptId || observation.submitted?.() === true) && wait.boundaryUuids.size === 0) {
            if (this.retiredCompactions.size >= RETIRED_COMPACTIONS_MAX) this.compactionEvidenceSaturated = true;
            else this.retiredCompactions.set(observation.generation, {
              generation: observation.generation, nativeSessionId: wait.nativeSessionId, position: wait.position,
              armedAt: wait.armedAt, nextArmedAt: wait.nextArmedAt, promptId: wait.promptId,
              inputParentUuid: wait.inputParentUuid,
            });
          }
          if (error) reject(error); else resolve(outcome!);
        },
      };
      const abort = () => wait.finish(undefined, observation.signal.reason instanceof Error ? observation.signal.reason : new Error('Compaction maintenance cancelled'));
      this.compaction = wait;
      observation.signal.addEventListener('abort', abort, { once: true });
      if (observation.signal.aborted) abort();
    });
  }

  /** Maintenance records are claimed by one generation. Ambiguous structural
   * evidence stays unowned and the active driver wait retains its normal timeout. */
  private observeCompaction(entry: any, baseline: boolean, position: TranscriptPosition | undefined): void {
    const native = typeof entry?.sessionId === 'string' ? entry.sessionId : typeof entry?.session_id === 'string' ? entry.session_id : undefined;
    if (native) this.observedNativeSessionId = native;
    const inputText = claudeInputText(entry);
    const compactInputUuid = inputText === '/compact' && typeof entry?.uuid === 'string' && entry.uuid ? entry.uuid : undefined;
    const replayedInput = compactInputUuid !== undefined && this.compactionInputUuids.has(compactInputUuid);
    if (compactInputUuid && !replayedInput) {
      if (this.compactionInputUuids.size >= COMPACTION_EVIDENCE_IDS_MAX) {
        this.compactionEvidenceSaturated = true;
        if (!baseline) this.compaction?.finish('failed');
      } else this.compactionInputUuids.add(compactInputUuid);
    }
    if (baseline && entry?.type === 'system' && entry.subtype === 'compact_boundary' && typeof entry.uuid === 'string') {
      if (!this.compactionBoundaryOwners.has(entry.uuid)) {
        if (this.compactionBoundaryOwners.size >= COMPACTION_EVIDENCE_IDS_MAX) this.compactionEvidenceSaturated = true;
        else this.compactionBoundaryOwners.set(entry.uuid, null);
      }
    }
    if (baseline) return;

    // A summary is structural evidence, never a newer business input. Its
    // parent boundary alone determines ownership; promptId must match as well.
    if (entry.isCompactSummary === true) {
      const owner = typeof entry.parentUuid === 'string' ? this.compactionBoundaryOwners.get(entry.parentUuid) : undefined;
      if (owner && owner === this.compaction && entry.promptId === owner.promptId) owner.finish('completed');
      return;
    }

    if (entry.type === 'system' && entry.subtype === 'compact_boundary') {
      if (entry.compactMetadata?.trigger !== 'manual' || typeof entry.uuid !== 'string' || this.compactionBoundaryOwners.has(entry.uuid)) return;
      const candidates: ClaudeCompactionEvidence[] = [];
      if (this.compaction && this.canClaimCompactionBoundary(this.compaction, entry, position, native)) candidates.push(this.compaction);
      for (const retired of this.retiredCompactions.values()) {
        if (this.canClaimCompactionBoundary(retired, entry, position, native)) candidates.push(retired);
      }
      if (candidates.length !== 1) return;
      const owner = candidates[0]!;
      if (this.compactionBoundaryOwners.size >= COMPACTION_EVIDENCE_IDS_MAX) {
        this.compactionEvidenceSaturated = true;
        if (owner === this.compaction) this.compaction?.finish('failed');
        return;
      }
      if (owner === this.compaction) {
        this.compaction!.boundaryUuids.add(entry.uuid);
        this.compactionBoundaryOwners.set(entry.uuid, this.compaction!);
      } else {
        this.compactionBoundaryOwners.set(entry.uuid, null);
        this.retiredCompactions.delete((owner as RetiredCompaction).generation);
      }
      return;
    }

    const content = entry.message?.content;
    if (typeof content === 'string' && content.includes('<command-name>/compact</command-name>')) {
      if (this.compaction?.promptId === entry.promptId && typeof entry.uuid === 'string') this.compaction!.commandUuids.add(entry.uuid);
      return;
    }
    if (entry.type === 'system' && entry.subtype === 'local_command' && this.compaction?.commandUuids.has(entry.parentUuid)) {
      if (typeof entry.content === 'string' && entry.content.includes('Not enough messages to compact.')) this.compaction!.finish('failed');
      return;
    }

    if (inputText === undefined || replayedInput) return;
    const timestamp = Date.parse(entry.timestamp);
    if (inputText !== '/compact') {
      if (this.compaction && this.compactionRecordInGeneration(this.compaction, position, native, timestamp)) {
        this.compaction.finish('failed');
      }
      return;
    }
    const candidates: ClaudeCompactionEvidence[] = [];
    if (this.compaction && this.canClaimCompactionInput(this.compaction, position, native, timestamp)) candidates.push(this.compaction);
    for (const retired of this.retiredCompactions.values()) {
      if (this.canClaimCompactionInput(retired, position, native, timestamp)) candidates.push(retired);
    }
    if (candidates.length !== 1) return;
    const owner = candidates[0]!;
    if (typeof entry.promptId !== 'string' || !entry.promptId || typeof entry.uuid !== 'string' || !entry.uuid) {
      if (owner === this.compaction) {
        this.compaction!.finish('failed');
      } else this.retiredCompactions.delete((owner as RetiredCompaction).generation);
      return;
    }
    owner.promptId = entry.promptId;
    owner.inputParentUuid = typeof entry.parentUuid === 'string' ? entry.parentUuid : undefined;
  }

  private compactionRecordInGeneration(wait: ClaudeCompactionEvidence, position: TranscriptPosition | undefined,
    native: string | undefined, timestamp: number): boolean {
    const start = wait.position;
    return !!position && position.path === start.path && position.dev === start.dev && position.ino === start.ino
      && position.epoch === start.epoch && position.offset >= start.offset && native === wait.nativeSessionId
      && Number.isFinite(timestamp) && timestamp >= wait.armedAt - 1_000
      && (wait.nextArmedAt === undefined || timestamp < wait.nextArmedAt);
  }

  private canClaimCompactionInput(wait: ClaudeCompactionEvidence, position: TranscriptPosition | undefined,
    native: string | undefined, timestamp: number): boolean {
    if (wait === this.compaction && timestamp <= wait.armedAt) {
      for (const retired of this.retiredCompactions.values()) {
        if (!retired.promptId && retired.nativeSessionId === native && timestamp >= retired.armedAt - 1_000) {
          // An input at the rearming millisecond may be delayed old evidence.
          // Leave it unowned rather than letting the active generation adopt it.
          return false;
        }
      }
    }
    return !wait.promptId && this.compactionRecordInGeneration(wait, position, native, timestamp);
  }

  private canClaimCompactionBoundary(wait: ClaudeCompactionEvidence, entry: any, position: TranscriptPosition | undefined,
    native: string | undefined): boolean {
    const alreadyHasBoundary = (wait.boundaryUuids?.size ?? 0) > 0;
    return !!wait.promptId && typeof wait.inputParentUuid === 'string' && entry.logicalParentUuid === wait.inputParentUuid
      && !alreadyHasBoundary && this.compactionRecordInGeneration(wait, position, native, Date.parse(entry.timestamp));
  }

  trackSteering(text: string, signal: AbortSignal): TrackedSteering {
    this.steering?.finish(new Error('Superseded by a newer steered message'));
    const digest = steeringDigest(text);
    const steering: SteeredInput = { digest, received: false, finish: () => {} };
    this.steering = steering;
    this.ownInputs.push(digest);
    const joined = new Promise<void>((resolve, reject) => {
      const abort = () => steering.finish(signal.reason instanceof Error ? signal.reason : new Error('Steering cancelled'));
      steering.finish = error => { signal.removeEventListener('abort', abort); if (error) reject(error); else resolve(); };
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
    return {
      digest, joined,
      get queued() { return !!steering.entry && !steering.entry.removed; },
      get received() { return steering.received; },
      forget: () => {
        if (!this.takeOwn(digest) && steering.entry) steering.entry.own = undefined;
        if (this.steering === steering) this.steering = undefined;
      },
    };
  }
  hasOpenInput(): boolean { return this.terminalScope; }
  hasQueuedInput(): boolean { return this.queuedInputs.some(input => input.own && !input.used && !input.removed); }
  unusedSteering(): string[] { return this.queuedInputs.flatMap(input => input.own && !input.used ? [input.own] : []); }
  steeringLost(): boolean { return this.lostSteering; }
  onInputContinued(cb: (text: string) => void): void { this.inputContinued = cb; }
  isBackgroundShell(id: string): boolean { return this.backgroundTasks.isShell(id); }

  /**
   * Claude Code (2.1.295–2.1.357) records a message typed during a turn as `queue-operation/enqueue`, then either
   * `remove` with `absorbed_mid_turn` plus a `queued_command` attachment, or a content-free `dequeue` followed by an
   * ordinary user record that starts its own native turn. Background notices and scheduled prompts share the queue.
   */
  private observeQueuedInput(entry: any): void {
    if (entry?.isSidechain === true) return;
    const attached = entry?.type === 'attachment' && entry.attachment?.type === 'queued_command' && entry.attachment.commandMode === 'prompt';
    // A prompt Claude queued for itself ends as a user record of its own origin, never as this turn's input.
    const ownPrompt = entry?.type === 'user' && typeof entry.turnOrigin === 'string' && entry.turnOrigin !== 'human';
    const raw = entry?.type === 'queue-operation' ? entry.content : attached ? entry.attachment.prompt : ownPrompt ? entry.message?.content : undefined;
    if (typeof raw !== 'string' || raw.trimStart().startsWith('<task-notification>')) return;
    const text = normalizeInputText(claudePastedText(raw));
    if (entry.operation === 'enqueue') {
      if (this.steering) this.steering.received = true;
      if (!this.terminalScope) return;
      const input: QueuedInput = { text, own: this.takeOwn(steeringDigest(text)) };
      this.queuedInputs.push(input);
      if (this.steering && !this.steering.entry && input.own === this.steering.digest) this.steering.entry = input;
      return;
    }
    if (ownPrompt) { const input = this.waitingInput(text); if (input) input.used = true; return; }
    // One absorbed message leaves two records, a `remove` and an attachment: both belong to the same queue entry.
    const input = this.queuedInputs.find(item => item.text === text && !(attached ? item.attached : item.removed) && (!item.used || item.removed || item.attached));
    if (!input) return;
    if (attached) input.attached = true; else input.removed = true;
    // With neither, it was taken back into the composer: no longer Claude's, and no evidence of what happened to it.
    if (attached || entry.reason === 'absorbed_mid_turn') input.used = true;
    if (input.used) this.joinSteering(input);
  }

  /** The oldest queued message with this text that Claude still holds. */
  private waitingInput(text: string): QueuedInput | undefined {
    return this.queuedInputs.find(item => item.text === text && !item.used && !item.removed);
  }
  private takeOwn(digest: string): string | undefined {
    const index = this.ownInputs.indexOf(digest);
    return index < 0 ? undefined : this.ownInputs.splice(index, 1)[0];
  }

  /** A new native input continues the bound one only when this driver typed it; a person's own next message is a turn of its own. */
  private takeContinuation(entry: any): boolean {
    const text = normalizeInputText(claudeInputText(entry)!);
    if (this.steering) this.steering.received = true;
    const queued = this.waitingInput(text);
    if (queued) { queued.used = true; this.joinSteering(queued); return !!queued.own; }
    // It reached an already idle composer: Claude ran it without queueing it first.
    const digest = this.takeOwn(steeringDigest(text));
    if (digest && this.steering?.digest === digest) this.joinSteering();
    return !!digest;
  }

  /** Claude hands everything waiting in its queue to one native turn: input chained onto the bound one before any answer shares that answer. */
  private sharesNativeTurn(entry: any): boolean {
    return this.terminalScope && !this.turnTerminal && !this.inputAssistantSeen && entry.promptSource === 'queued' && this.inputEntries.has(entry.parentUuid);
  }

  private joinSteering(input?: QueuedInput): void {
    if (!this.steering || input && this.steering.entry !== input) return;
    this.steering.finish();
    this.steering = undefined;
  }

  private resetSteering(): void {
    this.queuedInputs = []; this.ownInputs = []; this.lostSteering = false;
    this.steering?.finish(new Error('Transcript stopped before the steered message was used'));
    this.steering = undefined;
  }

  private resetCompactionEvidence(): void {
    this.retiredCompactions.clear();
    this.compactionInputUuids.clear();
    this.compactionBoundaryOwners.clear();
    this.compactionEvidenceSaturated = false;
  }

  /**
   * Whether `entry` belongs to a turn Claude started by itself rather than for
   * a business input. Claude Code 2.1.318 writes a session scheduled task's
   * prompt as a meta `user` record with `turnOrigin: 'scheduled'` (after a
   * `system/scheduled_task_fire` record). After a claude.ai usage limit resets,
   * Claude Code (2.1.234+, subscription login) continues the limited turn with
   * a meta `user` record with `turnOrigin: 'auto_continuation'`; that shape is
   * inferred from 2.1.325 binary strings, not captured. Claude also tags a
   * dialog answer given inside a running turn that way, so it counts only when
   * no receipt is open (none bound, or the bound one already ended). The turn's
   * own records descend from the prompt by `parentUuid`; a business input ends
   * the chain even when Claude parents it on the turn's last record.
   */
  private observeScheduledTurn(entry: any, businessInput: boolean): boolean {
    if (entry?.isSidechain === true || businessInput || typeof entry?.uuid !== 'string') return false;
    const scheduled = (entry.type === 'user' && (entry.turnOrigin === 'scheduled'
        || (entry.turnOrigin === 'auto_continuation' && entry.isMeta === true && (!this.terminalScope || this.turnTerminal))))
      || (typeof entry.parentUuid === 'string' && this.scheduledEntries.has(entry.parentUuid));
    if (!scheduled) return false;
    this.scheduledEntries.add(entry.uuid);
    while (this.scheduledEntries.size > 20_000) this.scheduledEntries.delete(this.scheduledEntries.values().next().value!);
    return true;
  }

  start(): void {
    this.backgroundStopped = false;
    if (!this.subagentsBaselined) {
      this.subagentsBaselined = true;
      // A restored tailer cannot tell which sub-agent records the recovered turn already wrote.
      this.subagents.baseline(this.restored);
    }
    this.tailer.start();
    this.backgroundSnapshot = JSON.stringify(this.backgroundStatus());
    this.backgroundTimer ??= setInterval(() => { this.refreshBackgroundTasks(); }, 1_000);
    this.backgroundTimer.unref();
  }
  async flush(): Promise<void> {
    const generation = this.backgroundGeneration;
    await this.tailer.flush();
    if (generation === this.backgroundGeneration) this.refreshBackgroundTasks();
  }
  private backgroundStatus(reported = this.backgroundCountValid ? this.backgroundWork : 0) {
    const snapshot = this.backgroundTasks.snapshot();
    return {
      ...snapshot,
      count: Math.max(snapshot.count, reported),
      ...(this.terminalScope && this.inputUuid && snapshot.nativeInputId === this.inputUuid
        ? { receiptInputId: this.inputUuid } : {})
    };
  }

  private refreshBackgroundTasks(): void {
    if (this.backgroundStopped) return;
    // /clear changes the main transcript. Read only native stop notices for
    // task identities already owned here; never follow another session's text.
    const path = this.tailer.checkpoint().path;
    if (path && this.backgroundTasks.snapshot().count) {
      try {
        for (const name of readdirSync(dirname(path)).filter(name => name.endsWith('.jsonl')).slice(-40)) {
          const sibling = join(dirname(path), name); if (sibling === path) continue;
          const observed = statSync(sibling), old = this.backgroundOffsets.get(sibling);
          if (observed.size > 4 * 1024 * 1024) continue;
          if (old && old.dev === observed.dev && old.ino === observed.ino && old.offset === observed.size) continue;
          const fd = openSync(sibling, 'r');
          let bytes: Buffer, offset: number, stat: ReturnType<typeof fstatSync>;
          try {
            stat = fstatSync(fd);
            if (stat.size > 4 * 1024 * 1024) continue;
            offset = old && old.dev === stat.dev && old.ino === stat.ino && old.offset <= stat.size ? old.offset : 0;
            bytes = Buffer.allocUnsafe(stat.size - offset);
            let read = 0;
            while (read < bytes.length) {
              const count = readSync(fd, bytes, read, bytes.length - read, offset + read);
              if (!count) break;
              read += count;
            }
            // A concurrent truncation invalidates this cursor, including any partial line.
            if (fstatSync(fd).size < stat.size) { this.backgroundOffsets.delete(sibling); continue; }
            bytes = bytes.subarray(0, read);
          } finally { closeSync(fd); }
          const end = bytes.lastIndexOf(10);
          // Only decode complete lines: a split UTF-8 character is reread as bytes next time.
          this.backgroundOffsets.set(sibling, { dev: stat.dev, ino: stat.ino, offset: offset + end + 1 });
          if (end < 0) continue;
          let lineOffset = offset;
          for (const line of bytes.subarray(0, end).toString('utf8').split('\n')) {
            const entryPosition: TranscriptPosition = { path: sibling, offset: lineOffset, dev: stat.dev, ino: stat.ino, epoch: 0 };
            lineOffset += Buffer.byteLength(line) + 1;
            // Only these three record shapes are read below; skip parsing every other line of the sibling.
            if (!line.includes('queue-operation') && !line.includes('task_notification') && !line.includes('task-notification')) continue;
            try {
              // Keep the native timestamp and source record: a late sibling
              // stop belongs to its own run, not to when this scan found it.
              this.backgroundTasks.observeLifecycle(JSON.parse(line), entryPosition);
            } catch { /* Unknown records cannot change lifecycle state. */ }
          }
        }
      } catch { /* Clear does not authorize guessing another transcript's output. */ }
    }
    const data = this.backgroundStatus(), snapshot = JSON.stringify(data);
    if (data.tasks.length > 0 && snapshot !== this.backgroundSnapshot) {
      this.backgroundSnapshot = snapshot;
      for (const callback of this.backgroundCallbacks) callback({ type: 'status', data });
    }
  }
  checkpoint(): TranscriptCursor { return this.tailer.checkpoint(); }
  restore(cursor: TranscriptCursor, steered: readonly string[] = []): void {
    this.tailer.restore(cursor);
    this.resetSteering(); this.ownInputs = [...steered];
    this.restored = true;
    this.terminalScope = false; this.turnTerminal = false; this.terminalUuids.clear(); this.restoringTurn = true;
  }
  stop(): void { this.compaction?.finish(undefined, new Error('Transcript stopped before compaction completed')); this.backgroundStopped = true; this.backgroundGeneration++; this.backgroundOffsets.clear(); if (this.backgroundTimer) clearInterval(this.backgroundTimer); this.backgroundTimer = undefined; this.tailer.stop(); }
  onEvent(cb: (e: NormalizedDriverEvent) => void): void { this.tailer.onEvent(cb); this.backgroundCallbacks.add(cb); }
  onProgress(cb: () => void): void { this.tailer.onProgress(cb); }
  waitForInput(prompt: string, signal: AbortSignal): Promise<void> {
    this.terminalScope = false; this.turnTerminal = false; this.terminalUuids.clear(); this.restoringTurn = false;
    this.receiptEntry = undefined; this.resetSteering();
    this.inputUuid = undefined; this.inputEntries.clear(); this.inputError = undefined;
    this.awaitingInput = true;
    this.locator?.wake();
    return this.tailer.waitForInput(prompt, signal);
  }
  waitForPromptHooks(submission: Parameters<ClaudePromptHooks['wait']>[0], signal: AbortSignal) { return this.promptHooks.wait(submission, signal); }
  submittedInputs(): number { return this.inputCount; }
  backgroundWorkCleared(): boolean { return this.tailer.hasCompleteHistory() && !this.nativeScheduleSeen && this.backgroundCountValid && this.backgroundReported && this.pendingBackgroundWork() === 0 && this.backgroundTasks.cleared(); }
  pendingBackgroundWork(): number { return Math.max(this.backgroundWork, this.backgroundReported ? this.backgroundTasks.snapshot().count : 0); }
  hasIndependentBackgroundWork(): boolean { return this.backgroundWork === 0 && this.backgroundTasks.independent(); }
  get requiresTurnTerminal(): boolean { return this.durationMarkerSeen && this.terminalScope && !this.durationComplete; }
  hasTurnTerminal(): boolean { return this.turnTerminal; }
  turnTerminalRevision(): number { return this.terminalRevision; }
  captureWatermark(): TranscriptPosition | undefined { return this.tailer.captureWatermark(); }
  hasTurnTerminalAfter(watermark: TranscriptPosition): boolean {
    const terminal = this.terminalPosition, current = this.captureWatermark();
    return this.turnTerminal && !!terminal && !!current
      && [terminal, current].every(position => position.path === watermark.path
        && position.dev === watermark.dev && position.ino === watermark.ino && position.epoch === watermark.epoch
        && position.offset >= watermark.offset);
  }
  hasRecoveredInput(): boolean { return this.recoveredInput && this.terminalScope; }
  private bindInput(entry: any): void {
    this.receiptEntry = entry; this.awaitingInput = false;
    this.durationComplete = false; this.inputAssistantSeen = false;
    this.terminalPosition = undefined; this.recoveredInput = false;
    this.terminalScope = true; this.turnTerminal = false; this.terminalUuids.clear();
    this.inputUuid = typeof entry.uuid === 'string' ? entry.uuid : undefined;
    this.inputEntries.clear();
    this.lastActivity = undefined; this.turnError = undefined; this.inputError = undefined;
    if (this.inputUuid) this.inputEntries.add(this.inputUuid);
  }
  resetBackgroundWork(): void { this.backgroundWork = 0; this.backgroundReported = false; }
  /** False for a record that should have carried usage but did not. */
  private tallyUsage(entry: any): boolean {
    const usage = claudeMessageUsage(entry);
    if (!usage) return !claudeUsageUnreadable(entry);
    // A message is first written with all-zero usage before its real reading arrives; it counts once it has one,
    // so a turn that ends in between does not report it as zero and then ignore the real reading.
    if (this.reportedUsageIds.has(usage.id) || !(usage.inputTokens || usage.outputTokens || usage.cacheReadTokens || usage.cacheWriteTokens)) return true;
    const previous = this.pendingUsage.get(usage.id);
    // Lines of one message repeat the same usage; a streamed partial line can carry a smaller output count.
    this.pendingUsage.set(usage.id, previous ? {
      model: usage.model ?? previous.model,
      inputTokens: Math.max(previous.inputTokens, usage.inputTokens), outputTokens: Math.max(previous.outputTokens, usage.outputTokens),
      cacheReadTokens: Math.max(previous.cacheReadTokens, usage.cacheReadTokens), cacheWriteTokens: Math.max(previous.cacheWriteTokens, usage.cacheWriteTokens),
    } : usage);
    return true;
  }
  /**
   * Token usage of every API message read since the previous call, as one status/turn_usage reading in the
   * same shape the ACP driver reports (the usageRef is the last message id, so re-reading the same records
   * after a restore is not counted twice). Sub-agent files are read here, so the reading covers what they
   * recorded since the previous call. `breakdown` is the total; when several models took part (a sub-agent on
   * another model) `model` names them together and `byModel` splits the total so each can be priced at its own rate.
   * `partial` is set when part of the usage could not be read (a sub-agent file failed or was not understood).
   * Undefined when the transcript showed no usage: the caller then records the turn as unavailable, never as zero.
   */
  takeTurnUsage(): NormalizedDriverEvent | undefined {
    if (!this.subagents.read(entry => this.tallyUsage(entry))) this.usagePartial = true;
    const partial = this.usagePartial;
    this.usagePartial = false;
    if (!this.pendingUsage.size) return undefined;
    const messages = [...this.pendingUsage.entries()];
    this.pendingUsage.clear();
    for (const [id] of messages) this.reportedUsageIds.add(id);
    while (this.reportedUsageIds.size > REPORTED_USAGE_IDS_MAX) this.reportedUsageIds.delete(this.reportedUsageIds.values().next().value as string);
    const breakdown = (list: ClaudeMessageUsage[]) => {
      const sum = (key: keyof Omit<ClaudeMessageUsage, 'model'>) => list.reduce((total, usage) => total + usage[key], 0);
      return { inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'), cachedReadTokens: sum('cacheReadTokens'), cachedWriteTokens: sum('cacheWriteTokens') };
    };
    const byModel = new Map<string, ClaudeMessageUsage[]>();
    for (const [, usage] of messages) {
      const model = usage.model ?? '', group = byModel.get(model);
      if (group) group.push(usage);
      else byModel.set(model, [usage]);
    }
    const models = [...byModel.keys()].filter(Boolean).sort();
    return {
      type: 'status',
      data: {
        state: 'turn_usage', usageRef: `claude:${messages.at(-1)![0]}`,
        ...(models.length ? { model: models.join(' + ') } : {}),
        breakdown: breakdown(messages.map(([, usage]) => usage)),
        ...(byModel.size > 1 ? { byModel: [...byModel].sort(([a], [b]) => a < b ? -1 : 1).map(([model, list]) => ({ ...(model ? { model } : {}), breakdown: breakdown(list) })) } : {}),
        ...(partial ? { partial: true } : {}),
      },
    };
  }
  takeTurnError(): NormalizedDriverEvent | undefined {
    if (this.requiresTurnTerminal && !this.turnTerminal) return undefined;
    const error = this.turnError;
    this.turnError = undefined; this.inputError = undefined;
    this.lastActivity = undefined;
    if (error) { this.inputUuid = undefined; this.inputEntries.clear(); }
    return error;
  }
  takeInputError(): NormalizedDriverEvent | undefined {
    return this.inputError ? this.takeTurnError() : undefined;
  }
}
