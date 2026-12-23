// 外部群默认不响应：真实 runtime、SQLite、消息协调器和群管理，逐个入口确认不起任务、不判定。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../../../../../tests/support/wait-for-defaults.js';
import { chatFactsKey, externalGroupDeniedReason, groupOptionsKey } from '../../bots/group-facts.js';
import { buildEditedMessageEvent } from '../inbox/edited-message.js';
import { LarkTaskInbox } from '../inbox/task-inbox.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { createAlarmHarness, SCENARIO_BOT, SCENARIO_CHAT, SCENARIO_MEMBER, SCENARIO_REQUESTER, type AlarmHarness, type AlarmHarnessOptions } from '../scenarios/pack.test-helpers.js';

const { appId } = SCENARIO_BOT;
const monitor = { appId: 'cli_monitor', openId: 'ou_monitor', name: '监控' };
const open: AlarmHarness[] = [], directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const h of open.splice(0)) await h.close();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
async function start(options: AlarmHarnessOptions = {}) { const h = await createAlarmHarness(options); open.push(h); return h; }
const mark = (h: AlarmHarness, external: boolean | undefined) => h.repos.config.set(chatFactsKey(appId, SCENARIO_CHAT), JSON.stringify({ name: '客户群', ...(external === undefined ? {} : { external }), observedAt: new Date().toISOString() }));
const texts = (h: AlarmHarness) => h.calls.filter(call => call.method === 'replyText').map(call => (call.input as { text: string }).text);
const outbound = (h: AlarmHarness) => h.calls.filter(call => ['reply', 'replyText', 'send', 'sendText', 'addReaction'].includes(call.method));
const at = (h: AlarmHarness, messageId: string, patch: Partial<LarkMessageEvent> = {}) => h.receive({ ...h.fromUser({ messageId, text: '看下这个', mentionBot: true }), ...patch });

