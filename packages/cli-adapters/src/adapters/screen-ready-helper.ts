import { escapeRegExp, terminalCellWidth } from '@dutydeck/shared';
import type { PtyLike } from '../types.js';
import { delay } from './input-settle.js';
import { isTraexBusyScreen } from './traex-footer.js';

const STARTUP_POLL_MS = 100;
const STARTUP_TIMEOUT_MS = 30_000;

const LOADING = /^│\s*(?:model|directory):\s*loading\b/i;
const LOADED_BANNER = /^│[ \t]+model:[ \t]+(?!loading\b)[^│\s][^│\r\n]*│[ \t]*\n│[ \t]+directory:[ \t]+(?!loading\b)[^│\s][^│\r\n]*│$/im;
export const CODEX_BUSY_FOOTER = /^[ \t]*(?:(?:[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏][ \t]*)?Working[^\r\n]{0,160}esc to interrupt\)?|esc to interrupt|Queued for capacity|Too many requests right now(?:\. You're in the queue.*)?)[ \t]*$/im;
const STARTUP_PENDING = /^(?:Resuming(?: session)?(?:…|\.{3})?|Select permissions|Review hooks|Press enter to continue)$/i;
const CODEX_BANNER = /^(?:Codex|│\s*>_ OpenAI Codex \(v[^\s()]+\)\s*│)$/i;
const TRAEX_BANNER = /^(?:TraeX|TraeCode CLI)$/i;
const CODEX_COMPOSER = /^[›»❯](?:[ \u00a0](?:Ask Codex to do anything)?)?$/;
const CODEX_FULL_HINT = /^[›»❯][ \u00a0]Ask Codex to do anything$/;
const CODEX_PROMPT = /^[›»❯](?:[ \u00a0]|$)/;
const CODEX_RULE = /^─+$/;
const CODEX_DIALOG = /^(?:A command needs permission to run|Approval required|Permission required|Do you want to (?:proceed|allow)|Press enter to (?:confirm|select|continue)|Enter(?:\/Esc)? (?:to )?(?:confirm|select|continue)|Question \d+\/\d+ \(\d+ unanswered\)|Hooks need review)(?:\b|$)/i;
const CODEX_MENU_CONTROL = /(?:^| · )(?:enter (?:to )?(?:confirm|select|continue)|esc (?:to )?(?:cancel|quit|close))\b/i;
const CODEX_MENU_OPTION = /^\d+\.\s+\S/;
const CODEX_LEGACY_MENU_CHOICE = /^\d+\.\s+(?:Update now|Try new model|Use existing model|Review hooks|Approve and continue|Yes, proceed(?: \(y\))?)$/i;
const CODEX_GRAPHEMES = new Intl.Segmenter();

/**
 * TraeX 输入框随机占位词列表（共 11 条）。
 * 来源版本：
 *  - 0.207.1-alpha.12 (~/.local/share/traex/current)
 *  - 0.205.1-alpha.3 (~/.local/share/traex/releases/0.205.1-alpha.3-*)
 * 从 traex 二进制 TUI 随机占位词表提取。
 */
export const TRAEX_PLACEHOLDERS = [
  'Explain this codebase',
  'Summarize recent commits',
  'Implement {feature}',
  'Find and fix a bug in @filename',
  'Write tests for @filename',
  'Improve documentation in @filename',
  'Run /review on my current changes',
  'Use /skills to list available skills',
  'Check recently modified functions for compatibility',
  'How many files have been modified?',
  'Will this algorithm scale well?',
] as const;

const TRAEX_PLACEHOLDERS_PATTERN = TRAEX_PLACEHOLDERS.map(escapeRegExp).join('|');
const TRAEX_COMPOSER = new RegExp(
  `^[›❯]\\s*(?:Ask (?:Trae|TraeCode CLI)(?: to do anything)?|${TRAEX_PLACEHOLDERS_PATTERN})?$`,
  'i',
);

// Only complete footer rows count as initialized evidence, never prose substrings.
// TraeX 允许 `☢ Full Access (shift+tab to cycle) · ← for agents` 后缀；
// Codex 允许用空白隔开的 `⚠ N warning(s) · f2 to view`。
const TRAEX_ACCESS_FOOTER = /(?:\s+☢ Full Access \(shift\+tab to cycle\) · ← for agents)?/;
const CODEX_WARNING_FOOTER = /(?:\s+⚠ \d+ warnings? · f2 to view)?/;
// TraeX 0.210.1 renders these controls on their own row below model/path.
// 0.216 appends the same warning suffix used by Codex.
const TRAEX_CONTROLS_FOOTER = /^☢ Full Access \(shift\+tab to cycle\) · (?:\? for shortcuts · )?← for agents(?:\s+⚠ \d+ warnings? · f2 to view)?$/;
// Codex 0.169.0 places agent/shortcut controls and warnings on a separate row.
const CODEX_CONTROLS_FOOTER = new RegExp('^← for agents · \\? for shortcuts' + CODEX_WARNING_FOOTER.source + '$');
const CODEX_STANDALONE_WARNING = /^⚠ \d+ warnings? · f2 to view$/;
// Codex 0.164.0 can omit both context usage and the workspace from its footer.
const CODEX_WEEKLY_FOOTER = new RegExp(
  '^[^\\s·]+(?: [^\\s·]+)? · weekly \\d+% left' + CODEX_WARNING_FOOTER.source + '$',
  'i',
);

const CONTEXT_FOOTER = new RegExp(
  '^(?:[^\\s·]+(?: [^\\s·]+)? · (?:(?:\\/|~|…)[^\\s·]* · )?)?' +
  'Context \\d+% (?:left|used)(?: · weekly \\d+% left)?' +
  '(?: · ⎇ [^\\s·]+)?' +
  '(?: · (?:\\/|~|…)[^\\s·]*)?' +
  TRAEX_ACCESS_FOOTER.source +
  CODEX_WARNING_FOOTER.source +
  '$|^(?:\\? for shortcuts\\s+)?\\d+% (?:context )?left$',
  'i',
);

const PATH_FOOTER = new RegExp(
  '^[^\\s·]+(?: [^\\s·]+)? · ' +
  '(?:⎇ [^\\s·]+ · )?' +
  '(?:\\/|~|…)[^\\s·]*' +
  // Modern Codex replaces Ready/[Session] with its conversation title.
  // Keep the model/path row anchored and exclude transient control states.
  '(?: · (?!Working\\b|Resuming\\b|Queued\\b|Select permissions\\b|Review hooks\\b|Press enter\\b|Approval\\b)[^·\\r\\n⚠]+?)?' +
  TRAEX_ACCESS_FOOTER.source +
  CODEX_WARNING_FOOTER.source +
  '$',
);
// Codex 0.177.3 adds fast after the reasoning effort on the model/path row.
const CODEX_FAST_PATH_FOOTER = new RegExp(
  '^gpt-\\d+(?:\\.\\d+)*(?:-[a-z0-9]+)* (?:default|none|minimal|low|medium|high|xhigh) fast · (?:\\/|~|…)[^\\s·]*' +
  CODEX_WARNING_FOOTER.source + '$',
  'i',
);
const DECORATION = /^[╰╯│╭╮─\-\s+=]+$|^[▀▄]{3,}$|^\?\s+for\s+shortcuts$/i;

// 信任页识别必须逐行锚定：同一屏里标题行（逐行锚定）和编号菜单行（›/❯ 开头的选项行）都出现，
// 才算真正的目录信任确认页；只出现其中一种都不算。
// 这样可以彻底避免未就绪画面（如 resume 期间）正文折行恰好出现 "Trust this folder?" 等标题文字时误判报错。
const CODEX_TRUST_HEADING = /^Trust this folder\?/i;
const TRAEX_TRUST_HEADING = /^Do you trust the contents of this directory\?/i;
const CODEX_TRUST_MENU = /^[›»❯]\s*1\.\s*(?:Trust and continue|Yes, continue)\s*$/i;
const TRAEX_TRUST_MENU = /^[›❯]\s*1\.\s*Yes,\s*continue\s*$/i;
// hooks 审核页不属于目录信任页：其选项是「Review hooks / Trust all and continue」。
const HOOKS_REVIEW_LINE = /Review hooks/i;

const plainScreen = (screen: string) => screen.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');

export function isTrustPrompt(screen: string, cli: 'Codex' | 'TraeX'): boolean {
  const lines = plainScreen(screen)
    .split(/\r?\n/).map(line => line.trim());
  if (lines.some(line => HOOKS_REVIEW_LINE.test(line))) return false;
  const heading = cli === 'Codex' ? CODEX_TRUST_HEADING : TRAEX_TRUST_HEADING;
  const menu = cli === 'Codex' ? CODEX_TRUST_MENU : TRAEX_TRUST_MENU;
  const hasHeading = lines.some(line => heading.test(line));
  const hasMenu = lines.some(line => menu.test(line));
  return hasHeading && hasMenu;
}

/** 输入框下方最多这么多行；再多就不像状态栏。 */
const FOOTER_ROWS_MAX = 4;
/** 状态栏里只说明按键、权限或警告的小段（`? for shortcuts`、`⚠ 3 warnings`、`f2 to view`），不说明模型已经加载好。 */
const FOOTER_CONTROL_SEGMENT = /^(?:⚠ \d+ warnings?|☢ Full Access \(shift\+tab to cycle\)|\S+ (?:for|to) [\w ]+)$/;
const FOOTER_PENDING_SEGMENT = /^(?:Working|Resuming|Queued|Select permissions|Review hooks|Press enter|Approval)\b/i;
/** 不认识的底部文字里，像菜单或确认框的行：选中符号、编号选项、确认或退出按键、问句。 */
const FOOTER_CHOICE = /^(?:[›»❯>●○◉]\s|\d+[.)]\s)|(?:^|[\s([|])(?:enter|return|esc(?:ape)?|space|[↑↓]|\^c|ctrl[+-]c|y\/n|yes\/no)(?=$|[\s)\]|/])|[?？:：]$/i;

