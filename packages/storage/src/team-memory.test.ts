import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { TeamMemoryOperation } from '@dutydeck/shared';
import { createRepositories } from './index.js';
import { FRESH_SCHEMA_TEMPLATE_ENV, migrations, runMigrations, withMigrationTransaction } from './migrations.js';

const directories: string[] = [];
const databases: Array<{ close(): void }> = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
const appId = 'cli_a', hour = 60 * 60_000, day = 24 * hour, start = Date.parse('2026-12-01T02:00:00Z'), admin = { id: 'ou_admin', name: '管理员' };

function open() {
  const directory = mkdtempSync(join(tmpdir(), 'dutydeck-team-memory-')); directories.push(directory);
  const file = join(directory, 'state.db'), repos = createRepositories(file), raw = new Database(file);
  databases.push(repos, raw);
  const store = repos.teamMemory;
  let sequence = 0;
  const say = (text: string, chatId = 'oc_a', at = start + ++sequence * 1000) => { const messageId = `om_${++sequence}`; store.enqueue([{ appId, chatId, messageId, senderId: 'ou_1', text, topic: messageId, sentAt: at }], at); return messageId; };
  /** 说一句话并直接按给出的结果入库。 */
  const learn = (operation: Partial<TeamMemoryOperation> & { content?: string }, input: { chatId?: string; now?: number } = {}) => {
    const messageId = say(operation.content ?? '又说了一遍', input.chatId, input.now);
    const result = store.commit({ appId, messageIds: [messageId], operations: [{ op: 'new', kind: 'fact', ...operation, sources: [messageId] }], names: { ou_1: '小林' }, chatNames: { oc_a: '订单排查' }, now: input.now ?? start })!;
    return { messageId, result, number: result.added[0]! };
  };
  const act = (number: number, action: Parameters<typeof store.act>[0]['action'], expected?: Record<number, number>) => store.act({ appId, number, action, actor: admin, today: '2026-12-01', now: start, ...(expected ? { expected } : {}) });
  return { store, raw, say, learn, act, get: (number: number) => store.get(appId, number)! };
}

