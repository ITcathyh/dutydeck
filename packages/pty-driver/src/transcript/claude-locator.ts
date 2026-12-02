/** Locating a Claude session's transcript jsonl: pinned id first, then the marker scan (see resolveClaudeTranscriptPath). */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pinnedSessionUuid } from '@dutydeck/cli-adapters';
import { claudeProjectDirCandidates, type CliPathEnv } from '@dutydeck/cli-adapters/paths';
import { claudeMarkerCandidates, claudePinnedTranscriptPaths, findClaudeMarkerEntry } from '../claude-transcript-files.js';
import { buildSessionMarker, isUsableMarker } from '../session-id/marker.js';

/** A live tailer whose transcript is missing scans for the marker on every poll for this long after
 *  start or a new input, then at 1 s doubling to 30 s. Missing means Claude has not taken the prompt
 *  yet (a startup dialog, say); the pinned file itself is still checked on every poll. */
const MARKER_SCAN_FAST_MS = 10_000;
const MARKER_SCAN_FIRST_INTERVAL_MS = 1_000;
const MARKER_SCAN_MAX_INTERVAL_MS = 30_000;

/** Marker head result per candidate, valid while its mtime and size are unchanged. */
type MarkerHeads = Map<string, { mtimeMs: number; size: number; match: boolean }>;

/** Newest *.jsonl (by mtime) across a cwd's Claude project dirs, or undefined.
 *
 *  DANGEROUS on its own: the project dir is keyed by cwd ALONE, so every
 *  dutydeck session started in the same repo lands here, and "newest" is then
 *  a sibling's transcript as often as it is ours. Only reachable now when the
 *  caller supplies no session id (tooling / tests). Session-scoped callers go
 *  through resolveClaudeTranscriptPath with a sessionId. */
function findLatestJsonl(dirs: readonly string[]): string | undefined {
  let latest: string | undefined;
  let latestMtime = -Infinity;
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.endsWith('.jsonl')) continue;
      const full = join(dir, name);
      try {
        const st = statSync(full);
        if (st.isFile() && st.mtimeMs > latestMtime) {
          latestMtime = st.mtimeMs;
          latest = full;
        }
      } catch {
        // File disappeared between readdir and stat — ignore.
      }
    }
  }
  return latest;
}

/**
 * Locate the Claude transcript jsonl for a session.
 *
 * `sessionId` is what makes this correct, and omitting it is only safe when
 * the caller genuinely has no session in mind.
 *
 * WHY: the project dir is derived from cwd alone
 * (`projects/<cwd-with-punctuation-replaced>/`), so N dutydeck sessions in one
 * repo write N jsonl files into ONE directory. Picking by mtime therefore
 * picks whoever wrote last — a sibling, most of the time. Observed with three
 * sessions sharing a cwd: two of them replayed the third's answer verbatim
 * and still reported `completed`, and in the tighter race all three saw zero
 * assistant text and were failed as "no final output" while all three
 * on-disk transcripts were perfectly correct.
 *
 * `session-id/claude.ts` already refuses the mtime pick for exactly this
 * reason ("picking the newest jsonl among them would resume a sibling's
 * conversation"). This is the same hazard on the read path, so it takes the
 * same two-step resolution: the id dutydeck pinned via `--session-id`, then
 * the marker scan for when Claude declined that id (a collision makes the CLI
 * mint its own) or when the session was adopted rather than spawned by us.
 *
 * Returns undefined rather than guessing when the session cannot be
 * identified: no transcript means the screen-pattern fallback decides the
 * turn, whereas a wrong transcript puts another session's words in this
 * session's timeline.
 */
export function resolveClaudeTranscriptPath(
  cwd: string,
  env?: CliPathEnv,
  sessionId?: string,
): string | undefined {
  // A long cwd has two project dirs (current and legacy key); see
  // claudeProjectDirCandidates. Short paths have exactly one.
  const projectDirs = claudeProjectDirCandidates(cwd, env);
  if (sessionId) return resolveClaudeSessionTranscript(projectDirs, sessionId);
  // No session id (tooling, tests): the historical mtime pick, which is only
  // unambiguous when a single session owns the cwd.
  return findLatestJsonl(projectDirs);
}

/** The session's own jsonl inside a cwd's project dirs: pinned id first,
 *  marker scan second, undefined when neither identifies it. */
function resolveClaudeSessionTranscript(projectDirs: readonly string[], sessionId: string): string | undefined {
  // Pinned id first. Scan path: find the transcript whose first user prompt
  // carries our marker. Newest-first only bounds the work — the marker decides
  // which is ours. Same contract as the session-id lookup; see marker.ts.
  const pinned = pinnedClaudeTranscript(projectDirs, sessionId);
  return pinned === null ? undefined : pinned ?? findJsonlByMarker(projectDirs, sessionId);
}

/** Fast path: dutydeck pinned the id via `--session-id <uuid>` (see
 *  cli-adapters/adapters/claude-family.ts buildArgs) and Claude accepted it,
 *  so the filename is the pinned uuid. `null` when the pinned file exists in
 *  BOTH the current and the legacy project dir: nothing here can tell which
 *  copy is live, so the caller must not guess (or fall back to a scan that
 *  would pick one by mtime). */
function pinnedClaudeTranscript(projectDirs: readonly string[], sessionId: string): string | null | undefined {
  const found = claudePinnedTranscriptPaths(projectDirs, pinnedSessionUuid(sessionId));
  return found.length > 1 ? null : found[0];
}

/** The jsonl in `dirs` whose head carries `marker`, or undefined. With `heads`,
 *  a candidate whose mtime and size are unchanged is not read again. */
function findJsonlByMarker(dirs: readonly string[], sessionId: string, heads?: MarkerHeads): string | undefined {
  if (!isUsableMarker(sessionId)) return undefined;
  const marker = buildSessionMarker(sessionId);
  for (const { path, mtimeMs, size } of claudeMarkerCandidates(dirs)) {
    const cached = heads?.get(path);
    const match = cached && cached.mtimeMs === mtimeMs && cached.size === size ? cached.match
      : findClaudeMarkerEntry(path, marker, 'head') !== undefined;
    heads?.set(path, { mtimeMs, size, match });
    if (match) return path;
  }
  return undefined;
}

/** resolveClaudeSessionTranscript for one live tailer, which asks on every poll. */
export class ClaudeSessionTranscriptLocator {
  private readonly heads: MarkerHeads = new Map();
  private fastUntil = 0;
  private nextScanAt = 0;
  private interval = MARKER_SCAN_FIRST_INTERVAL_MS;

  constructor(private readonly cwd: string, private readonly env: CliPathEnv | undefined, private readonly sessionId: string) {
    this.wake();
  }

  /** A prompt is about to be written: its transcript record is expected promptly. */
  wake(): void {
    this.fastUntil = Date.now() + MARKER_SCAN_FAST_MS;
    this.nextScanAt = 0;
    this.interval = MARKER_SCAN_FIRST_INTERVAL_MS;
  }

  resolve(): string | undefined {
    const projectDirs = claudeProjectDirCandidates(this.cwd, this.env);
    const pinned = pinnedClaudeTranscript(projectDirs, this.sessionId);
    if (pinned) return pinned;
    if (pinned === null) return undefined;
    const now = Date.now();
    if (now < this.nextScanAt) return undefined;
    if (now >= this.fastUntil) {
      this.nextScanAt = now + this.interval;
      this.interval = Math.min(this.interval * 2, MARKER_SCAN_MAX_INTERVAL_MS);
    }
    return findJsonlByMarker(projectDirs, this.sessionId, this.heads);
  }
}
