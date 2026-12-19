import { afterEach, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultDriverProviders } from '../apps/server/src/driver-providers.js';
import { createCliAdapter } from '@dutydeck/cli-adapters';
import { DutydeckRuntime } from '@dutydeck/runtime';
import type { SessionBackend } from '@dutydeck/session-backends';
import { agentConfigSchema } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';
import { PtyCliDriver } from '../packages/pty-driver/src/driver.js';

const frames = JSON.parse(readFileSync(new URL('../packages/cli-adapters/src/fixtures/codex-startup/0.177.3-composer.json', import.meta.url), 'utf8')) as Record<'clean' | 'draft' | 'menu', string>;
const nativeSession = '11111111-1111-4111-8111-111111111111';
const activePane = [false, undefined]; // No scrollback or cursor callback for Codex.
const turn = 'turn-fixture';
const jsonl = (entry: unknown) => JSON.stringify(entry) + '\n';
const nativeEvent = (type: string, data = {}) => ({
  timestamp: new Date().toISOString(), type: 'event_msg', payload: { type, turn_id: turn, ...data },
});
const releases: Array<() => Promise<void>> = [];
afterEach(async () => { for (const release of releases.splice(0).reverse()) await release(); });

async function fixture(afterPaste?: string, capturePane = true) {
  const cwd = mkdtempSync(join(tmpdir(), 'dd-codex-input-'));
  releases.push(async () => rmSync(cwd, { force: true, recursive: true }));
  const dir = join(cwd, 'sessions', '2026', '12', '16');
  mkdirSync(dir, { recursive: true });
  const rollout = join(dir, `rollout-2026-12-16T00-00-00-${nativeSession}.jsonl`);
  writeFileSync(rollout, jsonl({ type: 'session_meta', payload: { id: nativeSession, cwd, source: 'cli' } }));
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  let screen = frames.clean;
  let output!: (data: string) => void;
  const paint = (value: string) => {
    screen = value;
    output('\x1b[2J\x1b[H' + screen.replaceAll('\n', '\r\n'));
  };
  const capture = vi.fn((_includeScrollback?: boolean) => screen);
  const kill = vi.fn();
  const paste = vi.fn((prompt: string) => {
    const chars = [...prompt].length;
    const display = chars > 1000 ? `[Pasted Content ${chars} chars]` : prompt.replaceAll('\n', '\n  ');
    paint(afterPaste ?? frames.clean.replace('Ask Codex to do anything', () => display));
    return true;
  });
  const write = vi.fn();
  const keys = vi.fn((..._keys: string[]) => { paint(frames.clean); return true; });
  const backend: SessionBackend = {
    kind: 'pty', spawn() {}, write, pasteText: paste, sendSpecialKeys: keys, resize() {}, kill, interrupt() {},
    ...(capturePane ? { captureCurrentScreen: capture } : {}),
    onData(callback) { output = callback; paint(frames.clean); }, onExit() {},
  };
  const runtime = new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(), cleanupIntervalMs: 0, driverIdleTimeoutMs: 0,
    probe: () => ({ protocol: 'pty-cli', available: true, pause: false, resume: true }),
    driverFactory: (agent, _protocol, onEvent, onExit, sessionId) => new PtyCliDriver({
      agent, adapter: createCliAdapter('codex'), backend, sessionId, onEvent, onExit,
      timings: { quiescenceMs: 100, spinnerGuardMs: 100 },
    }),
  });
  releases.push(async () => { await runtime.shutdown(); repos.close(); });
  await runtime.initialize([agentConfigSchema.parse({
    id: 'codex', name: 'fixture', command: 'unused-fixture', protocol: 'pty-cli', cwd,
    env: { CODEX_HOME: cwd }, permissionMode: 'ask', timeout: 20, capabilities: { pause: false, resume: true },
  })]);
  const session = await runtime.start({ agentId: 'codex', cwd });
  return { runtime, repos, session, rollout, capture, paste, write, keys, kill, paint };
}

