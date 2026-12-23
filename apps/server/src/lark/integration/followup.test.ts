import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import type { FollowupCard, FollowupEntry } from '../../followup/store.js';
import { LarkServiceError } from '../../bots/errors.js';
import { chatFactsKey } from '../../bots/group-facts.js';
import { buildLarkCard } from '../cards/layout.js';
import { followupCardInput } from '../cards/followup-card.js';
import { resolveCallback } from '../handlers/callbacks.js';
import { createFollowupChannel } from './followup.js';
import { setTopicMute } from '../session/topic-mute.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
const scope = { appId: 'cli_a', chatId: 'oc_team' };
const entry = (id: string, patch: Partial<FollowupEntry> = {}): FollowupEntry => ({ id, kind: 'item', key: `item:${id}`, title: `待办 ${id}`, url: 'https://todo.example/1', reasons: ['30 天没有更新了。'], itemId: id, missing: [], suggested: { dueDate: '2026-06-24' }, state: 'open', ...patch });
const card = (patch: Partial<FollowupCard> = {}): FollowupCard => ({ version: 1, id: 'c'.repeat(40), scope, generation: 1, kind: 'direct', to: { openId: 'ou_alice' }, title: '你有 1 条待办需要确认', lead: ['来自「团队待办」。'], entries: [entry('1')], tail: [], writable: true, priorities: ['P0', 'P1'], status: 'pending', createdAt: '2026-06-10T00:00:00.000Z', ...patch });

async function setup(config: Record<string, unknown> = {}) {
  const repos = createRepositories(':memory:'); cleanups.push(() => repos.close());
  await repos.config.set('lark.bots', JSON.stringify([{ appId: 'cli_a', appSecret: 'synthetic', listening: true, permissionMode: 'full-trust', fullTrustConfirmed: true, ...config }, { appId: 'cli_off', appSecret: 'synthetic', listening: false }, { appId: 'cli_b', appSecret: 'synthetic', listening: true }]));
  const client = { send: vi.fn(async (_input: any) => ({ messageId: 'om_1' })), reply: vi.fn(async (_input: any) => ({ messageId: 'om_2' })), update: vi.fn(async (_input: any) => ({})), sendDirectText: vi.fn(async () => ({})), sendText: vi.fn(async () => ({})), getChatPreflightInfo: async () => ({ name: '值班群' }), getContactUser: async () => ({ name: 'Alice' }) };
  const state = { external: 'internal', denied: false, member: true as boolean | Error, refusal: undefined as string | undefined };
  const options = { repositories: repos, groups: { externalStatus: async () => ({ state: state.external, denied: state.denied }) }, client: () => client, usageRefusal: async () => state.refusal,
    authorizeMember: async () => { if (state.member instanceof Error) throw state.member; return state.member; } } as any;
  return { repos, client, state, options, channel: createFollowupChannel(options) };
}

