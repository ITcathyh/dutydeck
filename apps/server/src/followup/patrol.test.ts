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
  const data = { items: [] as FollowupItem[], signals: [] as FollowupSignal[], complete: true, writable: true, recordsRequester: false, readError: undefined as Error | undefined, writeError: undefined as Error | undefined, gate: undefined as Promise<void> | undefined,
    target: 't1' as string | undefined, denied: undefined as Error | undefined, checkError: undefined as Error | undefined, storedTitle: undefined as ((title: string) => string) | undefined, personal: false, unavailable: false, perChat: false, perColumn: false, warning: undefined as string | undefined, reads: 0 };
  const writes: Array<{ change: FollowupChange; writer: FollowupWriter }> = [];
  let version = 1, created = 0;
  const bump = () => String(++version);
  const item = (id: string, patch: Partial<FollowupItem> = {}): FollowupItem => ({ id, title: `待办 ${id}`, status: 'open', owner: { id: 'alice', name: 'Alice' }, dueDate: '2026-12-01', priority: 'P1', updatedAt: ago(30), version: bump(), ...patch });
  const source: FollowupSource = {
    get option() { return { id: 'team-todos/todos', name: '团队待办', writable: data.writable, signals: true, ...(data.writable ? {} : { note: '这个来源只能读取。' }) }; },
    get recordsRequester() { return data.recordsRequester; }, get target() { return data.target; },
    read: async () => { data.reads++; if (data.readError) throw data.readError; return { items: structuredClone(data.items), complete: data.complete, priorities: ['P0', 'P1', 'P2'], signals: structuredClone(data.signals) }; },
    get: async id => { if (data.readError) throw data.readError; return structuredClone(data.items.find(candidate => candidate.id === id)); },
    check: async () => { if (data.checkError) throw data.checkError; return { personal: data.personal }; },
    write: async (change, writer) => {
      if (data.checkError) throw data.checkError;
      await data.gate; if (data.denied) throw data.denied; await writer.assertCurrent();
      if (data.writeError) throw data.writeError;
      writes.push({ change, writer });
      if (change.kind === 'create') {
        const id = `new${++created}`; data.items.push(item(id, { title: change.title, owner: change.owner, dueDate: change.dueDate, updatedAt: ago(0), ...(change.signalKey ? { signalKeys: [change.signalKey] } : {}) }));
        return { id, url: `https://todo.example/${id}`, ...(data.warning ? { warning: data.warning } : {}) };
      }
      const { kind: _kind, id, expectedVersion: _expected, note: _note, requestedBy: _by, ownerRequired: _owner, ...patch } = change;
      Object.assign(data.items.find(candidate => candidate.id === id)!, patch, { version: bump(), updatedAt: ago(0) }, patch.status && patch.status !== 'open' ? { closedAt: ago(0) } : {});
      return data.warning ? { warning: data.warning } : {};
    }
  };
  /** 每个群的信号记在待办表里各自的一列。 */
  const column = (chatId: string): Partial<FollowupSource> => ({
    read: async (...args) => { const read = await source.read(...args); return { ...read, items: read.items.map(({ signalKeys, ...rest }) => { const own = (signalKeys ?? []).flatMap(key => key.startsWith(`${chatId}:`) ? [key.slice(chatId.length + 1)] : []); return own.length ? { ...rest, signalKeys: own } : rest; }) }; },
    write: (change, writer) => source.write(change.kind === 'create' && change.signalKey ? { ...change, signalKey: `${chatId}:${change.signalKey}` } : change, writer)
  });
  const messages: Sent[] = [], updates: FollowupCard[] = [], texts: Array<{ to: unknown; text: string }> = [];
  const world = { external: new Set<string>(), closed: new Set<string>(), muted: new Set<string>(), members: new Set([admin, alice, bob]), quiet: undefined as number | undefined, gate: { state: 'ok' } as Awaited<ReturnType<FollowupChannel['gate']>>, send: undefined as ((card: FollowupCard) => void) | undefined, lookupFails: false, unknown: new Set<string>() };
  const channel: FollowupChannel = {
    apps: async () => [scope.appId], gate: async () => world.gate, quietUntil: async () => world.quiet,
    authorized: async (_scope, openId) => { if (world.lookupFails || world.unknown.has(openId)) throw new Error('查不到'); return world.members.has(openId); },
    open: async ({ chatId }) => !world.closed.has(chatId), internal: async ({ chatId }) => !world.external.has(chatId), topicMuted: async (_scope, root) => world.muted.has(root),
    chatName: async ({ chatId }) => chatId === scope.chatId ? '值班群' : '别的群', personName: async (_app, openId) => ({ [admin]: '管理员', [alice]: 'Alice', [bob]: 'Bob' })[openId],
    // 飞书按编号去重：同一编号只算一条消息。
    send: async card => { world.send?.(card); const existing = messages.find(item => item.id === card.id); if (existing) return existing; const sent = { ...structuredClone(card), messageId: `om_${messages.length + 1}` }; messages.push(sent); return sent; },
    update: async card => { updates.push(structuredClone(card)); },
    text: async (_app, to, text) => { texts.push({ to, text }); }
  };
  const store = new FollowupStore(repos.config), warn = vi.fn();
  const create = () => new FollowupPatrols({ store, sources: { list: () => [source.option], resolve: (id, place) => { if (id !== 'team-todos/todos' || data.unavailable) throw new RuntimeError('FOLLOWUP_SOURCE_UNAVAILABLE', '来源不可用。', 409); return { ...source, option: source.option, recordsRequester: data.recordsRequester, target: data.perChat ? `${data.target} ${place.chatId}` : data.target, ...(data.storedTitle ? { storedTitle: data.storedTitle } : {}), ...(data.perColumn ? column(place.chatId) : {}) }; } }, channel, log: { warn }, now: () => clock.now, replyWithinMs: options.replyWithinMs ?? 2_000 });
  const harness = {
    service: create(), store, channel, clock, ago, data, item, writes, messages, updates, texts, world, warn, repos,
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
    expect([...(await h.store.tracks(scope, 't1')).values()].map(track => track.unanswered)).toEqual([1, 1]);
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
    h.data.items = []; h.data.complete = false; await h.week(1); expect([...(await h.store.tracks(scope, 't1')).values()]).toMatchObject([{ unanswered: 1 }]);
    h.data.items = items; h.data.complete = true; h.clear(); h.clock.now += 60_000; await h.tick(); expect(h.kinds()).not.toContain('direct');
  });
  it('负责人不在群里或私信发不出时，列进汇总，不改发给别人', async () => {
    const h = setup(); h.world.members.delete(bob); h.data.items = [h.item('a'), h.item('b', { owner: { id: 'bob' } }), h.item('c', { owner: { id: 'stranger', name: '外部同事' } })];
    h.world.send = card => { if (card.kind === 'direct') throw new FollowupSendError('对方关闭了私信', true); }; await h.live();
    expect(h.kinds()).toEqual(['preview', 'group']); const tail = h.messages.at(-1)!.tail.join('\n');
    expect(tail).toContain('待办 a：私信没发出去'); expect(tail).toContain('负责人不在本群'); expect(tail).toContain('没有对应到飞书账号'); expect(h.messages.at(-1)!.entries).toEqual([]);
    expect([...(await h.store.tracks(scope, 't1')).values()]).toEqual([]);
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

describe('负责人和收件人', () => {
  it('待办转交后，原负责人连点旧卡也不能修改，也看不到新内容；新负责人不受影响', async () => {
    const h = setup(); h.data.items = [h.item('a', { dueDate: undefined })]; await h.live(); const direct = h.messages.find(card => card.kind === 'direct')!;
    h.data.items = [h.item('a', { dueDate: undefined, title: '转交后的新标题', owner: { id: 'bob', name: 'Bob' } })];
    for (const action of ['done', 'drop'] as const) expect(await h.click(direct, action, alice, '1')).not.toMatchObject({ type: 'success' });
    expect(h.writes).toEqual([]); expect((await h.card(direct.id)).entries[0]).toMatchObject({ state: 'gone', title: '待办 a', note: expect.stringContaining('不由你负责') });
    h.clear(); await h.week(1); const next = h.messages.find(card => card.kind === 'direct')!; expect(next.to).toEqual({ openId: bob });
    expect(await h.click(next, 'done', bob, '1')).toMatchObject({ type: 'success' });
  });
  it('关闭后转交的，原负责人不能重新打开；旧卡上的「别再提醒」不影响新负责人', async () => {
    const h = setup(); h.data.items = [h.item('a', { status: 'done', closedAt: h.ago(5), signalKeys: ['queue'] }), h.item('b')]; h.data.signals = [{ key: 'queue', title: '队列积压', count: 1, days: 1, lastAt: h.ago(1) }]; await h.live();
    const direct = h.messages.find(card => card.kind === 'direct')!, id = (key: string) => direct.entries.find(entry => entry.key === `item:${key}`)!.id;
    for (const item of h.data.items) item.owner = { id: 'bob' };
    expect(await h.click(direct, 'reopen', alice, id('a'))).toMatchObject({ type: 'warning' }); expect(h.writes).toEqual([]);
    h.data.items = [h.item('b', { owner: { id: 'bob' } })]; h.clear(); await h.week(1); h.messages.push(direct);
    expect((await h.click(direct, 'mute', alice, id('b'))).content).toContain('最新的提醒');
    expect((await h.store.tracks(scope, 't1')).get('item:b')).toMatchObject({ unanswered: 1 }); expect((await h.store.tracks(scope, 't1')).get('item:b')).not.toHaveProperty('muted');
  });
  it('暂时对不上现在的负责人时不写，条目保留', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.live(); const direct = h.messages.find(card => card.kind === 'direct')!;
    h.data.items[0]!.owner = { id: 'nobody' }; expect(await h.click(direct, 'done', alice, '1')).toMatchObject({ type: 'warning' }); expect((await h.card(direct.id)).entries[0]!.state).toBe('open');
    h.data.items[0]!.owner = { id: 'alice' }; expect(await h.click(direct, 'done', alice, '1')).toMatchObject({ type: 'success' });
  });
  it('来源给出账号时以账号为准；名字只在来源没有编号时用；编号对应的是另一个人时谁也不私信，请管理员核对', async () => {
    const h = setup({ settings: { owners: { 张伟: alice, u_9: alice } } });
    h.data.items = [h.item('same', { owner: { id: 'u_2', name: '张伟', openId: bob } }), h.item('clash', { owner: { id: 'u_9', openId: bob } }), h.item('numbered', { owner: { id: 'u_3', name: '张伟' } }), h.item('named', { owner: { id: '张伟', name: '张伟' } })]; await h.save();
    // 开始之前，预览就写明对不上的是谁、该填哪个编号。
    expect(h.messages[0]!.tail.join()).toMatch(/待办 numbered.*填的是名字，对它不起作用.*`u_3`/); await h.click(h.messages[0]!, 'start', admin);
    const directs = h.messages.filter(card => card.kind === 'direct'); expect(directs.map(card => [card.to, card.entries.map(entry => entry.key)])).toEqual(expect.arrayContaining([[{ openId: bob }, ['item:same']], [{ openId: alice }, ['item:named']]])); expect(directs).toHaveLength(2);
    expect(h.messages.at(-1)!.tail.join()).toMatch(/待办 clash.*不是同一个人.*`u_9`/);
  });
  it.each([2, 3])('一张卡记完第 %i 条后重启，已记过的提醒不再计数', async count => {
    const h = setup();
    await h.live(); h.clear();
    h.data.items = ['a', 'b', 'c'].map(id => h.item(id));
    let stop!: () => void;
    const stopped = new Promise<void>(resolve => { stop = resolve; });
    const save = h.store.setTrack.bind(h.store);
    const spy = vi.spyOn(h.store, 'setTrack').mockImplementation(async (...args) => {
      await save(...args);
      if (--count === 0) { stop(); await new Promise(() => undefined); }
    });
    void h.week(1); await stopped; spy.mockRestore();
    h.restart(); h.clock.now += 60_000; await h.tick();
    expect(h.messages.filter(card => card.kind === 'direct')).toHaveLength(1);
    expect([...(await h.store.tracks(scope, 't1')).values()].map(track => track.unanswered)).toEqual([1, 1, 1]);
  });
  it('发到一半重启后，已经退群的人不再收到；查不到时留着下次再发', async () => {
    const h = setup(); h.data.items = [h.item('a'), h.item('c', { owner: { id: 'bob' } })]; await h.live(); h.clear();
    h.data.items = [h.item('a'), h.item('c', { owner: { id: 'bob' } })];
    // 第一张私信发出后、第二张还没开始发时停服。
    let stop!: () => void; const stopped = new Promise<void>(resolve => { stop = resolve; }), changeCard = h.store.changeCard.bind(h.store); let sent = 0;
    const spy = vi.spyOn(h.store, 'changeCard').mockImplementation(async (appId, id, change) => { const next = await changeCard(appId, id, change); if (next?.tracked && ++sent === 1) { stop(); await new Promise(() => undefined); } return next; });
    h.clock.now = new Date(2026, 5, 15, 10, 1).getTime(); void h.service.tick(); await stopped; spy.mockRestore();
    expect(h.messages.map(card => card.to)).toEqual([{ openId: alice }]);
    h.restart(); h.world.unknown.add(bob); h.clock.now += 60_000; await h.tick(); expect(h.messages).toHaveLength(1); expect((await h.service.view(scope)).lastRun).toMatchObject({ outcome: 'running' });
    h.world.unknown.clear(); h.world.members.delete(bob); h.clock.now += 60_000; await h.tick();
    expect(h.messages.some(card => 'openId' in card.to && card.to.openId === bob)).toBe(false); expect(h.messages.at(-1)!.tail.join()).toContain('待办 c：私信没发出去');
  });
});

describe('来源换了表', () => {
  it('轮询时发现就回到预览，旧预览和旧卡都不能用；旧表的提醒不带过来', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.live(); const direct = h.messages.find(card => card.kind === 'direct')!; h.clear();
    h.data.target = 't2'; await h.tick();
    expect(h.kinds()).toEqual(['preview']); expect(await h.service.view(scope)).toMatchObject({ state: 'preview' }); expect((await h.store.tracks(scope, 't2')).size).toBe(0);
    h.messages.push(direct); expect(await h.click(direct, 'done', alice, '1')).toMatchObject({ type: 'warning' }); expect(h.writes).toEqual([]);
    const preview = h.messages[0]!; h.data.target = 't3';
    expect(await h.click(preview, 'start', admin)).toMatchObject({ type: 'warning', content: expect.stringContaining('配置改过') });
    expect(await h.service.view(scope)).toMatchObject({ state: 'preview' }); expect(h.kinds().filter(kind => kind === 'group' || kind === 'direct')).toHaveLength(1);
    expect(await h.click(h.messages.at(-1)!, 'start', admin)).toMatchObject({ type: 'success' }); expect(h.kinds().at(-1)).toBe('group');
  });
  it('还没轮询到时，旧卡和旧收尾卡点了也不写；执行前一刻换表同样不写', async () => {
    const h = setup({ replyWithinMs: 10 }); h.data.items = [h.item('a')]; await h.live(); const direct = h.messages.find(card => card.kind === 'direct')!;
    await h.service.propose(scope, [{ title: '补监控' }], { sessionId: 's1', taskId: 't1' }); const closing = h.messages.at(-1)!;
    let release!: () => void; h.data.gate = new Promise(resolve => { release = resolve; });
    await h.service.act(scope.appId, { action: 'done', cardId: direct.id, entryId: '1' }, alice, { messageId: direct.messageId }); h.data.target = 't2'; release(); await h.service.idle();
    expect(h.writes).toEqual([]); expect(await h.click(closing, 'record', bob, '1')).toMatchObject({ type: 'warning' }); expect(h.writes).toEqual([]);
  });
  it('来源没变时照常运行', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.live(); await h.tick(); expect(await h.save({ staleDays: 20 })).toMatchObject({ state: 'live' });
    h.data.target = undefined; await h.tick(); expect(await h.service.view(scope)).toMatchObject({ state: 'live' });
  });
});

