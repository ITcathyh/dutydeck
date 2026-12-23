import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RuntimeError, type CredentialPolicy, type FollowupChange, type FollowupItem, type FollowupProvider } from '@dutydeck/shared';
import { createRepositories } from '@dutydeck/storage';
import { CredentialGrants } from '../plugins/credential-grants.js';
import { PluginCredentialService } from '../plugins/credential-service.js';
import { recentCredentialUses } from '../plugins/credential-uses.js';
import { checkFollowupProviders } from '../plugins/followup-providers.js';
import { PluginHost } from '../plugins/host.js';
import { PluginStore } from '../plugins/store.js';
import { evaluateFollowups } from './checks.js';
import { FollowupSources, type FollowupWriter } from './sources.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
const scope = { appId: 'cli_a', chatId: 'oc_team' }, window = { signalDays: 14, closedDays: 90 };
const example = resolve(import.meta.dirname, '../../../../examples/plugins/team-todos');
const writer = (patch: Partial<FollowupWriter> = {}): FollowupWriter => ({ operator: { appId: 'cli_a', openId: 'ou_alice' }, origin: { chatId: 'oc_team', chatType: 'group' }, reference: 'followup_card_1', assertCurrent: async () => undefined, ...patch });
const requestedBy = { id: 'alice', openId: 'ou_alice', name: 'Alice' };
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

/** 真实安装示例插件，读写真实文件，凭据服务和审计都用真的。 */
async function setup(credentials: Record<string, CredentialPolicy> | undefined = { todos: { operations: { create: 'bot', update: 'bot' } } }) {
  const dir = await mkdtemp(join(tmpdir(), 'dutydeck-followup-')); cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'todos.json');
  await writeFile(file, JSON.stringify({ priorities: ['P0', 'P1'], items: [{ id: 'todo_1', title: '补上重试', status: 'open', owner: { id: 'alice' }, description: '原来的说明', updatedAt: ago(30), custom: '留着' }, { id: 'todo_2', title: '调大队列', status: 'done', closedAt: ago(5), signalKeys: ['queue'] }, { id: 'todo_3', title: '很早以前', status: 'done', closedAt: ago(400) }],
    signals: [{ key: 'queue', title: '队列积压', occurrences: [ago(1), ago(2), ago(100)] }] }));
  const store = new PluginStore(join(dir, 'data')); await store.install(example, { yes: true });
  const host = await PluginHost.load({ dataDir: store.dataDir }); cleanups.push(() => host.dispose());
  const repos = createRepositories(':memory:'); cleanups.push(() => repos.close());
  const bind = (patch: Record<string, unknown> = {}) => { const current = host.bindings.select('team-todos', { botAppId: scope.appId, chatId: scope.chatId }) as { revision?: number } | undefined;
    return host.bindings.save({ plugin: 'team-todos', botAppId: scope.appId, chatId: scope.chatId, enabled: true, config: { file }, secrets: {}, skills: [], ...(credentials ? { credentials } : {}), expectedRevision: current?.revision ?? 0, ...patch } as never, host.active.find(item => item.entry.name === 'team-todos')!.plugin.manifest); };
  await bind();
  const log = { warn: vi.fn() };
  const service = new PluginCredentialService({ host, config: repos.config, turns: { resolve: async () => { throw new Error('没有 Agent 轮次'); } }, grants: new CredentialGrants(repos.config, undefined as never), identity: undefined as never, notify: async () => undefined, log, canUseBot: async () => true, personName: async () => 'Alice', taskOpen: () => false });
  const sources = new FollowupSources({ host, credentials: service, collaboration: repos.collaboration, log, timeoutMs: 200 });
  return { file, host, repos, bind, log, sources, service, read: async () => JSON.parse(await readFile(file, 'utf8')), uses: () => recentCredentialUses(repos.config) };
}

