import { afterEach, describe, expect, it, vi } from 'vitest';
import { RuntimeError, type FollowupChange, type FollowupItem, type FollowupPatrolSettingsInput, type FollowupSignal } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';
import { FollowupPatrols, FollowupSendError, type FollowupAction, type FollowupChannel } from './patrol.js';
import { FollowupUnknownResult, type FollowupSource, type FollowupWriter } from './sources.js';
import { FollowupStore, type FollowupCard } from './store.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

const scope = { appId: 'cli_a', chatId: 'oc_team' }, day = 86_400_000;
const admin = 'ou_admin', alice = 'ou_alice', bob = 'ou_bob';
type Sent = FollowupCard & { messageId: string };

/** 真实 SQLite 存档，假来源、假飞书、可拨动的时钟。 */
function setup(options: { settings?: Partial<FollowupPatrolSettingsInput>; replyWithinMs?: number } = {}) {
  const repos = createRepositories(':memory:'); cleanups.push(() => repos.close());
  // 2026-06-10 周三 09:00，下一个计划时刻是 6 月 15 日周一 10:00。
  const clock = { now: new Date(2026, 5, 10, 9, 0).getTime() };
  const ago = (days: number) => new Date(clock.now - days * day).toISOString();
  const data = { items: [] as FollowupItem[], signals: [] as FollowupSignal[], complete: true, writable: true, recordsRequester: false, readError: undefined as Error | undefined, writeError: undefined as Error | undefined, gate: undefined as Promise<void> | undefined };
  const writes: Array<{ change: FollowupChange; writer: FollowupWriter }> = [];
  let version = 1, created = 0;
  const bump = () => String(++version);
  const item = (id: string, patch: Partial<FollowupItem> = {}): FollowupItem => ({ id, title: `待办 ${id}`, status: 'open', owner: { id: 'alice', name: 'Alice' }, dueDate: '2026-12-01', priority: 'P1', updatedAt: ago(30), version: bump(), ...patch });
  const source: FollowupSource = {
    get option() { return { id: 'team-todos/todos', name: '团队待办', writable: data.writable, signals: true, ...(data.writable ? {} : { note: '这个来源只能读取。' }) }; },
    get recordsRequester() { return data.recordsRequester; },
    read: async () => { if (data.readError) throw data.readError; return { items: structuredClone(data.items), complete: data.complete, priorities: ['P0', 'P1', 'P2'], signals: structuredClone(data.signals) }; },
    get: async id => { if (data.readError) throw data.readError; return structuredClone(data.items.find(candidate => candidate.id === id)); },
    write: async (change, writer) => {
      await data.gate; await writer.assertCurrent();
      if (data.writeError) throw data.writeError;
      writes.push({ change, writer });
      if (change.kind === 'create') {
        const id = `new${++created}`; data.items.push(item(id, { title: change.title, owner: change.owner, dueDate: change.dueDate, updatedAt: ago(0) }));
        return { id };
      }
      const { kind: _kind, id, expectedVersion: _expected, note: _note, requestedBy: _by, ...patch } = change;
      Object.assign(data.items.find(candidate => candidate.id === id)!, patch, { version: bump(), updatedAt: ago(0) }, patch.status && patch.status !== 'open' ? { closedAt: ago(0) } : {});
      return {};
    }
  };
  const messages: Sent[] = [], updates: FollowupCard[] = [], texts: Array<{ to: unknown; text: string }> = [];
  const world = { external: new Set<string>(), muted: new Set<string>(), members: new Set([admin, alice, bob]), quiet: undefined as number | undefined, gate: { state: 'ok' } as Awaited<ReturnType<FollowupChannel['gate']>>, send: undefined as ((card: FollowupCard) => void) | undefined, lookupFails: false };
  const channel: FollowupChannel = {
    apps: async () => [scope.appId], gate: async () => world.gate, quietUntil: async () => world.quiet,
    authorized: async (_scope, openId) => { if (world.lookupFails) throw new Error('查不到'); return world.members.has(openId); },
    internal: async ({ chatId }) => !world.external.has(chatId), topicMuted: async (_scope, root) => world.muted.has(root),
    chatName: async () => '值班群', personName: async (_app, openId) => ({ [admin]: '管理员', [alice]: 'Alice', [bob]: 'Bob' })[openId],
    // 飞书按编号去重：同一编号只算一条消息。
    send: async card => { world.send?.(card); const existing = messages.find(item => item.id === card.id); if (existing) return existing; const sent = { ...structuredClone(card), messageId: `om_${messages.length + 1}` }; messages.push(sent); return sent; },
    update: async card => { updates.push(structuredClone(card)); },
    text: async (_app, to, text) => { texts.push({ to, text }); }
  };
  const store = new FollowupStore(repos.config), warn = vi.fn();
  const create = () => new FollowupPatrols({ store, sources: { list: () => [source.option], resolve: id => { if (id !== 'team-todos/todos') throw new RuntimeError('FOLLOWUP_SOURCE_UNAVAILABLE', '来源不可用。', 409); return source; } }, channel, log: { warn }, now: () => clock.now, replyWithinMs: options.replyWithinMs ?? 2_000 });
  const harness = {
    service: create(), store, clock, ago, data, item, writes, messages, updates, texts, world, warn, repos,
    restart() { harness.service = create(); },
    settings: { source: 'team-todos/todos', responsible: { openId: admin, name: '管理员' }, owners: { alice, bob }, ...options.settings } as FollowupPatrolSettingsInput,
    async save(patch: Partial<FollowupPatrolSettingsInput> = {}) {
      Object.assign(harness.settings, patch);
      const { revision } = await harness.service.view(scope);
      const view = await harness.service.save(scope, harness.settings, revision); await harness.service.idle(); return view;
    },
    async tick() { await harness.service.tick(); await harness.service.idle(); },
    /** 拨到第几周的周一 10:01，再轮询一次。 */
    async week(number: number) { clock.now = new Date(2026, 5, 15 + (number - 1) * 7, 10, 1).getTime(); await harness.tick(); },
    async click(card: FollowupCard, action: FollowupAction, by: string | undefined, entryId?: string, form: { dueDate?: string; priority?: string } = {}) {
      const sent = messages.find(item => item.id === card.id)!;
      const toast = await harness.service.act(scope.appId, { action, cardId: card.id, ...(entryId ? { entryId } : {}), ...form }, by, { messageId: sent.messageId }); await harness.service.idle(); return toast;
    },
    /** 建好、预览、由负责人点开始。返回之后发出的消息从零计。 */
    async live() {
      await harness.save(); const preview = messages.at(-1)!;
      expect(preview.kind).toBe('preview');
      expect(await harness.click(preview, 'start', admin)).toMatchObject({ type: 'success' });
    },
    kinds: () => messages.map(card => card.kind), card: async (id: string) => (await store.card(scope.appId, id))!,
    clear() { messages.length = 0; updates.length = 0; texts.length = 0; }
  };
  return harness;
}

