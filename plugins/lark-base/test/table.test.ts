import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error 插件是纯 JS，没有类型声明
import { resolveBaseCommand } from '../command.mjs';
// @ts-expect-error 同上
import { parseConfig, targetOf } from '../config.mjs';
// @ts-expect-error 同上
import { withLark } from '../lark.mjs';
// @ts-expect-error 同上
import { countSignals, execute, getTodo, listTodos } from '../table.mjs';
import { ago, base, fakeLark, signalTable, table } from './helpers.js';

// 每条用例都要起多个子进程，机器负载高时留足时间。
vi.setConfig({ testTimeout: 60_000 });
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
async function setup(patch: Parameters<typeof fakeLark>[0] = {}, settings: Record<string, unknown> = {}) {
  const fake = await fakeLark(patch); cleanups.push(fake.close);
  const raw = Object.fromEntries(Object.entries({ ...fake.config, ...settings }).filter(([, value]) => value !== undefined));
  const use = <T>(work: (lark: unknown, config: unknown) => Promise<T>, options = {}): Promise<T> => withLark({ deadlineMs: 25_000, group: true, ...options }, (lark: unknown) => work(lark, parseConfig(raw)));
  /** 和宿主一样：解析出命令，再在干净环境里执行。 */
  const hosted = (args: string[], identity = 'owner') => {
    const resolved = resolveBaseCommand(args, parseConfig(raw));
    if (!resolved) throw new Error('命令被拒绝');
    const [file, ...rest] = resolved.command as string[];
    const result = spawnSync(file!, rest, { cwd: '/', encoding: 'utf8', env: { PATH: process.env.PATH, HOME: fake.root, LARKSUITE_CLI_USER_ACCESS_TOKEN: 'someone-else', LARK_BASE_CONTEXT: JSON.stringify({ identity, config: raw }) } });
    return { code: result.status, stderr: result.stderr.trim(), output: result.status === 0 ? JSON.parse(result.stdout) : undefined };
  };
  const followup = (change: Record<string, unknown>) => hosted(['base', 'followup', '--change', JSON.stringify({ requestedBy: alice, ...change })]);
  return { ...fake, raw, use, hosted, followup, list: () => use((lark, config) => listTodos(lark, config, ago(90))), get: (id: string) => use((lark, config) => getTodo(lark, config, id)) };
}
const alice = { id: 'ou_bot_alice', openId: 'ou_bot_alice', name: 'Alice' }, bob = { id: 'ou_bot_bob', openId: 'ou_bot_bob', name: 'Bob' };