const footerSegments = (line: string) => line.trim().split(/ · |\s{2,}|\s+(?=⚠)/).filter(Boolean);

interface ComposerState {
  /** 当前输入框所在行。 */
  prompt: string;
  footer: string[];
  /** 底部不认识、但不影响就绪的行。 */
  unknownFooter: string[];
}

/**
 * 读输入框下方的状态栏。认不出的文字不算失败，但像菜单、确认框、忙碌或没画完的行一律不放行；
 * status 表示除了按键说明还有别的内容：Codex 0.177.3 在账号和模型加载好之前就画出空输入框，底部只有 `? for shortcuts`。
 */
function readFooter(rows: string[], cli: 'Codex' | 'TraeX', busyPattern?: RegExp): { lines: string[]; unknown: string[]; status: boolean } | undefined {
  const lines = rows.map(row => row.trim()).filter(Boolean);
  if (lines.length > FOOTER_ROWS_MAX) return undefined;
  const others = lines.filter(line => !isInitializedFooter(line, cli) && !(cli === 'Codex' ? CODEX_CONTROLS_FOOTER : TRAEX_CONTROLS_FOOTER).test(line)
    && !CODEX_STANDALONE_WARNING.test(line) && line !== '? for shortcuts');
  if (others.some(line => FOOTER_CHOICE.test(line) || line.endsWith('·') || footerSegments(line).some(segment => FOOTER_PENDING_SEGMENT.test(segment))
    || LOADING.test(line) || STARTUP_PENDING.test(line) || CODEX_BUSY_FOOTER.test(line) || busyPattern?.test(line)
    || CODEX_DIALOG.test(line) || CODEX_MENU_CONTROL.test(line))) return undefined;
  const unknown = others.filter(line => !footerSegments(line).every(segment => FOOTER_CONTROL_SEGMENT.test(segment)));
  return { lines, unknown, status: unknown.length > 0 || lines.some(line => isInitializedFooter(line, cli)) };
}

