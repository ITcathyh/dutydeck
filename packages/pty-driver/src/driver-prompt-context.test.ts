import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCliAdapter, pinnedSessionUuid, type PtyLike } from '@dutydeck/cli-adapters';
import { DriverDetachedError, DriverRecoveryError, PromptNotWrittenError, type NormalizedDriverEvent, type PromptSegment } from '@dutydeck/shared';
import type { SessionBackend } from '@dutydeck/session-backends';
import { PtyCliDriver } from './driver.js';
import { promptContextHeading } from './prompt-context.js';
import { buildSessionMarker } from './session-id/index.js';

/**
 * A stand-in for Claude at the submission boundary: the real driver, settings files, hook scripts and transcript reader run;
 * only the terminal is replaced. On the final Enter it runs the hooks it was launched with and records what Claude records.
 */
const credential = '[Dutydeck 命令] 本轮凭证 turn-secret';
const quoted = '<<<UNTRUSTED_DATA id=ab source=group>>>\n群里的话\n<<</UNTRUSTED_DATA id=ab>>>';
const segments = (request = '查一下'): PromptSegment[] => [{ text: credential }, { text: `\n\n${quoted}`, role: 'data' }, { text: '\n\n[用户请求]\n' }, { text: request, role: 'request' }];
const text = (parts: PromptSegment[]) => parts.map(part => part.text).join('');

let directory: string, transcript: string, sessionId: string, settingsDirectory: string | undefined;
let args: string[], typed: string[], submitted: Array<{ prompt: string; context: string[] }>, keys: string[], interrupts: number;
let events: NormalizedDriverEvent[], logs: Array<[Record<string, any>, string]>;
let drivers: PtyCliDriver[];
/** Terminal state that outlives a driver, and the Enter Claude has received but not handled yet. */
let metadata: Map<string, string>, alive: boolean, claudeHandlesEnter: (() => void) | undefined, claudeExits: ((code: number) => void) | undefined;
/** Faults a test injects. */
let fault: { holdHooks?: boolean; foreignMaterial?: boolean; beforeEnter?: () => void; hooksDisabled?: boolean; dropContext?: boolean; foreignBlock?: boolean; failWrites?: number; failAfterEnter?: boolean; discards?: boolean; inputDuringDiscard?: boolean };

const record = (entry: Record<string, unknown>) => appendFileSync(transcript, `${JSON.stringify({ uuid: randomUUID(), sessionId: pinnedSessionUuid(sessionId), timestamp: new Date().toISOString(), ...entry })}\n`);
const userRecord = (content: string) => record({ type: 'user', message: { role: 'user', content } });
const settings = () => { const value = args[args.indexOf('--settings') + 1]!; return JSON.parse(value.startsWith('{') ? value : readFileSync(value, 'utf8')); };
const hooks = (event: string): string[] => {
  return (settings().hooks[event] ?? []).flatMap((group: { hooks: Array<{ command: string }> }) => group.hooks.map(hook => hook.command));
};

function pressEnter(prompt: string) {
  const context: string[] = [];
  const blocked = (reason: string) => record({ type: 'system', subtype: 'informational', preventContinuation: true, content: `UserPromptSubmit operation blocked by hook:\n${reason}` });
  if (fault.foreignBlock) return blocked('[company-policy.sh]: 不允许');
  if (!fault.hooksDisabled) for (const command of hooks('UserPromptSubmit')) {
    const result = spawnSync('sh', ['-c', command], { input: JSON.stringify({ prompt: prompt.trim() }), encoding: 'utf8' });
    if (result.status !== 0) return blocked(`[${command}]: failed; blocking because onFailure is "block"`);
    if (result.stdout) context.push(JSON.parse(result.stdout).hookSpecificOutput.additionalContext);
  }
  submitted.push({ prompt, context: fault.dropContext ? [] : context });
  if (fault.foreignMaterial) context.push(`${promptContextHeading}0，第 2/2 部分。\n别的消息的材料`);
  userRecord(prompt.trim());
  if (!fault.dropContext) for (const content of context) record({ type: 'attachment', attachment: { type: 'hook_additional_context', hookEvent: 'UserPromptSubmit', content: [content] } });
  record({ type: 'assistant', message: { role: 'assistant', id: randomUUID(), content: [{ type: 'text', text: '好' }] } });
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dd-driver-prompt-context-'));
  sessionId = `ses_${randomUUID()}`;
  const project = join(directory, 'projects', realpathSync(directory).replace(/[^A-Za-z0-9-]/g, '-'));
  mkdirSync(project, { recursive: true });
  transcript = join(project, `${pinnedSessionUuid(sessionId)}.jsonl`);
  writeFileSync(transcript, '');
  writeFileSync(join(directory, 'claude'), `#!${process.execPath}\nprocess.stdout.write('2.1.357 (Claude Code)\\n');\n`, { mode: 0o755 });
  args = []; typed = []; submitted = []; keys = []; interrupts = 0; events = []; logs = []; drivers = []; fault = {}; settingsDirectory = undefined;
  metadata = new Map(); alive = false; claudeHandlesEnter = undefined; claudeExits = undefined;
});
afterEach(async () => {
  for (const driver of drivers) await driver.stop();
  if (settingsDirectory) rmSync(settingsDirectory, { recursive: true, force: true });
  rmSync(directory, { recursive: true, force: true });
});

