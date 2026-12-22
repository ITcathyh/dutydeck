import { sleep as delay } from '@dutydeck/shared';
import type { PtyLike } from '../types.js';

export { delay };

/**
 * 写入用户消息前后的屏幕时序，参考 coder/agentapi（lib/screentracker）：
 * 屏幕已连续 0.5 秒没有变化就直接写入，CLI 还在输出时才等到静止；写入后等回显
 * 出现并稳定 300ms，最多等 2 秒。适配器可在发送 Enter 前再核对当前输入框。
 * CLI 还在输出时插入的按键会和它的重绘交错。
 *
 * 屏幕变化以 `lastOutputAt`（driver 按 PTY 输出打点）为准；后端不提供时不等待，
 * 保持原有时序。
 */

/** 回显出现前的检查间隔。 */
const POLL_MS = 50;
/** 写入前屏幕需连续不变的时长。agentapi 的 ScreenStabilityLength 是 2 秒，这里取 0.5 秒，
 *  控制每条消息的额外延迟；首写和后续写入都用它。 */
export const INPUT_QUIET_MS = 500;
/** 屏幕一直在变（如计时器刷新）时最多等这么久，之后照常写入。 */
export const INPUT_QUIET_TIMEOUT_MS = 10_000;
/** 回显出现后需稳定的时长。 */
export const INPUT_ECHO_SETTLE_MS = 300;
/** 回显最多等这么久（agentapi 的 writeStabilizeEchoTimeout），超时照常提交。 */
export const INPUT_ECHO_TIMEOUT_MS = 2_000;

/** 屏幕已静止 INPUT_QUIET_MS 就立即返回；否则睡到静止点，期间有新输出就顺延，最多等 INPUT_QUIET_TIMEOUT_MS。 */
export async function waitForQuietScreen(backend: PtyLike): Promise<void> {
  if (!backend.lastOutputAt) return;
  const deadline = Date.now() + INPUT_QUIET_TIMEOUT_MS;
  for (;;) {
    const wait = Math.min(backend.lastOutputAt() + INPUT_QUIET_MS, deadline) - Date.now();
    if (wait <= 0) return;
    await delay(wait);
  }
}

/** 等 `since` 之后写入的内容回显并稳定 INPUT_ECHO_SETTLE_MS，最多等 INPUT_ECHO_TIMEOUT_MS。 */
export async function waitForInputEcho(backend: PtyLike, since: number): Promise<void> {
  if (!backend.lastOutputAt) return;
  const deadline = Date.now() + INPUT_ECHO_TIMEOUT_MS;
  for (;;) {
    const outputAt = backend.lastOutputAt();
    const ready = outputAt >= since ? outputAt + INPUT_ECHO_SETTLE_MS : Date.now() + POLL_MS;
    const wait = Math.min(ready, deadline) - Date.now();
    if (wait <= 0) return;
    await delay(wait);
  }
}

/**
 * bracketed paste 写入 prompt（后端有 pasteText 就用它，tmux 侧是 load-buffer + paste-buffer -p -r），等 settleMs
 * 再发 Enter。内嵌的 \n 保持为内容，随后的 Enter 才是提交。waitForEcho 为真时等完 settleMs 再等回显稳定。
 */
export async function pasteAndSubmit(backend: PtyLike, prompt: string, { settleMs = 200, waitForEcho = false, beforePaste, beforeEnter }: {
  settleMs?: number;
  waitForEcho?: boolean;
  beforePaste?: () => void | Promise<void>;
  beforeEnter?: () => void | Promise<void>;
} = {}): Promise<void> {
  if (beforePaste) await beforePaste();
  const typedAt = Date.now();
  const pasted = await (backend.pasteText ? backend.pasteText(prompt) : backend.write('\x1b[200~' + prompt + '\x1b[201~'));
  if (pasted === false) throw new Error('Terminal backend did not confirm the paste');
  await delay(settleMs);
  if (waitForEcho) await waitForInputEcho(backend, typedAt);
  if (beforeEnter) await beforeEnter();
  const entered = await (backend.submitInput ? backend.submitInput() : backend.sendSpecialKeys ? backend.sendSpecialKeys('Enter') : backend.write('\r'));
  if (entered === false) throw new Error('Terminal backend did not confirm Enter');
}

/**
 * 写入 prompt 再提交：有按键接口时写入、等 200ms、发 Enter；否则写 fallbackText（默认就是 prompt）、等 1000ms、写 `\r`。
 * paste 为真时用 pasteText 代替 sendText；stopWhenRejected 为真时 sendText 返回 false 就不再提交。
 */
export async function submitPrompt(backend: PtyLike, prompt: string, options: { paste?: boolean; fallbackText?: string; stopWhenRejected?: boolean } = {}): Promise<void> {
  const input = options.paste ? backend.pasteText : backend.sendText;
  if (input && backend.sendSpecialKeys) {
    if ((await input.call(backend, prompt)) === false && options.stopWhenRejected) return;
    await delay(200);
    await backend.sendSpecialKeys('Enter');
  } else {
    await backend.write(options.fallbackText ?? prompt);
    await delay(1000);
    await backend.write('\r');
  }
}
