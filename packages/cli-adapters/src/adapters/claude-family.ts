import type { AdapterSessionContext, CliAdapter, PtyLike } from '../types.js';
import { pinnedSessionUuid } from '../resume-id.js';
import { relayCommandFrom, relayEnabled, relayPermissionHookTimeoutSeconds } from '@dutydeck/relay';
import { backgroundKindFor, DriverRecoveryError, errorMessage, matchingClaudeComposerBorders, PromptNotWrittenError } from '@dutydeck/shared';
import { claudeVersionAtLeast, probeClaudeCodeVersion, probeClaudeHookFailureBlock, secretGuardHookCommand, secretGuardToolMatcher } from '@dutydeck/shared/secret-guard';
import { delay, INPUT_ECHO_TIMEOUT_MS, waitForInputEcho, waitForQuietScreen } from './input-settle.js';
import { runSafeGit, safeGitEnvironment } from '@dutydeck/shared/safe-git';
import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';

const require = createRequire(import.meta.url);

/**
 * Claude Code 家族共用实现（claude-code / seed / relay）。
 *
 * Seed 与 Relay 是 Claude Code 的 fork（Relay 是 Seed 的当前发行名）：flag、
 * slash 命令、落盘会话布局逐字同构，只有二进制名、鉴权和数据根不同——当前契约
 * 不做复杂路径定位或桥接。所以三者
 * 在 dutydeck 侧真正的差异只剩 `id`，其余「命令行参数 + 输入时序 + idle pattern」
 * 完全一致，收敛到这里，避免三份逐字复制各自漂移。
 */

const STARTUP_POLL_MS = 100;
const STARTUP_TIMEOUT_MS = 30_000;
const TRUST_KEY_RETRY_MS = 1_000;

/** Claude 2.1.316 启动时等人回答、Dutydeck 不代答的确认框：标题行与告诉用户的名称。 */
const BLOCKING_STARTUP_DIALOGS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^Allow external CLAUDE\.md file imports\?$/, '是否允许导入工作目录外的 CLAUDE.md'],
  [/^(?:New MCP server found in this project: .+|\d+ new MCP servers found in this project)$/, '是否启用项目里的 MCP 服务'],
  [/^WARNING: Claude Code running in Bypass Permissions mode$/, '是否接受跳过权限确认模式'],
];

/** Claude 家族完成标记：`✳ Worked for 12s` 等耗时行。 */
export const CLAUDE_FAMILY_COMPLETION_RE =
  /[✳✻]\s*(?:Worked|Crunched|Cogitated|Cooked|Churned|Saut[eé]ed|Baked|Brewed) for \d+[smh]/;

/** Claude 家族主轮已结束、仍在等后台子 agent 的状态行：
 *  `✻ Waiting for 1 background agent to finish`（2.1.280 实测），
 *  子 agent 回报后 CLI 自己再开一轮续写结果。 */
const CLAUDE_FAMILY_BACKGROUND_WAIT_RE =
  /^\s*[✳✻]\s*Waiting for \d+ (?:background agents?|dynamic workflows?)(?: and \d+ dynamic workflows?)? to finish\b/;

/** 单次 send-keys 的最大 UTF-8 字节数：整行一次发会触发 Claude 家族的
 *  paste-burst 检测，所以每行都按小 chunk 分块键入。 */
export const CLAUDE_INPUT_CHUNK_BYTES = 96;

// A pause after a partial slash command can paint a suggestion past the cursor.
// Keep the slash name and its following delimiter together whenever they fit.
// An unfinished @mention does the same: its file list replaces the footer and stays until the mention ends.
const completionSuffix = /(?:^|[\s。、？！])(\/[\w.:-]*|@[^\s。、？！]*)$/u;

/** 按 UTF-8 字节预算切分，不切断 Unicode 码位。 */
export function chunkTextByUtf8Bytes(text: string, maxBytes: number = CLAUDE_INPUT_CHUNK_BYTES): string[] {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 4) {
    throw new RangeError('maxBytes must be an integer >= 4');
  }
  const chunks: string[] = [];
  let chunk = '';
  let chunkBytes = 0;
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, 'utf8');
    if (chunk && chunkBytes + charBytes > maxBytes) {
      const suffix = chunk.match(completionSuffix)?.[1] ?? '';
      const carry = Buffer.byteLength(suffix) + charBytes <= maxBytes ? suffix : '';
      chunks.push(chunk.slice(0, chunk.length - carry.length));
      chunk = carry;
      chunkBytes = Buffer.byteLength(carry);
    }
    chunk += char;
    chunkBytes += charBytes;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

/** 已接收过首次成功写入的 CLI 进程（按 processKey，没有就按后端对象）。 */
const firstWriteSeen = new WeakSet<object>();
/** 进程首次写入时，开头这几次写入落在 Ink 启动渲染期，间隔放长到 80ms；之后与平常一样 30ms。 */
const FIRST_WRITE_SETTLE_WRITES = 8;

/** 能完整显示这段草稿、不折行的终端大小。 */
export function claudeDraftViewport(draft: string): { columns: number; rows: number } {
  const lines = draft.split('\n');
  // 非 ASCII 字符按两列算，是显示宽度的上限。
  const columns = lines.reduce((max, line) => Math.max(max, line.length + (line.match(/[^\x00-\x7f]/g)?.length ?? 0) + 6), 0);
  // The composer shows at most half of the screen's rows; anything above that scrolls out of the check.
  return { columns, rows: lines.length * 2 + 20 };
}

/** 把视口放大到能完整显示这份草稿；返回还原函数。 */
function expandForDraft(backend: PtyLike, prompt: string): Promise<() => Promise<void>> | undefined {
  // Claude wraps at word boundaries and can hide the space at a visual line break.
  // Leave room for the full logical line and the native composer margins.
  const { columns, rows } = claudeDraftViewport(prompt);
  return backend.beginExpandedInput?.(columns, rows);
}

/** Claude 家族的输入时序：分块键入 + soft-newline，最后一个 Enter 才提交。 */
export async function writeClaudeFamilyInput(backend: PtyLike, prompt: string): Promise<void> {
  prompt = prompt.replace(/\r\n?/g, '\n');
  if (prompt.trim().length === 0) {
    throw new PromptNotWrittenError('Claude 输入为空或只有空白；没有写入终端，也没有发送 Enter。');
  }
  // After a soft newline Claude pads the previous row to the terminal width.
  // trailing whitespace on that row cannot be distinguished from the padding
  // in a fresh final read, so reject it before the first business byte.
  if (/[^\S\n]\n/.test(prompt)) {
    throw new PromptNotWrittenError('Claude 硬换行前的尾随空白无法在最终输入视图中完整核对；本条消息没有写入。');
  }
  // 末尾的反斜杠会让提交用的 Enter 变成换行，末尾的 @ 会留着文件补全列表；补一个空格隔开，Claude 记录消息时会去掉它。
  const padded = /(?:\\|@\S*)$/.test(prompt.slice(-CLAUDE_INPUT_CHUNK_BYTES));
  if (padded) prompt += ' ';
  const expand = () => expandForDraft(backend, prompt);
  const restoreViewport = await expand();
  try {
    await writeClaudeFamilyInputBody(backend, prompt, expand, padded);
  } finally {
    await restoreViewport?.();
  }
}

