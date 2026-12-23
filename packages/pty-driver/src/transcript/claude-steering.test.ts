import { afterEach, expect, it, vi } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

async function harness(restoreFrom?: unknown[]) {
  directory = mkdtempSync(join(tmpdir(), 'dd-claude-steering-'));
  const path = join(directory, 'session.jsonl');
  writeFileSync(path, (restoreFrom ?? []).map(line).join(''));
  source = new ClaudeTranscriptTailer({ cwd: directory, transcriptPath: path });
  const events: NormalizedDriverEvent[] = []; source.onEvent(event => events.push(event));
  const continued = vi.fn(); source.onInputContinued(continued);
  const append = async (...entries: unknown[]) => { appendFileSync(path, entries.map(line).join('')); await source.flush(); };
  if (restoreFrom) source.restore({ path, offset: 0 });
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
it('follows a message the user queued in the terminal, live and from a recovery cursor', async () => {
  const records = [queue('enqueue', 'typed by hand'), answer('first', 'input', 'first answer'), queue('dequeue'),
    user('second', 'typed by hand', { parentUuid: 'first', promptSource: 'queued' }), answer('second-answer', 'second', 'second answer'), duration('end', 'second-answer')];
  const live = await harness(); await live.append(...records);
  expect(live.texts()).toEqual(['first answer', 'second answer']); expect(source.hasTurnTerminal()).toBe(true);
  source.stop(); rmSync(directory, { recursive: true, force: true });
  await harness([user('input', 'original'), ...records]);
  expect(source.hasRecoveredInput()).toBe(true); expect(source.hasTurnTerminal()).toBe(true);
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
