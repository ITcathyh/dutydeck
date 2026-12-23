import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildLarkCard } from '../cards/layout.js';
import { normalizeCardCallback } from '../inbox/card-action-forwarding.js';
import { alarmPromptView, cardRecallLineView, createAlarmHarness, SCENARIO_CHAT as chat, SCENARIO_MEMBER as member,
  SCENARIO_REQUESTER as actor, type AlarmHarness } from './pack.test-helpers.js';
import type { LarkCardInput, LarkReplyInput } from '../api/client.js';
import { alarmState } from './alarm-source.js';

vi.mock('../open-platform/session.js', () => ({ connectLarkOpenPlatformSession: vi.fn() }));
const source = { appId: 'cli_monitor', openId: 'ou_monitor', name: '监控' };
const sources = [{ appId: source.appId }];
const original = 'om_alarm_origin';
const other = 'oc_other';
const alert = (service = 'demo.orders', rule = 'slow') => '[critical] 【告警】订单延时\n服务: ' + service + '\n规则 ID: ' + rule;
const form = { member, evidence: '延时 3 秒', question: '请确认原因' };
const answer = () => '判断：待确认。\n2. 证据：延时 3 秒\n3. 需要谁做什么：请确认原因';
let h: AlarmHarness;
let directory: string;
let clock: number;
afterEach(async () => {
  vi.restoreAllMocks();
  await h?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function start(restart = false, respond = answer) {
  if (!restart) {
    directory = await mkdtemp(join(tmpdir(), 'alarm-test-'));
    clock = Date.now();
  }
  const history = restart ? [...h.messages] : [];
  if (restart) await h.close();
  h = await createAlarmHarness({ directory, participation: 'selective', bots: [source], extraChats: [other], now: () => new Date(clock), answer: respond });
  for (const [id, item] of history) h.messages.set(id, item);
  if (!restart) await h.subscribe({ sources });
  const reply = h.service.reply;
  h.service.reply = async (input: LarkReplyInput) => { await input.beforeSend?.(); return reply(input); };
}
async function receive(messageId: string, body = alert(), chatId = chat) {
  clock += 7 * 3600_000;
  await h.receive(h.fromBot(source, { messageId, chatId, content: JSON.stringify({ text: body }) }));
  await h.settle(messageId);
}
const saved = async (message = original) => (await h.mappings()).find(row => row.externalId === message)!.saved;
const state = async () => alarmState.parse((await saved()).alarm_handoff);
const notices = () => {
  const sent = h.calls.filter(call => {
    if (call.method !== 'reply') return false;
    const reply = call.input as LarkReplyInput;
    return reply.taskName === '告警转人工' && reply.statusLabel === '已通知，待接手';
  });
  for (const notice of sent) expect(notice.input).toMatchObject({ messageId: original, replyInThread: true, retry: false });
  return sent;
};
function action(input: LarkCardInput, name: string) {
  const card = buildLarkCard(input);
  const elements = card.body.elements.flatMap((el: any) => [el, ...el.elements ?? []]);
  const button = elements.find((el: any) => el.element_id === 'alarm_' + name);
  expect(button, name + ' on ' + input.statusLabel).toBeDefined();
  return button.behaviors[0].value;
}
const latest = (messageId: string) => h.calls.filter(call => call.method === 'update' && (call.input as any).messageId === messageId).at(-1)!.input as LarkCardInput;
const click = (value: any, messageId: string, sender = actor, fields?: Record<string, string>, chatId = chat) => {
  const event = normalizeCardCallback({ action: { value: JSON.stringify(value), form_value: fields } });
  return h.coordinator.handleAction(event.action.value, sender, { messageId, chatId });
};
async function open() {
  await start();
  await receive(original);
  const result = await saved();
  expect(result.final_elements).toContainEqual(expect.objectContaining({ element_id: 'alarm_open', text: { tag: 'plain_text', content: '转人工' } }));
  const value = action({ ...result.final_card_input, elements: result.final_elements }, 'open');
  expect((await click(value, result.final_message_id!, member)).type).toBe('warning');
  expect((await click(value, result.final_message_id!)).type).toBe('success');
  const panel = (await state()).panel;
  const picker = h.calls.filter(call => call.method === 'reply').at(-1)!.input as LarkCardInput;
  expect(JSON.stringify(picker)).not.toContain(source.appId);
  expect(JSON.stringify(picker)).toContain(form.evidence);
  return { panel, preview: action(picker, 'preview'), value, final: result.final_message_id! };
}
async function prepare() {
  const opened = await open();
  const { preview, panel } = opened;
  expect((await click(preview, panel, actor, { ...form, member: source.openId })).type).toBe('warning');
  expect((await click(preview, panel, actor, form)).type).toBe('success');
  const card = latest(panel);
  const body = JSON.stringify(buildLarkCard(card));
  expect(body).toContain(form.evidence);
  expect(body).toContain(form.question);
  expect(body).toContain('omt_' + original);
  expect(body).not.toContain('<at ');
  expect(notices()).toHaveLength(0);
  return { ...opened, confirm: action(card, 'confirm') };
}

it.each([
  ['oversized text', '延时明细'.repeat(8000)],
  ['oversized text with too many tables', Array.from({ length: 6 }, (_, i) => '| 指标 | 值 |\n| --- | --- |\n| 延时 | ' + i + ' |\n\n' + '采样说明'.repeat(700)).join('\n\n')]
])('opens the handoff from the delivered summary when triage moves to a file (%s)', async (_reason, details) => {
  const output = answer() + '\n\n' + details;
  await start(false, () => output);
  const upload = vi.spyOn(h.service, 'uploadFile');
  await receive(original);
  const result = await saved();
  expect(upload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ data: Buffer.from(output) }));
  expect(h.messages.get(result.final_attachment_message_id!)).toMatchObject({ messageType: 'file', parentId: original });
  const summary = JSON.parse(h.messages.get(result.final_message_id!)!.rawContent).card;
  expect(summary.elements).toContainEqual(expect.objectContaining({ element_id: 'result_attachment' }));
  expect(summary.elements).toEqual(result.final_elements);
  const value = action(summary, 'open');
  expect((await click(value, result.final_message_id!)).type).toBe('success');
  expect((await state()).phase).toBe('select');
});

