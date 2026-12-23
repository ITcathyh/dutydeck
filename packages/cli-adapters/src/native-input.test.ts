import { expect, it, vi } from 'vitest';
import { DriverRecoveryError, PromptNotWrittenError } from '@dutydeck/shared';
import { createCliAdapter } from './factory.js';
import { isInputReady } from './adapters/screen-ready-helper.js';
import { readFileSync } from 'node:fs';

const traexReady = (JSON.parse(readFileSync(new URL('./fixtures/traex-startup/native.json', import.meta.url), 'utf8')) as { loaded: string }).loaded;
const traexVariants = JSON.parse(readFileSync(new URL('./fixtures/traex-startup/variants.json', import.meta.url), 'utf8')) as Record<string, string>;
const traexDraft = (text: string) => traexReady.replace('❯ Find and fix a bug in @filename', `❯ ${text}`);
const codexFrames = JSON.parse(readFileSync(new URL('./fixtures/codex-startup/0.177.3-composer.json', import.meta.url), 'utf8')) as Record<'clean' | 'draft' | 'menu' | 'wrapped' | 'folded', string>;
const codexHint = 'Ask Codex to do anything';
const codexFastFooter = 'GPT-6.2-Astra default fast · /fixture/repo';
const withCodexFastFooter = (screen: string) => screen.replace('gpt-5 default · /fixture/repo', codexFastFooter);
const codexFastScreen = withCodexFastFooter(codexFrames.clean);
const codexXhighFastScreen = codexFastScreen.replace('default fast', 'xhigh fast');
const codexDialog = ['A command needs permission to run', '› 1. Yes, proceed (y)',
  '  2. No, tell Codex what to do differently', 'Press enter to confirm or esc to cancel'].join('\n');
const codexWarning = codexFrames.clean.replace('← for agents · ? for shortcuts', '⚠ 2 warnings · f2 to view');
const codexRules = codexFrames.clean.split('\n').filter(row => /^─+$/.test(row));
const codexPartial = codexFrames.clean.replace(`${codexRules[0]}\n`, '');
const codexNoBottom = codexFrames.clean.replace(`\n${codexRules[1]}`, '');
const codexMismatched = codexFrames.clean.replace(codexRules[0]!, codexRules[0]!.slice(1));
const boxedDraft = (text: string) => codexFrames.clean.replace(codexHint, () => text.replaceAll('\n', '\n  '));
const wrappedPrompt = '查看最近的测试结果，逐个说明。'.repeat(10);
const wrappedWithBlankLine = codexFrames.wrapped.replace(`\n${codexRules[1]}\n  gpt-5`, `\n\n  请核对。\n${codexRules[1]}\n  gpt-5`);
const almostFullRow = 'x'.repeat(115);
const foldedPrompt = 'large multiline example 123456789\n'.repeat(100);
const legacyList = '1. do this\n2. do that';
const legacyTrust = (JSON.parse(readFileSync(new URL('./fixtures/codex-startup/native.json', import.meta.url), 'utf8')) as { untrustedAsk: string }).untrustedAsk;
const legacyTrustChoices = legacyTrust.match(/^› (.+)\n  (.+)$/m)!.slice(1).join('\n');

// Captured footer/composer shape from Codex 0.159.3's native resume smoke;
// workspace, conversation title and response are harmless fixture values.
const ready = 'fixture answer\nWorked for 10s • 17:51\n› Ask Codex to do anything\nGPT-6-Astra low · /tmp/fixture/workspace · 执行隔离验收命令 ⚠ 2 warnings · f2 to view';
it('accepts the initialized Codex resume footer with a conversation title while retaining menu/busy guards', () => {
  expect(isInputReady(ready, 'Codex')).toBe(true);
  expect(isInputReady(ready.replace('› Ask Codex to do anything', '› 1. Approve and continue'), 'Codex')).toBe(false);
  expect(isInputReady('Review hooks\n' + ready, 'Codex')).toBe(false);
  expect(isInputReady('Working (esc to interrupt)\n' + ready, 'Codex')).toBe(false);
  expect(isInputReady(ready.replace('执行隔离验收命令', 'Working'), 'Codex')).toBe(false);
  expect(isInputReady(ready.replace('执行隔离验收命令', 'Select permissions'), 'Codex')).toBe(false);
  expect(isInputReady(ready.replace('/tmp/fixture/workspace', 'uninitialized'), 'Codex')).toBe(false);
});

