import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import { ago, base, fakeLark, signalTable, table } from '../../../../plugins/lark-base/test/helpers.js';
import { FollowupSources, FollowupUnknownResult } from '../followup/sources.js';
import { CredentialGrants } from './credential-grants.js';
import { PluginCredentialService } from './credential-service.js';
import { recentCredentialUses } from './credential-uses.js';
import { PluginHost } from './host.js';
import { PluginStore } from './store.js';

vi.setConfig({ testTimeout: 60_000 });
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });
const scope = { appId: 'cli_bot', chatId: 'oc_team' }, resource = `${base}/${table}`, window = { signalDays: 14, closedDays: 90 };
const alice = { id: 'ou_bot_alice', openId: 'ou_bot_alice', name: 'Alice' };
const writer = { operator: { appId: scope.appId, openId: 'ou_bot_alice' }, origin: { chatId: scope.chatId, chatType: 'group' as const }, reference: 'followup_card_1', assertCurrent: async () => undefined };
const preset = { base: { operations: { read: 'bot', create: 'owner', update: 'owner' }, owner: { openId: 'ou_bot_owner', resources: [resource] } } };

/** 从 npm 包安装，走真实的绑定、凭据服务和待办来源；只有 lark-cli 是假的。 */
async function setup() {
  const fake = await fakeLark(); cleanups.push(fake.close);
  const dir = await mkdtemp(join(tmpdir(), 'dutydeck-lark-base-')); cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const packed = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', dir], { cwd: resolve(import.meta.dirname, '../../../../plugins/lark-base'), encoding: 'utf8' }))[0];
  expect(packed.files.map((file: { path: string }) => file.path).filter((path: string) => path.startsWith('test/'))).toEqual([]);
  const store = new PluginStore(join(dir, 'data')); await store.install(`npm:${join(dir, packed.filename)}`, { yes: true });
  const host = await PluginHost.load({ dataDir: store.dataDir }); cleanups.push(() => host.dispose()); expect(host.diagnostics).toEqual([]);
  const repos = createRepositories(':memory:'); cleanups.push(() => repos.close());
  const manifest = host.active.find(item => item.entry.name === 'lark-base')!.plugin.manifest;
  const bind = (patch: Record<string, unknown> = {}) => { const current = host.bindings.select('lark-base', { botAppId: scope.appId, chatId: scope.chatId }) as { revision?: number } | undefined;
    return host.bindings.save({ plugin: 'lark-base', botAppId: scope.appId, chatId: scope.chatId, enabled: true, config: fake.config, secrets: {}, skills: [], credentials: preset, expectedRevision: current?.revision ?? 0, ...patch } as never, manifest); };
  await bind();
  const notify = vi.fn(async () => undefined), log = { warn: vi.fn() };
  const turn = { sessionId: 's', runId: 'r', taskId: 't', attemptId: 'a', botAppId: scope.appId, chatId: scope.chatId, chatType: 'group' as const, workspaceRoot: '/' };
  const service = new PluginCredentialService({ host, config: repos.config, turns: { resolve: async () => ({ turn, requester: { appId: scope.appId, openId: 'ou_bot_alice' }, assertCurrent: async () => undefined }) } as never, grants: new CredentialGrants(repos.config, undefined as never), identity: undefined as never, notify, log, canUseBot: async () => true, personName: async () => 'Alice', taskOpen: () => false });
  const sources = new FollowupSources({ host, credentials: service, collaboration: repos.collaboration, log });
  const agent = async (...command: string[]) => (await service.issue('t', undefined, { provider: 'lark-base/base', access: 'read', hosted: true, command: ['base', ...command] }) as { hosted: { exitCode: number; stdout: string; stderr: string; timedOut?: boolean; info: Record<string, unknown> } }).hosted;
  return { fake, bind, notify, agent, sources, uses: () => recentCredentialUses(repos.config), source: () => sources.resolve('lark-base/todos', scope) };
}