/** An owned terminal that keeps running when its driver goes away. */
function persistentBackend(): SessionBackend {
  const backend: any = { kind: 'tmux', ownerId: `dutydeck:${sessionId}`, spawn(_command: string, value: string[]) { args = value; alive = true; },
    write() {}, resize() {}, kill() { alive = false; }, onData() {}, onExit(exit: (code: number) => void) { claudeExits = exit; }, interrupt() { interrupts++; }, sendSpecialKeys(...value: string[]) { keys.push(...value); return true; },
    canAttach: async () => alive, attachmentTarget: () => backend, replacement: () => persistentBackend(), recoveryOwnerError: async () => undefined,
    exitedAfterDisconnect: async () => !alive, stopAttached: async () => { alive = false; }, attachedExitVerified: async () => !alive,
    getMetadata: async (key: string) => metadata.get(key), setMetadata: async (key: string, value: string) => { metadata.set(key, value); },
    reattach: async () => {}, detach: async () => {}, cancelPending: async () => {} };
  backend.persistent = backend;
  return backend;
}

async function start(options: { hooks?: boolean; ready?: boolean; persistent?: boolean } = {}) {
  const driver = create(options);
  // A fresh launch must not find its own pinned conversation already on disk.
  if (options.persistent) rmSync(transcript);
  await driver.start();
  if (options.persistent) writeFileSync(transcript, '');
  settingsDirectory = /'([^']+)\/prompt-context\.mjs'/.exec(hooks('UserPromptSubmit').join(' '))?.[1];
  if (options.ready !== false && options.hooks !== false) for (const command of hooks('SessionStart')) spawnSync('sh', ['-c', command]);
  return driver;
}

function create(options: { hooks?: boolean; persistent?: boolean } = {}) {
  const adapter = createCliAdapter('claude-code');
  const backend = options.persistent ? persistentBackend() : { kind: 'pty', spawn(_command: string, value: string[]) { args = value; }, write() {}, resize() {}, kill() {}, onData() {}, onExit() {}, interrupt() { interrupts++; },
    sendSpecialKeys(...value: string[]) { keys.push(...value); return true; } } as unknown as SessionBackend;
  const driver = new PtyCliDriver({
    agent: { id: 'claude-code', name: 'fixture', command: join(directory, 'claude'), args: [], protocol: 'pty-cli', cwd: directory,
      env: { CLAUDE_CONFIG_DIR: directory }, permissionMode: 'full-trust', timeout: 0, capabilities: { pause: false, resume: true }, builtin: false },
    adapter: { ...adapter, prepareInput: undefined, systemPromptArgs: undefined, ...(options.hooks === false ? { prepareLaunch: undefined } : {}),
      async writeInput(terminal: PtyLike, prompt: string) {
        typed.push(prompt);
        await terminal.write(prompt.slice(0, 8));
        if (fault.failWrites) { fault.failWrites--; throw new DriverRecoveryError('输入框对不上', 'DRIVER_INPUT_UNCONFIRMED'); }
        await terminal.write(prompt.slice(8));
        fault.beforeEnter?.();
        await terminal.submitInput!();
        if (fault.failAfterEnter) throw new DriverRecoveryError('按下后读不到屏幕', 'DRIVER_INPUT_UNCONFIRMED');
        if (fault.holdHooks) claudeHandlesEnter = () => { claudeHandlesEnter = undefined; pressEnter(prompt); };
        else pressEnter(prompt);
      },
      async discardDraft(terminal: PtyLike) {
        if (fault.discards === false) return false;
        await terminal.sendSpecialKeys?.('C-c');
        await terminal.write('');
        keys.push('C-c');
        if (fault.inputDuringDiscard) userRecord('有人在终端里提交了');
        return true;
      } },
    backend, sessionId, onEvent(event) { events.push(event); }, onExit() {},
    log: { warn(data, message) { logs.push([data as never, message!]); }, info(data, message) { logs.push([data, message]); } },
  });
  drivers.push(driver);
  return driver;
}

