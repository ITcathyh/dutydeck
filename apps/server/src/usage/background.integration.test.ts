import { defaultDriverProviders } from '../driver-providers.js';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepositories } from '@dutydeck/storage';
import { DutydeckRuntime } from '@dutydeck/runtime';
import type { AgentConfig, Session, TaskRequestV1 } from '@dutydeck/shared';
import { parseUsageBackgroundLimits, UsageLedger } from './ledger.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const request = (session: Session, key: string, namespace = 'runtime'): TaskRequestV1 => ({ version: 1, namespace, key, sessionId: session.id, actor: { kind: 'unspecified' }, prompt: key, mode: 'queue', skills: [], options: {}, sources: [], sourcePayload: {} });

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'usage-background-'));
  const dbPath = join(directory, 'state.sqlite');
  let repos = createRepositories(dbPath, { newDatabaseAuthority: 'ledger_v1' });
  let ledger = new UsageLedger({ repositories: repos, backgroundLimits: { bots: { cli_a: 1 } } });
  const sent: string[] = [];
  let held: Promise<void> | undefined; let refuse: (() => void) | undefined;
  const agent: AgentConfig = { id: 'local', name: 'Local fixture', command: process.execPath, args: [], cwd: directory, env: {}, protocol: 'acp', model: 'unknown-model', permissionMode: 'ask', timeout: 10, capabilities: { pause: false, resume: true }, builtin: false };
  const runtime = () => new DutydeckRuntime(repos, { providers: defaultDriverProviders(), cleanupIntervalMs: 0, probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }), admitTask: async (session, input) => { await ledger.admit(session, input); refuse?.(); }, releaseTask: input => ledger.release(input), recordUsage: (session, attempt, data) => ledger.record(session, attempt, data),
    driverFactory: (_agent, _protocol, emit) => ({ start: async () => {}, resume: async () => {}, stop: async () => {}, isStopped: async () => true, interrupt: async () => {}, send: async prompt => {
      sent.push(prompt); await held; emit({ type: 'text', data: { text: 'local fixture' } }); emit({ type: 'completed', data: { stopReason: 'end_turn' } });
    } }) });
  let active = runtime(); await active.initialize([agent]);
  cleanup.push(async () => { await active.shutdown(); repos.close(); await rm(directory, { recursive: true, force: true }); });
  return { sent, refuseWith(message?: string) { refuse = message ? () => { throw new Error(message); } : undefined; }, hold() { let release!: () => void; held = new Promise(resolve => { release = resolve; }); return () => { held = undefined; release(); }; }, get repos() { return repos; }, get ledger() { return ledger; }, get runtime() { return active; },
    reopen: async () => { await active.shutdown(); repos.close(); repos = createRepositories(dbPath); ledger = new UsageLedger({ repositories: repos, backgroundLimits: { bots: { cli_a: 1 } } }); active = runtime(); await active.initialize([agent]); } };
}

