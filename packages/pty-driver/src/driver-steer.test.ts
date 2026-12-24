import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCliAdapter, pinnedSessionUuid } from '@dutydeck/cli-adapters';
import type { DriverSteeringOutcome, NormalizedDriverEvent } from '@dutydeck/shared';
import type { SessionBackend } from '@dutydeck/session-backends';
import { PtyCliDriver } from './driver.js';
import { createPtyCliProvider } from './provider.js';

// Claude 2.1.357 record and screen shapes with made-up text. The composer below holds typed keys like the real one,
// so every write goes through the production Claude writer and its ownership checks.
const border = '─'.repeat(100);
const frame = (state: string, id?: string) => `\x1b]7501;state=${state}${id ? `:id=${id}` : ''}:app=claude-code\x07`;
let cwd: string, transcript: string, driver: PtyCliDriver, events: NormalizedDriverEvent[];
let output: (data: string) => void, exit: (code: number) => void;
let draft: string, dialog: string | undefined, writes: string[], interrupts: number, deleted: boolean;
let padded: boolean;
let onSubmit: (text: string) => void, onKey: (key: string) => void, onInterrupt: () => void;

const append = (...entries: object[]) => appendFileSync(transcript, entries.map(entry => JSON.stringify({ timestamp: new Date().toISOString(), ...entry }) + '\n').join(''));
const user = (uuid: string, text: string, parentUuid?: string) => ({ type: 'user', uuid, ...(parentUuid ? { parentUuid, promptSource: 'queued' } : {}), message: { role: 'user', content: text } });
const answer = (uuid: string, parentUuid: string, text: string) => ({ type: 'assistant', uuid, parentUuid, message: { id: `msg-${uuid}`, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 2 } } });
const duration = (uuid: string, parentUuid: string) => ({ type: 'system', subtype: 'turn_duration', uuid, parentUuid });
const enqueue = (text: string) => ({ type: 'queue-operation', operation: 'enqueue', content: text });
const absorb = (text: string) => ({ type: 'queue-operation', operation: 'remove', content: text, reason: 'absorbed_mid_turn' });
const dequeue = { type: 'queue-operation', operation: 'dequeue' };
const render = () => dialog ?? ['● working', '', border, ...`❯\u00a0${draft}`.split('\n').map((row, index) => index ? `  ${row}` : row), border, `  [Model] │ project${deleted ? '      ctrl+y to paste deleted text' : ''}`, '  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt'].join('\n');

const completed = () => events.filter(event => event.type === 'completed').map(event => event.data.stopReason);
const texts = () => events.filter(event => event.type === 'text').map(event => event.data.text);
const unused = () => events.filter(event => event.data?.state === 'steering_unused').map(event => event.data.sha256);
const sha = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** 轮询间隔 300ms，留足两次。 */
const poll = () => wait(700);