/** Runs one turn until Claude accepted it, or returns how it failed. */
async function turn(driver: PtyCliDriver, parts = segments()): Promise<Error | undefined> {
  const confirmed = events.filter(event => event.data?.state === 'input_receipt' && event.data.phase === 'confirmed').length;
  let failure: Error | undefined;
  void driver.send(text(parts), { segments: parts }).catch(error => { failure = error; });
  await vi.waitFor(() => {
    if (!failure) expect(events.filter(event => event.data?.state === 'input_receipt' && event.data.phase === 'confirmed').length).toBeGreaterThan(confirmed);
  }, { timeout: 15_000, interval: 20 });
  return failure;
}
const written = () => logs.filter(([, message]) => message === '终端提示词已写入').map(([data]) => data);
const pendingFiles = () => readdirSync(settingsDirectory!).filter(file => /^prompt-context-(?:[0-9a-f]{64}-)?\d+(?:\.json)?$/.test(file));
const body = (request = '查一下') => `${buildSessionMarker(sessionId)}\n[用户请求]\n${request}`;

it('types only the request and marker, and attaches the rest to that one message', async () => {
  const driver = await start();
  expect(await turn(driver)).toBeUndefined();
  expect(typed).toEqual([body()]);
  expect(submitted).toHaveLength(1);
  const [context] = submitted[0]!.context;
  for (const part of [credential, quoted, '<dutydeck_routing>']) expect(context).toContain(part);
  expect(pendingFiles()).toEqual([]);

  const [log] = written();
  expect(log).toMatchObject({ bytes: Buffer.byteLength(body()), contextBytes: Buffer.byteLength(context!), contextParts: 1, writes: 3 });
  expect(log!.waitMs + log!.checkMs + log!.writeMs).toBeLessThanOrEqual(log!.durationMs + 1);
  const assembly = events.find(event => event.data?.state === 'prompt_assembly' && event.data.stage === 'pty_input')!;
  expect(assembly.data).toMatchObject({ chars: body().length, hookContext: { parts: 1, chars: context!.length } });
  expect(JSON.stringify([logs, events.filter(event => event.type === 'status')])).not.toMatch(/turn-secret|群里的话|查一下/);
});

it('types everything, as before, on a process launched without the hooks', async () => {
  const driver = await start({ hooks: false });
  expect(await turn(driver)).toBeUndefined();
  expect(typed).toHaveLength(1);
  expect(typed[0]).toContain(credential);
  expect(typed[0]!.endsWith(`${quoted}\n\n[用户请求]\n查一下`)).toBe(true);
  expect(submitted[0]!.context).toEqual([]);
  expect(written()[0]).not.toHaveProperty('contextBytes');
});

it('types everything when settings keep Claude from running hooks at all', async () => {
  fault.hooksDisabled = true;
  const driver = await start({ ready: false });
  expect(await turn(driver)).toBeUndefined();
  expect(typed).toHaveLength(1);
  expect(typed[0]).toContain(credential);
  expect(logs.some(([, message]) => message.includes('没有执行 Dutydeck 的钩子'))).toBe(true);
});

