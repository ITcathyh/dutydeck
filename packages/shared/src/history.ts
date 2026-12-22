import type { EventArtifactReference } from './event-content.js';
import type { AgentEvent } from './session-model.js';

/** A disposable read projection. Its text is never a canonical event or execution receipt. */
export interface HistoryTurnSummary {
  id: string;
  taskId?: string;
  attemptId?: string;
  firstSequence: number;
  lastSequence: number;
  timestamp: string;
  status: string;
  prompt: { text: string; truncated: boolean };
  output: { text: string; truncated: boolean };
  toolCount: number;
  artifactReferences: EventArtifactReference[];
  artifactReferencesTruncated?: boolean;
  /** Tool-call rhythm for read-only views; older projections omit it. */
  activity?: HistoryTurnActivity;
}
export interface HistoryTurnActivity {
  /** Completion receipt time, or the latest recorded content in the turn. */
  endedAt: string;
  /** Ordered by start; offsets are from the turn `timestamp`. Sampled to a bounded length, so use `toolCount` for the exact count. */
  tools: Array<[startOffsetMs: number, durationMs: number]>;
}
/** Where a completed turn sits, without its summary: enough to lay out, label and later fetch it. */
export type HistoryTurnPlace = [id: string, firstSequence: number, lastSequence: number, taskId: string | null, promptPreview: string];
/** Without `tail` every completed turn is summarized; with it only the newest `tail`, plus `places` for all. */
export interface HistoryOutlineQuery { tail?: number }
export interface HistoryOutline {
  /** Oldest first; with `tail`, only the newest turns. */
  turns: HistoryTurnSummary[];
  /** Every completed turn, oldest first; only for a `tail` query. `turns` are its newest entries. */
  places?: HistoryTurnPlace[];
  highWaterMark: number;
  commandCatalog?: { sequence: number; commands: Array<{ name: string; description: string }>; truncated: boolean };
  /** Latest native background lifecycle, even when its canonical event is inside a completed turn. */
  backgroundWork?: Omit<AgentEvent<Record<string, unknown>>, 'sessionId' | 'raw'>;
  /** Canonical events after this point belong to the still-active suffix. */
  liveAfter: number;
}

/** A user-requested capture of current bytes, never proof of the event-time file contents. */
export interface ArtifactSnapshot {
  version: 1;
  id: string;
  sessionId: string;
  taskId: string;
  attemptId: string;
  eventId: string;
  sequence: number;
  partIndex: number;
  revision: string;
  size: number;
  sha256: string;
  capturedAt: string;
  mimeType: 'text/plain' | 'application/octet-stream';
  name: string;
}
export type ArtifactSnapshotReference = Pick<ArtifactSnapshot, 'taskId' | 'attemptId' | 'eventId' | 'sequence' | 'partIndex' | 'revision'>;
export interface ArtifactSnapshotPreview {
  snapshot: ArtifactSnapshot;
  text?: string;
  truncated: boolean;
}