async function writeClaudeFamilyInputBody(backend: PtyLike, prompt: string, expand: () => Promise<() => Promise<void>> | undefined, padded: boolean): Promise<void> {
  const processKey = backend.processKey ?? backend;
  const isFirstWrite = !firstWriteSeen.has(processKey);
  if (isFirstWrite) await delay(200);
  // CLI 还在输出时键入会和它的重绘交错：先等屏幕静止，回显稳定后再提交。
  await waitForQuietScreen(backend);
  const typedAt = Date.now();
  let writes = 0;
  // 两次写入之间的最短间隔；核对输入框的时间算在间隔里，不再另外等。
  let settledAt = 0;
  let writeAttempted = false;
  let expectedDraft = '';
  const checkComposer = async (final = false) => {
    if (!backend.readScreen) {
      if (writeAttempted) throw new DriverRecoveryError('Claude 输入框在本次写入后无法复核；提交结果未知，原进程已保留', 'DRIVER_INPUT_UNCONFIRMED');
      throw new PromptNotWrittenError('Claude 写入前需要读取当前输入框；本条消息没有写入。');
    }
    const matchesScreen = async () => {
      let cursorRow: number | undefined;
      let screen: string;
      try { screen = await backend.readScreen!(row => { cursorRow = row; }); }
      catch (error) {
        const detail = errorMessage(error);
        if (writeAttempted) throw new DriverRecoveryError(`Claude 输入框在本次写入后无法复核；提交结果未知，原进程已保留：${detail}`, 'DRIVER_INPUT_UNCONFIRMED');
        throw new PromptNotWrittenError(`Claude 写入前无法读取当前输入框；本条消息没有写入：${detail}`);
      }
      if (!writeAttempted) return emptyClaudeComposer(screen, cursorRow);
      return await ownedClaudeComposerWithWrap(screen, expectedDraft, final, cursorRow)
        // 没有光标的后端（Herdr、裸 PTY）读不到行尾空格：只有上面补的那一个可以缺，它先于 Enter 送达，次序不会变。
        || final && padded && cursorRow === undefined && expectedDraft.endsWith(' ') && await ownedClaudeComposerWithWrap(screen, expectedDraft.slice(0, -1), true);
    };
    let owned = await matchesScreen();
    const deadline = Date.now() + INPUT_ECHO_TIMEOUT_MS;
    if (!writeAttempted) {
      // 视口刚放大时 Claude 可能还没重画完，这时还没写过任何字，等一等再下结论。
      while (!owned && backend.beginExpandedInput && Date.now() < deadline) {
        await delay(50);
        owned = await matchesScreen();
      }
      if (!owned) {
        throw new PromptNotWrittenError('Claude 当前输入框不是空白，可能有人工草稿、/compact 或 slash 菜单；本条消息没有写入，请处理后重发。');
      }
      return;
    }
    while (!owned && Date.now() < deadline) {
      await delay(50);
      owned = await matchesScreen();
    }
    if (!owned && backend.beginExpandedInput) {
      // 长草稿可能把输入框起始行滚出当前视口，而写入前的视口扩展可能未生效：
      // 重新申请一次扩展让 TUI 重排，再给一轮复核窗口，仍不匹配才按结果未知挂起。
      const restore = await expand();
      try {
        const reflowDeadline = Date.now() + 1000;
        while (!owned && Date.now() < reflowDeadline) {
          await delay(50);
          owned = await matchesScreen();
        }
      } finally {
        await restore?.();
      }
    }
    if (!owned) {
      throw new DriverRecoveryError('Claude 输入框在本次写入后发生变化；提交结果未知，原进程已保留，未自动重发', 'DRIVER_INPUT_UNCONFIRMED');
    }
  };
  const write = async (operation: () => void | boolean | Promise<void | boolean>, typed = '', final = false) => {
    const checkedAt = Date.now();
    await checkComposer(final);
    backend.noteCheck?.(Date.now() - checkedAt);
    if (settledAt > Date.now()) await delay(settledAt - Date.now());
    writeAttempted = true;
    writes++;
    const result = await operation();
    settledAt = Date.now() + (isFirstWrite && writes <= FIRST_WRITE_SETTLE_WRITES ? 80 : 30);
    if (result !== false) firstWriteSeen.add(processKey);
    expectedDraft += typed;
  };
  const text = (value: string) => backend.sendText ? backend.sendText(value) : backend.write(value);
  const enter = () => backend.sendSpecialKeys ? backend.sendSpecialKeys('Enter') : backend.write('\r');
  const submit = () => backend.submitInput ? backend.submitInput() : enter();

  // 实测 Claude 2.1.295：分块键入不会折叠成无法归属的 paste 摘要；
  // 多行用反斜杠 + Enter 留在 composer，最后一次 Enter 才提交。
  const lines = prompt.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const softNewline = i < lines.length - 1;
    const includeMarker = softNewline && completionSuffix.test(line.slice(-CLAUDE_INPUT_CHUNK_BYTES));
    for (const chunk of chunkTextByUtf8Bytes(includeMarker ? line + '\\' : line)) {
      await write(() => text(chunk), chunk);
    }
    if (softNewline) {
      if (!includeMarker) {
        await write(() => text('\\'), '\\');
      }
      await write(enter, '', includeMarker);
      expectedDraft += '\n';
    }
  }
  await delay(settledAt - Date.now() + 500);
  await waitForInputEcho(backend, typedAt);
  await write(submit, '', true);
}

/** 画面上输入框里的草稿，不要求下面是认识的页脚（可能正盖着补全列表或提示）；找不到输入框返回 undefined。 */
function composerDraft(screen: string): string | undefined {
  const rows = screen.replace(/\r/g, '').split('\n');
  const lines = rows.map(line => line.trim());
  for (let top = lines.length - 3; top >= 0; top--) {
    if (!/^❯(?:\s|$)/.test(lines[top + 1]!)) continue;
    const bottom = lines.findIndex((line, index) => index > top + 1 && matchingClaudeComposerBorders(lines[top], line));
    if (bottom < 0) continue;
    const draft = rows.slice(top + 1, bottom).join('\n').replace(/^\s*❯/, '');
    return /^\s*Try "[^"\r\n]+"\s*$/.test(draft) ? '' : draft;
  }
  return undefined;
}