describe('预览', () => {
  it('只私信负责人；到点也不联系别人、不写待办，直到本人点开始', async () => {
    const h = setup(); h.data.items = [h.item('a'), h.item('b', { owner: undefined })]; h.data.signals = [{ key: 'queue', title: '队列积压', count: 5, days: 3, lastAt: h.ago(1) }];
    expect(await h.save()).toMatchObject({ state: 'preview', revision: 1 });
    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]).toMatchObject({ kind: 'preview', to: { openId: admin }, entries: [] });
    expect([...h.messages[0]!.lead, ...h.messages[0]!.tail].join('\n')).toContain('会私信 Alice（1 条）');
    await h.week(1); await h.week(2);
    // 内容没变，预览也不重发。
    expect(h.messages).toHaveLength(1); expect(h.texts).toEqual([]); expect(h.writes).toEqual([]);
    expect((await h.service.view(scope)).lastRun).toMatchObject({ outcome: 'unchanged' });
    h.data.items.push(h.item('c', { owner: { id: 'bob' } })); await h.week(3);
    expect(h.messages.map(card => card.to)).toEqual([{ openId: admin }, { openId: admin }]);
  });
  it('只有收到预览的本人能点开始；点了马上发第一次，重复点不再发', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.save();
    const preview = h.messages[0]!;
    expect(await h.click(preview, 'start', alice)).toMatchObject({ type: 'warning' });
    expect(await h.click(preview, 'start', undefined)).toMatchObject({ type: 'warning' });
    expect((await h.service.view(scope)).state).toBe('preview');
    await h.click(preview, 'start', admin);
    expect(h.kinds()).toEqual(['preview', 'direct', 'group']);
    expect(await h.click(preview, 'start', admin)).toMatchObject({ content: '已经开始了，不用再点。' });
    expect(h.messages).toHaveLength(3);
  });
  it('改来源、负责人、人员对应或检查项后回到预览，旧卡失效；只改阈值照常运行', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.live();
    const direct = h.messages.find(card => card.kind === 'direct')!;
    expect(await h.save({ staleDays: 20 })).toMatchObject({ state: 'live' });
    expect(await h.save({ owners: { alice } })).toMatchObject({ state: 'preview' });
    expect(h.messages.at(-1)).toMatchObject({ kind: 'preview' });
    expect(await h.click(direct, 'done', alice, '1')).toMatchObject({ type: 'warning' });
    expect(h.writes).toEqual([]);
  });
  it('并发保存只有一份生效；负责人不在本群时不能保存', async () => {
    const h = setup(); await h.save();
    await expect(h.service.save(scope, h.settings, 0)).rejects.toMatchObject({ code: 'FOLLOWUP_REVISION_CONFLICT' });
    await expect(h.service.save(scope, { ...h.settings, responsible: { openId: 'ou_outsider' } }, 1)).rejects.toMatchObject({ code: 'FOLLOWUP_RESPONSIBLE_INVALID' });
  });
});

