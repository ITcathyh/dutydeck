import type { ConfigRepository } from '@dutydeck/shared';
import { isBotSenderType } from '../../bots/card-mentions.js';
import { AgentGroupToolError } from '../../agent-host/turn-token.js';
import { clipCardField } from '../../bots/card/card-elements.js';
import { redactTraceText } from '../../platform/secret-redaction.js';
import { larkTurnRequestKey } from '../coordinator/turn-request.js';
import type { PersistedLarkCardTask } from '../coordinator/turn-record.js';
import type { LarkInboxRecord } from '../inbox/task-inbox.js';
import { readLarkRuntimeTask, type LarkRuntime } from '../listener/runtime.js';
import type { LarkMessageResult } from '../api/client.js';
import { larkFailureKind } from '../api/gate.js';
import type { ExplicitFinalScope } from './explicit-final.js';

interface Handoff {
  scope: ExplicitFinalScope;
  operation: string;
  threadId?: string;
  rootId?: string;
  targetApp: string;
  targetName: string;
  messageId?: string;
  rejected?: true;
  target?: { sessionId: string; taskId: string; attemptId?: string };
  reply?: { operation: string; messageId?: string };
}

interface ReplyIntent {
  chatId: string;
  target: NonNullable<Handoff['target']>;
  reply: NonNullable<Handoff['reply']>;
}

const replyKey = (app: string, message: string) => `lark.delivery.handoff_reply.${app}.${message}`;
const prefix = (app: string, task: string) => `lark.delivery.handoff.${app}.${task}.`;
const indexKey = (app: string, message: string) => `lark.delivery.handoff_target.${app}.${message}`;
const unknown = () => new AgentGroupToolError('GROUP_SEND_RESULT_UNKNOWN', '交接回执待核对，已停止自动重发。请在原话题核对。', 409);
type Send = () => Promise<LarkMessageResult>;
const valid = (result: LarkMessageResult, scope: ExplicitFinalScope) =>
  result.messageId?.startsWith('om_') && (!result.chatId || result.chatId === scope.chat_id);

// The intent has no lease. Death anywhere after the first CAS must not authorize a second send.
export async function sendHandoff(store: ConfigRepository, input: Pick<Handoff, 'scope' | 'operation' | 'threadId' | 'rootId' | 'targetApp' | 'targetName'>, send: Send) {
  const { scope, operation, targetApp } = input;
  const key = prefix(scope.app_id, scope.runtime_task_id) + operation;
  const row: Handoff = { ...input, targetName: clipCardField(redactTraceText(input.targetName).replace(/\s+/g, ' '), 48) };
  const intent = JSON.stringify(row);
  if (!store.compareAndSet || !store.compareAndSetBatch) throw new AgentGroupToolError('GROUP_SEND_STORAGE_UNAVAILABLE', '交接需要持久化条件写入。', 503);
  if (!await store.compareAndSet(key, undefined, intent)) {
    const previous = JSON.parse((await store.get(key))!) as Handoff;
    if (previous.operation !== operation || previous.targetApp !== targetApp || JSON.stringify(previous.scope) !== JSON.stringify(scope)
      || !previous.messageId) throw unknown();
    return { messageId: previous.messageId, chatId: scope.chat_id };
  }
  let result: LarkMessageResult;
  try { result = await send(); }
  catch (error) {
    if (larkFailureKind(error) === 'rejected') {
      await store.compareAndSet(key, intent, JSON.stringify({ ...row, rejected: true }));
      throw error;
    }
    if (error instanceof AgentGroupToolError) throw error;
    throw unknown();
  }
  if (!valid(result, scope)) throw unknown();
  const index = indexKey(targetApp, result.messageId);
  const reply = replyKey(targetApp, result.messageId);
  // Either receipt can arrive first. Compare both keys so the later writer always joins them.
  for (;;) {
    const raw = await store.get(reply);
    const early = raw ? JSON.parse(raw) as ReplyIntent : undefined;
    const linked = early?.chatId === scope.chat_id ? early : undefined;
    const reverse = linked?.reply.messageId ? indexKey(scope.app_id, linked.reply.messageId) : undefined;
    const saved = await store.compareAndSetBatch([
      { key, expected: intent }, { key: index, expected: undefined }, { key: reply, expected: raw },
      ...(reverse ? [{ key: reverse, expected: undefined }] : [])
    ], [
      { key, value: JSON.stringify({ ...row, messageId: result.messageId, target: linked?.target, reply: linked?.reply }) },
      { key: index, value: key }, ...(reverse ? [{ key: reverse, value: key }] : [])
    ]).catch(() => { throw unknown(); });
    if (saved) break;
    if (await store.get(reply) === raw) throw unknown();
  }
  refreshers.get(store)?.get(scope.app_id)?.(scope.lark_task_id ?? scope.origin_message_id);
  return result;
}

