import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createTraexAdapter } from './adapters/traex.js';
import { createCodexAdapter } from './adapters/codex.js';
import { createCursorAdapter } from './adapters/cursor.js';
import { isInputReady, isTrustPrompt } from './adapters/screen-ready-helper.js';

const traex = createTraexAdapter();
const footer = (status: string, rule = '────────────', prompt = '❯ Ask TraeCode CLI') => ['TraeX', status, rule, prompt, 'Context 100% left'].join('\n');
const busy = (screen: string) => traex.isBusyScreen?.(screen) ?? false;

it.each([...'⋄◇◆✦◈❖✧'])('uses the full viewport for TraeX %s activity, hook and capacity queue states', glyph => {
  for (const label of ['Working…', "Shh, it's thinking…", 'Running PreToolUse hook', 'Running PostToolUse hook', 'Running UserPromptSubmit hook', 'Queued for capacity', 'Queued for next turn']) {
    const screen = footer(`${glyph} ${label} (1m 5s • ↓ 9 tokens • esc to interrupt)`);
    expect(busy(screen), label).toBe(true);
    expect(isInputReady(screen, 'TraeX', traex.busyPattern), label).toBe(false);
  }
});

it('recognizes the recorded TraeX footer viewports and keeps raw geometry rules out of idle-to-busy', () => {
  const tape = JSON.parse(readFileSync(new URL('./fixtures/traex-startup/0.209.1-footers.json', import.meta.url), 'utf8')) as { frames: { kind: string; screen: string }[] };
  for (const frame of tape.frames) expect(busy(frame.screen), frame.screen).toBe(frame.kind === 'busy');
  expect(traex.idleToBusyPattern?.test('❖ Working… (1s • esc to interrupt)')).toBe(false);
});

it('ignores quoted prose, full footer examples, draft continuations and tool output with the same words', () => {
  const ready = footer('  Worked for 3s • 11:08 PM');
  for (const body of [
    '◆ Press Escape to cancel (esc to interrupt).',
    '◆ ❖ Working… (1s • esc to interrupt)',
    '  ❖ Working… (1s • esc to interrupt)\n  ─────\n  ❯ quoted composer',
    '◆ Tool output:\n  Running PreToolUse hook (1s • esc to interrupt)',
  ]) {
    const screen = `${body}\n${ready}`;
    expect(busy(screen)).toBe(false); expect(isInputReady(screen, 'TraeX', traex.busyPattern)).toBe(true);
  }
  const draft = ready.replace('❯ Ask TraeCode CLI', `❯ draft first line\n${'  draft continuation\n'.repeat(40)}  ❖ Working… (1s • esc to interrupt)\n  ─────\n  ❯ quoted composer`);
  expect(busy(draft)).toBe(false); expect(isInputReady(draft, 'TraeX', traex.busyPattern)).toBe(false);
  const quotedDraft = ready.replace('❯ Ask TraeCode CLI', '❯ Explain "❖ Working… (1s • esc to interrupt)"');
  expect(busy(quotedDraft)).toBe(false);
});

it('preserves ANSI, blank/stale rule rows and queue detail rows without unbounded regex work', () => {
  expect(busy(footer('\x1b[32m❖\x1b[0m Working… (1s • esc to interupt)', ''))).toBe(true);
  expect(busy(footer('❖ Working… (1s • esc to interrupt)', 'stale repaint'))).toBe(true);
  expect(busy(footer('◆ Queued for capacity (1s • esc to interrupt)\n  └ Too many requests right now. You are in the queue'))).toBe(true);
  const started = performance.now();
  expect(busy(footer(`◆ Working… (1s • ${'1s '.repeat(50_000)}`))).toBe(false);
  expect(performance.now() - started).toBeLessThan(200);
});

it('holds both TraeX preparation and writeInput during geometry busy, then unlocks on the same reader', async () => {
  vi.useFakeTimers();
  try {
    let screen = footer('❖ Working… (1s • esc to interrupt)'); const writes: string[] = [];
    const backend = { readScreen: () => screen, write(data: string) {
      writes.push(data);
      if (data === '\x1b[200~next\nline\x1b[201~') screen = footer('  Worked for 1s', '────────────', '❯ next\nline');
    } };
    const prepared = traex.prepareInput!(backend, { sessionId: 'fixture' });
    const pending = traex.writeInput(backend, 'next\nline');
    await vi.advanceTimersByTimeAsync(1000); expect(writes).toEqual([]);
    screen = footer('  Worked for 1s');
    await vi.advanceTimersByTimeAsync(500); await prepared; await pending;
    expect(writes).toEqual(['\x1b[200~next\nline\x1b[201~', '\r']);
  } finally { vi.useRealTimers(); }
});