it.each(['codex', 'traex'])('%s pastes one normalized message and preserves Unicode before submitting Enter', async id => {
  vi.useFakeTimers();
  try {
    const adapter = createCliAdapter(id), writes: string[] = [], keys: string[] = [];
    let screen = id === 'traex' ? traexReady : ready;
    const pending = adapter.writeInput({ readScreen: () => screen,
      write(data) { writes.push(data); }, pasteText(text) {
        writes.push(text);
        screen = id === 'traex' ? traexDraft(text) : ready.replace(codexHint, text.replaceAll('\n', '\n  '));
      }, sendSpecialKeys(...value) { keys.push(...value); } }, '中文👩‍💻\u200c\u200b\r\nsecond\rthird');
    await vi.advanceTimersByTimeAsync(1000); await pending;
    expect(writes).toEqual(['中文👩‍💻\u200c\u200b\nsecond\nthird']); expect(keys).toEqual(['Enter']);
    expect(adapter.capabilities.nativeInputReceipt).toBe(true);
  } finally { vi.useRealTimers(); }
});

it('recognizes complete Codex fast footers after incomplete startup frames', () => {
  const screens = [
    codexFastScreen.replace(codexFastFooter, ''),
    codexFastScreen.replace(codexFastFooter, 'GPT-6.2-Astra default fast ·'),
    codexFastScreen,
    codexXhighFastScreen,
  ];
  expect(screens.map(screen => isInputReady(screen, 'Codex'))).toEqual([false, false, true, true]);
  expect(isInputReady(`› ${codexHint}\n${codexFastFooter}  ⚠ 1 warning · f2 to view`, 'Codex')).toBe(true);
  expect(isInputReady(`❯ Ask TraeCode CLI\n${codexFastFooter}`, 'TraeX')).toBe(false);
});

it.each([
  'custom-model default fast · /fixture/repo',
  'GPT-6.2-Astra unknown fast · /fixture/repo',
  'GPT-6.2-Astra default turbo · /fixture/repo',
  'GPT-6.2-Astra default fast · /fixture/repo · unknown control',
  'GPT-6.2-Astra default fast · /fixture/repo ⚠ 1 warning · f3 to view',
])('Codex recognizes the boxed composer whatever its footer says: %s', footer => {
  const screen = codexFastScreen.replace(codexFastFooter, footer);
  expect(isInputReady(screen, 'Codex')).toBe(true);
  expect(isInputReady(screen.replace(codexHint, 'unsent draft'), 'Codex')).toBe(false);
  expect(isInputReady(screen.replace(codexHint, '1. Yes, proceed (y)'), 'Codex')).toBe(false);
  expect(isInputReady(`${codexDialog}\n${screen}`, 'Codex')).toBe(false);
});

it.each([codexFrames.clean, codexWarning, ready, codexFastScreen, codexXhighFastScreen])('Codex accepts a complete active composer during startup', async screen => {
  const write = vi.fn();
  await createCliAdapter('codex').prepareInput!({ readScreen: () => screen, write }, { sessionId: 'fixture' });
  expect(write).not.toHaveBeenCalled();
});

