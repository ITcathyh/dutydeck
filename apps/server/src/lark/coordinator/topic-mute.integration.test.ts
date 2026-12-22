import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../../tests/support/wait-for-defaults.js';
import { permissionOperation } from '@dutydeck/shared';
import { createAlarmHarness, SCENARIO_CHAT, SCENARIO_REQUESTER } from '../scenarios/pack.test-helpers.js';
import { atBot, colleagueHarness, message } from './colleague-input.test-helpers.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
async function start(options: Parameters<typeof colleagueHarness>[0] = {}) {
  const h = await colleagueHarness(options);
  cleanups.push(h.close);
  const shown = () => h.cards.map(card => h.textOf(card)).join('\n');
  return { ...h, shown, mute: (id = 'om_mute', sender = 'ou_alice', patch = {}) => h.say(message(id, '/mute', sender, patch)) };
}
const elsewhere = { threadId: 'omt_other', rootId: 'om_other_root' };

describe('单个话题静音', () => {
  it('没 @ 的消息不再处理；@ 照常；其他话题不受影响；/unmute 后恢复', async () => {
    const h = await start();
    await h.mute();
    expect(h.shown()).toContain('本话题已静音');
    await h.coordinator().receive(message('om_1', '你们看这个报错', 'ou_bob'), h.config);
    await vi.waitFor(async () => expect(await h.inbox('om_1')).toMatchObject({ state: 'ignored', reason: 'topic_muted' }));
    expect(await h.tasks()).toEqual([]);
    await h.say(message('om_2', '@_user_1 看下日志', 'ou_bob', atBot));
    await h.running('看下日志');
    await h.say(message('om_3', '另一个话题的事', 'ou_bob', elsewhere));
    await h.running('另一个话题的事');
    // 没 @ 的命令照常执行，否则解除不了。
    await h.say(message('om_4', '/unmute', 'ou_bob'));
    expect(h.shown()).toContain('本话题已解除静音');
    await h.say(message('om_5', '再看下配置', 'ou_bob'));
    await vi.waitFor(async () => expect((await h.task('再看下配置'))?.status).toBe('queued'));
  });

  it('/status 写明是谁静音的；重启和换会话后仍有效；重复静音只说明现状', async () => {
    const h = await start();
    await h.mute('om_mute', 'ou_bob');
    await h.mute('om_mute2');
    expect(h.shown()).toContain('本话题已经静音');
    await h.restart();
    await h.say(message('om_status', '/status', 'ou_alice', atBot));
    expect(h.textOf(h.cards.at(-1))).toMatch(/本话题已静音.*乙 于/);
    await h.say(message('om_new', '/new 重新来', 'ou_alice', atBot));
    await h.running('重新来');
    await h.say(message('om_1', '随口一说', 'ou_bob'));
    expect(await h.tasks()).toHaveLength(1);
    await h.say(message('om_2', '接着查', 'ou_bob', atBot));
    await vi.waitFor(async () => expect(await h.tasks()).toHaveLength(2));
  });

  it('没有使用权的人不能静音；不在话题里、私聊、带多余内容时说明原因，不生效', async () => {
    const h = await start({ config: { allowedUsers: [{ openId: 'ou_alice', name: '甲' }] } });
    await h.mute('om_x', 'ou_stranger', atBot);
    await h.mute('om_plain', 'ou_alice', { threadId: undefined, rootId: undefined, ...atBot });
    expect(h.shown()).toContain('请在要静音的群话题里发送这条命令');
    await h.say(message('om_args', '/mute 一小时', 'ou_alice', atBot));
    expect(h.shown()).toContain('/mute 未执行');
    expect(await h.repos.config.list!('lark.topic-mute.')).toEqual([]);
  });

  it('已经在跑的任务照常完成并发结果', async () => {
    const h = await start();
    await h.say(message('om_1', '修改接口', 'ou_alice', atBot));
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.mute();
    await h.finish(0);
    await vi.waitFor(() => expect(h.shown()).toContain('已处理。'));
    expect((await h.task('修改接口'))?.status).toBe('completed');
  });

  it('静音后 @ 起的任务不发过程卡，只发结果；没静音的话题照发过程卡', async () => {
    const h = await start();
    await h.mute();
    const before = h.cards.length;
    await h.say(message('om_1', '@_user_1 看下日志', 'ou_alice', atBot));
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    expect(h.cards.slice(before)).toEqual([]);
    await h.finish(0);
    await vi.waitFor(() => expect(h.cards.slice(before).map(card => h.textOf(card)).join('')).toContain('已处理。'));
    const muted = h.cards.length;
    await h.say(message('om_2', '另一个话题的事', 'ou_alice', elsewhere));
    await vi.waitFor(() => expect(h.prompts).toHaveLength(2));
    await vi.waitFor(() => expect(h.cards.length).toBeGreaterThan(muted));
  });

  it('静音的话题里别人没 @ 的话不变成建议，@ 了的照常变成建议；任务结束不另发提醒', async () => {
    const h = await start({ config: { colleagueInput: 'adopt' } });
    await h.say(message('om_1', '@_user_1 修改接口', 'ou_alice', atBot));
    await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
    await h.mute();
    await h.say(message('om_b1', '随口一说', 'ou_bob'));
    expect(await h.suggestions()).toEqual([]);
    await h.say(message('om_b2', '@_user_1 把超时改成 5 秒', 'ou_bob', atBot));
    expect((await h.suggestions())[0]!.items).toHaveLength(1);
    await h.finish(0);
    await vi.waitFor(() => expect(h.textOf(h.suggestionCards().at(-1))).toContain('任务已经结束'));
    await vi.waitFor(async () => expect((await h.suggestions())[0]!.ended?.notice).toBe('done'));
    expect(h.cards.some(card => card.taskName === '还有建议没处理')).toBe(false);
  });

  it('需要人审批的卡片照发', async () => {
    const h = await start({ onSend: emit => emit({ type: 'permission_request', data: { id: 'native_1', title: '修改 config/app.yaml', status: 'pending',
      operation: permissionOperation('acp_tool_call', 'edit', {}, [], [{ path: 'config/app.yaml' }]), options: [{ id: 'once', label: '一次', kind: 'allow_once' }] } }) });
    await h.mute();
    await h.say(message('om_1', '@_user_1 修改接口', 'ou_alice', atBot));
    await vi.waitFor(() => expect(h.shown()).toContain('config/app.yaml'));
    expect(h.buttons(h.cards.find(card => h.textOf(card).includes('config/app.yaml'))).length).toBeGreaterThan(0);
  });

  it('积极接话的群里：静音的话题不再判定，没 @ 的 /unmute 仍能解除，解除后恢复判定', async () => {
    const h = await createAlarmHarness({ participation: 'eager', mentionPolicy: 'always' });
    cleanups.push(async () => { await h.close(); });
    const say = async (messageId: string, text: string, mentionBot = false, patch = {}) => { await h.receive({ ...h.fromUser({ messageId, text, mentionBot, threadId: 'omt_1', rootId: 'om_1' }), ...patch }); };
    const muted = async () => (await h.repos.config.list!('lark.topic-mute.')).filter(row => row.key.includes(SCENARIO_CHAT)).map(row => JSON.parse(row.value).muted);
    await say('om_1', '看下这个', true); await h.settle('om_1');
    expect(h.prompts).toHaveLength(1);
    await say('om_2', '/mute', true);
    await vi.waitFor(async () => expect(await muted()).toEqual([true, true]));
    const judged = h.decideCalls.length;
    await say('om_3', '有人知道这个报错吗'); await h.settle('om_3');
    expect(await h.inboxRecord('om_3')).toMatchObject({ reason: 'topic_muted' });
    expect(h.decideCalls).toHaveLength(judged);
    // 由没发起过请求的人来解除：平时这样的命令会交给判定。
    await say('om_4', '/unmute', false, { senderOpenId: SCENARIO_REQUESTER });
    await vi.waitFor(async () => expect(await muted()).toEqual([false, false]));
    await say('om_5', '那这个配置呢');
    await vi.waitFor(() => expect(h.prompts.length + h.decideCalls.length).toBeGreaterThan(1 + judged));
  });
});
