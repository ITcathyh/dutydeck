// 服务主动发进群里的提醒：群明确是不许响应的外部群时改为私信发起人一次，其余情况照常发。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import { larkBotsConfigKey, readLarkConfig } from '../../bots/config.js';
import { LarkServiceError } from '../../bots/errors.js';
import { LarkConfirmCards } from '../cards/confirm-cards.js';
import { deliverableStatuses, externalGroup, externalGroups, internalGroup } from '../coordinator/colleague-input.test-helpers.js';
import { LarkWorkbench } from '../workflow/workbench.js';
import { externalGroupDenied, withholdLarkNotice } from './external-withhold.js';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); });
async function fixture(web = true) {
  const repos = createRepositories(':memory:'); cleanups.push(() => repos.close());
  await repos.config.set(larkBotsConfigKey, JSON.stringify([{ appId: 'cli_a', appSecret: 'fixture', workspace: '/tmp', defaultAgentId: 'mock', listening: true, allowedUsers: [], allowedEmails: [],
    ...(web ? { webBaseUrl: 'https://dock.example.test/' } : {}) }]));
  const { status, groupManager: groups } = externalGroups();
  const service = {
    callOpenApi: vi.fn(async (_path: string, _init: any): Promise<any> => ({ data: { message_id: 'om_dm' } })),
    replyText: vi.fn(async (_input: any) => ({ messageId: 'om_text' })), reply: vi.fn(async (_input: any) => ({ messageId: 'om_card' })), update: vi.fn(async () => ({ messageId: 'om_card' })), send: vi.fn(async () => ({ messageId: 'om_direct' }))
  };
  const log = { warn: vi.fn() };
  const deps = { store: repos.config, groups, client: () => service as any, log };
  const place = { appId: 'cli_a', chatId: 'oc_group', chatType: 'group', openId: 'ou_alice', senderType: 'user', sessionId: 'ses_1' };
  return { repos, status, groups, service, log, deps, place, told: () => service.callOpenApi.mock.calls.map(([, init]) => init.body) };
}

describe('withholdLarkNotice', () => {
  it('明确不许响应时私信一次，同一个 key 之后不再说，别的 key 照说', async () => {
    const h = await fixture();
    h.status.mockResolvedValue(externalGroup);
    expect(await withholdLarkNotice(h.deps, h.place, 'k1', '任务没有执行。')).toBe(true);
    expect(await withholdLarkNotice(h.deps, h.place, 'k1', '任务没有执行。')).toBe(true);
    expect(h.told()).toEqual([expect.objectContaining({ receive_id: 'ou_alice', content: expect.stringContaining('https://dock.example.test/sessions/ses_1') })]);
    expect(h.told()[0].uuid.length).toBeLessThanOrEqual(50);
    await withholdLarkNotice(h.deps, h.place, 'k2', '任务没有执行。');
    expect(h.told()).toHaveLength(2);
  });

  it.each(deliverableStatuses)('%s：返回 false，由调用方照常发进群里', async (_name, answer) => {
    const h = await fixture();
    h.status.mockImplementation(answer);
    expect(await withholdLarkNotice(h.deps, h.place, 'k', '提醒')).toBe(false);
    expect(h.told()).toEqual([]);
  });

  it('私聊不核对外部群；没接群管理时也照常发', async () => {
    const h = await fixture();
    h.status.mockResolvedValue(externalGroup);
    expect(await externalGroupDenied(h.deps, { ...h.place, chatType: 'p2p' })).toBe(false);
    expect(await externalGroupDenied({ store: h.repos.config }, h.place)).toBe(false);
  });

  it.each([['机器人', { senderType: 'app' }], ['网页管理员', { openId: 'installation_owner' }], ['没有发起人', { openId: undefined }]])('%s 发起的没有人可私信：不发群也不报错', async (_name, patch) => {
    const h = await fixture();
    h.status.mockResolvedValue(externalGroup);
    expect(await withholdLarkNotice(h.deps, { ...h.place, ...patch }, 'k', '提醒')).toBe(true);
    expect(h.told()).toEqual([]);
  });

  it('暂时发不出去时抛给调用方重试，最多五次；飞书明确拒绝时只试一次', async () => {
    const h = await fixture();
    h.status.mockResolvedValue(externalGroup);
    h.service.callOpenApi.mockRejectedValue(new Error('network down'));
    for (let i = 0; i < 4; i++) await expect(withholdLarkNotice(h.deps, h.place, 'k', '提醒')).rejects.toThrow('network down');
    for (let i = 0; i < 3; i++) expect(await withholdLarkNotice(h.deps, h.place, 'k', '提醒')).toBe(true);
    expect(h.service.callOpenApi).toHaveBeenCalledTimes(5);
    h.service.callOpenApi.mockClear();
    h.service.callOpenApi.mockRejectedValue(new LarkServiceError('LARK_OPENAPI_ERROR', 'no permission', 502, { upstreamHttpStatus: 400 }));
    for (let i = 0; i < 2; i++) expect(await withholdLarkNotice(h.deps, h.place, 'rejected', '提醒')).toBe(true);
    expect(h.service.callOpenApi).toHaveBeenCalledTimes(1);
  });
});

