import type { NormalizedDriverEvent } from '@dutydeck/shared';
import type { CliPathEnv } from './cli-paths.js';
import type { SubmittedPromptContext } from './profile.js';

export interface ClaudeNativeSession {
  nativeSessionId: string; path: string; dataRoot: string; cwd: string; resumable: boolean; identityProof: string;
}

export interface CreateTranscriptTailerOptions {
  cwd: string;
  /** Native id bound by an import; no marker lookup is needed to identify the transcript. */
  nativeSessionId?: string;
  /** Verified live Claude process source; never a recency selector. */
  nativeSessionPath?: string;
  nativeSession?: () => ClaudeNativeSession | undefined;
  onNativeSession?: (source: ClaudeNativeSession) => void;
  onNativeSessionSwitch?: () => void;
  /** Explicit transcript path (skips directory resolution + switching). */
  transcriptPath?: string;
  /**
   * dutydeck's session id, used to identify WHICH transcript in a shared
   * location belongs to this session.
   *
   * Several CLIs key their transcript location by cwd alone, so every dutydeck
   * session started in one repo writes into the same directory. Resolving by
   * recency there silently attaches a sibling's transcript: the timeline then
   * shows another session's answer, or the turn is failed as "no final output"
   * while the correct transcript sits on disk untouched. Sources that can be
   * session-scoped use this; the rest fall back to recency and are documented
   * as such at their resolver.
   */
  sessionId?: string;
  /** Poll interval in ms (default 300). */
  pollIntervalMs?: number;
  /**
   * The environment the CLI child process was actually spawned with
   * (`PtyCliDriver.spawnEnv()`), NOT the daemon's `process.env`.
   *
   * The data-dir variables live in the child: the driver strips `CLAUDE_*`
   * from it, and `agent.env` may point `CODEX_HOME` / `CLAUDE_CONFIG_DIR` /
   * `HOME` elsewhere for multi-account or sandbox isolation. Reading the
   * daemon's env instead makes the tailer watch a directory the CLI never
   * writes to — the turn then reports no output at all. Defaults to
   * `process.env` for callers with no child (tests, tooling).
   */
  env?: CliPathEnv;
}

/** A durable position immediately after the last complete JSONL record.
 * Without a path there is no file identity, so the only valid offset is 0. */
export interface TranscriptCursor {
  path?: string;
  offset: number;
}

/** A physical file position; offsets are comparable only within the same file epoch. */
export interface TranscriptPosition {
  path: string;
  offset: number;
  dev: number;
  ino: number;
  epoch: number;
}

export interface TranscriptCompactionObservation {
  nativeSessionId: string;
  position: TranscriptPosition | undefined;
  generation: number;
  signal: AbortSignal;
  /** Final Enter was attempted, so records can still arrive after this wait retires. */
  submitted?(): boolean;
}

/** `queued`: the CLI holds the exact text in its own queue. `joined`: it became part of this turn; rejects only on abort/stop.
 * `received`: the CLI recorded some human input since arming, whatever its text. `forget`: it was provably never sent. */
export interface TrackedSteering {
  readonly digest: string; readonly queued: boolean; readonly received: boolean; readonly joined: Promise<void>;
  forget(): void;
}

/** delivered: the prompt was accepted with exactly its context texts; blocked: a hook stopped it and it never ran;
 * missing: it ran without some of them; mixed: it ran with Dutydeck material of another message. */
export type PromptHookOutcome = { state: 'delivered' } | { state: 'missing' } | { state: 'mixed' } | { state: 'blocked'; reason: string };