describe('外部群的每个入口', () => {
  it('@ 不起任务，一天只说明一次，重启后也不重复', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dutydeck-external-')); directories.push(directory);
    const h = await start({ directory });
    await mark(h, true);
    await at(h, 'om_1'); await h.settle('om_1');
    await at(h, 'om_2'); await h.settle('om_2');
    expect(h.prompts).toEqual([]);
    expect(texts(h)).toEqual([externalGroupDeniedReason]);
    expect(outbound(h)).toHaveLength(1);
    expect(await h.inboxRecord('om_1')).toMatchObject({ reason: 'access_denied' });
    open.splice(0); await h.close();
    const next = await start({ directory });
    await at(next, 'om_3'); await next.settle('om_3');
    expect(next.prompts).toEqual([]);
    expect(outbound(next)).toEqual([]);
  });

  it('几个人同时 @ 时也只说明一次', async () => {
    const h = await start();
    await mark(h, true);
    await Promise.all(['om_1', 'om_2', 'om_3'].map(id => at(h, id)));
    for (const id of ['om_1', 'om_2', 'om_3']) await h.settle(id);
    expect(texts(h)).toEqual([externalGroupDeniedReason]);
  });

  it('别的机器人 @ 不回话，免得互相刷屏', async () => {
    const h = await start();
    await mark(h, true);
    await at(h, 'om_1', { senderType: 'app', senderOpenId: monitor.openId }); await h.settle('om_1');
    expect(outbound(h)).toEqual([]);
  });

  it('任务话题里没 @ 的续聊不再接', async () => {
    const h = await start({ mentionPolicy: 'topic' });
    await mark(h, false);
    const first = h.fromUser({ messageId: 'om_1', text: '看下这个', mentionBot: true, threadId: 'omt_1', rootId: 'om_1' });
    await h.receive(first); await h.settle('om_1');
    expect(h.prompts).toHaveLength(1);
    await mark(h, true);
    const sent = outbound(h).length;
    await h.receive(h.fromUser({ messageId: 'om_2', text: '继续', parentId: 'om_1', threadId: 'omt_1', rootId: 'om_1' })); await h.settle('om_2');
    expect(h.prompts).toHaveLength(1);
    expect(outbound(h)).toHaveLength(sent);
  });

  it('积极接话的群里没 @ 的消息不判定、不进判定上下文', async () => {
    const h = await start({ participation: 'eager' });
    await mark(h, true);
    await h.receive(h.fromUser({ messageId: 'om_1', text: '有人知道这个报错吗' })); await h.settle('om_1');
    expect(h.decideCalls).toEqual([]);
    expect(await h.repos.collaboration.listDecisions(h.scope)).toHaveLength(0);
    expect((await h.repos.collaboration.snapshot(h.scope)).observations).toHaveLength(0);
  });

  it('场景包的来源消息不起任务', async () => {
    const h = await start({ participation: 'selective', bots: [monitor] });
    await h.subscribe({ sources: [{ appId: monitor.appId }] });
    await mark(h, true);
    await h.receive(h.fromBot(monitor, { messageId: 'om_alarm', content: JSON.stringify({ text: '[critical] 【告警】订单延时\n服务: demo.orders\n规则 ID: slow' }) })); await h.settle('om_alarm');
    expect(h.dispatched).toEqual([]);
    expect(outbound(h)).toEqual([]);
  });

  it('表情派活和已经发出去的卡片按钮都不执行', async () => {
    const h = await start({ configPatch: { reactionTriggerEmoji: 'FISTBUMP' } });
    await mark(h, false);
    h.fromUser({ messageId: 'om_source', text: '帮忙看下' });
    await h.coordinator.handleReaction('om_source', 'FISTBUMP', SCENARIO_REQUESTER, h.config);
    const record = (await h.repos.collaboration.listActions(h.scope)).find(action => action.kind.startsWith('confirm.reaction_task'))!;
    expect(record).toBeDefined();
    await mark(h, true);
    const click = () => h.coordinator.handleAction({ dutydeck_confirm: 'confirm', confirm_id: record.id, chat_id: SCENARIO_CHAT }, SCENARIO_REQUESTER, { chatId: SCENARIO_CHAT, messageId: record.receipt });
    expect(await click()).toEqual({ type: 'warning', content: externalGroupDeniedReason });
    const sent = outbound(h).length;
    h.fromUser({ messageId: 'om_other', text: '再看一个' });
    await h.coordinator.handleReaction('om_other', 'FISTBUMP', SCENARIO_REQUESTER, h.config);
    expect(outbound(h)).toHaveLength(sent);
    expect(h.prompts).toEqual([]);
  });

  it('开了「发起人采纳后才进入任务」也一样：话不变成建议，已发出的建议卡按钮不执行', async () => {
    const h = await start({ configPatch: { colleagueInput: 'adopt' } });
    await mark(h, false);
    await at(h, 'om_1');
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await mark(h, true);
    await at(h, 'om_2', { senderOpenId: SCENARIO_MEMBER }); await h.settle('om_2');
    expect(await h.repos.config.list!('lark.suggestions.')).toEqual([]);
    const value = { dutydeck_suggestion: 'adopt', record: 'a'.repeat(32), item: 'om_2', version: 'x' };
    expect(await h.coordinator.handleAction(value, SCENARIO_REQUESTER, { chatId: SCENARIO_CHAT, messageId: 'om_card' })).toEqual({ type: 'warning', content: externalGroupDeniedReason });
    expect(h.prompts).toHaveLength(1);
  });

  it('重启恢复没处理完的消息时同样拒绝，不补一句说明', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dutydeck-external-')); directories.push(directory);
    const h = await start({ directory });
    const event = h.fromUser({ messageId: 'om_pending', text: '看下这个', mentionBot: true });
    await new LarkTaskInbox(h.repos.config).claim(appId, { ...event, createTime: String(Date.now()) });
    await mark(h, true);
    open.splice(0); await h.close();
    const next = await start({ directory });
    await next.settle('om_pending');
    expect(next.prompts).toEqual([]);
    expect(outbound(next)).toEqual([]);
    expect((await next.inboxRecord('om_pending'))?.state).toBe('failed');
  });
});