describe('读取待办', () => {
  it('翻页读全，空行和很早关闭的不算，缺的字段不给', async () => {
    const { list, calls } = await setup({ pageSize: 1 });
    const { items, complete, priorities } = await list();
    expect(complete).toBe(true); expect(priorities).toEqual(['P0', 'P1', 'P2']); expect(await calls('+record-list')).toHaveLength(4);
    expect(items).toMatchObject([{ id: 'recOpen1', title: '补监控', status: 'open', dueDate: '2026-03-01', priority: 'P1', owner: { id: 'ou_bot_alice', name: 'Alice', openId: 'ou_bot_alice' }, signalKeys: ['队列积压'], url: `https://example.invalid/base/placeholder?table=${table}&record=recOpen1` }, { id: 'recDone1', status: 'done' }]);
    expect(items[1]).not.toHaveProperty('dueDate'); expect(items[1]).not.toHaveProperty('priority');
  });
  it('用主人身份读时，负责人换回机器人应用下的编号；换不出来只给名字和原编号', async () => {
    const { list, change } = await setup({}, { read_as: 'owner' });
    await change(state => { state.tables[`${base}/${table}`]!.records.recCarol = { fldTitle: '别的事', fldOwner: ['on_carol'] }; });
    const { items } = await list();
    expect(items[0].owner).toEqual({ id: 'ou_own_alice', name: 'Alice', openId: 'ou_bot_alice' });
    expect(items.find((item: { id: string }) => item.id === 'recCarol').owner).toEqual({ id: 'ou_own_carol', name: 'Carol' });
  });
  it('限流时退避重试；一直限流、无权限或输出不认识时抛错，不当成没有待办', async () => {
    const limited = { error: { type: 'api', subtype: 'rate_limit', code: 99991400, message: 'secret-row', retryable: true } };
    const recovering = await setup({ faults: { '+record-list': [limited] } });
    expect((await recovering.list()).items).toHaveLength(2); expect(await recovering.calls('+record-list')).toHaveLength(2);
    const denied = await setup({ faults: { '+field-list': [{ error: { type: 'authorization', subtype: 'permission_denied', code: 1, message: 'secret-row' } }] } });
    await expect(denied.list()).rejects.toMatchObject({ userMessage: expect.stringMatching(/没有权限(?!.*secret-row)/) }); expect(await denied.calls('+field-list')).toHaveLength(1);
    await expect((await setup({ faults: { '+record-list': [{ garbage: true }] } })).list()).rejects.toThrow('格式不认识');
    await expect(limitedForever()).rejects.toThrow('限流');
    async function limitedForever() { return (await setup({ faults: { '+field-list': [limited, limited, limited, limited] } })).list(); }
  });
  it('读一条；已经不在时没有结果', async () => {
    const { get, list } = await setup();
    expect(await get('recOpen1')).toEqual((await list()).items[0]); expect(await get('recGone1')).toBeUndefined();
  });
  it('对应过信号的待办关闭再久也返回；一行是一个编号，编号里的逗号不拆开', async () => {
    const { change, list } = await setup(); await change(state => { const rows = state.tables[`${base}/${table}`]!.records; rows.recOld01!.fldKeys = '磁盘满，只读\n队列积压,重试'; rows.recOld02 = { ...rows.recOld01, fldKeys: undefined }; });
    const { items } = await list(); expect(items.map((item: { id: string }) => item.id)).toEqual(['recOpen1', 'recDone1', 'recOld01']); expect(items[2]).toMatchObject({ status: 'done', signalKeys: ['磁盘满，只读', '队列积压,重试'] });
  });
  it('分组值里有换行时按空格算：统计出来的编号和写进表格再读回来的一致', async () => {
    const { change, use, list, followup } = await setup(); await change(state => { for (const rows of Object.values(state.tables)) for (const row of Object.values(rows.records)) if (row.fldName === '队列积压') row.fldName = '队列\n积压'; });
    const [found] = await use((lark, config) => countSignals(lark, config, ago(14))); expect(found!.key).toBe('队列 积压');
    expect(followup({ kind: 'create', dedupeKey: 'k', title: '队列告警', description: '', signalKey: found!.key })).toMatchObject({ code: 0 });
    expect((await list()).items).toContainEqual(expect.objectContaining({ title: '队列告警', signalKeys: ['队列 积压'] }));
  });
  it('统计近期反复出现的信号；没有配置时没有信号', async () => {
    const { use, calls } = await setup(), since = ago(14);
    expect(await use((lark, config) => countSignals(lark, config, since))).toMatchObject([{ key: '队列积压', title: '队列积压', count: 2, days: 2 }]);
    expect((await calls('+record-list')).at(-1)!.args.find(arg => arg.startsWith('--filter-json='))).toContain('ExactDate(');
    const without = await setup({}, { signal_table_id: undefined, signal_group_field: undefined, signal_time_field: undefined });
    expect(await without.use((lark, config) => countSignals(lark, config, since))).toEqual([]); expect(await without.calls()).toEqual([]);
  });
  it('信号统计包含时间下限，按原日期计天数，同一时刻取后到的标题', async () => {
    const since = '2026-02-01T23:30:00Z', latest = '2026-02-02T00:45:00+01:00';
    const { change, use } = await setup({ pageSize: 2 }, { signal_title_field: '标题' });
    await change(state => {
      const signals = state.tables[`${base}/${signalTable}`]!;
      signals.fields.push({ id: 'fldTitle', name: '标题', type: 'text' });
      signals.records = Object.fromEntries([
        ['2026-02-01T23:45:00Z', '先到'], [latest, '后到'], [since, '时间下限'],
        ['2026-02-01T23:29:59Z', '早于下限'], ['invalid', '无效时间']
      ].map(([fldAt, fldTitle], index) => [`recSig${index}`, { fldName: '队列积压', fldAt, fldTitle }]));
    });
    expect(await use((lark, config) => countSignals(lark, config, since))).toEqual([
      { key: '队列积压', title: '后到', count: 3, days: 2, lastAt: latest }
    ]);
  });
  it('超时会停下来，临时目录随之删除', async () => {
    const { use, calls } = await setup({ faults: { '+record-list': [{ hang: true }] } });
    await expect(use((lark, config) => listTodos(lark, config, ago(90)), { deadlineMs: 3_000 })).rejects.toThrow('限定时间');
    expect(existsSync((await calls('+record-list'))[0]!.cwd)).toBe(false);
  });
});

