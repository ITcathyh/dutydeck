import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCliAdapter, pinnedSessionUuid } from '@dutydeck/cli-adapters';
import { TmuxBackend } from '@dutydeck/session-backends';
import { DriverDetachedError, type AgentConfig, type NormalizedDriverEvent } from '@dutydeck/shared';
import { PtyCliDriver } from './driver.js';

// Claude 2.1.357 record shapes with made-up text; the tmux session is a stand-in that outlives the first daemon.
const releases: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const release of releases.splice(0).reverse()) await release(); vi.restoreAllMocks(); });
const border = '─'.repeat(100);
const screen = ['● done', '', border, '❯\u00a0', border, '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\r\n');
const osc = (state: string) => `\x1b]7501;state=${state}:app=claude-code\x07`;
const user = (uuid: string, text: string, parentUuid?: string, extra = {}) => ({ type: 'user', uuid, ...(parentUuid ? { parentUuid } : {}), message: { role: 'user', content: text }, ...extra });
const answer = (uuid: string, parentUuid: string, text: string) => ({ type: 'assistant', uuid, parentUuid, message: { id: `msg-${uuid}`, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
const duration = (uuid: string, parentUuid: string) => ({ type: 'system', subtype: 'turn_duration', uuid, parentUuid });
const queue = (operation: string, content?: string) => ({ type: 'queue-operation', operation, ...(content ? { content } : {}) });
const sha = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);

/** 原轮执行中插入一条消息后，服务在有结论之前退出；返回接管同一终端的新驱动。 */
async function restartWhileSteering() {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  const cwd = mkdtempSync(join(tmpdir(), 'dd-steer-recovery-')); releases.push(() => rmSync(cwd, { recursive: true, force: true }));
  const sessionId = 'ses_steer-recovery', ownerId = `dutydeck:${sessionId}`;
  const project = join(cwd, 'projects', realpathSync(cwd).replace(/[^A-Za-z0-9-]/g, '-')); mkdirSync(project, { recursive: true });
  const path = join(project, `${pinnedSessionUuid(sessionId)}.jsonl`); writeFileSync(path, '');
  const append = (...entries: object[]) => appendFileSync(path, entries.map(entry => JSON.stringify({ timestamp: new Date().toISOString(), ...entry }) + '\n').join(''));
  const metadata = new Map([['first_prompt_sent', 'true']]);
  let output = (_data: string) => {};
  vi.spyOn(TmuxBackend, 'probeSession').mockResolvedValue('exists');
  vi.spyOn(TmuxBackend, 'sessionOwner').mockResolvedValue(ownerId);
  vi.spyOn(TmuxBackend.prototype, 'attach').mockImplementation(async function (this: TmuxBackend) { this.initialScreen = { data: screen, cols: 120, rows: 30 }; });
  vi.spyOn(TmuxBackend.prototype, 'captureCurrentScreen').mockResolvedValue(screen);
  vi.spyOn(TmuxBackend.prototype, 'getDutydeckMetadata').mockImplementation(async key => metadata.get(key));
  vi.spyOn(TmuxBackend.prototype, 'setDutydeckMetadata').mockImplementation(async (key, value) => { metadata.set(key, value); });
  vi.spyOn(TmuxBackend.prototype, 'getPid').mockResolvedValue(null);
  vi.spyOn(TmuxBackend.prototype, 'onData').mockImplementation(callback => { output = callback; });
  vi.spyOn(TmuxBackend.prototype, 'onExit').mockImplementation(() => {});
  vi.spyOn(TmuxBackend.prototype, 'detach').mockResolvedValue();
  const agent: AgentConfig = { id: 'claude-code', name: 'fixture', command: 'unused', args: [], cwd, env: { CLAUDE_CONFIG_DIR: cwd }, permissionMode: 'full-trust', protocol: 'pty-cli', timeout: 60,
    capabilities: { pause: false, resume: true }, builtin: false };
  const make = (events: NormalizedDriverEvent[], submit?: (text: string) => void) => {
    const driver = new PtyCliDriver({ agent, adapter: { ...createCliAdapter('claude-code'), prepareInput: undefined, prepareLaunch: undefined, ...(submit ? { writeInput: async (_: unknown, text: string) => submit(text) } : {}) },
      sessionId, backend: new TmuxBackend('steer-recovery', { ownerId }), onEvent: event => events.push(event), onExit() {}, timings: { quiescenceMs: 100, spinnerGuardMs: 100, terminalDrainMs: 200 } });
    releases.push(async () => { await driver.prepareForDaemonShutdown(); await driver.stop(); });
    return driver;
  };
  let submitted = 0;
  const original = make([], text => { if (!submitted++) append(user('input', text)); });
  await original.start(); output(osc('idle'));
  const checkpoint = (await original.checkpoint())!;
  const sending = original.send('original').catch(error => error);
  await vi.waitFor(() => expect(metadata.get('turn_id')).toBe(checkpoint.turnId), { timeout: 10_000, interval: 25 });
  output(osc('working')); await new Promise(resolve => setTimeout(resolve, 50));
  const steering = original.steer!('extra rule').catch(error => error);
  await vi.waitFor(() => expect(submitted).toBe(2), { timeout: 5_000, interval: 25 });
  await original.prepareForDaemonShutdown(); await original.stop();
  expect(await sending).toBeInstanceOf(DriverDetachedError); expect(await steering).toBeInstanceOf(Error);
  const events: NormalizedDriverEvent[] = [];
  const recover = async () => {
    const restored = make(events), attached = vi.fn(async () => {});
    const state: { settled?: true; error?: Error & { code?: string } } = {};
    void restored.recover(checkpoint, attached).then(() => { state.settled = true; }, error => { state.error = error; });
    await vi.waitFor(() => expect(attached).toHaveBeenCalledOnce(), { timeout: 10_000, interval: 25 });
    output(osc('done'));
    return state;
  };
  return { append, metadata, events, recover, texts: () => events.filter(event => event.type === 'text').map(event => event.data.text) };
}

it.each([['queued it first', true], ['took it straight from an idle composer', false]])('returns the follow-up answer after a restart when Claude %s', async (_, queued) => {
  const h = await restartWhileSteering();
  h.append(...(queued ? [queue('enqueue', 'extra rule')] : []), answer('first', 'input', 'first answer'), duration('first-end', 'first'), ...(queued ? [queue('dequeue')] : []),
    user('second', 'extra rule', 'first-end', { promptSource: queued ? 'queued' : 'typed' }), answer('second-answer', 'second', 'second answer'), duration('end', 'second-answer'));
  const state = await h.recover();
  await vi.waitFor(() => expect(state.settled).toBe(true), { timeout: 8_000, interval: 50 });
  expect(h.texts()).toEqual(['first answer', 'second answer']); expect(h.events.filter(event => event.type === 'completed')).toHaveLength(1);
}, 30_000);
it('settles as unknown after a restart when it cannot tell whether the next input is the steered message', async () => {
  const h = await restartWhileSteering();
  h.append(answer('first', 'input', 'first answer'), duration('first-end', 'first'), user('second', 'rewritten by a hook', 'first-end'), answer('second-answer', 'second', 'second answer'), duration('end', 'second-answer'));
  const state = await h.recover();
  await vi.waitFor(() => expect(state.error).toMatchObject({ name: 'DriverRecoveryError', code: 'DRIVER_INPUT_UNCONFIRMED' }), { timeout: 8_000, interval: 50 });
  expect(h.events.filter(event => event.type === 'completed')).toEqual([]);
}, 30_000);
it('says after a restart that a queued message was never run', async () => {
  const h = await restartWhileSteering();
  h.append(queue('enqueue', 'extra rule'), queue('remove', 'extra rule'), answer('first', 'input', 'first answer'), duration('first-end', 'first'));
  const state = await h.recover();
  await vi.waitFor(() => expect(state.settled).toBe(true), { timeout: 8_000, interval: 50 });
  expect(h.events.filter(event => event.data?.state === 'steering_unused').map(event => event.data.sha256)).toEqual([sha('extra rule')]);
}, 30_000);
