import type { AgentConfig, DiagnosticLog, NormalizedDriverEvent, SessionPromptBlock } from '@dutydeck/shared';
import type { CliAdapter } from '@dutydeck/cli-adapters';
import type { ProcessProbe, SessionBackend } from '@dutydeck/session-backends';
import type { IdleTimings } from './idle-detector.js';

export interface PtyCliDriverOptions {
  agent: AgentConfig;
  adapter: CliAdapter;
  /** 默认 new PtyBackend()；tmux 持久会话由调用方注入 TmuxBackend。 */
  backend?: SessionBackend;
  /** Trusted host/boot/namespace/process-start probes supplied by the composition root. */
  processProbe?: ProcessProbe;
  onEvent: (e: NormalizedDriverEvent) => void;
  onExit: (code: number | null) => void;
  /** Driver-owned stop completed (explicit kill or daemon detach). */
  onStopped?: () => void;
  sessionId: string;
  log?: DiagnosticLog;
  /**
   * 已知的 CLI 原生 session id（调用方持久化过的话）。给了就直接用，
   * 不做磁盘反查——这是最可靠的来源。
   */
  cliSessionId?: string;
  /** Last runtime-fenced live Claude selection, including an unresumable rotation. */
  claudeResumeSource?: import('@dutydeck/shared').DriverTranscriptSourceObservation & { emptyInitialLaunch?: true };
  nativeForkSessionId?: string;
  /** The session continues one the user started in their own terminal. */
  imported?: ImportedNativeSession;
  /** Composition root knows whether a relay answer is pending. */
  awaitingAnswer?: () => boolean;
  /** Overrides for product wait times; only tests shorten them. */
  timings?: PtyCliDriverTimings;
  /** Session-fixed prompt blocks, asked for at each launch the adapter can give a system prompt. */
  systemPrompt?: () => Promise<SessionPromptBlock[] | undefined>;
}

export interface ImportedNativeSession {
  nativeSessionId: string;
  /** False until a Dutydeck prompt reached the native session: the first one still carries the routing block and marker. */
  introduced: boolean;
  /** Do not let the CLI fall back to the permission mode the original terminal used. */
  pinPermissionMode: boolean;
  /** Runs right before a cold launch with the native session it will resume; throws when another terminal may still be writing it. */
  beforeLaunch(nativeSessionId: string): Promise<void>;
}

export interface PtyCliDriverTimings extends IdleTimings {
  turnGraceMs?: number;
  /** How long a legacy Claude dialect may lack a turn terminal before the completion screen decides. */
  terminalDrainMs?: number;
  nativeDiscoveryRetryMs?: number;
  nativeObservationRetryMs?: number;
  /** Test-only bounds for maintenance observation and post-interrupt composer recovery. */
  maintenanceTimeoutMs?: number;
  maintenanceIdleGraceMs?: number;
  /** When steer() answers from the evidence it has; below the runtime's own 30s acknowledgement deadline. */
  steeringAnswerMs?: number;
}
