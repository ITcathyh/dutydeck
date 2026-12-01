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
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { BACKGROUND_FOLLOWUP, type NormalizedDriverEvent } from '@dutydeck/shared';
import { pinnedSessionUuid } from '@dutydeck/cli-adapters';
import { claudeProjectDir, claudeProjectDirCandidates, type CliPathEnv } from '../cli-paths.js';
import { claudeMarkerCandidates, claudePinnedTranscriptPaths, findClaudeMarkerEntry } from '../claude-transcript-files.js';
import { buildSessionMarker, isUsableMarker } from '../session-id/marker.js';
import { JsonlTailer, type TranscriptCursor, type TranscriptEventSource, type TranscriptPosition, type TranscriptCompactionObservation } from './tail.js';
import { claudeInputText } from './input-receipt.js';
import { ClaudeSubagentReader } from './claude-subagents.js';
import { ClaudeBackgroundTasks } from './claude-background.js';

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
class ClaudeSessionTranscriptLocator {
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

/** Flatten a tool_result block's content (string, or array of text blocks)
 *  to a display string. Non-text blocks (images) are skipped. */
function stringifyToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b: any) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b: any) => b.text)
    .join('\n');
}

/** Map one parsed Claude transcript entry to normalized events. Exported
 *  for direct unit testing. */
export function mapClaudeEntry(entry: any): NormalizedDriverEvent[] | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  if (entry.isSidechain === true) return undefined;
  // Request blobs copy historical messages, not new model/tool activity.
  if (entry.type === 'api-request-blob') return undefined;
  const role = entry.message?.role ?? entry.type;

  if (role === 'assistant') {
    // API-error lines are execution metadata, not model answers.
    if (entry.isApiErrorMessage === true) return undefined;
    // Claude can persist a provider-generated assistant placeholder when no
    // model call happened. Treat the exact provider model sentinel as a
    // retryable terminal failure; its text is not an assistant reply.
    if (entry.message?.model === '<synthetic>') {
      return [{
        type: 'error',
        data: {
          message: 'Claude 未产生模型回复，请重试此任务。',
          code: 'provider_no_model_reply',
          retryable: true,
        },
      }];
    }
    const content = entry.message?.content;
    if (typeof content === 'string') {
      return content.length > 0 ? [{ type: 'text', data: { text: content } }] : undefined;
    }
    if (!Array.isArray(content)) return undefined;
    const events: NormalizedDriverEvent[] = [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.length > 0) {
        events.push({ type: 'thinking', data: { text: block.thinking } });
      } else if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
        events.push({ type: 'text', data: { text: block.text } });
      } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
        events.push({
          type: 'tool_call',
          data: {
            id: block.id,
            name: block.name,
            ...(block.input !== undefined ? { input: block.input } : {}),
            status: 'running',
          },
        });
      }
    }
    return events.length > 0 ? events : undefined;
  }

  if (role === 'user') {
    const content = entry.message?.content;
    if (!Array.isArray(content)) return undefined;
    const events: NormalizedDriverEvent[] = [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        events.push({
          type: 'tool_result',
          data: {
            id: block.tool_use_id,
            status: block.is_error ? 'failed' : 'completed',
            output: stringifyToolResultContent(block.content),
          },
        });
      }
    }
    return events.length > 0 ? events : undefined;
  }

  // Context compaction (auto or /compact). Same status shape the ACP driver
  // reports, so the Lark result card can suggest a fresh session.
  if (entry.type === 'system' && entry.subtype === 'compact_boundary') {
    return [{ type: 'status', data: { state: 'compaction', phase: 'completed' } }];
  }

  return undefined;
}

/** Assistant prose of a background-task continuation; its tool activity stays private. */
function backgroundFollowupText(entry: any): NormalizedDriverEvent[] {
  const uuid = typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : undefined;
  return (mapClaudeEntry(entry) ?? []).filter(event => event.type === 'text').map((event, index) => ({
    ...event,
    data: { ...event.data, origin: BACKGROUND_FOLLOWUP },
    ...(uuid ? { sourceId: `claude-background-followup:${uuid}:${index}` } : {}),
  }));
}

const API_ERROR_RAW_LIMIT = 300;

/** First non-empty line of an API error, with credentials masked and capped at
 *  API_ERROR_RAW_LIMIT characters. Lark redacts again when it renders. */