async function setup(id = 'claude-code', permissionMode: 'ask' | 'full-trust' = 'full-trust') {
  const backend: SessionBackend & Record<string, unknown> = {
    kind: 'pty', spawn() {}, resize() {}, kill() {}, onExit(cb) { exit = code => cb(code, null); }, onData(cb) { output = cb; },
    interrupt() { interrupts++; onInterrupt(); },
    captureCurrentScreen(_scrollback, onCursor) {
      const screen = render();
      if (dialog === undefined) onCursor?.(screen.split('\n').length - 4);
      // tmux keeps the blanks Claude painted behind the draft; only the capture that reads the cursor can tell them from typed spaces.
      return padded ? screen.replace(`❯\u00a0${draft}`, `❯\u00a0${draft}${' '.repeat(28)}`) : screen;
    },
    captureInputSubmissionScreen(onCursor) {
      const screen = render();
      if (dialog === undefined) onCursor?.(screen.split('\n').length - 4);
      return screen;
    },
    write(data: string) {
      writes.push(data);
      if (data === '\x15') { deleted = draft !== ''; onKey(data); draft = draft.endsWith('\n') ? draft.slice(0, -1) : draft.slice(0, draft.lastIndexOf('\n') + 1); return true; }
      if (data === '\r') {
        if (draft.endsWith('\\')) draft = draft.slice(0, -1) + '\n';
        else { const text = draft; draft = ''; onSubmit(text); }
        return true;
      }
      draft += data; onKey(data); return true;
    },
  };
  driver = new PtyCliDriver({ agent: { id, name: 'Claude', command: 'unused', args: [], protocol: 'pty-cli', cwd, env: { CLAUDE_CONFIG_DIR: cwd }, permissionMode, timeout: 3600, capabilities: { pause: false, resume: false }, builtin: false },
    adapter: { ...createCliAdapter(id), prepareInput: undefined, prepareLaunch: undefined }, backend, sessionId: 'ses_steer', onEvent: event => events.push(event), onExit() {} });
  await driver.start(); output(frame('idle'));
}
/** 原轮已提交、收到回执并在执行。 */
async function running() {
  let prompt = '';
  onSubmit = text => { prompt = text; append(user('input', text)); };
  const pending = driver.send('original'); void pending.catch(() => {});
  await wait(5_000);
  expect(prompt).toContain('original');
  output(frame('working'));
  expect(events.some(event => event.data?.state === 'input_receipt' && event.data.phase === 'confirmed')).toBe(true);
  writes = [];
  onSubmit = text => append(enqueue(text));
  return { pending };
}
function steer(text = 'extra rule') {
  const state: { outcome?: DriverSteeringOutcome; error?: Error & { code?: string } } = {};
  void driver.steer!(text).then(outcome => { state.outcome = outcome; }, error => { state.error = error; });
  return state;
}
const finishTurn = async (entries: object[]) => { append(...entries); output(frame('done')); await wait(3_000); };

beforeEach(() => {
  vi.useFakeTimers(); vi.spyOn(console, 'info').mockImplementation(() => {});
  cwd = mkdtempSync(join(tmpdir(), 'dd-steer-'));
  const project = join(cwd, 'projects', realpathSync(cwd).replace(/[^A-Za-z0-9-]/g, '-')); mkdirSync(project, { recursive: true });
  transcript = join(project, `${pinnedSessionUuid('ses_steer')}.jsonl`); writeFileSync(transcript, '');
  events = []; draft = ''; deleted = false; padded = false; dialog = undefined; writes = []; interrupts = 0; onSubmit = () => {}; onKey = () => {}; onInterrupt = () => {};
});
afterEach(async () => { await driver?.stop(); vi.useRealTimers(); vi.restoreAllMocks(); rmSync(cwd, { recursive: true, force: true }); });

it('offers steering only on the adapter whose native queue records are verified', async () => {
  const operations = (id: string) => createPtyCliProvider().capabilities({ id, adapterId: id } as never).operations;
  expect(operations('claude-code')).toContain('steer');
  for (const id of ['seed', 'relay', 'codex', 'opencode']) {
    expect(operations(id)).not.toContain('steer');
    await setup(id); expect(driver.steer).toBeUndefined(); await driver.stop();
  }
});

describe('merged into the running turn', () => {
  it('answers injected on native absorption and completes the turn once with its own result', async () => {
    await setup(); const { pending } = await running();
    const result = steer(); await wait(2_000);
    expect(writes.at(-1)).toBe('\r'); expect(draft).toBe(''); expect(result).toEqual({});
    append(absorb('extra rule')); await poll();
    expect(result.outcome).toBe('injected'); expect(completed()).toEqual([]);
    expect(events.filter(event => event.data?.state === 'prompt_assembly' && event.data.stage === 'pty_input').map(event => event.data.mode)).toEqual(['send', 'steer']);
    await finishTurn([answer('final', 'input', 'result with extra rule'), duration('end', 'final')]); await pending;
    expect(completed()).toEqual(['end_turn']); expect(texts()).toEqual(['result with extra rule']);
  });
  it('sends several lines as one message', async () => {
    await setup(); await running();
    let submitted = ''; onSubmit = text => { submitted = text; append(enqueue(text), absorb(text)); };
    const result = steer('first line\nsecond line'); await wait(5_000);
    expect(submitted).toBe('first line\nsecond line'); expect(result.outcome).toBe('injected');
  });
  it('reports injected without a merge record once Claude has held the queued message for a while', async () => {
    await setup(); const { pending } = await running();
    const result = steer(); await wait(7_000); expect(result).toEqual({});
    await wait(2_000); expect(result.outcome).toBe('injected');
    // The turn still owns the queued message: it cannot complete under it.
    append(answer('first', 'input', 'first answer'), duration('first-end', 'first')); output(frame('done')); await wait(1_000);
    expect(completed()).toEqual([]);
    append(dequeue, user('second', 'extra rule', 'first-end')); output(frame('working')); await poll();
    await finishTurn([answer('second-answer', 'second', 'second answer'), duration('end', 'second-answer')]); await pending;
    expect(completed()).toEqual(['end_turn']); expect(texts()).toEqual(['first answer', 'second answer']);
  });
});

