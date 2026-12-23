import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createCodexAdapter } from './adapters/codex.js';
import { createTraexAdapter } from './adapters/traex.js';
import { isInputReady, StartupNotReadyError } from './adapters/screen-ready-helper.js';
import type { PtyLike } from './types.js';

const fixture = (path: string) => readFileSync(new URL(`./fixtures/${path}`, import.meta.url), 'utf8');
const codex = JSON.parse(fixture('codex-startup/0.177.3-native.json')) as Record<'skeleton' | 'fullTrust' | 'ask' | 'login' | 'folderTrust' | 'hooksReview' | 'permissionsMenu', string>;
const traex = JSON.parse(fixture('traex-startup/0.226.0-native.json')) as Record<'updating' | 'updated' | 'warning' | 'modelMenu', string>;
// Captured Codex 0.167.0 viewport; the workspace path is anonymized.
const codex167 = fixture('codex-startup/0.167.0-agents-footer.txt');
const codexHint = '› Ask Codex to do anything';
const codexModelRow = /^.*fixture-model default.*$/m;
const lastRow = /[^\n]+\n$/;

const terminal = (screen: string | (() => string), extra: Partial<PtyLike> = {}) => ({
  readScreen: typeof screen === 'string' ? () => screen : screen, write: vi.fn(), sendSpecialKeys: vi.fn(), ...extra,
});

/** 走完一次启动确认，返回抛出的错误；就绪返回 undefined。 */
async function prepare(cli: 'Codex' | 'TraeX', backend: PtyLike, permissionMode = 'full-trust'): Promise<Error | undefined> {
  vi.useFakeTimers();
  try {
    const adapter = cli === 'Codex' ? createCodexAdapter() : createTraexAdapter();
    const settled = Promise.resolve(adapter.prepareInput!(backend, { sessionId: 'fixture', cwd: '/fixture/repo', permissionMode: permissionMode as 'ask' }))
      .then(() => undefined, (error: Error) => error);
    await vi.advanceTimersByTimeAsync(31_000);
    return await settled;
  } finally { vi.useRealTimers(); }
}

it.each([
  ['Codex 0.167.0', 'Codex', codex167],
  ['Codex 0.177.3 full trust', 'Codex', codex.fullTrust],
  ['Codex 0.177.3 ask', 'Codex', codex.ask],
  ['a finished Codex turn with a worktree label', 'Codex', ' Worked for 7m 18s • 2:52 PM\n\n\n› Ask Codex to do anything\n\n GPT-6-Astra xhigh · weekly 99% left · Main [default] ⚠ 4 warnings · f2 to view\n'],
  ['a Codex footer nobody has seen', 'Codex', codex.ask.replace(codexModelRow, '  brand new segment · 12 tokens').replace(lastRow, '  another new row\n')],
  ['TraeX 0.223.0 while updating', 'TraeX', traex.updating],
  ['TraeX 0.223.0 after updating', 'TraeX', traex.updated],
  ['TraeX 0.226.0 with a warning', 'TraeX', traex.warning],
] as const)('%s is ready without any write', async (_label, cli, screen) => {
  const backend = terminal(screen);
  expect(isInputReady(screen, cli)).toBe(true);
  expect(await prepare(cli, backend)).toBeUndefined();
  expect(backend.write).not.toHaveBeenCalled();
  expect(backend.sendSpecialKeys).not.toHaveBeenCalled();
});

it('logs an unrecognized footer once and stays quiet for a known one', async () => {
  const note = vi.fn();
  await prepare('Codex', terminal(codex167, { note }));
  expect(note).toHaveBeenCalledOnce();
  expect(note).toHaveBeenCalledWith(expect.stringContaining('底部'), { footer: ['GPT-6-Astra xhigh · weekly 80% left · ← for agents ⚠ 3 warnings · f2 to view'] });
  note.mockClear();
  await prepare('Codex', terminal(codex.ask, { note }));
  expect(note).not.toHaveBeenCalled();
});