describe('放开、未知和内部群', () => {
  it('管理员单独放开这个群后照常处理，关掉后立即停', async () => {
    const h = await start();
    await mark(h, true);
    await h.groupManager.updateOptions(appId, SCENARIO_CHAT, { externalAccess: 'allow' });
    await at(h, 'om_1'); await h.settle('om_1');
    expect(h.prompts).toHaveLength(1);
    await h.groupManager.updateOptions(appId, SCENARIO_CHAT, { externalAccess: 'deny' });
    await at(h, 'om_2'); await h.settle('om_2');
    expect(h.prompts).toHaveLength(1);
  });

  it('读不到标记时本租户的人照常使用；别的租户的人一说话就拒绝，群改记为外部群', async () => {
    const h = await start();
    await mark(h, undefined);
    await at(h, 'om_1', { tenantKey: 'tenant_home', senderTenantKey: 'tenant_home' }); await h.settle('om_1');
    await at(h, 'om_2'); await h.settle('om_2');
    expect(h.prompts).toHaveLength(2);
    await at(h, 'om_3', { tenantKey: 'tenant_home', senderTenantKey: 'tenant_other' }); await h.settle('om_3');
    await at(h, 'om_4', { tenantKey: 'tenant_home', senderTenantKey: 'tenant_home' }); await h.settle('om_4');
    expect(h.prompts).toHaveLength(2);
    expect(JSON.parse((await h.repos.config.get(chatFactsKey(appId, SCENARIO_CHAT)))!)).toMatchObject({ external: true, name: '客户群' });
  });

  it('别的租户的人编辑原消息补 @ 也拒绝并把群记为外部群；本租户的人补 @ 照常处理', async () => {
    const h = await start();
    await mark(h, undefined);
    const edited = async (messageId: string, tenantKey: string) => {
      h.fromUser({ messageId, text: '看下这个', mentionBot: true });
      const detail = await h.service.getMessage(messageId);
      const event = await buildEditedMessageEvent({ eventMessageId: messageId, detail: { ...detail, sender: { ...detail.sender, tenantKey } }, botOpenId: SCENARIO_BOT.openId, appId, tenantKey: 'tenant_home', resolveChatType: async () => 'group' });
      await h.coordinator.handleEdited(event!, h.config); await h.settle(messageId);
    };
    await edited('om_home', 'tenant_home');
    expect(h.prompts).toHaveLength(1);
    await edited('om_foreign', 'tenant_other');
    expect(h.prompts).toHaveLength(1);
    expect(texts(h)).toEqual([externalGroupDeniedReason]);
    expect(JSON.parse((await h.repos.config.get(chatFactsKey(appId, SCENARIO_CHAT)))!)).toMatchObject({ external: true });
  });

  it('按钮点击人来自别的租户时拒绝', async () => {
    const h = await start();
    await mark(h, undefined);
    const click = (senderTenantKey: string) => h.coordinator.handleAction({ dutydeck_confirm: 'confirm', confirm_id: 'missing', chat_id: SCENARIO_CHAT }, SCENARIO_MEMBER,
      { chatId: SCENARIO_CHAT, messageId: 'om_card', senderTenantKey, tenantKey: 'tenant_home' });
    expect(await click('tenant_home')).not.toMatchObject({ content: externalGroupDeniedReason });
    expect(await click('tenant_other')).toEqual({ type: 'warning', content: externalGroupDeniedReason });
  });

  it('内部群不受单群「不响应」影响，私聊也不受影响', async () => {
    const h = await start();
    await mark(h, false);
    await h.repos.config.set(groupOptionsKey(appId, SCENARIO_CHAT), JSON.stringify({ externalAccess: 'deny' }));
    await at(h, 'om_1'); await h.settle('om_1');
    expect(h.prompts).toHaveLength(1);
    await at(h, 'om_dm', { chatId: 'oc_dm', chatType: 'p2p', tenantKey: 'tenant_home', senderTenantKey: 'tenant_other' }); await h.settle('om_dm');
    expect(h.prompts).toHaveLength(2);
  });
});