describe('新增去重和结果说明', () => {
  it('两个话题同时确认同一件事，只新增一条', async () => {
    const h = setup(); await h.live(); h.clear();
    for (const id of ['s1', 's2']) await h.service.propose(scope, [{ title: '补监控' }], { sessionId: id, taskId: id });
    const [first, second] = h.messages; const toasts = await Promise.all([h.click(first!, 'record', alice, '1'), h.click(second!, 'record', bob, '1')]);
    expect(h.writes).toHaveLength(1); expect(toasts.map(toast => toast.content).join()).toContain('没有重复新增');
  });
  it('没读全时不新增，读全后同一张卡可以再点；已经读到同样的仍然直接认出来', async () => {
    const h = setup(); await h.live(); h.clear(); h.data.complete = false; h.data.items = [h.item('x', { title: '写复盘' })];
    await h.service.propose(scope, [{ title: '补监控' }, { title: '写复盘' }], { sessionId: 's1', taskId: 't1' }); const card = h.messages[0]!;
    expect(await h.click(card, 'record', alice, '1')).toMatchObject({ type: 'warning', content: expect.stringContaining('没有读全') }); expect((await h.click(card, 'record', alice, '2')).content).toContain('没有重复新增'); expect(h.writes).toEqual([]);
    h.data.complete = true; await h.click(card, 'record', alice, '1'); expect(h.writes).toHaveLength(1);
  });
  it('同一条待办的两张卡同时点，依次执行：后一个看到最新内容，不覆盖', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.live(); const first = h.messages.find(card => card.kind === 'direct')!;
    await h.week(2); const second = h.messages.filter(card => card.kind === 'direct').at(-1)!; expect(second.id).not.toBe(first.id);
    await Promise.all([h.click(first, 'keep', alice, '1', { dueDate: '2026-12-20' }), h.click(second, 'keep', alice, '1', { dueDate: '2026-12-21' })]); expect(h.writes).toHaveLength(1);
  });
  it('有内容没写上时告诉点的人；结果未知时带上具体说明', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.live(); const direct = h.messages.find(card => card.kind === 'direct')!;
    h.data.writeError = new FollowupUnknownResult('记录已修改，但负责人没有写进去。'); await h.click(direct, 'done', alice, '1'); expect((await h.card(direct.id)).entries[0]).toMatchObject({ state: 'unknown', note: '记录已修改，但负责人没有写进去。' });
    h.data.writeError = undefined; h.data.warning = '优先级没有写进字段。'; h.data.items = [h.item('b')]; h.clear(); await h.week(1);
    expect(await h.click(h.messages[0]!, 'keep', alice, '1', { dueDate: '2026-12-20' })).toMatchObject({ type: 'warning', content: expect.stringMatching(/已更新.*优先级没有写进字段/) });
  });
  it('换负责人重新开始后，内容没变也重新发群汇总', async () => {
    const h = setup(); h.data.items = [h.item('a', { owner: undefined })]; await h.live(); expect(h.kinds()).toEqual(['preview', 'group']); h.clear();
    await h.save({ responsible: { openId: bob } }); await h.click(h.messages[0]!, 'start', bob); expect(h.kinds()).toEqual(['preview', 'group']);
    expect(await h.click(h.messages[1]!, 'claim', alice, '1')).toMatchObject({ type: 'success' });
  });
});