function isInitializedFooter(line: string, cli: 'Codex' | 'TraeX'): boolean {
  return CONTEXT_FOOTER.test(line) || PATH_FOOTER.test(line)
    || (cli === 'Codex' && (CODEX_WEEKLY_FOOTER.test(line) || CODEX_FAST_PATH_FOOTER.test(line)));
}

function codexDraftMatches(rows: string[], expected: string, boxColumns?: number): boolean {
  const first = rows[0]!.replace(CODEX_PROMPT, '');
  if (rows.length === 1 && /^\[Pasted Content \d+ chars\]$/.test(first)) {
    // Codex folds a single large bracketed paste to its Unicode scalar count.
    // Only accept the complete marker in the composer we just saw empty.
    const chars = [...expected].length;
    return chars > 1000 && first === `[Pasted Content ${chars} chars]`;
  }
  if (rows.slice(1).some(row => row !== '' && !row.startsWith('  '))) return false;
  const draft = [first, ...rows.slice(1).map(row => row.replace(/^  /, ''))];
  if (draft.join('\n') === expected) return true;
  if (boxColumns === undefined) return false;
  // The bordered Codex composer reserves two cells on each side. A soft
  // wrap occurs only when the next whole grapheme would exceed that width.
  const contentColumns = boxColumns - 4;
  const graphemes = CODEX_GRAPHEMES.segment(expected);
  let offset = 0;
  for (const [index, row] of draft.entries()) {
    if (!expected.startsWith(row, offset)) return false;
    offset += row.length;
    if (index === draft.length - 1) break;
    if (expected[offset] === '\n') {
      offset++;
      continue;
    }
    const next = graphemes.containing(offset);
    const width = terminalCellWidth(row);
    if (!draft[index + 1] || next?.index !== offset || width > contentColumns
        || width + terminalCellWidth(next.segment) <= contentColumns) return false;
  }
  return offset === expected.length;
}