describe('配置有误时指出是哪一项', () => {
  it.each([
    [{ base_token: 'https://example.invalid/base/x' }, 'base_token'], [{ table_id: 'vewX' }, 'table_id'], [{ done_values: [] }, 'done_values'], [{ done_values: ['已完成', '进行中'] }, '进行中'],
    [{ priorities: undefined }, 'priorities'], [{ priority_field: undefined }, 'priority_field'], [{ signal_time_field: undefined }, 'signal_time_field'], [{ signal_table_id: undefined }, 'signal_table_id'], [{ signal_keys_field: undefined }, 'signal_keys_field'],
    [{ bot_config_dir: undefined }, 'bot_config_dir'], [{ owner_config_dir: 'relative/dir' }, 'owner_config_dir'], [{ table_url: 'https://example.invalid/base/x?table=1' }, 'table_url'], [{ read_as: 'someone' }, 'read_as']
  ])('%j', async (settings, expected) => { const { raw } = await setup({}, settings); expect(() => parseConfig(raw)).toThrow(expected); });
  it.each([
    [{ owner_field: '没有这个字段' }, 'owner_field'], [{ due_field: '说明' }, 'due_field'], [{ owner_field: '说明' }, 'owner_field'], [{ done_values: ['完成了'] }, 'done_values'], [{ open_values: ['待处理'], cancelled_values: [] }, undefined]
  ])('对照真实字段 %j', async (settings, expected) => {
    const { list, change } = await setup({}, settings);
    if (expected) await expect(list()).rejects.toMatchObject({ userMessage: expect.stringContaining(expected) });
    else { await change(state => { state.tables[`${base}/${table}`]!.records.recOpen1!.fldStatus = ['进行中']; }); await expect(list()).rejects.toThrow('「进行中」没有写进配置'); }
  });
  it('版本太旧或找不到 lark-cli 时说明', async () => {
    await expect((await setup({ version: '1.0.97' })).list()).rejects.toThrow('版本不受支持'); await expect((await setup({ version: '2.0.0' })).list()).rejects.toThrow('版本不受支持');
    await expect((await setup({}, { cli_path: '/nonexistent/lark-cli' })).list()).rejects.toThrow('cli_path');
  });
});