describe('待整理的消息', () => {
  it('同一条只进一次；整理过的不再出现，也不能再整理一遍', () => {
    const { store, say, raw } = open(), id = say('订单服务依赖库存服务');
    expect(store.enqueue([{ appId, chatId: 'oc_a', messageId: id, text: '重投', topic: id, sentAt: start }], start)).toBe(0);
    const commit = () => store.commit({ appId, messageIds: [id], operations: [{ op: 'new', kind: 'fact', content: '订单服务依赖库存服务', sources: [id] }], names: {}, chatNames: {}, now: start });
    expect(commit()?.added).toEqual([1]);
    expect(commit()).toBeUndefined();
    expect(store.list({ appId, limit: 10 }).total).toBe(1);
    expect(store.pending(appId, 'oc_a', {}, 10)).toEqual([]);
    expect(raw.prepare('SELECT COUNT(*) FROM team_memory_items').pluck().get()).toBe(1);
  });

  it('失败的留着，可以只看这一遍还没试过的；一直失败满 7 天才丢，并留下记录', () => {
    const { store, say } = open(), ids = [say('第一条'), say('第二条', 'oc_b')];
    const fail = (now: number) => store.failed({ appId, messageIds: ids, error: '没有返回合法的 JSON', dropBefore: now - 7 * day, now });
    expect(fail(start + day)).toBe(0);
    expect(store.chats(appId, { failedBefore: start + day }).map(chat => chat.pending)).toEqual([0, 0]);
    expect(store.pending(appId, 'oc_a', { failedBefore: start + day }, 10)).toEqual([]);
    expect(store.chats(appId, { failedBefore: start + day + 1 })).toMatchObject([{ pending: 1, failing: 1, attempts: 1 }, { pending: 1, failing: 1, attempts: 1 }]);
    store.organized(appId, start + day);
    expect(store.runState(appId)).toEqual({ organizedThrough: start + day, lastError: '没有返回合法的 JSON', lastErrorAt: start + day });
    expect(fail(start + 8 * day)).toBe(2);
    expect(store.chats(appId)).toEqual([]);
    expect(store.failures(appId, 10)).toMatchObject([{ messages: 2, chats: 2, error: '没有返回合法的 JSON' }]);
    store.organized(appId, start + 8 * day); expect(store.runState(appId)).toEqual({ organizedThrough: start + 8 * day });
  });

  it('只处理截止时间之前收到的：按收到的时间算，不按消息自己的时间', () => {
    const { store, say } = open(); say('昨天收到'); store.enqueue([{ appId, chatId: 'oc_a', messageId: 'om_backfill', text: '今天才补进来的旧消息', topic: 'om_backfill', sentAt: start - day }], start + day);
    expect(store.pending(appId, 'oc_a', { queuedBefore: start + hour }, 10).map(message => message.text)).toEqual(['昨天收到']);
    expect(store.chats(appId, { queuedBefore: start + hour })).toMatchObject([{ pending: 1 }]); expect(store.chats(appId)).toMatchObject([{ pending: 2 }]);
  });

  it('最近的原话：各群的、整理没整理都给，新的在前；太早的、撤回的不给', () => {
    const { store, say, learn } = open(); say('太早的', 'oc_a', start - day); learn({ content: '整理过的' }, { now: start }); say('还没整理的', 'oc_b', start + 5_000); const gone = say('撤回的', 'oc_b', start + 9_000);
    store.recall(appId, gone, start + 10_000);
    expect(store.recent(appId, start, 10).map(message => [message.chatId, message.text])).toEqual([['oc_b', '还没整理的'], ['oc_a', '整理过的']]);
    expect(store.recent(appId, start, 1)).toHaveLength(1);
    expect(store.recent('cli_other', start, 10)).toEqual([]);
  });

  it('停用的群：没整理的删掉，留作前文的原文清空；重新开启后还能回填', () => {
    const { store, say, learn, raw } = open();
    learn({ content: '订单服务依赖库存服务' });
    const id = say('还没整理');
    store.discard(appId, 'oc_a');
    expect(store.context(appId, 'oc_a', [], 10)).toEqual([]);
    expect(raw.prepare("SELECT COUNT(*) FROM team_memory_messages WHERE text<>''").pluck().get()).toBe(0);
    expect(store.enqueue([{ appId, chatId: 'oc_a', messageId: id, text: '还没整理', topic: id, sentAt: start }], start)).toBe(1);
  });
});

it('读取旧条目的出处时，不把发送人 ID 当作显示名', () => {
  const { raw, store, learn, get } = open(), { number, messageId } = learn({ content: '网关扩容前要对账' });
  raw.prepare('UPDATE team_memory_sources SET sender_name=sender_id WHERE message_id=?').run(messageId);
  const source = get(number).sources[0]!;
  expect(source.senderId).toBe('ou_1');
  expect(source).not.toHaveProperty('senderName');
  expect(store.search(appId, '网关扩容', 1)[0]!.item.sources).toEqual([source]);
});

