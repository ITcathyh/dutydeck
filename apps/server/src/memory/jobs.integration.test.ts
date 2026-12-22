import { defaultDriverProviders } from '../driver-providers.js';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../tests/support/wait-for-defaults.js';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeCodeAdapter } from '@dutydeck/cli-adapters';
import { createRepositories, currentProcessIdentity } from '@dutydeck/storage';
import { DutydeckRuntime } from '@dutydeck/runtime';
import { agentConfigSchema, canonicalExecutionJson, DriverRecoveryError, type BoundExecutionRepository } from '@dutydeck/shared';
import { LarkMemoryError } from './model.js';
import { chatFactsKey } from '../bots/group-facts.js';
import { larkMemoryScope } from './scope.js';
import { LarkMemoryStore } from './store.js';
import { LarkMemoryProjection } from './view.js';
import { LarkMemoryPipeline, larkMemoryPipelineRules } from './pipeline.js';
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

const scope = { appId: 'app', chatId: 'groups', pool: 'groups' };
/**
 * 接管管线的运行截止计时器：只在测试调用 fire() 时到点。
 * 真实的短截止会在机器负载高时提前落在启动阶段，使用例偶发走错分支。
 */
const heldDeadlineMs = 987_654;
function holdDeadline() {
  const realSetTimeout = globalThis.setTimeout;
  let expire: (() => void) | undefined;
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (delay !== heldDeadlineMs) return realSetTimeout(callback, delay, ...args);
    expire = () => callback(...args);
    return realSetTimeout(() => {}, heldDeadlineMs).unref();
  }) as typeof setTimeout);
  cleanups.push(async () => { spy.mockRestore(); });
  return { fire: () => { if (!expire) throw new Error('运行截止计时器尚未设置'); expire(); }, restore: () => spy.mockRestore() };
}
async function harness(mode: 'legacy' | 'optimized' = 'optimized', maxInputChars = 1000000, timeoutMs?: number) {
  const dir = await mkdtemp(join(tmpdir(), 'memory-jobs-'));
  // 共享夹具每用例独立内存库（唯一连接）；restart() 只重建 Runtime/管线并复用同一 repos，投影目录仍写 dir。
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  const prompts: string[] = [];
  let execution!: BoundExecutionRepository;
  const bind = repos.execution.bind.bind(repos.execution);
  vi.spyOn(repos.execution, 'bind').mockImplementation(claim => { execution = bind(claim); return execution; });
  let reply = (_prompt: string) => ({ actions: [{ op: 'noop' }] });
  let duringSend = async () => {};
  let duringInterrupt = () => {};
  let stopConfirmed = true;
  let outputText: string | undefined;
  // 这些会话的 driver 一启动就报启动器版本变化，模拟部署后旧 ACP 会话起不来。
  const staleSessions = new Set<string>();
  const createRuntime = () => new DutydeckRuntime(repos, {
    providers: defaultDriverProviders(),
    cleanupIntervalMs: 0, workspaceRoot: join(dir, 'work'),
    probe: () => ({ protocol: 'acp', available: true, pause: false, resume: true }),
    driverFactory: (_config, _protocol, emit, _exit, sessionId) => {
      let interrupted = false, busy = false;
      return {
        isIdle: () => !busy, hasBackgroundWork: () => false,
        start: async () => { if (staleSessions.has(sessionId!)) throw new Error('ACP_LAUNCHER_VERSION_CHANGED: 旧会话启动器版本变化'); }, stop: async () => {}, isStopped: async () => stopConfirmed,
        interrupt: async () => { interrupted = true; duringInterrupt(); },
        send: async prompt => {
          busy = true;
          try {
            interrupted = false;
            prompts.push(prompt);
            await duringSend();
            emit({ type: 'text', data: { text: outputText ?? '```json\n' + JSON.stringify(reply(prompt)) + '\n```' } });
            emit({ type: 'completed', data: { stopReason: interrupted ? 'cancelled' : 'end_turn' } });
          } finally { busy = false; }
        }
      };
    }
  });
  const agents = [agentConfigSchema.parse({ id: 'agent', name: 'Agent', command: 'fake', protocol: 'acp', cwd: dir, model: 'verified-model', reasoningEffort: 'medium' })];
  const runtime = createRuntime();
  await runtime.initialize(agents);
  const config = { appId: 'app', memoryEnabled: true, memoryAutoExtract: false, defaultAgentId: 'agent' } as any;
  await repos.config.set('lark.bots', JSON.stringify([config]));
  await repos.config.set('token_efficiency', JSON.stringify({ mode, memoryProfiles: [{ agentId: 'agent', protocol: 'acp', model: 'verified-model', reasoningEffort: 'medium', maxInputChars, verificationRef: 'test_fixture_only' }] }));
  const store = new LarkMemoryStore(repos.config);
  const projection = new LarkMemoryProjection(store, join(dir,'memory'));
  const createPipeline = (timeoutMs?: number, current = runtime) => new LarkMemoryPipeline({ runtime: current, timeoutMs, repos: { execution: repos.execution }, jobs: repos.memoryJobs, policyConfig: repos.config, controlActorId: 'installation_owner', store, projection, readConfig: async () => JSON.parse((await repos.config.get('lark.bots'))!)[0], log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
  const pipeline = createPipeline(timeoutMs);
  cleanups.push(async () => { await runtime.shutdown(); repos.close(); await rm(dir,{ recursive: true, force: true }); });
  await store.add(scope, { content: '保留完整来源和日期。', source: 'extraction', topic: 'general', chatId: 'other', taskId: 'evidence' });
  // 模拟部署重启：旧 runtime 关掉，同一个库上起新 runtime 和新管线。
  const restart = async () => {
    await runtime.shutdown();
    const next = createRuntime(); await next.initialize(agents);
    cleanups.unshift(() => next.shutdown());
    return { runtime: next, pipeline: createPipeline(undefined, next) };
  };
  return { repos, runtime, store, projection, pipeline, execution: () => execution, setStopConfirmed: (value: boolean) => { stopConfirmed = value; }, createPipeline, restart, staleSessions, prompts, setOutputText: (value?: string) => { outputText = value; }, setReply: (value: typeof reply) => { reply = value; }, setDuringSend: (value: typeof duringSend) => { duringSend = value; }, setDuringInterrupt: (value: typeof duringInterrupt) => { duringInterrupt = value; } };
}
it('consumes verified blank completed turns so the next extraction reaches useful material', async () => {
  const h = await harness();
  const session = await h.runtime.start({ agentId: 'agent' });
  const taskIds: string[] = [];
  // Seed already-confirmed historical receipts through the real ledger. Current
  // Runtime intentionally rejects new turns with only whitespace as failed.
  const x = h.execution();
  const historical = { id: 'historical-blank', runId: 'historical-run', agentId: 'agent', cwd: join(session.cwd, 'historical'), state: 'idle' as const, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await mkdir(historical.cwd);
  x.createSession(historical);
  const fence = { sessionId: historical.id, runId: historical.runId };
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  for (let i = 0; i < 12; i++) {
    const prompt = `historical-blank-${i}`;
    const input = { version: 2 as const, prompt, executionContext: { agentPrompt: prompt }, contentSources: [], executionOptions: { permissionMode: 'ask' as const } };
    const task = x.acceptTask(fence, { version: 1, namespace: 'runtime', key: String(i), sessionId: historical.id, actor: { kind: 'unspecified' }, prompt, mode: 'queue', skills: [], options: {}, sources: [], sourcePayload: null }, { ...input, digest: digest(canonicalExecutionJson(input)) }, 'back').task!;
    let attempt = x.claimNext(fence)!.attempt!;
    const af = () => ({ ...fence, taskId: task.id, attemptId: attempt.attemptId, expectedRevision: attempt.revision });
    const submissionId = `historical-submission-${i}`;
    attempt = x.markSubmissionPending(af(), { submissionId, inputDigest: digest(prompt), resourceRefs: [], authorizationRefs: [] }).attempt!;
    x.appendEvent(af(), { id: `historical-output-${i}`, type: 'text', data: { text: ' \n ' } });
    x.settleAttempt(af(), `historical-settlement-${i}`, { kind: 'driver_result', submissionId, outcome: 'completed', outputDigest: digest(' \n '), stopReason: 'end_turn', complete: true });
    expect(h.repos.execution.getTaskExecution(task.id)?.task.status).toBe('completed'); taskIds.push(task.id);
    await h.pipeline.onTurnCompleted(scope, { sessionId: historical.id, taskId: task.id, senderKind: 'human' });
  }
  const useful = await h.runtime.send(session.id, 'Useful material');
  await h.pipeline.onTurnCompleted(scope, { sessionId: session.id, taskId: useful.id, senderKind: 'human' });
  h.setReply(() => ({ facts: [] } as any));
  h.prompts.length = 0;
  expect(await h.pipeline.runExtraction(scope)).toMatchObject({ ok: true });
  expect((await h.store.getState(scope)).pendingTurns?.map(turn => turn.taskId)).toEqual([useful.id]);
  expect((await h.repos.memoryJobs.listScope(scope))[0].receipt?.consumedTaskIds).toEqual(taskIds);
  expect(h.prompts).toHaveLength(0);
  expect(await h.pipeline.runExtraction(scope)).toMatchObject({ ok: true });
  expect((await h.store.getState(scope)).pendingTurns).toEqual([]);
  expect(h.prompts).toHaveLength(1); expect(h.prompts[0]).toContain('Useful material');
});

it('uses a new job for seven pending turns after a terminal preflight failure and applies once across restart', async () => {
  const h = await harness('legacy');
  const session = await h.runtime.start({ agentId: 'agent' });
  const oldAnswer = '第一行  \n第二行 \n第三行  \n第四行 \n结论保留 \t';
  const turns = [];
  for (let i = 0; i < 7; i++) {
    h.setOutputText(i === 0 ? oldAnswer : `第 ${i + 1} 轮回答`);
    const source = await h.runtime.send(session.id, `第 ${i + 1} 轮问题`);
    expect(source.status).toBe('completed');
    const turn = { sessionId: session.id, taskId: source.id, senderKind: 'human' as const };
    turns.push(turn);
    await h.pipeline.onTurnCompleted(scope, turn);
  }
  const ids = turns.map(turn => turn.taskId);
  h.setOutputText();
  h.prompts.length = 0;
  const writeInput = createClaudeCodeAdapter().writeInput;
  const reachedViewport = new Error('reached viewport reservation after preflight');
  const backend = { write: vi.fn(), beginExpandedInput: vi.fn(async () => { throw reachedViewport; }) };
  const create = h.repos.memoryJobs.create.bind(h.repos.memoryJobs);
  // Persist the equivalent of a job frozen by the previous version, with raw answer lines.
  vi.spyOn(h.repos.memoryJobs, 'create').mockImplementationOnce(async job => {
    const input = job.input as { prompt: string };
    const legacyAnswer = input.prompt.match(/回答：\n\[逐行 JSON 字符串[^\n]+\n(?:".*"\n)+/);
    expect(legacyAnswer).toBeTruthy();
    input.prompt = input.prompt.replace(legacyAnswer![0], () => `回答：${oldAnswer.trimEnd()}\n`);
    job.inputDigest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    await create(job);
  });
  h.setDuringSend(async () => { await writeInput(backend, h.prompts.at(-1)!); });
  expect(await h.pipeline.runExtraction(scope)).toMatchObject({ ok: false, error: 'MEMORY_RUN_FAILED' });
  const [failed] = await h.repos.memoryJobs.listScope(scope);
  expect(failed).toMatchObject({ state: 'failed', kind: 'extraction' });
  const [oldTask] = await h.runtime.getTasks(failed!.sessionId);
  expect(h.repos.execution.getTaskExecution(oldTask!.id)?.currentAttempt).toMatchObject({
    state: 'settled', submissionState: 'intent_recorded', outcome: 'failed', settlement: { kind: 'not_submitted' }
  });
  expect(backend.beginExpandedInput).not.toHaveBeenCalled();
  expect(await h.repos.memoryJobs.findUnsettled(scope)).toBeUndefined();
  expect((await h.store.getState(scope)).pendingTurns?.map(turn => turn.taskId)).toEqual(ids);
  const extractionFailedAt = (await h.store.getState(scope)).lastFailureAt?.extraction;
  expect(extractionFailedAt).toBeDefined();

  h.setDuringSend(async () => {});
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok: true });
  expect((await h.store.getState(scope)).lastFailureAt?.extraction).toBe(extractionFailedAt);

  h.setDuringSend(async () => {
    await expect(writeInput(backend, h.prompts.at(-1)!)).rejects.toBe(reachedViewport);
    const frozen = (await h.repos.memoryJobs.findUnsettled(scope))!;
    const input = frozen.input as { prompt: string; materials: Array<{ answer: string }> };
    expect(input.materials[0]?.answer).toBe(oldAnswer);
    expect(frozen.inputDigest).toBe(createHash('sha256').update(JSON.stringify(input)).digest('hex'));
    expect(frozen.requests[0]).toMatchObject({ prompt: input.prompt, sourcePayload: { inputDigest: frozen.inputDigest } });
    expect([...input.prompt.matchAll(/^### 轮次 (.+)$/gm)].map(match => match[1])).toEqual(ids);
  });
  h.setReply(() => ({ facts: ids.map((evidence, i) => ({ content: `团队约定 ${i + 1}`, topic: 'general', evidence })) } as any));
  vi.spyOn(h.projection, 'writeVerified').mockResolvedValueOnce(false);
  expect(await h.pipeline.runExtraction(scope)).toMatchObject({ ok: false, error: 'MEMORY_PROJECTION_FAILED' });
  const applied = (await h.repos.memoryJobs.findUnsettled(scope))!;
  expect(applied.id).not.toBe(failed!.id);
  expect(applied.requests[0]?.key).not.toBe(failed!.requests[0]?.key);
  expect(applied).toMatchObject({ state: 'applied', receipt: { consumedTaskIds: ids } });
  expect((await h.store.getState(scope)).lastFailureAt?.extraction).toBeUndefined();
  expect(backend.beginExpandedInput).toHaveBeenCalledOnce();
  expect(backend.write).not.toHaveBeenCalled();
  const entries = await h.store.list(scope);
  expect(entries.filter(entry => ids.includes(entry.taskId!)).map(entry => entry.taskId).sort()).toEqual([...ids].sort());

  const restarted = await h.restart();
  await restarted.pipeline.recoverJobs(scope.appId);
  for (const turn of turns) {
    expect(await h.repos.memoryJobs.isConsumed(scope, turn.taskId)).toBe(true);
    await restarted.pipeline.onTurnCompleted(scope, turn);
  }
  expect((await h.store.getState(scope)).pendingTurns).toEqual([]);
  expect(await h.store.list(scope)).toEqual(entries);
  // Settled receipts retain just the entry IDs after the projection is verified.
  const result = applied.receipt!.result as { added: Array<{ id: string }> };
  expect((await h.repos.memoryJobs.get(scope, applied.id))?.receipt).toEqual({
    ...applied.receipt, result: { ...result, added: result.added.map(({ id }) => ({ id })) }
  });
  expect(await h.repos.memoryJobs.get(scope, failed!.id)).toEqual(failed);
  expect(h.prompts.filter(prompt => prompt.includes('后台提取'))).toHaveLength(2);
});

it('retains the same extraction request and unconsumed turn when submission becomes unknown', async () => {
  const h = await harness();
  const session = await h.runtime.start({ agentId: 'agent' });
  const source = await h.runtime.send(session.id, '待提取材料');
  await h.pipeline.onTurnCompleted(scope, { sessionId: session.id, taskId: source.id, senderKind: 'human' });
  h.prompts.length = 0;
  h.setDuringSend(async () => { throw new DriverRecoveryError('fixture lost input confirmation', 'DRIVER_INPUT_UNCONFIRMED'); });
  expect(await h.pipeline.runExtraction(scope)).toMatchObject({ ok: false, error: 'MEMORY_RECOVERY_REQUIRED' });
  const pending = (await h.repos.memoryJobs.findUnsettled(scope))!;
  expect(pending).toMatchObject({ kind: 'extraction', state: 'running', requests: [expect.any(Object)] });
  const [task] = await h.runtime.getTasks(pending.sessionId);
  expect(task?.status).toBe('reconcile_required');
  expect(await h.pipeline.runExtraction(scope)).toMatchObject({ ok: false, error: 'MEMORY_RECOVERY_REQUIRED' });
  expect(await h.repos.memoryJobs.listScope(scope)).toEqual([
    expect.objectContaining({ id: pending.id, sessionId: pending.sessionId, inputDigest: pending.inputDigest, input: pending.input, requests: pending.requests })
  ]);
  expect(h.prompts).toHaveLength(1);
  expect(await h.repos.memoryJobs.isConsumed(scope, source.id)).toBe(false);
  expect((await h.store.getState(scope)).pendingTurns?.map(turn => turn.taskId)).toEqual([source.id]);
});

it.each(['legacy','optimized'] as const)('%s jobs apply noop receipts and choose their frozen session lifecycle', async mode => {
  const h = await harness(mode);
  const list = vi.spyOn(h.runtime, 'listSessions'), get = vi.spyOn(h.runtime, 'getSession');
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok: true });
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok: true });
  const jobs = await h.repos.memoryJobs.listScope(scope);
  expect(jobs).toHaveLength(2);
  expect(jobs.every(job => job.state === 'settled' && job.receipt?.appliedJobId === job.id)).toBe(true);
  expect(new Set(jobs.map(job => job.sessionId)).size).toBe(mode === 'legacy' ? 1 : 2);
  expect(h.prompts).toHaveLength(2);
  expect(list).toHaveBeenCalledTimes(2); // One migration safety scan per new job.
  expect(get.mock.calls.map(([id]) => id)).toEqual(jobs.flatMap(job => mode === 'optimized' ? [job.sessionId, job.sessionId] : [job.sessionId]));
  if (mode === 'optimized') for (const job of jobs) expect((await h.repos.sessions.get(job.sessionId))?.archivedAt).toBeTruthy();
  if (mode === 'optimized') { expect(h.prompts[0]).toContain('"chatId":"other"'); expect(h.prompts[0].split('保留完整来源和日期。')).toHaveLength(2); }
});
it('uses compatibility before dispatch when the verified input range is insufficient', async () => {
  const h = await harness('optimized',1);
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok: true });
  expect((await h.repos.memoryJobs.listScope(scope))[0]).toMatchObject({ mode: 'compatible', compatibilityReason: 'input_outside_verified_range' });
});
it('starts a new compatible session after restart instead of resuming one the new launcher cannot start', async () => {
  const h = await harness('legacy');
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok: true });
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok: true });
  const before = new Set((await h.repos.memoryJobs.listScope(scope)).map(job => job.sessionId));
  expect(before.size).toBe(1);
  const [old] = before;
  h.staleSessions.add(old);
  const { pipeline } = await h.restart();
  expect(await pipeline.runConsolidation(scope)).toMatchObject({ ok: true });
  expect(await pipeline.runConsolidation(scope)).toMatchObject({ ok: true });
  const after = (await h.repos.memoryJobs.listScope(scope)).map(job => job.sessionId).filter(id => !before.has(id));
  expect(after).toHaveLength(2);
  expect(new Set(after).size).toBe(1);
});
it.each(['ignore','authorization'] as const)('refuses a completed result after %s changes', async kind => {
  const h = await harness();
  const entry = (await h.store.list(scope))[0]!;
  h.setReply(() => ({ actions: [{ op: 'retire', id: entry.id }] } as any));
  h.setDuringSend(async () => { if (kind === 'ignore') await h.store.addIgnoreRule(scope,{ text:'禁止环境事实' }); else await h.repos.config.set('lark.bots','[]'); });
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok:false, error: kind === 'ignore' ? 'MEMORY_CONCURRENT_CHANGE' : 'MEMORY_DISABLED' });
  expect((await h.store.list(scope)).map(item => item.id)).toContain(entry.id);
  expect((await h.repos.memoryJobs.listScope(scope))[0].receipt).toBeUndefined();
});
it('rebuilds projection after commit without invoking the model or applying twice', async () => {
  const h = await harness();
  const list = vi.spyOn(h.runtime, 'listSessions'), get = vi.spyOn(h.runtime, 'getSession');
  const write = vi.spyOn(h.projection,'writeVerified').mockResolvedValueOnce(false);
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ error:'MEMORY_PROJECTION_FAILED' });
  const applied = (await h.repos.memoryJobs.listScope(scope))[0]; expect(applied.state).toBe('applied');
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok:true });
  expect(h.prompts).toHaveLength(1); expect(write).toHaveBeenCalledTimes(2);
  expect((await h.repos.memoryJobs.listScope(scope))[0].state).toBe('settled');
  expect(list).toHaveBeenCalledOnce();
  expect(get.mock.calls).toEqual([[applied.sessionId], [applied.sessionId]]);
  expect((await h.repos.sessions.get(applied.sessionId))?.archivedAt).toBeTruthy();
});
it('recovers uncertain dispatch by looking up the same accepted request', async () => {
  const h = await harness();
  const original = h.runtime.dispatchRequest.bind(h.runtime);
  vi.spyOn(h.runtime,'dispatchRequest').mockImplementationOnce(async (...args) => { await original(...args); throw new Error('reply lost'); });
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok:false });
  await vi.waitFor(async () => expect((await h.runtime.getTasks((await h.repos.memoryJobs.listScope(scope))[0].sessionId))[0].status).toBe('completed'));
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok:true });
  expect(h.prompts).toHaveLength(1);
});
it('recovers a lost startup reply using the same session', async () => {
  const h = await harness();
  const list = vi.spyOn(h.runtime, 'listSessions'), get = vi.spyOn(h.runtime, 'getSession');
  const original = h.runtime.startMemorySession.bind(h.runtime);
  vi.spyOn(h.runtime,'startMemorySession').mockImplementationOnce(async (...args) => { await original(...args); throw new Error('start reply lost'); });
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok:false });
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok:true });
  const [job] = await h.repos.memoryJobs.listScope(scope);
  expect(list).toHaveBeenCalledOnce();
  expect(get.mock.calls).toEqual([[job.sessionId], [job.sessionId], [job.sessionId]]);
  expect((await h.repos.sessions.list()).filter(session => session.source === 'lark-memory')).toHaveLength(1);
  expect(h.prompts).toHaveLength(1);
});
it('archives an isolated failed job using only the known session lookup', async () => {
  const h = await harness();
  const list = vi.spyOn(h.runtime, 'listSessions'), get = vi.spyOn(h.runtime, 'getSession');
  h.setOutputText('not a JSON result');
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok: false, error: 'MEMORY_AGENT_OUTPUT_INVALID' });
  const [job] = await h.repos.memoryJobs.listScope(scope);
  expect(job).toMatchObject({ state: 'failed', error: 'MEMORY_AGENT_OUTPUT_INVALID' });
  expect(list).toHaveBeenCalledOnce();
  expect(get.mock.calls).toEqual([[job.sessionId], [job.sessionId]]);
  expect((await h.repos.sessions.get(job.sessionId))?.archivedAt).toBeTruthy();
});
it('fails a frozen job whose memory Agent was deleted so the pool can admit a new job', async () => {
  const h = await harness();
  const create = h.repos.memoryJobs.create.bind(h.repos.memoryJobs);
  const listAgents = vi.spyOn(h.runtime, 'listAgents');
  vi.spyOn(h.repos.memoryJobs, 'create').mockImplementationOnce(async job => { await create(job); listAgents.mockResolvedValue([]); });
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok:false, error:'MEMORY_AGENT_NOT_FOUND' });
  expect(await h.repos.memoryJobs.listScope(scope)).toMatchObject([{ state:'failed', error:'MEMORY_AGENT_NOT_FOUND' }]);
  expect(h.prompts).toHaveLength(0);
  listAgents.mockRestore();
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok:true });
  expect((await h.repos.memoryJobs.listScope(scope)).map(job => job.state).sort()).toEqual(['failed','settled']);
});
it('gives up a frozen job after repeated unreadable results without resubmitting it', async () => {
  const h = await harness();
  vi.spyOn(h.pipeline as any, 'readOutput').mockRejectedValue(new LarkMemoryError('MEMORY_RESULT_UNAVAILABLE', 'unreadable', 502));
  for (let run = 1; run < larkMemoryPipelineRules.jobRetryLimit; run++) {
    expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok:false, error:'MEMORY_RESULT_UNAVAILABLE' });
    expect(await h.repos.memoryJobs.listScope(scope)).toMatchObject([{ state:'running', failures:run }]);
  }
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok:false, error:'MEMORY_RESULT_UNAVAILABLE' });
  const [job] = await h.repos.memoryJobs.listScope(scope);
  expect(job).toMatchObject({ state:'failed', error:'MEMORY_RESULT_UNAVAILABLE' });
  expect(job.requests).toHaveLength(1);
  expect(h.prompts).toHaveLength(1);
  expect((await h.repos.sessions.get(job.sessionId))?.archivedAt).toBeTruthy();
});
it('keeps a recovery hold on the frozen job no matter how often it is retried', async () => {
  const h = await harness();
  vi.spyOn(h.pipeline as any, 'readOutput').mockRejectedValue(new LarkMemoryError('MEMORY_RECOVERY_REQUIRED', 'held', 409));
  for (let run = 0; run <= larkMemoryPipelineRules.jobRetryLimit; run++) expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok:false, error:'MEMORY_RECOVERY_REQUIRED' });
  const [job] = await h.repos.memoryJobs.listScope(scope);
  expect(job.state).toBe('running');
  expect(job.failures).toBeUndefined();
  expect(h.prompts).toHaveLength(1);
});
it('refuses a missing frozen compatible session without scanning or starting another session', async () => {
  const h = await harness('legacy');
  // Older frozen compatible jobs may refer to a non-stable session id.
  const create = h.repos.memoryJobs.create.bind(h.repos.memoryJobs);
  vi.spyOn(h.repos.memoryJobs, 'create').mockImplementationOnce(job => {
    job.sessionId = 'missing_compatible_session';
    return create(job);
  });
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok: false, error: 'MEMORY_RECOVERY_REQUIRED' });
  const list = vi.spyOn(h.runtime, 'listSessions'), get = vi.spyOn(h.runtime, 'getSession');
  const start = vi.spyOn(h.runtime, 'startMemorySession'); start.mockClear();
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok: false, error: 'MEMORY_RECOVERY_REQUIRED' });
  expect(list).not.toHaveBeenCalled();
  expect(get).toHaveBeenCalledExactlyOnceWith('missing_compatible_session');
  expect(start).not.toHaveBeenCalled();
  expect(h.prompts).toHaveLength(0);
  expect(await h.repos.memoryJobs.listScope(scope)).toHaveLength(1);
});
it('reattaches the full snapshot and candidate actions for the second correction', async () => {
  const h = await harness(); let round = 0;
  h.setReply(() => ++round === 1 ? ({ actions:[{ op:'retire',id:'invalid' }] } as any) : { actions:[{ op:'noop' }] });
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok:true });
  expect(h.prompts).toHaveLength(2); expect(h.prompts[1]).toContain('上一版候选动作'); expect(h.prompts[1]).toContain('保留完整来源和日期。');
  expect((await h.repos.memoryJobs.listScope(scope))[0].requests).toHaveLength(2);
});
it.each(['legacy','optimized'] as const)('%s extraction consumes only frozen readable turns and protects them from queue trimming', async mode => {
  const h = await harness(mode);
  const userSession = await h.runtime.start({ agentId:'agent' });
  const source = await h.runtime.send(userSession.id,'团队固定使用中文。');
  h.prompts.length = 0;
  await h.store.updateState(scope,{ pendingTurns:[{ sessionId:userSession.id, taskId:source.id, completedAt:new Date().toISOString(), senderKind:'human', senderId:'person', sourceMessageId:'message' }], turnsSinceExtraction:1 });
  h.setReply(() => ({ facts:[{ content:'团队用中文交流。',topic:'general',evidence:source.id }] } as any));
  h.setDuringSend(async () => {
    for (let index=0; index<30; index++) await h.pipeline.onTurnCompleted(scope,{ sessionId:userSession.id,taskId:`new_${index}`,senderKind:'human' });
    expect((await h.store.getState(scope)).pendingTurns?.some(turn => turn.taskId === source.id)).toBe(true);
  });
  expect(await h.pipeline.runExtraction(scope)).toMatchObject({ ok:true,added:1 });
  expect((await h.store.list(scope)).some(entry => entry.taskId === source.id)).toBe(true);
  const state = await h.store.getState(scope);
  expect(state.pendingTurns?.map(turn => turn.taskId)).toEqual(Array.from({ length:24 },(_,index) => `new_${index+6}`));
  expect(state.turnsSinceExtraction).toBe(24);
  expect((await h.repos.memoryJobs.listScope(scope))[0].receipt?.consumedTaskIds).toEqual([source.id]);
  await h.pipeline.onTurnCompleted(scope,{ sessionId:userSession.id,taskId:source.id,senderKind:'human' });
  expect((await h.store.getState(scope)).pendingTurns?.map(turn => turn.taskId)).not.toContain(source.id);
  expect((await h.store.getState(scope)).turnsSinceExtraction).toBe(24);
});
it('preserves unreadable pending inputs and creates no pretend successful job', async () => {
  const h = await harness();
  await h.store.updateState(scope,{ pendingTurns:[{ sessionId:'missing',taskId:'missing',completedAt:new Date().toISOString() }],turnsSinceExtraction:1 });
  expect(await h.pipeline.runExtraction(scope)).toMatchObject({ ok:false,error:'MEMORY_RESULT_UNAVAILABLE' });
  expect((await h.store.getState(scope)).pendingTurns?.map(turn => turn.taskId)).toEqual(['missing']);
  expect(await h.repos.memoryJobs.listScope(scope)).toEqual([]);
});
it('requires the explicitly supplied installation owner and does not derive it from job scope', async () => {
  const h = await harness();
  (h.pipeline as any).options.controlActorId = undefined;
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok:false,error:'MEMORY_ACTOR_REQUIRED' });
  expect(await h.repos.memoryJobs.listScope(scope)).toEqual([]);
  expect(h.prompts).toHaveLength(0);
});
it('blocks migration when an old session has unknown execution', async () => {
  const h = await harness();
  const old = await h.runtime.start({ agentId:'agent',source:'lark-memory',sourceId:'app:groups:memory',permissionMode:'deny-all' });
  const list = vi.spyOn(h.runtime, 'listSessions'), get = vi.spyOn(h.runtime, 'getSession');
  vi.spyOn(h.runtime,'getSessionTaskRecovery').mockImplementation(async id => id === old.id ? [{ taskId:'unknown',status:'reconcile_required',blockers:[] }] as any : []);
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok:false,error:'MEMORY_RECOVERY_REQUIRED' });
  expect(await h.repos.memoryJobs.listScope(scope)).toEqual([]);
  expect(h.prompts).toHaveLength(0);
  expect(list).toHaveBeenCalledOnce();
  expect(get).not.toHaveBeenCalled();
});
it('startup recovery finishes a committed receipt without any due counter', async () => {
  const h = await harness();
  vi.spyOn(h.projection,'writeVerified').mockResolvedValueOnce(false);
  await h.pipeline.runConsolidation(scope);
  expect((await h.store.getState(scope)).turnsSinceConsolidation).toBe(0);
  await h.pipeline.recoverJobs(scope.appId);
  expect((await h.repos.memoryJobs.listScope(scope))[0].state).toBe('settled');
  expect(h.prompts).toHaveLength(1);
});
it.each([{ protocol:'pty-cli' },{ reasoningEffort:'high' },{ model:'unmatched' }])('uses compatibility for an unverified actual model/adapter profile: %j', async patch => {
  const h = await harness();
  await h.repos.config.set('token_efficiency',JSON.stringify({ mode:'optimized',memoryProfiles:[{ agentId:'agent',protocol:'acp',model:'verified-model',reasoningEffort:'medium',maxInputChars:1000000,verificationRef:'test_fixture_only',...patch }] }));
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok:true });
  expect((await h.repos.memoryJobs.listScope(scope))[0]).toMatchObject({ mode:'compatible',compatibilityReason:'unverified_capacity' });
});
it('does not repeat rejected credentials in the correction prompt', async () => {
  const h = await harness(); const entry = (await h.store.list(scope))[0]!; let round=0;
  h.setReply(() => ++round === 1 ? ({ actions:[{ op:'update',id:entry.id,content:'token: sk-live-AbCdEfGh12345678901234567890' }] } as any) : { actions:[{ op:'noop' }] });
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok:true });
  expect(h.prompts).toHaveLength(2);
  expect(h.prompts[1]).not.toContain('sk-live-AbCdEfGh12345678901234567890');
  expect(h.prompts[1]).toContain('[疑似凭据已移除]');
});
it('freezes the prompt policy version across a global policy change and a correction', async () => {
  const h = await harness(); let round=0;
  h.setReply(() => ++round === 1 ? ({ actions:[{ op:'retire',id:'invalid' }] } as any) : { actions:[{ op:'noop' }] });
  h.setDuringSend(async () => { await h.repos.config.set('token_efficiency',JSON.stringify({ mode:'legacy',memoryProfiles:[] })); });
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok:true });
  const job = (await h.repos.memoryJobs.listScope(scope))[0];
  expect((job.input as any).promptPolicyVersion).toBe('optimized-v1');
  expect(job.requests.map(request => (request.sourcePayload as any).promptPolicyVersion)).toEqual(['optimized-v1','optimized-v1']);
  expect(job.mode).toBe('isolated');
});
it.each(['model','reasoningEffort'] as const)('uses compatibility when the actual %s is an unbound CLI default', async field => {
  const h = await harness();
  const agent = (await h.repos.agents.get('agent'))!;
  await h.repos.agents.save({ ...agent, [field]: undefined });
  const profile = { agentId:'agent',protocol:'acp',model:'verified-model',reasoningEffort:'medium',maxInputChars:1000000,verificationRef:'test_fixture_only', [field]:undefined };
  await h.repos.config.set('token_efficiency',JSON.stringify({ mode:'optimized',memoryProfiles:[profile] }));
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok:true });
  expect((await h.repos.memoryJobs.listScope(scope))[0]).toMatchObject({ mode:'compatible',compatibilityReason:'unresolved_model_configuration' });
});
it('does not enqueue a consumed completion when apply commits after the early receipt read', async () => {
  const h = await harness();
  const userSession = await h.runtime.start({ agentId:'agent' });
  const source = await h.runtime.send(userSession.id,'团队固定使用中文。');
  await h.store.updateState(scope,{ pendingTurns:[{ sessionId:userSession.id,taskId:source.id,completedAt:new Date().toISOString(),senderKind:'human' }],turnsSinceExtraction:1 });
  h.setReply(() => ({ facts:[{ content:'团队用中文交流。',topic:'general',evidence:source.id }] } as any));
  let allowSend!: () => void;
  let running!: () => void;
  const allowed = new Promise<void>(resolve => { allowSend=resolve; });
  const started = new Promise<void>(resolve => { running=resolve; });
  h.setDuringSend(async () => { running(); await allowed; });
  const extraction = h.pipeline.runExtraction(scope);
  await started;
  const read = h.repos.memoryJobs.isConsumed.bind(h.repos.memoryJobs);
  vi.spyOn(h.repos.memoryJobs,'isConsumed').mockImplementationOnce(async (target,taskId) => {
    const consumedBeforeApply = await read(target,taskId);
    expect(consumedBeforeApply).toBe(false);
    allowSend();
    expect(await extraction).toMatchObject({ ok:true,added:1 });
    return consumedBeforeApply;
  });
  await h.pipeline.onTurnCompleted(scope,{ sessionId:userSession.id,taskId:source.id,senderKind:'human' });
  expect(await read(scope,source.id)).toBe(true);
  expect((await h.store.getState(scope)).pendingTurns).toEqual([]);
  expect((await h.store.getState(scope)).turnsSinceExtraction).toBe(0);
});
it.each([true,false])('handles old completed extraction with an unreconciled running claim: %s', async legacyRunning => {
  const h = await harness();
  const userSession = await h.runtime.start({ agentId:'agent' });
  const source = await h.runtime.send(userSession.id,'团队固定使用中文。');
  h.setReply(() => ({ facts:[{ content:'团队用中文交流。',topic:'general',evidence:source.id }] } as any));
  const oldSession = await h.runtime.start({ agentId:'agent',source:'lark-memory',sourceId:'app:groups:memory',permissionMode:'deny-all' });
  const oldTask = await h.runtime.send(oldSession.id,'旧后台提取');
  expect(oldTask.status).toBe('completed');
  await h.store.add(scope,{ content:'团队用中文交流。',topic:'general',source:'extraction',taskId:source.id,sessionId:oldSession.id });
  await h.store.updateState(scope,{ pendingTurns:[{ sessionId:userSession.id,taskId:source.id,completedAt:new Date().toISOString(),senderKind:'human' }],turnsSinceExtraction:1,
    running: legacyRunning ? { kind:'extraction',sessionId:oldSession.id,token:'legacy-claim',startedAt:'2000-01-01T00:00:00.000Z' } : undefined });
  h.prompts.length=0;
  const before = await h.store.getState(scope);
  if (legacyRunning) {
    await expect(h.pipeline.runExtraction(scope)).rejects.toMatchObject({ code:'MEMORY_RECOVERY_REQUIRED' });
    expect(await h.store.getState(scope)).toEqual(before);
    expect(await h.repos.memoryJobs.listScope(scope)).toEqual([]);
    expect(h.prompts).toHaveLength(0);
  } else {
    expect(await h.pipeline.runExtraction(scope)).toMatchObject({ ok:true });
    expect((await h.store.getState(scope)).pendingTurns).toEqual([]);
    expect(h.prompts).toHaveLength(1);
    expect((await h.repos.memoryJobs.listScope(scope))[0].receipt?.consumedTaskIds).toEqual([source.id]);
  }
});