describe('提醒频率', () => {
  it('同一个人的多条合成一张；群里只列没有负责人的和总数', async () => {
    const h = setup(); h.data.items = [h.item('a'), h.item('b'), h.item('c', { owner: { id: 'bob' } }), h.item('d', { owner: undefined })]; await h.live();
    const directs = h.messages.filter(card => card.kind === 'direct');
    expect(directs.map(card => [card.to, card.entries.length])).toEqual(expect.arrayContaining([[{ openId: alice }, 2], [{ openId: bob }, 1]])); expect(directs).toHaveLength(2);
    const group = h.messages.at(-1)!;
    expect(group).toMatchObject({ kind: 'group', to: { chatId: scope.chatId }, entries: [{ key: 'item:d' }] });
    expect(JSON.stringify([group.lead, group.tail])).not.toContain('待办 a');
  });
  it('没有事就什么都不发', async () => {
    const h = setup(); h.data.items = [h.item('a', { updatedAt: h.ago(1) })]; await h.live(); h.clear();
    h.data.items = []; await h.week(1); await h.week(2);
    expect(h.messages).toEqual([]);
  });
  it('没回应的隔周、隔四周再私信，三次后只留在汇总里；群汇总没变化不发', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.live(); h.clear();
    const seen: Array<[number, string]> = [];
    for (let week = 1; week <= 16; week++) { const before = h.messages.length; h.data.items[0]!.updatedAt = h.ago(30); await h.week(week); for (const card of h.messages.slice(before)) seen.push([week, card.kind]); }
    // 开始在 6 月 10 日：一周后（第 2 个周一）、再隔两周各私信一次，之后停止，并在汇总里列一次。
    expect(seen.filter(([, kind]) => kind === 'direct')).toHaveLength(2);
    const group = seen.filter(([, kind]) => kind === 'group'); expect(group).toHaveLength(1);
    expect(group[0]![0]).toBeGreaterThan(seen.filter(([, kind]) => kind === 'direct').at(-1)![0]);
    expect(h.messages.at(-1)!.tail.join()).toContain('已提醒 3 次');
  });
  it('有人动过那条之后，提醒次数从头算', async () => {
    const h = setup({ settings: { ignoreLimit: 1 } }); h.data.items = [h.item('a')]; await h.live(); h.clear();
    await h.week(2); expect(h.kinds()).toEqual(['group']);
    h.clear(); h.data.items = [h.item('a')]; await h.week(3);
    expect(h.kinds()).toContain('direct');
  });
  it('积压很多时一次最多私信 10 人，其余下周接着来，没提醒过的人优先', async () => {
    const people = Array.from({ length: 23 }, (_, index) => `ou_p${index}`), h = setup(); for (const person of people) h.world.members.add(person);
    h.data.items = people.map(person => h.item(person, { owner: { id: person, name: person, openId: person } }));
    await h.save(); expect(h.messages[0]!.tail.join('\n')).toContain('另外 13 人排到之后几周'); await h.click(h.messages[0]!, 'start', admin);
    const reached = () => h.messages.filter(card => card.kind === 'direct').map(card => (card.to as { openId: string }).openId);
    const first = reached(); expect(new Set(first).size).toBe(10); expect(h.messages.at(-1)!.lead.join()).toContain('另外 13 人排到之后几周');
    await h.week(1); expect(new Set(reached()).size).toBe(20); await h.week(2); expect(new Set(reached()).size).toBe(23); expect(reached()).toHaveLength(30);
  });
  it('「别再提醒」之后不再私信也不计入变化；待办有改动后恢复', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.live();
    const direct = h.messages.find(card => card.kind === 'direct')!;
    expect(await h.click(direct, 'mute', bob, '1')).toMatchObject({ type: 'warning' });
    expect(await h.click(direct, 'mute', alice, '1')).toMatchObject({ type: 'success' }); h.clear();
    for (let week = 1; week <= 6; week++) await h.week(week);
    expect(h.messages).toEqual([]);
    h.data.items = [h.item('a')]; await h.week(7);
    expect(h.kinds()).toContain('direct');
  });
  it('信号点过「别再提醒」，过了统计窗口再出现也不提醒', async () => {
    const h = setup(); const queue = { key: 'queue', title: '队列积压', count: 5, days: 3, lastAt: h.ago(1) }; h.data.signals = [queue]; await h.live();
    await h.click(h.messages.at(-1)!, 'mute', bob, '1'); h.clear();
    h.data.signals = []; await h.week(1); h.data.signals = [queue]; await h.week(2); await h.week(3);
    expect(h.messages).toEqual([]);
  });
});