describe('turn ends before Claude merges the message', () => {
  it('keeps the original turn open and returns the follow-up answer and usage with it', async () => {
    await setup(); const { pending } = await running();
    const result = steer(); await wait(2_000);
    append(answer('first', 'input', 'first answer'), duration('first-end', 'first')); output(frame('done')); await wait(2_000);
    expect(completed()).toEqual([]); expect(result).toEqual({});
    append(dequeue, user('second', 'extra rule', 'first-end')); output(frame('working')); await poll();
    expect(result.outcome).toBe('injected'); expect(completed()).toEqual([]);
    await wait(5_000); expect(completed()).toEqual([]);
    await finishTurn([answer('second-answer', 'second', 'second answer'), duration('end', 'second-answer')]); await pending;
    expect(completed()).toEqual(['end_turn']); expect(texts()).toEqual(['first answer', 'second answer']);
    expect(events.find(event => event.data?.state === 'turn_usage')?.data.breakdown).toMatchObject({ outputTokens: 4 });
  });
  it('fails the original turn when the follow-up input fails', async () => {
    await setup(); const { pending } = await running();
    steer(); await wait(2_000);
    append(answer('first', 'input', 'first answer'), dequeue, user('second', 'extra rule', 'first')); await poll();
    await finishTurn([{ type: 'assistant', uuid: 'failure', parentUuid: 'second', isApiErrorMessage: true, error: 'server_error', message: { role: 'assistant', content: [{ type: 'text', text: 'API Error: made up' }] } }, duration('end', 'failure')]);
    await pending;
    expect(events.filter(event => event.type === 'error')).toMatchObject([{ data: { code: 'claude_api_server_error' } }]);
    expect(completed()).toEqual(['end_turn']);
  });
  it('writes nothing once the turn has completed', async () => {
    await setup(); const { pending } = await running();
    await finishTurn([answer('final', 'input', 'done'), duration('end', 'final')]); await pending;
    const result = steer(); await wait(5_000);
    expect(result.outcome).toBe('promptRequired'); expect(writes).toEqual([]);
  });
});

describe('never types into something else', () => {
  it.each([
    ['a tool confirmation', 'Bash command\n\n  rm made-up-file\n\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n\nEsc to cancel'],
    ['a question', 'Which one?\n\n❯ 1. First\n  2. Second\n\nEnter to select · ↑/↓ to navigate · Esc to cancel'],
  ])('refuses while %s is on screen', async (_, screen) => {
    await setup(); await running(); dialog = screen;
    const result = steer(); await wait(8_000);
    expect(result.outcome).toBe('promptRequired'); expect(writes).toEqual([]);
  });
  it('refuses while somebody has a draft in the composer', async () => {
    await setup(); await running(); draft = 'half a thought';
    const result = steer(); await wait(8_000);
    expect(result.outcome).toBe('promptRequired'); expect(writes).toEqual([]); expect(draft).toBe('half a thought');
  });
  it('refuses while an approval hook waits, the CLI reports a block, or the turn is being interrupted', async () => {
    await setup('claude-code', 'ask'); await running();
    const request = driver.requestPermission!({ toolName: 'Bash' } as never)!;
    expect(await driver.steer!('extra rule')).toBe('promptRequired');
    await driver.resolvePermission!(request.id, true);
    output(frame('blocked')); expect(await driver.steer!('extra rule')).toBe('promptRequired');
    output(frame('working')); await driver.interrupt(); expect(await driver.steer!('extra rule')).toBe('promptRequired');
    expect(writes).toEqual([]);
  });
  it.each(['/clear', '!made-up-command'])('refuses %s, which Claude would run instead of reading', async text => {
    await setup(); await running();
    expect(await driver.steer!(text)).toBe('promptRequired'); expect(writes).toEqual([]);
  });
  it('waits out a screen caught in the middle of a repaint', async () => {
    await setup(); await running(); dialog = '● working';
    const result = steer(); await wait(1_000); expect(writes).toEqual([]);
    dialog = undefined; onSubmit = text => append(enqueue(text), absorb(text)); await wait(5_000);
    expect(result.outcome).toBe('injected');
  });
});