describe('别的群替这份来源记后续', () => {
  const incident = { appId: scope.appId, chatId: 'oc_incident' }, origin = { sessionId: 's1', taskId: 't1', replyTo: 'om_topic' };
  it.each([['还在预览', {}], ['已关闭', { enabled: false }], ['没开话题收尾', { checks: ['stale' as const] }]])('本群有自己的巡检但%s时，不记到别的群', async (_name, patch) => {
    const h = setup(); await h.live(); await h.service.save(incident, { ...h.settings, ...patch }, 0); await h.service.idle(); if ('checks' in patch) await h.click(h.messages.at(-1)!, 'start', admin); h.clear();
    expect(await h.service.canPropose(incident)).toBe(false); await expect(h.service.propose(incident, [{ title: '补监控' }], origin)).rejects.toMatchObject({ code: 'FOLLOWUP_CLOSING_UNAVAILABLE' }); expect(h.messages).toEqual([]);
  });
  it('卡上写明记到哪个群；发卡之后本群建了自己的巡检，旧卡不再写', async () => {
    const h = setup(); await h.live(); h.clear(); await h.service.propose(incident, [{ title: '补监控' }], origin); const card = h.messages[0]!; expect(card.lead.join()).toContain('「值班群」群的「团队待办」');
    await h.service.save(incident, h.settings, 0); await h.service.idle(); expect(await h.click(card, 'record', bob, '1')).toMatchObject({ type: 'warning' }); expect(h.writes).toEqual([]);
  });
  it('有没有同样的待办，点的人看到的完全一样；没读全时也一样', async () => {
    const h = setup(); await h.live(); h.clear(); h.data.items = [h.item('secret', { title: '已有的', url: 'https://todo.example/secret' })]; h.data.warning = '优先级没有写进字段。';
    await h.service.propose(incident, [{ title: '已有的' }, { title: '新的' }], origin); const card = h.messages[0]!;
    const both = async () => { const toasts = [await h.click(card, 'record', bob, '1'), await h.click(card, 'record', bob, '2')]; const { entries } = await h.card(card.id); return { toasts, entries: entries.map(({ state, note, url }) => ({ state, note, url })) }; };
    const same = ({ toasts, entries }: Awaited<ReturnType<typeof both>>) => { expect(toasts[0]).toEqual(toasts[1]); expect(entries[0]).toEqual(entries[1]); };
    h.data.complete = false; same(await both()); expect(h.writes).toEqual([]);
    h.data.complete = true; const result = await both(); same(result); expect(result.toasts[0]).toMatchObject({ type: 'info', content: expect.stringContaining('已提交') }); expect(result.entries[0]!.url).toBeUndefined();
    expect(h.writes).toMatchObject([{ change: { title: '新的' } }]);
  });
});

