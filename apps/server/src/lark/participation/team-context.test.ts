import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import type { CollaborationScope } from '@dutydeck/shared';
import { LarkTeamContextReader } from './team-context.js';
import type { StoredLarkConfig } from '../../bots/config.js';
import type { LarkChat, LarkChatMessage, LarkChatsResult } from '../api/client.js';

const origin = { appId: 'cli_one', chatId: 'oc_origin' }, source = { appId: 'cli_one', chatId: 'oc_todo' };
const at = '2026-09-21T03:00:00.000Z';
const repositories: ReturnType<typeof createRepositories>[] = [];
afterEach(() => { for (const repo of repositories.splice(0)) repo.close(); });
const chat = (chatId: string, name = chatId): LarkChat => ({ chatId, name, external: false });
const message = (messageId: string, chatId = source.chatId, text = '个人待办真实进展'): LarkChatMessage => ({
  messageId, chatId, createTime: String(Date.parse(at)), messageType: 'text', rawContent: JSON.stringify({ text }),
  sender: { id: 'ou_person', type: 'user' }, mentions: [], deleted: false, updated: false
});

function setup(chats = [chat(origin.chatId), chat(source.chatId, '个人待办')], now = () => new Date(at)) {
  const repos = createRepositories(':memory:'); repositories.push(repos);
  const config = { appId: origin.appId, appSecret: 'synthetic', listening: true, groupToolsEnabled: true, fullTrustConfirmed: true, memoryEnabled: false } as StoredLarkConfig;
  const listChats = vi.fn(async (_token?: string): Promise<LarkChatsResult> => ({ items: chats, hasMore: false }));
  const listChatMessages = vi.fn(async (_input: unknown) => ({ items: [] as LarkChatMessage[], hasMore: false }));
  const canRead = vi.fn(async (_scope: CollaborationScope, _chat: LarkChat) => true), canSearch = vi.fn(async (_scope: CollaborationScope, _chat: LarkChat) => true);
  const readConfig = vi.fn(async () => config);
  const reader = new LarkTeamContextReader({ repository: repos.collaboration, readConfig,
    serviceFor: () => ({ listChats, listChatMessages }), canRead, canSearch, now });
  const observe = (scope = source, eventId = 'om_old', text = '个人待办部署完成') => repos.collaboration.observe({ scope,
    source: 'lark.message', eventId, messageId: eventId, occurredAt: at, receivedAt: at, senderKind: 'human', senderId: 'ou_person',
    text, origin: 'live', refs: [eventId], missing: [] });
  return { repos, config, reader, listChats, listChatMessages, canRead, canSearch, readConfig, observe };
}

