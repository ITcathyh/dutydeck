import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCliAdapter, pinnedSessionUuid } from '@dutydeck/cli-adapters';
import { isBackgroundFollowup, type NormalizedDriverEvent } from '@dutydeck/shared';
import type { SessionBackend } from '@dutydeck/session-backends';
import { PtyCliDriver } from './driver.js';

// The 2026-09-08 incident kept this footer visible while streaming a long
// answer. The prompt was redrawn many times; a two-second pause was not EOF.
const busyFooter = '⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt · ← for agents';
const idleFooter = '⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents';
const repaint = (text: string) => `\x1b[2J\x1b[H${text.replaceAll('\n', '\r\n')}`;
const finalText = '完整结论：已核实全部材料。\n\n正文第一部分。\n\n正文最后一部分。';

describe('PTY result completion with a real terminal snapshot and transcript', () => {
  let directory: string;
  let driver: PtyCliDriver;
  let output: (data: string) => void;
  let events: NormalizedDriverEvent[];
  let transcript: string;
  let submitted: boolean;
  let holdSubmission: Promise<void> | undefined;

  beforeEach(async () => {
    vi.useFakeTimers();
    directory = mkdtempSync(join(tmpdir(), 'dutydeck-completion-'));
    const project = join(directory, 'projects', realpathSync(directory).replace(/[^A-Za-z0-9-]/g, '-'));
    mkdirSync(project, { recursive: true });
    transcript = join(project, `${pinnedSessionUuid('ses_completion-fixture')}.jsonl`);
    writeFileSync(transcript, '');
    events = [];
    submitted = false;
    holdSubmission = undefined;
    const backend: SessionBackend = {
      kind: 'pty', spawn() {}, write() {}, resize() {}, kill() {}, onExit() {},
      onData(callback) { output = callback; },
      interrupt() { output(repaint(`Interrupted · What should Claude do instead?\n❯\n${idleFooter}`)); }
    };
    driver = new PtyCliDriver({
      agent: { id: 'claude-code', name: 'Claude', command: 'unused', args: [], protocol: 'pty-cli', cwd: directory,
        env: { CLAUDE_CONFIG_DIR: directory }, permissionMode: 'full-trust', timeout: 60,
        capabilities: { pause: false, resume: true }, builtin: false },
      adapter: { ...createCliAdapter('claude-code'), prepareInput: undefined, writeInput(_backend, prompt) {
        submitted = true;
        appendFileSync(transcript, JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: prompt } }) + '\n');
        return holdSubmission;
      } },
      backend, sessionId: 'ses_completion-fixture', onEvent: event => events.push(event), onExit() {}
    });
    await driver.start();
    // Claude's first send now verifies the actual composer screen. This
    // fixture begins after startup, so provide the same initial render a live
    // Claude pane has before the tests paint their busy/final states.
    output(repaint(`Claude Code v2.1.267\n${directory}\n────────────────\n❯ \n────────────────\n${idleFooter}`));
    await vi.advanceTimersByTimeAsync(250);
    expect((driver as unknown as { snapshot?: { viewportText(): string } }).snapshot?.viewportText()).toContain('❯');
  });

  afterEach(async () => {
    await driver?.stop();
    vi.useRealTimers();
    rmSync(directory, { recursive: true, force: true });
  });

  const answer = (file: string, text = finalText) => appendFileSync(file,
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' } }) + '\n');

  const waitForSubmission = async () => {
    for (let attempt = 0; attempt < 30 && !submitted; attempt++) await Promise.resolve();
    expect(submitted).toBe(true);
  };

  it('keeps a streaming turn open across silent pauses and partial redraws, then delivers the whole answer', async () => {
    let settled = false;
    const pending = driver.send('总结消息').then(() => { settled = true; });
    await waitForSubmission();
    answer(transcript, '等第 2 段返回。');
    output(repaint(`❯ 总结消息\n正文仍在输出\n\n\n\n${busyFooter}`));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(settled).toBe(false);
    expect(events.some(event => event.type === 'completed')).toBe(false);
    // Busy evidence stays in the rendered footer; it is not in these bytes.
    output('\x1b[2;1H后续正文');
    await vi.advanceTimersByTimeAsync(4_000);
    expect(settled).toBe(false);
    answer(transcript);
    output(repaint(`${finalText}\n✻ Cooked for 16m 55s · done 7:56 PM\n❯\n${idleFooter}`));
    await vi.advanceTimersByTimeAsync(600);
    await pending;
    expect(events.filter(event => event.type === 'completed')).toHaveLength(1);
    const finalIndex = events.findIndex(event => event.type === 'text' && event.data.text === finalText);
    expect(finalIndex).toBeGreaterThan(0);
    expect(finalIndex).toBeLessThan(events.findIndex(event => event.type === 'completed'));
  });

  it.each([64, 1024 * 1024])('flushes a %i-byte final record written between the last poll and completion', async size => {
    const pending = driver.send('总结消息');
    await waitForSubmission();
    output(repaint(`✻ Cooked for 16m 55s\n❯\n${idleFooter}`));
    await vi.advanceTimersByTimeAsync(499);
    const lastAnswer = 'x'.repeat(size);
    answer(transcript, lastAnswer);
    expect(events.some(event => event.type === 'text')).toBe(false);
    await vi.advanceTimersByTimeAsync(10);
    await pending;
    expect(events.find(event => event.type === 'text')?.data.text).toBe(lastAnswer);
    expect(events.filter(event => ['text', 'completed'].includes(event.type)).map(event => event.type)).toEqual(['text', 'completed']);
    await vi.advanceTimersByTimeAsync(300);
    expect(events.filter(event => event.type === 'text')).toHaveLength(1);
  });

  it.each(['Frolicking', 'Sautéing'])('keeps the next turn open when an old duration line remains above %s', async verb => {
    const first = driver.send('你是谁');
    await waitForSubmission();
    answer(transcript, '我是测试助手。');
    const previous = '我是测试助手。\n✻ Cogitated for 6s · done 12:11 PM';
    output(repaint(`${previous}\n❯\n${idleFooter}`));
    await vi.advanceTimersByTimeAsync(600);
    await first;
    expect(events.filter(event => event.type === 'completed')).toHaveLength(1);

    // Replays the 2026-09-13 failed turn: the completion line belongs to the
    // previous answer; the current footer only says "paste again to expand".
    let settled = false;
    const second = driver.send('你是什么模型').then(() => { settled = true; });
    await Promise.resolve();
    output(repaint(`${previous}\n❯ 你是什么模型\n✻ ${verb}…\n\n❯\n paste again to expand`));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(settled).toBe(false);
    // Cursor-only status redraws do not carry the old completion or spinner.
    output('\x1b[7;1H paste again to expand');
    await vi.advanceTimersByTimeAsync(4_000);
    expect(settled).toBe(false);
    answer(transcript, '当前模型是测试模型。');
    output(repaint(`${previous}\n当前模型是测试模型。\n✻ Sautéed for 6s · done 12:11 PM\n❯\n${idleFooter}`));
    await vi.advanceTimersByTimeAsync(600);
    await second;
    expect(events.filter(event => event.type === 'completed')).toHaveLength(2);
    const result = events.findIndex(event => event.type === 'text' && event.data.text === '当前模型是测试模型。');
    expect(result).toBeGreaterThan(0);
    expect(result).toBeLessThan(events.findLastIndex(event => event.type === 'completed'));
  });

  it('does not close the turn while multiline input is still being submitted over an old completion screen', async () => {
    let release!: () => void;
    holdSubmission = new Promise(resolve => { release = resolve; });
    const pending = driver.send('新的多行输入');
    await waitForSubmission();
    output(repaint(`上轮答案\n✻ Cogitated for 6s\n❯ 正在粘贴新问题\n${idleFooter}`));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(events.some(event => event.type === 'completed')).toBe(false);
    output(repaint('✻ Frolicking…\n paste again to expand'));
    release();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(events.some(event => event.type === 'completed')).toBe(false);
    answer(transcript);
    output(repaint(`${finalText}\n✻ Cooked for 6s\n❯\n${idleFooter}`));
    await vi.advanceTimersByTimeAsync(600);
    await pending;
    expect(events.filter(event => event.type === 'completed')).toHaveLength(1);
  });

  it('ignores a quoted animated status when the current completion line appears later', async () => {
    const pending = driver.send('解释状态符号');
    await waitForSubmission();
    answer(transcript, '示例：\n✻ Frolicking…\n表示还在工作。');
    output(repaint(`示例：\n✻ Frolicking…\n表示还在工作。\n✻ Cooked for 6s\n❯\n${idleFooter}`));
    await vi.advanceTimersByTimeAsync(600);
    await pending;
    expect(events.filter(event => event.type === 'completed')).toHaveLength(1);
  });

  it('can still finish after interruption clears the busy footer without a duration marker', async () => {
    const pending = driver.send('总结消息');
    await waitForSubmission();
    output(repaint(`❯ 总结消息\n\n${busyFooter}`));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(events.some(event => event.type === 'completed')).toBe(false);
    // A user can also press Ctrl-C directly in the terminal.
    output(repaint(`Interrupted · What should Claude do instead?\n❯\n${idleFooter}`));
    await vi.advanceTimersByTimeAsync(4_000);
    await pending;
    expect(events.filter(event => event.type === 'completed')).toHaveLength(1);
  });

  it('rechecks a vetoed idle when only the footer is cleared', async () => {
    const pending = driver.send('总结消息');
    await waitForSubmission();
    output(repaint(`❯ 总结消息\n\n${busyFooter}`));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(events.some(event => event.type === 'completed')).toBe(false);
    answer(transcript);
    output(`\x1b[3;1H\x1b[2K${idleFooter}`);
    // xterm applies cursor-addressed redraws asynchronously. Flush this
    // footer-only update before advancing the driver's quiescence window.
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(4_000);
    await pending;
    expect(events.filter(event => event.type === 'completed')).toHaveLength(1);
  });

  it.each([120, 40])('distinguishes a quoted busy hint from the actual footer at %i columns', async cols => {
    driver.createTerminalStream().resize(cols, 30);
    const pending = driver.send('解释快捷键');
    await waitForSubmission();
    output(repaint(`❯ 解释快捷键\n\n${busyFooter}`));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(events.some(event => event.type === 'completed')).toBe(false);
    const text = '快捷键提示 esc to interrupt 表示可以中断当前执行。';
    answer(transcript, text);
    output(repaint(`${text}\n✻ Cooked for 4s\n❯\n${idleFooter}`));
    await vi.advanceTimersByTimeAsync(600);
    await pending;
    expect(events.filter(event => event.type === 'completed')).toHaveLength(1);
    expect(events.find(event => event.type === 'text')?.data.text).toBe(text);
  });

  const apiError = (file: string, text = "You've hit your session limit · resets 9:40pm (Asia/Shanghai)") => appendFileSync(file,
    JSON.stringify({ type: 'assistant', uuid: 'api-error-1', isApiErrorMessage: true, error: 'rate_limit', apiErrorStatus: 429,
      message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text }] } }) + '\n');

  it('reports the recorded API error as the reason a turn ends without an answer', async () => {
    const pending = driver.send('总结消息');
    await waitForSubmission();
    apiError(transcript);
    output(repaint(`⎿ You've hit your session limit · resets 9:40pm (Asia/Shanghai)\n✻ Cooked for 3s\n❯\n${idleFooter}`));
    await vi.advanceTimersByTimeAsync(600);
    await pending;
    const types = events.filter(event => event.type !== 'raw_terminal').map(event => event.type);
    expect(types).toEqual(['status', 'status', 'status', 'status', 'error', 'completed']);
    expect(events.filter(event => event.type === 'status').map(event => [event.data.state, event.data.phase]))
      .toEqual([['prompt_assembly', 'written'], ['prompt_assembly', 'written'], ['input_receipt', 'pending'], ['input_receipt', 'confirmed']]);
    expect(events.find(event => event.type === 'error')).toMatchObject({
      sourceId: 'claude-api-error:api-error-1',
      data: { code: 'claude_api_rate_limit', message: expect.stringContaining('约在 9:40pm (Asia/Shanghai) 重置') },
    });
    // Claude Code may continue this turn by itself after the reset: ask for 「继续」 rather than a resend.
    const hint = String(events.find(event => event.type === 'error')?.data.message).split('\n原文：')[0];
    expect(hint).toContain('回复「继续」');
    expect(hint).not.toMatch(/请[^。；]*重发/);
    // Nothing carries over into the next turn.
    submitted = false;
    const next = driver.send('再试一次');
    await waitForSubmission();
    answer(transcript, '这次成功了。');
    output(repaint(`这次成功了。\n✻ Cooked for 2s\n❯\n${idleFooter}`));
    await vi.advanceTimersByTimeAsync(600);
    await next;
    expect(events.filter(event => event.type === 'error')).toHaveLength(1);
  });

  it('keeps a turn whose API error is followed by a normal answer free of errors', async () => {
    const pending = driver.send('总结消息');
    await waitForSubmission();
    apiError(transcript, 'API Error: Connection lost mid-response. The response above may be incomplete.');
    answer(transcript);
    output(repaint(`${finalText}\n✻ Cooked for 3s\n❯\n${idleFooter}`));
    await vi.advanceTimersByTimeAsync(600);
    await pending;
    expect(events.filter(event => event.type !== 'raw_terminal').map(event => event.type)).toEqual(['status', 'status', 'status', 'text', 'status', 'completed']);
    expect(events.filter(event => event.type === 'status').map(event => [event.data.state, event.data.phase]))
      .toEqual([['prompt_assembly', 'written'], ['prompt_assembly', 'written'], ['input_receipt', 'pending'], ['input_receipt', 'confirmed']]);
  });

  it('completes from rendered screen when incremental ANSI redraw splits or overwrites completion marker cells', async () => {
    let settled = false;
    const pending = driver.send('Ask the fixture question using AskUserQuestion.').then(() => { settled = true; });
    await waitForSubmission();
    // Native AskUserQuestion hook is pending: activity line with "paste again" footer.
    // Raw chunks here never carry a completion marker, and the turn must not finish.
    output(repaint(`❯ Ask the fixture question using AskUserQuestion.\n· Churning… (running PreToolUse hook · 0s)\n paste again to expand`));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(settled).toBe(false);
    expect(events.some(event => event.type === 'completed')).toBe(false);

    // Incremental ANSI redraw after the answer: absolute cursor moves overwrite
    // only changed cells, leaving the raw chunk without the literal completion
    // word (`✻` plus `ed for 1s`); only TerminalSnapshot reconstructs `Churned`.
    answer(transcript, '增量完成输出');
    output('\x1b[2;1H✻\x1b[2;8Hed for 1s\x1b[K');
    // Allow TerminalSnapshot debounce barrier and completion delay to observe the fully reconstructed screen.
    await vi.advanceTimersByTimeAsync(800);
    await pending;
    expect(settled).toBe(true);
    expect(events.filter(event => event.type === 'completed')).toHaveLength(1);
    expect(events.some(event => event.type === 'text' && event.data.text === '增量完成输出')).toBe(true);
  });
});