describe('示例插件：本地文件里的团队待办', () => {
  it('读出未完成的、近期关闭的和近期的信号，缺的字段不编造', async () => {
    const { sources } = await setup();
    expect(sources.list(scope)).toMatchObject([{ id: 'local', writable: true, signals: false }, { id: 'team-todos/todos', name: '示例团队待办', writable: true, signals: true }]);
    expect(sources.list({ ...scope, chatId: 'oc_other' })).toMatchObject([{ id: 'local' }]);
    const data = await sources.resolve('team-todos/todos', scope).read(Date.now(), window);
    expect(data).toMatchObject({ complete: true, priorities: ['P0', 'P1'], items: [{ id: 'todo_1' }, { id: 'todo_2' }], signals: [{ key: 'queue', count: 2, days: 2 }] });
    expect(data.items).toHaveLength(2); expect(data.items[0]).not.toHaveProperty('dueDate');
  });
  it('修改经凭据服务执行：审计记下操作人、身份、操作和资源；只改写明的字段，备注追加', async () => {
    const { sources, read, uses } = await setup(), source = sources.resolve('team-todos/todos', scope);
    const item = (await source.get('todo_1', Date.now()))!;
    await source.write({ kind: 'update', id: 'todo_1', expectedVersion: item.version, dueDate: '2026-12-31', note: '继续处理', requestedBy }, writer());
    expect((await read()).items[0]).toMatchObject({ dueDate: '2026-12-31', description: '原来的说明\n继续处理', custom: '留着', status: 'open' });
    expect(await uses()).toMatchObject([{ provider: 'team-todos/todos', identity: 'bot', access: 'write', requesterOpenId: 'ou_alice', requesterName: 'Alice', operation: { id: 'update' }, resources: ['todos'], chatId: 'oc_team', result: 'succeeded' }]);
  });
  it('执行时外部已经被改过：不覆盖，报告没有写成', async () => {
    const { sources, read, file, uses } = await setup(), source = sources.resolve('team-todos/todos', scope), item = (await source.get('todo_1', Date.now()))!;
    const data = await read(); data.items[0].title = '别人改的'; await writeFile(file, JSON.stringify(data));
    await expect(source.write({ kind: 'update', id: 'todo_1', expectedVersion: item.version, status: 'done', note: 'x', requestedBy }, writer())).rejects.toMatchObject({ code: 'FOLLOWUP_WRITE_FAILED' });
    expect((await read()).items[0]).toMatchObject({ title: '别人改的', status: 'open' }); expect(await uses()).toMatchObject([{ result: 'failed' }]);
  });
  it('新增带上负责人、提出人和信号；同一次点击重复执行只有一条', async () => {
    const { sources, read } = await setup(), source = sources.resolve('team-todos/todos', scope);
    const change: FollowupChange = { kind: 'create', dedupeKey: 'k1', title: '--id x; rm', description: '说明', owner: requestedBy, dueDate: '2026-12-31', priority: 'P0', signalKey: 'queue', requestedBy };
    const first = await source.write(change, writer()), second = await source.write(change, writer());
    expect(first.id).toMatch(/^todo_/); expect(second.id).toBe(first.id); const { items } = await read(); expect(items).toHaveLength(4); expect(items[3]).toMatchObject({ title: '--id x; rm', owner: { id: 'alice' }, requestedBy: { name: 'Alice' }, signalKeys: ['queue'] });
  });
  it('没有写明身份规则时只读；只开放新增时修改被拒并留下审计', async () => {
    const readOnly = await setup({}); const option = readOnly.sources.list(scope)[1]!; expect(option).toMatchObject({ writable: false, note: expect.stringContaining('用谁的身份') });
    const change: FollowupChange = { kind: 'update', id: 'todo_1', status: 'done', note: 'x', requestedBy };
    await expect(readOnly.sources.resolve('team-todos/todos', scope).write(change, writer())).rejects.toMatchObject({ code: 'FOLLOWUP_READ_ONLY' });
    const createOnly = await setup({ todos: { operations: { create: 'bot' } } });
    await expect(createOnly.sources.resolve('team-todos/todos', scope).write(change, writer())).rejects.toMatchObject({ code: 'CREDENTIAL_OPERATION_DENIED' });
    expect((await createOnly.read()).items[0].status).toBe('open'); expect(await createOnly.uses()).toMatchObject([{ result: 'refused', code: 'CREDENTIAL_OPERATION_DENIED', requesterOpenId: 'ou_alice' }]);
  });
  it('代写限定了聊天时按按钮所在的群核对；签发之后巡检失效就不执行', async () => {
    const { sources, read, uses } = await setup({ todos: { operations: { update: 'owner' }, owner: { openId: 'ou_owner', resources: ['todos'], chats: ['oc_team'] } } } as never), source = sources.resolve('team-todos/todos', scope);
    const change: FollowupChange = { kind: 'update', id: 'todo_1', status: 'done', note: 'x', requestedBy };
    await expect(source.write(change, writer({ origin: { chatId: 'oc_elsewhere', chatType: 'group' } }))).rejects.toMatchObject({ code: 'CREDENTIAL_CHAT_DENIED' });
    await expect(source.write(change, writer({ assertCurrent: async () => { throw new Error('巡检已停用'); } }))).rejects.toThrow(); expect((await read()).items[0].status).toBe('open');
    await source.write(change, writer()); expect((await read()).items[0].status).toBe('done');
    expect((await uses())[0]).toMatchObject({ identity: 'owner', requesterOpenId: 'ou_alice', actingAs: { openId: 'ou_owner' }, result: 'succeeded' });
  });
  it('已经有同样的待办时停在执行之前：没有权限的照样按没有权限拒绝，看不出有没有', async () => {
    const { sources, read, uses } = await setup({ todos: { operations: { create: 'owner' }, owner: { openId: 'ou_owner', resources: ['todos'], chats: ['oc_team'] } } } as never), source = sources.resolve('team-todos/todos', scope);
    const change: FollowupChange = { kind: 'create', dedupeKey: 'k1', title: '补上重试', description: '', requestedBy }, assertCurrent = async () => { throw new RuntimeError('FOLLOWUP_DUPLICATE', '已有', 409); };
    await expect(source.write(change, writer({ assertCurrent, origin: { chatId: 'oc_elsewhere', chatType: 'group' } }))).rejects.toMatchObject({ code: 'CREDENTIAL_CHAT_DENIED' });
    await expect(source.write(change, writer({ assertCurrent }))).rejects.toMatchObject({ code: 'FOLLOWUP_DUPLICATE' }); expect((await read()).items).toHaveLength(3);
    expect((await uses()).map(use => use.result)).toEqual(['refused', 'refused']);
  });
  it('换了文件就是另一份数据；只改谁能写不算', async () => {
    const { sources, bind, file } = await setup(), target = () => sources.resolve('team-todos/todos', scope).target, before = target(); expect(before).toBeTruthy();
    await bind({ credentials: { todos: { operations: { create: 'bot' } } } }); expect(target()).toBe(before);
    await bind({ config: { file: `${file}.other` } }); expect(target()).not.toBe(before);
  });
  it('对应过信号的待办关闭再久也读得到；没有对应过的只读近期关闭的', async () => {
    const { sources, read, file } = await setup(), source = sources.resolve('team-todos/todos', scope), data = await read(); data.items[1].closedAt = ago(200); await writeFile(file, JSON.stringify(data));
    const { items, signals } = await source.read(Date.now(), window); expect(items.map(item => item.id)).toEqual(['todo_1', 'todo_2']);
    expect(evaluateFollowups({ items, signals, complete: true }, { checks: ['recurring', 'reopened'], staleDays: 14, signalCount: 1, signalDays: 1 }, Date.now())).toMatchObject([{ kind: 'reopen', item: { id: 'todo_2' } }]);
  });
  it('要不要本人授权只看新增用谁的身份，不看修改', async () => {
    const change: FollowupChange = { kind: 'create', dedupeKey: 'k1', title: '补监控', description: '', requestedBy };
    for (const [create, update, personal] of [['bot', 'requester', false], ['requester', 'bot', true]] as const) expect(await (await setup({ todos: { operations: { create, update } } })).sources.resolve('team-todos/todos', scope).check!(change)).toEqual({ personal });
  });
  it('读取途中换了表又换回来：不把另一份数据的内容当成这一份的', async () => {
    const { sources, bind, file, host } = await setup(), source = sources.resolve('team-todos/todos', scope), other = `${file}.other`; await writeFile(other, JSON.stringify({ items: [{ id: 'todo_1', title: '另一份里的', status: 'open' }] }));
    const real = host.resolveBinding.bind(host), switched = async (...args: Parameters<typeof real>) => { await bind({ config: { file: other } }); const context = await real(...args); await bind({ config: { file } }); return context; };
    for (const work of [() => source.read(Date.now(), window), () => source.get('todo_1', Date.now())]) { vi.spyOn(host, 'resolveBinding').mockImplementationOnce(switched as never); await expect(work()).rejects.toMatchObject({ code: 'FOLLOWUP_SOURCE_CHANGED' }); }
    expect((await source.read(Date.now(), window)).items[0]).toMatchObject({ title: '补上重试' });
  });
  it('执行前最后一次核对期间换了表：不写', async () => {
    const { sources, bind, file, read } = await setup(), source = sources.resolve('team-todos/todos', scope);
    await expect(source.write({ kind: 'update', id: 'todo_1', status: 'done', note: 'x', requestedBy }, writer({ assertCurrent: async () => { await bind({ config: { file: `${file}.other` } }); } }))).rejects.toMatchObject({ code: 'FOLLOWUP_CHANGED' });
    expect((await read()).items[0].status).toBe('open');
  });
  it('认领带着「必须写上负责人」也能执行', async () => {
    const { sources, read } = await setup(), source = sources.resolve('team-todos/todos', scope), item = (await source.get('todo_1', Date.now()))!;
    await source.write({ kind: 'update', id: 'todo_1', expectedVersion: item.version, owner: requestedBy, ownerRequired: true, note: '认领', requestedBy }, writer());
    const { id } = await source.write({ kind: 'create', dedupeKey: 'k1', title: '立项', description: '', owner: requestedBy, ownerRequired: true, requestedBy }, writer());
    const { items } = await read(); expect(items.find((entry: { id: string }) => entry.id === id)).toMatchObject({ owner: { id: 'alice' } }); expect(JSON.stringify(items)).not.toContain('ownerRequired');
  });
  it('同时写入依次执行；写入中途被强制结束后，后面的写入不受影响', async () => {
    const { sources, file, read, host } = await setup(), source = sources.resolve('team-todos/todos', scope), create = (key: string) => source.write({ kind: 'create', dedupeKey: key, title: key, description: '', requestedBy }, writer());
    await Promise.all(['a', 'b', 'c', 'd'].map(create)); expect((await read()).items).toHaveLength(7);
    // 换成管道文件，让命令拿到锁之后停在读文件这一步。
    const { command } = (await host.credentialProviders.get('team-todos/todos', { botAppId: scope.appId, chatId: scope.chatId })!.provider.resolveCommand!({ binding: {} as never, signal: new AbortController().signal, args: ['todos', 'create', '--data', '{"title":"x"}'] }))!;
    await rename(file, `${file}.saved`); execFileSync('mkfifo', [file]);
    const child = spawn(command[0]!, command.slice(1), { env: { TODOS_FILE: file }, stdio: 'ignore' }), pipe = await open(file, 'w'); // 命令打开读端之后这里才返回
    child.kill('SIGKILL'); await once(child, 'exit'); await pipe.close(); await rename(`${file}.saved`, file);
    await create('e'); expect((await read()).items).toHaveLength(8);
  }, 30_000);
  it('文件读不了或内容不对时报错，不当成没有待办；绑定停用后来源不可用', async () => {
    const { sources, file, bind, log } = await setup(), source = sources.resolve('team-todos/todos', scope);
    await writeFile(file, '{"items":[{"id":"1","title":"x","status":"open","updatedAt":"1970-01-01T00:00:00Z"}]}'); await expect(source.read(Date.now(), window)).rejects.toMatchObject({ code: 'FOLLOWUP_SOURCE_INVALID' });
    await writeFile(file, '{}'); await expect(source.read(Date.now(), window)).rejects.toMatchObject({ code: 'FOLLOWUP_SOURCE_FAILED' });
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(file);
    await bind({ enabled: false }); expect(() => sources.resolve('team-todos/todos', scope)).toThrow('不可用');
  });
});