/**
 * 空输入框的正面证据是「提示符后面是空的或只有 Codex 自己的提示语」加位置：0.177.3 起夹在两条等长横线之间，
 * 更早的版本下面空一行再接缩进的状态栏。菜单会用选项文字占掉提示符那一行，没见过的菜单因此过不了这一关。
 */
function codexComposer(rows: string[], busyPattern?: RegExp, expectedDraft?: string, seenFooter: string[] = []): ComposerState | undefined {
  const lines = rows.map(row => row.trim());
  const initialized = (line: string) => isInitializedFooter(line, 'Codex');
  // 粘贴之后，粘贴前就在输入框下方的内容仍是状态栏，不是草稿的下一行；数字会变，按键说明会消失。
  const digits = (text: string) => text.replace(/\d+/g, '#');
  const seen = new Set(seenFooter.flatMap(footerSegments).map(digits));
  let end = rows.length;
  while (end > 0) {
    const line = lines[end - 1]!;
    if (line && !initialized(line) && !CODEX_CONTROLS_FOOTER.test(line) && !CODEX_STANDALONE_WARNING.test(line)
        && line !== '? for shortcuts' && !footerSegments(line).every(segment => seen.has(digits(segment)))) break;
    end--;
  }
  let rule = lines.length - 1;
  while (rule >= 0 && !CODEX_RULE.test(lines[rule]!)) rule--;
  const boxed = rule >= 0 && !rows.slice(rule + 1).some(row => CODEX_PROMPT.test(row));
  let draftEnd = boxed ? rule : end;
  let prompt = draftEnd - 1;
  while (prompt >= 0 && !CODEX_PROMPT.test(rows[prompt]!)) prompt--;
  if (prompt < 0) return undefined;
  if (!boxed && expectedDraft === undefined && prompt < end - 1) {
    // 没有横线时，提示符下方不认识的文字也可能是草稿的后几行：只有提示语完整显示、下面空一行、
    // 并且每行都缩进并带「·」分隔，才当成状态栏。
    const below = rows.slice(prompt + 1, end);
    if (!CODEX_FULL_HINT.test(rows[prompt]!) || below[0]!.trim()
        || below.some(row => row.trim() && !(row.startsWith(' ') && row.includes(' · ')))) return undefined;
    draftEnd = prompt + 1;
  }
  const prefix = lines.slice(0, prompt);
  const top = prefix.filter(Boolean).at(-1) ?? '';
  if (boxed) {
    if (top.length < 8 || prefix.at(-1) !== top || top !== lines[rule]) return undefined;
  } else {
    const first = lines[prompt]!;
    const choice = first.replace(CODEX_PROMPT, '');
    if (top.startsWith('─') || CODEX_TRUST_MENU.test(first) || CODEX_LEGACY_MENU_CHOICE.test(choice)) return undefined;
    if (CODEX_MENU_OPTION.test(choice) && lines.slice(prompt + 1, draftEnd).some(line => CODEX_MENU_CONTROL.test(line))) return undefined;
  }
  if (prefix.some((line, index) => LOADING.test(line) || STARTUP_PENDING.test(line) || CODEX_BUSY_FOOTER.test(line)
    || busyPattern?.test(line) || CODEX_DIALOG.test(line) || CODEX_MENU_CONTROL.test(line)
    || /^[›»❯]\s*\/\S+\s{2,}\S/.test(line)
    || (CODEX_PROMPT.test(line) && CODEX_MENU_OPTION.test(line.replace(CODEX_PROMPT, ''))
        && CODEX_MENU_OPTION.test(prefix[index + 1] ?? '')))) return undefined;

  // 没有横线时，正文末尾几行可能恰好和状态栏的某一段相同（例如工作目录），上面从底部往上数会把它们数进状态栏；
  // 逐行往下放宽，只认与本次正文逐字相同、并且下面空一行后仍有状态栏的位置。
  if (!boxed && expectedDraft !== undefined && !codexDraftMatches(rows.slice(prompt, draftEnd), expectedDraft)) {
    const bodyEnd = lines.findIndex((line, index) => index > draftEnd && !line && lines.slice(index).some(Boolean)
      && codexDraftMatches(rows.slice(prompt, index), expectedDraft));
    if (bodyEnd >= 0) draftEnd = bodyEnd;
  }
  const footer = readFooter(rows.slice(boxed ? rule + 1 : draftEnd), 'Codex', busyPattern);
  if (!footer) return undefined;
  // Footer and banner checks identify the legacy unboxed composer. A lone
  // rule must never be treated as decoration for that layout.
  if (!footer.status && (boxed || !LOADED_BANNER.test(prefix.filter(Boolean).join('\n'))
      && !prefix.some(line => CODEX_BANNER.test(line)))) return undefined;
  const draft = rows.slice(prompt, draftEnd);
  const promptRow = draft[0]!;
  const empty = draft.length === 1 && (CODEX_COMPOSER.test(promptRow)
    || (!boxed && promptRow.replace(CODEX_PROMPT, '') === 'Ask Codex'));
  if (expectedDraft === undefined ? !empty : empty || !codexDraftMatches(draft, expectedDraft, boxed ? top.length : undefined)) return undefined;
  return { prompt: promptRow, footer: footer.lines, unknownFooter: footer.unknown };
}