describe('确认卡', () => {
  const request = (cards: LarkConfirmCards, extra = {}) => cards.request({ kind: 'demo', scope: { appId: 'cli_a', chatId: 'oc_group' }, requesterId: 'ou_alice', replyTo: { messageId: 'om_1' }, title: '确认', summary: '摘要', payload: {}, ...extra });
  const build = (h: Awaited<ReturnType<typeof fixture>>) => {
    const cards = new LarkConfirmCards({ repository: h.repos.collaboration, readConfig: appId => readLarkConfig(h.repos.config, appId), serviceFor: () => h.service as any, externalDenied: scope => externalGroupDenied(h.deps, scope), log: h.log });
    cards.register('demo', { authorize: async () => true, apply: async () => '完成' });
    return cards;
  };
  it('不发进外部群也不登记，放行后能重新发；私聊确认卡照发', async () => {
    const h = await fixture(), cards = build(h);
    h.status.mockResolvedValue(externalGroup);
    expect(await request(cards)).toBeUndefined();
    expect(h.service.reply).not.toHaveBeenCalled();
    expect(await request(cards, { directTo: 'ou_alice', dedupeKey: 'direct' })).toMatchObject({ cardMessageId: 'om_direct' });
    h.status.mockResolvedValue(internalGroup);
    expect(await request(cards)).toMatchObject({ cardMessageId: 'om_card' });
    expect(h.service.reply).toHaveBeenCalledTimes(1);
  });
  it.each(deliverableStatuses)('%s：照常发进群里', async (_name, answer) => {
    const h = await fixture();
    h.status.mockImplementation(answer);
    expect(await request(build(h))).toMatchObject({ cardMessageId: 'om_card' });
  });
});

describe('Leader 的文字进展', () => {
  const build = async (h: Awaited<ReturnType<typeof fixture>>) => {
    await h.repos.config.set('workbench.target.work_1', JSON.stringify({ appId: 'cli_a', chatId: 'oc_group', replyMessageId: 'om_root', replyInThread: true }));
    return new LarkWorkbench(h.repos, {} as any, (() => ({})) as any, (() => ({})) as any, async () => true, { client: () => h.service as any, groups: h.groups, log: h.log });
  };
  it('不发进外部群，私信发起人一次，不带原文', async () => {
    const h = await fixture(), workbench = await build(h);
    h.status.mockResolvedValue(externalGroup);
    for (let i = 0; i < 2; i++) await workbench.notice('work_1', 'Leader 需要补充信息：密钥在哪', 'dlg:needs_context', 'ou_alice');
    expect(h.service.replyText).not.toHaveBeenCalled();
    expect(h.told()).toHaveLength(1);
    expect(h.told()[0].content).not.toContain('密钥');
  });
  it.each(deliverableStatuses)('%s：照常发进话题', async (_name, answer) => {
    const h = await fixture(), workbench = await build(h);
    h.status.mockImplementation(answer);
    await workbench.notice('work_1', 'Leader 规划失败', 'dlg:failed', 'ou_alice');
    expect(h.service.replyText).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'om_root', text: 'Leader 规划失败' }));
    expect(h.told()).toEqual([]);
  });
});