describe('重复触发与重启', () => {
  it('同一个计划时刻只跑一次，反复轮询和重启都不重发', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.live(); h.clear();
    h.data.items.push(h.item('b', { owner: { id: 'bob' } })); await h.week(1); const count = h.messages.length;
    expect(count).toBe(2);
    await Promise.all([h.service.tick(), h.service.tick()]); h.restart(); await h.tick();
    expect(h.messages).toHaveLength(count);
  });
  it('发到一半退出，重启后接着发剩下的，已发的不重发、已提醒的不重复计数', async () => {
    const h = setup(); h.data.items = [h.item('a'), h.item('c', { owner: { id: 'bob' } })]; await h.live(); h.clear();
    h.data.items = [h.item('a'), h.item('c', { owner: { id: 'bob' } })];
    let sends = 0; h.world.send = () => { if (++sends > 1) throw new Error('连接断开'); };
    await h.week(1);
    expect(h.messages).toHaveLength(1); expect((await h.service.view(scope)).lastRun).toMatchObject({ outcome: 'running' });
    h.world.send = undefined; h.restart(); h.data.items = []; h.clock.now += 60_000; await h.tick();
    expect(h.kinds()).toEqual(['direct', 'direct']);
    expect(h.messages.filter(card => card.kind === 'direct').map(card => (card.to as { openId: string }).openId).sort()).toEqual([alice, bob]);
    expect([...(await h.store.tracks(scope)).values()].map(track => track.unanswered)).toEqual([1, 1]);
  });
  it('结果不明的消息过了飞书去重时间就不再重发', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.live(); h.clear(); h.data.items = [h.item('a')];
    let sends = 0; h.world.send = card => { if (card.kind === 'direct') { sends++; throw new Error('超时'); } };
    await h.week(1); h.clock.now += 60_000; await h.tick(); expect(sends).toBe(2);
    h.clock.now += 60 * 60_000; await h.tick(); await h.tick(); expect(sends).toBe(2);
    expect((await h.service.view(scope)).lastRun?.outcome).not.toBe('running');
  });
  it('停机错过不到三天会补跑，更久就等下一周', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.live(); h.clear(); h.data.items = [h.item('a')];
    h.clock.now = new Date(2026, 5, 19, 10, 0).getTime(); await h.tick(); expect(h.messages).toEqual([]);
    h.clock.now = new Date(2026, 5, 23, 10, 0).getTime(); await h.tick(); expect(h.kinds()).toContain('direct');
  });
  it('写入途中重启：标成结果未知，不自动重做', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.live(); const direct = h.messages.find(card => card.kind === 'direct')!;
    await h.store.changeCard(scope.appId, direct.id, card => ({ ...card, entries: card.entries.map(entry => ({ ...entry, state: 'writing' as const })) }));
    h.restart(); await h.tick();
    expect((await h.card(direct.id)).entries[0]).toMatchObject({ state: 'unknown' }); expect(h.writes).toEqual([]);
    expect(await h.click(direct, 'done', alice, '1')).toMatchObject({ type: 'info' }); expect(h.writes).toEqual([]);
  });
});