it('uses one original-topic notification and only the assignee can accept, record and correct across restart', async () => {
  const { confirm, panel } = await prepare();
  expect((await click(confirm, panel, actor, undefined, other)).type).toBe('warning');
  expect((await click(confirm, 'om_copy')).type).toBe('warning');
  expect((await click({ ...confirm, version: undefined }, panel)).type).toBe('warning');
  const results = await Promise.all([click(confirm, panel), click(confirm, panel)]);
  expect(results.map(result => result.type).sort()).toEqual(['success', 'warning']);
  expect(notices()).toHaveLength(1);
  const sent = notices()[0]!.input as LarkReplyInput;
  expect(sent).toMatchObject({ messageId: original, replyInThread: true, statusLabel: '已通知，待接手' });
  expect(JSON.stringify(buildLarkCard(sent))).toContain('<at id=' + member + '></at>');
  const notice = (await state()).notice!;
  const accept = action(sent, 'accept');
  await start(true);
  expect((await click(accept, notice)).type).toBe('warning');
  expect((await click(accept, notice, member)).content).toBe('已接手');
  expect((await click(accept, notice, member)).type).toBe('warning');
  const first = action(latest(notice), 'falseAlarm');
  expect((await click(first, notice, member)).type).toBe('warning');
  expect((await click(first, notice, member, { conclusion: '采样错误' })).type).toBe('success');
  const correct = action(latest(notice), 'resolved');
  expect((await click(correct, notice, actor, { conclusion: '他人改写' })).type).toBe('warning');
  expect((await click(correct, notice, member, { conclusion: '回滚后恢复' })).type).toBe('success');
  expect((await click(first, notice, member, { conclusion: '迟到' })).type).toBe('warning');
  expect((await state()).conclusion).toMatchObject({ version: 2, kind: 'resolved', text: '回滚后恢复' });
  expect(h.prompts).toHaveLength(0);
  expect(notices()).toHaveLength(0);
  await receive('om_again');
  const line = (await saved('om_again')).scenario_recall?.line;
  expect(line).toContain('人工结论 v2 · 已解决');
  expect(line).toContain('回滚后恢复');
  expect(line).toContain('omt_' + original);
  expect(h.calls.some(call => call.method === 'reply' && cardRecallLineView(call.input) === line)).toBe(true);
  expect(alarmPromptView(h.prompts.at(-1)!).recall).toMatchObject({ conclusion: '回滚后恢复', conclusionLocation: 'untrusted' });
  expect(h.prompts.at(-1)).not.toContain('采样错误');
  await h.receive(h.fromUser({ messageId: 'om_quote', parentId: 'om_again', inThread: true, mentionBot: true, text: '详细看看' }));
  await h.settle('om_quote');
  expect(alarmPromptView(h.prompts.at(-1)!).recall?.conclusion).toBe('回滚后恢复');
  expect((await saved('om_quote')).final_elements?.some(el => el.element_id === 'alarm_open')).toBe(false);
}, 30_000);

