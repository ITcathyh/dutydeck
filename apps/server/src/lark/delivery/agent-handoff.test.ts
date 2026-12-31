import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRepositories } from '@dutydeck/storage';
import { afterEach, expect, it, vi } from 'vitest';
import { withAgentHandoffs } from '../cards/agent-handoffs.js';
import { renderLarkResultElements } from '../cards/renderer.js';
import { readAgentHandoffs, replyToHandoff, sendHandoff } from './agent-handoff.js';

const scope = { app_id: 'cli_a', session_id: 'sa', runtime_task_id: 'ta', attempt_id: 'aa',
  origin_message_id: 'om_trigger', turn: 1, chat_id: 'oc_group', chat_type: 'group' as const,
  reply_message_id: 'om_trigger', reply_in_thread: true };
const handoff = { scope, operation: 'handoff_one', targetApp: 'cli_b', targetName: 'Bot B', threadId: 'omt_topic' };
const target = { ...scope, app_id: 'cli_b', session_id: 'sb', runtime_task_id: 'tb', attempt_id: 'ab',
  origin_message_id: 'om_sent', reply_message_id: 'om_sent' };
const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
function database() {
  const directory = mkdtempSync(join(tmpdir(), 'handoff-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const open = () => createRepositories(join(directory, 'test.db'));
  let db = open();
  cleanup.push(() => db.close());
  return { store: db.config, reopen() { db.close(); db = open(); return db.config; } };
}

it.each(['empty id', 'wrong chat', 'write lost', 'connection lost'])('does not resend after restart with %s', async failure => {
  const { store, reopen } = database();
  if (failure === 'write lost') vi.spyOn(store, 'compareAndSetBatch').mockRejectedValueOnce(new Error('write lost'));
  const send = vi.fn(async () => {
    if (failure === 'connection lost') throw new Error('connection lost');
    return { messageId: failure === 'empty id' ? '' : 'om_sent', chatId: failure === 'wrong chat' ? 'oc_other' : 'oc_group' };
  });
  await expect(sendHandoff(store, handoff, send)).rejects.toMatchObject({ code: 'GROUP_SEND_RESULT_UNKNOWN' });
  const restarted = reopen();
  await expect(sendHandoff(restarted, handoff, send)).rejects.toMatchObject({ code: 'GROUP_SEND_RESULT_UNKNOWN' });
  expect(send).toHaveBeenCalledOnce();
  expect(await restarted.list!('lark.delivery.handoff_target.')).toEqual([]);
  const [row] = await restarted.list!('lark.delivery.handoff.');
  expect(JSON.parse(row!.value)).toEqual(handoff);
});

it('persists the intent before invoking the provider and never leases it to a duplicate writer', async () => {
  const { store, reopen } = database();
  const duplicate = vi.fn();
  const send = vi.fn(async () => {
    const [row] = await store.list!('lark.delivery.handoff.');
    expect(JSON.parse(row!.value)).toEqual(handoff);
    await expect(sendHandoff(store, handoff, duplicate)).rejects.toMatchObject({ code: 'GROUP_SEND_RESULT_UNKNOWN' });
    return { messageId: 'om_sent', chatId: scope.chat_id };
  });
  const result = await sendHandoff(store, handoff, send);
  expect(await sendHandoff(reopen(), handoff, duplicate)).toEqual(result);
  expect(duplicate).not.toHaveBeenCalled();
});

it.each(['confirmed', 'source timeout', 'reply timeout'])('claims the reply before the source index exists (%s)', async outcome => {
  const { store, reopen } = database();
  const send = vi.fn(async () => {
    if (outcome === 'reply timeout') throw new DOMException('timeout', 'TimeoutError');
    return { messageId: 'om_first' };
  });
  const dispatch = sendHandoff(store, handoff, async () => {
    const first = replyToHandoff(store, target, 'first', send);
    if (outcome === 'reply timeout') await expect(first).rejects.toMatchObject({ code: 'GROUP_SEND_RESULT_UNKNOWN' });
    else await expect(first).resolves.toMatchObject({ messageId: 'om_first' });
    if (outcome === 'source timeout') throw new DOMException('timeout', 'TimeoutError');
    return { messageId: 'om_sent' };
  });
  if (outcome === 'source timeout') await expect(dispatch).rejects.toMatchObject({ code: 'GROUP_SEND_RESULT_UNKNOWN' });
  else await dispatch;
  const restarted = reopen();
  const second = vi.fn(async () => ({ messageId: 'om_second' }));
  await expect(replyToHandoff(restarted, target, 'second', second)).rejects.toMatchObject({ code: 'GROUP_SEND_RESULT_UNKNOWN' });
  const replay = replyToHandoff(restarted, target, 'first', second);
  if (outcome === 'reply timeout') await expect(replay).rejects.toMatchObject({ code: 'GROUP_SEND_RESULT_UNKNOWN' });
  else await expect(replay).resolves.toMatchObject({ messageId: 'om_first' });
  expect(send).toHaveBeenCalledOnce();
  expect(second).not.toHaveBeenCalled();
  const [source] = await restarted.list!('lark.delivery.handoff.');
  const row = JSON.parse(source!.value);
  if (outcome === 'source timeout') {
    expect(row.messageId).toBeUndefined();
    expect(row.reply).toBeUndefined();
  } else {
    expect(row.reply).toEqual({ operation: 'first', ...(outcome === 'confirmed' ? { messageId: 'om_first' } : {}) });
    if (outcome === 'confirmed') expect(await restarted.get('lark.delivery.handoff_target.cli_a.om_first')).toBe(source!.key);
  }
});

it('allows only one concurrent writer per target app and original message', async () => {
  const { store } = database();
  const send = vi.fn(async () => ({ messageId: 'om_first' }));
  const outcomes = await Promise.allSettled(['first', 'second'].map(operation => replyToHandoff(store, target, operation, send)));
  expect(outcomes.filter(item => item.status === 'fulfilled')).toHaveLength(1);
  expect(outcomes.find(item => item.status === 'rejected')).toMatchObject({ reason: { code: 'GROUP_SEND_RESULT_UNKNOWN' } });
  expect(send).toHaveBeenCalledOnce();
  await replyToHandoff(store, { ...target, app_id: 'cli_c' }, 'third', send);
  await replyToHandoff(store, { ...target, origin_message_id: 'om_another', reply_message_id: 'om_another' }, 'fourth', send);
  expect(send).toHaveBeenCalledTimes(3);
});

it('links an in-flight reply when the source acknowledgement arrives before the reply acknowledgement', async () => {
  const { store } = database();
  const other = vi.fn(async () => ({ messageId: 'om_second' }));
  const result = await replyToHandoff(store, target, 'first', async () => {
    await sendHandoff(store, handoff, async () => ({ messageId: 'om_sent' }));
    await expect(replyToHandoff(store, target, 'second', other)).rejects.toMatchObject({ code: 'GROUP_SEND_RESULT_UNKNOWN' });
    return { messageId: 'om_first' };
  });
  expect(result.messageId).toBe('om_first');
  expect(other).not.toHaveBeenCalled();
  const [source] = await store.list!('lark.delivery.handoff.');
  expect(JSON.parse(source!.value).reply).toEqual({ operation: 'first', messageId: 'om_first' });
  expect(await store.get('lark.delivery.handoff_target.cli_a.om_first')).toBe(source!.key);
});

it.each(['timeout', 'write lost'])('holds a reply after %s even across a restart and a new attempt', async failure => {
  const { store, reopen } = database();
  await sendHandoff(store, handoff, async () => ({ messageId: 'om_sent' }));
  const send = vi.fn(async () => {
    if (failure === 'write lost') vi.spyOn(store, 'compareAndSetBatch').mockRejectedValueOnce(new Error('write lost'));
    if (failure === 'timeout') throw new DOMException('timeout', 'TimeoutError');
    return { messageId: 'om_reply' };
  });
  await expect(replyToHandoff(store, target, 'reply', send)).rejects.toMatchObject({ code: 'GROUP_SEND_RESULT_UNKNOWN' });
  const restarted = reopen();
  for (const attempt_id of ['ab', 'other']) {
    await expect(replyToHandoff(restarted, { ...target, attempt_id }, 'reply', send)).rejects.toMatchObject({ code: 'GROUP_SEND_RESULT_UNKNOWN' });
  }
  expect(send).toHaveBeenCalledOnce();
});

it('requires matching source attempt, topic, accepted task and return receipt', async () => {
  const { store } = database();
  await sendHandoff(store, handoff, async () => ({ messageId: 'om_sent' }));
  await replyToHandoff(store, target, 'reply', async () => ({ messageId: 'om_reply' }));
  const saved = { ...scope, thread_id: handoff.threadId };
  const source = { id: 'ta', currentAttemptId: 'aa' };
  const task = { id: 'tb', sessionId: 'sb', currentAttemptId: 'ab', status: 'completed' };
  const runtime = { getTask: async () => source, getAcceptedTaskByKey: () => ({ task }) };
  const read = () => readAgentHandoffs(store, runtime as any, saved as any, 'sa', 'om_trigger');
  const event = { messageId: 'om_sent', parentId: 'om_trigger', chatType: 'group', chatId: 'oc_group', senderType: 'app', threadId: 'omt_topic' };
  const accepted = { appId: 'cli_b', state: 'accepted', turn: 1, sessionId: 'sb', taskId: 'tb', event };
  await store.set('lark.inbox.cli_b.om_sent', JSON.stringify(accepted));
  const reply = { ...event, parentId: 'om_sent', messageId: 'om_reply' };
  for (const patch of [{ chatId: 'oc_other' }, { parentId: 'om_other' }, { threadId: 'omt_other' }, { senderType: 'user' }]) {
    await store.set('lark.inbox.cli_a.om_reply', JSON.stringify({ appId: 'cli_a', state: 'accepted', event: { ...reply, ...patch } }));
    expect(await read()).toEqual(['Bot B · 已完成，回报待核对']);
  }
  await store.set('lark.inbox.cli_a.om_reply', JSON.stringify({ appId: 'cli_a', state: 'accepted', event: reply }));
  expect(await read()).toEqual(['Bot B · 已回报']);
  task.currentAttemptId = 'new';
  expect(await read()).toEqual(['Bot B · 已接单，执行轮次待核对']);
  task.id = 'other';
  expect(await read()).toEqual(['Bot B · 已发送，待确认']);
  source.currentAttemptId = 'new';
  expect(await read()).toEqual([]);
});

it('keeps background work and final output when the handoff panel changes', () => {
  const original = renderLarkResultElements([{ type: 'text', data: { text: 'Answer' } },
    { type: 'status', data: { state: 'background_work', count: 2, mainTurnEnded: true, tasks: [] } }] as any);
  const initial = withAgentHandoffs(original, { agentHandoffs: ['Bot B · 已接单'] }, false);
  const updated = withAgentHandoffs(initial, { agentHandoffs: ['Bot B · 已回报'] }, true);
  expect(updated.slice(0, -1)).toEqual(original);
  expect(updated.find(item => item.element_id === 'final_output')?.content).toBe('Answer');
  expect(updated.find(item => item.element_id === 'background_work')?.content).toContain('（2）');
  expect(updated.filter(item => item.element_id === 'agent_handoffs')).toHaveLength(1);
  const handoffPanel = updated.find(item => item.element_id === 'agent_handoffs')!;
  expect(handoffPanel.elements[0].text.content).toContain('发送：已发送（时间待核对）');
  expect(handoffPanel.elements[0].text.content).toContain('接单：已接单（时间待核对）');
  expect(handoffPanel.elements[0].text.content).toContain('执行：执行结果待核对（时间待核对）');
  expect(handoffPanel.elements[0].text.content).toContain('回报：已回报（时间待核对）');
  expect(withAgentHandoffs(updated, { agentHandoffs: ['Bot B · 已回报'] }, true)).toBe(updated);
});