const TRAEX_PASTE_EXPAND = /^paste again expand$/i;
const TRAEX_PASTE_CHIP = /^\[Pasted Content (\d+) chars?\]$/;

function traexComposer(screen: string, rows: string[], busyPattern?: RegExp, expectedDraft?: string): ComposerState | undefined {
  if (isTraexBusyScreen(screen)) return undefined;
  const lines = rows.map(line => line.trim()).filter(Boolean);
  if (lines.some(line => LOADING.test(line) || STARTUP_PENDING.test(line))) return undefined;

  let prompt = rows.length - 1;
  while (prompt >= 0 && !/^[›»❯](?:\s|$)/.test(rows[prompt]!)) prompt--;
  if (prompt < 0 || /^[›»❯]\s*\d+\./.test(rows[prompt]!)) return undefined;
  let composerEnd = prompt + 1;
  if (expectedDraft !== undefined) {
    const first = rows[prompt]!.replace(/^[›❯] ?/, '');
    const chip = TRAEX_PASTE_CHIP.exec(first);
    if (chip) {
      if (Array.from(expectedDraft).length !== Number(chip[1])) return undefined;
    } else {
      const expectedRows = expectedDraft.split('\n');
      composerEnd = prompt + expectedRows.length;
      if (composerEnd > rows.length) return undefined;
      const actual = rows.slice(prompt, composerEnd)
        .map((line, index) => index === 0 ? line.replace(/^[›❯] ?/, '') : line.replace(/^  /, ''))
        .join('\n');
      // TraeX 0.213.1 displays each input tab as one space; actual stays exact.
      if (actual !== expectedDraft.replaceAll('\t', ' ')) return undefined;
    }
  } else if (!TRAEX_COMPOSER.test(rows[prompt]!.trimEnd())) return undefined;
  const footer = rows.slice(composerEnd).map(line => line.trim()).filter(Boolean);
  let unknownFooter: string[] = [], status = footer.some(line => isInitializedFooter(line, 'TraeX'));
  if (footer.some(line => !isInitializedFooter(line, 'TraeX') && !TRAEX_CONTROLS_FOOTER.test(line)
    && !DECORATION.test(line) && !(expectedDraft !== undefined && TRAEX_PASTE_EXPAND.test(line)))) {
    // 不认识的底部文字只在输入框夹在两条等长横线之间时放行。
    const rule = rows[composerEnd]?.trim() ?? '';
    if (rule.length < 8 || !CODEX_RULE.test(rule) || rows[prompt - 1]?.trim() !== rule) return undefined;
    const read = readFooter(rows.slice(composerEnd + 1), 'TraeX', busyPattern);
    if (!read) return undefined;
    unknownFooter = read.unknown; status = read.status;
  }
  const banner = rows.slice(0, prompt).map(line => line.trim());
  if (!status && !LOADED_BANNER.test(banner.join('\n')) && !banner.some(line => TRAEX_BANNER.test(line))) return undefined;
  return { prompt: rows[prompt]!, footer, unknownFooter };
}