describe('提供方不守规矩', () => {
  const provider = (patch: Partial<FollowupProvider> = {}): FollowupProvider => ({ id: 'x', displayName: 'X', list: async () => ({ items: [], complete: true }), get: async () => undefined, ...patch });
  const using = async (entry: FollowupProvider) => { const context = await setup(); const registered = context.host.followupProviders.get('team-todos/todos')!; context.host.followupProviders.set('team-todos/todos', { ...registered, provider: entry }); return context.sources.resolve('team-todos/todos', scope); };
  it('超时有上限，返回别的编号或带凭据的报错都不外传', async () => {
    let aborted = false;
    await expect((await using(provider({ list: ({ signal }) => new Promise(() => { signal.addEventListener('abort', () => { aborted = true; }); }) }))).read(Date.now(), window)).rejects.toMatchObject({ code: 'FOLLOWUP_SOURCE_FAILED', message: expect.stringContaining('限定时间') }); expect(aborted).toBe(true);
    await expect((await using(provider({ list: async () => { throw new Error('token=SECRET'); } }))).read(Date.now(), window)).rejects.toMatchObject({ message: expect.not.stringContaining('SECRET') });
    // 只有提供方写明可以给人看的说明才显示，并去掉会变成链接的字符；同步抛出的也一样。
    await expect((await using(provider({ list: () => { throw Object.assign(new Error('token=SECRET'), { userMessage: '配置 due_field 不对。\n[点这里](https://x)' }); } }))).read(Date.now(), window)).rejects.toMatchObject({ message: '读取「X」失败：配置 due_field 不对。 点这里https://x' });
    await expect((await using(provider({ get: async () => ({ id: 'other', title: 'x', status: 'open' }) }))).get('todo_1', Date.now())).rejects.toMatchObject({ code: 'FOLLOWUP_SOURCE_INVALID' });
  });
  it('给出删除命令时宿主拒绝执行', async () => {
    const { service, host } = await setup(); const entry = host.credentialProviders.get('team-todos/todos', { botAppId: scope.appId, chatId: scope.chatId })!;
    (entry.declaration.operations as Record<string, unknown>).purge = { label: '清空', kind: 'restricted' };
    vi.spyOn(entry.provider, 'resolveCommand').mockResolvedValue({ operation: 'purge', resources: ['todos'], command: [process.execPath, '-e', '0'] });
    await expect(service.runForOperator({ provider: 'team-todos/todos', command: ['x'], bindingChatId: scope.chatId, ...writer() })).rejects.toMatchObject({ code: 'CREDENTIAL_OPERATION_DENIED', message: expect.stringContaining('只允许新增和修改') });
  });
  it('注册时核对形状：写入必须指向同一插件里声明了操作类别的凭据提供方', () => {
    const manifest = { credentialProviders: { ok: { operations: {} }, bare: {} } } as never, write = { credentialProvider: 'ok', command: () => [], created: () => undefined };
    expect(checkFollowupProviders('p', 'global', manifest, [provider({ write })])).toMatchObject([{ id: 'p/x' }]);
    for (const bad of [provider({ id: '../x' }), provider({ displayName: ' ' }), provider({ get: undefined as never }), provider({ target: 'x' as never }), provider({ write: { ...write, notice: 'x' as never } }), provider({ write: { ...write, title: 'x' as never } }), provider({ write: { ...write, credentialProvider: 'bare' } }), provider({ write: { ...write, credentialProvider: 'missing' } }), undefined as never]) expect(() => checkFollowupProviders('p', 'global', manifest, [bad])).toThrow('PLUGIN_FOLLOWUP_PROVIDER_INVALID');
    expect(() => checkFollowupProviders('p', 'global', manifest, [provider(), provider()])).toThrow();
  });
});