it('replaces a dead owner claim that exited before freezing its job', async () => {
  const h = await harness();
  const userSession = await h.runtime.start({ agentId:'agent' });
  const source = await h.runtime.send(userSession.id,'团队固定使用中文。');
  h.setReply(() => ({ facts:[{ content:'团队用中文交流。',topic:'general',evidence:source.id }] } as any));
  const dead = { ...currentProcessIdentity(), boot: 'previous-boot' };
  await h.store.updateState(scope,{ pendingTurns:[{ sessionId:userSession.id,taskId:source.id,completedAt:new Date().toISOString(),senderKind:'human' }],turnsSinceExtraction:1,
    running:{ kind:'extraction',token:'orphan-claim',owner:dead,startedAt:new Date().toISOString() } });
  h.prompts.length=0;
  expect(await h.pipeline.runExtraction(scope)).toMatchObject({ ok:true });
  expect((await h.store.getState(scope)).running).toBeUndefined();
  expect((await h.store.getState(scope)).pendingTurns).toEqual([]);
  expect(h.prompts).toHaveLength(1);
  const jobs = await h.repos.memoryJobs.listScope(scope);
  expect(jobs).toHaveLength(1);
  expect(jobs[0]).toMatchObject({ state:'settled' });
  expect(jobs[0].claimToken).not.toBe('orphan-claim');
});

