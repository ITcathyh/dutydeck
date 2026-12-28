import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runCommand } from './command.js';
import { TmuxBackend, cleanTmuxSubmissionCapture } from './tmux-backend.js';

vi.mock('./command.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./command.js')>();
  return { ...actual, runCommand: vi.fn() };
});

const mockedRunCommand = vi.mocked(runCommand);
beforeEach(() => { mockedRunCommand.mockReset(); });

const cursor = '\x1b[7m \x1b[0m';

describe('tmux submission cursor capture', () => {
  it('warns once per session when capture fails and still returns no screen proof', async () => {
    mockedRunCommand.mockRejectedValue(new Error('screen unavailable'));
    const warn = vi.fn();
    for (const sessionId of ['ses_capture_warning_1', 'ses_capture_warning_2']) {
      const backend = new TmuxBackend(`tmux-${sessionId}`, { ownerId: `dutydeck:${sessionId}`, log: { warn } });
      await expect(backend.captureInputSubmissionScreen()).resolves.toBeNull();
      await expect(backend.captureInputSubmissionScreen()).resolves.toBeNull();
    }
    expect(warn.mock.calls.map(([data]) => data)).toEqual(['ses_capture_warning_1', 'ses_capture_warning_2'].map(sessionId =>
      expect.objectContaining({ component: 'TmuxBackend', location: 'captureSubmissionScreen', sessionId, error: expect.stringContaining('screen unavailable') })));
  });

  it('removes only the cursor and padding, preserving semantic trailing spaces', () => {
    expect(cleanTmuxSubmissionCapture(`❯ draft${cursor}\n`, '❯ draft   \n──────────\nfooter\n'))
      .toBe('❯ draft\n──────────\nfooter\n');
    expect(cleanTmuxSubmissionCapture(`❯ draft ${cursor}\n`, '❯ draft    \n──────────\nfooter\n'))
      .toBe('❯ draft \n──────────\nfooter\n');
  });

  it('uses the partial logical row count and trims padding on other rows', () => {
    const partial = `a wrapped logical row\nsecond logical row\n❯ next${cursor}\n`;
    const full = 'a wrapped logical row   \nsecond logical row  \n❯ next   \n──────────\nfooter  \n';
    expect(cleanTmuxSubmissionCapture(partial, full))
      .toBe('a wrapped logical row\nsecond logical row\n❯ next\n──────────\nfooter\n');
  });

  it('preserves a non-breaking prompt separator', () => {
    expect(cleanTmuxSubmissionCapture(`❯ draft${cursor}\n`, '❯ draft \n'))
      .toBe('❯ draft\n');
  });

  it('accepts a cursor at the row end without a reset sequence', () => {
    expect(cleanTmuxSubmissionCapture('❯ draft\x1b[7m \n', '❯ draft \n'))
      .toBe('❯ draft\n');
  });

  it.each([
    ['1;7', '27'],
    ['0;7', '0'],
    ['1;0;7', '0;27'],
  ])('accepts reverse video SGR %s with reset SGR %s', (video, reset) => {
    expect(cleanTmuxSubmissionCapture(`❯ draft\x1b[${video}m \x1b[${reset}m\n`, '❯ draft \n'))
      .toBe('❯ draft\n');
  });

  it('still requires reverse video rather than an unrelated SGR cursor-shaped row', () => {
    expect(cleanTmuxSubmissionCapture('❯ draft\x1b[1;27m \x1b[0m\n', '❯ draft \n')).toBeNull();
  });

  it('fails closed without a cursor or when text follows it', () => {
    expect(cleanTmuxSubmissionCapture('❯ draft\n', '❯ draft \n')).toBeNull();
    expect(cleanTmuxSubmissionCapture('startup menu\n', 'startup menu\n', false)).toBe('startup menu\n');
    expect(cleanTmuxSubmissionCapture(`❯ draft${cursor}foreign\n`, '❯ draft foreign\n')).toBeNull();
  });

  it('fails closed when the plain and ANSI cursor rows disagree', () => {
    expect(cleanTmuxSubmissionCapture(`❯ old${cursor}\n`, '❯ new \n')).toBeNull();
  });

  it('uses a visible native cursor in terminal cells and keeps only the typed trailing spaces', () => {
    const row = '❯ 输入  ';
    const full = row + '\n──────────\n? for shortcuts\n';
    const ansi = '\x1b[39m' + row + '\n';
    expect(cleanTmuxSubmissionCapture(ansi, full, true, { column: 7, physicalRow: row })).toBe(full.replace('输入  ', '输入 '));
    expect(cleanTmuxSubmissionCapture('❯ first\n\n', '❯ first\n\n──────────\n', true, { column: 2, physicalRow: '' })).toBe('❯ first\n\n──────────\n');
    expect(cleanTmuxSubmissionCapture(ansi, full, true, { column: 4, physicalRow: row })).toBeNull();
    expect(cleanTmuxSubmissionCapture(ansi, full, true, { column: 9, physicalRow: row })).toBeNull();
    expect(cleanTmuxSubmissionCapture(ansi, full.replace('输入', '消息'), true, { column: 7, physicalRow: row })).toBeNull();
    expect(cleanTmuxSubmissionCapture(ansi, full.replace('──────────', 'more input'), true, { column: 7, physicalRow: row })).toBeNull();
  });

  // tmux 3.3a 实拍：Claude 按两格画图标，tmux 只算一格，图标后面多一个空格。
  it.each([['前面⚠️ 后面', 12], ['前面1️⃣ 后面', 12], ['前面🏳️‍🌈 后面', 12], ['后面⚠️', 8]])('图标只占一格时仍能对上光标：%s', (text, column) => {
    const row = `❯ ${text}   `, full = `${'─'.repeat(20)}\n${row}\n${'─'.repeat(20)}\nfooter\n`;
    expect(cleanTmuxSubmissionCapture(`${'─'.repeat(20)}\n${row}`, full, true, { column, physicalRow: row })).toBe(full.replace(/ {3}\n/, '\n'));
  });

  const border = '─'.repeat(40);
  const suggestion = '更新测试记录';
  const row = '❯ ' + suggestion;
  const dimRow = '\x1b[39m❯ \x1b[2m' + suggestion;
  const partial = (ansiRow: string) => border + '\n' + ansiRow + '\n';
  const full = [border, row, border, '? for shortcuts', ''].join('\n');

  it('recognizes a dim Claude suggestion before writing but never as the submitted draft', async () => {
    mockedRunCommand.mockImplementation(async (_command, args) => {
      const coordinates = '1 1 2';
      if (args[1] === 'display-message') return coordinates + '\n';
      const marker = args[args.indexOf('display-message') + 2]!;
      const capture = partial(dimRow) + marker + '\n' + full;
      return args.includes('-N') ? capture + marker + '\n' + row + '\n' + marker + ' ' + coordinates + '\n' : capture;
    });
    const backend = new TmuxBackend('dutydeck-prompt-suggestion-test');
    await expect(backend.captureCurrentScreen(true)).resolves.toBe(full.replace(row, '❯ '));
    await expect(backend.captureInputSubmissionScreen()).resolves.toBeNull();
  });

  // Claude 2.1.358 repaints the suggestion over a longer row: style resets and padding follow the faint text.
  it('recognizes a suggestion followed by style resets and padding', () => {
    const padded = row + '     ';
    const capture = full.replace(row, padded);
    const clean = (ansiRow: string, physicalRow: string, plain = capture) =>
      cleanTmuxSubmissionCapture(partial(ansiRow), plain, false, { column: 2, physicalRow });
    expect(clean(dimRow + '\x1b[0m\x1b[39m\x1b[49m     ', padded)).toBe(full.replace(row, '❯ '));
    const typed = full.replace(row, row + '外');
    expect(clean(dimRow + '\x1b[0m\x1b[39m\x1b[49m外', row + '外', typed)).toBe(typed);
  });

  it('removes a suggestion inside a titled box only when the borders have equal cell widths', () => {
    const cursor = { column: 2, physicalRow: row };
    const titled = '─'.repeat(33) + ' 会话 ─';
    for (const top of [titled, titled.slice(1)]) {
      const capture = full.replace(border, top);
      const cleaned = cleanTmuxSubmissionCapture(partial(dimRow).replace(border, top), capture, false, cursor);
      expect(cleaned).toBe(top === titled ? capture.replace(row, '❯ ') : capture);
    }
  });

  it.each([
    ['a real draft with the cursor at its start', row, 2, row],
    ['a typed prefix followed by a dim completion', '❯ 更新\x1b[2m测试记录', 2, row],
    ['a suggestion with no visible native cursor', dimRow, undefined, row],
    ['a cursor inside the text', dimRow, 4, row],
    ['a different physical cursor row', dimRow, 2, suggestion],
    ['an inconsistent plain capture', dimRow + '外', 2, row],
  ] as const)('keeps the input visible for %s', (_name, ansi, column, physicalRow) => {
    const cursor = column === undefined ? undefined : { column, physicalRow };
    expect(cleanTmuxSubmissionCapture(partial(ansi), full, false, cursor)).toBe(full);
  });

  it('reports the logical input row only for a verified native cursor in this capture', () => {
    const onCursor = vi.fn();
    const empty = '❯ ';
    const draft = '  next';
    const capture = (row: string) => [border, empty + 'first', row, border, 'Release highlights', ''].join('\n');
    cleanTmuxSubmissionCapture(partial(empty), full.replace(row, empty), false, { column: 2, physicalRow: empty }, onCursor);
    expect(onCursor.mock.calls).toEqual([[1]]);
    const partialDraft = [border, empty + 'first', draft, ''].join('\n');
    for (const column of [4, 6]) {
      cleanTmuxSubmissionCapture(partialDraft, capture(draft), true, { column, physicalRow: draft }, onCursor);
    }
    cleanTmuxSubmissionCapture(partialDraft, capture(draft), true, undefined, onCursor);
    expect(onCursor.mock.calls).toEqual([[1], [2]]);
  });

  it('recovers unpainted trailing spaces from the visible cursor within the composer width', () => {
    const row = '    输入', full = row + '\n──────────\n';
    expect(cleanTmuxSubmissionCapture(row + '\n', full, true, { column: 9, physicalRow: row })).toBe(row + ' \n──────────\n');
    expect(cleanTmuxSubmissionCapture(row + '\n', full, true, { column: 11, physicalRow: row })).toBeNull();
  });

  it('preserves the joined draft when the native cursor is on a wrapped physical row', () => {
    const row = '❯ wrapped input 中文 ';
    expect(cleanTmuxSubmissionCapture(row + '\n', row + '\n──────────\n', true, { column: 4, physicalRow: '中文 ' }))
      .toBe('❯ wrapped input 中文\n──────────\n');
  });

  it('does not downgrade strict input capture when tmux hides the hardware cursor', async () => {
    mockedRunCommand.mockImplementation(async (_command, args) => {
      if (args.includes('#{cursor_y} #{cursor_flag} #{cursor_x}')) return '0 0 7\n';
      const display = args.indexOf('display-message');
      const marker = args[display + 2]!;
      return `❯ draft\n${marker}\n❯ draft \n`;
    });
    const backend = new TmuxBackend('dutydeck-hidden-cursor-test');
    await expect(backend.captureInputSubmissionScreen()).resolves.toBeNull();
    await expect(backend.captureCurrentScreen(true)).resolves.toBe('❯ draft \n');
  });
});