it.each([
  ['foreign draft', codexFrames.draft],
  ['lowercase short hint as a draft', boxedDraft('ask codex')],
  ['lowercase legacy hint as a draft', ready.replace(codexHint, 'ask codex')],
  ['a lowercase full hint as a draft', boxedDraft(codexHint.toLowerCase())],
  ['the legacy hint as a draft in the boxed composer', boxedDraft('Ask Codex')],
  ['a hint with extra leading space', boxedDraft(` ${codexHint}`)],
  ['a hint with extra trailing space', boxedDraft(`${codexHint} `)],
  ['slash command picker', codexFrames.menu],
  ['approval over a visible composer', `${codexDialog}\n${codexFrames.clean}`],
  ['only the lower rule', codexPartial],
  ['only the upper rule', codexNoBottom],
  ['mismatched rules', codexMismatched],
  ['nonempty boxed draft', codexFrames.folded],
  ['a mismatched border above a fast footer', withCodexFastFooter(codexMismatched)],
  ['a draft above a fast footer', withCodexFastFooter(codexFrames.draft)],
  ['a slash command picker above a fast footer', withCodexFastFooter(codexFrames.menu)],
  ['pending startup with a fast footer', `Resuming session…\n${codexFastScreen}`],
  ['an approval above a fast footer', `${codexDialog}\n${codexFastScreen}`],
  ['working status with a fast footer', `Working (esc to interrupt)\n${codexFastScreen}`],
])('Codex aborts without writing when it sees %s before paste', async (_kind, screen) => {
  const readScreen = vi.fn(() => screen);
  const write = vi.fn(), pasteText = vi.fn(), sendSpecialKeys = vi.fn();
  expect(isInputReady(screen, 'Codex')).toBe(false);
  await expect(createCliAdapter('codex').writeInput({ readScreen, write, pasteText, sendSpecialKeys }, 'test')).rejects.toBeInstanceOf(PromptNotWrittenError);
  expect(readScreen).toHaveBeenCalledOnce();
  expect(write).not.toHaveBeenCalled();
  expect(pasteText).not.toHaveBeenCalled();
  expect(sendSpecialKeys).not.toHaveBeenCalled();
});

it.each([
  ['standalone warning', 'ordinary input', codexWarning.replace(codexHint, 'ordinary input')],
  ['a lowercase message in an initially empty composer', 'ask codex', boxedDraft('ask codex')],
  ['wrapped Chinese', wrappedPrompt, codexFrames.wrapped],
  ['wrapped Chinese followed by a hard break and a blank line', `${wrappedPrompt}\n\n请核对。`, wrappedWithBlankLine],
  ['a wide grapheme beyond the remaining cell', `${almostFullRow}中`, boxedDraft(`${almostFullRow}\n中`)],
  ['a short hard break preserved exactly', 'foo\nbar', boxedDraft('foo\nbar')],
  ['folded large paste', foldedPrompt, codexFrames.folded],
  ['an ordinary numbered list in the legacy composer', legacyList, ready.replace(codexHint, legacyList.replaceAll('\n', '\n  '))],
  ['a multiline draft above a fast footer', 'foo\nbar', withCodexFastFooter(boxedDraft('foo\nbar')), codexFastScreen],
])('Codex rechecks its complete draft and submits once with %s', async (_kind, prompt, paintedDraft, initialScreen = codexFrames.clean) => {
  vi.useFakeTimers();
  try {
    let screen = initialScreen;
    const actions: string[] = [];
    const pending = createCliAdapter('codex').writeInput({
      readScreen() { actions.push('read'); return screen; },
      write: vi.fn(),
      pasteText(text) { actions.push(`paste:${text}`); screen = paintedDraft; },
      sendSpecialKeys(...keys) { actions.push(...keys); },
    }, prompt);
    await vi.advanceTimersByTimeAsync(1000);
    await pending;
    expect(actions).toEqual(['read', `paste:${prompt}`, 'read', 'Enter']);
  } finally { vi.useRealTimers(); }
});