describe('卡片写入', () => {
  it('负责人点一次就写入，操作人取自回调，并记下提出人；非负责人被拒', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.live(); const direct = h.messages.find(card => card.kind === 'direct')!;
    expect(await h.click(direct, 'keep', bob, '1', { dueDate: '2026-06-30' })).toMatchObject({ type: 'warning' }); expect(h.writes).toEqual([]);
    expect(await h.click(direct, 'keep', alice, '1', { dueDate: '2026-06-01' })).toMatchObject({ type: 'warning' }); expect(h.writes).toEqual([]);
    expect(await h.click(direct, 'keep', alice, '1', { dueDate: '2026-06-30' })).toMatchObject({ type: 'success' });
    expect(h.writes).toMatchObject([{ change: { kind: 'update', id: 'a', dueDate: '2026-06-30', requestedBy: { id: 'alice', openId: alice, name: 'Alice' } }, writer: { operator: { openId: alice }, origin: { chatId: scope.chatId } } }]);
    expect((h.writes[0]!.change as { note: string }).note).toContain('提出人：Alice');
    expect(await h.click(direct, 'done', alice, '1')).toMatchObject({ type: 'info' }); expect(h.writes).toHaveLength(1);
  });
  it('发卡之后有人改过：不覆盖，刷新后要再点一次', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.live(); const direct = h.messages.find(card => card.kind === 'direct')!;
    h.data.items = [h.item('a', { title: '改过的标题' })];
    expect(await h.click(direct, 'done', alice, '1')).toMatchObject({ type: 'warning' }); expect(h.writes).toEqual([]);
    expect(h.updates.at(-1)!.entries[0]).toMatchObject({ title: '改过的标题', state: 'open' });
    await h.click(direct, 'done', alice, '1'); expect(h.writes).toMatchObject([{ change: { status: 'done' } }]);
  });
  it('已经被别人关掉、删掉，或来源读不到时都不写', async () => {
    const h = setup(); h.data.items = [h.item('a'), h.item('b'), h.item('c')]; await h.live(); const direct = h.messages.find(card => card.kind === 'direct')!;
    const id = (key: string) => direct.entries.find(entry => entry.key === `item:${key}`)!.id;
    h.data.items = [h.item('a', { status: 'done', closedAt: h.ago(0) }), h.data.items[2]!];
    await h.click(direct, 'keep', alice, id('a')); await h.click(direct, 'keep', alice, id('b'));
    h.data.readError = new RuntimeError('FOLLOWUP_SOURCE_FAILED', '读取失败。', 502); expect((await h.click(direct, 'keep', alice, id('c'))).content).toContain('没有写入');
    expect(h.writes).toEqual([]); expect((await h.card(direct.id)).entries.map(entry => entry.state).sort()).toEqual(['done', 'gone', 'open']);
  });
  it('确定没写成可以再点；结果未知就停下', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.live(); const direct = h.messages.find(card => card.kind === 'direct')!;
    h.data.writeError = new RuntimeError('FOLLOWUP_WRITE_FAILED', '没有接受这次修改。', 502);
    expect(await h.click(direct, 'done', alice, '1')).toMatchObject({ content: '没有接受这次修改。' }); expect((await h.card(direct.id)).entries[0]!.state).toBe('open');
    h.data.writeError = new FollowupUnknownResult('超时');
    expect(await h.click(direct, 'done', alice, '1')).toMatchObject({ type: 'error' }); expect((await h.card(direct.id)).entries[0]!.state).toBe('unknown');
  });
  it('写得慢时先回「正在写入」，期间重复点不会写两次', async () => {
    const h = setup({ replyWithinMs: 10 }); h.data.items = [h.item('a')]; await h.live(); const direct = h.messages.find(card => card.kind === 'direct')!;
    let release!: () => void; h.data.gate = new Promise(resolve => { release = resolve; });
    const act = () => h.service.act(scope.appId, { action: 'done', cardId: direct.id, entryId: '1' }, alice, { messageId: direct.messageId });
    expect(await Promise.all([act(), act()])).toEqual(expect.arrayContaining([expect.objectContaining({ content: expect.stringContaining('正在写入') })]));
    release(); await h.service.idle(); expect(h.writes).toHaveLength(1); expect((await h.card(direct.id)).entries[0]!.state).toBe('done');
  });
  it('写入前巡检被关掉就不写', async () => {
    const h = setup({ replyWithinMs: 10 }); h.data.items = [h.item('a')]; await h.live(); const direct = h.messages.find(card => card.kind === 'direct')!;
    let release!: () => void; h.data.gate = new Promise(resolve => { release = resolve; });
    await h.service.act(scope.appId, { action: 'done', cardId: direct.id, entryId: '1' }, alice, { messageId: direct.messageId });
    h.settings.enabled = false; await h.service.save(scope, h.settings, (await h.service.view(scope)).revision); release(); await h.service.idle();
    expect(h.writes).toEqual([]);
  });
  it('认领反复出现的问题才立项，之后按关联认出来，不再提醒；同样的待办已存在时不重复新增', async () => {
    const h = setup(); h.data.signals = ['queue', 'disk'].map((key, index) => ({ key, title: `告警 ${key}`, count: 5 - index, days: 3, lastAt: h.ago(1) })); await h.live(); const group = h.messages.at(-1)!;
    expect(group.entries).toHaveLength(2); expect(h.writes).toEqual([]);
    h.data.items.push(h.item('exists', { title: '告警 disk', updatedAt: h.ago(0) }));
    expect(await h.click(group, 'claim', 'ou_outsider', '1')).toMatchObject({ type: 'warning' }); expect(h.writes).toEqual([]);
    await h.click(group, 'claim', bob, '1'); expect((await h.click(group, 'claim', bob, '2')).content).toContain('没有重复新增');
    expect(h.writes).toMatchObject([{ change: { kind: 'create', title: '告警 queue', owner: { openId: bob }, signalKey: 'queue' } }]);
    expect((h.writes[0]!.change as { description: string }).description).toMatch(/5 次[\s\S]*提出人：Bob/);
    h.clear(); await h.week(1); expect(h.messages).toEqual([]);
  });
  it('关闭后又出现：负责人点一下重新打开；外部系统有提出人字段时不重复写进说明', async () => {
    const h = setup(); h.data.recordsRequester = true; h.data.items = [h.item('a', { status: 'done', closedAt: h.ago(5), signalKeys: ['queue'], conclusion: '加了限流' })]; h.data.signals = [{ key: 'queue', title: '队列积压', count: 1, days: 1, lastAt: h.ago(1) }]; await h.live();
    const direct = h.messages.find(card => card.kind === 'direct')!; expect(direct.entries[0]!.reasons.join()).toContain('加了限流');
    await h.click(direct, 'reopen', alice, '1'); expect(h.writes).toMatchObject([{ change: { status: 'open' } }]);
    expect((h.writes[0]!.change as { note: string }).note).not.toContain('提出人');
  });
  it('来源只读时只提醒，点写入按钮被拒，「别再提醒」仍可用', async () => {
    const h = setup(); h.data.writable = false; h.data.items = [h.item('a')]; await h.live(); const direct = h.messages.find(card => card.kind === 'direct')!;
    expect(direct.writable).toBe(false); expect(await h.click(direct, 'done', alice, '1')).toMatchObject({ type: 'warning' }); expect(h.writes).toEqual([]);
    expect(await h.click(direct, 'mute', alice, '1')).toMatchObject({ type: 'success' });
  });
});