it('requires a native receipt and reads the active pane again for a later send', async () => {
  const h = await fixture();
  const task = await h.runtime.dispatch(h.session.id, 'large multiline example 123456789\n'.repeat(100));
  await vi.waitFor(() => expect(h.keys.mock.calls).toEqual([['Enter']]), { timeout: 6000 });
  expect(h.capture.mock.calls).toEqual([activePane, activePane, activePane]);
  expect(h.paste).toHaveBeenCalledOnce();
  expect(h.write).not.toHaveBeenCalled();
  expect(h.repos.execution.getTaskExecution(task.id)?.currentAttempt?.submissionState).toBe('intent_recorded');
  expect((await h.runtime.getEvents(h.session.id)).filter(event => event.type === 'completed')).toHaveLength(0);
  const typed = h.paste.mock.calls[0]![0];
  appendFileSync(h.rollout, jsonl(nativeEvent('task_started')) + jsonl(nativeEvent('user_message', { message: typed })));
  await vi.waitFor(async () => expect(await h.runtime.getEvents(h.session.id)).toContainEqual(expect.objectContaining({
    type: 'status', data: expect.objectContaining({ state: 'input_receipt', phase: 'confirmed' }),
  })), { timeout: 4000 });
  expect(h.repos.execution.getTaskExecution(task.id)?.task.status).toBe('running');
  appendFileSync(h.rollout, jsonl(nativeEvent('task_complete', { last_agent_message: 'verified result' })));
  h.paint(`verified result\n${frames.clean}`);
  await vi.waitFor(() => expect(h.repos.execution.getTaskExecution(task.id)?.task.status).toBe('completed'), { timeout: 6000 });
  expect((await h.runtime.getEvents(h.session.id)).filter(event => event.type === 'completed')).toHaveLength(1);

  h.paint(frames.draft);
  const next = await h.runtime.send(h.session.id, 'leave the existing draft alone');
  const rejected = h.repos.execution.getTaskExecution(next.id)!.currentAttempt!;
  expect(rejected).toMatchObject({
    state: 'settled', outcome: 'failed', submissionState: 'intent_recorded',
    settlement: { kind: 'not_submitted', submissionId: rejected.submission!.submissionId },
  });
  expect(h.capture.mock.calls).toEqual([activePane, activePane, activePane, activePane]);
  expect(h.paste).toHaveBeenCalledOnce();
  expect(h.keys.mock.calls).toEqual([['Enter']]);
  expect(h.kill).not.toHaveBeenCalled();
}, 15_000);

it.each(['paste', 'Enter'])('leaves the Codex attempt unconfirmed when the backend rejects %s', async operation => {
  const h = await fixture();
  if (operation === 'paste') h.paste.mockReturnValueOnce(false);
  else h.keys.mockReturnValueOnce(false);
  const task = await h.runtime.send(h.session.id, 'exercise backend rejection');
  expect(task.status).toBe('reconcile_required');
  expect(h.paste.mock.calls).toEqual([[expect.stringContaining('exercise backend rejection')]]);
  expect(h.capture.mock.calls).toEqual(operation === 'paste' ? [activePane, activePane] : [activePane, activePane, activePane]);
  expect(h.keys.mock.calls).toEqual(operation === 'paste' ? [] : [['Enter']]);
  expect(h.write).not.toHaveBeenCalled();
  expect(h.kill).not.toHaveBeenCalled();
  const attempt = h.repos.execution.getTaskExecution(task.id)?.currentAttempt;
  expect(attempt).toMatchObject({
    state: 'reconcile_required', submissionState: 'intent_recorded', reconcileReason: { code: 'DRIVER_INPUT_UNCONFIRMED' },
  });
  expect(attempt?.receipt).toBeUndefined();
  expect(await h.runtime.getEvents(h.session.id)).not.toContainEqual(expect.objectContaining({ type: 'completed' }));
});

it.each([true, false])('keeps a pasted turn awaiting reconciliation when a picker arrives (pane capture: %s)', async capturePane => {
  const h = await fixture(frames.menu, capturePane);
  const task = await h.runtime.dispatch(h.session.id, 'clipboard input');
  const queued = await h.runtime.dispatch(h.session.id, 'next input');
  await vi.waitFor(() => expect(h.repos.execution.getTaskExecution(task.id)?.task.status).toBe('reconcile_required'), { timeout: 6000 });
  expect(h.repos.execution.getTaskExecution(task.id)?.currentAttempt).toMatchObject({
    submissionState: 'intent_recorded', reconcileReason: { code: 'DRIVER_INPUT_UNCONFIRMED' },
  });
  expect(h.repos.execution.getTaskExecution(queued.id)?.task.status).toBe('queued');
  expect(h.capture.mock.calls).toEqual(capturePane ? [activePane, activePane, activePane] : []);
  expect(h.paste).toHaveBeenCalledOnce();
  expect(h.keys).not.toHaveBeenCalled();
  expect(h.write).not.toHaveBeenCalled();
  expect(h.kill).not.toHaveBeenCalled();
  expect(await h.runtime.getEvents(h.session.id)).toContainEqual(expect.objectContaining({
    type: 'status', data: expect.objectContaining({ state: 'input_receipt', phase: 'unknown' }),
  }));
}, 10_000);