describe('能不能对外发', () => {
  it('依次核对监听、外部群、通知暂停、用量和负责人权限', async () => {
    const { channel, state, repos } = await setup(); expect(await channel.gate(scope, 'ou_admin')).toEqual({ state: 'ok' });
    state.member = false; expect(await channel.gate(scope, 'ou_admin')).toMatchObject({ state: 'lost' });
    // 查不到权限不能当成失去权限，否则平台抖动会把巡检停掉。
    state.member = new Error('平台不可用'); expect(await channel.gate(scope, 'ou_admin')).toMatchObject({ state: 'blocked' }); state.member = true;
    state.refusal = '本月用量已用完。'; expect(await channel.gate(scope, 'ou_admin')).toEqual({ state: 'blocked', message: '本月用量已用完。' }); state.refusal = undefined;
    const settings = await repos.collaboration.getSettings(scope); await repos.collaboration.updateSettings(scope, { expectedRevision: settings.revision, notificationsPaused: true }, 'ou_admin'); expect(await channel.gate(scope, 'ou_admin')).toMatchObject({ state: 'blocked', message: expect.stringContaining('暂停') });
    state.denied = true; expect(await channel.gate(scope, 'ou_admin')).toMatchObject({ state: 'blocked', message: expect.stringContaining('外部群') });
    expect(await channel.authorized(scope, 'ou_alice')).toBe(false); expect(await channel.gate({ ...scope, appId: 'cli_off' }, 'ou_admin')).toMatchObject({ state: 'blocked' });
  });
  it('只有一小时内核实过是内部群才算内部群', async () => {
    const { channel, repos } = await setup(); expect(await channel.internal(scope)).toBe(false);
    const read = (minutes: number, external: boolean) => repos.config.set(chatFactsKey(scope.appId, scope.chatId), JSON.stringify({ external, observedAt: new Date(Date.now() - minutes * 60_000).toISOString() }));
    await read(5, true); expect(await channel.internal(scope)).toBe(false);
    await read(5, false); expect(await channel.internal(scope)).toBe(true);
    // 上次核实已经过期，这次又没能重新核实。
    await read(120, false); expect(await channel.internal(scope)).toBe(false);
  });
  it('机器人停止监听或群不允许使用时，不能再写入和发送', async () => {
    const { channel, state } = await setup(); expect(await channel.open(scope)).toBe(true); state.external = 'unknown'; expect(await channel.open(scope)).toBe(true);
    state.denied = true; expect(await channel.open(scope)).toBe(false); await expect(channel.open({ ...scope, appId: 'cli_off' })).rejects.toThrow();
  });
  it('静音按话题的根消息或话题 ID 查', async () => {
    const { channel, repos } = await setup(); expect(await channel.topicMuted(scope, 'om_root')).toBe(false);
    await setTopicMute(repos.config, scope.appId, scope.chatId, ['om_root', 'omt_topic'], { muted: true, by: 'ou_alice', at: new Date().toISOString() });
    expect(await channel.topicMuted(scope, 'om_root')).toBe(true); expect(await channel.topicMuted(scope, 'omt_topic')).toBe(true); expect(await channel.topicMuted(scope, 'om_other')).toBe(false);
  });
  it('只处理正在监听的机器人；单机器人进程只处理自己那个', async () => {
    const { channel, options } = await setup(); expect(await channel.apps()).toEqual(['cli_a', 'cli_b']); expect(await createFollowupChannel({ ...options, onlyApp: 'cli_b' }).apps()).toEqual(['cli_b']);
  });
  it('免打扰时段读机器人设置', async () => {
    const { channel } = await setup({ notifyQuietHours: '22:00-08:00' }); expect(await channel.quietUntil('cli_a', new Date(2026, 5, 10, 23).getTime())).toBe(new Date(2026, 5, 11, 8).getTime()); expect(await channel.quietUntil('cli_a', new Date(2026, 5, 10, 12).getTime())).toBeUndefined();
  });
});

describe('发送', () => {
  it('个人事项发私信，汇总发群，收尾回到原话题；都带同一个去重编号', async () => {
    const { channel, client } = await setup();
    await channel.send(card()); expect(client.send).toHaveBeenLastCalledWith(expect.objectContaining({ receiveId: 'ou_alice', receiveIdType: 'open_id', idempotencyKey: 'c'.repeat(40) })); expect(client.send.mock.calls[0]![0]).not.toHaveProperty('chatId');
    await channel.send(card({ kind: 'group', to: { chatId: 'oc_team' } })); expect(client.send).toHaveBeenLastCalledWith(expect.objectContaining({ chatId: 'oc_team' }));
    await channel.send(card({ kind: 'closing', to: { chatId: 'oc_team', replyTo: 'om_topic' } })); expect(client.reply).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_topic', replyInThread: true }));
  });
  it('飞书明确拒收才算没发出；超时和服务端错误按结果不明处理', async () => {
    const { channel, client } = await setup();
    for (const [error, definite] of [[new LarkServiceError('X', '拒收', 400, { upstreamCode: 230013 }), true], [new LarkServiceError('X', '超时', 504), false], [new LarkServiceError('X', '内部错误', 502, { upstreamCode: 1, upstreamHttpStatus: 500 }), false], [new Error('断线'), false]] as const) {
      client.send.mockRejectedValueOnce(error); await expect(channel.send(card())).rejects.toMatchObject({ definite });
    }
  });
});