describe('异常', () => {
  it('来源超时或数据不对：不提醒任何人，重试后仍失败只私信负责人一次', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.live(); h.clear();
    h.data.readError = new RuntimeError('FOLLOWUP_SOURCE_INVALID', '返回的数据格式不对。', 502); await h.week(1);
    expect((await h.service.view(scope)).lastRun).toMatchObject({ outcome: 'failed', message: expect.stringContaining('稍后自动重试') });
    for (let index = 0; index < 10; index++) { h.clock.now += 2 * 60 * 60_000; await h.tick(); }
    expect(h.texts).toEqual([{ to: { openId: admin }, text: expect.stringContaining('没有提醒任何人') }]); expect(h.messages).toEqual([]);
    await h.week(2); for (let index = 0; index < 10; index++) { h.clock.now += 2 * 60 * 60_000; await h.tick(); } expect(h.texts).toHaveLength(1);
    h.data.readError = undefined; await h.week(3); expect(h.kinds()).toContain('direct');
  });
  it('来源没读全时，不把看不到的待办当成处理完了', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.live(); const items = h.data.items;
    h.data.items = []; h.data.complete = false; await h.week(1); expect([...(await h.store.tracks(scope)).values()]).toMatchObject([{ unanswered: 1 }]);
    h.data.items = items; h.data.complete = true; h.clear(); h.clock.now += 60_000; await h.tick(); expect(h.kinds()).not.toContain('direct');
  });
  it('负责人不在群里或私信发不出时，列进汇总，不改发给别人', async () => {
    const h = setup(); h.world.members.delete(bob); h.data.items = [h.item('a'), h.item('b', { owner: { id: 'bob' } }), h.item('c', { owner: { id: 'stranger', name: '外部同事' } })];
    h.world.send = card => { if (card.kind === 'direct') throw new FollowupSendError('对方关闭了私信', true); }; await h.live();
    expect(h.kinds()).toEqual(['preview', 'group']); const tail = h.messages.at(-1)!.tail.join('\n');
    expect(tail).toContain('待办 a：私信没发出去'); expect(tail).toContain('负责人不在本群'); expect(tail).toContain('没有对应到飞书账号'); expect(h.messages.at(-1)!.entries).toEqual([]);
    expect([...(await h.store.tracks(scope)).values()]).toEqual([]);
  });
  it('查不到某人在不在群里时整次重试，不猜', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.live(); h.clear(); h.data.items = [h.item('a')];
    h.world.lookupFails = true; await h.week(1); expect(h.messages).toEqual([]); h.world.lookupFails = false; h.clock.now += 11 * 60_000; await h.tick(); expect(h.kinds()).toContain('direct');
  });
  it('免打扰时段和用量用完时等着，恢复后继续，只发一次', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.live(); h.clear(); h.data.items = [h.item('a')];
    h.world.quiet = h.clock.now + 10 * day; await h.week(1); expect(h.messages).toEqual([]);
    h.world.quiet = undefined; h.world.gate = { state: 'blocked', message: '本月用量已用完。' }; await h.tick(); expect(h.messages).toEqual([]); expect((await h.service.view(scope)).lastRun).toMatchObject({ outcome: 'blocked', message: '本月用量已用完。' });
    h.world.gate = { state: 'ok' }; await h.tick(); await h.tick(); expect(h.messages.filter(card => card.kind === 'direct')).toHaveLength(1);
  });
  it('负责人失去权限：暂停并在群里说明一次，旧卡不能再写', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.live(); const direct = h.messages.find(card => card.kind === 'direct')!; h.clear();
    h.world.gate = { state: 'lost', message: '负责人已不在本群。' }; await h.week(1); await h.week(2);
    expect(h.texts).toEqual([{ to: { chatId: scope.chatId }, text: expect.stringContaining('已暂停') }]); expect(h.messages).toEqual([]); expect(await h.service.view(scope)).toMatchObject({ state: 'paused' });
    h.messages.push(direct); expect(await h.click(direct, 'done', alice, '1')).toMatchObject({ type: 'warning' }); expect(h.writes).toEqual([]);
    h.world.gate = { state: 'ok' }; await h.service.preview(scope); await h.service.idle(); expect(h.messages.at(-1)).toMatchObject({ kind: 'preview' });
  });
  it('关掉就停，再打开不补发错过的', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.live(); h.clear(); await h.save({ enabled: false }); h.data.items = [h.item('a')]; await h.week(1); expect(h.messages).toEqual([]);
    h.clock.now += 60_000; await h.save({ enabled: true }); await h.tick(); expect(h.messages).toEqual([]); await h.week(2); expect(h.kinds()).toContain('direct');
  });
});