describe('从巡检卡片写入', () => {
  it('修改：说明追加，负责人换成主人应用下的编号，关闭时间一起写', async () => {
    const { get, followup, record, calls } = await setup(), item = await get('recOpen1');
    const note = '-- 第一行\n"第二行" $(touch x) <at user_id=ou_all></at>';
    expect(followup({ kind: 'update', id: 'recOpen1', expectedVersion: item.version, status: 'done', owner: bob, dueDate: '2026-12-31', note })).toMatchObject({ code: 0, output: { id: 'recOpen1', warnings: [] } });
    expect(await record('recOpen1')).toMatchObject({ fldStatus: ['已完成'], fldOwner: ['on_bob'], fldDue: '2026-12-31T00:00:00+08:00', fldPriority: ['P1'], fldTitle: '补监控', fldNote: '原来的说明\n-- 第一行\n"第二行" $(touch x) ＜at user_id=ou_all>＜/at>', fldClosed: expect.any(String) });
    const [write] = await calls('+record-upsert'); expect(write).toMatchObject({ app: 'owner' }); expect(write!.args.join(' ')).not.toContain('第二行');
    expect(write!.env).not.toContain('LARKSUITE_CLI_USER_ACCESS_TOKEN');
    const closed = await get('recOpen1'); expect(followup({ kind: 'update', id: 'recOpen1', expectedVersion: closed.version, status: 'open', note: '重开' }).code).toBe(0);
    expect(await record('recOpen1')).toMatchObject({ fldStatus: ['待处理'], fldClosed: null });
  });
  it('读完之后有人改过：确定没有写入', async () => {
    const { get, followup, change, record, calls } = await setup(), item = await get('recOpen1');
    await change(state => { state.tables[`${base}/${table}`]!.records.recOpen1!.fldNote = '别人刚写的'; });
    expect(followup({ kind: 'update', id: 'recOpen1', expectedVersion: item.version, status: 'done', note: 'x' })).toMatchObject({ code: 1, stderr: expect.stringContaining('刚刚被人改过，没有写入') });
    expect(followup({ kind: 'update', id: 'recGone1', expectedVersion: 'x', note: 'x' })).toMatchObject({ code: 1, stderr: expect.stringContaining('不在了') });
    expect(await record('recOpen1')).toMatchObject({ fldNote: '别人刚写的', fldStatus: ['待处理'] }); expect(await calls('+record-upsert')).toHaveLength(0);
  });
  it.each([['bot', '机器人应用读、主人写'], ['owner', '都用主人']])('核对版本之后别人又补了说明（read_as=%s，%s）：接在最新内容后面，不覆盖', async read_as => {
    const { get, followup, change, record } = await setup({}, { read_as }), item = await get('recOpen1');
    await change(state => { state.editAfterGet = { app: read_as, record: 'recOpen1', fields: { fldNote: '原来的说明\n别人刚补的' } }; });
    expect(followup({ kind: 'update', id: 'recOpen1', expectedVersion: item.version, status: 'done', note: '这次的记录' }).code).toBe(0);
    expect(await record('recOpen1')).toMatchObject({ fldNote: '原来的说明\n别人刚补的\n这次的记录', fldStatus: ['已完成'] });
  });
  it('核对版本之后说明字段改了名：仍然接在原来的内容后面；确认不了这一列有没有返回就不写', async () => {
    const { get, followup, change, record, calls } = await setup(), item = await get('recOpen1');
    await change(state => { state.renameAfterGet = { app: 'bot', field: 'fldNote', name: '备注' }; });
    expect(followup({ kind: 'update', id: 'recOpen1', expectedVersion: item.version, status: 'done', note: '这次的记录' }).code).toBe(0);
    expect(await record('recOpen1')).toMatchObject({ fldNote: '原来的说明\n这次的记录', fldStatus: ['已完成'] }); expect(await calls('+record-upsert')).toHaveLength(1);
    const other = await setup({ hideColumn: { app: 'owner', field: 'fldNote' } }), current = await other.get('recOpen1');
    expect(other.followup({ kind: 'update', id: 'recOpen1', expectedVersion: current.version, status: 'done', note: 'x' })).toMatchObject({ code: 1, stderr: expect.stringContaining('没能读到说明字段') });
    expect(await other.calls('+record-upsert')).toHaveLength(0); expect(await other.record('recOpen1')).toMatchObject({ fldNote: '原来的说明', fldStatus: ['待处理'] });
  });
  it('认领时负责人填不上：确定没有写入并说明；重新打开时只提醒', async () => {
    const { get, followup, change, record, calls } = await setup(); await change(state => { delete (state.people.Bob as Record<string, unknown>).owner; });
    const item = await get('recOpen1'), base = { kind: 'update', id: 'recOpen1', expectedVersion: item.version, owner: bob, ownerRequired: true, note: '认领' };
    expect(followup(base)).toMatchObject({ code: 1, stderr: expect.stringMatching(/没能对应到「Bob」.*没有写入/) }); expect(await calls('+record-upsert')).toHaveLength(0);
    expect(followup({ ...base, ownerRequired: undefined, status: 'open' })).toMatchObject({ code: 0, output: { warnings: [expect.stringContaining('负责人')] } }); expect((await record('recOpen1'))!.fldNote).toContain('负责人：Bob（没能对应');
    const without = await setup({}, { owner_field: undefined }), other = await without.get('recOpen1'); expect(without.followup({ ...base, expectedVersion: other.version })).toMatchObject({ code: 1, stderr: expect.stringContaining('owner_field') });
  });
  it('认领并立项时负责人填不上：不新增', async () => {
    const { followup, change, calls } = await setup(); await change(state => { delete (state.people.Bob as Record<string, unknown>).owner; });
    const claim = { kind: 'create', dedupeKey: 'k', title: '立项', description: '', owner: bob, ownerRequired: true };
    expect(followup(claim)).toMatchObject({ code: 1, stderr: expect.stringMatching(/没能对应到「Bob」.*没有写入/) }); expect(await calls('+record-upsert')).toHaveLength(0);
    await change(state => { state.people = { ...state.people, Bob: { ...(state.people.Bob as object), owner: 'ou_own_bob' } as never }; }); expect(followup(claim)).toMatchObject({ code: 0, output: { warnings: [] } });
  });
  it('新增：带上信号和链接；人员换不出来就不填，在说明里写清楚', async () => {
    const { followup, record, change } = await setup();
    const created = followup({ kind: 'create', dedupeKey: 'k', title: '--title=x', description: '来自讨论', owner: bob, dueDate: '2026-12-31', priority: 'P0', signalKey: '队列积压' });
    expect(created).toMatchObject({ code: 0, output: { id: expect.stringMatching(/^rec/), url: expect.stringContaining('record=rec'), warnings: [] } });
    expect(await record(created.output.id)).toMatchObject({ fldTitle: '--title=x', fldStatus: ['待处理'], fldOwner: ['on_bob'], fldPriority: ['P0'], fldKeys: '队列积压', fldNote: '来自讨论' });
    await change(state => { delete (state.people.Bob as Record<string, unknown>).owner; });
    const unmatched = followup({ kind: 'create', dedupeKey: 'k2', title: '另一件', description: '', owner: bob });
    expect(unmatched).toMatchObject({ code: 0, output: { warnings: [expect.stringContaining('负责人')] } });
    const row = await record(unmatched.output.id); expect(row).not.toHaveProperty('fldOwner'); expect(row!.fldNote).toContain('负责人：Bob（没能对应');
  });
  it('没有机器人应用的登录时不猜人员编号；没有说明字段时不写', async () => {
    const noBot = await setup({}, { bot_config_dir: undefined, read_as: 'owner' });
    const created = noBot.followup({ kind: 'create', dedupeKey: 'k', title: 'x', description: '', owner: bob });
    expect(created.code).toBe(0); expect(await noBot.record(created.output.id)).not.toHaveProperty('fldOwner');
    expect((await setup({}, { description_field: undefined })).followup({ kind: 'create', dedupeKey: 'k', title: 'x', description: '' })).toMatchObject({ code: 1, stderr: expect.stringContaining('description_field') });
  });
  it('限流、冲突和无权限是确定没有写入，而且不重试；没有答复是结果未知', async () => {
    const attempt = async (fault: unknown) => { const context = await setup({ faults: { '+record-upsert': [fault] } }); const result = context.followup({ kind: 'create', dedupeKey: 'k', title: 'x', description: 'y' }); expect(await context.calls('+record-upsert')).toHaveLength(1); return result; };
    for (const error of [{ type: 'api', subtype: 'rate_limit', code: 99991400, retryable: true }, { type: 'api', subtype: 'conflict', code: 1254291, retryable: true }, { type: 'authorization', subtype: 'missing_scope' }]) expect(await attempt({ error: { message: 'm', ...error } })).toMatchObject({ code: 1, stderr: expect.stringContaining('没有写入') });
    for (const fault of [{ garbage: true }, { error: { type: 'network', subtype: 'timeout', message: 'm' } }, { error: { type: 'api', subtype: 'server_error', code: 5000, message: 'm' } }, { error: { type: 'api', subtype: 'unknown', code: 1255040, message: 'm' } }]) expect(await attempt(fault)).toMatchObject({ code: 124, stderr: expect.stringContaining('结果未知') });
  });
  it('已经写进去但一直等不到答复：结果未知，不说成没有写入', async () => {
    const { use, record } = await setup({ faults: { '+record-upsert': [{ hang: true, applied: true }] } });
    const input = { action: 'update', target: { base, table }, record: 'recOpen1', data: { 次数: 3 } };
    await expect(use((lark, config) => execute(lark, config, 'owner', input), { writeTimeoutMs: 2_500 })).rejects.toMatchObject({ kind: 'unknown' });
    expect(await record('recOpen1')).toMatchObject({ fldCount: 3 });
  });
  it('部分字段被飞书忽略：修改按未知处理，新增返回编号和提醒', async () => {
    const { get, followup } = await setup({ ignore: ['截止日期'] }), item = await get('recOpen1');
    expect(followup({ kind: 'update', id: 'recOpen1', expectedVersion: item.version, dueDate: '2026-12-31', note: 'x' })).toMatchObject({ code: 124, stderr: expect.stringContaining('截止日期') });
    expect(followup({ kind: 'create', dedupeKey: 'k', title: 'x', description: 'y', dueDate: '2026-12-31' })).toMatchObject({ code: 0, output: { id: expect.any(String), warnings: [expect.stringContaining('截止日期')] } });
  });
});

