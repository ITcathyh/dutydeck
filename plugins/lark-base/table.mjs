import { createHash } from 'node:crypto';
import { BaseError, connectionFor, fieldKeys } from './config.mjs';

const pageLimit = 2000;
/** 宿主一次最多收这么多待办和信号，超出会整次作废；信号编号也有长度上限。 */
const maxItems = 5000, maxSignals = 2000, keyLength = 256;
const maxTodoRows = 20_000, maxSignalRows = 50_000;
const textLike = ['text', 'select', 'formula', 'lookup', 'auto_number'];
/** 每个待办字段可以是什么类型；write 是能写入的类型。 */
const types = {
  title: { read: textLike, write: ['text'], label: '文本' },
  status: { read: ['select', 'text', 'formula', 'lookup'], write: ['select', 'text'], label: '单选或文本' },
  owner: { read: ['user', 'created_by'], write: ['user'], label: '人员' },
  requester: { read: ['user', 'created_by'], write: ['user'], label: '人员' },
  due: { read: ['datetime'], write: ['datetime'], label: '日期' },
  priority: { read: ['select', 'text', 'formula', 'lookup'], write: ['select', 'text'], label: '单选或文本' },
  description: { read: ['text'], write: ['text'], label: '文本' },
  updated: { read: ['updated_at', 'datetime'], write: ['datetime'], label: '最后更新时间或日期' },
  closed: { read: ['datetime'], write: ['datetime'], label: '日期' },
  url: { read: textLike, write: [], label: '文本' },
  signalKeys: { read: ['text', 'select'], write: ['text', 'select'], label: '文本或多选' }
};
const times = ['datetime', 'created_at', 'updated_at'];
const webUrl = /https?:\/\/[^\s<>()[\]]+/;

const find = (schema, ref) => schema.find(field => field.id === ref) ?? schema.find(field => field.name === ref);
const optionNames = field => Array.isArray(field.options) ? field.options.map(option => option?.name) : undefined;
/** 单元格里的文字：单选和多选是名称数组，其余是字符串。 */
/** 信号编号里的换行换成空格：文本字段用换行分隔多个编号。 */
const keyOf = value => value.replace(/\s*[\r\n]+\s*/g, ' ').trim().slice(0, keyLength).trim();
const words = value => (Array.isArray(value) ? value : [value]).filter(item => typeof item === 'string').map(item => item.trim()).filter(Boolean);
const isPast = (value, since) => Date.parse(value) >= Date.parse(since);
/** 新写入的文字里不允许出现 @ 人的标记：编号属于别的应用时会指错人。 */
export const plain = value => value.replace(/<(?=\s*\/?\s*at[\s>])/gi, '＜');

/** 把配置里的字段名或字段 ID 对到表里真实的字段；缺字段或类型不对时指出是哪一项配置。 */
export function mapFields(config, schema) {
  const mapped = {};
  for (const [name, ref] of Object.entries(config.fields)) {
    const field = find(schema, ref);
    if (!field) throw new BaseError(`配置 ${fieldKeys[name]} 不对：表里没有字段「${ref}」。`);
    if (!types[name].read.includes(field.type)) throw new BaseError(`配置 ${fieldKeys[name]} 不对：字段「${ref}」的类型是 ${field.type}，这里需要${types[name].label}类型。`);
    mapped[name] = field;
  }
  const { open, done, cancelled } = config.status;
  for (const [name, groups] of [['status', { open_values: open, done_values: done, cancelled_values: cancelled }], ['priority', { priorities: config.priorities }]]) {
    const known = mapped[name]?.type === 'select' ? optionNames(mapped[name]) : undefined;
    if (known) for (const [key, values] of Object.entries(groups)) {
      const missing = values.find(value => !known.includes(value));
      if (missing) throw new BaseError(`配置 ${key} 不对：字段「${mapped[name].name}」没有选项「${missing}」。`);
    }
  }
  return mapped;
}