it('recognizes the recovered receipt claim after settling crashes before releasing running', async () => {
  const h = await harness();
  vi.spyOn(h.projection,'writeVerified').mockResolvedValueOnce(false);
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ error:'MEMORY_PROJECTION_FAILED' });
  const applied = (await h.repos.memoryJobs.listScope(scope))[0];
  expect(applied.state).toBe('applied');
  // Leave the real SQLite running marker as if the process exited after settlement.
  vi.spyOn(h.pipeline as any,'release').mockResolvedValueOnce(undefined);
  await h.pipeline.recoverJobs(scope.appId);
  const settled = (await h.repos.memoryJobs.listScope(scope))[0];
  const running = (await h.store.getState(scope)).running!;
  expect(settled.state).toBe('settled');
  expect(running.token).not.toBe(applied.claimToken);
  expect(settled.claimToken).toBe(running.token);
  expect(settled.receipt).toEqual(applied.receipt);
  expect(await h.repos.memoryJobs.hasClaim(scope,running.token)).toBe(true);
  expect(h.prompts).toHaveLength(1);
  await h.store.updateState(scope,{ running:{ ...running,owner:undefined,startedAt:'2000-01-01T00:00:00Z' } });
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok:true });
  expect((await h.store.getState(scope)).running).toBeUndefined();
  expect(await h.repos.memoryJobs.listScope(scope)).toHaveLength(2);
  expect(h.prompts).toHaveLength(2);
});