it('巡检：机器人应用读取，机器主人写入；撞上别人修改不覆盖，没有答复按结果未知', async () => {
  const { fake, source, uses, notify } = await setup(), now = Date.now();
  expect(source().option).toMatchObject({ id: 'lark-base/todos', writable: true, signals: true }); expect(source().recordsRequester).toBe(false);
  expect(await source().read(now, window)).toMatchObject({ complete: true, priorities: ['P0', 'P1', 'P2'], items: [{ id: 'recOpen1', owner: { openId: 'ou_bot_alice' }, signalKeys: ['队列积压'] }, { id: 'recDone1' }], signals: [{ key: '队列积压', count: 2 }] });
  const item = (await source().get('recOpen1', now))!, change = { kind: 'update' as const, id: 'recOpen1', expectedVersion: item.version!, status: 'done' as const, note: '提出人：Alice', requestedBy: alice };
  await source().write(change, writer);
  expect(await fake.record('recOpen1')).toMatchObject({ fldStatus: ['已完成'], fldNote: '原来的说明\n提出人：Alice' });
  expect(await uses()).toMatchObject([{ identity: 'owner', access: 'write', requesterOpenId: 'ou_bot_alice', actingAs: { openId: 'ou_bot_owner' }, operation: { id: 'update' }, resources: [resource], result: 'succeeded' }]);
  await expect(source().write(change, writer)).rejects.toMatchObject({ code: 'FOLLOWUP_WRITE_FAILED' });

  const create = { kind: 'create' as const, dedupeKey: 'k1', title: '新的一条', description: '提出人：Alice', owner: alice, requestedBy: alice };
  expect(await source().write(create, writer)).toMatchObject({ id: expect.stringMatching(/^rec/), url: expect.stringContaining('record=rec') });
  await fake.change(state => { state.faults = { '+record-upsert': [{ garbage: true }] }; });
  await expect(source().write(create, writer)).rejects.toBeInstanceOf(FollowupUnknownResult);

  await fake.change(state => { state.apps.owner!.loggedOut = true; });
  for (let time = 0; time < 2; time++) await expect(source().write(create, writer)).rejects.toMatchObject({ code: 'CREDENTIAL_IDENTITY_LOGIN_EXPIRED' });
  expect(notify).toHaveBeenCalledTimes(1);
});

it('认领时负责人填不上，卡片能看到原因；新增时没写上的字段也会说明；换表才算换了数据', async () => {
  const { fake, source, bind } = await setup(), now = Date.now(), target = source().target;
  await fake.change(state => { delete (state.people.Alice as Record<string, unknown>).owner; state.tables[resource]!.records.recFree1 = { fldTitle: '没人管的', fldStatus: ['待处理'] }; });
  const item = (await source().get('recFree1', now))!;
  await expect(source().write({ kind: 'update', id: 'recFree1', expectedVersion: item.version!, owner: alice, ownerRequired: true, note: '认领', requestedBy: alice }, writer)).rejects.toMatchObject({ code: 'FOLLOWUP_WRITE_FAILED', message: expect.stringMatching(/没能对应到「Alice」.*没有写入/) });
  expect(await source().write({ kind: 'create', dedupeKey: 'k', title: '新的', description: '', owner: alice, requestedBy: alice }, writer)).toMatchObject({ id: expect.any(String), warning: '负责人没有写进字段，已写进说明。' });
  await fake.change(state => { state.ignore = ['截止日期']; });
  await expect(source().write({ kind: 'update', id: 'recFree1', expectedVersion: item.version!, dueDate: '2026-12-31', note: 'x', requestedBy: alice }, writer)).rejects.toMatchObject({ constructor: FollowupUnknownResult, message: expect.stringContaining('截止日期') });
  await bind({ config: { ...fake.config, table_url: 'https://example.invalid/base/other' } }); expect(source().target).toBe(target);
  await bind({ config: { ...fake.config, table_id: signalTable } }); expect(source().target).not.toBe(target);
});

it('说明字段没有配置时，不读表就能发现；比较标题用写进表格之后的样子', async () => {
  const { fake, bind, source } = await setup(), create = { kind: 'create' as const, dedupeKey: 'k', title: '补监控 <at user_id=x>', description: '', requestedBy: alice };
  const { id } = await source().write(create, writer); expect((await source().get(id!, Date.now()))!.title).toBe(source().storedTitle!(create.title)); await expect(source().check!(create)).resolves.toEqual({ personal: false });
  await bind({ config: { ...fake.config, description_field: undefined } }); const before = (await fake.calls()).length;
  for (const work of [() => source().check!(create), () => source().write(create, writer)]) await expect(work()).rejects.toMatchObject({ code: 'FOLLOWUP_CHANGE_UNSUPPORTED', message: expect.stringContaining('description_field') });
  expect(await fake.calls()).toHaveLength(before);
});

it('两个机器人用同一张表：信号记在表里，写入回执丢了、换个机器人也认得；没写明记在哪一列就不统计也不新增', async () => {
  const { fake, bind, sources } = await setup(), other = { appId: 'cli_other', chatId: 'oc_other' }, at = (place: typeof scope) => sources.resolve('lark-base/todos', place);
  const create = { kind: 'create' as const, dedupeKey: 'k', title: '磁盘 10 条', description: '', signalKey: '磁盘满，只读', requestedBy: alice };
  await bind({ botAppId: other.appId, chatId: other.chatId, expectedRevision: 0 }); await fake.change(state => { state.faults = { '+record-upsert': [{ garbage: true, applied: true }] }; });
  await expect(at(scope).write(create, writer)).rejects.toBeInstanceOf(FollowupUnknownResult);
  expect((await at(other).read(Date.now(), window)).items).toContainEqual(expect.objectContaining({ title: '磁盘 10 条', signalKeys: expect.arrayContaining(['磁盘满，只读']) }));
  const before = (await fake.calls('+record-upsert')).length, config = { ...fake.config, signal_keys_field: undefined }; await bind({ config }); await bind({ botAppId: other.appId, chatId: other.chatId, expectedRevision: 1, config });
  for (const place of [scope, other]) { await expect(at(place).read(Date.now(), window)).rejects.toMatchObject({ message: expect.stringContaining('signal_keys_field') }); await expect(at(place).write(create, writer)).rejects.toMatchObject({ message: expect.stringContaining('signal_keys_field') }); }
  expect(await fake.calls('+record-upsert')).toHaveLength(before);
});