// Official openai/codex rust-v0.162.1 effort_ignition.rs:105-108 maps
// Ultra to » and Max to ›; fixture layout follows the initialized composer.
it('accepts Codex Ultra » on both startup and adapter readiness, with full footer guards', async () => {
  const adapter = createCodexAdapter();
  const ready = 'Codex\n» Ask Codex to do anything\nContext 100% left';
  expect(adapter.readyPattern?.test('» ')).toBe(true);
  expect(isInputReady(ready, 'Codex')).toBe(true);
  await adapter.prepareInput!({ readScreen: () => ready, write() {} }, { sessionId: 'fixture' });
  for (const invalid of ['» 1. Update now', '» unsent draft', '» 1. Trust and continue']) {
    expect(isInputReady(ready.replace('» Ask Codex to do anything', invalid), 'Codex')).toBe(false);
  }
  expect(adapter.readyPattern?.test('» 1. Update now')).toBe(false);
  expect(isTrustPrompt('Trust this folder?\n» 1. Trust and continue', 'Codex')).toBe(true);
  expect(isInputReady('Review hooks\n' + ready, 'Codex')).toBe(false);
  expect(isInputReady('Working (esc to interrupt)\n' + ready, 'Codex')).toBe(false);
});

// Captured Codex 0.164.0 viewport; only the workspace path is anonymized.
const codexWeeklyScreen = readFileSync(new URL('./fixtures/codex-startup/0.164.0-weekly-footer.txt', import.meta.url), 'utf8');

it('accepts the captured Codex weekly-only footer without treating it as TraeX readiness', async () => {
  expect(isInputReady(codexWeeklyScreen, 'Codex')).toBe(true);
  expect(isInputReady(codexWeeklyScreen.replace('Ask Codex to do anything', 'Ask TraeCode CLI'), 'TraeX')).toBe(false);
  expect(isInputReady(codexWeeklyScreen.replace(/\s+⚠ 3 warnings · f2 to view/, ''), 'Codex')).toBe(true);
  const write = vi.fn(), sendSpecialKeys = vi.fn();
  await createCodexAdapter().prepareInput!({ readScreen: () => codexWeeklyScreen, write, sendSpecialKeys }, { sessionId: 'fixture' });
  expect(write).not.toHaveBeenCalled(); expect(sendSpecialKeys).not.toHaveBeenCalled();
});

it('keeps menu, draft, busy and unknown-footer guards with the Codex weekly-only footer', () => {
  for (const prompt of ['› 1. Trust and continue', '» 1. Update now', '› unsent draft']) {
    expect(isInputReady(codexWeeklyScreen.replace('› Ask Codex to do anything', prompt), 'Codex'), prompt).toBe(false);
  }
  for (const pending of ['Review hooks', 'Select permissions', 'Resuming session…', 'Working (esc to interrupt)', 'Queued for capacity']) {
    expect(isInputReady(pending + '\n' + codexWeeklyScreen, 'Codex'), pending).toBe(false);
  }
  for (const footer of ['weekly 68% left', 'GPT-6-Astra xhigh · uninitialized', 'GPT-6-Astra xhigh · weekly 68% left · Approval']) {
    expect(isInputReady(codexWeeklyScreen.replace(/^.*GPT-6-Astra xhigh.*$/m, footer), 'Codex'), footer).toBe(false);
  }
  expect(isInputReady(codexWeeklyScreen + 'Unknown control\n', 'Codex')).toBe(false);
});

// Captured Codex 0.169.0 viewport; the workspace path is anonymized.
const codexControlsScreen = readFileSync(new URL('./fixtures/codex-startup/0.169.0-controls-footer.txt', import.meta.url), 'utf8');

it('prepares input on the captured Codex controls footer with or without warnings', async () => {
  for (const screen of [codexControlsScreen, codexControlsScreen.replace(/\s+⚠ 3 warnings · f2 to view/, '')]) {
    expect(isInputReady(screen, 'Codex')).toBe(true);
    expect(isInputReady(screen.replace('Ask Codex to do anything', 'Ask TraeCode CLI'), 'TraeX')).toBe(false);
    const write = vi.fn(), sendSpecialKeys = vi.fn();
    await createCodexAdapter().prepareInput!({ readScreen: () => screen, write, sendSpecialKeys }, { sessionId: 'fixture' });
    expect(write).not.toHaveBeenCalled(); expect(sendSpecialKeys).not.toHaveBeenCalled();
  }
});