describe('收尾卡中途退出', () => {
  const origin = { sessionId: 's1', taskId: 't1', replyTo: 'om_topic' };
  it('卡存下了还没发就退出：重启后接着发，只发一张，不重复问', async () => {
    const h = setup(); await h.live(); h.clear();
    let stop!: () => void; const stopped = new Promise<void>(resolve => { stop = resolve; }); const spy = vi.spyOn(h.store, 'changeCard').mockImplementation(() => { stop(); return new Promise(() => undefined); });
    void h.service.propose(scope, [{ title: '补监控' }], origin); await stopped; spy.mockRestore(); expect(h.messages).toEqual([]);
    h.restart(); await h.tick(); await h.tick(); expect(h.kinds()).toEqual(['closing']);
    expect(await h.service.propose(scope, [{ title: '补监控' }], { ...origin, taskId: 't2' })).not.toHaveProperty('asked'); expect(h.messages).toHaveLength(1);
    await h.click(h.messages[0]!, 'record', alice, '1'); expect(h.writes).toHaveLength(1);
  });
  it('记下「问过」之后卡还没存就退出：再提一次能发出来', async () => {
    const h = setup(); await h.live(); h.clear();
    let stop!: () => void; const stopped = new Promise<void>(resolve => { stop = resolve; }); const spy = vi.spyOn(h.store, 'addCard').mockImplementation(() => { stop(); return new Promise(() => undefined); });
    void h.service.propose(scope, [{ title: '补监控' }], origin); await stopped; spy.mockRestore(); h.restart(); await h.tick();
    expect(await h.service.propose(scope, [{ title: '补监控' }], origin)).toMatchObject({ asked: 1 }); expect(h.messages).toHaveLength(1);
  });
  it('结果不明时用同一编号接着发；一直没确认就不再当成问过', async () => {
    const h = setup(); await h.live(); h.clear(); h.world.send = () => { throw new Error('断线'); };
    expect((await h.service.propose(scope, [{ title: '补监控' }], origin)).message).toContain('没有确认送达'); expect(await h.service.propose(scope, [{ title: '补监控' }], origin)).not.toHaveProperty('asked');
    h.clock.now += 60_000; await h.tick(); h.clock.now += 60 * 60_000; await h.tick(); h.world.send = undefined; await h.tick(); expect(h.messages).toEqual([]);
    expect(await h.service.propose(scope, [{ title: '补监控' }], origin)).toMatchObject({ asked: 1 }); expect(h.messages).toHaveLength(1);
  });
  it('接着发之前巡检改过、话题被静音就不发；免打扰时等到结束', async () => {
    for (const change of ['muted', 'preview', 'quiet'] as const) {
      const h = setup(); await h.live(); h.clear(); h.world.send = () => { throw new Error('断线'); }; await h.service.propose(scope, [{ title: '补监控' }], origin); h.world.send = undefined;
      if (change === 'muted') h.world.muted.add('om_topic'); if (change === 'quiet') h.world.quiet = 1; if (change === 'preview') await h.save({ owners: { alice } });
      h.clock.now += 60_000; await h.tick(); expect(h.kinds()).not.toContain('closing');
      if (change === 'quiet') { h.world.quiet = undefined; await h.tick(); expect(h.kinds()).toContain('closing'); }
    }
  });
});

