import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const base = 'bascnPlaceholder01', table = 'tblTodos01', signalTable = 'tblSignals01';
export const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
export const people = {
  Alice: { union: 'on_alice', bot: 'ou_bot_alice', owner: 'ou_own_alice' },
  Bob: { union: 'on_bob', bot: 'ou_bot_bob', owner: 'ou_own_bob' },
  // 机器人应用看不到这个人，换不出编号。
  Carol: { union: 'on_carol', owner: 'ou_own_carol' }
};
const options = (...names: string[]) => names.map(name => ({ id: `opt_${name}`, name }));
export const fields = [
  { id: 'fldTitle', name: '事项', type: 'text' },
  { id: 'fldStatus', name: '状态', type: 'select', multiple: false, options: options('待处理', '进行中', '已完成', '不做') },
  { id: 'fldOwner', name: '负责人', type: 'user', multiple: false },
  { id: 'fldDue', name: '截止日期', type: 'datetime' },
  { id: 'fldPriority', name: '优先级', type: 'select', multiple: false, options: options('P0', 'P1', 'P2') },
  { id: 'fldNote', name: '说明', type: 'text' },
  { id: 'fldUpdated', name: '更新时间', type: 'updated_at' },
  { id: 'fldClosed', name: '完成时间', type: 'datetime' },
  { id: 'fldKeys', name: '对应报警', type: 'text' },
  { id: 'fldScore', name: '得分', type: 'formula' },
  { id: 'fldCount', name: '次数', type: 'number' }
];
export const records = () => ({
  recOpen1: { fldTitle: '补监控', fldStatus: ['待处理'], fldOwner: ['on_alice'], fldDue: '2026-03-01T00:00:00+08:00', fldPriority: ['P1'], fldNote: '原来的说明', fldUpdated: ago(3), fldKeys: '队列积压' },
  recDone1: { fldTitle: '扩容', fldStatus: ['已完成'], fldOwner: ['on_bob'], fldUpdated: ago(2), fldClosed: ago(5) },
  recOld01: { fldTitle: '很早以前', fldStatus: ['已完成'], fldPriority: ['P9'], fldUpdated: ago(300), fldClosed: ago(300) },
  recBlank: { fldStatus: ['待处理'], fldUpdated: ago(1) }
});

export interface State { version?: string; pageSize?: number; ignore?: string[]; renameAfterGet?: { app: string; field: string; name: string }; hideColumn?: { app: string; field: string }; editAfterGet?: { app: string; record: string; fields: Record<string, unknown> }; faults?: Record<string, unknown[]>; apps: Record<string, Record<string, unknown>>; people: typeof people; tables: Record<string, { fields: Array<Record<string, unknown>>; records: Record<string, Record<string, unknown>> }> }

/** 一个装着假 lark-cli 的目录：bot 应用对表只读，owner 应用可写，两边的 open_id 不同。 */
export async function fakeLark(patch: Partial<State> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'lark-base-test-')), cli = join(root, 'lark-cli');
  await copyFile(resolve(import.meta.dirname, 'fixtures/fake-lark-cli.mjs'), cli); await chmod(cli, 0o755);
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  for (const app of ['bot', 'owner']) await mkdir(join(root, app));
  const state: State = { apps: { bot: { id: 'cli_bot', readOnly: true }, owner: { id: 'cli_owner' } }, people,
    tables: { [`${base}/${table}`]: { fields, records: records() },
      [`${base}/${signalTable}`]: { fields: [{ id: 'fldName', name: '报警', type: 'text' }, { id: 'fldAt', name: '时间', type: 'created_at' }], records: { recSig01: { fldName: '队列积压', fldAt: ago(1) }, recSig02: { fldName: '队列积压', fldAt: ago(2) }, recSig03: { fldName: '磁盘满', fldAt: ago(40) } } } }, ...patch };
  const file = join(root, 'state.json');
  const read = async (): Promise<State> => JSON.parse(await readFile(file, 'utf8'));
  const change = async (edit: (state: State) => void) => { const current = await read(); edit(current); await writeFile(file, JSON.stringify(current)); };
  await writeFile(file, JSON.stringify(state));
  const config = { base_token: base, table_id: table, title_field: '事项', status_field: 'fldStatus', open_values: ['待处理', '进行中'], done_values: ['已完成'], cancelled_values: ['不做'], owner_field: '负责人', due_field: '截止日期', priority_field: '优先级', priorities: ['P0', 'P1', 'P2'],
    description_field: '说明', updated_field: '更新时间', closed_field: '完成时间', signal_keys_field: '对应报警', signal_table_id: signalTable, signal_group_field: '报警', signal_time_field: '时间', table_url: 'https://example.invalid/base/placeholder', read_as: 'bot',
    bot_config_dir: join(root, 'bot'), owner_config_dir: join(root, 'owner'), cli_path: cli };
  return { root, config, read, change, record: async (id: string) => (await read()).tables[`${base}/${table}`]!.records[id],
    calls: async (command?: string) => (await readFile(join(root, 'calls.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line) as { app: string; args: string[]; cwd: string; env: string[] }).filter(call => !command || call.args.includes(command)),
    close: () => rm(root, { recursive: true, force: true }) };
}