describe('条目之间的关系', () => {
  it('同样的话算又被提到；被人否决过的同一句话不再记回来', () => {
    const { learn, act, get } = open(), { number } = learn({ content: '缓存集群每天凌晨重启。' });
    expect(learn({ content: '缓存集群每天凌晨重启' }).result).toMatchObject({ added: [], updated: [number] });
    expect(get(number).sources).toHaveLength(2);
    act(number, 'dispute');
    expect(learn({ content: '缓存集群每天凌晨重启' }).result).toMatchObject({ added: [], updated: [], skipped: 1 });
    expect(get(number)).toMatchObject({ status: 'removed', closeReason: 'disputed', closedBy: admin });
  });

  it('只忽略空格、句末标点和大小写；会改变数字、版本和编号的标点不能去掉', () => {
    const { learn, get, store } = open(), base = learn({ content: '支付超时是 1.5 秒' });
    const other = learn({ op: 'conflict', target: base.number, content: '支付超时是 15 秒' });
    expect([get(base.number), get(other.number)]).toMatchObject([{ status: 'disputed', conflicts: [other.number], sources: [{}] }, { status: 'disputed' }]);
    for (const content of ['支付超时是1.5秒。', '支付超时是 1.5 秒！']) expect(learn({ content }).result.updated).toEqual([base.number]);
    const pairs = [['网关用 v1.2.0', '网关用 v12.0'], ['每月 3、5 号跑批', '每月 35 号跑批'], ['端口是 80 81', '端口是 8081'], ['服务叫 pay-api', '服务叫 payapi']];
    for (const [a, b] of pairs) expect([learn({ content: a! }), learn({ content: b! })].map(({ result }) => result.added.length), a).toEqual([1, 1]);
    expect(store.list({ appId, limit: 50 }).total).toBe(2 + pairs.length * 2);
  });

  it('群里的话只能结束临时变化，结束不了事实和确认过的约定', () => {
    const { learn, act, get } = open(), rule = learn({ kind: 'rule', content: '发布前先跑对账' }), fact = learn({ content: '网关在一号机房' }), change = learn({ kind: 'change', content: '支付压测', until: '2026-12-22' });
    act(rule.number, 'confirm');
    for (const { number } of [rule, fact]) expect(learn({ op: 'end', target: number }).result).toMatchObject({ updated: [], skipped: 1 });
    learn({ op: 'end', target: change.number });
    expect([rule, fact, change].map(({ number }) => get(number).status)).toEqual(['active', 'active', 'ended']);
  });

  it.each(['replace', 'new'] as const)('说法不变但期限变了，算新说法并替换旧的（%s）；期限一样才算又被提到', op => {
    const { learn, get, store } = open(), old = learn({ kind: 'change', content: '支付压测', until: '2026-12-22' });
    expect(learn({ kind: 'change', content: '支付压测。', until: '2026-12-22' }).result.updated).toEqual([old.number]);
    const next = learn({ op, ...(op === 'replace' ? { target: old.number } : {}), kind: 'change', content: '支付压测', until: '2026-12-29' });
    expect([get(old.number), get(next.number)]).toMatchObject([{ status: 'ended', closeReason: 'replaced', replacedBy: next.number }, { status: 'active', until: '2026-12-29' }]);
    expect(store.expire(appId, { today: '2026-12-25', staleBefore: 0, now: start })).toEqual([]);
    const conditional = learn({ kind: 'change', content: '缓存双写', untilText: '迁移完成前' }), later = learn({ kind: 'change', content: '缓存双写', untilText: '对账通过前' });
    expect([get(conditional.number).status, get(later.number)]).toMatchObject(['ended', { status: 'active', untilText: '对账通过前' }]);
    expect(learn({ op: 'conflict', target: later.number, kind: 'change', content: '缓存双写', untilText: '下线前' }).result.added).toHaveLength(1); expect(get(later.number).status).toBe('disputed');
  });

  it('三条互相矛盾的算一组：选定一条其余一起移除；撤回一条其余两条仍算冲突', () => {
    const { learn, act, get, store } = open();
    const group = (name: string) => { const first = learn({ content: `${name}超时是 3 秒` }); return [first, ...[5, 8].map(value => learn({ op: 'conflict', target: first.number, content: `${name}超时是 ${value} 秒` }))]; };
    const statuses = (items: Array<{ number: number }>) => items.map(({ number }) => get(number).status);
    const paid = group('支付'); act(paid[1]!.number, 'confirm'); expect(statuses(paid)).toEqual(['removed', 'active', 'removed']);
    const login = group('登录'); store.recall(appId, login[0]!.messageId, start); expect(statuses(login)).toEqual(['removed', 'disputed', 'disputed']);
    const search = group('搜索'), next = learn({ op: 'replace', target: search[1]!.number, content: '搜索超时是 9 秒' });
    expect(statuses([...search, next])).toEqual(['disputed', 'disputed', 'disputed', 'disputed']);
  });

  it('晚到或回填的旧话不能替换、结束更新的条目；临时变化不会把长期事实结束掉', () => {
    const { store, learn, get } = open(), change = learn({ kind: 'change', content: '支付压测', until: '2026-12-29' }), fact = learn({ content: '网关在一号机房' });
    const old = (operation: Partial<TeamMemoryOperation>, id: string) => { store.enqueue([{ appId, chatId: 'oc_b', messageId: id, text: '更早的话', topic: id, sentAt: start - day }], start); return store.commit({ appId, messageIds: [id], operations: [{ op: 'new', ...operation, sources: [id] }], names: {}, chatNames: {}, now: start }); };
    expect(old({ op: 'end', target: change.number }, 'om_old1')).toMatchObject({ skipped: 1 });
    expect(old({ kind: 'change', content: '支付压测', until: '2026-12-22' }, 'om_old2')).toMatchObject({ added: [], skipped: 1 });
    expect(old({ op: 'replace', target: fact.number, kind: 'fact', content: '网关在零号机房' }, 'om_old3')).toMatchObject({ added: [], skipped: 1 });
    expect([get(change.number), get(fact.number).status]).toMatchObject([{ status: 'active', until: '2026-12-29' }, 'active']);
    const moved = learn({ op: 'replace', target: fact.number, kind: 'change', content: '演练期间网关在二号机房', until: '2026-12-10' });
    expect([get(fact.number).status, get(moved.number).status]).toEqual(['active', 'active']);
  });

  it('被否决过的说法，之后有人明确说又变回来了，可以重新记', () => {
    const { learn, act, get } = open(), a = learn({ content: '导出上限五万行' }), b = learn({ op: 'conflict', target: a.number, content: '导出上限十万行' });
    act(b.number, 'confirm'); expect(learn({ content: '导出上限五万行' }).result.added).toEqual([]);
    const back = learn({ op: 'replace', target: b.number, content: '导出上限五万行' }, { now: start + day });
    expect([get(b.number).status, get(back.number).status]).toEqual(['ended', 'active']);
  });

  it('撤回已经被再次替换的说法，最早的那条不会恢复；撤回最新的才恢复', () => {
    const { store, learn, get } = open(), a = learn({ content: '网关在一号机房' }), b = learn({ op: 'replace', target: a.number, content: '网关在二号机房' }), c = learn({ op: 'replace', target: b.number, content: '网关在三号机房' });
    store.recall(appId, b.messageId, start); expect([get(a.number), get(c.number).status]).toMatchObject([{ status: 'ended', replacedBy: c.number }, 'active']);
    store.recall(appId, c.messageId, start); expect(get(a.number).status).toBe('active');
  });

  it('冲突的两边都标冲突；保留一条时另一条移除，都不要时一起移除，一边撤回时另一边恢复', () => {
    const { learn, act, get, store } = open();
    const pair = (name: string) => { const a = learn({ content: `${name}超时是 3 秒` }), b = learn({ op: 'conflict', target: a.number, content: `${name}超时是 5 秒` }); return [a, b] as const; };
    const [a, b] = pair('支付');
    expect([get(a.number), get(b.number)]).toMatchObject([{ status: 'disputed', conflicts: [b.number] }, { status: 'disputed', conflicts: [a.number] }]);
    act(b.number, 'confirm');
    expect([get(a.number), get(b.number)]).toMatchObject([{ status: 'removed', closeReason: 'conflict' }, { status: 'active', conflicts: [] }]);
    const [c, d] = pair('登录'); act(c.number, 'drop');
    expect([get(c.number).status, get(d.number).status]).toEqual(['removed', 'removed']);
    const [e, f] = pair('搜索'); store.recall(appId, f.messageId, start);
    expect([get(e.number).status, get(f.number)]).toMatchObject(['active', { status: 'removed', closeReason: 'recalled', content: '', sources: [] }]);
  });

  it('新说法替换旧的；约定要管理员确认后旧的才结束，群里一句话不能直接换掉约定', () => {
    const { learn, act, get } = open();
    const old = learn({ content: '网关在一号机房' }), next = learn({ op: 'replace', target: old.number, content: '网关在二号机房' });
    expect(get(old.number)).toMatchObject({ status: 'ended', closeReason: 'replaced', replacedBy: next.number });
    const rule = learn({ kind: 'rule', content: '发布前先跑对账' }); act(rule.number, 'confirm');
    const changed = learn({ op: 'replace', target: rule.number, kind: 'fact', content: '发布前不用跑对账' });
    expect([get(rule.number).status, get(changed.number)]).toMatchObject(['active', { status: 'pending', kind: 'rule', replaces: rule.number }]);
    act(changed.number, 'confirm');
    expect([get(rule.number).status, get(changed.number)]).toMatchObject(['ended', { status: 'active', confirmedBy: admin }]);
  });

  it('变化过了截止日期结束，当天仍有效；没有日期的 14 天没人再提才结束；事实不自动结束', () => {
    const { learn, get, store } = open();
    const dated = learn({ kind: 'change', content: '压测到五号', until: '2026-12-05' }), open14 = learn({ kind: 'change', content: '迁移期间双写', untilText: '迁移完成前' }), fact = learn({ content: '订单服务依赖库存服务' });
    const expire = (today: string, now: number) => store.expire(appId, { today, staleBefore: now - 14 * day, now });
    expect(expire('2026-12-05', start + 4 * day)).toEqual([]);
    expect(expire('2026-12-06', start + 5 * day)).toEqual([dated.number]);
    learn({ op: 'same', target: open14.number }, { now: start + 10 * day });
    expect(expire('2026-12-16', start + 15 * day)).toEqual([]);
    expect(expire('2026-12-26', start + 25 * day)).toEqual([open14.number]);
    expect([get(dated.number).closeReason, get(open14.number).closeReason, get(fact.number).status]).toEqual(['expired', 'stale', 'active']);
  });
});

