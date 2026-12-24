import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ClaudeSettings } from './claude-settings.js';
import { promptContextHooks, promptContextKey, promptContextTtlMs } from './prompt-context.js';

let sessionId: string, settings: ClaudeSettings, commands: { ready: string; submit: string[] }, directory: string;
const launchArgs = (submit = commands.submit, onFailure: string | null = 'block') => ['--settings', JSON.stringify({ hooks: {
  SessionStart: [{ hooks: [{ type: 'command', command: commands.ready }] }],
  UserPromptSubmit: [{ hooks: submit.map(command => ({ type: 'command', command, ...(onFailure ? { onFailure } : {}) })) }],
} })];
const run = (command: string, prompt = '') => spawnSync('sh', ['-c', command], { input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt }), encoding: 'utf8' });
/** Every hook's answer to one submitted prompt, the way Claude runs them. */
const submit = (prompt: string) => commands.submit.map(command => run(command, prompt));
const attached = (prompt: string) => submit(prompt).flatMap(result => result.stdout ? [JSON.parse(result.stdout).hookSpecificOutput.additionalContext as string] : []);

beforeEach(() => {
  sessionId = `ses_${randomUUID()}`;
  settings = new ClaudeSettings(sessionId);
  commands = settings.promptContextCommands();
  directory = dirname(/'([^']+prompt-context\.mjs)'/.exec(commands.submit[0]!)![1]!);
});
afterEach(() => { settings.cleanup(); rmSync(directory, { recursive: true, force: true }); });

it('hands every part to the matching prompt exactly once and keeps the files private', () => {
  const staged = settings.stagePromptContext('[用户请求]\n查一下', ['第一段 <<<UNTRUSTED_DATA id=a>>>', '第二段'])!;
  const files = readdirSync(directory).filter(file => file.endsWith('.json'));
  expect(files).toHaveLength(2);
  for (const file of files) expect(statSync(join(directory, file)).mode & 0o777).toBe(0o600);
  expect(staged.intact()).toBe(true);
  // Claude trims the prompt it hands to hooks.
  expect(attached('[用户请求]\n查一下 ')).toEqual(['第一段 <<<UNTRUSTED_DATA id=a>>>', '第二段']);
  expect(staged.intact()).toBe(false);
  expect(attached('[用户请求]\n查一下')).toEqual([]);
});

it.each([
  ['a message typed by hand', '查一下'],
  ['a turn Claude started itself', '<task-notification>\n<task-id>a1</task-id>\n</task-notification>'],
  ['an edited draft', '[用户请求]\n查一下吧'],
])('gives nothing to %s and lets it through', (_name, prompt) => {
  const staged = settings.stagePromptContext('[用户请求]\n查一下', ['材料'])!;
  for (const result of submit(prompt)) expect(result).toMatchObject({ status: 0, stdout: '' });
  expect(staged.intact()).toBe(true);
});

it('does not reach another session with the same prompt', () => {
  settings.stagePromptContext('[用户请求]\n继续', ['材料']);
  const other = new ClaudeSettings(`ses_${randomUUID()}`);
  try { for (const command of other.promptContextCommands().submit) expect(run(command, '[用户请求]\n继续').stdout).toBe(''); }
  finally { other.cleanup(); }
});

it('matches a prompt Claude wrapped as pasted content', () => {
  settings.stagePromptContext('[用户请求]\n查一下', ['材料']);
  expect(attached('\n\n<pasted_content id="p1">\n[用户请求]\n查一下\n</pasted_content id="p1">\n')).toEqual(['材料']);
});

it('fails instead of passing the prompt when the material expired, is unreadable or the script is gone', () => {
  settings.stagePromptContext('过期', ['材料'], -1);
  const expired = run(commands.submit[0]!, '过期');
  expect(expired.status).toBe(1);
  expect(expired.stderr).toContain('已过期');
  expect(expired.stdout).toBe('');

  settings.stagePromptContext('损坏', ['材料']);
  for (const file of readdirSync(directory)) if (/^prompt-context-[0-9a-f]{64}/.test(file)) writeFileSync(join(directory, file), '{');
  expect(run(commands.submit[0]!, '损坏').status).toBe(1);

  rmSync(join(directory, 'prompt-context.mjs'));
  expect(run(commands.submit[0]!, '损坏').status).not.toBe(0);
});

it('releases only its own files, and skips the script entirely when nothing is staged', () => {
  const first = settings.stagePromptContext('第一条', ['a', 'b'])!, second = settings.stagePromptContext('第二条', ['c'])!;
  expect(settings.stagePromptContext('第一条', ['重复'])).toBeUndefined();
  first.release();
  expect(attached('第一条')).toEqual([]);
  expect(attached('第二条')).toEqual(['c']);
  second.release();
  // A missing script would fail; without staged material the shell exits first, so prompts typed by hand never depend on it.
  rmSync(join(directory, 'prompt-context.mjs'));
  for (const result of submit('随便')) expect(result.status).toBe(0);
});

it('never mixes parts an earlier service left behind into the same prompt sent again', () => {
  settings.stagePromptContext('继续', ['旧的第一段', '旧的第二段', '旧的第三段']);
  const restarted = new ClaudeSettings(sessionId);
  const staged = restarted.stagePromptContext('继续', ['新的一段'])!;
  expect(staged.intact()).toBe(true);
  expect(attached('继续')).toEqual(['新的一段']);
});