it('bounds a late accepted dispatch, retains the original job, and confirms timeout cleanup through the runtime', async () => {
  const h = await harness('legacy', 1000000, heldDeadlineMs);
  const deadline = holdDeadline();
  const original = (await h.store.list(scope))[0]!;
  h.setReply(() => ({ actions: [{ op: 'retire', id: original.id }] } as any));
  let releaseReply!: () => void;
  const reply = new Promise<void>(resolve => { releaseReply = resolve; });
  h.setDuringSend(() => reply);
  h.setDuringInterrupt(() => releaseReply());
  let releaseDispatch!: () => void;
  const dispatchReply = new Promise<void>(resolve => { releaseDispatch = resolve; });
  const dispatch = h.runtime.dispatchRequest.bind(h.runtime);
  const delayed = vi.spyOn(h.runtime, 'dispatchRequest').mockImplementation(async (...args) => {
    const accepted = await dispatch(...args);
    // 请求已被运行时接受、回执还没回来时到期，这正是要覆盖的迟到派发。
    deadline.fire();
    await dispatchReply;
    return accepted;
  });
  const interrupt = vi.spyOn(h.runtime, 'interrupt');
  try {
    expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ error: 'MEMORY_RUN_TIMEOUT' });
    const [job] = await h.repos.memoryJobs.listScope(scope);
    expect(job).toMatchObject({ state: 'running', requests: [expect.any(Object)] });
    expect((await h.store.getState(scope)).running).toBeDefined();
    expect(await h.pipeline.requestConsolidation(scope)).toBe('running');
    deadline.restore();
    releaseDispatch();
    await vi.waitFor(async () => expect((await h.store.getState(scope)).running).toBeUndefined(), { timeout: 10_000 });
    expect(delayed).toHaveBeenCalledOnce();
    const accepted = h.runtime.lookupAcceptedTask(job!.requests[0]!)!;
    expect(interrupt).toHaveBeenCalledExactlyOnceWith(job!.sessionId, accepted.task.id, 'installation_owner');
    await vi.waitFor(async () => expect((await h.runtime.getTasks(job!.sessionId))[0]!.status).toBe('interrupted'), { timeout: 10_000 });
    releaseReply();
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1), { timeout: 10_000 });
    expect((await h.store.list(scope)).map(entry => entry.id)).toContain(original.id);
    expect((await h.repos.memoryJobs.listScope(scope))[0]!.receipt).toBeUndefined();
    // A retry settles the same interrupted request instead of dispatching another turn.
    expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ error: 'MEMORY_RUN_FAILED' });
    expect(delayed).toHaveBeenCalledOnce();
    expect(await h.repos.memoryJobs.listScope(scope)).toHaveLength(1);
  } finally {
    releaseDispatch();
    releaseReply();
  }
});