it('resends the whole prompt typed when its own hook fails, and stays with typing afterwards', async () => {
  const driver = await start();
  rmSync(join(settingsDirectory!, 'prompt-context.mjs'));
  expect(await turn(driver)).toBeUndefined();
  expect(typed).toHaveLength(2);
  expect(typed[0]).toBe(body());
  expect(typed[1]).toContain(credential);
  expect(submitted).toHaveLength(1);
  expect(keys.filter(key => key === 'C-c').length).toBeGreaterThan(0);
  expect(pendingFiles()).toEqual([]);

  expect(await turn(driver, segments('下一条'))).toBeUndefined();
  expect(typed).toHaveLength(3);
  expect(typed[2]).toContain(credential);
});

it('stops before the final Enter when the material files disappeared', async () => {
  const driver = await start();
  fault.beforeEnter = () => { fault.beforeEnter = undefined; for (const file of pendingFiles()) rmSync(join(settingsDirectory!, file)); };
  expect(await turn(driver)).toBeUndefined();
  expect(typed).toHaveLength(2);
  expect(submitted).toHaveLength(1);
  expect(submitted[0]!.prompt).toContain(credential);
});

it('interrupts and reports an unknown result when Claude started without the material', async () => {
  const driver = await start();
  fault.dropContext = true;
  const failure = await turn(driver);
  expect(failure).toBeInstanceOf(DriverRecoveryError);
  expect(failure).toMatchObject({ code: 'DRIVER_INPUT_UNCONFIRMED' });
  expect(interrupts).toBe(1);
  expect(typed).toHaveLength(1);
});

it('reports a message stopped by somebody else\'s hook as not executed and does not resend it', async () => {
  const driver = await start();
  fault.foreignBlock = true;
  const failure = await turn(driver);
  expect(failure).toBeInstanceOf(PromptNotWrittenError);
  expect(failure!.message).toContain('UserPromptSubmit 钩子拦下');
  expect(typed).toHaveLength(1);
  expect(submitted).toEqual([]);
  expect(pendingFiles()).toEqual([]);
});

it('clears its own draft and retypes once when writing failed before the final Enter', async () => {
  const driver = await start();
  fault.failWrites = 1;
  expect(await turn(driver)).toBeUndefined();
  expect(typed).toEqual([body(), body()]);
  expect(submitted).toHaveLength(1);
  expect(submitted[0]!.context).toHaveLength(1);
  expect(written()).toEqual([expect.objectContaining({ retyped: true })]);
});

it('gives up as not executed when the second attempt fails too, and the next message works', async () => {
  const driver = await start();
  fault.failWrites = 2;
  expect(await turn(driver)).toBeInstanceOf(PromptNotWrittenError);
  expect(typed).toHaveLength(2);
  expect(submitted).toEqual([]);
  expect(pendingFiles()).toEqual([]);
  expect(await turn(driver, segments('再来一次'))).toBeUndefined();
  expect(submitted.map(entry => entry.prompt)).toEqual([body('再来一次')]);
});

it.each<[string, () => void]>([
  ['the final Enter may have left', () => { fault.failAfterEnter = true; }],
  ['the draft cannot be cleared', () => { fault.failWrites = 1; fault.discards = false; }],
  ['something was submitted meanwhile', () => { fault.failWrites = 1; fault.inputDuringDiscard = true; }],
])('keeps the result unknown and never retypes when %s', async (_name, inject) => {
  const driver = await start();
  inject();
  const failure = await turn(driver);
  expect(failure).toBeInstanceOf(DriverRecoveryError);
  expect(failure).toMatchObject({ code: 'DRIVER_INPUT_UNCONFIRMED' });
  expect(typed).toHaveLength(1);
  // Someone may still press Enter on the draft left in the terminal; it must not run without its material.
  expect(pendingFiles().length).toBeGreaterThan(0);
});