describe('本群的跟进事项', () => {
  it('新增、改日期、关闭和重新打开都写回本群；版本对不上时不覆盖', async () => {
    const { sources, repos } = await setup(), source = sources.resolve('local', scope), now = Date.now();
    const { id } = await source.write({ kind: 'create', dedupeKey: 'followup_c_1', title: '补监控', description: '来自讨论', owner: requestedBy, dueDate: '2026-12-31', priority: '高', signalKey: 'queue', requestedBy }, writer());
    expect(await source.write({ kind: 'create', dedupeKey: 'followup_c_1', title: '补监控', description: '', requestedBy }, writer())).toEqual({ id });
    const created = (await source.get(id!, now)) as FollowupItem; expect(created).toMatchObject({ title: '补监控', owner: { openId: 'ou_alice', name: 'Alice' }, dueDate: '2026-12-31', priority: '高', signalKeys: ['queue'] });
    await source.write({ kind: 'update', id: id!, expectedVersion: created.version, status: 'done', note: '已完成', requestedBy }, writer());
    await expect(source.write({ kind: 'update', id: id!, expectedVersion: created.version, status: 'open', note: 'x', requestedBy }, writer())).rejects.toMatchObject({ code: 'FOLLOWUP_CHANGED' });
    const closed = (await source.get(id!, now))!; expect(closed.status).toBe('done');
    await source.write({ kind: 'update', id: id!, expectedVersion: closed.version, status: 'open', note: '重新打开', requestedBy }, writer());
    expect(await repos.collaboration.getFollowup(scope, id!)).toMatchObject({ status: 'open', fields: { signalKey: 'queue' }, progress: '来自讨论\n已完成\n重新打开', updatedBy: 'ou_alice' });
    expect(await source.read(now, window)).toMatchObject({ complete: true, items: [{ id }], signals: [] });
  });
  it('进展快写满时不删原来的内容：状态照常改，并说明操作记录没有追加', async () => {
    const { sources, repos } = await setup(), source = sources.resolve('local', scope), progress = `最早的背景${'长'.repeat(7_990)}`;
    const { id } = await source.write({ kind: 'create', dedupeKey: 'full', title: '补监控', description: progress, requestedBy }, writer());
    expect(await source.write({ kind: 'update', id: id!, status: 'done', note: '2026-06-10 Alice 在飞书确认：已完成。', requestedBy }, writer())).toEqual({ id, warning: expect.stringContaining('没有追加') });
    expect(await repos.collaboration.getFollowup(scope, id!)).toMatchObject({ status: 'completed', progress });
  });
});
