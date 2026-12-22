import { afterEach, expect, it } from 'vitest';
import '../../../tests/support/wait-for-defaults.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRepositories } from '@dutydeck/storage';
import { BACKGROUND_FOLLOWUP, type AgentConfig, type DriverFactory, type NormalizedDriverEvent } from '@dutydeck/shared';
import { defaultDriverProviders } from '../../../apps/server/src/driver-providers.js';
import { DutydeckRuntime } from './index.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dd-quota-resume-'));
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  const state = { reply: 'limit' as 'limit' | 'ok' | 'lost', background: false, idle: true, stopped: true, stops: 0, starts: 0, emit: undefined as undefined | ((event: NormalizedDriverEvent) => void) };
  const factory: DriverFactory = (_agent, _protocol, emit) => {
    state.emit = emit;
    return { start: async () => { state.starts++; }, resume: async () => {}, interrupt: async () => {}, stop: async () => { state.stops++; }, isStopped: async () => state.stopped, isIdle: () => state.idle,
      hasBackgroundWork: () => state.background, prepareForIdleRetirement: async () => true,
      send: async () => {
        if (state.reply === 'lost') throw new Error('connection lost after submission');
        if (state.reply === 'limit') emit({ type: 'error', data: { code: 'claude_api_rate_limit', message: 'limit' } });
        else emit({ type: 'text', data: { text: 'done' } });
        emit({ type: 'completed', data: { stopReason: 'end_turn' } });
      } } as ReturnType<DriverFactory>;
  };
  const agent: AgentConfig = { id: 'claude-code', name: 'Claude', protocol: 'pty-cli', command: process.execPath, args: [], cwd: root, env: {}, permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
  const open = () => new DutydeckRuntime(repos, { providers: defaultDriverProviders(), driverFactory: factory, cleanupIntervalMs: 0 });
  let runtime = open();
  cleanup.push(async () => { state.stopped = true; await runtime.shutdown(); repos.close(); await rm(root, { recursive: true, force: true }); });
  await runtime.initialize([agent]);
  const session = await runtime.start({ agentId: agent.id });
  const run = async (prompt = 'work') => {
    const task = await runtime.send(session.id, prompt, prompt, undefined, 'installation_owner').catch(async () => (await runtime.getTasks(session.id)).at(-1)!);
    return { taskId: task.id, attemptId: repos.execution.getTaskExecution(task.id)!.currentAttempt!.attemptId };
  };
  return { repos, session, state, run, get runtime() { return runtime; } };
}

it('只有账本确认失败结束的一轮可以续；接手时先结束空闲进程，会话仍可继续', async () => {
  const h = await fixture();
  const ref = await h.run();
  expect(await h.runtime.prepareQuotaResume(h.session.id, ref, false)).toBe('ready');
  expect(h.state.stops).toBe(0);
  expect(await h.runtime.prepareQuotaResume(h.session.id, ref, true)).toBe('ready');
  expect(h.state.stops).toBe(1);
  expect(h.runtime.getDriver(h.session.id)).toBeUndefined();
  // 进程已经不在，再问一次不会重新拉起或再停一次。
  expect(await h.runtime.prepareQuotaResume(h.session.id, ref, true)).toBe('ready');
  expect(h.state.stops).toBe(1);
  h.state.reply = 'ok';
  expect((await h.runtime.send(h.session.id, 'continue', 'continue', undefined, 'installation_owner')).status).toBe('completed');
  expect(h.state.starts).toBe(2);
});

it('结果未知的一轮不续', async () => {
  const h = await fixture();
  h.state.reply = 'lost';
  const ref = await h.run();
  expect(h.repos.execution.getTaskExecution(ref.taskId)!.task.status).toBe('reconcile_required');
  expect(await h.runtime.prepareQuotaResume(h.session.id, ref, true)).toBe('unresolved');
  expect(h.state.stops).toBe(0);
});

it('有新输入、已停止或已归档的会话不续', async () => {
  const h = await fixture();
  const ref = await h.run();
  const newer = await h.run('newer');
  expect(await h.runtime.prepareQuotaResume(h.session.id, ref, true)).toBe('superseded');
  expect(await h.runtime.prepareQuotaResume(h.session.id, { ...newer, attemptId: 'attempt_other' }, true)).toBe('superseded');
  await h.runtime.stop(h.session.id, { kind: 'installation_owner', id: 'installation_owner' });
  expect(await h.runtime.prepareQuotaResume(h.session.id, newer, true)).toBe('ended');
  expect(await h.runtime.prepareQuotaResume('missing', newer, true)).toBe('ended');
});

it('还有后台工作、前台不空闲时不续，也不结束进程', async () => {
  const h = await fixture();
  const ref = await h.run();
  h.state.background = true;
  expect(await h.runtime.prepareQuotaResume(h.session.id, ref, true)).toBe('background');
  h.state.background = false; h.state.idle = false;
  expect(await h.runtime.prepareQuotaResume(h.session.id, ref, true)).toBe('busy');
  expect(h.state.stops).toBe(0);
});

it('没能确认进程退出时不算接手成功', async () => {
  const h = await fixture();
  const ref = await h.run();
  h.state.stopped = false;
  expect(await h.runtime.prepareQuotaResume(h.session.id, ref, true)).toBe('busy');
});

it('Agent 已经自己续跑时让给它', async () => {
  const h = await fixture();
  const ref = await h.run();
  h.state.emit!({ type: 'text', data: { text: 'continued', origin: BACKGROUND_FOLLOWUP } });
  await new Promise(resolve => setTimeout(resolve, 50));
  expect((await h.runtime.getEvents(h.session.id)).some(event => (event.data as { origin?: string }).origin === BACKGROUND_FOLLOWUP)).toBe(true);
  expect(await h.runtime.prepareQuotaResume(h.session.id, ref, true)).toBe('continued');
  expect(h.state.stops).toBe(0);
});