// 没见过的界面不能当成输入框：输入框必须是空的且位置对得上，底部那几行也不能像菜单或确认框。
it.each([
  ['a menu row replacing the composer', codex.permissionsMenu],
  ['an unknown menu without numbers', codex167.replace(codexHint, '› Keep current plan\n  Switch plan')],
  ['a selected row inside the box', codex.ask.replace(codexHint, '› Keep current plan')],
  ['numbered choices under the box', codex.ask.replace(codexModelRow, '  1. Keep\n  2. Switch')],
  ['a selection glyph under the box', codex.ask.replace(codexModelRow, '  › Keep\n    Switch')],
  ['a question under the box', codex.ask.replace(codexModelRow, '  Switch to a smaller model?')],
  ['key hints under the box', codex.ask.replace(codexModelRow, '  Rate limit reached · enter accept · esc back')],
  ['a new dialog title with y/n', codex.ask.replace(codexModelRow, '  Send feedback (y/n)')],
  ['too many rows under the box', codex.ask.replace(codexModelRow, '  one\n  two\n  three\n  four')],
  ['the frame painted before the model is loaded', codex.skeleton],
  ['controls without any status', codex.ask.replace(codexModelRow, '')],
  ['a status row still being painted', codex.ask.replace(codexModelRow, '  fixture-model default ·')],
  ['history text right under an old composer row', codex167.replace(`${codexHint}\n\n`, `${codexHint}\n`)],
  ['unindented text after the composer', codex167.replace(' GPT-6-Astra', 'GPT-6-Astra')],
] as const)('Codex does not treat %s as an input box', async (_label, screen) => {
  const backend = terminal(screen);
  expect(isInputReady(screen, 'Codex')).toBe(false);
  expect(await prepare('Codex', backend)).toBeInstanceOf(StartupNotReadyError);
  expect(backend.write).not.toHaveBeenCalled();
  expect(backend.sendSpecialKeys).not.toHaveBeenCalled();
});

it.each([
  ['the native model menu', traex.modelMenu],
  ['choices under the box', traex.updating.replace(/^.*Context 100% unused.*$/m, '  1. Keep\n  2. Switch')],
  ['an unknown footer without the box', '❯ Ask TraeCode CLI\n  brand new footer'],
])('TraeX does not treat %s as an input box', (_label, screen) => {
  expect(isInputReady(screen, 'TraeX')).toBe(false);
});

it('an unrecognized footer needs the visible cursor on the composer when the terminal can report it', async () => {
  const at = (row: string | null | undefined) => prepare('Codex', terminal(codex167, { readCursorRow: async () => row }));
  expect(await at(codexHint)).toBeUndefined();
  expect(await at(undefined)).toBeUndefined();
  expect(await at(null)).toBeInstanceOf(StartupNotReadyError);
  expect(await at('  Some dialog')).toBeInstanceOf(StartupNotReadyError);
  // 认得的底部不多加条件。
  expect(await prepare('Codex', terminal(codex.ask, { readCursorRow: async () => null }))).toBeUndefined();
});

it.each([
  ['空白', '', true, '重新发送'],
  ['加载中', codex.skeleton, true, '重新发送'],
  ['未识别', 'something new', true, '重新发送'],
  ['登录页', codex.login, false, 'codex login'],
  ['目录信任页', codex.folderTrust, false, '信任'],
  ['hooks 审核页', codex.hooksReview, false, 'hooks'],
  ['菜单或确认框', codex.permissionsMenu, false, '终端'],
  ['升级提示', '  Update available! 0.177.3 -> 0.178.0\n\n› 1. Update now\n  2. Skip\n\n  enter continue', false, '终端'],
  ['输入框里有未发送的内容', codex.ask.replace(codexHint, '› unsent draft'), false, '清空'],
  ['正在执行', `Working (esc to interrupt)\n${codex.ask}`, false, '稍后'],
] as const)('names the last screen as %s and says what to do', async (category, screen, restartable, advice) => {
  const error = await prepare('Codex', terminal(screen));
  expect(error).toBeInstanceOf(StartupNotReadyError);
  expect(error!.message).toContain(`Codex 启动尚未就绪（最后屏幕：${category}）`);
  expect(error!.message).toContain('没有执行');
  expect(error!.message).toContain(advice);
  expect((error as StartupNotReadyError).restartable).toBe(restartable);
  expect(error!.message).not.toContain('/fixture');
});