/** 这次返回里某个字段的列名。改名会马上改变返回的列名，字段 ID 不变，所以以返回的列信息为准；没有返回这一列时是 undefined。 */
const columnName = (columns, id) => { const found = Object.entries(columns).find(([, column]) => column?.field_id === id); return found && (found[1].name ?? found[0]); };
/** 把一页记录的列名换回读字段列表时的名字，读取途中改名也不会把有内容的列当成空的。 */
const aligned = ({ rows, columns }, schema) => {
  const renamed = schema.flatMap(({ id, name }) => { const now = columnName(columns, id); return now && now !== name ? [[name, now]] : []; });
  return renamed.length ? rows.map(row => ({ ...row, ...Object.fromEntries(renamed.map(([name, now]) => [name, row[now]])) })) : rows;
};
/** 只取配置过的字段，按字段 ID 投影，改名不影响。 */
const projection = mapped => [...new Set(Object.values(mapped).map(field => field.id))];
/** 每次修改都会变的内容摘要，只看配置过的字段。人员编号按读取身份给出，所以核对时也要用同一种身份读。 */
const versionOf = (row, mapped) => createHash('sha256').update(JSON.stringify(Object.entries(mapped).sort(([a], [b]) => a < b ? -1 : 1).map(([name, field]) => {
  const value = row[field.name] ?? null;
  return [name, ['owner', 'requester'].includes(name) && Array.isArray(value) ? value.map(person => person?.id) : value];
}))).digest('hex').slice(0, 24);

function statusOf(value, config) {
  const values = words(value);
  // 新加的记录常常还没选状态，按未完成处理。
  if (!values.length) return 'open';
  const kinds = values.map(item => {
    const kind = ['open', 'done', 'cancelled'].find(name => config.status[name].includes(item));
    if (!kind) throw new BaseError(`状态「${item.slice(0, 40)}」没有写进配置。请把它加到 open_values、done_values 或 cancelled_values。`);
    return kind;
  });
  return kinds.includes('open') ? 'open' : kinds.includes('done') ? 'done' : 'cancelled';
}

/** 一行记录换成宿主认识的待办；整行都空的返回 undefined。不知道的字段不给。 */
function toItem(row, mapped, config, people) {
  const cell = name => mapped[name] ? row[mapped[name].name] : undefined;
  const empty = value => value === null || value === undefined || value === '' || Array.isArray(value) && !value.length;
  if (['title', 'owner', 'due', 'description'].every(name => empty(cell(name)))) return undefined;
  const [priority] = words(cell('priority')), [person] = Array.isArray(cell('owner')) ? cell('owner') : [], id = row.record_id;
  const status = statusOf(cell('status'), config), listed = config.priorities.includes(priority);
  if (priority && !listed && status === 'open') throw new BaseError(`优先级「${priority.slice(0, 40)}」没有写进配置 priorities。`);
  const url = webUrl.exec(words(cell('url')).join(' '))?.[0] ?? (config.tableUrl ? `${config.tableUrl}?table=${config.todo.table}&record=${id}` : undefined);
  const openId = person?.id && people.get(person.id);
  const signalKeys = [...new Set(words(cell('signalKeys')).flatMap(value => mapped.signalKeys.type === 'select' ? [value] : value.split(/[\r\n]+/)).map(keyOf).filter(Boolean))].slice(0, 100);
  return Object.fromEntries(Object.entries({
    id, title: words(cell('title')).join('、').slice(0, 500) || '（没有标题）', status, url,
    owner: person?.id ? { id: person.id, ...(person.name ? { name: person.name } : {}), ...(openId ? { openId } : {}) } : undefined,
    dueDate: cell('due')?.slice(0, 10), priority: listed ? priority : undefined, updatedAt: cell('updated') ?? undefined, closedAt: status === 'open' ? undefined : cell('closed') ?? undefined,
    version: versionOf(row, mapped), signalKeys: signalKeys.length ? signalKeys : undefined
  }).filter(([, value]) => value !== undefined && value !== ''));
}

/** 读到没有下一页为止。翻页期间有人增删时可能重复，按记录 ID 去重。 */
async function readAll(lark, connection, target, schema, options, maximum) {
  const rows = new Map();
  for (let offset = 0; ;) {
    const page = await lark.page(connection, target, { ...options, offset, limit: pageLimit });
    for (const row of aligned(page, schema)) rows.set(row.record_id, row);
    if (page.next === undefined) return { rows: [...rows.values()], complete: true };
    offset = page.next;
    if (offset >= maximum) return { rows: [...rows.values()], complete: false };
  }
}

const reader = config => connectionFor(config, config.readAs);
const ownerIds = (rows, mapped) => mapped.owner ? rows.flatMap(row => (row[mapped.owner.name] ?? []).slice(0, 1).map(person => person?.id)) : [];