describe('撤回和管理员操作', () => {
  it('撤回删掉那条原话；还有别的来源的条目保留；整理途中撤回的不再当来源', () => {
    const { store, learn, get, say, raw } = open(), first = learn({ content: '订单服务依赖库存服务' }), second = learn({ op: 'same', target: first.number });
    store.recall(appId, first.messageId, start);
    expect(get(first.number)).toMatchObject({ status: 'active', sources: [{ messageId: second.messageId, senderName: '小林', chatName: '订单排查' }] });
    store.recall(appId, second.messageId, start);
    expect(get(first.number)).toMatchObject({ status: 'removed', closeReason: 'recalled', content: '', sources: [] });
    expect(raw.prepare("SELECT COUNT(*) FROM team_memory_messages WHERE text LIKE '%库存%'").pluck().get()).toBe(0);
    expect(store.search(appId, '库存服务', 5)).toEqual([]);
    const id = say('马上撤回的话'); store.recall(appId, id, start);
    expect(store.commit({ appId, messageIds: [id], operations: [{ op: 'new', kind: 'fact', content: '马上撤回的话', sources: [id] }], names: {}, chatNames: {}, now: start })).toMatchObject({ added: [], skipped: 1 });
  });

  it('一问一答的条目：撤回提问的保留；撤回回答、只剩提问的，和最后一条来源撤回一样移除，被它替换的恢复', () => {
    const { store, learn, get, say, raw } = open(), old = learn({ content: '单次最多三万行' });
    const answer = (op: 'new' | 'replace', content: string) => {
      const asked = say('单次最多多少行？'), answered = say(content);
      const { added } = store.commit({ appId, messageIds: [asked, answered], questions: [asked], operations: [{ op, kind: 'fact', content, ...(op === 'replace' ? { target: old.number } : {}), sources: [asked, answered] }], names: {}, chatNames: {}, now: start })!;
      return { asked, answered, number: added[0]! };
    };
    const kept = answer('new', '导出要先审批'), gone = answer('replace', '单次最多五万行');
    expect(get(gone.number).sources).toMatchObject([{ messageId: gone.asked, question: true }, { messageId: gone.answered }]); expect(get(gone.number).sources[1]).not.toHaveProperty('question');
    store.recall(appId, kept.asked, start); expect(get(kept.number)).toMatchObject({ status: 'active', sources: [{ messageId: kept.answered }] });
    expect(get(old.number).status).toBe('ended'); store.recall(appId, gone.answered, start);
    expect(get(gone.number)).toMatchObject({ status: 'removed', closeReason: 'recalled', content: '', sources: [] }); expect(get(old.number).status).toBe('active');
    expect(raw.prepare('SELECT COUNT(*) FROM team_memory_sources WHERE message_id=?').pluck().get(gone.asked)).toBe(0);
  });

  it('版本对不上就不改；删除清掉正文和原话；编号不复用；已移除的可以恢复，删掉的不行', () => {
    const { learn, act, get } = open(), { number } = learn({ kind: 'rule', content: '发布前先跑对账' });
    const { revision } = get(number);
    act(number, 'confirm', { [number]: revision });
    expect(() => act(number, 'reject', { [number]: revision })).toThrow(expect.objectContaining({ code: 'TEAM_MEMORY_CHANGED' }));
    act(number, 'dispute'); expect(act(number, 'confirm').status).toBe('active');
    expect(act(number, 'delete')).toMatchObject({ status: 'removed', closeReason: 'deleted', content: '', sources: [] });
    expect(() => act(number, 'confirm')).toThrow(expect.objectContaining({ code: 'TEAM_MEMORY_EMPTY' }));
    expect(learn({ content: '另一件事' }).number).toBe(number + 1);
  });

  it('各机器人互不相通', () => {
    const { store, learn } = open(); learn({ content: '订单服务依赖库存服务' });
    expect(store.search('cli_b', '订单服务', 5)).toEqual([]);
    expect(store.get('cli_b', 1)).toBeUndefined();
  });
});