// The target owns the single reply even when the source never receives its send receipt.
export async function replyToHandoff(store: ConfigRepository, scope: ExplicitFinalScope, operation: string, send: Send, handoff = true) {
  const index = indexKey(scope.app_id, scope.origin_message_id);
  const key = replyKey(scope.app_id, scope.origin_message_id);
  const target = { sessionId: scope.session_id, taskId: scope.runtime_task_id, attemptId: scope.attempt_id };
  const intent: ReplyIntent = { chatId: scope.chat_id, target, reply: { operation } };
  const pending = JSON.stringify(intent);
  // Retry only a conflicting SQLite write. Once send() returns, every iteration commits its receipt.
  let result: LarkMessageResult | undefined;
  for (;;) {
    const source = await store.get(index);
    const raw = source ? await store.get(source) : undefined;
    const row = raw ? JSON.parse(raw) as Handoff : undefined;
    const previous = await store.get(key);
    if (!handoff && !source && !previous) return send();
    if (!store.compareAndSetBatch || scope.turn !== 1 || (source && !row)) throw unknown();
    if (row && (row.messageId !== scope.origin_message_id || row.targetApp !== scope.app_id
      || row.scope.chat_id !== scope.chat_id || row.target && !matchesTarget(row.target, target))) throw unknown();
    if (!result && (previous || row?.reply)) {
      const saved = previous ? JSON.parse(previous) as ReplyIntent : undefined;
      const receipt = saved?.reply ?? row?.reply;
      if (saved && (saved.chatId !== scope.chat_id || !matchesTarget(saved.target, target))) throw unknown();
      if (receipt?.operation !== operation || !receipt.messageId) throw unknown();
      return { messageId: receipt.messageId, chatId: scope.chat_id };
    }
    if (result && previous !== pending) throw unknown();
    const reply = { operation, messageId: result?.messageId };
    const reverse = result && row ? indexKey(row.scope.app_id, result.messageId) : undefined;
    const saved = await store.compareAndSetBatch([
      { key, expected: previous }, { key: index, expected: source },
      ...(source ? [{ key: source, expected: raw }] : []),
      ...(reverse ? [{ key: reverse, expected: undefined }] : [])
    ], [
      { key, value: result ? JSON.stringify({ ...intent, reply }) : pending },
      ...(source ? [{ key: source, value: JSON.stringify({ ...row, target, reply }) }] : []),
      ...(source && reverse ? [{ key: reverse, value: source }] : [])
    ]).catch(() => { throw unknown(); });
    if (!saved) {
      if (await store.get(key) === previous && await store.get(index) === source
        && (!source || await store.get(source) === raw)) throw unknown();
      continue;
    }
    if (result) {
      if (row) refreshers.get(store)?.get(row.scope.app_id)?.(row.scope.lark_task_id ?? row.scope.origin_message_id);
      return result;
    }
    try { result = await send(); }
    catch (error) {
      if (error instanceof AgentGroupToolError || larkFailureKind(error) !== 'unknown') throw error;
      throw unknown();
    }
    if (!valid(result, scope)) throw unknown();
  }
}

function matchesTarget(previous: NonNullable<Handoff['target']>, current: NonNullable<Handoff['target']>) {
  return previous.taskId === current.taskId && previous.sessionId === current.sessionId
    && (!previous.attemptId || previous.attemptId === current.attemptId);
}

async function inbox(store: ConfigRepository, appId: string, messageId: string, parentId: string, row: Handoff) {
  const raw = await store.get(`lark.inbox.${appId}.${messageId}`);
  if (!raw) return;
  const item = JSON.parse(raw) as LarkInboxRecord;
  const event = item.originalEvent ?? item.event;
  if (item.appId === appId && event.messageId === messageId && event.chatType === 'group' && event.chatId === row.scope.chat_id
    && isBotSenderType(event.senderType) && event.parentId === parentId
    && (row.threadId ? event.threadId === row.threadId : event.rootId === (row.rootId ?? row.scope.origin_message_id))) return item;
}

