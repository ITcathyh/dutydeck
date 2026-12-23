import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { canonicalExecutionJson, type ScheduleWaitInput, type Session, type TaskRequestV1 } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';

import { ciProviders, TEST_CI_REMOTE, type StatusMock } from '../ci/provider.test-helpers.js';
import { SessionAutomationService, type SessionAutomationServiceOptions } from './session-automation.js';
import type { AutomationInboundMessage } from './waits.js';

const run = promisify(execFile);
export const START = '2026-09-12T00:00:00.000Z';
export const cleanups: Array<() => void | Promise<void>> = [];
export async function cleanup() { while (cleanups.length) await cleanups.pop()!(); }

/** 真实 SQLite 与执行账本；时钟、群权限、外部平台都由用例控制，不等真实时间。 */
export async function waitFixture(options: { status?: StatusMock; providers?: ReturnType<typeof ciProviders>; extra?: Partial<SessionAutomationServiceOptions> } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-waits-'));
  const repositories = createRepositories(join(cwd, 'state.db'), { newDatabaseAuthority: 'ledger_v1' });
  const claim = repositories.control.attachRuntime('waits-test');
  const ledger = repositories.execution.bind(claim);
  cleanups.push(async () => { claim.release(); repositories.close(); await rm(cwd, { recursive: true, force: true }); });
  const now = { value: new Date(START) };
  /** 此刻能在本群操作的人；deniedSessions 里的会话按来源任务一律拒绝。 */
  const members = new Set(['ou_alice', 'ou_bob', 'ou_carol']);
  const deniedSessions = new Set<string>();
  const archived = new Set<string>();
  const notices: Array<{ kind: 'disabled' | 'problem'; text: string }> = [];

  const session = (id: string, sourceId = 'cli_app:oc_chat:group:thread:om_root', source = 'lark'): Session => {
    ledger.createSession({ id, runId: `run_${id}`, agentId: 'codex', cwd, state: 'idle', source, sourceId, permissionMode: 'ask', createdAt: START, updatedAt: START });
    return { id, agentId: 'codex', state: 'idle', cwd, runId: `run_${id}`, source, sourceId, permissionMode: 'ask', createdAt: START, updatedAt: START };
  };
  const accept = (request: TaskRequestV1) => {
    const actorId = request.actor.kind === 'unspecified' ? undefined : request.actor.id;
    const unsigned = { version: 2 as const, prompt: request.prompt, contentSources: [], executionOptions: request.options,
      executionContext: { agentPrompt: (request.sourcePayload as { agentPrompt?: string } | undefined)?.agentPrompt ?? request.prompt, ...(actorId ? { actorId } : {}) } };
    const digest = createHash('sha256').update(canonicalExecutionJson(unsigned)).digest('hex');
    return ledger.acceptTask({ sessionId: request.sessionId, runId: `run_${request.sessionId}` }, request, { ...unsigned, digest } as never, 'back').task!;
  };
  const dispatched: Array<{ id: string; sessionId: string; prompt: string; actor: string | undefined }> = [];
  const runtime = {
    getSession: async (id: string) => {
      const found = await repositories.sessions.get(id);
      return found && archived.has(id) ? { ...found, archivedAt: START } : found;
    },
    dispatchRequest: async (request: TaskRequestV1) => {
      const task = accept(request);
      dispatched.push({ id: task.id, sessionId: task.sessionId, prompt: request.prompt, actor: 'id' in request.actor ? request.actor.id : undefined });
      return { id: task.id, status: task.status };
    }
  };
  let sequence = 0;
  /** 有人直接发起的一轮任务。 */
  const humanTask = (sessionId: string, prompt = '真人发起的任务') => accept({ version: 1, namespace: 'runtime', key: `human-${++sequence}`, sessionId, prompt, actor: { kind: 'channel', id: 'ou_alice', appId: 'cli_app' }, mode: 'queue', skills: [], sources: [],
    options: { permissionMode: 'ask' }, sourcePayload: { agentPrompt: prompt, skills: [] } });
  const settle = (taskId: string, text = '这一轮的结果', outcome: 'completed' | 'failed' = 'completed') => {
    const { task } = repositories.execution.getTaskExecution(taskId)!;
    const runId = `run_${task.sessionId}`;
    const { attempt } = ledger.claimNext({ sessionId: task.sessionId, runId })!;
    const fence = { sessionId: task.sessionId, runId, taskId, attemptId: attempt!.attemptId, expectedRevision: attempt!.revision };
    ledger.appendEvent(fence, { id: `out:${taskId}`, type: 'text', data: { role: 'assistant', text } });
    ledger.markSubmissionPending(fence, { submissionId: `sub:${taskId}`, inputDigest: (repositories.execution.getAcceptedTask(taskId)!.input as { digest: string }).digest, resourceRefs: [], authorizationRefs: [] });
    const current = repositories.execution.getTaskExecution(taskId)!.attempts.at(-1)!;
    ledger.settleAttempt({ ...fence, expectedRevision: current.revision }, `set:${taskId}`, { kind: 'driver_result', submissionId: `sub:${taskId}`, outcome,
      outputDigest: createHash('sha256').update(text, 'utf8').digest('hex'), stopReason: 'end_turn', complete: true });
  };

  const make = () => {
    const service = new SessionAutomationService({
      repositories, runtime, clock: () => new Date(now.value), ciProviders: options.providers ?? ciProviders(options.status),
      authorize: async (sessionId, actorId) => !deniedSessions.has(sessionId) && (actorId === 'installation_owner' || members.has(actorId ?? '')),
      authorizeGroup: async (_sessionId, actorId) => actorId === 'installation_owner' || members.has(actorId ?? ''),
      onScheduleDisabled: async schedule => { notices.push({ kind: 'disabled', text: schedule.disabledReason ?? '' }); },
      onScheduleProblem: async (_schedule, notice) => { notices.push({ kind: 'problem', text: notice.text }); return {}; },
      ...options.extra
    });
    cleanups.push(() => service.close());
    return service;
  };
  const main = session('ses_main');
  const state = { service: make() };
  /** 换一个全新的服务实例，等同于进程重启：内存状态全部丢失，只剩数据库。 */
  const restart = async () => { await state.service.close(); state.service = make(); return state.service; };
  const advance = async (minutes: number) => { now.value = new Date(now.value.getTime() + minutes * 60_000); await state.service.tick(); };
  const until = '2026-09-12T16:00:00';

  const create = async (wait: ScheduleWaitInput, extra: Record<string, unknown> = {}, sessionId = main.id, actor = 'ou_alice') => state.service.createSchedule(sessionId, {
    name: `等待 ${++sequence}`, prompt: '接着做后面的事', trigger: { kind: 'at', localDateTime: until }, timezone: 'Asia/Shanghai', dstPolicy: { gap: 'shift_forward', overlap: 'first' },
    condition: { kind: 'always' }, mode: 'session', wait, ...extra } as never, actor);
  /** 归群计划从确认卡启用（卡上带着看到的版本），其余直接启用。 */
  const enable = async (id: string, actor = 'ou_alice', sessionId = main.id, seen?: number) => {
    const { revision, ownership } = await state.service.getScheduleDefinition(sessionId, id, actor);
    if (ownership?.scope === 'group') {
      const check = { key: `automation.delivery-target.${id}`, expected: '{}' };
      await repositories.config.compareAndSet!(check.key, undefined, check.expected);
      return state.service.confirmScheduleEnable(sessionId, id, seen ?? revision, actor, { check, receiptKey: `lark.schedule_enable.cli_app.${++sequence}` });
    }
    return state.service.updateSchedule(sessionId, id, { expectedRevision: revision, enabled: true }, actor);
  };
  const arm = async (wait: ScheduleWaitInput, extra: Record<string, unknown> = {}, sessionId = main.id) => {
    const created = await create(wait, extra, sessionId);
    return enable(created.id, 'ou_alice', sessionId);
  };
  const view = async (id: string, sessionId = main.id) => (await state.service.listBySession(sessionId, 'installation_owner')).schedules.find(item => item.id === id)!;
  const message = (patch: Partial<AutomationInboundMessage> = {}): AutomationInboundMessage => ({ appId: 'cli_app', chatId: 'oc_chat', messageId: `om_reply${++sequence}`, rootId: 'om_root', threadId: 'omt_topic', senderOpenId: 'ou_bob',
    bot: false, self: false, at: new Date(now.value).toISOString(), text: '可以，按方案二做', ...patch });
  const observe = async (item: AutomationInboundMessage) => { await state.service.observeMessage(item); await state.service.tick(); };
  const git = async () => {
    await run('git', ['init', '-q', cwd]);
    await run('git', ['-C', cwd, '-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '--allow-empty', '-qm', 'initial']);
    await run('git', ['-C', cwd, 'remote', 'add', 'origin', TEST_CI_REMOTE]);
    return (await run('git', ['-C', cwd, 'rev-parse', 'HEAD'])).stdout.trim();
  };
  return { repositories, session, main, now, members, deniedSessions, archived, notices, dispatched, humanTask, settle, restart, advance, create, enable, arm, view, message, observe, git, tick: () => state.service.tick(),
    get service() { return state.service; } };
}