it('leaves an ambiguous notification blocked across duplicate callbacks and restart', async () => {
  const { confirm, panel, value, final } = await prepare();
  const send = h.service.reply;
  h.service.reply = async input => { await send(input); throw new Error('response lost after delivery'); };
  expect((await click(confirm, panel)).content).toContain('不明');
  expect((await state()).phase).toBe('unknown');
  expect((await click(confirm, panel)).type).toBe('warning');
  expect(notices()).toHaveLength(1);
  const attempt = notices()[0]!.input as LarkReplyInput;
  const unbound = [...h.messages.keys()].at(-1)!;
  await start(true);
  expect((await click(action(attempt, 'accept'), unbound, member)).type).toBe('warning');
  expect((await click(value, final)).content).toContain('不明');
  expect((await click(confirm, panel)).type).toBe('warning');
  expect((await state()).phase).toBe('unknown');
  expect(notices()).toHaveLength(0);
});

it('requires the selected member to reject and invalidates their original notice before reassigning', async () => {
  const { confirm, panel, value, final } = await prepare();
  await click(confirm, panel);
  const notice = (await state()).notice!;
  const sent = notices()[0]!.input as LarkReplyInput;
  const reject = action(sent, 'reject');
  await click(value, final);
  expect((await click(reject, notice)).type).toBe('warning');
  expect((await click(reject, notice, member)).content).toContain('待指定');
  expect((await state()).phase).toBe('select');
  const preview = action(latest(panel), 'preview');
  await click(preview, panel, actor, { ...form, member: actor });
  expect((await click(confirm, panel)).type).toBe('warning');
  expect((await click(action(latest(panel), 'confirm'), panel)).type).toBe('success');
  expect(notices()).toHaveLength(2);
  expect((await click(action(sent, 'accept'), notice, member)).type).toBe('warning');
  expect((await state()).phase).toBe('notified');
  expect(JSON.stringify(h.calls.filter(call => call.method === 'update'))).not.toContain('<at ');
});

it('checks current membership, group binding, operator and topic, including the last write guard', async () => {
  const { confirm, panel } = await prepare();
  const message = h.messages.get(original)!;
  const thread = message.threadId;
  message.threadId = 'omt_changed';
  expect((await click(confirm, panel)).type).toBe('warning');
  message.threadId = thread;
  const authorize = h.groupManager.authorize.bind(h.groupManager);
  const denied = vi.spyOn(h.groupManager, 'authorize').mockImplementation(async (...args) => args[3] === 'run.interrupt'
    ? { allowed: false, code: 'revoked', reason: 'revoked', action: args[3], source: 'explicit_deny' } : authorize(...args));
  expect((await click(confirm, panel)).type).toBe('warning');
  denied.mockRestore();
  await h.subscribe({ sources, enabled: false });
  expect((await click(confirm, panel)).type).toBe('warning');
  await h.subscribe({ sources });
  expect((await click(confirm, panel)).content).toBe('待指定');
  const picker = action(latest(panel), 'preview');
  await click(picker, panel, actor, form);
  const retry = action(latest(panel), 'confirm');
  const page = await h.service.listChatMembers();
  const send = h.service.reply;
  h.service.reply = async input => {
    h.service.listChatMembers = async () => ({ ...page, items: page.items.filter(item => item.memberId !== member) });
    return send(input);
  };
  await click(retry, panel);
  expect((await state()).phase).toBe('select');
  expect(notices()).toHaveLength(0);
  expect(h.calls.filter(call => call.method === 'send')).toHaveLength(0);
});

