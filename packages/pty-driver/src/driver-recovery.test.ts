import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import type { AgentConfig, DriverTurnRecovery, NormalizedDriverEvent } from '@dutydeck/shared';
import { DriverDetachedError, DriverRecoveryError } from '@dutydeck/shared';
import { createCliAdapter, pinnedSessionUuid, type CliAdapter, type PtyLike } from '@dutydeck/cli-adapters';
import { TmuxBackend, isTmuxAvailable, type SessionBackend } from '@dutydeck/session-backends';
import { childProcessIdentity, observeProcess } from '@dutydeck/storage/helpers';
import { buildSessionMarker } from './session-id/index.js';
import { PtyCliDriver } from './driver.js';

const tmuxDescribe = (await isTmuxAvailable()) ? describe : describe.skip;
const sessionId = 'ses_recovery-fixture';
const nativeId = pinnedSessionUuid(sessionId);

async function waitFor(check: () => void, timeoutMs = 20_000): Promise<void> {
  const started = Date.now();
  let error: unknown;
  while (Date.now() - started < timeoutMs) {
    try { await check(); return; } catch (caught) { error = caught; }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw error;
}

function assistant(text: string): string {
  return JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' },
  }) + '\n';
}

function shellAdapter(prompts: string[]): CliAdapter {
  return {
    id: 'claude-code',
    capabilities: {},
    buildArgs: () => [],
    buildResumeCommand: () => [],
    injectSessionContext: () => '',
    writeInput: (backend: PtyLike, prompt: string) => {
      prompts.push(prompt);
      backend.write(`${prompt}\n`);
    },
    completionPattern: /SHELL-DONE/,
  };
}

function config(cwd: string): AgentConfig {
  // Fake CLI 接受 Claude 生成的 CLI 参数（如 --settings 路径），外层 shell 通过 -c 吸收参数后进入交互式 shell。
  return {
    id: 'claude-code', name: 'Claude fixture', command: '/bin/sh', args: ['-c', 'exec /bin/sh'], protocol: 'pty-cli', cwd,
    env: { CLAUDE_CONFIG_DIR: cwd }, permissionMode: 'full-trust', timeout: 60,
    capabilities: { pause: false, resume: true }, builtin: false,
  } as AgentConfig;
}

