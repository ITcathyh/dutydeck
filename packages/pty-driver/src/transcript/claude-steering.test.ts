import { afterEach, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { NormalizedDriverEvent } from '@dutydeck/shared';
import { ClaudeTranscriptTailer } from './claude.js';

// Record shapes follow Claude Code 2.1.357; every text is made up for this file.
let directory: string, source: ClaudeTranscriptTailer;
afterEach(() => { source?.stop(); if (directory) rmSync(directory, { recursive: true, force: true }); });
const line = (entry: unknown) => JSON.stringify(entry) + '\n';
const user = (uuid: string, text: string, extra = {}) => ({ type: 'user', uuid, promptSource: 'typed', message: { role: 'user', content: text }, ...extra });
const answer = (uuid: string, parentUuid: string, text: string) => ({ type: 'assistant', uuid, parentUuid, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
const duration = (uuid: string, parentUuid: string) => ({ type: 'system', subtype: 'turn_duration', uuid, parentUuid });
const queue = (operation: string, content?: string, extra = {}) => ({ type: 'queue-operation', operation, ...(content === undefined ? {} : { content }), ...extra });
const absorbed = (text: string) => queue('remove', text, { reason: 'absorbed_mid_turn', commandUuid: 'command', deliveryId: 'delivery' });
const attachment = (uuid: string, parentUuid: string, prompt: string) => ({ type: 'attachment', uuid, parentUuid,
  attachment: { type: 'queued_command', prompt, commandMode: 'prompt', origin: { kind: 'human' }, humanTurn: true } });
const paste = (text: string) => `\n\n<pasted_content id="a1">\n${text}\n</pasted_content id="a1">\n`;

async function harness(restoreFrom?: unknown[], steered: string[] = []) {
  directory = mkdtempSync(join(tmpdir(), 'dd-claude-steering-'));
  const path = join(directory, 'session.jsonl');
  writeFileSync(path, (restoreFrom ?? []).map(line).join(''));
  source = new ClaudeTranscriptTailer({ cwd: directory, transcriptPath: path });
  const events: NormalizedDriverEvent[] = []; source.onEvent(event => events.push(event));
  const continued = vi.fn(); source.onInputContinued(continued);
  const append = async (...entries: unknown[]) => { appendFileSync(path, entries.map(line).join('')); await source.flush(); };
  if (restoreFrom) source.restore({ path, offset: 0 }, steered);
  source.start(); await source.flush();
  if (!restoreFrom) {
    const receipt = source.waitForInput('original', new AbortController().signal);
    await append(user('input', 'original')); await receipt;
  }
  return { append, continued, texts: () => events.filter(event => event.type === 'text').map(event => event.data.text) };
}
function track(text: string, controller = new AbortController()) {
  const tracked = source.trackSteering(text, controller.signal);
  const state = { outcome: 'pending' as string };
  tracked.joined.then(() => { state.outcome = 'joined'; }, error => { state.outcome = String(error.message); });
  return { tracked, controller, outcome: async () => { await new Promise(resolve => setImmediate(resolve)); return state.outcome; } };
}

it('joins the running turn only on absorption of the exact text', async () => {
  const h = await harness(); const steer = track('extra rule');
  await h.append(queue('enqueue', '<task-notification>\nextra rule</task-notification>'), queue('enqueue', 'extra rule, but another one'));
  expect(steer.tracked.queued).toBe(false);
  await h.append(queue('enqueue', 'extra rule'));
  expect(steer.tracked.queued).toBe(true); expect(await steer.outcome()).toBe('pending');
  await h.append(absorbed('extra rule, but another one')); expect(await steer.outcome()).toBe('pending');
  await h.append(absorbed('extra rule'), attachment('queued', 'input', 'extra rule'), answer('final', 'queued', 'done'), duration('end', 'final'));
  expect(await steer.outcome()).toBe('joined');
  expect(source.hasQueuedInput()).toBe(false); expect(source.hasTurnTerminal()).toBe(true);
  expect(h.continued).not.toHaveBeenCalled(); expect(h.texts()).toEqual(['done']);
});
it.each([['queue record', absorbed(paste('two\nlines'))], ['attachment of a version without a reason', attachment('queued', 'input', paste('two\nlines'))]])('recognizes a pasted message from its %s', async (_, record) => {
  const h = await harness(); const steer = track('two\nlines');
  await h.append(queue('enqueue', paste('two\nlines')), record);
  expect(await steer.outcome()).toBe('joined');
});
it('continues the bound input on a message Claude ran right after the turn ended', async () => {
  const h = await harness(); const steer = track('extra rule');
  await h.append(queue('enqueue', 'extra rule'), answer('first', 'input', 'first answer'), queue('dequeue'), duration('first-end', 'first'));
  expect(source.hasTurnTerminal()).toBe(true); expect(source.hasQueuedInput()).toBe(true); expect(await steer.outcome()).toBe('pending');
  await h.append(user('second', 'extra rule', { parentUuid: 'first-end', promptSource: 'queued', turnOrigin: 'human' }));
  expect(await steer.outcome()).toBe('joined'); expect(h.continued).toHaveBeenCalledTimes(1);
  expect(source.hasTurnTerminal()).toBe(false); expect(source.requiresTurnTerminal).toBe(true);
  await h.append(answer('second-answer', 'second', 'second answer'), duration('second-end', 'second-answer'));
  expect(source.hasTurnTerminal()).toBe(true); expect(h.texts()).toEqual(['first answer', 'second answer']);
});
it('continues on a steered message that reached an already idle composer without a queue record', async () => {
  const h = await harness(); const steer = track('extra rule');
  await h.append(answer('first', 'input', 'first answer'), duration('first-end', 'first'), user('second', 'extra rule', { parentUuid: 'first-end' }));
  expect(await steer.outcome()).toBe('joined'); expect(h.continued).toHaveBeenCalledTimes(1);
  await h.append(answer('second-answer', 'second', 'second answer'));
  expect(h.texts()).toEqual(['first answer', 'second answer']);
});
it('does not claim delivery when the message is taken back out of the queue', async () => {
  const h = await harness(); const steer = track('extra rule');
  await h.append(queue('enqueue', 'extra rule'), queue('remove', 'extra rule'));
  expect(steer.tracked.queued).toBe(false); expect(source.hasQueuedInput()).toBe(false); expect(await steer.outcome()).toBe('pending');
  steer.controller.abort(new Error('gave up')); expect(await steer.outcome()).toBe('gave up');
});
const handTyped = [queue('enqueue', 'typed by hand'), answer('first', 'input', 'first answer'), queue('dequeue'), duration('first-end', 'first'),
  user('second', 'typed by hand', { parentUuid: 'first-end', promptSource: 'queued', turnOrigin: 'human' }),
  { ...answer('second-answer', 'second', 'second answer'), message: { ...answer('x', 'x', 'second answer').message, id: 'msg-second', usage: { input_tokens: 5, output_tokens: 7 } } }, duration('end', 'second-answer')];
it('keeps the answer, usage and end marker of a message typed by hand out of the turn', async () => {
  const h = await harness(); await h.append(...handTyped);
  expect(h.texts()).toEqual(['first answer']); expect(source.hasQueuedInput()).toBe(false); expect(h.continued).not.toHaveBeenCalled();
  expect(source.hasTurnTerminal()).toBe(false); expect(source.takeTurnUsage()).toBeUndefined(); expect(source.hasOpenInput()).toBe(false);
});
it('keeps following its own message when a hand-typed one waited in the same queue', async () => {
  const h = await harness(); track('extra rule');
  await h.append(queue('enqueue', 'typed by hand'), queue('enqueue', 'extra rule'), answer('first', 'input', 'first answer'), queue('dequeue'), duration('first-end', 'first'),
    user('hand', 'typed by hand', { parentUuid: 'first-end', promptSource: 'queued' }), answer('hand-answer', 'hand', 'not ours'), duration('hand-end', 'hand-answer'));
  expect(source.hasQueuedInput()).toBe(true);
  await h.append(queue('dequeue'), user('second', 'extra rule', { parentUuid: 'hand-end', promptSource: 'queued' }), answer('second-answer', 'second', 'second answer'), duration('end', 'second-answer'));
  expect(h.texts()).toEqual(['first answer', 'second answer']); expect(source.hasTurnTerminal()).toBe(true);
});
it.each([['before', ['typed by hand', 'extra rule']], ['after', ['extra rule', 'typed by hand']]])('keeps the shared answer when Claude ran a hand-typed message %s its own in one native turn', async (_, order) => {
  const h = await harness(); track('extra rule');
  await h.append(...order.map(text => queue('enqueue', text)), answer('first', 'input', 'first answer'), queue('dequeue'), queue('dequeue'), duration('first-end', 'first'),
    user('u1', order[0]!, { parentUuid: 'first-end', promptSource: 'queued' }), { type: 'attachment', uuid: 'between', parentUuid: 'u1', attachment: { type: 'date' } },
    user('u2', order[1]!, { parentUuid: 'between', promptSource: 'queued' }), answer('shared', 'u2', 'answer to both'), duration('end', 'shared'));
  expect(h.texts()).toEqual(['first answer', 'answer to both']); expect(source.hasTurnTerminal()).toBe(true);
});
it.each([
  ['paired records', [absorbed('same'), attachment('q1', 'input', 'same')]],
  ['attachment first', [attachment('q1', 'input', 'same'), absorbed('same')]],
  ['a remove without a reason', [queue('remove', 'same'), attachment('q1', 'input', 'same')]],
])('uses up one of two identical messages when Claude absorbed one: %s', async (_, records) => {
  const h = await harness(); const one = track('same'); await h.append(queue('enqueue', 'same'));
  one.controller.signal.throwIfAborted(); source.trackSteering('same', new AbortController().signal).joined.catch(() => {});
  await h.append(queue('enqueue', 'same'), ...records);
  expect(source.hasQueuedInput()).toBe(true);
  await h.append(answer('first', 'q1', 'first answer'), queue('dequeue'), duration('first-end', 'first'), user('second', 'same', { parentUuid: 'first-end', promptSource: 'queued' }), answer('second-answer', 'second', 'second answer'), duration('end', 'second-answer'));
  expect(h.texts()).toEqual(['first answer', 'second answer']); expect(source.hasQueuedInput()).toBe(false); expect(source.unusedSteering()).toEqual([]);
});
it('pairs the records in the order Claude 2.1.357 writes them when it absorbs two identical messages at once', async () => {
  const h = await harness(); track('same'); await h.append(queue('enqueue', 'same')); track('same'); await h.append(queue('enqueue', 'same'));
  await h.append(absorbed('same'), absorbed('same'), attachment('q1', 'input', 'same'), attachment('q2', 'q1', 'same'), answer('final', 'q2', 'done'), duration('end', 'final'));
  expect(source.hasQueuedInput()).toBe(false); expect(source.unusedSteering()).toEqual([]); expect(source.hasTurnTerminal()).toBe(true);
});
it('names its own messages Claude queued but never used', async () => {
  const h = await harness(); const back = track('taken back'); await h.append(queue('enqueue', 'taken back'), queue('remove', 'taken back'));
  const stuck = track('stuck'); await h.append(queue('enqueue', 'stuck'), queue('enqueue', 'typed by hand'), queue('remove', 'typed by hand'));
  expect(source.unusedSteering()).toEqual([back.tracked.digest, stuck.tracked.digest]);
});
it('recognizes its own message after a restart, with and without a queue record', async () => {
  const live = await harness(); const digest = track('extra rule').tracked.digest; expect(live.texts()).toEqual([]);
  for (const queued of [true, false]) {
    source.stop(); rmSync(directory, { recursive: true, force: true });
    const h = await harness([user('input', 'original'), ...(queued ? [queue('enqueue', 'extra rule')] : []), answer('first', 'input', 'first answer'), duration('first-end', 'first'),
      ...(queued ? [queue('dequeue')] : []), user('second', 'extra rule', { parentUuid: 'first-end' }), answer('second-answer', 'second', 'second answer'), duration('end', 'second-answer')], [digest]);
    expect(h.texts()).toEqual(['first answer', 'second answer']);
    expect(source.hasRecoveredInput()).toBe(true); expect(source.hasTurnTerminal()).toBe(true); expect(source.steeringLost()).toBe(false);
  }
});
it('says so when a restart cannot tell its own message from the input that replaced the turn', async () => {
  await harness([user('input', 'original'), answer('first', 'input', 'first answer'), duration('first-end', 'first'), user('second', 'rewritten by Claude', { parentUuid: 'first-end' })], ['0123456789abcdef']);
  expect(source.steeringLost()).toBe(true);
  source.stop(); rmSync(directory, { recursive: true, force: true });
  await harness([user('input', 'original'), ...handTyped]);
  expect(source.steeringLost()).toBe(false);
});
it('counts any human input received while a message is being typed', async () => {
  const h = await harness(); const steer = track('extra rule'); expect(steer.tracked.received).toBe(false);
  await h.append(queue('enqueue', '<task-notification>\ndone</task-notification>')); expect(steer.tracked.received).toBe(false);
  await h.append(queue('enqueue', 'extra')); expect(steer.tracked.received).toBe(true); expect(steer.tracked.queued).toBe(false);
});
it('still closes the turn on an input that was neither queued nor steered', async () => {
  const h = await harness(); await h.append(user('foreign', 'something else'), answer('foreign-answer', 'foreign', 'not ours'));
  expect(h.texts()).toEqual([]); expect(source.hasTurnTerminal()).toBe(false); expect(h.continued).not.toHaveBeenCalled();
});
it('releases a scheduled prompt that waited in the same queue', async () => {
  const h = await harness();
  await h.append(queue('enqueue', 'hourly check'), queue('dequeue'), user('cron', 'hourly check', { parentUuid: 'input', turnOrigin: 'scheduled', isMeta: true }));
  expect(source.hasQueuedInput()).toBe(false); expect(h.continued).not.toHaveBeenCalled();
});
it('ends an outstanding wait when the transcript stops', async () => {
  await harness(); const steer = track('extra rule'); source.stop();
  expect(await steer.outcome()).toMatch(/stopped/);
});

it('keeps the bound turn when the same transcript is later found under its real path', async () => {
  // A home directory behind a symlink: the pinned path is read first, the verified process path follows a moment later.
  directory = mkdtempSync(join(tmpdir(), 'dd-claude-steering-')); mkdirSync(join(directory, 'real')); symlinkSync(join(directory, 'real'), join(directory, 'link'));
  const alias = join(directory, 'link', 'session.jsonl'); writeFileSync(alias, '');
  let native: any;
  source = new ClaudeTranscriptTailer({ cwd: directory, nativeSessionPath: alias, nativeSession: () => native });
  const texts: string[] = []; source.onEvent(event => { if (event.type === 'text') texts.push(event.data.text); });
  source.start(); await source.flush();
  const receipt = source.waitForInput('original', new AbortController().signal);
  appendFileSync(alias, line(user('input', 'original'))); await source.flush(); await receipt;
  native = { nativeSessionId: 'session', path: realpathSync(alias), resumable: true }; await source.flush();
  expect(source.hasOpenInput()).toBe(true);
  appendFileSync(alias, line(answer('final', 'input', 'done')) + line(duration('end', 'final'))); await source.flush();
  expect(texts).toEqual(['done']); expect(source.hasTurnTerminal()).toBe(true);
});
it('restores a cursor saved under a symlinked home when the restarted service resolves the real path', async () => {
  directory = mkdtempSync(join(tmpdir(), 'dd-claude-steering-')); mkdirSync(join(directory, 'real')); symlinkSync(join(directory, 'real'), join(directory, 'link'));
  const alias = join(directory, 'link', 'session.jsonl'), history = line(user('old', 'earlier'));
  writeFileSync(alias, history + line(user('input', 'original')) + line(answer('final', 'input', 'done')) + line(duration('end', 'final')));
  source = new ClaudeTranscriptTailer({ cwd: directory, transcriptPath: realpathSync(alias) });
  const texts: string[] = []; source.onEvent(event => { if (event.type === 'text') texts.push(event.data.text); });
  source.restore({ path: alias, offset: Buffer.byteLength(history) });
  // The driver takes this position when the terminal says it is working, before and after the first read.
  const attached = source.captureWatermark()!; source.start(); await source.flush();
  expect(texts).toEqual(['done']); expect(source.hasTurnTerminal()).toBe(true);
  expect(source.hasTurnTerminalAfter({ ...attached, offset: 0 })).toBe(true);
});