describe('uncertain delivery', () => {
  it('reports unknown without native evidence, types nothing again and still completes the turn', async () => {
    await setup(); const { pending } = await running(); onSubmit = () => {};
    const result = steer(); await wait(26_000);
    expect(result.error).toMatchObject({ name: 'DriverRecoveryError', code: 'DRIVER_INPUT_UNCONFIRMED' });
    expect(writes.filter(data => data === '\r')).toHaveLength(1);
    await finishTurn([answer('final', 'input', 'done'), duration('end', 'final')]); await pending;
    expect(completed()).toEqual(['end_turn']);
  });
  it('completes the turn when a queued message is never used', async () => {
    await setup(); const { pending } = await running();
    const result = steer(); await wait(26_000); expect(result.outcome).toBe('injected');
    append(answer('final', 'input', 'done'), duration('end', 'final')); output(frame('done')); await wait(3_000);
    expect(completed()).toEqual([]);
    await wait(5_000); await pending; expect(completed()).toEqual(['end_turn']);
    expect(unused()).toEqual([sha('extra rule')]);
    expect(events.findIndex(event => event.data?.state === 'steering_unused')).toBeLessThan(events.findIndex(event => event.type === 'completed'));
  });
  it('says that a message handed back to the composer after delivery was never run', async () => {
    await setup(); const { pending } = await running();
    const result = steer(); await wait(9_000); expect(result.outcome).toBe('injected');
    append({ type: 'queue-operation', operation: 'remove', content: 'extra rule' }); await poll(); expect(unused()).toEqual([]);
    await finishTurn([answer('final', 'input', 'done'), duration('end', 'final')]); await pending;
    expect(completed()).toEqual(['end_turn']); expect(unused()).toEqual([sha('extra rule')]);
  });
  it('says nothing about messages Claude used or somebody else typed', async () => {
    await setup(); const { pending } = await running();
    steer(); await wait(2_000); append(absorb('extra rule'), enqueue('typed by hand'), { type: 'queue-operation', operation: 'remove', content: 'typed by hand' }); await poll();
    await finishTurn([answer('final', 'input', 'done'), duration('end', 'final')]); await pending; expect(unused()).toEqual([]);
  });
  it('erases its own unsent draft when a dialog opens while typing, so the message stays deliverable', async () => {
    await setup('claude-code', 'ask'); await running();
    onKey = () => { onKey = () => {}; driver.requestPermission!({ toolName: 'Bash' } as never); };
    const result = steer('first line\nsecond line'); await wait(9_000);
    expect(result.outcome).toBe('promptRequired'); expect(draft).toBe(''); expect(writes).not.toContain('\r');
  });
  it('recognizes its own draft although the terminal pads the composer row with blanks', async () => {
    await setup('claude-code', 'ask'); await running(); padded = true;
    onKey = () => { onKey = () => {}; driver.requestPermission!({ toolName: 'Bash' } as never); };
    const result = steer('first line\nsecond line'); await wait(9_000);
    expect(result.outcome).toBe('promptRequired'); expect(draft).toBe('');
  });
  it('still ends the turn that finished while it was checking whether a failed message had been taken', async () => {
    await setup(); const { pending } = await running();
    onKey = () => { onKey = () => {}; throw new Error('the terminal write failed'); };
    let settled = false; void pending.then(() => { settled = true; });
    const result = steer('first line\nsecond line'); await wait(1_000); expect(draft).toBe('');
    append(answer('final', 'input', 'done'), duration('end', 'final')); output(frame('done')); await wait(5_000);
    expect(result.outcome).toBe('promptRequired'); expect(settled).toBe(true); expect(completed()).toEqual(['end_turn']);
  });
  it('reports a message Claude already took as delivered even though somebody else pressed Enter', async () => {
    await setup(); const { pending } = await running();
    // Somebody attached to the terminal submits the finished draft before this driver's own Enter.
    onKey = () => { onKey = () => {}; const text = draft; draft = ''; append(enqueue(text), absorb(text)); };
    const result = steer(); await wait(8_000);
    expect(result).toEqual({ outcome: 'injected' }); expect(writes).not.toContain('\r');
    await finishTurn([answer('final', 'input', 'done'), duration('end', 'final')]); await pending;
    expect(completed()).toEqual(['end_turn']);
  });
  it.each([
    ['nothing at all', undefined],
    ['only its first part', 'first'],
  ])('does not take an empty composer for an unsent message when Claude recorded %s', async (_, recorded) => {
    await setup(); await running();
    onKey = () => { onKey = () => {}; draft = ''; if (recorded) append(enqueue(recorded)); };
    const result = steer('first line\nsecond line'); await wait(20_000);
    expect(result.error).toMatchObject({ code: 'DRIVER_INPUT_UNCONFIRMED' }); expect(writes).not.toContain('\r');
  });
  it('does not call a draft unsent when it was submitted right before the delete key', async () => {
    await setup('claude-code', 'ask'); await running();
    onKey = data => { if (data === '\x15') { append(enqueue(draft)); draft = ''; deleted = false; } else { driver.requestPermission!({ toolName: 'Bash' } as never); } };
    const result = steer(); await wait(20_000);
    expect(result.outcome).not.toBe('promptRequired');
  });
  it('reports unknown when the half-typed draft is no longer its own', async () => {
    await setup(); await running();
    onKey = () => { draft = 'edited by hand'; };
    const result = steer(); await wait(10_000);
    expect(result.error).toMatchObject({ code: 'DRIVER_INPUT_UNCONFIRMED' }); expect(draft).toBe('edited by hand');
  });
});