function apiErrorRawLine(text: string): string {
  const line = (text.split('\n').map(item => item.trim()).find(Boolean) ?? '')
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
    .replace(/\bbearer\s+[^\s"',;}]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/((?:api[_-]?key|token|secret|password)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&}]+)/gi, '$1[REDACTED]');
  const chars = Array.from(line);
  return chars.length > API_ERROR_RAW_LIMIT ? `${chars.slice(0, API_ERROR_RAW_LIMIT).join('')}…` : line;
}

/** The reset time a Claude limit message names, e.g. `resets 9:40pm (Asia/Shanghai)`. */
const usageLimitReset = (text: string) => /\bresets?\s+(?:at\s+)?([^·\n]+)/i.exec(text)?.[1]?.trim().replace(/[.。]$/, '');

/** Separates the hint from the quoted original line in an API-error message. */
const RAW_QUOTE = '\n原文：';
const quotedRaw = (message: string) => {
  const index = message.indexOf(RAW_QUOTE);
  return index < 0 ? '' : message.slice(index + RAW_QUOTE.length);
};
/** Advice for a limit nobody will continue automatically: wait, then send again. */
const plainLimitHint = (reset?: string) => `Claude 上游限流或额度已用尽${reset ? `，额度约在 ${reset} 重置` : ''}。请等额度恢复后再重发，或换用其他模型。`;

/**
 * Whether an error event from claudeApiError is the claude.ai usage limit that Claude Code may continue
 * by itself after the reset: a rate limit whose quoted original names a reset time. The hint reads the
 * same quoted line, so this is true exactly when the hint advises replying 「继续」.
 */
export function claudeUsageLimitMayContinue(data: unknown): boolean {
  const value = data as { code?: unknown; message?: unknown } | null | undefined;
  return value?.code === 'claude_api_rate_limit' && typeof value.message === 'string' && usageLimitReset(quotedRaw(value.message)) !== undefined;
}

/** The same error for a session that was stopped and cannot continue: the plain advice replaces 「继续」. */
export function claudeUsageLimitWithoutContinue<T>(data: T): T {
  if (!claudeUsageLimitMayContinue(data)) return data;
  const raw = quotedRaw((data as { message: string }).message);
  return { ...data, message: `${plainLimitHint(usageLimitReset(raw))}${RAW_QUOTE}${raw}` };
}

const CONFIG_HINT = 'Claude 拒绝了这次请求，模型或请求配置有误，重试无效。请检查 Agent 配置或 /new 的 --model 参数。';

/** One actionable hint per failure the user can do something different about. */
function apiErrorHint(kind: string, status: unknown, text: string, raw: string): { hint: string; code: string; retryable: boolean } {
  // The body is consulted only for this: context overflow arrives as a plain
  // invalid_request whose remedy (a fresh session) differs from a bad config.
  if (/prompt is too long/i.test(text)) {
    return { code: 'claude_context_too_long', retryable: false,
      hint: '本会话上下文已超出模型上限，重试无效。请用 /new 开新会话（加 --handoff 可带上交接信息）。' };
  }
  const code = `claude_api_${kind}`;
  switch (kind) {
    case 'rate_limit':
    case 'billing_error': {
      // Only the quoted line counts, the same input claudeUsageLimitMayContinue reads from the event.
      const reset = usageLimitReset(raw);
      // A reset time marks a claude.ai usage limit, which Claude Code may continue by itself after the reset.
      // Gateway or API-key 429s and billing failures keep the plain advice.
      return { code, retryable: false, hint: kind === 'rate_limit' && reset
        ? `Claude 额度已用完，约在 ${reset} 重置。重置后回复「继续」让它接着做，不要重发原消息：用 claude.ai 订阅登录时，Claude Code 可能已在重置后自动继续这一轮。`
        : plainLimitHint(reset) };
    }
    case 'authentication_failed':
    case 'oauth_org_not_allowed':
    case 'account_on_hold':
    case 'verification_required':
    case 'cloud_credential_error':
      return { code, retryable: false,
        hint: 'Claude 登录或凭据已失效，重试无效。请到开发机上重新登录 Claude Code（/login），或检查网关凭据。' };
    case 'model_not_found':
    case 'invalid_request':
      return { code, retryable: false, hint: CONFIG_HINT };
    default:
      // unknown / overloaded / server_error, and enum values newer than this
      // list. An unattributed 4xx other than 429 is still the request's fault.
      if (kind === 'unknown' && typeof status === 'number' && status >= 400 && status < 500 && status !== 429) {
        return { code, retryable: false, hint: CONFIG_HINT };
      }
      return { code, retryable: true,
        hint: 'Claude 上游暂时不可用（过载、服务端错误或网络中断），Claude Code 已在内部重试过。请稍后重发。' };
  }
}

/**
 * The failure an API-error line reports, as a displayable error event, or
 * undefined for every other entry. Claude Code writes one after its own
 * retries give up: `isApiErrorMessage: true`, the `error` enum, and the CLI's
 * message as a text block. Whether it becomes the turn's failure is decided by
 * the tailer (a later answer supersedes it), so mapClaudeEntry never emits it.
 */
export function claudeApiError(entry: any): NormalizedDriverEvent | undefined {
  if (!entry || typeof entry !== 'object' || entry.isSidechain === true || entry.isApiErrorMessage !== true) return undefined;
  const content = entry.message?.content;
  const text = typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter((block: any) => block?.type === 'text' && typeof block.text === 'string').map((block: any) => block.text).join('\n')
    : '';
  const raw = apiErrorRawLine(text);
  const { hint, code, retryable } = apiErrorHint(typeof entry.error === 'string' ? entry.error : 'unknown', entry.apiErrorStatus, text, raw);
  return {
    type: 'error',
    data: { message: raw ? `${hint}${RAW_QUOTE}${raw}` : hint, code, retryable },
    ...(typeof entry.uuid === 'string' && entry.uuid ? { sourceId: `claude-api-error:${entry.uuid}` } : {}),
  };
}

/**
 * Background work a main-thread turn ended with. Claude writes a
 * `system/turn_duration` record at every turn end; while sub-agents (or
 * dynamic workflows) it launched in the background are still running, the
 * record carries their count and the screen shows `✻ Waiting for 1 background
 * agent to finish`. Their completion re-wakes the session as a new turn whose
 * own record reports what is left. Undefined for every other entry.
 */
export function claudePendingBackgroundWork(entry: any): number | undefined {
  if (!entry || entry.isSidechain === true || entry.type !== 'system' || entry.subtype !== 'turn_duration') return undefined;
  const count = (value: unknown) => (Number.isSafeInteger(value) && (value as number) > 0 ? value as number : 0);
  return count(entry.pendingBackgroundAgentCount) + count(entry.pendingWorkflowCount);
}

interface ClaudeMessageUsage { model?: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }
const usageNumber = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
/** Cap on remembered message ids; only guards against re-reading the same records after a restore. */
const REPORTED_USAGE_IDS_MAX = 20_000;

/**
 * Per-message usage of an assistant record, or undefined when it reports none. Provider-synthesised
 * placeholders (`<synthetic>`, API-error lines) made no model call and carry zeros, so they are not usage.
 */
export function claudeMessageUsage(entry: any): ({ id: string } & ClaudeMessageUsage) | undefined {
  if (!entry || typeof entry !== 'object' || entry.type !== 'assistant' || entry.isApiErrorMessage === true) return undefined;
  const message = entry.message;
  const usage = message?.usage;
  if (typeof message?.id !== 'string' || !message.id || !usage || typeof usage !== 'object' || message.model === '<synthetic>') return undefined;
  return {
    id: message.id,
    ...(typeof message.model === 'string' && message.model.trim() ? { model: message.model.trim() } : {}),
    inputTokens: usageNumber(usage.input_tokens), outputTokens: usageNumber(usage.output_tokens),
    cacheReadTokens: usageNumber(usage.cache_read_input_tokens), cacheWriteTokens: usageNumber(usage.cache_creation_input_tokens),
  };
}

/** An assistant record that should carry usage but does not: the sub-agent file is in a shape we do not know. */
function claudeUsageUnreadable(entry: any): boolean {
  if (entry?.type !== 'assistant' || entry.isApiErrorMessage === true || entry.message?.model === '<synthetic>') return false;
  return typeof entry.message?.id !== 'string' || !entry.message.id || !entry.message.usage || typeof entry.message.usage !== 'object';
}

export interface ClaudeTranscriptTailerOptions {
  cwd: string;
  nativeSessionPath?: string;
  nativeSession?: () => import('../claude-native-session.js').ClaudeNativeSession | undefined;
  onNativeSession?: (source: import('../claude-native-session.js').ClaudeNativeSession) => void;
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

export class ClaudeTranscriptTailer implements TranscriptEventSource {
  private readonly tailer: JsonlTailer;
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
        if (nativeInput && !notification) { this.observedInputId = entry.uuid; this.memoryCalls.clear(); this.backgroundReported = false; }
        // A scheduled-task turn answers no business input: its prose is a
        // run-level follow-up, and it neither confirms, scopes nor ends a receipt.
        if (this.observeScheduledTurn(entry, nativeInput && !notification)) {
          if (baseline) return undefined;
          this.tallyUsage(entry);
          const events: NormalizedDriverEvent[] = backgroundFollowupText(entry);
          if (backgroundChanged) {
            const data = this.backgroundTasks.snapshot();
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
            if (replay && !baseline) return backgroundChanged ? [{ type: 'status', data: this.backgroundTasks.snapshot() }] : undefined;
          }
          this.backgroundCountValid = [entry.pendingBackgroundAgentCount, entry.pendingWorkflowCount].every(count =>
            count === undefined || Number.isSafeInteger(count) && count >= 0);
          this.backgroundReported = true;
          if (baseline) this.backgroundWork = reportedBackground;
        }
        if (baseline) { decorateMemory(mapClaudeEntry(entry)); return undefined; }
        this.tallyUsage(entry);
        const backgroundEvent: NormalizedDriverEvent | undefined = backgroundChanged
          ? { type: 'status', data: this.backgroundTasks.snapshot() }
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
          this.terminalScope = false; this.turnTerminal = false; this.recoveredInput = false;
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
        const pending = claudePendingBackgroundWork(entry);
        if (pending !== undefined) this.backgroundWork = pending;
        const terminal = pending === 0 || (entry.type === 'assistant'
          && ((!this.durationMarkerSeen && ['end_turn', 'stop_sequence'].includes(entry.message?.stop_reason))
            || (entry.message?.model === '<synthetic>' && entry.isApiErrorMessage !== true)));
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
            this.turnError = !this.durationMarkerSeen && this.lastActivity === 'text' ? undefined : apiError;
            this.inputError = this.inputUuid ? this.turnError : undefined;
          }
          return undefined;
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
      observeEntry: (entry, baseline, position) => { this.observeCompaction(entry, baseline, position); },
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
    if (this.compaction && this.canClaimCompactionInput(this.compaction, entry, position, native, timestamp)) candidates.push(this.compaction);
    for (const retired of this.retiredCompactions.values()) {
      if (this.canClaimCompactionInput(retired, entry, position, native, timestamp)) candidates.push(retired);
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

  private canClaimCompactionInput(wait: ClaudeCompactionEvidence, entry: any, position: TranscriptPosition | undefined,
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
    this.backgroundSnapshot = JSON.stringify(this.backgroundTasks.snapshot());
    this.backgroundTimer ??= setInterval(() => { this.refreshBackgroundTasks(); }, 1_000);
    this.backgroundTimer.unref();
  }
  async flush(): Promise<void> {
    const generation = this.backgroundGeneration;
    await this.tailer.flush();
    if (generation === this.backgroundGeneration) this.refreshBackgroundTasks();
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
    const data = this.backgroundTasks.snapshot(), snapshot = JSON.stringify(data);
    if (data.tasks.length > 0 && snapshot !== this.backgroundSnapshot) {
      this.backgroundSnapshot = snapshot;
      for (const callback of this.backgroundCallbacks) callback({ type: 'status', data });
    }
  }
  checkpoint(): TranscriptCursor { return this.tailer.checkpoint(); }
  restore(cursor: TranscriptCursor): void {
    this.tailer.restore(cursor);
    this.restored = true;
    this.terminalScope = false; this.turnTerminal = false; this.terminalUuids.clear(); this.restoringTurn = true;
  }
  stop(): void { this.compaction?.finish(undefined, new Error('Transcript stopped before compaction completed')); this.backgroundStopped = true; this.backgroundGeneration++; this.backgroundOffsets.clear(); if (this.backgroundTimer) clearInterval(this.backgroundTimer); this.backgroundTimer = undefined; this.tailer.stop(); }
  onEvent(cb: (e: NormalizedDriverEvent) => void): void { this.tailer.onEvent(cb); this.backgroundCallbacks.add(cb); }
  onProgress(cb: () => void): void { this.tailer.onProgress(cb); }
  waitForInput(prompt: string, signal: AbortSignal): Promise<void> {
    this.terminalScope = false; this.turnTerminal = false; this.terminalUuids.clear(); this.restoringTurn = false;
    this.receiptEntry = undefined;
    this.inputUuid = undefined; this.inputEntries.clear(); this.inputError = undefined;
    this.locator?.wake();
    return this.tailer.waitForInput(prompt, signal);
  }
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
    this.receiptEntry = entry;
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