describe('卡片', () => {
  const buttons = (value: FollowupCard) => [...JSON.stringify(buildLarkCard(followupCardInput(value))).matchAll(/"dutydeck_followup":"(\w+)"/g)].map(match => match[1]);
  it('每种卡只有该有的按钮；处理过的条目不留按钮；没有删除', () => {
    expect(buttons(card())).toEqual(['keep', 'done', 'drop', 'mute']); expect(buttons(card({ writable: false }))).toEqual(['mute']);
    expect(buttons(card({ kind: 'preview', entries: [], writable: false }))).toEqual(['start']); expect(buttons(card({ kind: 'preview', entries: [], started: true }))).toEqual([]);
    expect(buttons(card({ kind: 'group', entries: [entry('1', { missing: ['owner'] }), entry('2', { kind: 'signal' })] }))).toEqual(['claim', 'mute', 'claim', 'mute']);
    expect(buttons(card({ entries: [entry('1', { kind: 'reopen' })] }))).toEqual(['reopen', 'mute']); expect(buttons(card({ kind: 'closing', entries: [entry('1', { kind: 'candidate' })] }))).toEqual(['record', 'skip']);
    for (const state of ['writing', 'done', 'muted', 'skipped', 'gone', 'unknown'] as const) expect(buttons(card({ entries: [entry('1', { state, note: '说明' })] }))).toEqual([]);
  });
  it('点了没能执行的原因写在卡片上', () => {
    expect(JSON.stringify(buildLarkCard(followupCardInput(card({ kind: 'preview', entries: [], notice: '待办来源的配置改过。' }))))).toContain('待办来源的配置改过。');
  });
  it('外部标题不能带进链接、提醒或格式', () => {
    const text = JSON.stringify(buildLarkCard(followupCardInput(card({ entries: [entry('1', { title: '<at id=all></at>[点我](https://bad.example)' })] })))); expect(text).not.toContain('<at id=all>'); expect(text).not.toContain('](https://bad.example)');
  });
  it('内容太多时换成精简版，按钮一个不少', async () => {
    const { channel, client } = await setup(); const long = card({ entries: Array.from({ length: 6 }, (_, index) => entry(String(index + 1), { reasons: ['长'.repeat(400)], missing: ['dueDate', 'priority'] })), tail: Array.from({ length: 12 }, () => '尾'.repeat(2_000)) });
    await channel.send(long); const drawn = JSON.stringify(buildLarkCard(client.send.mock.calls[0]![0])); expect([...drawn.matchAll(/"dutydeck_followup":"done"/g)]).toHaveLength(6); expect(drawn).toContain('其余没有列出');
  });
  it('回调只把卡片编号、条目编号和表单值交给巡检，操作人用回调里的身份', async () => {
    const act = vi.fn(async () => ({ type: 'success', content: 'ok' })), workflow = { dutydeck_followup: 'keep', card: 'c1', entry: '1', operator: 'ou_forged', form_value: { due: '2026-06-24 +0800', priority: 'P0' } };
    const [key, , handler] = resolveCallback(workflow)!; expect(key).toBe('dutydeck_followup');
    const ctx = { followups: { act }, reconcileConfig: { appId: 'cli_a' } } as any; await handler(ctx, { key, workflow, operatorOpenId: 'ou_alice', context: { messageId: 'om_1' } });
    expect(act).toHaveBeenCalledWith('cli_a', { action: 'keep', cardId: 'c1', entryId: '1', dueDate: '2026-06-24', priority: 'P0' }, 'ou_alice', { messageId: 'om_1' });
    expect(await handler(ctx, { key, workflow: { ...workflow, dutydeck_followup: 'delete' } })).toMatchObject({ type: 'error' }); expect(act).toHaveBeenCalledTimes(1);
  });
});
