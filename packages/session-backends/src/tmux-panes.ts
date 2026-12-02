import { runCommand } from './command.js';
import type { SessionProbe } from './types.js';
import { isSocketMissingErrorText } from './tmux-errors.js';
import { tmuxClientEnv, runTmux } from './tmux-exec.js';

// ─── Shared pane liveness poller ───────────────────────────────────────────

export type PaneObservation = { probe: SessionProbe; pid: number | null; socketMissing?: boolean };
export type PaneWatch = { close(): void };
const PANE_FORMAT = '#{session_name}\t#{window_active}#{pane_active}\t#{pane_pid}';

/**
 * Classify one `list-panes -a` answer for an exact session name. A clean
 * listing without the name is authoritative 'missing'; the pid comes from the
 * session's active pane in its active window (what `display-message -t
 * <session> '#{pane_pid}'` reports). A failed client is 'missing' only when it
 * cleanly proved no server owns the socket; any other failure is 'unknown'.
 * The poller applies the same two halves; exported so tests can pin the classification.
 */
export function classifyPaneListing(result: { stdout: string } | { error: unknown }, sessionName: string): PaneObservation {
  return 'error' in result ? classifyPaneFailure(result.error) : paneObservation(paneSessions(result.stdout), sessionName);
}

function classifyPaneFailure(error: unknown): PaneObservation {
  const failure = error as { signal?: string; status?: number; stderr?: string } | null | undefined;
  const stderr = failure?.stderr ?? '';
  const clean = !failure?.signal && typeof failure?.status === 'number';
  // A missing socket file is flagged: the exit watcher cross-checks it against the last known pane process.
  const socketMissing = clean && isSocketMissingErrorText(stderr);
  const missing = socketMissing || clean && /no server running/i.test(stderr);
  return { probe: missing ? 'missing' : 'unknown', pid: null, ...(socketMissing ? { socketMissing } : {}) };
}

/** Every listed session name with the pid of its first valid active pane in its active window (null when none). */
function paneSessions(stdout: string): Map<string, number | null> {
  const sessions = new Map<string, number | null>();
  for (const line of stdout.split('\n')) {
    // Split on the last two tabs: a foreign session name may contain tabs.
    const pidTab = line.lastIndexOf('\t');
    const activeTab = pidTab > 0 ? line.lastIndexOf('\t', pidTab - 1) : -1;
    if (activeTab < 0) continue;
    const name = line.slice(0, activeTab);
    let pid = sessions.get(name) ?? null;
    if (pid === null && line.slice(activeTab + 1, pidTab) === '11') {
      const value = Number(line.slice(pidTab + 1).trim());
      if (Number.isSafeInteger(value) && value > 0) pid = value;
    }
    sessions.set(name, pid);
  }
  return sessions;
}

const paneObservation = (sessions: Map<string, number | null>, sessionName: string): PaneObservation =>
  sessions.has(sessionName) ? { probe: 'exists', pid: sessions.get(sessionName)! } : { probe: 'missing', pid: null };

type PanePoller = {
  env: NodeJS.ProcessEnv;
  subscribers: Map<PaneWatch, { sessionName: string; deliver: (observation: PaneObservation) => void }>;
  timer: NodeJS.Timeout;
  inFlight: boolean;
};
const panePollers = new Map<string, PanePoller>();

/** One `list-panes -a` client per second per tmux client environment, shared
 *  by every exit watcher; at most one request is in flight per poller. Only
 *  watchers subscribed when a request started receive its answer. */
export function subscribePanes(sessionName: string, deliver: (observation: PaneObservation) => void): PaneWatch {
  const env = tmuxClientEnv();
  const key = JSON.stringify(env);
  let poller = panePollers.get(key);
  if (!poller) {
    const created: PanePoller = { env, subscribers: new Map(), inFlight: false, timer: setInterval(() => pollPanes(created), 1000) };
    poller = created;
    panePollers.set(key, poller);
  }
  const owner = poller;
  const watch: PaneWatch = {
    close: () => {
      if (!owner.subscribers.delete(watch) || owner.subscribers.size > 0) return;
      clearInterval(owner.timer);
      if (panePollers.get(key) === owner) panePollers.delete(key);
    },
  };
  owner.subscribers.set(watch, { sessionName, deliver });
  return watch;
}

function pollPanes(poller: PanePoller): void {
  if (poller.inFlight || poller.subscribers.size === 0) return;
  poller.inFlight = true;
  const targets = [...poller.subscribers];
  void runCommand('tmux', ['-u', 'list-panes', '-a', '-F', PANE_FORMAT], { env: poller.env, timeout: 3000 })
    .then(stdout => paneSessions(stdout), (error: unknown) => classifyPaneFailure(error))
    .then(result => {
      for (const [watch, { sessionName, deliver }] of targets) {
        if (!poller.subscribers.has(watch)) continue;
        try { deliver(result instanceof Map ? paneObservation(result, sessionName) : result); } catch { /* One watcher cannot stall the others. */ }
      }
    })
    .finally(() => { poller.inFlight = false; });
}

let tmuxAvailableCache: boolean | undefined;

/** Probe whether tmux is installed and runnable (cached). */
export async function isTmuxAvailable(): Promise<boolean> {
  if (tmuxAvailableCache !== undefined) return tmuxAvailableCache;
  try { await runTmux(['-V'], { timeout: 2000 }); return tmuxAvailableCache = true; }
  catch { return tmuxAvailableCache = false; }
}