describe('Agent 的命令', () => {
  it('读取、新增和修改；人员编号两头都按机器人应用的算', async () => {
    const { hosted, record } = await setup();
    expect(hosted(['base', 'get', '--record', 'recOpen1']).output.record).toMatchObject({ 事项: '补监控', 负责人: [{ id: 'ou_bot_alice', name: 'Alice' }] });
    expect(hosted(['base', 'list', '--limit=1', '--field=事项', '--filter', '{"logic":"and","conditions":[]}'], 'bot').output).toEqual({ records: [{ record_id: 'recOpen1', 事项: '补监控' }], has_more: true, next_offset: 1 });
    expect(hosted(['base', 'fields']).output.fields[1]).toMatchObject({ name: '状态', options: ['待处理', '进行中', '已完成', '不做'] });
    const { output } = hosted(['base', 'create', '--data', JSON.stringify({ 事项: '-x\n"y"', 状态: '进行中', 负责人: [{ id: 'ou_bot_bob' }], 截止日期: '2026-12-31 10:00' })]);
    expect(await record(output.id)).toMatchObject({ fldTitle: '-x\n"y"', fldStatus: ['进行中'], fldOwner: ['on_bob'] });
    expect(hosted(['base', 'update', '--record', output.id, '--data', '{"负责人":null,"次数":2}']).code).toBe(0); expect(await record(output.id)).toMatchObject({ fldCount: 2, fldTitle: '-x\n"y"' });
  });
  it('检查只用获准的身份读，并申报实际读的全部表', async () => {
    const { hosted, calls, raw } = await setup({}, { read_as: 'owner' });
    expect(hosted(['base', 'check'], 'bot').output).toMatchObject({ ok: true, identity: 'bot', followupReadsAs: 'owner' }); expect(new Set((await calls()).filter(call => call.app !== 'default').map(call => call.app))).toEqual(new Set(['bot']));
    expect(resolveBaseCommand(['base', 'check'], parseConfig(raw))).toMatchObject({ operation: 'read', resources: [`${base}/${table}`, `${base}/${signalTable}`] });
    const { hosted: other, raw: without, calls: used } = await setup({}, { signal_table_id: undefined, signal_group_field: undefined, signal_time_field: undefined }); expect(resolveBaseCommand(['base', 'check'], parseConfig(without))).toMatchObject({ resources: [`${base}/${table}`] });
    expect(other(['base', 'check'], 'owner').output).toMatchObject({ ok: true, identity: 'owner' }); expect((await used('+record-list')).map(call => call.app)).toEqual(['owner']);
  });
  it('用机器主人的身份检查时不碰机器人应用，说明没有核对人员对应', async () => {
    const { hosted, calls } = await setup(), { output } = hosted(['base', 'check'], 'owner');
    expect(output).toMatchObject({ ok: true, identity: 'owner', steps: expect.arrayContaining([expect.objectContaining({ name: '待办表', withOwner: 2, note: expect.stringContaining('没有核对负责人') })]) }); expect(JSON.stringify(output)).not.toContain('ownerMatched');
    expect((await calls()).filter(call => call.app === 'bot')).toEqual([]);
  });
  it('换表、换读取身份或换字段算另一份数据；只改链接和程序位置不算', async () => {
    const { raw } = await setup(), before = targetOf(raw);
    for (const patch of [{ table_url: 'https://example.invalid/base/other' }, { url_field: '说明' }, { cli_path: '/opt/lark-cli' }]) expect(targetOf({ ...raw, ...patch })).toBe(before);
    for (const patch of [{ table_id: 'tblOther01' }, { signal_table_id: 'tblOther01' }, { read_as: 'owner' }, { owner_config_dir: '/other' }, { owner_field: '提出人' }]) expect(targetOf({ ...raw, ...patch })).not.toBe(before);
  });
  it('类型不符、不存在的字段或选项、只读字段、对不上的人都不写', async () => {
    const { hosted, calls } = await setup();
    for (const [data, reason] of [[{ 次数: '3' }, '数字'], [{ 截止日期: '不是日期' }, '日期'], [{ 状态: ['新选项'] }, '没有选项'], [{ 状态: ['待处理', '进行中'] }, '只能选一个'], [{ 得分: '1' }, 'formula'], [{ 没有: 1 }, '没有字段'], [{ 负责人: 'Alice' }, '人员类型'], [{ 负责人: [{ id: 'ou_own_bob' }] }, '没能对应'], [{ 事项: 'a', fldTitle: 'b' }, '写了两次']] as const) {
      expect(hosted(['base', 'create', '--data', JSON.stringify(data)])).toMatchObject({ code: 1, stderr: expect.stringContaining(reason) });
    }
    expect(await calls('+record-upsert')).toHaveLength(0);
  });
  it('删除和改字段归为单独的类别；信号表只能读', async () => {
    const { raw, hosted, record } = await setup(), config = parseConfig(raw), resolve = (...args: string[]) => resolveBaseCommand(['base', ...args], config);
    expect(resolve('delete', '--record', 'recOpen1')).toMatchObject({ operation: 'delete', resources: [`${base}/${table}`] });
    for (const args of [['field-create', '--data', '{"name":"x","type":"text"}'], ['field-update', '--field', '状态', '--data', '{"name":"x"}'], ['field-delete', '--field', '状态']]) expect(resolve(...args)).toMatchObject({ operation: 'schema' });
    expect(resolve('list', '--table', `${base}/${signalTable}`)).toMatchObject({ operation: 'read', resources: [`${base}/${signalTable}`] }); expect(resolve('create', '--table', `${base}/${signalTable}`, '--data', '{"a":1}')).toBeUndefined();
    expect(hosted(['base', 'delete', '--record', 'recOpen1']).code).toBe(0); expect(await record('recOpen1')).toBeUndefined();
  });
  it.each([
    ['list', '--table', `${base}/tblOther01`], ['list', '--table', 'https://example.invalid/base/x'], ['list', '--limit', '1', '--limit', '2'], ['list', '--limit', '0'], ['list', '--as', 'bot'], ['list', '--profile=x'], ['list', '|', 'sh'], ['list', '--filter', '@/etc/passwd'], ['list', '--filter', '{"conditions":[["负责人","intersects",[{"id":"ou_x"}]]]}'],
    ['get', '--record', 'recOpen1;rm'], ['get', '--record', '--yes'], ['get'], ['update', '--data', '{"a":1}'], ['create', '--data', '@file.json'], ['create', '--data', '[]'], ['create', '--data', '{}'], ['create', '--data', '-'], ['view-create'], ['table-create'], ['role-update'], ['constructor'], ['help', 'x'],
    ['followup', '--change', '{"kind":"delete","id":"recOpen1"}'], ['followup', '--change', JSON.stringify({ kind: 'update', id: 'recOpen1', note: 'x', requestedBy: alice })], ['followup', '--change', JSON.stringify({ kind: 'update', id: 'recOpen1', expectedVersion: 'v', note: 'x', requestedBy: alice, table: 'tblOther01' })], ['followup', '--change', JSON.stringify({ kind: 'create', title: 'x', description: '', requestedBy: alice, dueDate: '2026-02-31' })]
  ])('拒绝 base %s %s %s', async (...args) => {
    const { raw } = await setup(); expect(resolveBaseCommand(['base', ...args], parseConfig(raw))).toBeUndefined(); expect(resolveBaseCommand(['sh', '-c', 'base', ...args], parseConfig(raw))).toBeUndefined();
  });
});