it('检查命令要读信号表时，信号表也要在代写范围里', async () => {
  const { agent, bind } = await setup();
  expect((await agent('check')).info).toMatchObject({ identity: 'bot', resources: [resource, `${base}/${signalTable}`] });
  const owner = (resources: string[]) => bind({ credentials: { base: { operations: { read: 'owner' }, owner: { openId: 'ou_bot_owner', resources } } } });
  await owner([resource]); await expect(agent('check')).rejects.toMatchObject({ code: 'CREDENTIAL_RESOURCE_DENIED', message: expect.stringContaining(signalTable) });
  await owner([resource, `${base}/${signalTable}`]); expect(JSON.parse((await agent('check')).stdout)).toMatchObject({ ok: true, identity: 'owner' });
});

it('Agent：只能对配置里的表读取、新增和修改；删除和改字段默认拒绝，换表拒绝', async () => {
  const { fake, agent, bind } = await setup();
  expect(JSON.parse((await agent('get', '--record', 'recOpen1')).stdout).record).toMatchObject({ 事项: '补监控' });
  expect((await agent('help')).stdout).toContain('base create');
  const created = await agent('create', '--data', '{"事项":"--yes","负责人":[{"id":"ou_bot_bob"}]}');
  expect(created.info).toMatchObject({ identity: 'owner', resources: [resource] }); expect(await fake.record(JSON.parse(created.stdout).id)).toMatchObject({ fldTitle: '--yes', fldOwner: ['on_bob'] });
  await expect(agent('delete', '--record', 'recOpen1')).rejects.toMatchObject({ code: 'CREDENTIAL_OPERATION_DENIED' });
  await expect(agent('field-delete', '--field', '说明')).rejects.toMatchObject({ code: 'CREDENTIAL_OPERATION_DENIED' });
  for (const command of [['list', '--table', `${base}/tblOther01`], ['create', '--table', `${base}/${signalTable}`, '--data', '{"a":1}'], ['view-create'], ['get', '--record', 'recOpen1', ';', 'id']]) await expect(agent(...command)).rejects.toMatchObject({ code: 'CREDENTIAL_COMMAND_UNRECOGNIZED' });
  await fake.change(state => { state.faults = { '+record-upsert': [{ garbage: true }] }; });
  expect(await agent('update', '--record', 'recOpen1', '--data', '{"次数":1}')).toMatchObject({ exitCode: 124, timedOut: true, info: { warning: expect.stringContaining('结果未知') } });
  // 白名单写的是别的表时，配置里的表也不能写。
  await bind({ credentials: { base: { ...preset.base, owner: { ...preset.base.owner, resources: [`${base}/tblOther01`] } } } });
  await expect(agent('create', '--data', '{"事项":"x"}')).rejects.toMatchObject({ code: 'CREDENTIAL_RESOURCE_DENIED' });
});

it('配置有误时，巡检和 Agent 都看到是哪一项，而且不写入', async () => {
  const { fake, source, agent, bind } = await setup();
  await bind({ config: { ...fake.config, due_field: '没有这个字段' } });
  await expect(source().read(Date.now(), window)).rejects.toMatchObject({ code: 'FOLLOWUP_SOURCE_FAILED', message: expect.stringContaining('due_field') });
  await bind({ config: { ...fake.config, base_token: 'https://example.invalid/base/x' } });
  await expect(source().read(Date.now(), window)).rejects.toMatchObject({ message: expect.stringContaining('配置 base_token 不对') });
  expect(await agent('create', '--data', '{"事项":"x"}')).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('base_token') });
  await expect((async () => bind({ config: { ...fake.config, unknown_key: 'x' } }))()).rejects.toThrow('unknown_key');
  expect(await fake.calls('+record-upsert')).toHaveLength(0);
});

it('读取来源的时间窗口之外不会带出旧记录', async () => {
  const { fake, source } = await setup();
  await fake.change(state => { state.tables[resource]!.records.recDone1!.fldClosed = ago(120); });
  expect((await source().read(Date.now(), window)).items.map(item => item.id)).toEqual(['recOpen1']);
});