describe('host team context reader', () => {
  it('prioritizes a named group and reads beyond the recent 30 observations without writes or participation', async () => {
    const f = setup([chat(origin.chatId), ...Array.from({ length: 9 }, (_, i) => chat(`oc_${i}`, `项目${i}`)), chat(source.chatId, '个人待办')]);
    await f.observe();
    for (let i = 0; i < 120; i++) await f.observe(source, `om_new_${i}`, '普通交流');
    const observe = vi.spyOn(f.repos.collaboration, 'observe'), settings = vi.spyOn(f.repos.collaboration, 'updateSettings');
    const list = vi.spyOn(f.repos.collaboration, 'listObservations');
    const result = await f.reader.read(origin, '看看我的个人待办');
    expect(result.sources).toHaveLength(8);
    expect(result.sources[0]).toMatchObject({ scope: source, name: '个人待办', status: 'partial', missing: expect.arrayContaining(['team_source_limit_reached']) });
    expect(result.observations.find(item => item.messageId === 'om_old')).toMatchObject({ scope: source, origin: 'history', senderId: 'ou_person', occurredAt: at });
    expect(list).toHaveBeenCalledWith(source, { afterSequence: 100, limit: 100 });
    expect(result.observations).toHaveLength(80);
    expect(observe).not.toHaveBeenCalled(); expect(settings).not.toHaveBeenCalled();
    expect(await f.repos.groupBindings.listByChannelBot('cli_one')).toEqual([]);
  });

  it('deduplicates live API messages over cache and exposes followups but not other groups\' memory', async () => {
    const f = setup(); f.config.memoryEnabled = true;
    await f.observe();
    const followup = await f.repos.collaboration.createFollowup({ scope: source, goal: '个人待办发布', createdBy: 'ou_person' });
    f.listChatMessages.mockResolvedValue({ items: [message('om_old')], hasMore: true });
    const result = await f.reader.read(origin, '个人待办');
    expect(result.observations.filter(item => item.messageId === 'om_old')).toHaveLength(1);
    expect(result.observations.find(item => item.messageId === 'om_old')?.text).toBe('个人待办真实进展');
    expect(result.observations.find(item => item.source === 'lark.team.followup')).toMatchObject({ scope: source, origin: 'external', refs: expect.arrayContaining([followup.id]) });
    expect(JSON.parse(result.observations.find(item => item.source === 'lark.team.followup')!.text)).toMatchObject({
      createdBy: 'ou_person', updatedBy: 'ou_person', createdAt: followup.createdAt, updatedAt: followup.updatedAt
    });
    expect(followup.ownerId).toBeUndefined();
    expect(result.observations.some(item => item.source === 'lark.team.memory')).toBe(false);
    expect(result.sources[0]).toMatchObject({ status: 'partial', missing: ['recent_history_partial'] });
  });

  it('rejects denied groups, departed groups and other apps before loading their cached content', async () => {
    const f = setup();
    await f.observe(); await f.observe({ appId: 'cli_two', chatId: 'oc_other' }, 'om_other', 'secret');
    await f.observe({ ...source, chatId: 'oc_departed' }, 'om_departed', 'secret');
    f.canRead.mockResolvedValue(false);
    const list = vi.spyOn(f.repos.collaboration, 'listObservations');
    const result = await f.reader.read(origin, '看看我的个人待办');
    // 查询里写了群名也不说明这个群存在。
    expect(result).toMatchObject({ sources: [], observations: [] });
    expect(list).not.toHaveBeenCalled(); expect(f.listChatMessages).not.toHaveBeenCalled();
  });

  it('drops cached observations on a platform 403 and records unavailable rather than an empty group', async () => {
    const f = setup(); await f.observe();
    f.listChatMessages.mockRejectedValue(Object.assign(new Error('forbidden'), { statusCode: 403 }));
    const result = await f.reader.read(origin, '个人待办');
    expect(result.observations).toEqual([]);
    expect(result.sources[0]).toMatchObject({ status: 'unavailable', missing: ['message_read_unavailable'] });
  });

  it.each([undefined, 'repeat'])('rejects incomplete group pagination with token %s', async token => {
    const f = setup(); f.listChats.mockResolvedValue({ items: [chat(source.chatId)], hasMore: true, pageToken: token });
    await expect(f.reader.read(origin, '个人待办')).rejects.toMatchObject({ code: 'TEAM_CONTEXT_PAGINATION_INCOMPLETE' });
    expect(f.listChatMessages).not.toHaveBeenCalled();
  });

  it('follows current group pagination and excludes mismatching message scope and p2p entries', async () => {
    const f = setup();
    f.listChats.mockResolvedValueOnce({ items: [chat(origin.chatId), { ...chat('oc_p2p'), chatMode: 'p2p' }], hasMore: true, pageToken: 'next' })
      .mockResolvedValueOnce({ items: [chat(source.chatId, '个人待办')], hasMore: false });
    f.listChatMessages.mockResolvedValue({ items: [message('om_ok'), message('om_bad', 'oc_other')], hasMore: false });
    const result = await f.reader.read(origin, '个人待办');
    expect(f.listChats).toHaveBeenNthCalledWith(2, 'next');
    expect(result.sources).toHaveLength(1);
    expect(result.observations.map(item => item.messageId)).toEqual(['om_ok']);
    expect(result.sources[0]?.missing).toEqual(['message_scope_mismatch']);
  });

  it('rechecks current membership and read policy before delivery without replacing frozen material', async () => {
    const f = setup(); await f.observe();
    const result = await f.reader.read(origin, '个人待办');
    const frozen = JSON.stringify(result);
    expect(await f.reader.authorize(origin, result)).toBe(true);
    expect(f.listChatMessages).toHaveBeenLastCalledWith({ chatId: source.chatId, pageSize: 1, order: 'desc' });
    expect(JSON.stringify(result)).toBe(frozen);
    f.canRead.mockResolvedValue(false);
    expect(await f.reader.authorize(origin, result)).toBe(false);
    f.canRead.mockResolvedValue(true); f.listChats.mockResolvedValue({ items: [chat(origin.chatId)], hasMore: false });
    expect(await f.reader.authorize(origin, result)).toBe(false);
    expect(f.listChatMessages).toHaveBeenCalledTimes(2);
  });

  it('rejects a platform read revocation even while the Bot remains a member and local policy allows reading', async () => {
    const f = setup(); await f.observe();
    const result = await f.reader.read(origin, '个人待办');
    const frozen = JSON.stringify(result);
    f.listChatMessages.mockRejectedValue(Object.assign(new Error('forbidden'), { statusCode: 403 }));
    expect(await f.reader.authorize(origin, result)).toBe(false);
    expect(f.listChats).toHaveBeenCalledTimes(2);
    expect(await f.canRead.mock.results.at(-1)!.value).toBe(true);
    expect(JSON.stringify(result)).toBe(frozen);
  });

  it('does not resurrect stored memory while memory is disabled and rejects changed Bot identity', async () => {
    const f = setup();
    await f.repos.collaboration.observe({ scope: source, source: 'lark.memory', eventId: 'memory', occurredAt: at, receivedAt: at,
      senderKind: 'system', text: 'old memory', origin: 'history', refs: [], missing: [] });
    expect((await f.reader.read(origin, '个人待办')).observations).toEqual([]);
    f.config.appId = 'cli_other';
    expect((await f.reader.read(origin, '个人待办')).sources).toEqual([]);
    expect(f.listChats).toHaveBeenCalledTimes(1);
  });

  it('does not read other groups\' memory by default and checks empty-context metadata without refetching group membership', async () => {
    const f = setup(); delete f.config.memoryEnabled;
    const result = await f.reader.read(origin, '个人待办');
    expect(result.observations.some(item => item.source === 'lark.team.memory')).toBe(false);
    expect(await f.reader.authorize(origin, { ...result, sources: [], observations: [] })).toBe(true);
    expect(f.listChats).toHaveBeenCalledTimes(1);
    // 只剩来源群名时也要核对：群名同样只给共享了的群。
    const empty = { ...result, observations: [] };
    expect(await f.reader.authorize(origin, empty)).toBe(true);
    expect(f.listChats).toHaveBeenCalledTimes(2);
    f.canRead.mockResolvedValue(false);
    expect(await f.reader.authorize(origin, empty)).toBe(false);
    f.canRead.mockResolvedValue(true);
    expect(await f.reader.authorize(origin, { ...empty, sources: [{ ...result.sources[0]!, scope: origin }] })).toBe(false);
    expect(await f.reader.authorize(origin, { ...empty, sources: [{ ...result.sources[0]!, scope: { appId: 'cli_other', chatId: source.chatId } }] })).toBe(false);
  });

  it('scores lexical overlap with the same relevance used for ordering', () => {
    const { reader } = setup();
    expect(reader.scorer('部署方案')('蓝绿方案已定')).toBeGreaterThan(0);
    expect(reader.scorer('Deploy plan')('deploy 已完成')).toBeGreaterThan(0);
    expect(reader.scorer('部署方案')('今天午饭吃什么')).toBe(0);
  });
});