it('keeps Codex controls from authorizing drafts, menus, pending startup or a footer without status', () => {
  for (const prompt of ['› unsent draft', '› 1. Trust and continue', '» 1. Update now']) {
    expect(isInputReady(codexControlsScreen.replace('› Ask Codex to do anything', prompt), 'Codex'), prompt).toBe(false);
  }
  for (const pending of ['Review hooks', 'Select permissions', 'Resuming session…', 'Working (esc to interrupt)', 'Queued for capacity']) {
    expect(isInputReady(pending + '\n' + codexControlsScreen, 'Codex'), pending).toBe(false);
  }
  // 不认识的底部文字不影响就绪，模型那一行缺失仍算没加载好。
  expect(isInputReady(codexControlsScreen.replace('← for agents', 'unknown control'), 'Codex')).toBe(true);
  expect(isInputReady(codexControlsScreen + 'Approval required\n', 'Codex')).toBe(false);
  expect(isInputReady(codexControlsScreen.replace(/^.*GPT-6-Astra xhigh.*\n/m, ''), 'Codex')).toBe(false);
});

it.each(['raw', 'keyed'] as const)('Cursor %s submits once and preserves multi-line soft newlines and the first-write settle', async mode => {
  vi.useFakeTimers();
  try {
    const writes: string[] = [], keys: string[] = [];
    const backend = { write(data: string) { writes.push(data); }, ...(mode === 'keyed' ? {
      sendText(data: string) { writes.push(data); }, sendSpecialKeys(...data: string[]) { keys.push(...data); },
    } : {}) };
    const adapter = createCursorAdapter(); const pending = adapter.writeInput(backend, 'first\nsecond');
    await vi.advanceTimersByTimeAsync(199); expect(writes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1200); await pending;
    expect(mode === 'keyed' ? keys : writes.filter(w => w === '\r')).toEqual(mode === 'keyed' ? ['C-j', 'Enter'] : ['\r', '\r']);
    expect(writes).toEqual(mode === 'keyed' ? ['first', 'second'] : ['first', '\\', '\r', 'second', '\r']);
    writes.length = 0; keys.length = 0;
    const next = adapter.writeInput(backend, 'single'); await vi.advanceTimersByTimeAsync(31);
    expect(writes).toEqual(['single']); await vi.advanceTimersByTimeAsync(1000); await next;
    expect(mode === 'keyed' ? keys : writes).toEqual(mode === 'keyed' ? ['Enter'] : ['single', '\r']);
  } finally { vi.useRealTimers(); }
});


it('accepts the captured 0.210.1 TraeX controls row while preserving footer and busy guards', () => {
  const screen = readFileSync(new URL('./fixtures/traex-startup/0.210.1-footer.txt', import.meta.url), 'utf8');
  expect(isInputReady(screen, 'TraeX', traex.busyPattern)).toBe(true);
  expect(isInputReady(screen, 'Codex')).toBe(false);
  expect(isInputReady(screen + 'Review hooks\n', 'TraeX')).toBe(false);
  expect(isInputReady(screen.replace('← for agents', 'unknown control'), 'TraeX')).toBe(false);
  expect(isInputReady(screen.replace('❯ Implement {feature}', '❯ 1. Yes, continue'), 'TraeX')).toBe(false);
  expect(isInputReady(screen.replace('\n❯', '\n❖ Working… (8s • esc to interrupt)\n\n❯'), 'TraeX')).toBe(false);
});

it('accepts TraeX 0.216 controls warnings and solid half-block separators without weakening startup guards', () => {
  const base = readFileSync(new URL('./fixtures/traex-startup/0.210.1-footer.txt', import.meta.url), 'utf8');
  const warning = base.replace('← for agents', '← for agents                               ⚠ 1 warning · f2 to view');
  expect(isInputReady(warning, 'TraeX', traex.busyPattern)).toBe(true);

  const border = '▄'.repeat(120);
  const solid = [
    'TraeX', border, '❯ Implement {feature}', border,
    'GPT-6-Astra xhigh · /tmp/workspace · Context 100% left',
    '☢ Full Access (shift+tab to cycle) · ← for agents',
  ].join('\n');
  expect(isInputReady(solid, 'TraeX', traex.busyPattern)).toBe(true);
  expect(isInputReady(solid.replaceAll(border, 'indented draft text'), 'TraeX', traex.busyPattern)).toBe(false);
  expect(isInputReady(warning + '\npaste again expand', 'TraeX', traex.busyPattern)).toBe(false);
});

