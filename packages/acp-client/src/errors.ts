import { AGENT_IDLE_TIMEOUT } from '@dutydeck/shared';

export class AgentIdleTimeoutError extends Error {
  readonly code = AGENT_IDLE_TIMEOUT;
  constructor(readonly timeoutMs: number) {
    super(`Agent 连续 ${Math.ceil(timeoutMs / 1_000)} 秒无实质进展，已请求取消本轮任务`);
    this.name = 'AgentIdleTimeoutError';
  }
}
/**
 * 到了无进展时限、受管进程树仍在占用 CPU 时（编译、跑测试这类不出新事件的长工具）先不取消，
 * 每隔一个采样窗口复查一次，最多推迟到时限的这个倍数。完全静默且不占 CPU 时照旧到点取消。
 * claude-agent-acp 的长工具心跳带 elapsedTimeSeconds，但 acpx 0.13.0 转发 tool_call_update 时丢掉了 _meta，这里看不到。
 */
export const IDLE_DEFER_FACTOR = 3;
/**
 * A timed-out turn that still has not confirmed cancellation this long after the timeout (the longer of the Agent
 * `timeout` and this floor) has a stuck Agent: its process is ended so the session can reconnect on the next turn.
 */
const STUCK_AGENT_RETIRE_MIN_MS = 60_000;
/** SIGTERM grace before SIGKILL; the env launcher itself escalates its process group after 500ms. */
export const STUCK_AGENT_KILL_GRACE_MS = 3_000;
/** How long a waiting turn allows the ended Agent's stream to close before giving up. */
export const STUCK_AGENT_SETTLE_MS = 10_000;
/** setTimeout fires after 1ms for any delay above this. */
export const MAX_TIMER_MS = 2 ** 31 - 1;
/** Delay from a turn's timeout until its stuck Agent is ended; the waiting turn's deadline adds STUCK_AGENT_SETTLE_MS. */
export const stuckRetireDelay = (idleTimeoutMs: number) => Math.min(Math.max(idleTimeoutMs, STUCK_AGENT_RETIRE_MIN_MS), MAX_TIMER_MS - STUCK_AGENT_SETTLE_MS);
/** stop() waits this long for cancellation and cleanup before ending the Agent processes itself. */
export const STOP_CANCEL_TIMEOUT_MS = 10_000;
/** The timed-out turn never confirmed cancellation: the next prompt was not sent, and stays unsent. */
export const ACP_CANCEL_UNCONFIRMED = 'ACP_CANCEL_UNCONFIRMED';
const ACP_LAUNCHER_CLEANUP_UNKNOWN = 'ACP_LAUNCHER_CLEANUP_UNKNOWN';
export const IDLE_CPU_WINDOW_MS = 60_000;
export class AcpxLauncherCleanupUnknownError extends Error {
  readonly code = ACP_LAUNCHER_CLEANUP_UNKNOWN;
  constructor() {
    super('Agent cleanup could not be confirmed; the launcher report was retained so the remaining process tree can be adopted or stopped.');
    this.name = 'AcpxLauncherCleanupUnknownError';
  }
}
export class AcpxStoppedError extends Error {
  constructor() { super('ACP adapter is stopped'); this.name = 'AcpxStoppedError'; }
}