describe('等待期间情况变了', () => {
  const incident = { appId: scope.appId, chatId: 'oc_incident' }, origin = { sessionId: 's1', taskId: 't1', replyTo: 'om_topic' };
  /** 点下去之后停在凭据服务里，让用例先改变情况，再放行。 */
  const queued = async (h: ReturnType<typeof setup>, card: Sent, action: FollowupAction, by: string, change: () => unknown) => {
    let release!: () => void; h.data.gate = new Promise(resolve => { release = resolve; });
    await h.service.act(scope.appId, { action, cardId: card.id, entryId: '1' }, by, { messageId: card.messageId });
    await change(); release(); h.data.gate = undefined; await h.service.idle();
  };
  it.each([
    ['本群刚建了自己的巡检（还在预览）', async (h: ReturnType<typeof setup>) => { await h.service.save(incident, h.settings, 0); }],
    ['点的人刚退群', (h: ReturnType<typeof setup>) => { h.world.members.delete(bob); }],
    ['其中一个群变成外部群', (h: ReturnType<typeof setup>) => { h.world.external.add(incident.chatId); }],
    ['机器人在这个群里被停用', (h: ReturnType<typeof setup>) => { h.world.closed.add(incident.chatId); }],
    ['查不到点的人还在不在群里', (h: ReturnType<typeof setup>) => { h.world.lookupFails = true; }]
  ])('跨群的写入排队时，%s：不写', async (_name, change) => {
    const h = setup({ replyWithinMs: 10 }); await h.live(); h.clear(); await h.service.propose(incident, [{ title: '补监控' }], origin);
    await queued(h, h.messages[0]!, 'record', bob, () => change(h));
    expect(h.writes).toEqual([]); expect((await h.card(h.messages[0]!.id)).entries[0]).toMatchObject({ state: 'open', note: expect.stringContaining('没有写入') });
  });
  it('本群的写入排队时点的人退群：不写；人回来后同一张卡可以再点', async () => {
    const h = setup({ replyWithinMs: 10 }); h.data.items = [h.item('a', { owner: undefined })]; await h.live(); const group = h.messages.at(-1)!;
    await queued(h, group, 'claim', bob, () => { h.world.members.delete(bob); }); expect(h.writes).toEqual([]);
    h.world.members.add(bob); await h.click(group, 'claim', bob, '1'); expect(h.writes).toMatchObject([{ change: { ownerRequired: true, owner: { openId: bob } } }]);
  });
  it('收尾卡发出之前本群建了自己的巡检：不再问要不要记到别的群', async () => {
    const h = setup(); await h.live(); h.clear(); const { chatName } = h.channel;
    h.channel.chatName = async place => { h.channel.chatName = chatName; await h.service.save(incident, h.settings, 0); return chatName(place); };
    await expect(h.service.propose(incident, [{ title: '补监控' }], origin)).rejects.toMatchObject({ code: 'FOLLOWUP_CARD_FAILED' });
    await h.service.idle(); expect(h.kinds()).not.toContain('closing');
  });
  it('准备收尾卡、或写入排队时别的群也开始了巡检：不知道该记到哪边，不发也不写', async () => {
    const h = setup({ replyWithinMs: 10 }), third = { ...scope, chatId: 'oc_third' }; await h.live(); h.clear();
    const startThird = async () => { await h.service.save(third, h.settings, (await h.service.view(third)).revision); await h.store.changePatrol(third, current => ({ ...current!, stage: 'live' })); };
    await h.service.propose(incident, [{ title: '补监控' }], origin); await queued(h, h.messages[0]!, 'record', bob, startThird); expect(h.writes).toEqual([]);
    await h.service.save(third, { ...h.settings, enabled: false }, (await h.service.view(third)).revision); h.clear(); const { chatName } = h.channel;
    h.channel.chatName = async place => { h.channel.chatName = chatName; await startThird(); return chatName(place); };
    await expect(h.service.propose(incident, [{ title: '写复盘' }], origin)).rejects.toMatchObject({ code: 'FOLLOWUP_CARD_FAILED' }); await h.service.idle(); expect(h.kinds()).not.toContain('closing');
  });
  it('准备收尾卡时来源换了表：不发旧表的卡；重新开始后同一件事还能再提', async () => {
    const h = setup(); await h.live(); h.clear(); const { personName } = h.channel;
    h.channel.personName = async (...args) => { h.data.target = 't2'; return personName(...args); };
    await expect(h.service.propose(scope, [{ title: '补监控', ownerOpenId: bob }], origin)).rejects.toMatchObject({ code: 'FOLLOWUP_CARD_FAILED' }); expect(h.messages).toEqual([]);
    h.channel.personName = personName; await h.tick(); await h.click(h.messages.at(-1)!, 'start', admin); h.clear();
    expect(await h.service.propose(scope, [{ title: '补监控' }], origin)).toMatchObject({ asked: 1 }); expect(h.kinds()).toEqual(['closing']);
  });
  it('核对收件人时巡检退回了预览：原来那张私信不再发', async () => {
    const h = setup(); h.data.items = [h.item('a')]; await h.live(); h.clear(); h.data.items = [h.item('a')];
    const { authorized } = h.channel; let calls = 0;
    // 第一次是排计划时，第二次是发私信之前。
    h.channel.authorized = async (place, openId) => { if (openId === alice && ++calls === 2) await h.service.save(scope, { ...h.settings, owners: { alice } }, (await h.service.view(scope)).revision); return authorized(place, openId); };
    await h.week(1); expect(calls).toBeGreaterThanOrEqual(2); expect(h.kinds()).not.toContain('direct'); expect(h.kinds()).not.toContain('group'); expect(await h.service.view(scope)).toMatchObject({ state: 'preview' });
  });
  it('核对和授权查询很慢时，从收到点击算起到点先回一句，最终结果写到卡片上', async () => {
    const h = setup({ replyWithinMs: 400 }); h.data.items = [h.item('a')]; await h.live(); const direct = h.messages.find(card => card.kind === 'direct')!;
    const { authorized } = h.channel; let release!: () => void, slow = new Promise<void>(resolve => { release = resolve; });
    h.channel.authorized = async (...args) => { await slow; return authorized(...args); };
    const click = (receivedAt: number) => h.service.act(scope.appId, { action: 'done', cardId: direct.id, entryId: '1' }, alice, { messageId: direct.messageId, receivedAt });
    const quick = await Promise.race([click(Date.now() - 400), new Promise(resolve => setTimeout(() => resolve('没有答复'), 350))]);
    expect(quick).toMatchObject({ type: 'info', content: expect.stringContaining('正在处理') }); h.world.members.delete(alice); release(); await h.service.idle();
    expect(h.writes).toEqual([]); expect(h.updates.at(-1)!.entries[0]).toMatchObject({ state: 'open', note: expect.stringContaining('不能在这个群里使用机器人') });
    h.world.members.add(alice); slow = new Promise(resolve => { release = resolve; }); expect(await click(Date.now() - 400)).toMatchObject({ type: 'info' }); release(); await h.service.idle();
    expect(h.writes).toHaveLength(1); expect(h.updates.at(-1)!.entries[0]).toMatchObject({ state: 'done' });
  });
});