async function handoffStatus(store: ConfigRepository, runtime: LarkRuntime, key: string, raw: string, row: Handoff) {
  if (!row.messageId) return row.rejected ? '发送被拒绝' : '发送结果待核对';
  const pending = '已发送，待确认';
  const item = await inbox(store, row.targetApp, row.messageId, row.scope.origin_message_id, row);
  if (!item) return pending;
  if (item.state === 'ignored' || item.state === 'failed') {
    return ['access_denied', 'execution_denied', 'input_rejected'].includes(item.reason ?? '') ? '已拒绝' : '未接单';
  }
  if (item.state !== 'accepted' || item.turn !== 1 || !item.sessionId || !item.taskId || item.mergedInto) return pending;
  const accepted = runtime.getAcceptedTaskByKey('runtime', item.sessionId, larkTurnRequestKey(row.targetApp, row.messageId, item.turn));
  const task = accepted?.task;
  if (!task || task.sessionId !== item.sessionId || task.id !== item.taskId) return pending;
  const target = { sessionId: item.sessionId, taskId: item.taskId, attemptId: task.currentAttemptId };
  if (row.target && !matchesTarget(row.target, target)) return '已接单，执行轮次待核对';
  if (!row.target || row.target.attemptId !== target.attemptId) {
    if (!await store.compareAndSet?.(key, raw, JSON.stringify({ ...row, target }))) return pending;
  }
  if (row.reply?.messageId && target.attemptId) {
    const reply = await inbox(store, row.scope.app_id, row.reply.messageId, row.messageId, row);
    if (reply?.state === 'accepted') return '已回报';
  }
  if (task.status === 'queued') return '已接单，排队中';
  if (task.status === 'cancelled') return '已取消';
  if (target.attemptId && task.status === 'completed') return '已完成，回报待核对';
  if (target.attemptId && task.status === 'failed') return '执行失败';
  if (target.attemptId && task.status === 'interrupted') return '已中断';
  if (row.reply || ['reconcile_required', 'legacy_unresolved'].includes(task.status)) return '已接单，结果待核对';
  return '已接单';
}

export async function readAgentHandoffs(store: ConfigRepository | undefined, runtime: LarkRuntime, saved: PersistedLarkCardTask,
  sessionId: string, origin: string): Promise<string[]> {
  if (!store?.list || saved.chat_type !== 'group' || !saved.runtime_task_id) return [];
  const records = await store.list(prefix(saved.app_id, saved.runtime_task_id));
  if (!records.length) return [];
  const source = await readLarkRuntimeTask(runtime, sessionId, saved.runtime_task_id);
  if (!source?.currentAttemptId) return [];
  const lines: string[] = [];
  for (const { key, value } of records) {
    const row = JSON.parse(value) as Handoff;
    const scope = row.scope;
    if (scope.session_id !== sessionId || scope.app_id !== saved.app_id || scope.chat_id !== saved.chat_id || scope.turn !== saved.turn
      || scope.runtime_task_id !== source.id || scope.attempt_id !== source.currentAttemptId || (scope.lark_task_id ?? scope.origin_message_id) !== origin
      || saved.thread_id && row.threadId !== saved.thread_id) continue;
    const status = await handoffStatus(store, runtime, key, value, row).catch(() => '状态待核对');
    lines.push(`${row.targetName} · ${status}`);
  }
  return lines;
}

// Only nudge the originating coordinator. The renderer re-reads all proof from SQLite.
const refreshers = new WeakMap<ConfigRepository, Map<string, (id: string) => void>>();
export function watchHandoffReceipts(store: ConfigRepository, app: string, refresh: (id: string) => void) {
  const apps = refreshers.get(store) ?? new Map();
  refreshers.set(store, apps);
  apps.set(app, refresh);
  return () => { if (apps.get(app) === refresh) apps.delete(app); };
}

export async function notifyHandoffReceipt(store: ConfigRepository, app: string, messageId: string) {
  const key = await store.get(indexKey(app, messageId));
  if (!key) return;
  const raw = await store.get(key);
  if (!raw) return;
  const { scope } = JSON.parse(raw) as Handoff;
  refreshers.get(store)?.get(scope.app_id)?.(scope.lark_task_id ?? scope.origin_message_id);
}