/**
 * 输入框里的草稿是不是只有我们自己键入的内容：开头一致，其余按顺序都出自 prompt（可以少字，不能多字）。
 * 空白和反斜杠不比：Claude 会吃掉 Tab 和换行用的反斜杠。开头一致说明前半段没有被提前提交走。
 */
export function ownsClaudeDraft(screen: string, prompt: string): boolean {
  const compact = (text: string) => Array.from(text.replace(/[\s\\]/g, ''));
  const draft = compact(composerDraft(screen) ?? ''), expected = compact(prompt);
  if (!draft.length || draft.slice(0, 16).join('') !== expected.slice(0, Math.min(16, draft.length)).join('')) return false;
  let at = 0;
  for (const char of expected) if (draft[at] === char) at++;
  return at === draft.length;
}

/** 清掉停在输入框里的自己的草稿，只按一次 Ctrl-C（空闲且有草稿时它只清空输入框）。不能确认是自己的、或没清干净，返回 false。 */
export async function discardClaudeDraft(backend: PtyLike, prompt: string, busy: (screen: string) => boolean): Promise<boolean> {
  if (!backend.readScreen) return false;
  const restore = await expandForDraft(backend, prompt);
  try {
    const screen = await backend.readScreen();
    if (busy(screen) || !ownsClaudeDraft(screen, prompt)) return false;
    await (backend.sendSpecialKeys ? backend.sendSpecialKeys('C-c') : backend.write('\x03'));
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      await delay(100);
      // 清空后页脚会短暂显示 ctrl+c again to exit；等它消失，后面的键入和取消才不会碰上退出。
      const after = await backend.readScreen();
      if (composerDraft(after)?.trim() === '' && !/\bctrl\+c again to exit\b/i.test(after)) return true;
    }
    return false;
  } finally { await restore?.(); }
}

/**
 * 计划阶段守卫不拦的 Claude 工具：只读、搜索、联网读取、待办和子 agent（子 agent 自己的工具调用照样过 hook）。
 * 其余工具（Bash、Edit、Write、MCP 工具等）都要过守卫；Bash 由守卫脚本按只读白名单判断。
 */
export const claudePlanGuardMatcher = '^(?!(?:Read|Glob|Grep|LS|NotebookRead|WebFetch|WebSearch|TodoWrite|TodoRead|Task|Agent|Skill|ToolSearch|AskUserQuestion|BashOutput|TaskOutput|ListAgents|ListMcpResourcesTool|ReadMcpResourceTool|ReadMcpResourceDirTool)$)';

/** full-trust 姿态：同时跳过工具权限确认与危险模式提示。 */
export function pushClaudeFamilyBypassArgs(args: string[], permissionMode: AdapterSessionContext['permissionMode']): void {
  if (permissionMode !== 'full-trust') return;
  args.push('--dangerously-skip-permissions');
  args.push(
    '--settings',
    JSON.stringify({
      skipDangerousModePermissionPrompt: true,
      permissions: { defaultMode: 'bypassPermissions' },
    }),
  );
}

const screenRows = (screen: string, cursorRow?: number) => {
  const rows = screen.replace(/\r/g, '').split('\n');
  while (cursorRow === undefined && rows.length > 0 && rows[0]!.trim().length === 0) rows.shift();
  while (rows.length > 0 && rows.at(-1)!.trim().length === 0) rows.pop();
  return rows;
};
const screenLines = (screen: string) => screenRows(screen).map(line => line.trim());
// 2.1.287 paints an empty composer's hint as `❯ Try "…"`. Require
// its complete matching box, so arbitrary drafts/history are not readiness.
const emptyComposerLine = (lines: string[], index: number) => lines[index] === '❯'
  || (/^❯\s+Try "[^"\r\n]+"$/.test(lines[index] ?? '')
    && matchingClaudeComposerBorders(lines[index - 1], lines[index + 1]));
/**
 * 输入框下方的权限模式状态栏：⏵⏵ bypass permissions / auto mode / accept edits、⏸ manual / plan mode、? for shortcuts。
 * 右侧可能并排「Not logged in · Run /login」「new task? /clear to save …」；粘贴后还可能出现瞬时的 paste again to expand。
 */