describe('v59 升级', () => {
  it('保留已有数据、建好可用的表；上一个版本的读者仍被接受', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dutydeck-team-memory-')); directories.push(directory);
    const file = join(directory, 'state.db'), raw = new Database(file), template = process.env[FRESH_SCHEMA_TEMPLATE_ENV];
    delete process.env[FRESH_SCHEMA_TEMPLATE_ENV];
    try {
      raw.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL, name TEXT)');
      withMigrationTransaction(raw, () => { for (const migration of migrations.filter(item => item.version <= 58)) { migration.up(raw); raw.prepare('INSERT INTO schema_migrations(version,applied_at,name) VALUES (?,?,?)').run(migration.version, 'x', migration.name); } });
      raw.exec('UPDATE schema_migrations SET compatible_reader_version=version');
      raw.prepare("INSERT INTO configs(key,value) VALUES ('kept','1')").run();
      expect(raw.prepare("SELECT 1 FROM sqlite_master WHERE name='team_memory_items'").get()).toBeUndefined();
      runMigrations(raw); runMigrations(raw);
    } finally { if (template !== undefined) process.env[FRESH_SCHEMA_TEMPLATE_ENV] = template; }
    expect([raw.pragma('foreign_key_check'), raw.pragma('integrity_check', { simple: true })]).toEqual([[], 'ok']);
    expect(raw.prepare("SELECT value FROM configs WHERE key='kept'").pluck().get()).toBe('1');
    // 换回上一个版本时，它按这一列判断自己读不读得了。
    expect(raw.prepare('SELECT version,compatible_reader_version AS reader FROM schema_migrations WHERE version=59').get()).toEqual({ version: 59, reader: 58 });
    raw.close();
    const repos = createRepositories(file); databases.push(repos);
    expect(repos.teamMemory.enqueue([{ appId, chatId: 'oc_a', messageId: 'om_1', text: '你好', topic: 'om_1', sentAt: start }], start)).toBe(1);
  });
});
