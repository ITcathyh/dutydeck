#!/usr/bin/env node
/**
 * 测试用的 lark-cli：参数和输出形状照 1.0.98 录制，数据放在 FAKE 目录里。
 * 配置目录名就是应用名：<dir>/state.json 是整份状态，<dir>/calls.jsonl 记下每次调用。
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const args = process.argv.slice(2), dir = process.env.LARKSUITE_CLI_CONFIG_DIR, root = dir ? dirname(dir) : dirname(process.argv[1]), app = dir ? basename(dir) : 'default';
const file = join(root, 'state.json'), state = JSON.parse(readFileSync(file, 'utf8'));
const save = () => writeFileSync(file, JSON.stringify(state));
const flags = {}, words = [];
for (const arg of args) { const match = /^--([a-z-]+)(?:=([\s\S]*))?$/.exec(arg); if (match) (flags[match[1]] ??= []).push(match[2] ?? true); else words.push(arg); }
const flag = name => flags[name]?.[0], [domain, command] = words;
const print = value => { console.log(JSON.stringify(value, null, 2)); process.exit(0); };
const ok = data => print({ ok: true, identity: flag('as'), data });
const fail = error => { console.error('notice: something unrelated'); console.error(JSON.stringify({ ok: false, identity: flag('as'), error }, null, 2)); process.exit(1); };
const missing = message => fail({ type: 'api', subtype: 'not_found', code: 800030110, message });

appendFileSync(join(root, 'calls.jsonl'), `${JSON.stringify({ app, args, cwd: process.cwd(), env: Object.keys(process.env) })}\n`);
if (flag('version')) { console.log(`lark-cli version ${state.version ?? '1.0.98'}`); process.exit(0); }

/** 按命令名排好的故障：每次调用取一个，null 表示这次正常。 */
const fault = state.faults?.[command]?.shift();
if (fault !== undefined) save();
if (fault?.error) fail(fault.error);
if (fault?.garbage && !fault.applied) { console.log('<html>'); process.exit(0); }
if (fault?.hang && !fault.applied) await new Promise(resolve => setTimeout(resolve, 120_000));

if (domain === 'auth') print({ appId: state.apps[app].id, brand: 'feishu', identities: { bot: { status: 'ready', available: true }, user: { status: 'ready', available: true } } });
if (domain === 'api' && words[2].endsWith('/user_info')) {
  if (state.apps[app].loggedOut) fail({ type: 'authentication', subtype: 'token_missing', message: 'not logged in' });
  ok({ name: 'Owner', open_id: 'ou_owner', union_id: 'on_owner' });
}
if (domain === 'api') {
  const { user_id_type: type, user_ids: ids } = JSON.parse(flag('params'));
  const people = Object.entries(state.people).map(([name, person]) => ({ name, union_id: person.union, open_id: person[app] }));
  // 和真实接口一样：有一个编号无效，整批失败。
  const items = ids.map(id => people.find(person => person[type] === id && person.open_id));
  if (items.some(item => !item)) fail({ type: 'api', subtype: 'unknown', code: 99992351, message: 'id not exist' });
  ok({ items });
}

const key = `${flag('base-token')}/${flag('table-id')}`, table = state.tables[key];
if (!table) missing('table not found');
if (state.apps[app].readOnly && /upsert|delete|field-(?:create|update)/.test(command)) fail({ type: 'authorization', subtype: 'permission_denied', code: 91403, message: 'forbidden' });
const field = ref => table.fields.find(item => item.id === ref || item.name === ref) ?? missing(`field ${ref} not found`);
/** 人员在表里按 union_id 存，读写时换成当前应用下的 open_id。 */
const personOut = union => { const [name, person] = Object.entries(state.people).find(([, item]) => item.union === union); return { id: person[app] ?? `ou_hidden_${name}`, name }; };
const empty = type => ['select', 'user', 'created_by', 'link'].includes(type) ? [] : type === 'checkbox' ? false : null;