describe('跨群看不出对方有没有同样的待办', () => {
  const incident = { appId: scope.appId, chatId: 'oc_incident' }, origin = { sessionId: 's1', taskId: 't1', replyTo: 'om_topic' };
  it.each([
    ['没有写入权限', (h: ReturnType<typeof setup>) => { h.data.denied = new RuntimeError('CREDENTIAL_CHAT_DENIED', '没有对这个聊天开放。', 403); }, true],
    ['来源拒绝写入', (h: ReturnType<typeof setup>) => { h.data.writeError = new RuntimeError('FOLLOWUP_WRITE_FAILED', '「负责人」没能对应。', 502); }, true],
    ['写入结果未知', (h: ReturnType<typeof setup>) => { h.data.writeError = new FollowupUnknownResult('写入结果未知。'); }, true],
    ['部分内容没写上', (h: ReturnType<typeof setup>) => { h.data.warning = '优先级没有写进字段。'; }, true],
    ['配置不完整', (h: ReturnType<typeof setup>) => { h.data.checkError = new RuntimeError('FOLLOWUP_CHANGE_UNSUPPORTED', '配置 description_field 没有填写。', 409); }, false]
  ])('%s时，已有的和没有的两条看到的一样，原因只在对方群的巡检状态里', async (_name, change, submitted) => {
    const h = setup(); await h.live(); h.clear(); h.data.items = [h.item('secret', { title: '已有的', url: 'https://todo.example/secret' })]; change(h);
    await h.service.propose(incident, [{ title: '已有的' }, { title: '新的' }], origin); const card = h.messages[0]!;
    const toasts = [await h.click(card, 'record', bob, '1'), await h.click(card, 'record', bob, '2')], entries = (await h.card(card.id)).entries.map(({ state, note, url }) => ({ state, note, url }));
    expect(toasts[0]).toEqual(toasts[1]); expect(entries[0]).toEqual(entries[1]);
    if (!submitted) return;
    expect(toasts[1]!.content).toContain('结果由那个群的待办巡检负责人查看'); expect((await h.service.view(scope)).message).toMatch(/「新的」（Bob.*(没有对这个聊天开放|没能对应|结果未知|优先级没有写进)/);
    await h.save({ staleDays: 20 }); expect((await h.service.view(scope)).message).not.toContain('「新的」');
  });
});

describe('负责人变了的旧卡', () => {
  it('转给同名同事、对方没有可靠账号时，原负责人连点两次也不能改；编号没变时照常', async () => {
    const h = setup({ settings: { owners: { u_1: alice, 张伟: alice } } }); h.data.items = [h.item('a', { owner: { id: 'u_1', name: '张伟' } }), h.item('b', { owner: { id: 'u_1', name: '张伟' } })]; await h.live();
    const direct = h.messages.find(card => card.kind === 'direct')!, id = (key: string) => direct.entries.find(entry => entry.key === `item:${key}`)!.id;
    h.data.items = [h.item('a', { title: '新内容', owner: { id: 'u_2', name: '张伟' } }), h.item('b', { owner: { id: 'u_1', name: '张伟' } })];
    for (let time = 0; time < 2; time++) expect(await h.click(direct, 'done', alice, id('a'))).toMatchObject({ type: 'warning' });
    expect(h.writes).toEqual([]); expect(JSON.stringify(await h.card(direct.id))).not.toContain('新内容');
    await h.click(direct, 'done', alice, id('b')); expect(await h.click(direct, 'done', alice, id('b'))).toMatchObject({ type: 'success' }); expect(h.writes).toMatchObject([{ change: { id: 'b' } }]);
  });
  it('转给同名同事之后，下一轮和重启后都不再私信原负责人，只在汇总里请管理员填编号', async () => {
    const h = setup({ settings: { owners: { 张伟: alice, u_1: alice } } }); h.data.items = [h.item('a', { dueDate: undefined, owner: { id: 'u_1', name: '张伟' } })]; await h.live(); expect(h.kinds()).toContain('direct'); h.clear();
    h.data.items = [h.item('a', { title: '乙的新内容', dueDate: undefined, owner: { id: 'u_2', name: '张伟' } }), h.item('known', { owner: { id: 'u_1', name: '张伟', openId: alice }, updatedAt: h.ago(0) })];
    h.restart(); await h.week(1); await h.week(2);
    expect(h.kinds()).not.toContain('direct'); expect(h.messages.at(-1)!.tail.join()).toMatch(/乙的新内容.*改填来源里的编号 `u_2`/); expect(h.writes).toEqual([]);
  });
  it('编号换了，但来源给出的账号就是本人：刷新后可以继续', async () => {
    const h = setup({ settings: { owners: { u_1: alice } } }); h.data.items = [h.item('a', { owner: { id: 'u_1', name: '张伟' } })]; await h.live(); const direct = h.messages.find(card => card.kind === 'direct')!;
    h.data.items = [h.item('a', { owner: { id: 'u_9', name: '张伟', openId: alice } })];
    await h.click(direct, 'done', alice, '1'); expect(await h.click(direct, 'done', alice, '1')).toMatchObject({ type: 'success' }); expect(h.writes).toHaveLength(1);
  });
  it('群卡上等人重新打开的事项已经有了负责人：连点也不写，请负责人处理', async () => {
    const h = setup(); h.data.items = [h.item('a', { status: 'done', closedAt: h.ago(5), signalKeys: ['queue'], owner: undefined })]; h.data.signals = [{ key: 'queue', title: '队列积压', count: 1, days: 1, lastAt: h.ago(1) }]; await h.live();
    const group = h.messages.at(-1)!; expect(group).toMatchObject({ kind: 'group', entries: [{ kind: 'reopen' }] });
    h.data.items = [h.item('a', { status: 'done', closedAt: h.ago(5), signalKeys: ['queue'], owner: { id: 'alice', name: 'Alice' } })];
    for (let time = 0; time < 2; time++) await h.click(group, 'reopen', bob, '1');
    expect(h.writes).toEqual([]); expect((await h.card(group.id)).entries[0]).toMatchObject({ state: 'gone', note: expect.stringContaining('请由负责人处理') });
  });
});