it('keeps a timed out preparation job and resumes its stable session without a second job', async () => {
  const h = await harness('legacy', 1000000, heldDeadlineMs);
  const deadline = holdDeadline();
  const write = h.projection.write.bind(h.projection);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(h.projection, 'write').mockImplementationOnce(async target => { deadline.fire(); await gate; return write(target); });
  try {
    expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ error: 'MEMORY_RUN_TIMEOUT' });
    const [job] = await h.repos.memoryJobs.listScope(scope);
    expect(job).toMatchObject({ state: 'prepared', requests: [] });
    expect(await h.pipeline.requestConsolidation(scope)).toBe('running');
    deadline.restore();
    release();
    await vi.waitFor(async () => expect((await h.store.getState(scope)).running).toBeUndefined(), { timeout: 10_000 });
    expect(h.prompts).toEqual([]);
    // Recreate the pipeline with its normal deadline, as after restart; the held deadline only forces the preparation timeout.
    expect(await h.createPipeline().runConsolidation(scope)).toMatchObject({ ok: true });
    const jobs = await h.repos.memoryJobs.listScope(scope);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ id: job!.id, sessionId: job!.sessionId, state: 'settled', receipt: { result: { lastRun: { ok: true } } } });
    expect(h.prompts).toHaveLength(1);
  } finally { release(); }
});