it('accepts a TraeX pasted-content chip only for the matching owned draft', () => {
  const prompt = 'x'.repeat(2349);
  const screen = [
    'TraeX', '❯ [Pasted Content 2349 chars]', 'paste again expand',
    'GPT-6-Astra xhigh · /tmp/workspace · Context 100% left',
    '☢ Full Access (shift+tab to cycle) · ← for agents',
  ].join('\n');
  expect(isInputReady(screen, 'TraeX', traex.busyPattern, prompt)).toBe(true);
  expect(isInputReady(screen, 'TraeX', traex.busyPattern, prompt.slice(0, -1))).toBe(false);
  expect(isInputReady(screen, 'TraeX', traex.busyPattern)).toBe(false);
});

it('removes only the two native TraeX continuation-indent spaces from an owned draft', () => {
  const border = '─'.repeat(120);
  const screen = [
    'TraeX', border, '› first', '    user indented', '  last', border,
    '  GPT-6-Astra xhigh · /tmp/workspace · Context 100% left',
    '  ☢ Full Access (shift+tab to cycle) · ← for agents',
  ].join('\n');
  expect(isInputReady(screen, 'TraeX', traex.busyPattern, 'first\n  user indented\nlast')).toBe(true);
  expect(isInputReady(screen, 'TraeX', traex.busyPattern, 'first\nuser indented\nlast')).toBe(false);
  expect(isInputReady(screen, 'TraeX', traex.busyPattern, 'first\n  user indented')).toBe(false);
});

it('preserves semantic first-line and continuation whitespace after native separators', () => {
  const border = '─'.repeat(120);
  const screen = [
    'TraeX', border, '›  first', '   second', border,
    '  GPT-6-Astra xhigh · /tmp/workspace · Context 100% left',
    '  ☢ Full Access (shift+tab to cycle) · ← for agents',
  ].join('\n');
  // TraeX 0.213.1 renders each input tab as exactly one composer space.
  expect(isInputReady(screen, 'TraeX', traex.busyPattern, ' first\n\tsecond')).toBe(true);
  for (const wrong of ['first\n\tsecond', '  first\n\tsecond', ' first\nsecond', ' first\n\tsecond ', ' first\n\tsecond extra']) {
    expect(isInputReady(screen, 'TraeX', traex.busyPattern, wrong), JSON.stringify(wrong)).toBe(false);
  }
  expect(isInputReady(screen.replace('   second', '  second'), 'TraeX', traex.busyPattern, ' first\n\tsecond')).toBe(false);
  expect(isInputReady(screen.replace('first', 'firs'), 'TraeX', traex.busyPattern, ' first\n\tsecond')).toBe(false);
  expect(isInputReady(screen.replace('first', 'first middle'), 'TraeX', traex.busyPattern, ' first  middle\n\tsecond')).toBe(false);
});

it('accepts the 0.213.1 owned composer without a shortcuts segment in its controls row', () => {
  const border = '─'.repeat(120);
  const screen = [
    'TraeX', '⚠ `--dangerously-bypass-hook-trust` is enabled.', '', border,
    '› actual draft', border,
    '  GPT-6-Astra xhigh · /tmp/workspace · Context 100% left',
    '  ☢ Full Access (shift+tab to cycle) · ← for agents',
  ].join('\n');
  expect(isInputReady(screen, 'TraeX', traex.busyPattern, 'actual draft')).toBe(true);
  expect(isInputReady(screen, 'TraeX', traex.busyPattern, 'different draft')).toBe(false);
  expect(isInputReady(screen.replace('actual draft', '1. Yes, continue'), 'TraeX', traex.busyPattern, 'actual draft')).toBe(false);
  // 草稿夹在两条横线之间，下面多出不认识的文字不影响核对；像菜单的文字仍不放行。
  expect(isInputReady(screen.replace('← for agents', 'unknown control'), 'TraeX', traex.busyPattern, 'actual draft')).toBe(true);
  expect(isInputReady(screen.replace('← for agents', 'enter confirm'), 'TraeX', traex.busyPattern, 'actual draft')).toBe(false);
});