describe('同一件事只新增一次', () => {
  const signal = (h: ReturnType<typeof setup>, title: string) => ({ key: 'queue', title, count: 5, days: 3, lastAt: h.ago(1) });
  it('同一类问题在两次汇总里标题不同：按来源里记的信号认出来', async () => {
    const h = setup(); h.data.signals = [signal(h, '队列积压')]; await h.live(); const first = h.messages.at(-1)!;
    h.data.signals = [signal(h, '队列积压（华东）'), { ...signal(h, '磁盘满'), key: 'disk', count: 4 }]; await h.week(2); const second = h.messages.at(-1)!; expect(second.id).not.toBe(first.id); expect(second).toMatchObject({ kind: 'group', entries: [{ id: '1', title: '队列积压（华东）' }, {}] });
    await h.click(first, 'claim', bob, '1'); expect((await h.click(second, 'claim', alice, '1')).content).toContain('没有重复新增'); expect(h.writes).toHaveLength(1);
  });
  it('两个群各自绑定同一张表时，另一个群立过项的也认得', async () => {
    const h = setup(), other = { ...scope, chatId: 'oc_other' }; h.data.perChat = true; h.data.signals = [signal(h, '队列积压')]; await h.live(); const first = h.messages.at(-1)!;
    h.data.signals = [signal(h, '队列积压（华东）')]; await h.service.save(other, h.settings, 0); await h.service.idle(); await h.click(h.messages.at(-1)!, 'start', admin); const second = h.messages.at(-1)!; expect(second).toMatchObject({ kind: 'group', to: { chatId: 'oc_other' } });
    await h.click(first, 'claim', bob, '1'); expect((await h.click(second, 'claim', alice, '1')).content).toContain('没有重复新增'); expect(h.writes).toHaveLength(1);
  });
  it('立过项的待办已经关闭：旧的立项卡不再新增；关闭之后又出现才由巡检请人重新打开', async () => {
    const h = setup(); h.data.signals = [signal(h, '积压 10 条')]; await h.live(); const first = h.messages.at(-1)!;
    h.data.signals = [signal(h, '积压 20 条'), { ...signal(h, '磁盘满'), key: 'disk', count: 4 }]; await h.week(2); const second = h.messages.at(-1)!;
    await h.click(second, 'claim', bob, '1'); h.clock.now += day; Object.assign(h.data.items[0]!, { status: 'done', closedAt: h.ago(0), version: 'closed' }); h.restart();
    expect((await h.click(first, 'claim', alice, '1')).content).toContain('那条待办已关闭，没有重复新增'); expect(h.writes).toHaveLength(1);
    h.clear(); await h.week(3); expect(JSON.stringify(h.messages)).not.toContain('reopen');
    h.data.signals = [{ ...signal(h, '积压 30 条'), lastAt: h.ago(0) }]; await h.week(4); expect(h.messages.find(card => card.kind === 'direct')).toMatchObject({ to: { openId: bob }, entries: [{ kind: 'reopen' }] });
  });
  it('两张信号表用了同样的分组值：各记一列时互不影响，记在同一列时按同一类处理', async () => {
    for (const perColumn of [true, false]) {
      const h = setup(), other = { ...scope, chatId: 'oc_other' }; h.data.perChat = true; h.data.perColumn = perColumn; h.data.signals = [signal(h, '订单接口超时')]; await h.live(); await h.click(h.messages.at(-1)!, 'claim', bob, '1');
      h.clock.now += day; Object.assign(h.data.items[0]!, { status: 'done', closedAt: h.ago(0), version: 'closed' }); h.clock.now += day; h.data.signals = [{ ...signal(h, '视频转码失败'), lastAt: h.ago(0) }]; h.clear();
      await h.service.save(other, h.settings, 0); await h.service.idle(); await h.click(h.messages.at(-1)!, 'start', admin); const entries = h.messages.flatMap(card => card.entries);
      expect(entries).toMatchObject(perColumn ? [{ kind: 'signal', title: '视频转码失败' }] : [{ kind: 'reopen', title: '订单接口超时' }]);
    }
  });
  it('标题写进来源后会变样：按写进去之后的样子比较', async () => {
    const h = setup(); h.data.storedTitle = title => title.replaceAll('<', '＜'); await h.live(); h.clear(); const title = '补监控 <at user_id=x>';
    for (const id of ['s1', 's2']) await h.service.propose(scope, [{ title }], { sessionId: id, taskId: id });
    await h.click(h.messages[0]!, 'record', alice, '1'); h.data.items.at(-1)!.title = h.data.storedTitle(title);
    expect((await h.click(h.messages[1]!, 'record', bob, '1')).content).toContain('没有重复新增'); expect(h.writes).toHaveLength(1);
  });
});

describe('中途退出和换表之后', () => {
  const origin = { sessionId: 's1', taskId: 't1', replyTo: 'om_topic' };
  const hang = (h: ReturnType<typeof setup>, method: 'changeCard' | 'changePatrol', stop: (next: any) => boolean) => {
    const original = (h.store[method] as any).bind(h.store); let reached!: () => void; const stopped = new Promise<void>(resolve => { reached = resolve; });
    const spy = vi.spyOn(h.store, method as 'changeCard').mockImplementation(async (...args: unknown[]) => { const next = await original(...args); if (next && stop(next)) { reached(); await new Promise(() => undefined); } return next; });
    return { stopped, restore: () => spy.mockRestore() };
  };
  it('收尾卡记成没发出去之后马上退出：同一件事还能再提', async () => {
    const h = setup(); await h.live(); h.clear(); h.world.send = () => { throw new FollowupSendError('没有权限', true); };
    const crash = hang(h, 'changeCard', card => card.status === 'failed'); void h.service.propose(scope, [{ title: '补监控' }], origin).catch(() => undefined); await crash.stopped; crash.restore();
    h.world.send = undefined; h.restart(); h.clock.now += 1_000; await h.tick();
    expect(await h.service.propose(scope, [{ title: '补监控' }], origin)).toMatchObject({ asked: 1 }); expect(h.kinds()).toEqual(['closing']);
  });
  it('换表重新开始后，没人处理过的可以再提；已经点过「不用记」的不再问', async () => {
    const h = setup(); await h.live(); h.clear(); await h.service.propose(scope, [{ title: '补监控' }, { title: '写复盘' }], origin); await h.click(h.messages[0]!, 'skip', alice, '2');
    h.data.target = 't2'; await h.tick(); await h.click(h.messages.at(-1)!, 'start', admin); h.clear();
    expect(await h.service.propose(scope, [{ title: '补监控' }, { title: '写复盘' }], { ...origin, taskId: 't2' })).toMatchObject({ asked: 1 }); expect(h.messages[0]!.entries).toMatchObject([{ title: '补监控' }]);
    await h.click(h.messages[0]!, 'record', alice, '1'); expect(h.writes).toMatchObject([{ change: { title: '补监控' } }]);
  });
  it('换表后还没清理旧记录就退出：旧表的「别再提醒」不影响新表里编号相同的待办', async () => {
    const h = setup(); h.data.items = [h.item('a')]; h.data.items[0]!.version = 'same'; await h.live(); await h.click(h.messages.find(card => card.kind === 'direct')!, 'mute', alice, '1'); h.clear();
    h.data.target = 't2'; const crash = hang(h, 'changePatrol', patrol => patrol.target === 't2'); void h.service.tick(); await crash.stopped; crash.restore();
    h.restart(); await h.tick(); await h.click(h.messages.at(-1)!, 'start', admin); expect(h.messages.filter(card => card.kind === 'direct')).toMatchObject([{ to: { openId: alice }, entries: [{ key: 'item:a' }] }]);
  });
});