it('treats foreign workspace occupancy as admission waiting without replaying completed memory history', async () => {
  const h = await harness('legacy');
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok: true });
  const [first] = await h.repos.memoryJobs.listScope(scope);
  const memorySession = (await h.runtime.getSession(first!.sessionId))!;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  h.setDuringSend(() => gate);
  const foreign = await h.runtime.start({ agentId: 'agent', cwd: memorySession.cwd });
  const foreignRun = h.runtime.send(foreign.id, 'foreign active turn');
  await vi.waitFor(() => expect(h.prompts).toHaveLength(2));
  const pending = h.pipeline.runConsolidation(scope);
  try {
    await vi.waitFor(async () => expect((await h.repos.memoryJobs.listScope(scope)).filter(job => job.requests.length)).toHaveLength(2));
    const second = (await h.repos.memoryJobs.listScope(scope)).find(job => job.id !== first!.id)!;
    const accepted = h.runtime.lookupAcceptedTask(second.requests[0]!)!;
    expect((await h.runtime.getTasks(second.sessionId)).find(task => task.id === accepted.task.id)?.status).toBe('queued');
    expect(h.prompts).toHaveLength(2);
    expect((await h.runtime.getTasks(first!.sessionId)).find(task => task.id !== accepted.task.id)?.status).toBe('completed');
    release();
    await foreignRun;
    expect(await pending).toMatchObject({ ok: true });
    expect(h.prompts).toHaveLength(3);
    expect(await h.repos.memoryJobs.listScope(scope)).toHaveLength(2);
  } finally { release(); await foreignRun; await pending; }
});

