import { afterEach, beforeEach, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NormalizedDriverEvent } from '@dutydeck/shared';
import { ClaudeTranscriptTailer } from './claude.js';

let root: string, file: string, tailer: ClaudeTranscriptTailer;
const events: NormalizedDriverEvent[] = [];
const append = async (...entries: unknown[]) => { appendFileSync(file, entries.map(entry => `${JSON.stringify(entry)}\n`).join('')); await tailer.flush(); };
const user = (uuid: string, parentUuid: string | null, text: string) => ({ type: 'user', uuid, parentUuid, timestamp: new Date().toISOString(), message: { role: 'user', content: text } });
const placeholder = (uuid: string, parentUuid: string) => ({ type: 'assistant', uuid, parentUuid, isApiErrorMessage: false,
  message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: 'No response requested.' }] } });
const syntheticToolUse = (uuid: string, parentUuid: string) => ({ type: 'assistant', uuid, parentUuid, isApiErrorMessage: false,
  message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'tool_use', id: `${uuid}-tool`, name: 'Bash', input: { command: 'true' } }] } });
const answer = (uuid: string, parentUuid: string, text: string) => ({ type: 'assistant', uuid, parentUuid, message: { id: uuid, role: 'assistant', model: 'fixture', stop_reason: 'end_turn', content: [{ type: 'text', text }] } });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'claude-placeholder-')); file = join(root, 'session.jsonl'); events.length = 0;
  // 上一轮在工具执行中被用户打断。
  writeFileSync(file, `${JSON.stringify(user('interrupted', null, '[Request interrupted by user for tool use]'))}\n`);
  tailer = new ClaudeTranscriptTailer({ cwd: root, transcriptPath: file, pollIntervalMs: 60_000 });
  tailer.onEvent(event => events.push(event)); tailer.start();
});
afterEach(() => { tailer.stop(); rmSync(root, { recursive: true, force: true }); });

it('ignores the placeholder Claude writes for an interrupted turn before the new input is recorded', async () => {
  const receipt = tailer.waitForInput('next question', new AbortController().signal);
  await append(placeholder('leftover', 'interrupted'));
  expect(events.filter(event => event.type === 'error')).toEqual([]);
  await append(user('input', 'leftover', 'next question')); await receipt;
  await append(answer('reply', 'input', 'full answer'));
  expect(events.filter(event => event.type === 'error')).toEqual([]);
  expect(events.filter(event => event.type === 'text').map(event => event.data.text)).toEqual(['full answer']);
  expect(tailer.hasTurnTerminal()).toBe(true);
});

it('still reports a placeholder written in reply to the current input', async () => {
  const receipt = tailer.waitForInput('next question', new AbortController().signal);
  await append(user('input', 'interrupted', 'next question')); await receipt;
  await append(placeholder('no-reply', 'input'));
  expect(events.filter(event => event.type === 'error').map(event => event.data.code)).toEqual(['provider_no_model_reply']);
});

it('keeps a synthetic assistant tool call as normal activity instead of a no-reply failure or terminal', async () => {
  const receipt = tailer.waitForInput('run a command', new AbortController().signal);
  await append(user('input', 'interrupted', 'run a command')); await receipt;
  await append(syntheticToolUse('tool-call', 'input'));
  expect(events.filter(event => event.type === 'error')).toEqual([]);
  expect(events.filter(event => event.type === 'tool_call').map(event => event.data.name)).toEqual(['Bash']);
  expect(tailer.hasTurnTerminal()).toBe(false);
});