describe('发起群能不能读其他群', () => {
  it.each([
    ['发起群不能读其他群', (f: ReturnType<typeof setup>) => f.canSearch.mockResolvedValue(false)],
    ['机器人不在发起群里', (f: ReturnType<typeof setup>) => f.listChats.mockResolvedValue({ items: [chat(source.chatId, '个人待办')], hasMore: false })]
  ] as const)('%s时什么都不读，已读到的材料复核也不通过', async (_name, change) => {
    const f = setup(); await f.observe();
    const before = await f.reader.read(origin, '个人待办');
    expect(before.observations).toHaveLength(1);
    change(f); f.listChatMessages.mockClear();
    expect(await f.reader.authorize(origin, before)).toBe(false);
    f.config.appSecret = 'rotated'; // 群列表缓存按配置区分，换一份强制重读。
    expect(await f.reader.read(origin, '个人待办')).toMatchObject({ sources: [], observations: [] });
    expect(f.listChatMessages).not.toHaveBeenCalled();
  });

  it('复核读平台期间关闭共享，这次复核不通过', async () => {
    const f = setup(); await f.observe();
    const result = await f.reader.read(origin, '个人待办');
    f.listChatMessages.mockImplementationOnce(async () => { f.canRead.mockResolvedValue(false); return { items: [], hasMore: false }; });
    expect(await f.reader.authorize(origin, result)).toBe(false);
  });
});