it.each([['known', codex.ask], ['unrecognized', codex167]])('submits below a %s footer and still checks the draft before Enter', async (_kind, ready) => {
  for (const drift of [false, true]) {
    let screen: string = ready;
    const submitInput = vi.fn();
    const pasteText = vi.fn((text: string) => { screen = ready.replace('Ask Codex to do anything', () => `${text.replaceAll('\n', '\n  ')}${drift ? ' and more' : ''}`); });
    const backend = terminal(() => screen, { pasteText, submitInput });
    const sent = createCodexAdapter().writeInput(backend, 'first line\nsecond line');
    if (drift) await expect(sent).rejects.toMatchObject({ code: 'DRIVER_INPUT_UNCONFIRMED' });
    else await sent;
    expect(pasteText).toHaveBeenCalledOnce();
    expect(submitInput).toHaveBeenCalledTimes(drift ? 0 : 1);
  }
});

it('does not take text a person added under the draft for a footer', async () => {
  let screen = codex167;
  const submitInput = vi.fn();
  const backend = terminal(() => screen, { submitInput, pasteText: () => { screen = codex167.replace('Ask Codex to do anything', 'my message\n\n  someone else typed · this'); } });
  await expect(createCodexAdapter().writeInput(backend, 'my message')).rejects.toMatchObject({ code: 'DRIVER_INPUT_UNCONFIRMED' });
  expect(submitInput).not.toHaveBeenCalled();
});

// 旧版没有横线：正文末行与状态栏里的一段逐字相同（这里是工作目录）时，那一行仍是正文。
const unboxed = (body: string) => `OpenAI Codex (v0.150.0)\n\n› ${body}\n\n  gpt-5 default · /fixture/repo\n`;
const sameAsFooter = '只检查这个目录\n/fixture/repo';

it('submits a multi-line message whose last line equals a footer segment', async () => {
  let screen = unboxed('Ask Codex to do anything');
  const submitInput = vi.fn();
  const backend = terminal(() => screen, { submitInput, pasteText: text => { screen = unboxed(text.replaceAll('\n', '\n  ')); } });
  await createCodexAdapter().writeInput(backend, sameAsFooter);
  expect(submitInput).toHaveBeenCalledOnce();
});

it.each([
  ['the last line never arrived', '只检查这个目录'],
  ['someone typed after it', '只检查这个目录\n  /fixture/repo\n  /fixture/repo'],
])('does not submit such a message when %s', async (_label, body) => {
  let screen = unboxed('Ask Codex to do anything');
  const submitInput = vi.fn();
  const backend = terminal(() => screen, { submitInput, pasteText: () => { screen = unboxed(body); } });
  await expect(createCodexAdapter().writeInput(backend, sameAsFooter)).rejects.toMatchObject({ code: 'DRIVER_INPUT_UNCONFIRMED' });
  expect(submitInput).not.toHaveBeenCalled();
});

it('does not take the footer itself for the missing end of the message', async () => {
  let screen = unboxed('Ask Codex to do anything');
  const submitInput = vi.fn();
  const backend = terminal(() => screen, { submitInput, pasteText: () => { screen = unboxed('看这一行'); } });
  await expect(createCodexAdapter().writeInput(backend, '看这一行\n\ngpt-5 default · /fixture/repo')).rejects.toMatchObject({ code: 'DRIVER_INPUT_UNCONFIRMED' });
  expect(submitInput).not.toHaveBeenCalled();
});