describe('when the driver goes away', () => {
  /** Enter was pressed, Claude has not run its hooks yet. */
  async function submittedOnly() {
    fault.holdHooks = true;
    const driver = await start({ persistent: true });
    const checkpoint = (await driver.checkpoint())!;
    const parts = segments();
    const sent = driver.send(text(parts), { segments: parts }).then(() => undefined, error => error as Error);
    await vi.waitFor(() => expect(claudeHandlesEnter).toBeDefined(), { timeout: 5_000 });
    return { driver, checkpoint, sent };
  }
  async function detach(driver: PtyCliDriver) { await driver.prepareForDaemonShutdown(); await driver.stop(); expect(driver.isDetachedForShutdown()).toBe(true); }
  function recover(checkpoint: Parameters<PtyCliDriver['recover']>[0]) {
    events = [];
    const driver = create({ persistent: true }), attached = vi.fn(async () => {});
    const result: { error?: Error } = {};
    void driver.recover(checkpoint, attached).catch(error => { result.error = error; });
    return { driver, attached, result };
  }

  it('leaves material for a message Claude already has, and confirms its delivery after the restart', async () => {
    const { driver, checkpoint, sent } = await submittedOnly();
    await detach(driver);
    expect(await sent).toBeInstanceOf(DriverDetachedError);
    expect(pendingFiles().length).toBeGreaterThan(0);

    const next = recover(checkpoint);
    await vi.waitFor(() => expect(next.attached).toHaveBeenCalled());
    expect(metadata.get('turn_id')).not.toBe(checkpoint.turnId);
    claudeHandlesEnter!();
    expect(submitted[0]!.context.join()).toContain(credential);
    await vi.waitFor(() => expect(metadata.get('turn_id')).toBe(checkpoint.turnId), { timeout: 5_000 });
    expect(metadata.get('first_prompt_sent')).toBe('true');
    expect(events.filter(event => event.data?.state === 'input_receipt').map(event => event.data.phase)).toEqual(['confirmed']);
    expect(next.result.error).toBeUndefined();
    expect(interrupts).toBe(0);
    expect(pendingFiles()).toEqual([]);
  });

  it.each<[string, () => void]>([
    ['without the material', () => { fault.dropContext = true; }],
    ['with material of another message', () => { fault.foreignMaterial = true; }],
  ])('stops the turn as unknown after the restart when Claude ran it %s', async (_name, inject) => {
    const { driver, checkpoint } = await submittedOnly();
    await detach(driver);
    inject();
    claudeHandlesEnter!();
    const { result } = recover(checkpoint);
    await vi.waitFor(() => expect(result.error).toBeInstanceOf(DriverRecoveryError), { timeout: 5_000 });
    expect(result.error).toMatchObject({ code: 'DRIVER_INPUT_UNCONFIRMED' });
    expect(interrupts).toBe(1);
    expect(metadata.get('turn_id')).not.toBe(checkpoint.turnId);
    expect(events.some(event => event.type === 'completed')).toBe(false);
    // The verdict stands: another restart must not look at this turn again, let alone interrupt what runs by then.
    const again = recover(checkpoint);
    await vi.waitFor(() => expect(again.result.error).toBeInstanceOf(DriverRecoveryError));
    expect(again.attached).not.toHaveBeenCalled();
    expect(interrupts).toBe(1);
  });

  it('stops checking a recovered turn that already ended', async () => {
    const { driver, checkpoint } = await submittedOnly();
    await detach(driver);
    const next = recover(checkpoint);
    await vi.waitFor(() => expect(next.attached).toHaveBeenCalled());
    const internal = next.driver as unknown as { failTurn(error: Error): void; verifyingContext?: { controller: AbortController } };
    const { controller } = internal.verifyingContext!;
    internal.failTurn(new Error('timed out'));
    expect(internal.verifyingContext).toBeUndefined();
    expect(controller.signal.aborted).toBe(true);
    await vi.waitFor(() => expect(next.result.error?.message).toBe('timed out'));
  });

  it('does not take a turn back whose submission was interrupted, but keeps its material readable', async () => {
    const { driver, checkpoint, sent } = await submittedOnly();
    await driver.interrupt();
    expect(await sent).toBeInstanceOf(Error);
    expect(pendingFiles().length).toBeGreaterThan(0);
    await detach(driver);
    const { attached, result } = recover(checkpoint);
    await vi.waitFor(() => expect(result.error).toBeInstanceOf(DriverRecoveryError));
    expect(attached).not.toHaveBeenCalled();
  });

  it('sends the same request again with only its new material after an interrupt', async () => {
    const { driver } = await submittedOnly();
    await driver.interrupt();
    fault.holdHooks = false;
    const again = segments();
    again[0] = { text: '[Dutydeck 命令] 本轮凭证 second' };
    (driver as unknown as { turnActive: boolean }).turnActive = false;
    expect(await turn(driver, again)).toBeUndefined();
    expect(submitted).toHaveLength(1);
    expect(submitted[0]!.context.join()).toContain('second');
    expect(submitted[0]!.context.join()).not.toContain('turn-secret');
  });

  it('drops material kept for an interrupted message once a later one was delivered', async () => {
    const { driver } = await submittedOnly();
    await driver.interrupt();
    fault.holdHooks = false;
    expect(pendingFiles().length).toBeGreaterThan(0);
    (driver as unknown as { turnActive: boolean }).turnActive = false;
    expect(await turn(driver, segments('另一条'))).toBeUndefined();
    await vi.waitFor(() => expect(pendingFiles()).toEqual([]));
  });

  it('removes the material together with the terminal', async () => {
    const { driver } = await submittedOnly();
    await driver.stop();
    expect(existsSync(settingsDirectory!)).toBe(false);
  });

  it('removes the material when the terminal is only confirmed gone by a later stop', async () => {
    const { driver } = await submittedOnly();
    const backend = (driver as unknown as { backend: { stopAttached(): Promise<void> } }).backend;
    vi.spyOn(backend, 'stopAttached').mockResolvedValueOnce();
    await driver.stop();
    expect(pendingFiles().length).toBeGreaterThan(0);
    alive = false;
    await driver.stop();
    expect(existsSync(settingsDirectory!)).toBe(false);
  });

  /** Every way a message can end, and what must still be on disk then: material Claude may yet ask for, together with the flag that lets its hook run, or nothing. */
  const kept = { material: 1, flags: 1 }, nothing = { material: 0, flags: 0 };
  function left() {
    const files = existsSync(settingsDirectory!) ? pendingFiles() : [];
    return { material: files.filter(file => file.endsWith('.json')).length, flags: files.filter(file => !file.endsWith('.json')).length };
  }
  async function takenOver() {
    const { driver, checkpoint } = await submittedOnly();
    await detach(driver);
    const next = recover(checkpoint);
    await vi.waitFor(() => expect(next.attached).toHaveBeenCalled());
    return next;
  }
  it.each<[string, typeof kept, () => Promise<unknown>]>([
    ['delivered', nothing, async () => { expect(await turn(await start())).toBeUndefined(); }],
    ['blocked by a hook', nothing, async () => { const driver = await start(); fault.foreignBlock = true; expect(await turn(driver)).toBeInstanceOf(PromptNotWrittenError); }],
    ['cleared and retyped', nothing, async () => { const driver = await start(); fault.failWrites = 1; expect(await turn(driver)).toBeUndefined(); expect(typed).toHaveLength(2); }],
    ['interrupted before Claude read it', kept, async () => { const { driver, sent } = await submittedOnly(); await driver.interrupt(); expect(await sent).toBeInstanceOf(Error); }],
    ['stopped with its terminal', nothing, async () => { const { driver } = await submittedOnly(); await driver.stop(); }],
    ['cut off by Claude exiting', nothing, async () => { await submittedOnly(); alive = false; claudeExits!(1); await vi.waitFor(() => expect(left()).toEqual(nothing)); }],
    ['left behind in a kept terminal', kept, async () => { const { driver } = await submittedOnly(); await detach(driver); }],
    ['taken over and not read yet', kept, takenOver],
    ['taken over and delivered', nothing, async () => { await takenOver(); claudeHandlesEnter!(); await vi.waitFor(() => expect(left()).toEqual(nothing), { timeout: 5_000 }); expect(submitted[0]!.context).toHaveLength(1); }],
    ['left behind until it expired', nothing, async () => {
      const { driver } = await submittedOnly();
      await detach(driver);
      for (const file of pendingFiles().filter(name => name.endsWith('.json'))) utimesSync(join(settingsDirectory!, file), 1, 1);
      create({ persistent: true });
    }],
  ])('leaves the right files once a message was %s', async (_name, expected, end) => {
    await end();
    expect(left()).toEqual(expected);
  });
});