describe('team context cache and content recall', () => {
  it('finds content in the 50th unnamed group and reuses unchanged local results', async () => {
    const f = setup([chat(origin.chatId), ...Array.from({ length: 100 }, (_, i) => chat(`oc_${String(i).padStart(3, '0')}`, `工作组${i}`))]);
    const target = { ...origin, chatId: 'oc_050' };
    await f.observe(target, 'om_target', '张三今天完成了容量评估');
    const observations = vi.spyOn(f.repos.collaboration, 'listObservations');
    const followups = vi.spyOn(f.repos.collaboration, 'listFollowups');
    const first = await f.reader.read(origin, '张三今天进展');
    expect(first.sources[0]?.scope).toEqual(target);
    expect(first.observations.some(item => item.messageId === 'om_target')).toBe(true);
    expect(observations).toHaveBeenCalledTimes(100); expect(followups).toHaveBeenCalledTimes(100);
    await f.reader.read(origin, '张三今天进展');
    expect(observations).toHaveBeenCalledTimes(100); expect(followups).toHaveBeenCalledTimes(100);
    expect(f.listChats).toHaveBeenCalledOnce();
    expect(f.listChatMessages).toHaveBeenCalledTimes(16);
    await f.observe(target, 'om_new', '张三今天发布新版本');
    const updated = await f.reader.read(origin, '张三今天进展');
    expect(observations).toHaveBeenCalledTimes(101);
    expect(updated.observations.some(item => item.messageId === 'om_new')).toBe(true);
    f.config.appSecret = 'rotated';
    await f.reader.read(origin, '张三今天进展');
    expect(observations).toHaveBeenCalledTimes(201); expect(f.listChats).toHaveBeenCalledTimes(2);
  });

  it('does not reuse local material after read permission is revoked', async () => {
    const f = setup(); await f.observe();
    await f.reader.read(origin, '个人待办');
    const observations = vi.spyOn(f.repos.collaboration, 'listObservations');
    f.canRead.mockResolvedValue(false);
    expect((await f.reader.read(origin, '个人待办')).observations).toEqual([]);
    expect(observations).not.toHaveBeenCalled();
    expect(f.listChatMessages).toHaveBeenCalledOnce();
  });
});

describe('bounded team material cache', () => {
  it('skips oversized entries without truncating their search results and evicts by total bytes', async () => {
    const f = setup([chat(origin.chatId), ...Array.from({ length: 12 }, (_, i) => chat(`oc_${i}`))]);
    for (let group = 0; group < 12; group++) {
      for (let item = 0; item < (group === 11 ? 40 : 25); item++) {
        await f.observe({ ...origin, chatId: `oc_${group}` }, `om_${group}_${item}`, `needle${group} ${'x'.repeat(16000 - 20)}`);
      }
    }
    const observations = vi.spyOn(f.repos.collaboration, 'listObservations');
    const result = await f.reader.read(origin, 'needle11');
    expect(result.observations.some(item => item.messageId === 'om_11_39')).toBe(true);
    expect(observations).toHaveBeenCalledTimes(12);
    const cache = f.reader as unknown as { localBytes: number; local: Map<string, unknown> };
    expect(cache.localBytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(cache.local.size).toBeLessThan(11);
    const oldest = { ...origin, chatId: 'oc_0' };
    await f.reader.read(origin, 'needle11');
    expect(observations.mock.calls.filter(([target]) => target.chatId === 'oc_11')).toHaveLength(2);
    expect(observations.mock.calls.filter(([target]) => target.chatId === oldest.chatId)).toHaveLength(2);
    expect(cache.localBytes).toBeLessThanOrEqual(4 * 1024 * 1024);
  });
});

it('shares raw cached material across queries but expires both directory and local material after 30 seconds', async () => {
  let clock = new Date(at);
  const f = setup(undefined, () => clock); await f.observe();
  const observations = vi.spyOn(f.repos.collaboration, 'listObservations');
  await f.reader.read(origin, '个人待办');
  await f.reader.read(origin, '部署');
  expect(observations).toHaveBeenCalledOnce(); expect(f.listChats).toHaveBeenCalledOnce();
  clock = new Date(clock.getTime() + 30_001);
  await f.reader.read(origin, '部署');
  expect(observations).toHaveBeenCalledTimes(2); expect(f.listChats).toHaveBeenCalledTimes(2);
});