if (command === '+field-list') ok({ fields: table.fields, total: table.fields.length });
if (command === '+record-list' || command === '+record-get') {
  const shown = flags['field-id'] ? flags['field-id'].map(field) : table.fields;
  let records = Object.entries(table.records), offset = 0, more = false;
  if (command === '+record-get') records = records.filter(([id]) => flags['record-id'].includes(id));
  else { offset = Number(flag('offset')); const size = Math.min(Number(flag('limit')), state.pageSize ?? 2000); more = records.length > offset + size; records = records.slice(offset, offset + size); }
  const rows = records.map(([record_id, record]) => ({ record_id, ...Object.fromEntries(shown.map(({ id, name, type }) => [name, ['user', 'created_by'].includes(type) ? (record[id] ?? []).map(personOut) : record[id] ?? empty(type)])) }));
  const output = flag('output');
  if (!/^[\w-]+\.ndjson$/.test(output)) fail({ type: 'validation', subtype: 'invalid_argument', message: 'unsafe output path' });
  writeFileSync(output, rows.map(row => `${JSON.stringify(row)}\n`).join(''));
  writeFileSync(output.replace('.ndjson', '.manifest.json'), '{}');
  // 模拟别人在这个应用读完一条记录之后马上改了它。
  if (command === '+record-get' && state.editAfterGet?.app === app) { Object.assign(table.records[state.editAfterGet.record], state.editAfterGet.fields); delete state.editAfterGet; save(); }
  const columns = Object.fromEntries(shown.map(({ id, name, type }) => [name, { field_id: id, field_type: type }]));
  // 模拟别人在这个应用读完一条记录之后马上改了字段名；hideColumn 模拟返回里没有这一列的信息。
  if (command === '+record-get' && state.renameAfterGet?.app === app) { table.fields.find(item => item.id === state.renameAfterGet.field).name = state.renameAfterGet.name; delete state.renameAfterGet; save(); }
  if (command === '+record-get' && state.hideColumn?.app === app) for (const [name, column] of Object.entries(columns)) if (column.field_id === state.hideColumn.field) delete columns[name];
  print({ manifest_version: 'v1', format: 'ndjson', base_token: flag('base-token'), table_id: flag('table-id'), timezone: 'Asia/Shanghai', records_count: rows.length, page_count: 1, has_more: more, ...(more ? { next_offset: offset + rows.length } : {}),
    record_file: output, columns });
}
if (command === '+record-upsert') {
  const text = flag('json'), body = JSON.parse(text.startsWith('@') ? readFileSync(text.slice(1), 'utf8') : text), id = flag('record-id') ?? `recNew${Object.keys(table.records).length + 1}`;
  if (flag('record-id') && !table.records[id]) missing('record not found');
  const record = table.records[id] ??= {}, ignored = [];
  for (const [ref, value] of Object.entries(body)) {
    const target = field(ref);
    if (state.ignore?.includes(target.name)) { ignored.push({ id: target.id, name: target.name, reason: 'READONLY' }); continue; }
    if (target.type === 'user') {
      record[target.id] = (value ?? []).map(({ id: openId }) => Object.values(state.people).find(person => person[app] === openId)?.union ?? fail({ type: 'api', subtype: 'unknown', code: 1254066, message: 'user not found' }));
    } else if (target.type === 'datetime' && value !== null) record[target.id] = typeof value === 'number' ? new Date(value).toISOString() : `${value.replace(' ', 'T')}+08:00`;
    else record[target.id] = value;
  }
  save();
  if (fault?.garbage) { console.log('<html>'); process.exit(0); }
  if (fault?.hang) await new Promise(resolve => setTimeout(resolve, 120_000));
  ok({ record: { record_id: id, fields: {}, ...(ignored.length ? { ignored_fields: ignored } : {}) }, [flag('record-id') ? 'updated' : 'created']: true });
}
if (['+record-delete', '+field-update', '+field-delete'].includes(command) && !flag('yes')) { console.error(JSON.stringify({ ok: false, error: { type: 'confirmation', subtype: 'confirmation_required', message: 'needs --yes' } })); process.exit(10); }
if (command === '+record-delete') { for (const id of flags['record-id']) delete table.records[id]; save(); ok({ record_id_list: flags['record-id'] }); }
if (command === '+field-delete') { table.fields = table.fields.filter(item => item !== field(flag('field-id'))); save(); ok({ deleted: true }); }
fail({ type: 'validation', subtype: 'invalid_argument', message: `unknown command ${command}` });