const MODE_FOOTER_RE = /^(?:(?:⏵⏵|⏸) [a-z ]+ on\b|\? for shortcuts\b|paste again to expand\b)/;
/** 模式栏下面可能再叠几行通知：更新成功或失败、用量快到上限（2.1.357）、claude.ai 连接器停用（2.1.358）、刚删掉输入框内容后的找回提示。 */
const BELOW_FOOTER_RE = /^(?:✔ .*|✘ Auto-update failed · Try claude doctor or npm i -g @anthropic-ai\/claude-code|You've used \d+% of your .+ limit\b.*|⚠ claude\.ai connectors are disabled\b.*|Ctrl\+Y to paste deleted text)$/;
export function claudeModeFooterIndex(lines: string[]): number {
  const last = lines.at(-1) ?? '';
  // 没有光标证据的画面只认已知页脚，包括替换模式栏的更新通知。
  if (/^• (?:updated to \d+\.\d+\.\d+|\d+ new features?) · \/changelog$/.test(last)) return lines.length - 1;
  let footer = lines.length - 1;
  while (BELOW_FOOTER_RE.test(lines[footer] ?? '')) footer--;
  return MODE_FOOTER_RE.test(lines[footer] ?? '') ? footer : -1;
}
const blocksComposer = (line: string) => /[❯›]|^─{8,}$|^(?:Permission required|Do you want to (?:proceed|allow)|Select an option|Enter to (?:select|confirm)|Accessing workspace:|Quick safety check:|Security guide)\b/i.test(line);
const asksForKey = (line: string) => /^\/[\w:-]+(?:\s|$)|\b(?:enter|esc|escape|confirm|select|approve|cancel|press|y\/n)\b|\?$/i.test(line);
// The verified tmux cursor is at the end of the last input row. Anchor the
// box there even when Claude replaces the mode line with a transient notice.
// Without that proof, a quoted box in history still needs a known footer.
function composerBottom(lines: string[], cursorRow?: number): number {
  let footer = claudeModeFooterIndex(lines);
  // 模式栏下面还可能多一行提示（用量提醒、终端设置建议等）；有光标定位输入框时，认倒数第二行的模式栏。
  if (footer < 0 && cursorRow !== undefined && MODE_FOOTER_RE.test(lines.at(-2) ?? '')
    && !blocksComposer(lines.at(-1)!) && !asksForKey(lines.at(-1)!)) footer = lines.length - 2;
  const end = footer < 0 ? lines.length : footer;
  const border = /^─{8,}$/;
  let bottom = cursorRow === undefined ? footer - 1 : cursorRow + 1;
  if (cursorRow === undefined) {
    if (footer < 3) return -1;
    while (bottom > footer - 3 && !border.test(lines[bottom]!)) bottom--;
  }
  if (bottom < 2 || bottom >= end || !border.test(lines[bottom]!)) return -1;
  // Up to two statusLine rows and, when the mode line is absent, one notice.
  const status = lines.slice(bottom + 1, end);
  if (status.length > (footer < 0 ? 3 : 2)) return -1;
  if (status.some(blocksComposer)) return -1;
  if (footer < 0 && status.some(asksForKey)) return -1;
  return bottom;
}

function emptyComposerAtBottom(lines: string[], cursorRow?: number): boolean {
  const bottom = composerBottom(lines, cursorRow);
  return bottom >= 2 && matchingClaudeComposerBorders(lines[bottom - 2], lines[bottom])
    && emptyComposerLine(lines, bottom - 1);
}

function minimalComposer(lines: string[]): { observed: string; trailing: string[] } | undefined {
  if (!/^Claude Code v\d/.test(lines[0] ?? '')) return undefined;
  const prompt = lines.findIndex((line, index) => index > 0 && /^❯(?:\s|$)/.test(line));
  if (prompt < 1 || !lines.slice(1, prompt).every(line => CLAUDE_FAMILY_COMPLETION_RE.test(line))) return undefined;
  return { observed: lines[prompt]!.replace(/^❯\s*/, ''), trailing: lines.slice(prompt + 1) };
}

function emptyMinimalComposer(lines: string[]): boolean {
  const minimal = minimalComposer(lines);
  return minimal?.observed === '' && minimal.trailing.length === 0;
}

const canonical = (text: string) => text.replace(/\\(?=\n)/g, '');
// expected 每行末尾恰好多一个换行用的反斜杠；画面上它通常已被 Claude 吃掉，剩下的反斜杠属于正文，不能再去一次。
const drawn = (text: string) => [text, canonical(text)].map(glyphs);
// tmux 3.3 给 ⚠️、1️⃣、🏳️‍🌈 这类图标算的格数和 Claude 不同，画面上会在后面多一个空格，或者只剩第一个字符（👩🏽‍⚕️ 只剩 👩）。
// 两边都只留图标的第一个字符、去掉后面的空格再比。
const glyphs = (text: string) => text.replace(/(\p{Extended_Pictographic}|[0-9#*](?=\uFE0F))[\uFE0F\u20E3\u{1F3FB}-\u{1F3FF}]*(?:\u200D\p{Extended_Pictographic}[\uFE0F\u{1F3FB}-\u{1F3FF}]*)* */gu, '$1');

function ownedMinimalComposer(lines: string[], expected: string, final: boolean, rows = lines): boolean {
  const minimal = minimalComposer(lines);
  if (!minimal) return false;
  const prompt = lines.findIndex((line, index) => index > 0 && /^❯(?:\s|$)/.test(line));
  const observed = rows[prompt]!.replace(/^❯[  ]?/, '');
  const trailing = rows.slice(prompt + 1);
  let actual: string;
  if (trailing.every(line => /^\.+$/.test(line))) actual = observed;
  else {
    // Minimal custom backends expose physical rows but no wrap metadata. Only
    // a single logical input line may be rejoined; hard newlines stay semantic.
    if (expected.includes('\n')) return false;
    actual = [observed, ...trailing].join('');
  }
  if (!final && actual === ' ') actual = '';
  const expectedText = glyphs(canonical(expected));
  return drawn(actual).some(text => text === expectedText || !final && expectedText.startsWith(text));
}

function ownedComposerAtBottom(lines: string[], expected: string, final: boolean, rows = lines, wrapWidths?: number[], cursorRow?: number): boolean {
  const bottom = composerBottom(lines, cursorRow);
  for (let top = bottom - 2; top >= 0; top--) {
    if (!/^❯(?:\s|$)/.test(lines[top + 1] ?? '') || !matchingClaudeComposerBorders(lines[top], lines[bottom])) continue;
    const draft = rows.slice(top + 1, bottom);
    draft[0] = draft[0]!.replace(/^❯[  ]?/, '');
    const nativeContinuationIndent = rows[top + 1]!.startsWith('❯ ');
    if (nativeContinuationIndent) {
      for (let index = 1; index < draft.length; index++) draft[index] = draft[index]!.replace(/^  /, '');
    }
    let observed = draft.join('\n');
    // These are renderer hints, not text that Dutydeck typed.
    if (/^Try "[^"\r\n]+"$/.test(observed)) observed = '';
    if (expected === '/compact' && observed === '/compact  <optional custom summarization instructions>') observed = '/compact';
    // Only the soft-newline marker is presentation syntax. Spaces, tabs and
    // hard newlines are semantic and must survive the comparison unchanged.
    if (!final && observed === ' ') observed = '';
    const expectedText = glyphs(canonical(expected));
    const matches = (shown: string) => drawn(shown).some(actual => actual === expectedText || !final && (expectedText.startsWith(actual)
      // A soft Enter can return before Claude paints the next blank row.
      // Only this writer's exact trailing marker may stand for that pending
      // newline during an intermediate read; final Enter never accepts it.
      || expected.endsWith('\\\n') && actual === glyphs(canonical(expected.slice(0, -1)))));
    // Intermediate reads may lag a chunk. The final Enter requires the
    // complete owned draft: never an empty/prefix/suffix/paste-summary guess.
    if (!(wrapWidths && nativeContinuationIndent && draft.length > 1) && matches(observed)) return true;
    if (wrapWidths && nativeContinuationIndent && draft.length > 1) {
      const widths = wrapWidths.slice(top + 1, bottom);
      const wrapColumn = (wrapWidths[top] ?? 0) - 2;
      let wrapped = draft[0]!;
      for (let index = 1; index < draft.length; index++) {
        wrapped += (widths[index - 1]! >= wrapColumn ? '' : '\n') + draft[index];
      }
      if (matches(wrapped)) return true;
    }
  }
  return false;
}

function ownedCompactPaletteAtBottom(lines: string[]): boolean {
  for (let border = lines.length - 3; border >= 2; border--) {
    if (!matchingClaudeComposerBorders(lines[border - 2], lines[border])
      || !/^❯\s+\/compact(?:\s+<optional custom summarization instructions>)?$/.test(lines[border - 1] ?? '')
      || !/^\/compact\s+Free up context by summarizing the conversation so far$/.test(lines[border + 1] ?? '')) continue;
    return lines.slice(border + 2).every(line => !/[❯›]/.test(line));
  }
  return false;
}

function ownedCompactCommandMenuAtBottom(lines: string[]): boolean {
  const footer = claudeModeFooterIndex(lines);
  if (footer < 0) return false;
  let selected = -1;
  for (let index = lines.length - 1; index >= 0; index--) {
    if (/^❯ \/compact +Free up context by summarizing the conversation so far$/.test(lines[index] ?? '')) { selected = index; break; }
  }
  if (selected < 0 || !/^\/autocompact +Set how full the context gets before auto-summarizing$/.test(lines[selected + 1] ?? '')) return false;
  if (lines.slice(selected + 2, footer).every(line => line.length === 0)) return true;
  // Claude 2.1.295 keeps the owned composer below its aligned command menu.
  // Accept that exact box, not a trimmed draft or an arbitrary status/menu row.
  return selected + 5 === footer
    && matchingClaudeComposerBorders(lines[selected + 2], lines[selected + 4])
    && /^❯[  ]?\/compact$/.test(lines[selected + 3] ?? '');
}

/** Exact native slash-menu evidence; unlike a plain composer, its hidden cursor
 * does not require reconstructing arbitrary user text from terminal padding. */
export function ownedClaudeCompactMenu(screen: string): boolean {
  const lines = screenLines(screen);
  return ownedCompactPaletteAtBottom(lines) || ownedCompactCommandMenuAtBottom(lines);
}

/** Shared business/maintenance composer contract for Claude writers and driver guards. */
export function ownedClaudeComposer(screen: string, expected: string, final = true, wrapWidths?: number[], cursorRow?: number): boolean {
  const rows = screenRows(screen, cursorRow);
  const lines = rows.map(line => line.trim());
  return ownedComposerAtBottom(lines, expected, final, rows, wrapWidths, cursorRow)
    || cursorRow === undefined && (ownedMinimalComposer(lines, expected, final, rows)
      || expected === '/compact' && ownedClaudeCompactMenu(screen));
}

/** Measure native physical rows before accepting hard newlines or full-width wraps. */
export async function ownedClaudeComposerWithWrap(screen: string, expected: string, final = true, cursorRow?: number): Promise<boolean> {
  const rows = screenRows(screen, cursorRow);
  if (rows.length === 0) return false;
  const synchronous = ownedClaudeComposer(screen, expected, final, undefined, cursorRow);
  if (synchronous && !expected.includes('\n')) return true;
  const nativeComposer = rows.some(row => row.startsWith('❯ '));
  if (!nativeComposer) return synchronous;
  // 有光标时输入框就在光标上方最近的提示符处，更早的历史行不必测量宽度。
  let first = cursorRow ?? 0;
  while (first > 0 && !rows[first]!.startsWith('❯ ')) first--;
  first = Math.max(0, first - 1);
  const measured = rows.slice(first);
  const { Terminal } = require('@xterm/headless') as typeof import('@xterm/headless');
  const terminal = new Terminal({
    cols: Math.max(2, ...measured.map(row => row.length * 2 + 2)),
    rows: measured.length,
    scrollback: 0,
    allowProposedApi: true,
  });
  try {
    await new Promise<void>(resolve => terminal.write(measured.join('\r\n'), resolve));
    const widths = rows.map((_, index) => {
      const line = index < first ? undefined : terminal.buffer.active.getLine(index - first);
      let width = 0;
      if (line) {
        for (let column = 0; column < line.length; column++) {
          const cell = line.getCell(column);
          if (cell && cell.getChars().length > 0) width = column + cell.getWidth();
        }
      }
      return width;
    });
    return ownedClaudeComposer(screen, expected, final, widths, cursorRow);
  } finally {
    terminal.dispose();
  }
}

export function emptyClaudeComposer(screen: string, cursorRow?: number): boolean {
  const lines = screenRows(screen, cursorRow).map(line => line.trim());
  return emptyComposerAtBottom(lines, cursorRow) || cursorRow === undefined && emptyMinimalComposer(lines);
}

function isComposerScreen(screen: string, cursorRow?: number): boolean {
  const lines = screenRows(screen, cursorRow).map(line => line.trim());
  const composerLine = (_line: string, index: number) => emptyComposerLine(lines, index);
  // Resuming long history can scroll the version banner out of capture-pane.
  // Accept only the complete current empty composer, never a lone historical prompt glyph.
  const resumedComposer = emptyComposerAtBottom(lines, cursorRow);
  const choiceMenu = lines.some((line, index) => /^(?:Permission required|Do you want to (?:proceed|allow)|Select an option|Enter to select)\b/i.test(line)
    && lines.slice(index + 1, index + 4).some(choice => /^❯\s+\S/.test(choice)));
  return lines.filter(composerLine).length === 1
    && (lines.some(line => /Claude Code v\d/.test(line)) || resumedComposer)
    && !lines.some(line => /^(Accessing workspace:|Quick safety check:|Security guide|Enter to confirm)/.test(line))
    && !lines.some(line => /^(?:❯\s*)?(?:No, exit|Yes, I trust this folder)$/.test(line))
    && !choiceMenu;
}

/** 标题之下还要有确认框的操作提示，历史输出里同样的一行字不算。 */
function blockingStartupDialog(screen: string): string | undefined {
  const lines = screenLines(screen);
  for (const [title, name] of BLOCKING_STARTUP_DIALOGS) {
    const index = lines.findIndex(line => title.test(line));
    if (index >= 0 && lines.slice(index + 1).some(line => /^(?:Enter to confirm|Space to select) · Esc to /.test(line))) return name;
  }
  return undefined;
}

function trustSelection(screen: string, cwd: string | undefined): 'No, exit' | 'Yes, I trust this folder' | undefined {
  if (!cwd) return undefined;
  const lines = screen.replace(/\r/g, '').split('\n').map(line => line.trim()).filter(Boolean);
  const workspaceIndexes = lines.reduce<number[]>((indexes, line, index) => {
    if (line === 'Accessing workspace:') indexes.push(index);
    return indexes;
  }, []);
  if (workspaceIndexes.length !== 1) return undefined;
  const workspaceIndex = workspaceIndexes[0]!;
  const prefix = lines.slice(0, workspaceIndex);
  // capture-pane retains the top separator; the local xterm viewport removes
  // box drawing, leaving no prefix. Neither path may contain other content.
  if (!((prefix.length === 0) || (prefix.length === 1 && /^─+$/.test(prefix[0]!)))) return undefined;
  // A cwd wider than the terminal is hard-wrapped onto consecutive rows (observed on 2.1.318 at
  // 120 columns). Take the fewest rows whose concatenation is exactly cwd, leaving room for the
  // rows after the path: at least one explanation row, Security guide, both choices and the footer.
  const rowsAfterPath = 5;
  let pathRows = 0;
  let joined = '';
  for (let rows = 1; workspaceIndex + 1 + rows + rowsAfterPath <= lines.length && joined.length <= cwd.length; rows++) {
    joined += lines[workspaceIndex + rows]!;
    if (joined === cwd) { pathRows = rows; break; }
  }
  if (pathRows === 0) return undefined;
  const explanationStart = workspaceIndex + 1 + pathRows;
  const guideIndex = lines.indexOf('Security guide');
  if (guideIndex < explanationStart + 1 || lines.lastIndexOf('Security guide') !== guideIndex) return undefined;
  const explanation = lines.slice(explanationStart, guideIndex).join(' ');
  if (explanation !== 'Quick safety check: Is this a project you created or one you trust? '
    + "(Like your own code, a well-known open source project, or work from your team). If not, take a moment to review what's in this folder first. "
    + "Claude Code'll be able to read, edit, and execute files here."
    || lines[guideIndex + 3] !== 'Enter to confirm · Esc to cancel'
    || guideIndex + 4 !== lines.length) return undefined;
  const choices = lines.slice(guideIndex + 1, guideIndex + 3).map(line => ({
    label: line.replace(/^❯\s*/, ''), selected: line.startsWith('❯'),
  }));
  if (choices[0]!.label !== 'No, exit' || choices[1]!.label !== 'Yes, I trust this folder'
    || choices.filter(choice => choice.selected).length !== 1) return undefined;
  return choices.find(choice => choice.selected)!.label as 'No, exit' | 'Yes, I trust this folder';
}

const TRUST_PAGE_TITLE = /^Trust this .+\?$/;
/** 2.1.357 起的信任页：标题在最上面（tmux 画面多一行分隔线），操作提示在最下面，中间才是目录、说明和选项。 */
function trustPageRows(screen: string): string[] | undefined {
  const lines = screenLines(screen).filter(Boolean);
  if (/^─+$/.test(lines[0] ?? '')) lines.shift();
  return TRUST_PAGE_TITLE.test(lines[0] ?? '') && lines.at(-1) === 'enter to confirm · esc to cancel' ? lines : undefined;
}
interface TrustPage { repository: boolean; directories: string[]; selection: 'No, exit' | 'Yes, I trust this folder' }
/** 逐项核对整页。目录后面多一行提醒、换了选项或说明的都不认，留给人看。 */
function trustPage(screen: string): TrustPage | undefined {
  const lines = trustPageRows(screen);
  const repository = lines?.[0] === 'Trust this repository?';
  if (!lines || !repository && lines[0] !== 'Trust this folder?') return undefined;
  const body = lines.slice(1, -3), [no, yes] = lines.slice(-3, -1);
  const explanationStart = body.findIndex(line => line.startsWith('Files here can run code without asking.'));
  if (explanationStart < 1
    || !/^Files here can run code without asking\. Learn more(?:: https:\/\/code\.claude\.com\/docs\/en\/permissions)?$/.test(body.slice(explanationStart).join(' '))) return undefined;
  const approval = repository ? 'Yes, I trust this repository' : 'Yes, I trust this folder';
  const selection = no === '❯ No, exit' && yes === approval ? 'No, exit' : no === 'No, exit' && yes === `❯ ${approval}` ? 'Yes, I trust this folder' : undefined;
  // 放不下的目录折成多行，每行前面画一道竖线。
  return selection && { repository, directories: body.slice(0, explanationStart).map(line => line.replace(/^│\s*/, '')), selection };
}

const TRUST_GIT_TIMEOUT_MS = 5_000;
/** 会话目录所属的主仓库根目录，由 Git 解析；linked 表示会话目录在关联的 worktree 里。裸仓库没有根目录，按解析不出处理。 */
async function sessionRepository(cwd: string): Promise<{ cwd: string; root: string; linked: boolean } | undefined> {
  const resolved = await realpath(cwd);
  const env = safeGitEnvironment(process.env, { GIT_OPTIONAL_LOCKS: '0' });
  const locate = async (directory: string) => {
    const { stdout } = await runSafeGit(['-C', directory], ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir'], { env, timeout: TRUST_GIT_TIMEOUT_MS });
    const paths = stdout.replace(/\n$/, '').split('\n');
    if (paths.length !== 3) throw new Error('Unexpected git rev-parse output');
    const [top, gitDir, common] = await Promise.all(paths.map(path => realpath(path)));
    return { top: top!, gitDir: gitDir!, common: common! };
  };
  const session = await locate(resolved);
  if (resolved !== session.top && !resolved.startsWith(`${session.top}/`)) return undefined;
  if (session.gitDir === session.common) return { cwd: resolved, root: session.top, linked: false };
  // worktree 的公共 Git 目录是 <主仓库>/.git；再从那里解析一次，确认它确实是主仓库的根目录。
  const root = dirname(session.common), main = await locate(root);
  return main.top === root && main.gitDir === session.common && main.common === session.common ? { cwd: resolved, root, linked: true } : undefined;
}
/** 页面上的仓库就是会话目录所属的主仓库，worktree 页的「Opened from」就是会话目录。解析失败、超时、对不上都算没确认。 */
async function confirmsSessionRepository(directories: string[], cwd: string): Promise<boolean> {
  const session = await Promise.race([sessionRepository(cwd).catch(() => undefined), delay(TRUST_GIT_TIMEOUT_MS).then(() => undefined)]);
  if (!session) return false;
  if (!session.linked) return directories.join('') === session.root;
  return directories.some((_row, index) => directories.slice(0, index).join('') === session.root
    && directories.slice(index).join('') === `Opened from ${session.cwd}`);
}
/** 会话目录在仓库的子目录或 worktree 里时，这一页要信任的是整个仓库（可能还包含家目录），范围大于会话目录。 */
function repositoryTrustError(title: string, permissionMode: AdapterSessionContext['permissionMode']): Error {
  const scope = title !== 'Trust this repository?' ? '整个仓库和你的家目录，Dutydeck 不会替你同意'
    : permissionMode === 'full-trust' ? '整个仓库，没能确认它就是本会话目录所属的仓库' : '整个仓库，不只是本会话的目录';
  return new Error(`Claude 停在目录信任页，要信任的是${scope}，这条消息没有执行。请打开终端核对页面上的目录，选择同意后重新发送；同一个仓库只需确认一次。`);
}

/** 启动超时时最后一屏的类别，只用于报错提示处理办法，不带屏幕原文。 */
function startupScreenCategory(screen: string): '目录信任页未能核对' | '空白' | '未识别' {
  // 认不出的信任页和已认出但自动确认按键没生效的信任页，都要用户去终端确认目录。
  if (screenLines(screen).some(line => line === 'Accessing workspace:' || TRUST_PAGE_TITLE.test(line))) return '目录信任页未能核对';
  if (!screen.replace(/\s/g, '')) return '空白';
  return '未识别';
}

/**
 * Claude (2.1.267, reworded in 2.1.357) may ask whether a newly-entered cwd is trusted even when
 * bypass permissions is supplied. This is deliberately narrow: only the
 * observed workspace-trust dialog for this exact cwd, or for the repository Git
 * resolves for it, is accepted, and only full-trust is allowed to choose its
 * affirmative option.
 */
export async function prepareClaudeFamilyInput(backend: PtyLike, ctx: AdapterSessionContext): Promise<void> {
  if (!backend.readScreen) {
    throw new Error('Claude startup confirmation requires a terminal screen reader');
  }

  const startedAt = Date.now();
  let lastDownAt = -Infinity;
  let lastEnterAt = -Infinity;
  let screen = '';
  let confirmedDirectories: string | undefined;
  while (Date.now() - startedAt < STARTUP_TIMEOUT_MS) {
    let cursorRow: number | undefined;
    screen = await backend.readScreen(row => { cursorRow = row; });
    const repositoryTitle = trustPageRows(screen)?.[0]?.match(/^Trust this repository\b.*/)?.[0];
    if (repositoryTitle && (ctx.permissionMode !== 'full-trust' || repositoryTitle !== 'Trust this repository?')) throw repositoryTrustError(repositoryTitle, ctx.permissionMode);
    const page = trustPage(screen);
    if (page?.repository) {
      const directories = JSON.stringify(page.directories);
      if (directories !== confirmedDirectories) {
        if (!ctx.cwd || !await confirmsSessionRepository(page.directories, ctx.cwd)) throw repositoryTrustError(repositoryTitle!, ctx.permissionMode);
        // Git 解析期间画面可能变了：重新读屏，仍是同一页才按键。
        confirmedDirectories = directories;
        continue;
      }
    }
    const selection = trustSelection(screen, ctx.cwd)
      ?? (page && (page.repository || page.directories.join('') === ctx.cwd) ? page.selection : undefined);
    const trustScreen = selection !== undefined;

    if (trustScreen && ctx.permissionMode !== 'full-trust') {
      throw new Error('Claude 正在确认此目录是否可信（目录信任页），这条消息没有执行。请通过终端确认目录，选择同意后重新发送。');
    }

    // The page can redraw while we poll. Never carry the authority granted
    // by an earlier render into a different or partially-rendered dialog.
    if (!trustScreen) {
      if (isComposerScreen(screen, cursorRow)) return;
      const dialog = blockingStartupDialog(screen);
      if (dialog) throw new Error(`Claude 启动停在“${dialog}”确认框，请在终端里选择后再发送任务。`);
      await delay(STARTUP_POLL_MS);
      continue;
    }

    // Ink can discard a key while its first frame is still settling. Retry
    // only the exact current trust selection, at a bounded cadence and only
    // until this page disappears; do not reuse a historical selection.
    const now = Date.now();
    if (selection === 'No, exit' && now - lastDownAt >= TRUST_KEY_RETRY_MS) {
      lastDownAt = now;
      if (backend.sendSpecialKeys) (await backend.sendSpecialKeys('Down'));
      else (await backend.write('\x1b[B'));
    } else if (selection === 'Yes, I trust this folder' && now - lastEnterAt >= TRUST_KEY_RETRY_MS) {
      lastEnterAt = now;
      if (backend.sendSpecialKeys) (await backend.sendSpecialKeys('Enter'));
      else (await backend.write('\r'));
    }
    await delay(STARTUP_POLL_MS);
  }
  // 仓库信任页多了或少了内容，或按键一直没生效：说清楚要信任的范围。
  const title = trustPageRows(screen)?.[0];
  if (title === 'Trust this repository?') throw repositoryTrustError(title, ctx.permissionMode);
  throw new Error(`Claude 启动尚未就绪（最后屏幕：${startupScreenCategory(screen)}），请打开终端处理启动确认后再发送任务。`);
}

/** 官方 Claude Code 接受隐藏参数 --append-system-prompt-file 的最低已验证版本（2.1.201、2.1.325 实测）。 */
const CLAUDE_SYSTEM_PROMPT_FILE_MIN_VERSION = [2, 1, 201];
export interface ClaudeSystemPromptSupport { file: boolean; snapshotFlag: boolean }
const claudeHelpProbes = new Map<string, Promise<string | undefined>>();

/**
 * 官方 Claude Code 的系统提示能力：版本判定能否用文件交付，--help 判定有没有 --system-prompt-snapshot。
 * 有这个参数的版本默认把对话首个请求的系统提示记下、续接时沿用旧文本（2.1.325 实测），续接或分叉时要关掉才能用上新文件；
 * 2.1.201 没有这个参数，续接时直接用新文件（实测）。执行失败或输出不认识都按不支持处理，且不缓存。
 */
export async function probeClaudeSystemPrompt(options: { command: string; env: Record<string, string>; cwd?: string }): Promise<ClaudeSystemPromptSupport> {
  const version = await probeClaudeCodeVersion(options);
  if (!claudeVersionAtLeast(version, CLAUDE_SYSTEM_PROMPT_FILE_MIN_VERSION)) return { file: false, snapshotFlag: false };
  const { command, env, cwd = process.cwd() } = options;
  // The version probe already resolved this executable; an upgrade changes its version and so this key.
  const key = JSON.stringify([command, env.PATH ?? '', cwd, version]);
  let help = claudeHelpProbes.get(key);
  if (!help) {
    help = new Promise(resolve => execFile(command, ['--help'], {
      cwd, env: { ...env, NO_COLOR: '1' }, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024, windowsHide: true,
    }, (error, stdout) => resolve(error ? undefined : stdout)));
    claudeHelpProbes.set(key, help);
    void help.then(text => { if (text === undefined) claudeHelpProbes.delete(key); });
  }
  const text = await help;
  return text === undefined ? { file: false, snapshotFlag: false } : { file: true, snapshotFlag: /--system-prompt-snapshot\b/.test(text) };
}

/** 建一个 Claude 家族适配器；三者只有 id 不同。 */
export function createClaudeFamilyAdapter(id: string): CliAdapter {
  let guardFailureBlock = false;
  let systemPrompt: ClaudeSystemPromptSupport | undefined;
  return {
    id,
    capabilities: { resume: true, nativeInputReceipt: true, ...(id === 'claude-code' ? { programStatus: true, midTurnInput: true } : {}) },

    async prepareLaunch(ctx: AdapterSessionContext, env: Record<string, string>): Promise<void> {
      // Only upstream Claude Code has verified onFailure and system-prompt
      // file contracts. Seed, Relay and failed/unknown probes keep neither.
      if (id !== 'claude-code') { guardFailureBlock = false; systemPrompt = undefined; return; }
      const probe = { command: ctx.command || 'claude', env, cwd: ctx.cwd };
      [guardFailureBlock, systemPrompt] = await Promise.all([probeClaudeHookFailureBlock(probe), probeClaudeSystemPrompt(probe)]);
    },

    guardFailureBlock: () => guardFailureBlock,

    systemPromptArgs(continued: boolean) {
      if (!systemPrompt?.file) return undefined;
      const snapshot = continued && systemPrompt.snapshotFlag ? ['--system-prompt-snapshot', 'off'] : [];
      return file => ['--append-system-prompt-file', file, ...snapshot];
    },

    buildArgs({ sessionId, resume, resumeSessionId, nativeForkSessionId, model, permissionMode, pinPermissionMode, env, planGuardCommand, promptContextCommands, cwd }: AdapterSessionContext): string[] {
      // --session-id/--resume 只接受裸 UUID：dutydeck 的 "ses_<uuid>" 剥前缀，
      // 目标步骤的 "ses_work_<hash>" 这类非 UUID id 确定性地映射成 UUID。
      const args: string[] = [];
      if (nativeForkSessionId) {
        args.push('--resume', nativeForkSessionId, '--fork-session', '--session-id', pinnedSessionUuid(sessionId));
      } else if (resume) {
        // resumeSessionId 可能是 CLI 自己铸的裸 UUID，也可能是 driver 反查失败后
        // 退回来的 dutydeck id——后者必须同样换成 pinned UUID，否则 argv 变成
        // `--resume ses_<uuid>`，claude 认不出这个 id。缺省回退到本会话的 pinned UUID。
        args.push('--resume', pinnedSessionUuid(resumeSessionId ?? sessionId));
      } else {
        args.push('--session-id', pinnedSessionUuid(sessionId));
      }
      if (model && model.trim()) {
        args.push('--model', model.trim());
      }
      pushClaudeFamilyBypassArgs(args, permissionMode);
      // 飞书会话要逐项审批：固定 default 模式，不让用户本机的 auto 等默认模式先替人做决定。
      // 导入的会话同样固定：Claude 会把原会话的权限模式记在会话文件里。
      if ((permissionMode === 'ask' || permissionMode === 'approve-reads') && (pinPermissionMode || env?.dutydeck_session_source === 'lark')) {
        args.push('--permission-mode', 'default');
      }
      const relay = relayEnabled(env);
      // 只在能让失败的 hook 拦下消息的官方版本上挂：否则 hook 出错时 Claude 会在缺材料的情况下开始执行。
      const context = guardFailureBlock ? promptContextCommands : undefined;
      if (cwd || relay || planGuardCommand || context) {
        const index = args.indexOf('--settings');
        const settings = index < 0 ? {} : JSON.parse(args[index + 1]!);
        const value = JSON.stringify({ ...settings, hooks: { PreToolUse: [
          // 凭据保护：非管理员发起的轮次里拒绝读写凭据和 Agent 会话记录，是否生效看会话目录下本轮的策略文件（见 @dutydeck/shared/secret-guard）。
          ...(cwd ? [{ matcher: secretGuardToolMatcher, hooks: [{ type: 'command', command: secretGuardHookCommand({ policyRoot: cwd }), timeout: 10, ...(guardFailureBlock ? { onFailure: 'block' } : {}) }] }] : []),
          ...(relay ? [{
            matcher: '^AskUserQuestion$',
            hooks: [{ type: 'command', command: `${relayCommandFrom(env)} session native-ask`, timeout: 1230 }],
          }] : []),
          // 计划阶段守卫：只读工具不过 hook，其余工具每次先看 active 元数据在不在（平时不在，只花一次 test）。
          ...(planGuardCommand ? [{ matcher: claudePlanGuardMatcher, hooks: [{ type: 'command', command: planGuardCommand, timeout: 30, ...(guardFailureBlock ? { onFailure: 'block' } : {}) }] }] : [])],
          // 非完全信任时，Claude 原本要在终端弹出的工具确认改由 hook 交给 Dutydeck，飞书会话里变成审批卡；
          // 非飞书会话由服务端答复保留原生确认。
          ...(!relay || permissionMode === 'full-trust' ? {} : { PermissionRequest: [{
            hooks: [{ type: 'command', command: `${relayCommandFrom(env)} session permission-hook`, timeout: relayPermissionHookTimeoutSeconds }],
          }] }),
          ...(context ? {
            SessionStart: [{ hooks: [{ type: 'command', command: context.ready, timeout: 10 }] }],
            UserPromptSubmit: [{ hooks: context.submit.map(command => ({ type: 'command', command, timeout: 20, onFailure: 'block' })) }],
          } : {}) } });
        if (index < 0) args.push('--settings', value);
        else args[index + 1] = value;
      }
      if (id === 'claude-code' && backgroundKindFor(env?.dutydeck_session_source)?.userSettingsOnly) {
        args.push('--setting-sources', 'user');
      }
      // 读不可信输入的后台会话一个工具都不给：启动脚本自带跳过权限确认的参数时，这是唯一的边界。
      // 三个 CLI 都加：不认识这两个参数的版本会直接启动失败，不会带着工具跑起来。
      if (backgroundKindFor(env?.dutydeck_session_source)?.noTools) args.push('--tools', '', '--strict-mcp-config');
      // PlanMode 的审批 TUI 在 IM 场景无法驱动，直接禁掉。
      args.push('--disallowed-tools', 'EnterPlanMode,ExitPlanMode');
      return args;
    },

    writeInput: writeClaudeFamilyInput,

    prepareInput: id === 'claude-code' ? prepareClaudeFamilyInput : undefined,

    discardDraft: id === 'claude-code' ? discardClaudeDraft : undefined,

    buildResumeCommand(sessionId: string): string[] {
      return ['--resume', pinnedSessionUuid(sessionId)];
    },

    completionPattern: CLAUDE_FAMILY_COMPLETION_RE,
    screenBusyPattern: /\besc to interrupt\b/i,
    screenCancelledPattern: /^\s*Interrupted · What should Claude do instead\?\s*$/m,
    screenActivityPattern: /^\s*[*·✢✳✶✻✽]\s+\p{L}[\p{L} '-]*(?:…|\.{3})(?:[ \t].*)?$/u,
    backgroundWaitPattern: CLAUDE_FAMILY_BACKGROUND_WAIT_RE,
    readyPattern: /❯/,
    isIdleScreen: screen => emptyClaudeComposer(screen),
    // 回复行「⎿  Not logged in · Please run /login」与状态栏右侧「Not logged in · Run /login」。
    screenLoginRequiredPattern: /\bNot logged in · (?:Please run|Run) \/login\b/,
  };
}