function composerState(screen: string, cli: 'Codex' | 'TraeX', busyPattern?: RegExp, expectedDraft?: string, seenFooter?: string[]): ComposerState | undefined {
  const rows = plainScreen(screen).split(/\r?\n/);
  return cli === 'Codex' ? codexComposer(rows, busyPattern, expectedDraft, seenFooter) : traexComposer(screen, rows, busyPattern, expectedDraft);
}

/** readScreen is a rendered viewport, not a raw PTY transcript. */
export function isInputReady(screen: string, cli: 'Codex' | 'TraeX', busyPattern?: RegExp, expectedDraft?: string, seenFooter?: string[]): boolean {
  return composerState(screen, cli, busyPattern, expectedDraft, seenFooter) !== undefined;
}

/**
 * 读一次屏幕，确认当前停在空输入框，返回输入框下方的文字；没停在输入框返回 undefined。
 * 底部有不认识的文字时，终端能给出光标位置就再要求光标停在输入框那一行：Codex 的菜单和确认框会藏起光标。
 */
export async function readEmptyComposer(backend: PtyLike, screen: string, cli: 'Codex' | 'TraeX', busyPattern?: RegExp): Promise<string[] | undefined> {
  const state = composerState(screen, cli, busyPattern);
  if (!state) return undefined;
  if (state.unknownFooter.length) {
    const cursorRow = await backend.readCursorRow?.();
    if (cursorRow !== undefined && cursorRow?.trim() !== state.prompt.trim()) return undefined;
    backend.note?.('终端底部有不认识的文字，仍按空输入框处理', { footer: state.unknownFooter });
  }
  return state.footer;
}

type StartupScreen = '空白' | '加载中' | '未识别' | '登录页' | '目录信任页' | 'hooks 审核页' | '升级提示' | '菜单或确认框' | '输入框里有未发送的内容' | '正在执行';
/** 换一个新终端就可能好的情况；其余的重启后还会停在同一个界面，要人处理。 */
const RESTARTABLE_SCREENS: ReadonlySet<StartupScreen> = new Set(['空白', '加载中', '未识别']);

/** 启动超时时最后一屏的类别，只用于提示处理办法，不带屏幕原文。 */
function startupScreen(screen: string, cli: 'Codex' | 'TraeX', busyPattern?: RegExp): StartupScreen {
  const rows = plainScreen(screen).split(/\r?\n/), lines = rows.map(row => row.trim()).filter(Boolean);
  const some = (pattern: RegExp) => lines.some(line => pattern.test(line));
  if (!lines.length) return '空白';
  if (isTrustPrompt(screen, cli)) return '目录信任页';
  if (some(/^Hooks need review\b|^(?:[›»❯]\s*\d+\.\s*)?Review hooks$/i)) return 'hooks 审核页';
  if (some(/^(?:[›»❯>]\s*)?\d+\.\s+(?:Sign|Log) in\b/i)) return '登录页';
  if (some(/^(?:[›»❯]\s*)?\d+\.\s+Update now\b/i)) return '升级提示';
  if (some(/^[›»❯]\s*\d+\.\s/) || some(CODEX_DIALOG) || some(CODEX_MENU_CONTROL)) return '菜单或确认框';
  if (cli === 'TraeX' ? isTraexBusyScreen(screen) : some(CODEX_BUSY_FOOTER) || !!busyPattern && some(busyPattern)) return '正在执行';
  if (some(LOADING) || some(STARTUP_PENDING)) return '加载中';
  const prompt = rows.filter(row => CODEX_PROMPT.test(row)).at(-1)?.trimEnd();
  if (prompt === undefined) return '未识别';
  if (!(cli === 'Codex' ? CODEX_COMPOSER : TRAEX_COMPOSER).test(prompt)) return '输入框里有未发送的内容';
  // 空输入框已经画出来，只是底部还没有模型信息。
  return lines.at(-1) === '? for shortcuts' ? '加载中' : '未识别';
}