export async function listTodos(lark, config, closedSince) {
  const connection = reader(config), mapped = mapFields(config, await lark.fields(connection, config.todo));
  const { rows, complete } = await readAll(lark, connection, config.todo, Object.values(mapped), { fields: projection(mapped) }, maxTodoRows);
  // 关闭时间不知道就看更新时间；都没有时留着，由宿主判断。对应过信号的一直留着，再出现时才认得出立过项。
  const recent = rows.filter(row => {
    if (statusOf(row[mapped.status.name], config) === 'open' || mapped.signalKeys && words(row[mapped.signalKeys.name]).length) return true;
    const at = (mapped.closed && row[mapped.closed.name]) ?? (mapped.updated && row[mapped.updated.name]);
    return !at || isPast(at, closedSince);
  });
  const people = await lark.translate(connection, config.connections.bot, ownerIds(recent, mapped));
  // 超出条数时先留进行中的。
  const items = recent.flatMap(row => toItem(row, mapped, config, people) ?? []).sort((a, b) => Number(a.status !== 'open') - Number(b.status !== 'open'));
  return { items: items.slice(0, maxItems), complete: complete && items.length <= maxItems, ...(mapped.priority ? { priorities: config.priorities } : {}) };
}

/** 读一条；不存在时返回 undefined。 */
async function readRow(lark, connection, target, fields, record) {
  const page = await lark.page(connection, target, { fields: [...new Set(fields.map(field => field.id))], record });
  return aligned(page, fields).find(row => row.record_id === record);
}
export async function getTodo(lark, config, id) {
  const connection = reader(config), mapped = mapFields(config, await lark.fields(connection, config.todo));
  const row = await readRow(lark, connection, config.todo, Object.values(mapped), id);
  return row && toItem(row, mapped, config, await lark.translate(connection, config.connections.bot, ownerIds([row], mapped)));
}