it('keeps material left for a draft readable while a restarted service sends other messages', () => {
  settings.stagePromptContext('留下的草稿', ['a', 'b']);
  const restarted = new ClaudeSettings(sessionId);
  restarted.stagePromptContext('下一条', ['c'])!.release();
  expect(attached('留下的草稿')).toEqual(['a', 'b']);
});

it('replaces abandoned material when the same prompt is sent again', () => {
  const first = settings.stagePromptContext('继续', ['旧一', '旧二'])!;
  first.abandon();
  const second = settings.stagePromptContext('继续', ['新一'])!;
  first.release();
  expect(second.intact()).toBe(true);
  expect(attached('继续')).toEqual(['新一']);
});

it('notices material that appeared next to its own before the message is submitted', () => {
  const staged = settings.stagePromptContext('继续', ['一'])!;
  const own = readdirSync(directory).find(name => /^prompt-context-[0-9a-f]{64}-1\.json$/.test(name))!;
  writeFileSync(join(directory, own.replace('-1.json', '-2.json')), JSON.stringify({ expiresAt: Date.now() + 60_000, text: '别的' }));
  expect(staged.intact()).toBe(false);
});

it('remembers across a restart which material went out with a submitted message', () => {
  const staged = settings.stagePromptContext('继续', ['一', '二'])!;
  expect(settings.submittedPromptContext()).toBeUndefined();
  staged.submitted('turn-1');
  const record = new ClaudeSettings(sessionId).submittedPromptContext()!;
  expect(record).toMatchObject({ turnId: 'turn-1', key: promptContextKey('继续') });
  expect(record.parts).toHaveLength(2);
  expect(JSON.stringify(record)).not.toMatch(/一|二|继续/);
  staged.release();
  expect(new ClaudeSettings(sessionId).submittedPromptContext()).toBeUndefined();
});

it('drops everything meant for the previous process once a new one was launched', () => {
  settings.stagePromptContext('没送出的', ['材料'])!.submitted('turn-1');
  settings.recordLaunch(launchArgs(), directory, true);
  expect(settings.submittedPromptContext()).toBeUndefined();
  expect(readdirSync(directory).filter(name => /^prompt-context-(?:[0-9a-f]{64}-)?\d/.test(name))).toEqual([]);
});

it('does not take material away from a replacement process when an old one is cleaned up late', () => {
  settings.recordLaunch(launchArgs(), directory, true);
  settings.stagePromptContext('继续', ['旧'])!.abandon();
  const replacement = new ClaudeSettings(sessionId);
  commands = replacement.promptContextCommands();
  replacement.recordLaunch(launchArgs(), directory, true);
  const staged = replacement.stagePromptContext('继续', ['新'])!;
  settings.cleanup();
  expect(staged.intact()).toBe(true);
  expect(attached('继续')).toEqual(['新']);
  replacement.cleanup();
});

it('refuses more parts than there are hooks', () => {
  expect(settings.stagePromptContext('太多', Array.from({ length: promptContextHooks + 1 }, () => 'x'))).toBeUndefined();
  expect(readdirSync(directory).filter(file => file.endsWith('.json'))).toEqual([]);
});

it('is ready only for a process launched with every blocking hook that has run SessionStart', () => {
  expect(settings.promptContextState()).toBe('unwired');
  settings.recordLaunch(launchArgs(commands.submit, null), directory, true);
  expect(settings.promptContextState()).toBe('unwired');
  settings.recordLaunch(launchArgs(commands.submit.slice(1)), directory, true);
  expect(settings.promptContextState()).toBe('unwired');
  settings.recordLaunch(launchArgs(), directory, true);
  expect(settings.promptContextState()).toBe('wired');
  expect(run(commands.ready).status).toBe(0);
  expect(settings.promptContextState()).toBe('ready');
  // A restarted service adopts the live process; a process launched by an older version has no such record.
  expect(new ClaudeSettings(sessionId).promptContextState()).toBe('ready');
  const record = join(directory, 'launch-guard.json');
  const { promptContext, ...older } = JSON.parse(readFileSync(record, 'utf8'));
  expect(promptContext).toMatch(/^prompt-context-v1-/);
  writeFileSync(record, JSON.stringify(older));
  expect(new ClaudeSettings(sessionId).promptContextState()).toBe('unwired');
});

it('drops material a stopped service left behind once it expired', () => {
  settings.stagePromptContext('留下的草稿', ['材料']);
  const file = join(directory, readdirSync(directory).find(name => /^prompt-context-[0-9a-f]{64}/.test(name))!);
  new ClaudeSettings(sessionId);
  expect(existsSync(file)).toBe(true);
  const old = (Date.now() - promptContextTtlMs - 1_000) / 1_000;
  utimesSync(file, old, old);
  new ClaudeSettings(sessionId);
  expect(existsSync(file)).toBe(false);
  expect(existsSync(join(directory, 'prompt-context-1'))).toBe(false);
});

it('removes the script, the ready mark and undelivered material when the session is cleaned up', () => {
  settings.stagePromptContext('没送出的', ['材料']);
  run(commands.ready);
  settings.cleanup();
  expect(existsSync(directory)).toBe(false);
});