it.each(['DRIVER_RESOURCE_UNSAFE', 'STOP_RESULT_UNKNOWN', 'WORKSPACE_RESOURCE_UNVERIFIABLE'])('keeps a completed memory session with unverified own resources blocked: %s', async code => {
  const h = await harness('legacy');
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok: true });
  const [job] = await h.repos.memoryJobs.listScope(scope);
  const [task] = await h.runtime.getTasks(job!.sessionId);
  vi.spyOn(h.runtime, 'getSessionTaskRecovery').mockResolvedValue([{ taskId: task!.id, status: 'completed', resolvedUnknown: false, blockers: [{ code }] }]);
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok: false, error: 'MEMORY_RECOVERY_REQUIRED' });
  expect(h.prompts).toHaveLength(1);
  expect(await h.repos.memoryJobs.listScope(scope)).toHaveLength(1);
});


it('keeps a new memory request queued behind a foreign unconfirmed stop until real recovery releases it', async () => {
  const h = await harness('legacy');
  expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok: true });
  const [first] = await h.repos.memoryJobs.listScope(scope);
  const memorySession = (await h.runtime.getSession(first!.sessionId))!;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  h.setDuringSend(async () => { await gate; throw new Error('foreign response lost'); });
  const foreign = await h.runtime.start({ agentId: 'agent', cwd: memorySession.cwd });
  const foreignRun = h.runtime.send(foreign.id, 'foreign unknown turn');
  await vi.waitFor(() => expect(h.prompts).toHaveLength(2));
  h.setStopConfirmed(false);
  release();
  expect((await foreignRun).status).toBe('reconcile_required');
  h.setDuringSend(async () => {});
  await h.runtime.stop(foreign.id, { kind: 'installation_owner', id: 'installation_owner' }).catch(() => {});
  const pending = h.pipeline.runConsolidation(scope);
  try {
    await vi.waitFor(async () => expect((await h.repos.memoryJobs.listScope(scope)).filter(job => job.requests.length)).toHaveLength(2));
    const second = (await h.repos.memoryJobs.listScope(scope)).find(job => job.id !== first!.id)!;
    const queued = (await h.runtime.getTasks(second.sessionId)).filter(task => task.status === 'queued');
    expect(queued).toHaveLength(1);
    expect((await h.runtime.getTaskRecovery(second.sessionId, queued[0]!.id)).blockers).toContainEqual({ code: 'DRIVER_STOP_BLOCKED', external: true });
    expect(h.prompts).toHaveLength(2);
    release();
    await foreignRun;
    h.setStopConfirmed(true);
    await h.runtime.stop(foreign.id, { kind: 'installation_owner', id: 'installation_owner' });
    const snapshot = await h.runtime.inspectExecutionRecovery(foreign.id, { kind: 'installation_owner', id: 'installation_owner' });
    const old = snapshot.tasks.find(task => task.attempt?.state === 'reconcile_required')!;
    expect(old).toBeDefined();
    await h.runtime.confirmExecutionRecovery(foreign.id, {
      runId: snapshot.runId, taskId: old.taskId, attemptId: old.attempt!.attemptId, expectedRevision: old.attempt!.revision,
      decisionId: 'memory-foreign-stop-reviewed', action: 'confirm_result', outcome: 'unknown',
      evidenceRefs: ['operator:foreign-stop-confirmed'], resourceChecks: snapshot.resourceChecks
    }, { kind: 'installation_owner', id: 'installation_owner' });
    expect(await pending).toMatchObject({ ok: true });
    expect(h.prompts).toHaveLength(3);
  } finally { release(); h.setStopConfirmed(true); await foreignRun; }
});
it('freezes no credential values and keeps only recent finished jobs, stripped of their prompts', async () => {
  const h = await harness();
  const bots = JSON.parse((await h.repos.config.get('lark.bots'))!) as Array<Record<string, unknown>>;
  await h.repos.config.set('lark.bots', JSON.stringify(bots.map(bot => ({ ...bot, appSecret: 'placeholder-secret' }))));
  for (let run = 0; run < 4; run++) expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok: true });
  expect(h.prompts).toHaveLength(4);
  const jobs = await h.repos.memoryJobs.listScope(scope);
  expect(jobs.map(job => job.state)).toEqual(['settled', 'settled']);
  expect(JSON.stringify(jobs)).not.toMatch(/placeholder-secret|保留完整来源和日期/);
  expect(jobs.flatMap(job => job.requests.map(request => request.prompt))).toEqual(['', '']);
});