/** 按分组字段统计 since 以来的次数。没有读全时抛错：少算的次数看起来像「没有反复出现」。 */
export async function countSignals(lark, config, since) {
  const { signals } = config;
  if (!signals) return [];
  const connection = reader(config), schema = await lark.fields(connection, signals);
  const field = (key, ref, allowed, label) => {
    const found = find(schema, ref);
    if (!found) throw new BaseError(`配置 ${key} 不对：信号表里没有字段「${ref}」。`);
    if (!allowed.includes(found.type)) throw new BaseError(`配置 ${key} 不对：字段「${ref}」的类型是 ${found.type}，这里需要${label}类型。`);
    return found;
  };
  const group = field('signal_group_field', signals.group, textLike, '文本或单选'), time = field('signal_time_field', signals.time, times, '日期或创建时间');
  const title = signals.title && field('signal_title_field', signals.title, textLike, '文本');
  // 筛选按表格自己的时区算日期，多取一天，准确的边界在下面判断。
  const sinceMs = Date.parse(since);
  const from = new Date(sinceMs - 86_400_000).toISOString().slice(0, 10);
  const { rows, complete } = await readAll(lark, connection, signals, schema, { fields: [...new Set([group.id, time.id, ...(title ? [title.id] : [])])], filter: { logic: 'and', conditions: [[time.name, '>', `ExactDate(${from})`]] } }, maxSignalRows);
  if (!complete) throw new BaseError(`信号表近期的记录超过 ${maxSignalRows} 条，没有统计。请换一张记录更少的表。`);
  const groups = new Map();
  for (const row of rows) {
    const at = row[time.name];
    if (!at) continue;
    const atMs = Date.parse(at);
    if (Number.isNaN(atMs) || atMs < sinceMs) continue;
    for (const key of words(row[group.name]).map(keyOf)) {
      const entry = groups.get(key) ?? { key, title: key, count: 0, dates: new Set(), lastAt: at, lastAtMs: atMs };
      entry.count++; entry.dates.add(at.slice(0, 10));
      if (atMs >= entry.lastAtMs) { entry.lastAtMs = atMs; entry.lastAt = at; entry.title = (title && words(row[title.name]).join('、').slice(0, 500)) || key; }
      groups.set(key, entry);
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count).slice(0, maxSignals).map(({ dates, lastAtMs, ...entry }) => ({ ...entry, days: dates.size }));
}

/** 只写表里已有的选项：写不存在的选项会给字段新增选项，等于改了表结构。 */
function choice(field, values) {
  const known = optionNames(field);
  if (field.type !== 'select') return values.join('，');
  const missing = known && values.find(value => !known.includes(value));
  if (missing) throw new BaseError(`字段「${field.name}」没有选项「${missing.slice(0, 40)}」，没有写入。需要新选项时请先在表格里添加。`);
  if (!known && !field.dynamic_options_source) throw new BaseError(`无法核对字段「${field.name}」有哪些选项，没有写入。`);
  if (values.length > 1 && !field.multiple) throw new BaseError(`字段「${field.name}」只能选一个选项，没有写入。`);
  return values;
}

/** 有字段被飞书忽略时说明没有写全；宿主把修改的这种情况当成结果未知，请人核对。 */
const ignoredNames = data => (Array.isArray(data?.record?.ignored_fields) ? data.record.ignored_fields : Array.isArray(data?.ignored_fields) ? data.ignored_fields : []).map(field => field?.name ?? field?.id).filter(Boolean);
function written(data, record) {
  const id = data?.record?.record_id ?? data?.record?.record_id_list?.[0] ?? record, ignored = ignoredNames(data);
  if (record && ignored.length) throw new BaseError(`记录已修改，但这些字段没有写进去：${ignored.join('、')}。请到表格里核对。`, 'unknown');
  if (typeof id !== 'string') throw new BaseError('写入可能已经成功，但没有拿到记录编号。请先到表格里核对，不要直接重试。', 'unknown');
  return { id, warnings: ignored.length ? [`这些字段没有写进去：${ignored.join('、')}`] : [] };
}

/** 巡检卡片上点的一次新增或修改。writer 是这次写入用的登录。 */
export async function applyChange(lark, config, writer, change, now = new Date()) {
  const mapped = mapFields(config, await lark.fields(writer, config.todo));
  if (!mapped.description) throw new BaseError('配置 description_field 没有填写，操作说明和提出人没有地方记录，没有写入。');
  const body = {}, lines = [], warnings = [];
  const writable = name => {
    const field = mapped[name];
    if (field && !types[name].write.includes(field.type)) throw new BaseError(`字段「${field.name}」是 ${field.type} 类型，不能写入。请检查配置 ${fieldKeys[name]}。`);
    return field;
  };
  const put = (name, value) => { body[writable(name).id] = value; };
  const lost = (name, label, value) => { lines.push(`${label}：${value}（${mapped[name] ? '没能对应到表格里的人员' : '表格没有配置这个字段'}，未填写字段）`); warnings.push(`${label}没有写进字段，已写进说明`); };

  const people = [change.owner, change.requestedBy].map(person => person?.openId).filter(Boolean);
  const translated = await lark.translate(config.connections.bot, writer, mapped.owner || mapped.requester ? people : []);
  const setPerson = (name, label, person) => {
    const id = mapped[name] && person.openId && translated.get(person.openId);
    if (id) return put(name, [{ id }]);
    // 认领就是要填上负责人，填不上时不新增也不修改。
    if (name === 'owner' && change.ownerRequired) throw new BaseError(mapped.owner ? `在表格里没能对应到「${plain(person.name ?? '未知')}」，负责人填不上，没有写入。请直接到表格里填写负责人。` : '配置 owner_field 没有填写，负责人没有地方记录，没有写入。');
    lost(name, label, plain(person.name ?? '未知'));
  };
  if (change.owner) setPerson('owner', '负责人', change.owner);
  if (change.kind === 'create' && mapped.requester) setPerson('requester', '提出人', change.requestedBy);
  if (change.dueDate) { if (mapped.due) put('due', `${change.dueDate} 00:00:00`); else lost('due', '预计完成日', change.dueDate); }
  if (change.priority) { if (mapped.priority) put('priority', choice(mapped.priority, [change.priority])); else lost('priority', '优先级', change.priority); }

  const status = change.kind === 'create' ? 'open' : change.status;
  const stamp = now.getTime();
  if (status) {
    const [value] = config.status[status];
    if (!value) throw new BaseError('配置 cancelled_values 没有填写，不能标记「不做了」，没有写入。');
    put('status', choice(mapped.status, [value]));
    if (mapped.closed && change.kind === 'update') put('closed', status === 'open' ? null : stamp);
  }
  // 「最后更新时间」类型由飞书自己维护；用普通日期字段记录时要一起更新。
  if (mapped.updated?.type === 'datetime') put('updated', stamp);

  if (change.kind === 'create') {
    put('title', plain(change.title));
    if (change.signalKey) put('signalKeys', choice(mapped.signalKeys, [change.signalKey]));
    const text = [plain(change.description), ...lines].filter(Boolean).join('\n');
    if (text) put('description', text);
    const { id, warnings: more } = written(await lark.upsert(writer, config.todo, undefined, body));
    return { id, ...(config.tableUrl ? { url: `${config.tableUrl}?table=${config.todo.table}&record=${id}` } : {}), warnings: [...warnings, ...more] };
  }
  // 查人员、核对字段都做完之后才核对版本，尽量靠近写入。版本用读取身份算，和发卡时一致。
  const current = await readRow(lark, reader(config), config.todo, Object.values(mapped), change.id);
  if (current && (!change.expectedVersion || versionOf(current, mapped) !== change.expectedVersion)) throw new BaseError('这条记录刚刚被人改过，没有写入。');
  // 说明会整列写回，所以写入前最后一步再读一次、接在最新内容后面。
  // 用写入身份读：里面 @ 人的编号属于写入身份的应用，原样写回才不会错。
  const { id: descriptionId } = mapped.description, page = current && await lark.page(writer, config.todo, { fields: [descriptionId], record: change.id });
  const latest = page?.rows.find(row => row.record_id === change.id);
  if (!latest) throw new BaseError('这条记录已经不在了，没有写入。');
  // 列名以这次返回的为准。拿不准说明列有没有返回时不能当成空的，否则会把原来的内容清掉。
  const column = columnName(page.columns, descriptionId);
  if (!column || !Object.hasOwn(latest, column)) throw new BaseError('没能读到说明字段现在的内容，没有写入。请稍后重试。');
  put('description', [latest[column], plain(change.note), ...lines].filter(Boolean).join('\n'));
  const { id, warnings: more } = written(await lark.upsert(writer, config.todo, change.id, body), change.id);
  return { id, warnings: [...warnings, ...more] };
}

const personTypes = ['user', 'created_by', 'updated_by'];
/** 给 Agent 看的记录：人员编号换成机器人应用下的，换不出来只留名字。 */
async function present(lark, config, connection, schema, rows) {
  const names = schema.filter(field => personTypes.includes(field.type)).map(field => field.name);
  const each = row => names.flatMap(name => Array.isArray(row[name]) ? row[name] : []);
  const people = await lark.translate(connection, config.connections.bot, rows.flatMap(each).map(person => person?.id));
  return rows.map(row => ({ ...row, ...Object.fromEntries(names.filter(name => Array.isArray(row[name])).map(name => [name, row[name].map(person => ({ ...(people.has(person?.id) ? { id: people.get(person.id) } : {}), name: person?.name }))])) }));
}

/** Agent 写的一组字段：字段必须存在且可写，值的类型要对，选项要已经存在，人员编号换成写入身份的。 */
async function prepare(lark, config, writer, schema, data) {
  const body = {}, people = [];
  const entries = Object.entries(data).map(([ref, value]) => {
    const field = find(schema, ref);
    if (!field) throw new BaseError(`表里没有字段「${ref.slice(0, 80)}」，没有写入。`);
    if (Object.hasOwn(body, field.id)) throw new BaseError(`字段「${field.name}」写了两次，没有写入。`);
    body[field.id] = null;
    if (value !== null && field.type === 'user') {
      if (!Array.isArray(value) || value.some(person => !person || typeof person.id !== 'string' || !/^ou_[A-Za-z0-9_-]{1,64}$/.test(person.id))) throw new BaseError(`字段「${field.name}」是人员类型，要写成 [{"id":"ou_..."}]，没有写入。`);
      people.push(...value.map(person => person.id));
    }
    return [field, value];
  });
  const translated = await lark.translate(config.connections.bot, writer, people);
  for (const [field, value] of entries) {
    const wrong = expected => new BaseError(`字段「${field.name}」是 ${field.type} 类型，要写${expected}，没有写入。`);
    const convert = {
      text: () => { if (typeof value !== 'string') throw wrong('文字'); return plain(value); },
      number: () => { if (typeof value !== 'number') throw wrong('数字'); return value; },
      checkbox: () => { if (typeof value !== 'boolean') throw wrong(' true 或 false'); return value; },
      datetime: () => { if (!Number.isSafeInteger(value) && (typeof value !== 'string' || Number.isNaN(Date.parse(value)))) throw wrong('日期，例如 "2026-03-24 10:00"'); return value; },
      select: () => { const values = typeof value === 'string' ? [value] : value; if (!Array.isArray(values) || values.some(item => typeof item !== 'string')) throw wrong('选项名称的数组'); return choice(field, values); },
      user: () => value.map(({ id }) => {
        if (!translated.has(id)) throw new BaseError(`字段「${field.name}」里有人没能对应到表格所用身份下的账号，没有写入。请去掉这个字段，或改用文字说明。`);
        return { id: translated.get(id) };
      })
    }[field.type];
    if (!convert) throw new BaseError(`字段「${field.name}」是 ${field.type} 类型，不支持在这里写入。`);
    if (value !== null) body[field.id] = convert();
  }
  return body;
}

/** 执行 Agent 或巡检的一条命令。request 已经由 command.mjs 核对过格式。 */
export async function execute(lark, config, identity, { action, target, ...input }) {
  const connection = connectionFor(config, identity);
  if (action === 'fields') return { fields: (await lark.fields(connection, target)).map(({ id, name, type, multiple, options }) => ({ id, name, type, ...(multiple === undefined ? {} : { multiple }), ...(Array.isArray(options) ? { options: options.map(option => option?.name) } : {}) })) };
  if (action === 'list' || action === 'get') {
    const schema = await lark.fields(connection, target);
    const fields = (input.fields ?? []).map(ref => { const field = find(schema, ref); if (!field) throw new BaseError(`表里没有字段「${ref.slice(0, 80)}」。`); return field.id; });
    const { rows, next } = await lark.page(connection, target, { fields, filter: input.filter, sort: input.sort, offset: input.offset, limit: input.limit, record: input.record });
    const records = await present(lark, config, connection, schema, rows);
    if (action === 'get') { if (!records.length) throw new BaseError('没有这条记录。'); return { record: records[0] }; }
    return { records, has_more: next !== undefined, ...(next === undefined ? {} : { next_offset: next }) };
  }
  if (action === 'check') return check(lark, config, identity);
  if (action === 'followup') return applyChange(lark, config, connection, input.change);
  if (action === 'create') return written(await lark.upsert(connection, target, undefined, await prepare(lark, config, connection, await lark.fields(connection, target), input.data)));
  if (action === 'update') {
    const schema = await lark.fields(connection, target);
    if (!await readRow(lark, connection, target, [schema[0]], input.record)) throw new BaseError('这条记录已经不在了，没有写入。');
    return written(await lark.upsert(connection, target, input.record, await prepare(lark, config, connection, schema, input.data)), input.record);
  }
  if (action === 'delete') { await lark.remove(connection, target, input.record); return { deleted: input.record }; }
  await lark.schema(connection, target, action.slice('field-'.length), input.field, input.data);
  return { done: true };
}

/**
 * 只读检查：版本、登录、字段对应、待办和信号能不能读出来。每一步单独报告。
 * 只用这次获准的身份读取；巡检用另一种身份读时，由管理员在本机换成那种身份再检查。
 */
async function check(lark, settings, identity) {
  // 只留下获准的那个登录，后面的读取和人员换算就不可能用到另一个。
  const connection = settings.connections[identity], config = { ...settings, readAs: identity, connections: { [identity]: connection } };
  const steps = [], step = async (name, work) => { try { steps.push({ name, ok: true, ...await work() }); } catch (error) { steps.push({ name, ok: false, message: error instanceof BaseError ? error.userMessage : '检查时出现意外错误。' }); } };
  await step('lark-cli 版本', async () => ({ version: await lark.version(connection) }));
  if (identity === 'owner') await step('机器主人的登录', async () => { if (!await lark.loggedIn(connection)) throw new BaseError('登录已失效，或 owner_config_dir、owner_profile 指向的位置没有登录。'); return {}; });
  await step('机器人应用', async () => {
    if (!settings.connections.bot) throw new BaseError('没有填写 bot_config_dir 或 bot_profile，人员字段不能换算。');
    return identity === 'bot' ? { appId: await lark.appId(connection) } : {};
  });
  await step('待办表', async () => {
    const { items, complete } = await listTodos(lark, config, new Date(Date.now() - 90 * 86_400_000).toISOString());
    const owned = items.filter(item => item.owner);
    return { complete, open: items.filter(item => item.status === 'open').length, recentlyClosed: items.filter(item => item.status !== 'open').length, withOwner: owned.length,
      ...(identity === 'bot' ? { ownerMatched: owned.filter(item => item.owner.openId).length } : { note: '这次用机器主人的身份检查，没有核对负责人能不能对应到飞书账号。要核对时，请用机器人应用的身份再检查一次。' }) };
  });
  if (config.signals) await step('信号表', async () => ({ signals: (await countSignals(lark, config, new Date(Date.now() - 14 * 86_400_000).toISOString())).length }));
  return { ok: steps.every(item => item.ok), identity, followupReadsAs: settings.readAs, steps };
}