function startupAdvice(kind: StartupScreen, cli: 'Codex' | 'TraeX'): string {
  switch (kind) {
    case '登录页': return `请在运行 Dutydeck 的机器上执行 ${cli === 'Codex' ? 'codex' : 'traex'} login 登录，再重新发送。`;
    case '目录信任页': return '请在终端中确认信任这个目录，再重新发送。';
    case 'hooks 审核页': return '请在终端中处理 hooks 审核，再重新发送。';
    case '升级提示': case '菜单或确认框': return '请在终端中选好选项，再重新发送。';
    case '输入框里有未发送的内容': return '请先在终端中发出或清空它，再重新发送。';
    case '正在执行': return '请稍后等它结束，再重新发送。';
    default: return '可以直接重新发送；反复出现时请新开一个会话。';
  }
}

export class StartupNotReadyError extends Error {
  readonly restartable: boolean;
  constructor(cli: 'Codex' | 'TraeX', kind: StartupScreen) {
    super(`${cli} 启动尚未就绪（最后屏幕：${kind}），这条消息没有执行。${startupAdvice(kind, cli)}`);
    this.name = 'StartupNotReadyError';
    this.restartable = RESTARTABLE_SCREENS.has(kind);
  }
}

export interface ScreenReadyOptions {
  busyPattern?: RegExp;
  cwd?: string;
  permissionMode?: string;
}

/** Only the active native migration picker may receive synthesized keys. */
export function codexExistingModelKeys(screen: string): string[] | undefined {
  const lines = plainScreen(screen).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!/^enter\/esc\s+confirm\b/i.test(lines.at(-1) ?? '')) return undefined;
  const options = lines.slice(-3, -1).map(line => /^([›>»])?\s*(\d+)\.\s*(Try new model|Use existing model)$/i.exec(line));
  if (options.length !== 2 || options.some(option => !option)) return undefined;
  if (new Set(options.map(option => option![3]!.toLowerCase())).size !== 2) return undefined;
  const selected = options.flatMap((option, index) => option![1] ? [index] : []);
  if (selected.length !== 1) return undefined;
  const existing = options.findIndex(option => /^Use existing model$/i.test(option![3]!));
  return existing === selected[0] ? ['Enter'] : [existing > selected[0]! ? 'Down' : 'Up', 'Enter'];
}

export async function pollScreenReady(
  backend: PtyLike,
  cli: 'Codex' | 'TraeX',
  optionsOrBusyPattern?: RegExp | ScreenReadyOptions,
): Promise<void> {
  if (!backend.readScreen) throw new Error(`${cli} startup readiness requires a terminal screen reader`);
  const options: ScreenReadyOptions = optionsOrBusyPattern instanceof RegExp
    ? { busyPattern: optionsOrBusyPattern }
    : (optionsOrBusyPattern ?? {});
  const { busyPattern, cwd, permissionMode } = options;
  const startedAt = Date.now();
  let migrationAttempts = 0, migrationAt = -Infinity;
  let screen = '';
  while (Date.now() - startedAt < STARTUP_TIMEOUT_MS) {
    screen = await backend.readScreen();
    // 先判就绪：已就绪（例如对话正文里恰好提到信任弹窗文字、或 daemon 重连回旧会话）
    // 直接返回，避免把正文里的 "Trust this folder?" 之类文字误当成当前信任页。
    if (await readEmptyComposer(backend, screen, cli, busyPattern)) return;
    const keys = cli === 'Codex' ? codexExistingModelKeys(screen) : undefined;
    if (keys && migrationAttempts < 3 && Date.now() - migrationAt >= 1_000) {
      migrationAttempts++; migrationAt = Date.now();
      if (backend.sendSpecialKeys) await backend.sendSpecialKeys(...keys);
      else await backend.write(keys.map(key => key === 'Down' ? '\x1b[B' : key === 'Up' ? '\x1b[A' : '\r').join(''));
      // Never paste a task until a subsequent authoritative read sees the composer.
      await delay(STARTUP_POLL_MS);
      continue;
    }
    // 只有确实未就绪时，才识别当前是否停在目录信任页。
    if (permissionMode !== 'full-trust' && isTrustPrompt(screen, cli)) {
      const targetCwd = cwd || process.cwd();
      throw new Error(`${cli} 需要先信任工作目录 ${targetCwd}：请在终端中确认信任，或改用完全信任模式。`);
    }
    await delay(STARTUP_POLL_MS);
  }
  throw new StartupNotReadyError(cli, startupScreen(screen, cli, busyPattern));
}