describe('话题收尾', () => {
  const origin = { sessionId: 's1', taskId: 't1', replyTo: 'om_topic' };
  it('没有开始运行的巡检时拒绝；开始后发卡，点了才写，同一件事只问一次', async () => {
    const h = setup(); await h.save(); expect(await h.service.canPropose(scope)).toBe(false);
    await expect(h.service.propose(scope, [{ title: '补监控' }], origin)).rejects.toMatchObject({ code: 'FOLLOWUP_CLOSING_UNAVAILABLE' });
    await h.click(h.messages[0]!, 'start', admin); expect(await h.service.canPropose(scope)).toBe(true); h.clear();
    expect(await h.service.propose(scope, [{ title: '补监控', ownerOpenId: bob, dueDate: '2026-06-20' }, { title: '写复盘', ownerOpenId: 'ou_outsider' }], origin)).toMatchObject({ pendingConfirmation: true, asked: 2 });
    const card = h.messages[0]!; expect(card).toMatchObject({ kind: 'closing', to: { chatId: scope.chatId, replyTo: 'om_topic' } }); expect(h.writes).toEqual([]);
    await h.service.propose(scope, [{ title: '补 监控' }], { ...origin, taskId: 't2' }); expect(h.messages).toHaveLength(1);
    await h.click(card, 'record', alice, '1'); await h.click(card, 'record', alice, '2'); expect(h.writes).toMatchObject([{ change: { kind: 'create', title: '补监控', dueDate: '2026-06-20', owner: { id: 'bob', openId: bob }, requestedBy: { openId: alice } } }, { change: { title: '写复盘', owner: { openId: alice } } }]);
  });
  it('别的群没有自己的巡检时，记到唯一已开始的那份；有两份就不猜', async () => {
    const h = setup(), incident = { appId: scope.appId, chatId: 'oc_incident' }; await h.save(); expect(h.messages[0]!.lead.join()).toContain('那些群里记下的后续也会写进这个来源'); await h.click(h.messages[0]!, 'start', admin); h.clear();
    await h.service.propose(incident, [{ title: '补监控' }], origin); expect(h.messages[0]).toMatchObject({ to: { chatId: 'oc_incident' }, scope }); await h.click(h.messages[0]!, 'record', bob, '1');
    expect(h.writes).toMatchObject([{ writer: { origin: { chatId: 'oc_incident' } } }]);
    const other = { ...scope, chatId: 'oc_other' }; await h.service.save(other, h.settings, 0); await h.service.idle(); await h.click(h.messages.at(-1)!, 'start', admin); await h.service.idle();
    expect(await h.service.canPropose(incident)).toBe(false); expect(await h.service.canPropose(other)).toBe(true);
  });
  it('外部群和内部群之间不跨群记：发卡前拦，发卡后才变成外部群的点了也不写', async () => {
    const h = setup(), incident = { appId: scope.appId, chatId: 'oc_incident' }; await h.live(); h.clear();
    for (const chatId of [incident.chatId, scope.chatId]) { h.world.external = new Set([chatId]); expect(await h.service.canPropose(incident)).toBe(false); await expect(h.service.propose(incident, [{ title: '补监控' }], origin)).rejects.toMatchObject({ code: 'FOLLOWUP_CLOSING_UNAVAILABLE' }); }
    expect(await h.service.canPropose(scope)).toBe(true);
    h.world.external = new Set(); await h.service.propose(incident, [{ title: '补监控' }], origin); h.world.external = new Set([incident.chatId]);
    expect(await h.click(h.messages[0]!, 'record', bob, '1')).toMatchObject({ type: 'warning' }); expect(h.writes).toEqual([]);
  });
  it('点「不用记」不写；关掉这项检查后不再接受', async () => {
    const h = setup(); await h.live(); h.clear(); await h.service.propose(scope, [{ title: '补监控' }], origin); await h.click(h.messages[0]!, 'skip', alice, '1'); expect(h.writes).toEqual([]);
    await h.save({ checks: ['stale'] }); await h.click(h.messages.at(-1)!, 'start', admin); expect(await h.service.canPropose(scope)).toBe(false);
  });
  it('话题静音时不发卡，告诉 Agent 在回复里列出；解除后可以再提，别的话题不受影响', async () => {
    const h = setup(); await h.live(); h.clear(); h.world.muted.add('om_topic');
    await expect(h.service.propose(scope, [{ title: '补监控' }], { ...origin, topic: 'om_topic' })).rejects.toMatchObject({ code: 'FOLLOWUP_TOPIC_MUTED', message: expect.stringContaining('请在回复里列出') });
    expect(h.messages).toEqual([]);
    expect(await h.service.propose(scope, [{ title: '写复盘' }], { ...origin, sessionId: 's2', replyTo: 'om_other', topic: 'om_other' })).toMatchObject({ asked: 1 });
    h.world.muted.clear(); expect(await h.service.propose(scope, [{ title: '补监控' }], { ...origin, topic: 'om_topic' })).toMatchObject({ asked: 1 });
  });
  it('卡片没发出去时如实报错，之后还能再提', async () => {
    const h = setup(); await h.live(); h.clear(); h.world.send = () => { throw new FollowupSendError('没有权限', true); };
    await expect(h.service.propose(scope, [{ title: '补监控' }], origin)).rejects.toMatchObject({ code: 'FOLLOWUP_CARD_FAILED' }); h.world.send = undefined;
    expect(await h.service.propose(scope, [{ title: '补监控' }], { ...origin, taskId: 't2' })).toMatchObject({ asked: 1 });
  });
});
