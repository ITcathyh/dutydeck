// 群记忆范围的协调器级回归：真实 DutydeckRuntime + SQLite + 真实 LarkMessageCoordinator。
// 锁定 shared 下 A 群 /remember 的内容在 B 群可见、per-group 下不可见，以及切换范围不丢数据。
import { memoryCoordinatorHarness } from '../../../../tests/support/memory-coordinator.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { larkBotsConfigKey } from '../bots/config.js';
import { chatFactsKey } from '../bots/group-facts.js';
import type { LarkMessageEvent } from '../lark/listener/listener.js';
import { larkMemoryScope } from './scope.js';
import '../../../../tests/support/wait-for-defaults.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const event = (id: string, text: string, patch: Partial<LarkMessageEvent> = {}): LarkMessageEvent => ({
  messageId: id, chatId: 'oc_a', chatType: 'group', threadId: `omt_${id}`, rootId: `om_root_${id}`,
  senderOpenId: 'ou_alice', senderType: 'user', messageType: 'text', content: JSON.stringify({ text }),
  mentions: [{ key: '@_user_1', name: 'Dock', openId: 'ou_bot' }], ...patch
});

const harness = () => memoryCoordinatorHarness(cleanups, ['cli_memory'], ['oc_a', 'oc_b']);

describe('Lark group memory scope through the coordinator', () => {
  const remembered = '部署前必须先跑 smoke 测试';
  // 命令与注入链路读存储里的机器人配置，切换范围要写回存储，handle 的 config 参数只是入口快照。
  const useScope = async (h: Awaited<ReturnType<typeof harness>>, groupMemoryScope: 'shared' | 'per-group') => {
    const config = { ...h.config, groupMemoryScope };
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([config]));
    return config;
  };

  it('shared: group B sees what group A remembered, in /memory and in the injected prompt', async () => {
    const h = await harness();
    await h.coordinator.handle(event('om_r', `/remember ${remembered}`), h.config);
    await h.waitCards(1);
    expect(h.lastCardText()).toContain('已保存为群共享记忆');

    await h.coordinator.handle(event('om_list_b', '/memory', { chatId: 'oc_b' }), h.config);
    await h.waitCards(2);
    expect(h.lastCardText()).toContain('本机器人所在各群共享，共 1 条记忆');
    expect(h.lastCardText()).toContain(remembered);

    await h.coordinator.handle(event('om_ask_b', '继续', { chatId: 'oc_b' }), h.config);
    await h.waitPrompts(1);
    expect(h.prompts[0]).toContain(remembered);
  });

  it('per-group: group B cannot see, inject or forget what group A remembered', async () => {
    const h = await harness();
    const perGroup = await useScope(h, 'per-group');
    await h.coordinator.handle(event('om_r', `/remember ${remembered}`), perGroup);
    await h.waitCards(1);
    expect(h.lastCardText()).toContain('已保存为本群独立记忆');
    const id = h.lastCardText().match(/mem_[0-9a-f]{8}/)?.[0]!;
    expect((await h.memoryStore.list(larkMemoryScope('cli_memory', 'oc_a', 'group', 'per-group'))).map(entry => entry.content)).toEqual([remembered]);
    expect(await h.memoryStore.list(larkMemoryScope('cli_memory', 'oc_a', 'group'))).toEqual([]);

    // /memory：A 群看得到并标明范围，B 群是空的。
    await h.coordinator.handle(event('om_list_a', '/memory'), perGroup);
    await h.waitCards(2);
    expect(h.lastCardText()).toContain('本群独立记忆（各群记忆互不可见），共 1 条');
    await h.coordinator.handle(event('om_list_b', '/memory', { chatId: 'oc_b' }), perGroup);
    await h.waitCards(3);
    expect(h.lastCardText()).toContain('本群还没有保存的记忆');
    expect(h.lastCardText()).not.toContain(remembered);

    // /forget：B 群用 A 群的编号删不掉。
    await h.coordinator.handle(event('om_forget_b', `/forget ${id}`, { chatId: 'oc_b' }), perGroup);
    await h.waitCards(4);
    expect(h.lastCardText()).toContain('/forget 未执行');
    expect(await h.memoryStore.list(larkMemoryScope('cli_memory', 'oc_a', 'group', 'per-group'))).toHaveLength(1);

    // 注入：B 群的任务不带 A 群的记忆，A 群的带。
    await h.coordinator.handle(event('om_ask_b', '继续', { chatId: 'oc_b' }), perGroup);
    await h.waitPrompts(1);
    expect(h.prompts[0]).not.toContain(remembered);
    await h.coordinator.handle(event('om_ask_a', '继续'), perGroup);
    await h.waitPrompts(2);
    expect(h.prompts[1]).toContain(remembered);

    // 视图目录按群分开。
    await vi.waitFor(async () => {
      const { readFile } = await import('node:fs/promises');
      expect(await readFile(join(h.cwd, 'memory', 'cli_memory', 'group_oc_a', 'MEMORY.md'), 'utf8')).toContain(remembered);
    });
  });

  it('switching scope keeps both pools: old shared memory is not migrated or deleted and returns when switched back', async () => {
    const h = await harness();
    await h.coordinator.handle(event('om_shared', '/remember 共享池里的旧记忆'), h.config);
    await h.waitCards(1);
    const perGroup = await useScope(h, 'per-group');

    // 切到 per-group：本群从空开始，旧共享池不进 /memory 也不进任务注入。
    await h.coordinator.handle(event('om_list_1', '/memory'), perGroup);
    await h.waitCards(2);
    expect(h.lastCardText()).toContain('本群还没有保存的记忆');
    await h.coordinator.handle(event('om_own', '/remember 本群自己的新记忆'), perGroup);
    await h.waitCards(3);
    await h.coordinator.handle(event('om_ask', '继续'), perGroup);
    await h.waitPrompts(1);
    expect(h.prompts[0]).toContain('本群自己的新记忆');
    expect(h.prompts[0]).not.toContain('共享池里的旧记忆');
    expect((await h.memoryStore.list(larkMemoryScope('cli_memory', 'oc_a', 'group'))).map(entry => entry.content)).toEqual(['共享池里的旧记忆']);

    // 切回 shared：继续用旧池，按群池的内容不混入。
    const shared = await useScope(h, 'shared');
    await h.coordinator.handle(event('om_list_2', '/memory', { chatId: 'oc_b' }), shared);
    await h.waitCards(5);
    expect(h.lastCardText()).toContain('本机器人所在各群共享，共 1 条记忆');
    expect(h.lastCardText()).toContain('共享池里的旧记忆');
    expect(h.lastCardText()).not.toContain('本群自己的新记忆');
    expect((await h.memoryStore.list(larkMemoryScope('cli_memory', 'oc_a', 'group', 'per-group'))).map(entry => entry.content)).toEqual(['本群自己的新记忆']);
  });

  const markExternal = (h: Awaited<ReturnType<typeof harness>>, chatId: string, external = true) =>
    h.repos.config.set(chatFactsKey('cli_memory', chatId), JSON.stringify({ external, observedAt: new Date().toISOString() }));
  const contents = async (h: Awaited<ReturnType<typeof harness>>, groupScope?: 'per-group', chatId = 'oc_a') =>
    (await h.memoryStore.list(larkMemoryScope('cli_memory', chatId, 'group', groupScope))).map(entry => entry.content);

  it('external group: the mark switches every command and the prompt to the own pool at once, and shared memory is neither deleted nor copied', async () => {
    const h = await harness();
    await h.coordinator.handle(event('om_before', '/remember 内部的发布约定'), h.config);
    await h.waitCards(1);
    const sharedId = h.lastCardText().match(/mem_[0-9a-f]{8}/)![0];
    await h.coordinator.handle(event('om_ask_before', '发布约定是什么'), h.config);
    await h.waitPrompts(1);
    expect(h.prompts[0]).toContain('内部的发布约定');

    // 同一个进程、同一份机器人设置，只多了外部群标记。
    await markExternal(h, 'oc_a');
    const next = async (id: string, text: string, chatId = 'oc_a') => {
      const before = h.cards.length;
      await h.coordinator.handle(event(id, text, { chatId }), h.config);
      await h.waitCards(before + 1);
      await vi.waitFor(() => expect(h.lastCardText()).toContain('记'));
      return h.lastCardText();
    };
    expect(await next('om_list', '/memory')).toContain('本群还没有保存的记忆');
    expect(await next('om_forget', `/forget ${sharedId}`)).toContain('/forget 未执行');
    expect(await next('om_add', '/remember 外部客户的称呼习惯')).toContain('已保存为本群独立记忆');
    expect(await next('om_ignore', '/memory ignore 不要记报价')).toContain('已添加不许记规则');
    // /status 的记忆行同样读本群池：群共享池最近的失败不出现在这里。
    await h.memoryStore.updateState(larkMemoryScope('cli_memory', 'oc_b', 'group'), { lastFailureAt: { extraction: '2026-01-01T00:00:00.000Z' } });
    expect(await next('om_status', '/status')).toContain('最近无失败');
    expect(await next('om_status_b', '/status', 'oc_b')).toContain('最近失败');
    expect(await h.memoryStore.listIgnoreRules(larkMemoryScope('cli_memory', 'oc_a', 'group'))).toEqual([]);

    await h.coordinator.handle(event('om_ask_after', '发布约定和称呼习惯'), h.config);
    await h.waitPrompts(2);
    expect(h.prompts[1]).toContain('外部客户的称呼习惯');
    expect(h.prompts[1]).not.toContain('内部的发布约定');

    // 原有共用记忆原样保留，内部群照常使用，也看不到外部群的内容。
    expect(await contents(h)).toEqual(['内部的发布约定']);
    expect(await contents(h, 'per-group')).toEqual(['外部客户的称呼习惯']);
    const other = await next('om_list_b', '/memory', 'oc_b');
    expect(other).toContain('内部的发布约定');
    expect(other).not.toContain('外部客户的称呼习惯');
  });

  it('还没确认内外部的群：仍用共享池，/memory、/forget 和提示词只涉及本群的条目，确认是内部群后恢复', async () => {
    const h = await harness();
    await h.coordinator.handle(event('om_a', '/remember 内部的发布约定'), h.config);
    await h.waitCards(1);
    const foreignId = h.lastCardText().match(/mem_[0-9a-f]{8}/)![0];
    // 跨群合并来的条目没有来源群，也不能给看。
    await h.memoryStore.add(larkMemoryScope('cli_memory', 'oc_a', 'group'), { content: '几个群合并出的发布规则', source: 'consolidation' });
    await h.repos.config.set(chatFactsKey('cli_memory', 'oc_b'), JSON.stringify({ unread: true, observedAt: '2026-01-01T00:00:00.000Z' }));
    const next = async (id: string, text: string) => {
      const before = h.cards.length;
      await h.coordinator.handle(event(id, text, { chatId: 'oc_b' }), h.config);
      await h.waitCards(before + 1);
      return JSON.stringify(h.cards.slice(before));
    };
    const empty = await next('om_b_empty', '/memory');
    expect(empty).toContain('本群还没有保存的记忆');
    expect(empty).toContain('现在确认不了本群是不是外部群');
    expect(await next('om_b_forget', `/forget ${foreignId}`)).toContain('/forget 未执行');
    expect(await next('om_b_add', '/remember 本群的发布窗口')).toContain('已保存为群共享记忆');
    const listed = await next('om_b_list', '/memory');
    expect(listed).toContain('本群记下的记忆，共 1 条'); expect(listed).toContain('本群的发布窗口');
    for (const hidden of ['内部的发布约定', '几个群合并出的发布规则']) expect(listed).not.toContain(hidden);
    await h.coordinator.handle(event('om_b_ask', '发布约定、规则和窗口是什么', { chatId: 'oc_b' }), h.config);
    await h.waitPrompts(1);
    expect(h.prompts[0]).toContain('本群的发布窗口');
    for (const hidden of ['内部的发布约定', '几个群合并出的发布规则', '各群共享的记忆']) expect(h.prompts[0]).not.toContain(hidden);

    // 池没换：三条都在共享池里，确认后马上都看得到，写入时记的来源群也没变。
    expect(await contents(h)).toEqual(['内部的发布约定', '几个群合并出的发布规则', '本群的发布窗口']);
    expect((await h.memoryStore.list(larkMemoryScope('cli_memory', 'oc_b', 'group'))).at(-1)).toMatchObject({ chatId: 'oc_b' });
    await markExternal(h, 'oc_b', false);
    const restored = await next('om_b_after', '/memory');
    expect(restored).toContain('本机器人所在各群共享，共 3 条记忆'); expect(restored).toContain('内部的发布约定');
  });

  it('external group: per-group setting stays on the same own pool', async () => {
    const h = await harness();
    const perGroup = await useScope(h, 'per-group');
    await markExternal(h, 'oc_a');
    await h.coordinator.handle(event('om_r', `/remember ${remembered}`), perGroup);
    await h.waitCards(1);
    expect(h.lastCardText()).toContain('已保存为本群独立记忆');
    expect(await contents(h, 'per-group')).toEqual([remembered]);
    expect(await contents(h)).toEqual([]);
  });

  it('groups marked internal keep following the bot setting', async () => {
    const h = await harness();
    await markExternal(h, 'oc_a', false);
    await h.coordinator.handle(event('om_r', `/remember ${remembered}`), h.config);
    await h.waitCards(1);
    expect(h.lastCardText()).toContain('已保存为群共享记忆');
    expect(await contents(h)).toEqual([remembered]);
  });

  it('external group: conventions another bot saved to its shared pool are not injected, its own-pool ones are', async () => {
    const h = await harness();
    // 对端机器人自己还没读到外部群标记，以本机器人已确认的为准。
    const peer = { ...h.config, appId: 'cli_peer', name: 'Peer' };
    await h.repos.config.set(larkBotsConfigKey, JSON.stringify([h.config, peer]));
    const add = (groupScope: 'shared' | 'per-group', content: string) => h.memoryStore.add(larkMemoryScope('cli_peer', 'oc_a', 'group', groupScope),
      { content, topic: 'conventions', source: 'user', chatId: 'oc_a' });
    await add('shared', '对端共用池的发布约定'); await add('per-group', '对端本群池的发布约定');
    await h.coordinator.handle(event('om_1', '发布约定'), h.config);
    await h.waitPrompts(1);
    expect(h.prompts[0]).toContain('对端共用池的发布约定');
    await markExternal(h, 'oc_a');
    await h.coordinator.handle(event('om_2', '发布约定'), h.config);
    await h.waitPrompts(2);
    expect(h.prompts[1]).toContain('对端本群池的发布约定');
    expect(h.prompts[1]).not.toContain('对端共用池的发布约定');
  });
});