it.each([
  ['new approval', 'ordinary input', `${codexDialog}\n${codexFrames.clean.replace(codexHint, 'ordinary input')}`],
  ['an unchanged placeholder matching the requested text', codexHint, codexFrames.clean],
  ['foreign replacement', 'ordinary input', codexFrames.draft],
  ['missing echo', 'ordinary input', codexFrames.clean],
  ['wrong folded length', foldedPrompt + 'x', codexFrames.folded],
  ['a marker without a full composer', foldedPrompt, codexFrames.folded.replace(`\n${codexRules[1]}`, '')],
  ['extra text on a wrapped row', wrappedPrompt, codexFrames.wrapped.replace('  明。', '  x明。')],
  ['an unexpected break between short lines', 'foobar', boxedDraft('foo\nbar')],
  ['an unexpected break when the next character fits the remaining cell', `${almostFullRow}a`, boxedDraft(`${almostFullRow}\na`)],
  ['a break inside a grapheme', `${almostFullRow}e\u0301`, boxedDraft(`${almostFullRow}e\n\u0301`)],
  ['legacy folder trust options above a stale footer', legacyTrustChoices, ready.replace(codexHint, legacyTrustChoices.replaceAll('\n', '\n  '))],
  ['legacy numbered choices with native confirmation controls', `${legacyList}\nenter confirm · esc cancel`,
    ready.replace(codexHint, `${legacyList.replaceAll('\n', '\n  ')}\n  enter confirm · esc cancel`)],
  ['a changed draft above a fast footer', 'foo\nbar', withCodexFastFooter(boxedDraft('foo\nbar edited')), codexFastScreen],
])('Codex preserves the pane without Enter or repaste when it sees %s after paste', async (_kind, prompt, paintedDraft, initialScreen = codexFrames.clean) => {
  vi.useFakeTimers();
  try {
    const readScreen = vi.fn().mockReturnValueOnce(initialScreen).mockReturnValue(paintedDraft);
    const write = vi.fn(), pasteText = vi.fn(), sendSpecialKeys = vi.fn();
    const pending = expect(createCliAdapter('codex').writeInput({ readScreen, write, pasteText, sendSpecialKeys }, prompt))
      .rejects.toMatchObject({ name: 'DriverRecoveryError', code: 'DRIVER_INPUT_UNCONFIRMED' });
    await vi.advanceTimersByTimeAsync(1000);
    await pending;
    expect(readScreen).toHaveBeenCalledTimes(2);
    expect(pasteText.mock.calls).toEqual([[prompt]]);
    expect(write).not.toHaveBeenCalled();
    expect(sendSpecialKeys).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

const traexQuestion = 'Question 1/1 (1 unanswered)\nWhich database should the new service use?\n❯ 1. PostgreSQL (Recommended)\n  2. SQLite';

it('TraeX reports not-written when the native question page arrives before paste', async () => {
  vi.useFakeTimers();
  try {
    let reads = 0;
    const writes: string[] = [], keys: string[] = [];
    const pending = createCliAdapter('traex').writeInput({
      readScreen: () => { reads++; return traexQuestion; },
      write(data) { writes.push(data); }, pasteText(text) { writes.push(text); }, sendSpecialKeys(...value) { keys.push(...value); },
    }, 'do not paste');
    const outcome = pending.then(() => undefined, error => error);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await outcome).toBeInstanceOf(PromptNotWrittenError);
    expect(reads).toBe(1);
    expect(writes).toEqual([]);
    expect(keys).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it('TraeX leaves a pasted prompt unconfirmed instead of answering a native question', async () => {
  vi.useFakeTimers();
  try {
    let screen = traexReady, reads = 0;
    const writes: string[] = [], keys: string[] = [];
    const pending = createCliAdapter('traex').writeInput({
      readScreen: () => { reads++; return screen; },
      write(data) { writes.push(data); },
      pasteText(text) { writes.push(text); screen = traexQuestion; },
      sendSpecialKeys(...value) { keys.push(...value); },
    }, 'paste but do not answer');
    const outcome = pending.then(() => undefined, error => error);
    await vi.advanceTimersByTimeAsync(1000);
    const error = await outcome;
    expect(error).toBeInstanceOf(DriverRecoveryError);
    expect(error).toMatchObject({
      name: 'DriverRecoveryError', code: 'DRIVER_INPUT_UNCONFIRMED',
    });
    expect(reads).toBe(2);
    expect(writes).toEqual(['paste but do not answer']);
    expect(keys).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it('TraeX waits through a resume redraw before the authoritative paste check', async () => {
  vi.useFakeTimers();
  try {
    const screens = ['Resuming session…', traexReady, traexDraft('resume once')];
    let reads = 0;
    const writes: string[] = [], keys: string[] = [];
    const pending = createCliAdapter('traex').writeInput({
      readScreen: () => screens[Math.min(reads++, screens.length - 1)]!,
      write(data) { writes.push(data); }, pasteText(text) { writes.push(text); }, sendSpecialKeys(...value) { keys.push(...value); },
    }, 'resume once');
    const outcome = pending.then(() => undefined, error => error);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await outcome).toBeUndefined();
    expect(writes).toEqual(['resume once']);
    expect(keys).toEqual(['Enter']);
    expect(reads).toBe(3);
  } finally { vi.useRealTimers(); }
});

it.each([
  'Question 1/1 (1 unanswered)\nWhich database should we use?\nNo numeric options are visible',
  'Assistant reply: Question 1/1 (1 unanswered) is an example, not a dialog\n1. This is prose, not a native option',
])('TraeX refuses to submit uncertain prose instead of its owned composer', async screenAfterPaste => {
  vi.useFakeTimers();
  try {
    let screen = traexReady;
    const keys: string[] = [];
    const pending = createCliAdapter('traex').writeInput({
      readScreen: () => screen,
      write() {}, pasteText() { screen = screenAfterPaste; }, sendSpecialKeys(...value) { keys.push(...value); },
    }, 'ordinary input');
    const outcome = pending.then(() => undefined, error => error);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await outcome).toMatchObject({ name: 'DriverRecoveryError', code: 'DRIVER_INPUT_UNCONFIRMED' });
    expect(keys).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it('TraeX accepts its owned composer below a historical native question', async () => {
  vi.useFakeTimers();
  try {
    let screen = traexReady;
    const keys: string[] = [];
    const pending = createCliAdapter('traex').writeInput({
      readScreen: () => screen,
      write() {}, pasteText() {
        screen = `${traexQuestion}\nWorked for 1s\n${traexDraft('ordinary input')}`;
      }, sendSpecialKeys(...value) { keys.push(...value); },
    }, 'ordinary input');
    await vi.advanceTimersByTimeAsync(1000);
    await pending;
    expect(keys).toEqual(['Enter']);
  } finally { vi.useRealTimers(); }
});

it('TraeX refuses to Enter a foreign draft after its paste', async () => {
  vi.useFakeTimers();
  try {
    let screen = traexReady;
    const keys: string[] = [];
    const pending = createCliAdapter('traex').writeInput({
      readScreen: () => screen,
      write() {}, pasteText() { screen = traexDraft('foreign replacement'); }, sendSpecialKeys(...value) { keys.push(...value); },
    }, 'Dutydeck owned prompt');
    const outcome = pending.then(() => undefined, error => error);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await outcome).toMatchObject({ name: 'DriverRecoveryError', code: 'DRIVER_INPUT_UNCONFIRMED' });
    expect(keys).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it.each(['untrustedAsk', 'hooksReview'])('TraeX refuses to answer the native %s menu after paste', async kind => {
  vi.useFakeTimers();
  try {
    let screen = traexReady;
    const keys: string[] = [];
    const pending = createCliAdapter('traex').writeInput({
      readScreen: () => screen,
      write() {}, pasteText() { screen = traexVariants[kind]!; }, sendSpecialKeys(...value) { keys.push(...value); },
    }, 'do not confirm a native menu');
    const outcome = pending.then(() => undefined, error => error);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await outcome).toMatchObject({ name: 'DriverRecoveryError', code: 'DRIVER_INPUT_UNCONFIRMED' });
    expect(keys).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it('TraeX classifies an initial native question as not-written within one readiness deadline', async () => {
  vi.useFakeTimers();
  try {
    let reads = 0;
    const writes: string[] = [];
    const pending = createCliAdapter('traex').writeInput({
      readScreen: () => { reads++; return traexQuestion; }, write(data) { writes.push(data); },
    }, 'never paste');
    const outcome = pending.then(() => undefined, error => error);
    await vi.advanceTimersByTimeAsync(30_100);
    expect(await outcome).toBeInstanceOf(PromptNotWrittenError);
    expect(reads).toBeLessThanOrEqual(301);
    expect(writes).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it('TraeX uses one deadline across a resume redraw instead of starting a second wait', async () => {
  vi.useFakeTimers();
  try {
    const start = Date.now();
    let readyOnce = false, reads = 0;
    const writes: string[] = [], keys: string[] = [];
    const pending = createCliAdapter('traex').writeInput({
      readScreen: () => {
        reads++;
        if (writes.length > 0) return traexDraft('single readiness window');
        if (Date.now() - start >= 29_900 && !readyOnce) { readyOnce = true; return traexReady; }
        return 'Resuming session…';
      },
      write(data) { writes.push(data); }, sendSpecialKeys(...value) { keys.push(...value); },
    }, 'single readiness window');
    await vi.advanceTimersByTimeAsync(31_000);
    await pending;
    expect(writes.length).toBeGreaterThan(0);
    expect(keys).toEqual(['Enter']);
    expect(reads).toBeLessThan(350);
  } finally { vi.useRealTimers(); }
});