/** A live source of normalized driver events, backed by a CLI transcript. */
export interface TranscriptEventSource {
  start(): void;
  stop(): void;
  flush(): Promise<void>;
  checkpoint(): TranscriptCursor;
  /** `steered`: digests of the messages typed into this turn after the cursor, in order. */
  restore(cursor: TranscriptCursor, steered?: readonly string[]): void;
  onEvent(cb: (e: NormalizedDriverEvent) => void): void;
  /** New complete records, including held errors that publish no event. */
  onProgress?(cb: () => void): void;
  /** Arm after flush(), before writing. Only a new authorized user record in
   * this session can confirm input; abort/stop never converts unknown into accepted. */
  waitForInput?(prompt: string, signal: AbortSignal): Promise<void>;
  /** Follow one message this driver types into the running turn. Arm after flush(), before writing. */
  trackSteering?(text: string, signal: AbortSignal): TrackedSteering;
  /** The bound input still owns the CLI's output; false once somebody else's input has replaced it. */
  hasOpenInput?(): boolean;
  /** A steered message waits in the CLI's queue; it will still run after the turn's end marker. */
  hasQueuedInput?(): boolean;
  /** Digests of steered messages the CLI queued but has not used, including those taken back out of its queue. */
  unusedSteering?(): string[];
  /** Other input replaced the bound one while a steered message was still unaccounted for: it may be that message, rewritten. */
  steeringLost?(): boolean;
  /** A steered message started a new native turn that this turn now continues on. */
  onInputContinued?(cb: (text: string) => void): void;
  /** Whether this native task id is a shell command the session runs in the background. */
  isBackgroundShell?(id: string): boolean;
  /** Arm together with waitForInput: how the CLI's own prompt hooks treated this submission. Only Claude records it. */
  waitForPromptHooks?(submission: { prompt: string; context: readonly string[] } | SubmittedPromptContext, signal: AbortSignal): Promise<PromptHookOutcome>;
  /** Business inputs recorded so far; unchanged after a flush means nothing was submitted in between. */
  submittedInputs?(): number;
  /** Maintenance-only /compact evidence; never creates or completes a business turn. */
  compactionNativeSession?(): string | undefined;
  waitForCompaction?(observation: TranscriptCompactionObservation): Promise<'completed' | 'failed'>;
  /** Background sub-agents the CLI reported still running when its latest
   *  turn ended. Only sources whose transcript records it (Claude) implement this. */
  pendingBackgroundWork?(): number;
  backgroundWorkCleared?(): boolean;
  hasIndependentBackgroundWork?(): boolean;
  /** Forget that report at a new prompt; the new turn's own end record decides. */
  resetBackgroundWork?(): void;
  /** Why the turn ends without an answer, when the CLI recorded it (Claude's
   *  API-error lines). Held back until the turn ends because later model output
   *  supersedes it. Taking it starts a clean slate for the next turn. */
  takeTurnError?(): NormalizedDriverEvent | undefined;
  /** A native terminal error whose ancestry is bound to the exact input
   * receipt. It may finish the submitted turn without terminal screen evidence. */
  takeInputError?(): NormalizedDriverEvent | undefined;
  /** Native terminal marker belonging to the current exact input receipt or
   * recovery cursor. Output text alone is not terminal evidence. */
  hasTurnTerminal?(): boolean;
  /** Advances only for fresh terminals bound to this input, not metadata or
   * replayed terminal identities. Detects continuations read in a single poll. */
  turnTerminalRevision?(): number;
  /** Synchronous disk waterline, including bytes not yet polled. */
  captureWatermark?(): TranscriptPosition | undefined;
  /** True only for a bound terminal starting after that physical waterline. */
  hasTurnTerminalAfter?(watermark: TranscriptPosition): boolean;
  /** A native business input was bound after restoring the durable cursor. */
  hasRecoveredInput?(): boolean;
  /** This dialect always records native terminals; screen silence cannot replace one. */
  readonly requiresTurnTerminal?: boolean;
  /** A native cancellation bound to the same exact input as takeInputError. */
  takeInputCancellation?(): boolean;
  /** Token usage of the model calls recorded since the last call, as a status/turn_usage event. Only
   *  transcripts that record usage (Claude, Codex) implement it; undefined means the turn's usage is unknown. */
  takeTurnUsage?(): NormalizedDriverEvent | undefined;
}

/** Everything a resolver may use to identify the session on disk. */
export interface SessionIdLookupContext {
  /** dutydeck's session id — also the fingerprint injected into prompt #1. */
  sessionId: string;
  /** Claude-family automatic reconnect requires a durable prompt marker, not only a matching filename. */
  requireMarker?: boolean;
  /** The working directory the CLI was spawned in. */
  cwd: string;
  /**
   * The environment the CLI child was spawned with (`PtyCliDriver.spawnEnv()`),
   * NOT the daemon's `process.env`. The CLI wrote its records under the data
   * root ITS env named — the driver strips `CLAUDE_*` from the child, and
   * `agent.env` may relocate `CODEX_HOME` / `CLAUDE_CONFIG_DIR` / `HOME`.
   * Optional: defaults to `process.env`, which is correct whenever the two
   * environments agree.
   */
  env?: CliPathEnv;
}