tmuxDescribe('PtyCliDriver in-flight tmux turn recovery', () => {
  let tmuxDirectory: string;
  beforeAll(() => {
    tmuxDirectory = mkdtempSync(join(tmpdir(), 'dd-recovery-tmux-'));
    vi.stubEnv('TMUX_TMPDIR', tmuxDirectory);
    vi.stubEnv('TMUX', undefined);
    vi.stubEnv('TMUX_PANE', undefined);
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(tmuxDirectory, { recursive: true, force: true });
  });
  const roots: string[] = [];
  const sessions: string[] = [];

  afterEach(() => {
    for (const name of sessions.splice(0)) {
      try { execFileSync('tmux', ['kill-session', '-t', name], { stdio: 'ignore' }); } catch { /* gone */ }
    }
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function fixture(): { cwd: string; transcript: string; name: string; ownerId: string } {
    const cwd = mkdtempSync(join(tmpdir(), 'dutydeck-turn-recovery-'));
    roots.push(cwd);
    const project = join(cwd, 'projects', realpathSync(cwd).replace(/[^A-Za-z0-9-]/g, '-'));
    mkdirSync(project, { recursive: true });
    const transcript = join(project, `${nativeId}.jsonl`);
    // Real durable identity evidence, consumed by both resume and transcript recovery.
    writeFileSync(transcript, JSON.stringify({ type: 'user', sessionId: nativeId,
      message: { role: 'user', content: buildSessionMarker(sessionId) } }) + '\n');
    const name = `dutydeck-turn-recovery-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    sessions.push(name);
    return { cwd, transcript, name, ownerId: `dutydeck:${sessionId}` };
  }

  it('does not mark a stopped recovery attached after draining a real backlog', async () => {
    const f = fixture();
    const backend = new TmuxBackend(f.name, { ownerId: f.ownerId });
    const first = new PtyCliDriver({
      agent: config(f.cwd), adapter: shellAdapter([]), backend,
      onEvent() {}, onExit() {}, sessionId,
    });
    await first.start();
    const checkpoint = (await first.checkpoint())!;
    const sent = first.send('sleep 30').catch(error => error);
    void sent.catch(() => {});
    await waitFor(async () => expect((await backend.getDutydeckMetadata('turn_id'))).toBe(checkpoint.turnId));
    await first.prepareForDaemonShutdown();
    await first.stop();
    expect(await sent).toBeInstanceOf(DriverDetachedError);
    appendFileSync(f.transcript, assistant('x'.repeat(1024)).repeat(4000));
    const recovered = new PtyCliDriver({
      agent: config(f.cwd), adapter: shellAdapter([]), backend: new TmuxBackend(f.name, { ownerId: f.ownerId }),
      onEvent() {}, onExit() {}, sessionId,
    });
    const attached = vi.fn(async () => {});
    const recovering = recovered.recover(checkpoint, attached).catch(error => error);
    await waitFor(() => expect((recovered as unknown as { transcript?: unknown }).transcript).toBeDefined());
    await recovered.prepareForDaemonShutdown();
    await recovered.stop();
    expect(await recovering).toEqual(new Error('PTY recovery cancelled by lifecycle change'));
    expect(attached).not.toHaveBeenCalled();
    expect(recovered.isDetachedForShutdown()).toBe(true);
    await expect(recovered.send('must not revive')).rejects.toThrow('PtyCliDriver: send() called after stop()');
    expect((await TmuxBackend.probeSession(f.name))).toBe('exists');
  });

  it('submits once with a live tmux cursor and an unfamiliar Claude notice, then waits for the native receipt', async () => {
    const f = fixture();
    const backend = new TmuxBackend(f.name, { ownerId: f.ownerId });
    const agent = config(f.cwd);
    const border = '─'.repeat(120);
    const pane = [border, '❯ ', border, '  model', '  context', '  Release highlights'].join('\r\n');
    // Terminal echo paints what the driver types at the native cursor.
    agent.args = ['-c', 'printf "%s\\033[2;3H" "$1"; IFS= read -r line; printf "received: %s\\n" "$line"; sleep 30', 'fixture', pane];
    const events: NormalizedDriverEvent[] = [];
    const adapter = { ...createCliAdapter('claude-code'), buildArgs: () => [] };
    const driver = new PtyCliDriver({ agent, adapter, backend, sessionId, onEvent(event) { events.push(event); }, onExit() {} });
    const enters = vi.spyOn(backend, 'sendSpecialKeys');
    try {
      await driver.start();
      await waitFor(async () => expect(await backend.captureCurrentScreen()).toContain('Release highlights'));
      (driver as any).firstPromptSent = true;
      const sent = driver.send('fixture prompt');
      void sent.catch(() => {});
      await Promise.race([sent, waitFor(async () => expect(await backend.captureCurrentScreen()).toContain('received: fixture prompt'))]);
      const receiptPhases = () => events.filter(event => event.data?.state === 'input_receipt').map(event => event.data.phase);
      await waitFor(() => expect(receiptPhases()).toEqual(['pending']));
      appendFileSync(f.transcript, JSON.stringify({ type: 'user', sessionId: nativeId, timestamp: new Date().toISOString(),
        message: { role: 'user', content: 'fixture prompt' } }) + '\n' + assistant('done'));
      await waitFor(() => expect(receiptPhases()).toEqual(['pending', 'confirmed']));
      expect(enters.mock.calls).toEqual([['Enter']]);
    } finally { await driver.stop(); enters.mockRestore(); }
  });

  it.each(['codex', 'claude-code', 'traex'].flatMap(adapterId => ['write', 'sendSpecialKeys'].map(method => ({ adapterId, method }))))(
    'rejects $adapterId submission when backend $method returns false without persisting success', async ({ adapterId, method }) => {
      const f = fixture();
      const backend = new TmuxBackend(f.name, { ownerId: f.ownerId });
      const adapter = { ...createCliAdapter(adapterId)!, buildArgs: () => [], prepareInput: undefined };
      const agent = config(f.cwd);
      agent.env = { ...agent.env, HOME: f.cwd, CODEX_HOME: f.cwd, TRAE_HOME: f.cwd };
      const border = '─'.repeat(120);
      const codexComposer = (draft = 'Ask Codex to do anything') => [border, `› ${draft}`, border, 'Context 100% left'].join('\n');
      // Paint an initialized composer in the pane so the adapter can reach the transport.
      if (adapterId === 'codex') {
        agent.args = ['-c', 'printf "%s\\n" "$1"; sleep 30', 'fixture', codexComposer()];
      } else if (adapterId === 'traex') {
        agent.args = ['-c', "printf '%s\\n' 'TraeX' '❯ Ask TraeCode CLI' 'Context 100% left'; sleep 30"];
      } else if (adapterId === 'claude-code') {
        agent.args = ['-c', "printf '%s\\n' '──────────' '❯' '──────────' '? for shortcuts'; sleep 30"];
      }
      const events: NormalizedDriverEvent[] = [];
      const driver = new PtyCliDriver({ agent, adapter, backend, onEvent(event) { events.push(event); }, onExit() {}, sessionId,
        // The matrix only exercises readiness then synchronous transport rejection; short settle windows keep the
        // real tmux pane lifecycle without paying production quiet/drain delays per case.
        timings: { quiescenceMs: 100, spinnerGuardMs: 100, terminalDrainMs: 300 } });
      try {
        await driver.start();
        if (adapterId === 'codex' || adapterId === 'traex') await waitFor(async () => expect(await backend.captureCurrentScreen()).toContain('Context 100% left'));
        if (adapterId === 'claude-code') await waitFor(async () => expect(await backend.captureCurrentScreen()).toContain('? for shortcuts'));
        expect(await driver.checkpoint()).toMatchObject({ kind: 'pty-jsonl-v1', turnId: expect.any(String) });
        // Exercise the final single-line Enter, not the separately covered
        // first-turn routing prefix and its soft-newline transport.
        (driver as any).firstPromptSent = true;
        // Paste-capable adapters submit through pasteText; either is the literal input transport.
        const writes = vi.spyOn(backend, 'write');
        const pastes = vi.spyOn(backend, 'pasteText');
        const enters = vi.spyOn(backend, 'sendSpecialKeys');
        if (method === 'write') { writes.mockResolvedValue(false); pastes.mockResolvedValue(false); }
        else {
          if (adapterId === 'claude-code') {
            let draft = '';
            const echoed = async (data: string) => { draft += data; (driver as any).lastOutputAt = Date.now(); return true; };
            writes.mockImplementation(echoed); pastes.mockImplementation(echoed);
            const rendered = async () => `──────────\n❯${draft ? ` ${draft}` : ''}\n──────────\n? for shortcuts`;
            vi.spyOn(backend, 'captureCurrentScreen').mockImplementation(rendered);
            vi.spyOn(backend, 'captureInputSubmissionScreen').mockImplementation(rendered);
          } else {
            let draft = '';
            const echoed = async (data: string) => { draft += data; (driver as any).lastOutputAt = Date.now(); return true; };
            writes.mockImplementation(echoed); pastes.mockImplementation(echoed);
            const rendered = async () => adapterId === 'codex' ? codexComposer(draft || undefined) : `TraeX\n❯ ${draft || 'Ask TraeCode CLI'}\nContext 100% left`;
            vi.spyOn(backend, 'captureCurrentScreen').mockImplementation(rendered);
            vi.spyOn(backend, 'captureInputSubmissionScreen').mockImplementation(rendered);
          }
          enters.mockResolvedValue(false);
        }
        const metadata = vi.spyOn(backend, 'setDutydeckMetadata');
        const sent = driver.send('fixture prompt').then(() => undefined, error => error);
        let timer: NodeJS.Timeout | undefined;
        const deadline = new Promise<Error>(resolve => { timer = setTimeout(() => resolve(new Error('submission did not reject')), 2_000); });
        try { expect(await Promise.race([sent, deadline])).toMatchObject({ message: expect.stringContaining('backend rejected input') }); }
        finally { clearTimeout(timer); }
        expect(metadata).not.toHaveBeenCalled();
        expect(events.filter(event => event.data?.state === 'prompt_assembly')).toEqual([]);
        if (method === 'write') { expect(writes.mock.calls.length + pastes.mock.calls.length).toBe(1); expect(enters).not.toHaveBeenCalled(); }
        else expect(enters).toHaveBeenCalledOnce();
        if (adapterId === 'codex') {
          expect(pastes.mock.calls).toEqual([['fixture prompt']]);
          expect(enters.mock.calls).toEqual(method === 'write' ? [] : [['Enter']]);
        }
      } finally { await driver.stop(); vi.restoreAllMocks(); }
    }
  );

  it('reattaches the original busy pane, replays only appended JSONL, and never submits the prompt twice', async () => {
    const f = fixture();
    const firstPrompts: string[] = [];
    const firstBackend = new TmuxBackend(f.name, { ownerId: f.ownerId });
    const first = new PtyCliDriver({
      agent: config(f.cwd), adapter: shellAdapter(firstPrompts), backend: firstBackend,
      onEvent() {}, onExit() {}, sessionId,
    });
    await first.start();
    const checkpoint = await first.checkpoint();
    expect(checkpoint).toBeDefined();
    const originalPid = (await firstBackend.getPid());
    const sent = first.send('sleep 1; echo SHELL-DONE');
    void sent.catch(() => {});
    await waitFor(async () => expect((await firstBackend.getDutydeckMetadata('turn_id'))).toBe(checkpoint?.turnId));
    await first.prepareForDaemonShutdown();
    await first.stop();
    expect(await first.isStopped()).toBe(false);
    await expect(sent).rejects.toBeInstanceOf(DriverDetachedError);

    const events: NormalizedDriverEvent[] = [];
    const recoveredPrompts: string[] = [];
    const recovered = new PtyCliDriver({
      agent: config(f.cwd), adapter: shellAdapter(recoveredPrompts), backend: new TmuxBackend(f.name, { ownerId: f.ownerId }),
      onEvent: event => events.push(event), onExit() {}, sessionId,
    });
    const attached = vi.fn(async () => {});
    const settled = recovered.recover(checkpoint!, attached);
    appendFileSync(f.transcript, assistant('final written while daemon was down'));
    await settled;

    expect(await new TmuxBackend(f.name, { ownerId: f.ownerId }).getPid()).toBe(originalPid);
    expect(firstPrompts).toHaveLength(1);
    expect(recoveredPrompts).toEqual([]);
    expect(events.filter(event => event.data?.state === 'prompt_assembly')).toEqual([]);
    expect(attached).toHaveBeenCalledOnce();
    expect(events.filter(event => event.type === 'text').map(event => event.data.text))
      .toEqual(['final written while daemon was down']);
    expect(events.filter(event => event.type === 'completed')).toHaveLength(1);
    await recovered.stop();
  }, 45_000);

  it('keeps a reattached turn open while replay ends at an unanswered tool_use and the pane stays still', async () => {
    const f = fixture();
    const firstBackend = new TmuxBackend(f.name, { ownerId: f.ownerId });
    const first = new PtyCliDriver({
      agent: config(f.cwd), adapter: shellAdapter([]), backend: firstBackend,
      onEvent() {}, onExit() {}, sessionId,
    });
    await first.start();
    const checkpoint = (await first.checkpoint())!;
    // The still pane keeps an earlier turn's completion line above an empty composer,
    // the strongest stale screen evidence a long tool call can leave behind.
    const pending = first.send("clear; printf '%s\\n' '✻ Worked for 3s' '────────' '❯' '────────' '? for shortcuts'; sleep 60");
    void pending.catch(() => {});
    await waitFor(async () => expect((await firstBackend.getDutydeckMetadata('turn_id'))).toBe(checkpoint.turnId));
    await first.prepareForDaemonShutdown();
    await first.stop();
    await expect(pending).rejects.toBeInstanceOf(DriverDetachedError);
    await waitFor(() => expect(execFileSync('tmux', ['capture-pane', '-p', '-t', f.name], { encoding: 'utf8' })).toContain('? for shortcuts'));
    appendFileSync(f.transcript, JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', stop_reason: 'tool_use', content: [
        { type: 'text', text: 'running the long command' },
        { type: 'tool_use', id: 'toolu_long', name: 'Bash', input: { command: 'sleep 600' } },
      ] },
    }) + '\n');

    const events: NormalizedDriverEvent[] = [];
    const recovered = new PtyCliDriver({
      agent: config(f.cwd), adapter: { ...createCliAdapter('claude-code')!, buildArgs: () => [], prepareInput: undefined },
      backend: new TmuxBackend(f.name, { ownerId: f.ownerId }),
      onEvent: event => events.push(event), onExit() {}, sessionId,
      timings: { quiescenceMs: 100, spinnerGuardMs: 100, terminalDrainMs: 300 },
    });
    let settled = false;
    const recovering = recovered.recover(checkpoint).then(() => { settled = true; }, error => error);
    try {
      await waitFor(() => expect(events.some(event => event.type === 'tool_call')).toBe(true));
      // Several idle cycles and the whole terminal-drain window pass without closing the turn.
      await new Promise(resolve => setTimeout(resolve, 1_500));
      expect(events.filter(event => event.type === 'completed')).toEqual([]);
      expect(settled).toBe(false);
    } finally {
      await recovered.prepareForDaemonShutdown();
      await recovered.stop();
      await recovering;
    }
  }, 45_000);

  it('settles an offline-completed pane from capture-pane plus transcript replay', async () => {
    const f = fixture();
    const firstBackend = new TmuxBackend(f.name, { ownerId: f.ownerId });
    const first = new PtyCliDriver({
      agent: config(f.cwd), adapter: shellAdapter([]), backend: firstBackend,
      onEvent() {}, onExit() {}, sessionId,
    });
    await first.start();
    const checkpoint = (await first.checkpoint())!;
    const pending = first.send('sleep 0.2; echo SHELL-DONE');
    void pending.catch(() => {});
    await waitFor(async () => expect((await firstBackend.getDutydeckMetadata('turn_id'))).toBe(checkpoint.turnId));
    await first.prepareForDaemonShutdown();
    await first.stop();
    await expect(pending).rejects.toBeInstanceOf(DriverDetachedError);
    // The shell finishes the turn while no driver is attached.
    await waitFor(() => expect(execFileSync('tmux', ['capture-pane', '-p', '-t', f.name], { encoding: 'utf8' })).toMatch(/^SHELL-DONE\s*$/m));
    appendFileSync(f.transcript, assistant('offline final answer'));

    const events: NormalizedDriverEvent[] = [];
    const recovered = new PtyCliDriver({
      agent: config(f.cwd), adapter: shellAdapter([]), backend: new TmuxBackend(f.name, { ownerId: f.ownerId }),
      onEvent: event => events.push(event), onExit() {}, sessionId,
    });
    await recovered.recover(checkpoint);
    expect(events.filter(event => event.type === 'text').map(event => event.data.text)).toEqual(['offline final answer']);
    await recovered.stop();
  }, 45_000);

  it('rejects missing, foreign, and mismatched turn identities without killing or adopting the pane', async () => {
    const f = fixture();
    const owner = new TmuxBackend(f.name, { ownerId: f.ownerId });
    (await owner.spawn('/bin/sh', ['-c', 'sleep 30'], { cwd: f.cwd, cols: 80, rows: 24, env: { PATH: process.env.PATH ?? '' } }));
    const pid = (await owner.getPid());
    (await owner.detach());
    const state: DriverTurnRecovery = { kind: 'pty-jsonl-v1', turnId: 'expected-turn', transcript: { offset: 0 } };
    for (const [ownerId, turnId] of [[f.ownerId, 'expected-turn'], ['dutydeck:someone-else', 'expected-turn'], [f.ownerId, 'other-turn']] as const) {
      const prompts: string[] = [];
      const driver = new PtyCliDriver({
        agent: config(f.cwd), adapter: shellAdapter(prompts), backend: new TmuxBackend(f.name, { ownerId }),
        onEvent() {}, onExit() {}, sessionId,
      });
      const attached = vi.fn(async () => {});
      await expect(driver.recover({ ...state, turnId }, attached)).rejects.toBeInstanceOf(DriverRecoveryError);
      expect(attached).not.toHaveBeenCalled();
      await driver.stop({ discardSession: true });
      expect(await driver.isStopped()).toBe(false);
      expect((await TmuxBackend.probeSession(f.name))).toBe('exists');
      expect(await new TmuxBackend(f.name, { ownerId: f.ownerId }).getPid()).toBe(pid);
      expect(prompts).toEqual([]);
    }
  }, 45_000);

  it.each(['throw', 'return'] as const)('does not prove a live pane stopped when kill fails by %s', async failure => {
    const f = fixture();
    const backend = new TmuxBackend(f.name, { ownerId: f.ownerId });
    const driver = new PtyCliDriver({ agent: config(f.cwd), adapter: shellAdapter([]), backend, onEvent() {}, onExit() {}, sessionId });
    await driver.start();
    const pid = (await backend.getPid());
    (await backend.setDutydeckMetadata('turn_id', 'original-turn'));
    const kill = vi.spyOn(backend, 'kill').mockImplementation(() => { if (failure === 'throw') throw new Error('kill unavailable'); });
    try {
      await expect(driver.stop()).resolves.toBeUndefined();
      expect((await TmuxBackend.probeSession(f.name))).toBe('exists');
      expect((await backend.getPid())).toBe(pid);
      expect(await driver.isStopped()).toBe(false);
      expect((await backend.getDutydeckMetadata('turn_id'))).toBe('stopped');
    } finally { kill.mockRestore(); (await backend.kill()); }
  }, 45_000);

  it('still interrupts the physical pane if invalidating the recovery stamp fails', async () => {
    const f = fixture();
    const backend = new TmuxBackend(f.name, { ownerId: f.ownerId });
    const driver = new PtyCliDriver({ agent: config(f.cwd), adapter: shellAdapter([]), backend, onEvent() {}, onExit() {}, sessionId });
    await driver.start();
    const metadata = vi.spyOn(backend, 'setDutydeckMetadata').mockImplementation(() => { throw new Error('metadata unavailable'); });
    const interrupt = vi.spyOn(backend, 'interrupt');
    await expect(driver.interrupt()).resolves.toBeUndefined();
    expect(interrupt).toHaveBeenCalledOnce();
    metadata.mockRestore();
    await driver.stop();
  });

  it('proves an explicitly killed owned pane is absent and preserves an unrelated pane', async () => {
    const f = fixture(); const other = fixture();
    const backend = new TmuxBackend(f.name, { ownerId: f.ownerId });
    const unrelated = new TmuxBackend(other.name, { ownerId: 'dutydeck:unrelated' });
    (await unrelated.spawn('/bin/sh', ['-c', 'sleep 30'], { cwd: other.cwd, cols: 80, rows: 24, env: { PATH: process.env.PATH ?? '' } }));
    const driver = new PtyCliDriver({ processProbe: { identify: childProcessIdentity, observe: observeProcess }, agent: config(f.cwd), adapter: shellAdapter([]), backend, onEvent() {}, onExit() {}, sessionId });
    try {
      await driver.start();
      await driver.stop();
      expect(await driver.isStopped()).toBe(true);
      const captureDisposed = vi.spyOn(backend, 'captureDisposed').mockReturnValue(false);
      expect(await driver.isStopped()).toBe(false);
      captureDisposed.mockRestore();
      expect(await driver.isStopped()).toBe(true);
      expect((await TmuxBackend.probeSession(other.name))).toBe('exists');
    } finally { (await unrelated.kill()); }
  }, 45_000);

  it.each(['fresh', 'resumable', 'unresumable', 'empty-native'] as const)('preserves idle %s panes without native PID proof on Linux', async kind => {
    const f = fixture();
    const seed = new TmuxBackend(f.name, { ownerId: f.ownerId });
    (await seed.spawn('/bin/sh', [], { cwd: f.cwd, cols: 80, rows: 24, env: { PATH: process.env.PATH ?? '' } }));
    if (kind === 'fresh') rmSync(f.transcript);
    if (kind === 'unresumable' || kind === 'empty-native') writeFileSync(f.transcript, '');
    if (kind !== 'fresh' && kind !== 'empty-native') (await seed.setDutydeckMetadata('first_prompt_sent', 'true'));
    if (kind === 'resumable') writeFileSync(f.transcript, JSON.stringify({
      type: 'user', sessionId: nativeId, message: { role: 'user', content: buildSessionMarker(sessionId) },
    }) + '\n');
    const originalPid = await seed.getPid();
    expect(originalPid).not.toBeNull();
    (await seed.detach());
    const adapter = shellAdapter([]);
    adapter.buildResumeCommand = vi.fn(() => []);
    const driver = new PtyCliDriver({
      agent: config(f.cwd), adapter, backend: new TmuxBackend(f.name, { ownerId: f.ownerId }),
      processProbe: { identify: childProcessIdentity, observe: observeProcess }, onEvent() {}, onExit() {}, sessionId,
    });
    await driver.start();
    await driver.prepareForDaemonShutdown(false);
    await driver.stop();
    // This shell fixture writes marker history but never Claude PID state.
    // Linux cannot infer an old dialect from that missing proof; positive
    // retirement with a real native source is covered by driver-claude-native-session.
    const retires = process.platform !== 'linux' && (kind === 'fresh' || kind === 'resumable');
    expect(await driver.isStopped()).toBe(retires);
    expect(driver.isDetachedForShutdown()).toBe(!retires);
    expect((await TmuxBackend.probeSession(f.name))).toBe(retires ? 'missing' : 'exists');
    if (!retires) {
      const livePid = Number(execFileSync('tmux', ['display-message', '-p', '-t', f.name, '#{pane_pid}'], { encoding: 'utf8' }).trim());
      expect(livePid).toBe(originalPid);
      expect(() => process.kill(livePid, 0)).not.toThrow();
    }
    if (process.platform === 'linux') expect(adapter.buildResumeCommand).not.toHaveBeenCalled();
  }, 45_000);

  it('detaches a temporary attachment when transcript restore rejects a truncated cursor', async () => {
    const f = fixture();
    const firstBackend = new TmuxBackend(f.name, { ownerId: f.ownerId });
    const first = new PtyCliDriver({
      agent: config(f.cwd), adapter: shellAdapter([]), backend: firstBackend,
      onEvent() {}, onExit() {}, sessionId,
    });
    await first.start();
    const checkpoint = (await first.checkpoint())!;
    const submitted = first.send('echo SHELL-DONE');
    void submitted.catch(() => {});
    await waitFor(async () => expect((await firstBackend.getDutydeckMetadata('turn_id'))).toBe(checkpoint.turnId));
    await first.prepareForDaemonShutdown();
    await first.stop();
    await submitted.catch(() => {});

    const rejected = new PtyCliDriver({
      agent: config(f.cwd), adapter: shellAdapter([]), backend: new TmuxBackend(f.name, { ownerId: f.ownerId }),
      onEvent() {}, onExit() {}, sessionId,
    });
    await expect(rejected.recover({
      ...checkpoint,
      transcript: { ...checkpoint.transcript, offset: checkpoint.transcript.offset + 1 },
    })).rejects.toBeInstanceOf(DriverRecoveryError);
    await rejected.stop({ discardSession: true });
    expect(await rejected.isStopped()).toBe(false);
    expect((await TmuxBackend.probeSession(f.name))).toBe('exists');

    // If the failed driver left its pipe-pane capture behind, `-o` prevents
    // this observer from capturing the echo. Seeing it proves detach cleaned
    // tail/pipe/watchers while preserving the original shell pane.
    const observer = new TmuxBackend(f.name, { ownerId: f.ownerId });
    const received: string[] = [];
    observer.onData(data => received.push(data));
    (await observer.attach({ cols: 80, rows: 24 }));
    observer.write('echo AFTER-FAILED-RECOVERY\n');
    await waitFor(() => expect(received.join('')).toContain('AFTER-FAILED-RECOVERY'));
    (await observer.detach());
  }, 45_000);
});

describe('PtyCliDriver send failure cleanup', () => {
  function backend(): SessionBackend {
    return {
      kind: 'pty', spawn() {}, write() {}, resize() {}, kill() {}, interrupt() {}, onData() {}, onExit() {},
    };
  }

  function driver(writeInput: CliAdapter['writeInput']): PtyCliDriver {
    return new PtyCliDriver({
      agent: { ...config(process.cwd()), id: 'mock' },
      adapter: { id: 'mock', capabilities: {}, buildArgs: () => [], writeInput },
      backend: backend(), onEvent() {}, onExit() {}, sessionId,
    });
  }

  async function expectNoUnhandled(run: () => Promise<void>): Promise<void> {
    const reasons: unknown[] = [];
    const onUnhandled = (reason: unknown) => reasons.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      await run();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(reasons).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }

  it('does not leave an unhandled completion rejection when writeInput fails', async () => {
    await expectNoUnhandled(async () => {
      const subject = driver(async () => { throw new Error('write failed'); });
      await subject.start();
      await expect(subject.send('prompt')).rejects.toThrow('write failed');
      await subject.stop();
    });
  });

  it('does not leave an unhandled completion rejection when stop races an async write', async () => {
    await expectNoUnhandled(async () => {
      const subject = driver(() => new Promise<void>(() => {}));
      await subject.start();
      const pending = subject.send('prompt');
      await Promise.resolve();
      await subject.stop();
      await expect(pending).rejects.toThrow('Driver stopped');
    });
  });

  it('blocks every delayed adapter write after stop releases the write gate', async () => {
    await expectNoUnhandled(async () => {
      const writes: string[] = [];
      let releaseInput: (() => void) | undefined;
      let inputFinished: (() => void) | undefined;
      const inputGate = new Promise<void>(resolve => { releaseInput = resolve; });
      const inputDone = new Promise<void>(resolve => { inputFinished = resolve; });
      const target: SessionBackend & Partial<PtyLike> = {
        kind: 'pty', spawn() {}, resize() {}, kill() {}, interrupt() {}, onData() {}, onExit() {},
        write: data => { writes.push(`write:${data}`); return true; },
        sendText: text => { writes.push(`text:${text}`); return true; },
        sendSpecialKeys: (...keys) => { writes.push(`keys:${keys.join('+')}`); return true; },
      };
      const errors: Error[] = [];
      const subject = new PtyCliDriver({
        agent: { ...config(process.cwd()), id: 'mock' },
        adapter: {
          id: 'mock', capabilities: {}, buildArgs: () => [],
          async writeInput(backend) {
            backend.write('first');
            await inputGate;
            for (const write of [
              () => backend.sendText?.('late text'),
              () => backend.sendSpecialKeys?.('Enter'),
              () => backend.write('late write'),
            ]) {
              try { write(); } catch (err) { errors.push(err as Error); }
            }
            inputFinished?.();
          },
        },
        backend: target, onEvent() {}, onExit() {}, sessionId,
      });
      await subject.start();
      const pending = subject.send('prompt');
      await Promise.resolve();
      expect(writes).toEqual(['write:first']);
      await subject.stop();
      releaseInput?.();
      await expect(pending).rejects.toThrow('Driver stopped');
      await inputDone;
      expect(writes).toEqual(['write:first']);
      expect(errors).toHaveLength(3);
      expect(errors.every(error => error.message === 'Driver stopped')).toBe(true);
    });
  });
});