it('keeps other rules, services and groups separate and rechecks access on both write and recall', async () => {
  const { panel, confirm } = await prepare();
  await click(confirm, panel);
  const notice = (await state()).notice!;
  await click(action(notices()[0]!.input as LarkReplyInput, 'accept'), notice, member);
  const record = action(latest(notice), 'supplement');
  const authorize = h.groupManager.authorize.bind(h.groupManager);
  const session = (await h.mappings()).find(row => row.externalId === original)!.sessionId;
  const denyResult = () => vi.spyOn(h.groupManager, 'authorize').mockImplementation(async (...args) =>
    args[3] === 'task.view_result' && args[4] === session
      ? { allowed: false, code: 'revoked', reason: 'revoked', action: args[3], source: 'explicit_deny' } : authorize(...args));
  const denied = denyResult();
  const conclusion = '人工补充的专属结论';
  expect((await click(record, notice, member, { conclusion })).type).toBe('warning');
  expect((await state()).conclusion).toBeUndefined();
  denied.mockRestore();
  expect((await click(record, notice, member, { conclusion })).type).toBe('success');
  const binding = (await h.repos.collaboration.getDuty(h.scope)).scenarios!.alarm!;
  await h.repos.collaboration.updateDuty({ ...h.scope, chatId: other }, { expectedRevision: 0, scenarios: { alarm: binding } }, actor);
  await receive('om_diff_svc', alert('demo.other'));
  await receive('om_diff_rule', alert('demo.orders', 'other'));
  await receive('om_ambiguous', alert('demo.orders staging'));
  await receive('om_placeholder', alert('demo.orders', 'none'));
  for (const id of ['om_ambiguous', 'om_placeholder']) {
    expect((await saved(id)).final_elements?.some(el => el.element_id === 'alarm_open')).toBe(false);
  }
  await h.receive(h.fromUser({ messageId: 'om_ambiguous_quote', text: '分析', parentId: 'om_ambiguous', inThread: true, mentionBot: true }));
  await h.settle('om_ambiguous_quote');
  await receive('om_missing', '[critical] 【告警】订单延时');
  expect((await saved('om_missing')).final_elements?.some(el => el.element_id === 'alarm_open')).toBe(false);
  const revoked = denyResult();
  await receive('om_revoked');
  revoked.mockRestore();
  await h.subscribe({ enabled: false, sources });
  await receive('om_elsewhere', alert(), other);
  expect((await saved('om_elsewhere')).final_elements?.some(el => el.element_id === 'alarm_open')).toBe(true);
  await h.receive(h.fromUser({ messageId: 'om_disabled', text: '分析', parentId: 'om_revoked', inThread: true, mentionBot: true }));
  await h.settle('om_disabled');
  await h.subscribe({ sources });
  h.messages.get(notice)!.deleted = true;
  await receive('om_deleted');
  for (const id of ['om_diff_svc', 'om_diff_rule', 'om_ambiguous', 'om_ambiguous_quote', 'om_placeholder', 'om_missing', 'om_revoked', 'om_elsewhere', 'om_disabled', 'om_deleted']) {
    expect((await saved(id)).scenario_recall?.line ?? '').not.toContain(conclusion);
  }
  expect(h.prompts.join('\n')).not.toContain(conclusion);
}, 30_000);