describe('automatic task allowance in the real Runtime admit chain', () => {
  it('blocks a second background task, preserves replay across restart, and admits explicit work', async () => {
    const h = await fixture();
    const background = await h.runtime.start({ agentId: 'local', source: 'lark-memory', sourceId: 'cli_a:groups:memory' });
    const original = request(background, 'first');
    await h.ledger.admit(background, original);
    await h.ledger.admit(background, original);
    const result = await h.runtime.send(background.id, original.prompt, original.prompt, undefined, undefined, [], original);
    expect(result.status).toBe('completed');
    expect(await h.ledger.automaticRefusal('cli_a')).toContain('已达 1 次上限');
    expect(await h.ledger.automaticRefusal('cli_a')).toContain('已达 1 次上限');
    await expect(h.runtime.send(background.id, 'blocked')).rejects.toMatchObject({ code: 'USAGE_BACKGROUND_CAP_EXCEEDED' });
    expect(h.sent).toEqual(['first']);
    const summary = await h.ledger.summary();
    expect(summary.backgroundBudget.usage).toEqual([{ appId: 'cli_a', tasks: 1 }]);
    expect(summary.month.totals).toMatchObject({ unavailable: 1, unknownCostEntries: 1, costCoverage: 0 });
    await h.reopen();
    await h.ledger.admit(background, original);
    const replay = await h.runtime.send(background.id, original.prompt, original.prompt, undefined, undefined, [], original);
    expect(replay.id).toBe(result.id);
    const another = await h.runtime.start({ agentId: 'local', source: 'lark-decision', sourceId: 'cli_a:oc_group' });
    await expect(h.runtime.send(another.id, 'blocked-after-restart')).rejects.toMatchObject({ code: 'USAGE_BACKGROUND_CAP_EXCEEDED' });
    const explicit = await h.runtime.start({ agentId: 'local', source: 'lark', sourceId: 'cli_a:oc_group:group' });
    expect((await h.runtime.send(explicit.id, 'human request', 'human request', undefined, 'installation_owner')).status).toBe('completed');
    expect(h.sent).toEqual(['first', 'human request']);
  });

  it('covers scheduled/proactive tasks conservatively, but leaves explicit requests and root substeps alone', async () => {
    const h = await fixture();
    const session = await h.runtime.start({ agentId: 'local', source: 'lark', sourceId: 'cli_a:oc_group:group' });
    const ledger = new UsageLedger({ repositories: h.repos, backgroundLimits: { defaultMonthlyTasks: 0 }, isProactive: async () => true });
    await expect(ledger.admit(session, request(session, 'scheduled', 'schedule'))).rejects.toMatchObject({ code: 'USAGE_BACKGROUND_CAP_EXCEEDED' });
    await expect(ledger.admit(session, request(session, 'lark:cli_a:message:1'))).rejects.toMatchObject({ code: 'USAGE_BACKGROUND_CAP_EXCEEDED' });
    await expect(ledger.admit(session, request(session, 'direct'))).resolves.toBeUndefined();
    await expect(ledger.admit({ ...session, source: 'work_item' }, request(session, 'step', 'work_item'))).resolves.toBeUndefined();
    const defaultOff = new UsageLedger({ repositories: h.repos });
    await expect(defaultOff.admit(session, request(session, 'scheduled', 'schedule'))).resolves.toBeUndefined();
    expect(await defaultOff.automaticRefusal('cli_a')).toBeUndefined();
  });

  it('returns both allowances at once when a task passes the caps but is never accepted', async () => {
    const h = await fixture();
    await h.ledger.setCap({ scope: 'bot', appId: 'cli_a', monthlyTasks: 1 });
    const session = await h.runtime.start({ agentId: 'local', source: 'lark', sourceId: 'cli_a:oc_group:group' });
    const scheduled = (key: string) => h.runtime.dispatchRequest({ ...request(session, key, 'schedule'), actor: { kind: 'installation_owner', id: 'installation_owner' } });
    h.refuseWith('plugin refused');
    await expect(scheduled('first')).rejects.toThrow('plugin refused');
    h.refuseWith();
    expect((await h.ledger.summary()).caps[0]!.used.tasks).toBe(0);
    expect(await h.ledger.automaticRefusal('cli_a')).toBeUndefined();
    const accepted = await scheduled('second');
    await expect.poll(() => h.repos.execution.getTaskExecution(accepted.id)!.task.status).toBe('completed');
    // 已接收的任务不因重复的退还请求丢掉名额。
    await h.ledger.release(request(session, 'second', 'schedule'));
    expect((await h.ledger.summary()).caps[0]!.used.tasks).toBe(1);
    expect(await h.ledger.automaticRefusal('cli_a')).toContain('已达 1 次上限');
  });

  it('stops counting an automatic allowance whose task never got recorded before a restart', async () => {
    const h = await fixture();
    const session = await h.runtime.start({ agentId: 'local', source: 'lark', sourceId: 'cli_a:oc_group:group' });
    let now = new Date();
    const open = () => new UsageLedger({ repositories: h.repos, backgroundLimits: { bots: { cli_a: 1 } }, now: () => now });
    await open().admit(session, request(session, 'lost', 'schedule'));
    await h.reopen();
    expect(await open().automaticRefusal('cli_a')).toContain('已达 1 次上限');
    now = new Date(now.getTime() + 3 * 60_000);
    expect(await open().automaticRefusal('cli_a')).toBeUndefined();
    await open().admit(session, request(session, 'next', 'schedule'));
    // 过期的占用重新来过时要重新核对上限。
    await expect(open().admit(session, request(session, 'lost', 'schedule'))).rejects.toMatchObject({ code: 'USAGE_BACKGROUND_CAP_EXCEEDED' });
  });

  it('holds a task cap across concurrent dispatch, returns the slot of a queued task cancelled before submission and survives restart', async () => {
    const h = await fixture();
    await h.ledger.setCap({ scope: 'bot', appId: 'cli_a', monthlyTasks: 2 });
    const session = await h.runtime.start({ agentId: 'local', source: 'lark', sourceId: 'cli_a:oc_group:group' });
    const release = h.hold();
    const dispatched = await Promise.allSettled(['one', 'two', 'three'].map(key => h.runtime.dispatch(session.id, key, 'queue', key, undefined, 'installation_owner', key)));
    const accepted = dispatched.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
    expect(accepted).toHaveLength(2);
    expect(dispatched.find(result => result.status === 'rejected')).toMatchObject({ reason: { code: 'USAGE_CAP_EXCEEDED' } });
    await expect.poll(() => h.sent.length).toBe(1);
    const queued = accepted.find(task => h.repos.execution.getTaskExecution(task.id)!.task.status === 'queued')!;
    await h.runtime.cancelQueued(session.id, queued.id, 'installation_owner');
    const used = async () => (await h.ledger.summary()).caps[0]!.used.tasks;
    expect(await used()).toBe(1);
    const replacement = await h.runtime.dispatch(session.id, 'four', 'queue', 'four', undefined, 'installation_owner', 'four');
    expect(await used()).toBe(2);
    release();
    await expect.poll(() => h.repos.execution.getTaskExecution(replacement.id)!.task.status).toBe('completed');
    await h.reopen();
    // 同一请求重放不重复计次，也不受已用满影响；新请求仍被拒绝。
    expect((await h.runtime.dispatch(session.id, 'four', 'queue', 'four', undefined, 'installation_owner', 'four')).id).toBe(replacement.id);
    expect(await used()).toBe(2);
    await expect(h.runtime.dispatch(session.id, 'five', 'queue', 'five', undefined, 'installation_owner', 'five')).rejects.toMatchObject({ code: 'USAGE_CAP_EXCEEDED' });
  });

  it('validates explicit configuration without silently enabling a default', () => {
    expect(parseUsageBackgroundLimits()).toEqual({});
    expect(parseUsageBackgroundLimits('{"defaultMonthlyTasks":1000,"bots":{"cli_a":0}}')).toEqual({ defaultMonthlyTasks: 1000, bots: { cli_a: 0 } });
    for (const json of ['{"defaultMonthlyTasks":-1}', '{"bots":{"cli_a":1.5}}', '{"unexpected":2}']) expect(() => parseUsageBackgroundLimits(json)).toThrow();
  });
});