describe('interruption and lifecycle', () => {
  it.each([false, true])('interrupts the queued message as well when the turn is stopped (handed back to the composer: %s)', async handedBack => {
    await setup(); const { pending } = await running();
    const result = steer(); await wait(2_000);
    onInterrupt = () => { if (handedBack && interrupts === 2) draft = 'extra rule'; };
    await driver.interrupt(); expect(interrupts).toBe(1);
    // Claude answers the first interrupt by running its queue at once.
    append(dequeue, { type: 'user', uuid: 'stopped', parentUuid: 'input', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }, user('second', 'extra rule', 'stopped'));
    output(frame('working')); await poll();
    expect(interrupts).toBe(2); expect(completed()).toEqual([]);
    output(frame('idle')); await wait(3_000); await pending;
    expect(completed()).toEqual(['cancelled']); expect(result.outcome).toBe('injected'); expect(draft).toBe('');
  });
  it('stops only its own turn when a hand-typed message is waiting', async () => {
    await setup(); const { pending } = await running();
    append(enqueue('typed by hand')); await poll(); await driver.interrupt();
    append(dequeue, { type: 'user', uuid: 'stopped', parentUuid: 'input', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }, user('second', 'typed by hand', 'stopped')); output(frame('working')); await poll();
    append(answer('second-answer', 'second', 'not ours')); output(frame('done')); await wait(6_000); await pending;
    expect(interrupts).toBe(1); expect(completed()).toEqual(['cancelled']); expect(texts()).toEqual([]);
  });
  it('withdraws a message already reported as delivered when the turn is stopped', async () => {
    await setup(); const { pending } = await running();
    const result = steer(); await wait(9_000); expect(result.outcome).toBe('injected');
    onInterrupt = () => { if (interrupts === 2) draft = 'extra rule'; };
    await driver.interrupt();
    append(dequeue, user('second', 'extra rule', 'input')); output(frame('working')); await poll();
    output(frame('idle')); await wait(6_000); await pending;
    expect(interrupts).toBe(2); expect(draft).toBe(''); expect(completed()).toEqual(['cancelled']);
  });
  it('stops typing on interrupt and leaves no draft behind', async () => {
    await setup(); const { pending } = await running();
    onKey = () => { onKey = () => {}; void driver.interrupt(); };
    const result = steer('first line\nsecond line'); await wait(1_500);
    output(frame('idle')); await wait(3_000); await pending;
    expect(draft).toBe(''); expect(result.outcome).toBe('promptRequired'); expect(completed()).toEqual(['cancelled']);
  });
  it.each(['stop', 'exit', 'shutdown'])('releases the wait on %s', async kind => {
    await setup(); const { pending } = await running();
    const result = steer(); await wait(2_000); expect(result).toEqual({});
    if (kind === 'exit') exit(1);
    else { if (kind === 'shutdown') await driver.prepareForDaemonShutdown(); void driver.stop(); }
    await expect(pending).rejects.toThrow(); await wait(10);
    expect(result.error).toBeInstanceOf(Error);
  });
  it('leaves a message typed by hand in the terminal, its answer and its usage out of the turn', async () => {
    await setup(); const { pending } = await running();
    append(enqueue('typed by hand'), answer('first', 'input', 'first answer'), dequeue, duration('first-end', 'first'), user('second', 'typed by hand', 'first-end')); output(frame('working')); await poll();
    expect(await driver.steer!('extra rule')).toBe('promptRequired');
    await finishTurn([answer('second-answer', 'second', 'not ours'), duration('end', 'second-answer')]); await wait(3_000); await pending;
    expect(completed()).toEqual(['end_turn']); expect(texts()).toEqual(['first answer']);
    expect(events.find(event => event.data?.state === 'turn_usage')?.data.breakdown).toMatchObject({ outputTokens: 2 });
  });
  it.each(['after', 'before'])('does not take the same words typed by hand for its own message when it never typed any, run %s it gave up', async when => {
    await setup(); const { pending } = await running();
    // While Claude holds a queued message its composer shows a hint, so this driver keeps waiting without typing.
    draft = 'Press up to edit queued messages';
    const result = steer(); await wait(300); append(enqueue('extra rule')); await poll();
    const runs = () => append(answer('first', 'input', 'first answer'), dequeue, duration('first-end', 'first'), user('second', 'extra rule', 'first-end'));
    if (when === 'before') runs();
    await wait(6_000); expect(result.outcome).toBe('promptRequired'); expect(writes).toEqual([]);
    if (when === 'after') runs();
    await finishTurn([answer('second-answer', 'second', 'not ours'), duration('end', 'second-answer')]); await wait(3_000); await pending;
    expect(completed()).toEqual(['end_turn']); expect(texts()).toEqual(['first answer']); expect(unused()).toEqual([]);
  });
});

it('completes a turn whose shell command Claude moved to the background to read the message', async () => {
  await setup(); const { pending } = await running();
  append({ type: 'assistant', uuid: 'call', parentUuid: 'input', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'made-up' } }] } });
  onSubmit = text => {
    append(enqueue(text), { type: 'user', uuid: 'moved', parentUuid: 'call', toolUseResult: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'shell1' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'moved' }] } }, absorb(text));
    output(frame('working', 'shell1'));
  };
  const result = steer(); await wait(3_000); expect(result.outcome).toBe('injected');
  // Claude 2.1.357 never clears the shell's own status record, not even after the command has finished.
  await finishTurn([answer('final', 'moved', 'still running'), duration('end', 'final')]); await pending;
  expect(completed()).toEqual(['end_turn']);
});