// Same real driver, but transcript records carry `uuid`/`parentUuid` chains,
// which the fixture above omits.
describe('PTY completion with uuid-chained Claude transcripts', () => {
  let directory: string;
  let driver: PtyCliDriver;
  let output: (data: string) => void;
  let events: NormalizedDriverEvent[];
  let transcript: string;
  let submitted: boolean;
  let deferHuman: boolean;
  let deferredPrompt: string;
  let humans: number;
  let lastUuid: string | null;

  const rec = (record: Record<string, unknown>) => {
    appendFileSync(transcript, JSON.stringify({ isSidechain: false, timestamp: new Date().toISOString(), parentUuid: lastUuid, ...record }) + '\n');
    lastUuid = record.uuid as string;
  };
  const human = (prompt: string) => { humans++; rec({ uuid: `h${humans}`, type: 'user', origin: { kind: 'human' }, promptSource: 'typed', turnOrigin: 'human', message: { role: 'user', content: prompt } }); };

  beforeEach(async () => {
    vi.useFakeTimers();
    directory = mkdtempSync(join(tmpdir(), 'dutydeck-completion-'));
    const project = join(directory, 'projects', realpathSync(directory).replace(/[^A-Za-z0-9-]/g, '-'));
    mkdirSync(project, { recursive: true });
    transcript = join(project, `${pinnedSessionUuid('ses_completion-fixture')}.jsonl`);
    writeFileSync(transcript, '');
    events = []; submitted = false; deferHuman = false; deferredPrompt = ''; humans = 0; lastUuid = null;
    const backend: SessionBackend = {
      kind: 'pty', spawn() {}, write() {}, resize() {}, kill() {}, onExit() {},
      onData(callback) { output = callback; }, interrupt() {}
    };
    driver = new PtyCliDriver({
      agent: { id: 'claude-code', name: 'Claude', command: 'unused', args: [], protocol: 'pty-cli', cwd: directory,
        env: { CLAUDE_CONFIG_DIR: directory }, permissionMode: 'full-trust', timeout: 60,
        capabilities: { pause: false, resume: true }, builtin: false },
      adapter: { ...createCliAdapter('claude-code'), prepareInput: undefined, writeInput(_backend, prompt) {
        submitted = true;
        // Claude busy with the continuation queues the typed prompt and persists it later.
        if (deferHuman) deferredPrompt = prompt; else human(prompt);
        return undefined;
      } },
      backend, sessionId: 'ses_completion-fixture', onEvent: event => events.push(event), onExit() {}
    });
    await driver.start();
    output(repaint(`Claude Code v2.1.267\n${directory}\n────────────────\n❯ \n────────────────\n${idleFooter}`));
    await vi.advanceTimersByTimeAsync(250);
  });

  afterEach(async () => {
    await driver?.stop();
    vi.useRealTimers();
    rmSync(directory, { recursive: true, force: true });
  });

  const waitForSubmission = async () => {
    for (let attempt = 0; attempt < 30 && !submitted; attempt++) await Promise.resolve();
    expect(submitted).toBe(true);
  };
  const assistantText = (uuid: string, text: string) => rec({ uuid, type: 'assistant', message: { id: uuid, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
  const duration = (uuid: string) => rec({ uuid, type: 'system', subtype: 'turn_duration', durationMs: 1, isMeta: false });
  const notice = (uuid: string, content: string) => rec({ uuid, type: 'system', subtype: 'informational', content, level: 'notice', isMeta: false });
  const waitFooter = 'Continuing automatically at 3:45pm · Esc to cancel';

  // A Stop hook (a user hook or /goal) that blocks makes Claude continue the same turn: the transcript has the
  // rejected draft's `end_turn`, then a meta `Stop hook feedback:` prompt and `stop_hook_summary`, then the
  // rewrite and only then `turn_duration`. SYNTHETIC records shaped after the botmux #4046 regression fixtures.
  it('waits through a Stop hook rejection and ends the turn on the rewritten answer', async () => {
    // An earlier turn shows this Claude writes `turn_duration`, so `end_turn` alone no longer ends a turn.
    const warmup = driver.send('你好');
    await waitForSubmission();
    assistantText('w1', '你好。'); duration('w1d');
    output(repaint(`你好。\n✻ Cooked for 1s\n❯\n${idleFooter}`));
    await vi.advanceTimersByTimeAsync(600);
    await warmup;
    submitted = false;
    const before = events.length;
    let settled = false;
    const pending = driver.send('写结论').then(() => { settled = true; });
    await waitForSubmission();
    assistantText('a1', '第一版草稿（被打回）');
    // Worst case: the screen already looks idle while the Stop hook decides.
    output(repaint(`第一版草稿（被打回）\n✻ Cooked for 2s\n❯\n${idleFooter}`));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(settled).toBe(false);
    rec({ uuid: 'fb1', type: 'user', isMeta: true, message: { role: 'user', content: 'Stop hook feedback:\n结论缺少校验结果，请先跑校验再重写' } });
    rec({ uuid: 's1', type: 'system', subtype: 'stop_hook_summary', hookCount: 1, hookErrors: ['结论缺少校验结果，请先跑校验再重写'], preventedContinuation: false, stopReason: '' });
    output(repaint(`Stop hook feedback: 结论缺少校验结果\n✻ Frolicking…\n${busyFooter}`));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(false);
    assistantText('a2', '最终结论：校验已通过。');
    rec({ uuid: 's2', type: 'system', subtype: 'stop_hook_summary', hookCount: 1, hookErrors: [], preventedContinuation: false, stopReason: '' });
    duration('d1');
    output(repaint(`最终结论：校验已通过。\n✻ Cooked for 9s\n❯\n${idleFooter}`));
    await vi.advanceTimersByTimeAsync(3_000);
    await pending;
    const turn = events.slice(before).filter(event => event.type !== 'raw_terminal' && event.type !== 'status');
    expect(turn.filter(event => event.type === 'completed')).toHaveLength(1);
    expect(turn.at(-1)?.type).toBe('completed');
    // The rewritten answer is the turn's last output; the feedback prompt is not an answer.
    expect(turn.at(-2)).toMatchObject({ type: 'text', data: { text: '最终结论：校验已通过。', nativeTurnId: 'h2' } });
    expect(turn.some(event => String(event.data?.text ?? '').includes('Stop hook feedback'))).toBe(false);
  });

  // Claude Code continues a usage-limited turn by itself once a claude.ai limit resets. SYNTHETIC records:
  // the meta `auto_continuation` prompt shape is inferred from Claude Code 2.1.325 binary strings, not captured.
  it('keeps the continuation answer out of a turn typed while the continuation runs (b2-late)', async () => {
    const first = driver.send('修复构建');
    await waitForSubmission();
    rec({ uuid: 'a1', type: 'assistant', message: { id: 'a1', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'a1-t', name: 'Bash', input: { command: 'make' } }] } });
    rec({ uuid: 'e1', type: 'assistant', isApiErrorMessage: true, error: 'rate_limit', apiErrorStatus: 429,
      message: { id: 'e1', role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: "You've hit your session limit · resets 3:45pm (Asia/Shanghai)" }] } });
    duration('d1');
    notice('n1', 'Usage limit reached · continuing automatically at 3:45pm · esc to cancel');
    output(repaint(`⎿ You've hit your session limit · resets 3:45pm (Asia/Shanghai)\n✻ Cooked for 3s\n❯\n${waitFooter}\n${idleFooter}`));
    await vi.advanceTimersByTimeAsync(600);
    await first;
    expect(events.filter(event => event.type === 'error').map(event => event.data.code)).toEqual(['claude_api_rate_limit']);

    notice('f1', 'Usage limit reset · Continuing automatically');
    rec({ uuid: 'c1', type: 'user', isMeta: true, origin: { kind: 'auto-continuation' }, turnOrigin: 'auto_continuation',
      message: { role: 'user', content: 'Your claude.ai usage limit has reset. Continue the task you were working on when the limit was reached; do not repeat work that is already complete.' } });
    output(repaint(`Usage limit reset · Continuing automatically\n✻ Frolicking…\n${busyFooter}`));
    await vi.advanceTimersByTimeAsync(1_000);
    submitted = false; deferHuman = true;
    const before = events.length;
    let settled = false;
    const next = driver.send('现在状态如何').then(() => { settled = true; });
    await waitForSubmission();
    output(repaint(`❯ 现在状态如何\n✻ Frolicking…\n${busyFooter}`));
    await vi.advanceTimersByTimeAsync(1_000);
    assistantText('c1a', '续跑完成：构建已修复。'); duration('c1d');
    output(repaint(`续跑完成：构建已修复。\n✻ Cooked for 9s\n❯\n${idleFooter}`));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(settled).toBe(false);
    deferHuman = false; human(deferredPrompt);
    output(repaint(`❯ 现在状态如何\n✻ Frolicking…\n${busyFooter}`));
    await vi.advanceTimersByTimeAsync(1_000);
    assistantText('a3', '状态良好。'); duration('d3');
    output(repaint(`状态良好。\n✻ Cooked for 2s\n❯\n${idleFooter}`));
    await vi.advanceTimersByTimeAsync(3_000);
    await next;
    const turn = events.slice(before);
    expect(turn.filter(event => event.type === 'text' && !isBackgroundFollowup(event)).map(event => [event.data.text, event.data.nativeTurnId]))
      .toEqual([['状态良好。', 'h2']]);
    expect(turn.filter(event => event.type === 'text' && isBackgroundFollowup(event)).map(event => [event.data.text, event.data.nativeTurnId]))
      .toEqual([['续跑完成：构建已修复。', undefined]]);
    expect(turn.filter(event => event.type === 'completed')).toHaveLength(1);
  });
});
