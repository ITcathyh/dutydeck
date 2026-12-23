/** 提交输入前读取终端屏幕、临时放大窗格。驱动字段只经 SubmissionScreenHost 读取，不写回。 */
import { PromptNotWrittenError, sleep, warnCaught, type DiagnosticLog } from '@dutydeck/shared';
import type { PtyLike, getCliProfile } from '@dutydeck/cli-adapters';
import { terminalScreens, type SessionBackend } from '@dutydeck/session-backends';
import { TerminalSnapshot } from './terminal-snapshot.js';
import { DEFAULT_COLS, DEFAULT_ROWS } from './driver-helpers.js';

/** 每次读取都取驱动当前值：await 之后要据此判断后端、快照或接线是否已被替换。 */
export interface SubmissionScreenHost {
  readonly profile: ReturnType<typeof getCliProfile>;
  readonly adapterId: string;
  readonly backend: SessionBackend;
  readonly snapshot: TerminalSnapshot | undefined;
  readonly screenRevision: number;
  readonly wiringGeneration: number;
  readonly log: DiagnosticLog | undefined;
  readonly sessionId: string;
}

export async function readSubmissionScreen(host: SubmissionScreenHost, target: SessionBackend & Partial<PtyLike>, requireInputCursor = false, allowCompactHiddenCursor = false, onCursor?: (row: number) => void): Promise<string> {
  // Read the active Codex pane. Old permission panels in scrollback do not
  // describe the current composer.
  const includeScrollback = host.adapterId !== 'codex';
  if (target.captureCurrentScreen) {
    const strictCursor = requireInputCursor && host.profile?.extensions?.strictCursor && target.captureInputSubmissionScreen !== undefined;
    let captured = strictCursor
      ? await target.captureInputSubmissionScreen!(onCursor)
      : await target.captureCurrentScreen(includeScrollback, onCursor);
    if (strictCursor && captured === null && allowCompactHiddenCursor && terminalScreens[target.kind].paneGeometry) {
      // Claude hides the hardware cursor on its exact slash menu. Only that
      // native command menu may use a plain fresh capture; an ordinary
      // composer still needs cursor evidence to preserve semantic padding.
      captured = await target.captureCurrentScreen(true);
      if (captured === null || !host.profile?.extensions?.compact?.ownsMenu(captured)) return '';
    }
    if (captured === undefined || captured === null) return '';
    if (!terminalScreens[target.kind].renderedFrames) return captured;
    const size = await target.getPaneSize?.() ?? { cols: host.snapshot?.xterm.cols ?? DEFAULT_COLS, rows: host.snapshot?.xterm.rows ?? DEFAULT_ROWS };
    const renderer = new TerminalSnapshot(size.cols, size.rows);
    try {
      await renderer.writeAndFlush(`\x1bc${captured}`);
      return renderer.viewportText({ preserveStructure: true, joinWrapped: true, includeScrollback });
    } finally { renderer.dispose(); }
  }
  const snapshot = host.snapshot;
  for (let attempt = 0; snapshot && attempt < 3; attempt++) {
    const revision = host.screenRevision;
    await snapshot.writeAndFlush('');
    if (host.snapshot !== snapshot || host.backend !== target) return '';
    if (revision === host.screenRevision) return snapshot.viewportText({ preserveStructure: true, joinWrapped: true, includeScrollback });
  }
  return '';
}

export async function beginExpandedSubmissionInput(host: SubmissionScreenHost, target: SessionBackend & Partial<PtyLike>, requestedColumns: number, requestedRows: number): Promise<() => Promise<void>> {
  const snapshot = host.snapshot, generation = host.wiringGeneration;
  const current = () => host.backend === target && host.snapshot === snapshot && host.wiringGeneration === generation;
  const size = await target.getPaneSize?.();
  if (!size) {
    // 没有几何信息就无法验证扩展结果；交给适配器写入复核的二次扩展兜底，并留一条可排查的告警。
    warnCaught(host.log, 'PtyCliDriver', 'expandedInput.noPaneGeometry', host.sessionId,
      new Error('getPaneSize returned no size; viewport expansion skipped'));
    return async () => {};
  }
  // A logical line wider than the viewport is word-wrapped by the CLI, and the
  // input check cannot tell that wrap from a typed newline. 4096 columns keep
  // long pasted lines whole while bounding the snapshot's per-row memory.
  const cols = Math.max(size.cols, Math.min(requestedColumns, 4096));
  // The CLI's input box fills at most half of the rows, so a long draft needs a taller screen; the cell budget bounds snapshot memory.
  const rows = Math.max(size.rows, 200, Math.min(requestedRows, 4096, Math.floor(4_000_000 / cols)));
  if (rows < requestedRows) throw new PromptNotWrittenError('这条消息太长，终端输入框放不下，没有写入。请拆成几条，或把内容作为文件发送。');
  if (rows === size.rows && cols === size.cols) return async () => {};

  // resize 是 best-effort 的 tmux 调用：启动突发或 tmux 忙时可能静默失败，
  // 而长草稿在未扩展的小视口里会把输入框起始行滚出屏幕，导致写入复核误判。
  // 重试并按实际几何验证，确认生效后才同步本地快照。
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await target.resize(cols, rows);
      await sleep(100);
      if (!current()) return async () => {};
      const actual = await target.getPaneSize?.();
      if (actual && actual.cols >= cols && actual.rows >= rows) {
        if (current()) snapshot?.resize(actual.cols, actual.rows);
        let restored = false;
        return async () => {
          if (restored) return;
          restored = true;
          if (!current()) return;
          await target.resize(size.cols, size.rows);
          if (!current()) return;
          snapshot?.resize(size.cols, size.rows);
          await sleep(100);
        };
      }
      lastError = new Error(`pane still ${actual ? `${actual.cols}x${actual.rows}` : 'unknown'} after resize to ${cols}x${rows}`);
    } catch (error) {
      lastError = error;
      await sleep(100);
    }
  }
  warnCaught(host.log, 'PtyCliDriver', 'expandedInput.resizeNotConfirmed', host.sessionId, lastError);
  // 扩展未确认也继续写入：适配器复核失败时会再申请一次扩展，不能因显示准备失败丢整条消息。
  return async () => {};
}