describe('groups confirmed external while their turns wait in the shared pool', () => {
  const externalPool = larkMemoryScope('app', 'oc_ext', 'group', 'per-group');
  const turnIds = (state: { pendingTurns?: Array<{ taskId: string }> }) => (state.pendingTurns ?? []).map(turn => turn.taskId);
  /** 共用池里排着一个外部群轮次和一个内部群轮次；整理 Agent 每轮都给出一条事实。 */
  async function queued(mode: 'legacy' | 'optimized' = 'optimized') {
    const h = await harness(mode);
    const session = await h.runtime.start({ agentId: 'agent' });
    const turn = async (chatId: string, prompt: string) => {
      const task = await h.runtime.send(session.id, prompt);
      await h.pipeline.onTurnCompleted(larkMemoryScope('app', chatId, 'group'), { sessionId: session.id, taskId: task.id, senderKind: 'human' });
      return task.id;
    };
    const external = await turn('oc_ext', '外部客户的报价材料');
    const internal = await turn('oc_int', '内部的发布材料');
    h.prompts.length = 0;
    h.setReply(prompt => ({ facts: [[external, '外部客户的报价规则'], [internal, '内部的发布窗口']].filter(([id]) => prompt.includes(`### 轮次 ${id}`))
      .map(([evidence, content]) => ({ content, topic: 'general', evidence })) }) as any);
    const mark = () => h.repos.config.set(chatFactsKey('app', 'oc_ext'), JSON.stringify({ external: true, observedAt: '2026-01-01T00:00:00.000Z' }));
    const contents = async (pool = scope) => (await h.store.list(pool)).map(entry => entry.content);
    /** 作废的作业不丢轮次：退避过后重跑，外部群的归本群池，内部群的归共用池。 */
    const settle = async (pipeline = h.pipeline) => {
      await h.store.updateState(scope, { lastFailureAt: undefined });
      expect(await pipeline.runExtraction(scope)).toMatchObject({ ok: true, added: 1 });
      expect(await contents()).toEqual(['保留完整来源和日期。', '内部的发布窗口']);
      expect(turnIds(await h.store.getState(scope))).toEqual([]);
      expect(turnIds(await h.store.getState(externalPool))).toEqual([external]);
      expect(await pipeline.runExtraction(externalPool)).toMatchObject({ ok: true, added: 1 });
      expect(await contents(externalPool)).toEqual(['外部客户的报价规则']);
      expect(await contents()).toEqual(['保留完整来源和日期。', '内部的发布窗口']);
    };
    return { ...h, external, internal, mark, contents, settle };
  }

  it('moves queued turns to the own pool before the run and extracts each group into its own place', async () => {
    const h = await queued();
    await h.mark();
    await h.settle();
    expect(h.prompts).toHaveLength(2);
    expect(h.prompts[0]).not.toContain('外部客户的报价材料');
    expect(h.prompts[1]).not.toContain('内部的发布材料');
  });

  it('records new turns of an external group in the own pool even when the caller passes the shared pool', async () => {
    const h = await harness();
    await h.repos.config.set(chatFactsKey('app', 'oc_ext'), JSON.stringify({ external: true, observedAt: '2026-01-01T00:00:00.000Z' }));
    await h.pipeline.onTurnCompleted(larkMemoryScope('app', 'oc_ext', 'group'), { sessionId: 'ses', taskId: 'task_new' });
    expect(turnIds(await h.store.getState(scope))).toEqual([]);
    expect(turnIds(await h.store.getState(externalPool))).toEqual(['task_new']);
  });

  it('does not lose or duplicate a turn when the move stops between the two pools', async () => {
    const h = await queued();
    await h.mark();
    const mutateState = h.store.mutateState.bind(h.store);
    let failed = false;
    vi.spyOn(h.store, 'mutateState').mockImplementation(async (target, updater, pending) => {
      const next = await mutateState(target, updater, pending);
      if (!failed && target.pool === externalPool.pool) { failed = true; throw new Error('fixture stopped after the turn was recorded'); }
      return next;
    });
    expect(await h.pipeline.runExtraction(scope)).toMatchObject({ ok: false });
    expect(turnIds(await h.store.getState(scope))).toEqual([h.external, h.internal]);
    expect(turnIds(await h.store.getState(externalPool))).toEqual([h.external]);
    await h.settle();
  });

  it.each(['legacy', 'optimized'] as const)('%s: discards a running job when the group turns external before the result is written', async mode => {
    const h = await queued(mode);
    h.setDuringSend(async () => { await h.mark(); });
    expect(await h.pipeline.runExtraction(scope)).toMatchObject({ ok: false, error: 'MEMORY_GROUP_EXTERNAL' });
    expect(await h.contents()).toEqual(['保留完整来源和日期。']);
    const [job] = await h.repos.memoryJobs.listScope(scope);
    expect(job).toMatchObject({ state: 'failed', error: 'MEMORY_GROUP_EXTERNAL' });
    // 读过外部群材料的整理会话不再给共用池续用。
    expect((await h.repos.sessions.get(job!.sessionId))?.archivedAt).toBeTruthy();
    h.setDuringSend(async () => {});
    await h.settle();
    expect((await h.repos.memoryJobs.listScope(scope)).at(-1)!.sessionId).not.toBe(job!.sessionId);
  });

  it('rejects the write when the mark arrives between the last check and the commit', async () => {
    const h = await queued();
    const apply = h.repos.memoryJobs.apply.bind(h.repos.memoryJobs);
    const spy = vi.spyOn(h.repos.memoryJobs, 'apply').mockImplementation(async input => { await h.mark(); return apply(input); });
    expect(await h.pipeline.runExtraction(scope)).toMatchObject({ ok: false, error: 'MEMORY_GROUP_EXTERNAL' });
    expect(await h.contents()).toEqual(['保留完整来源和日期。']);
    spy.mockRestore();
    await h.settle();
  });

  it('rechecks a frozen job after a restart instead of applying its stored result', async () => {
    const h = await queued();
    vi.spyOn(h.store, 'applyJob').mockRejectedValueOnce(new Error('fixture write failed'));
    expect(await h.pipeline.runExtraction(scope)).toMatchObject({ ok: false });
    const pending = (await h.repos.memoryJobs.findUnsettled(scope))!;
    expect((pending.input as any).turns.map((turn: { taskId: string }) => turn.taskId)).toEqual([h.external, h.internal]);
    await h.mark();
    await h.store.updateState(scope, { lastFailureAt: undefined });
    const { pipeline } = await h.restart();
    await pipeline.recoverJobs('app');
    expect(await h.repos.memoryJobs.get(scope, pending.id)).toMatchObject({ state: 'failed', error: 'MEMORY_GROUP_EXTERNAL' });
    expect(await h.contents()).toEqual(['保留完整来源和日期。']);
    await h.settle(pipeline);
  });

  it('keeps consolidating existing shared memory after its source group turned external', async () => {
    const h = await harness();
    const kept = await h.store.add(scope, { content: '变成外部群之前记下的约定', source: 'extraction', topic: 'general', chatId: 'oc_ext' });
    await h.repos.config.set(chatFactsKey('app', 'oc_ext'), JSON.stringify({ external: true, observedAt: '2026-01-01T00:00:00.000Z' }));
    expect(await h.pipeline.runConsolidation(scope)).toMatchObject({ ok: true });
    expect((await h.store.list(scope)).map(entry => entry.id)).toContain(kept.id);
    expect(await h.store.listAll(externalPool)).toEqual([]);
  });
});