describe('别的群提交的后续没写进来', () => {
  const incident = { appId: scope.appId, chatId: 'oc_incident' }, origin = { sessionId: 's1', taskId: 't1', replyTo: 'om_topic' };
  const limited = new RuntimeError('FOLLOWUP_WRITE_FAILED', '「团队待办」没有接受这次修改：请求太频繁。', 502);
  const told = (h: ReturnType<typeof setup>) => h.texts.map(item => item.text);
  it('逐条私信巡检负责人，写明标题、谁提交的和原因；重启和反复轮询不重发，超过五条也不漏', async () => {
    const h = setup(); await h.live(); h.clear(); h.data.writeError = limited; const titles = Array.from({ length: 6 }, (_, index) => `后续 ${index + 1}`);
    await h.service.propose(incident, titles.map(title => ({ title })), origin); for (const index of titles.keys()) await h.click(h.messages[0]!, 'record', bob, String(index + 1));
    await h.tick(); h.restart(); await h.tick(); expect(h.texts.map(item => item.to)).toEqual(titles.map(() => ({ openId: admin })));
    for (const [index, title] of titles.entries()) expect(told(h)[index]).toMatch(new RegExp(`「${title}」，Bob .*请求太频繁`));
    expect((await h.service.view(scope)).message).toContain('有 6 条没有顺利写进来');
  });
  it('免打扰时先不发，结束后补上；发送结果不明时接着发到成功为止；写成了和已有同样的不打扰', async () => {
    const h = setup(); await h.live(); h.clear(); h.data.items = [h.item('x', { title: '已有的' })]; h.world.quiet = h.clock.now + day;
    await h.service.propose(incident, [{ title: '失败的' }, { title: '已有的' }, { title: '写成的' }], origin); const card = h.messages[0]!;
    h.data.writeError = limited; await h.click(card, 'record', bob, '1'); h.data.writeError = undefined; await h.click(card, 'record', bob, '2'); await h.click(card, 'record', bob, '3'); expect(h.texts).toEqual([]);
    await h.save({ staleDays: 20 }); h.world.quiet = undefined; const { text } = h.channel; h.channel.text = async () => { throw new Error('超时'); }; await h.tick(); h.channel.text = text; h.clock.now += 60_000; await h.tick(); await h.tick();
    expect(told(h)).toEqual([expect.stringContaining('「失败的」')]);
  });
  it('等点的人本人授权时不打扰负责人', async () => {
    const h = setup(); h.data.personal = true; await h.live(); h.clear(); h.data.denied = new RuntimeError('CREDENTIAL_AUTHORIZATION_REQUIRED', '需要本人授权。', 403);
    await h.service.propose(incident, [{ title: '补监控' }], origin); await h.click(h.messages[0]!, 'record', bob, '1'); expect(h.texts).toEqual([]);
    h.data.denied = undefined; await h.click(h.messages[0]!, 'record', bob, '1'); expect(h.writes).toHaveLength(1);
  });
  it('确定没写进去的，换表或重新预览之后可以重新提交；写成的和结果未知的不再问', async () => {
    for (const change of ['target', 'settings'] as const) {
      const h = setup(); await h.live(); h.clear(); const items = ['失败的', '写成的', '未知的'].map(title => ({ title }));
      await h.service.propose(incident, items, origin); const card = h.messages[0]!;
      h.data.writeError = limited; await h.click(card, 'record', bob, '1'); h.data.writeError = undefined; await h.click(card, 'record', bob, '2'); h.data.writeError = new FollowupUnknownResult('写入结果未知。'); await h.click(card, 'record', bob, '3'); h.data.writeError = undefined;
      expect(await h.service.propose(incident, items, { ...origin, taskId: 't2' })).not.toHaveProperty('asked');
      if (change === 'target') { h.data.target = 't2'; h.data.items = []; await h.tick(); } else await h.save({ owners: { alice } });
      await h.click(h.messages.at(-1)!, 'start', admin); h.clear();
      expect(await h.service.propose(incident, items, { ...origin, taskId: 't3' })).toMatchObject({ asked: 1 }); expect(h.messages[0]!.entries).toMatchObject([{ title: '失败的' }]);
      await h.click(h.messages[0]!, 'record', bob, '1'); expect(h.writes.at(-1)).toMatchObject({ change: { title: '失败的' } });
    }
  });
});

describe('拖了一天还没发完', () => {
  const group = (h: ReturnType<typeof setup>) => h.messages.filter(card => card.kind === 'group');
  it.each([
    ['来源不可用', (h: ReturnType<typeof setup>, on: boolean) => { h.data.unavailable = on; }],
    ['通知被暂停', (h: ReturnType<typeof setup>, on: boolean) => { h.world.gate = on ? { state: 'blocked', message: '本群暂停了主动通知。' } : { state: 'ok' }; }]
  ])('%s：这次作废，恢复后按最新内容重新生成，不发旧汇总；已经私信过的不重发', async (_name, block) => {
    const h = setup(); h.data.items = [h.item('a', { updatedAt: h.ago(1) })]; await h.live(); h.clear();
    h.data.items = [h.item('a'), h.item('old', { title: '旧内容', owner: undefined })]; h.world.send = card => { if (card.kind === 'direct') block(h, true); };
    await h.week(1); expect(h.kinds()).toEqual(['direct']); h.world.send = undefined; h.clock.now += 2 * 60 * 60_000; await h.tick(); expect((await h.service.view(scope)).lastRun).not.toMatchObject({ message: expect.stringContaining('作废') });
    h.clock.now += day; h.restart(); await h.tick(); expect((await h.service.view(scope)).lastRun).toMatchObject({ outcome: 'failed', message: expect.stringContaining('已经作废') });
    h.data.items = [h.data.items[0]!, h.item('new', { title: '新内容', owner: undefined })]; block(h, false); await h.tick(); expect(group(h)).toEqual([]);
    h.clear(); await h.week(2); expect(group(h)).toMatchObject([{ entries: [{ title: '新内容' }] }]); expect(h.kinds()).toEqual(['direct', 'group']);
  });
  it('一天之内恢复的接着发完，不重新生成', async () => {
    const h = setup(); await h.live(); h.clear(); h.data.items = [h.item('a'), h.item('b', { owner: undefined })]; h.world.send = card => { if (card.kind === 'direct') h.data.unavailable = true; };
    await h.week(1); h.world.send = undefined; h.clock.now += 20 * 60 * 60_000; await h.tick(); h.data.unavailable = false; await h.tick(); expect(h.kinds()).toEqual(['direct', 'group']);
  });
  it('预览没发出去的，换成最新内容重新私信', async () => {
    const h = setup(); h.data.items = [h.item('a', { title: '旧内容' })]; h.world.send = () => { h.world.gate = { state: 'blocked', message: '本群暂停了主动通知。' }; throw new Error('断线'); };
    await h.save(); expect(h.messages).toEqual([]); h.world.send = undefined; h.data.items = [h.item('a', { title: '新内容' })]; h.clock.now += day + 60_000; await h.tick(); h.world.gate = { state: 'ok' }; await h.tick();
    expect(h.kinds()).toEqual(['preview']); expect(h.messages[0]!.tail.join()).toContain('新内容');
  });
});
