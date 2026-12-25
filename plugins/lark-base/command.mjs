import { fileURLToPath } from 'node:url';
import { recordPattern, resourceOf } from './config.mjs';

const cli = fileURLToPath(new URL('./base-cli.mjs', import.meta.url));
/** 只读检查；配置有问题时它会指出是哪一项。 */
export const checkCommand = { operation: 'read', resources: ['config'], command: [process.execPath, cli, 'check', '{}'] };
export const help = `用法（都要通过 credential run lark-base/base --hosted -- 执行）：
  base check                                  用读取记录的身份，检查登录、字段对应和读取是否正常
  base fields [--table <表>]                  字段名、类型和选项
  base list [--field <字段>]... [--filter <JSON>] [--sort <JSON>] [--limit 1-200] [--offset <数字>] [--table <表>]
  base get --record <rec...> [--field <字段>]... [--table <表>]
  base create --data <JSON>                   新增一条记录
  base update --record <rec...> --data <JSON> 只修改写出来的字段
  base delete --record <rec...>               默认不开放
  base field-create --data <JSON>             默认不开放
  base field-update --field <字段> --data <JSON>   默认不开放
  base field-delete --field <字段>            默认不开放
<表> 写成 <base token>/<table id>，不写就是配置里的待办表；只能用管理员配置过的表，信号表只能读取。
--filter 例：{"logic":"and","conditions":[["状态","intersects",["进行中"]]]}；logic 也可以是 "or"。过滤在表格服务端做，按关键词找或查重不用翻全表。
  条件写法：文本包含 ["标题","intersects","超时"]，为空 ["状态","empty"]，早于某天 ["截止日期","<","ExactDate(2026-03-24 00:00:00)"]。
--sort 例：[{"field":"截止日期","desc":true}]。
--data 是「字段名: 值」：文本写字符串，单选和多选写 ["选项"]，日期写 "2026-03-24 10:00"，人员写 [{"id":"ou_..."}]（本机器人看到的 open_id），清空写 null。
结果未知时退出码是 124，先到表格里核对，不要直接重试。`;

/** 每个命令需要（!）和可选的参数。 */
const commands = {
  help: { operation: 'read', options: {} },
  // 检查会读信号表，和待办表一起申报。
  check: { operation: 'read', options: {}, signals: true },
  fields: { operation: 'read', options: { table: 'table' } },
  list: { operation: 'read', options: { table: 'table', field: 'names', filter: 'filter', sort: 'sort', limit: 'limit', offset: 'offset' } },
  get: { operation: 'read', options: { table: 'table', record: 'record!', field: 'names' } },
  create: { operation: 'create', options: { table: 'table', data: 'object!' } },
  update: { operation: 'update', options: { table: 'table', record: 'record!', data: 'object!' } },
  delete: { operation: 'delete', options: { table: 'table', record: 'record!' } },
  'field-create': { operation: 'schema', options: { table: 'table', data: 'object!' } },
  'field-update': { operation: 'schema', options: { table: 'table', field: 'name!', data: 'object!' } },
  'field-delete': { operation: 'schema', options: { table: 'table', field: 'name!' } },
  followup: { options: { change: 'change!' } }
};
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const json = text => { try { return JSON.parse(text); } catch { return undefined; } };
const integer = (text, min, max) => /^\d{1,9}$/.test(text) && Number(text) >= min && Number(text) <= max ? Number(text) : undefined;
const name = text => text.trim() && text.length <= 200 && !/[\r\n\0]/.test(text) ? text : undefined;
const isDay = text => /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(Date.parse(`${text}T00:00:00Z`)) && new Date(`${text}T00:00:00Z`).toISOString().startsWith(text);

/** 宿主给出的一次待办改动；多出来的键一律不接受。 */
function change(text) {
  const value = json(text);
  if (!isObject(value)) return undefined;
  const string = (max, min = 1) => item => typeof item === 'string' && item.length >= min && item.length <= max;
  const person = item => isObject(item) && string(256)(item.id) && Object.keys(item).every(key => ['id', 'name', 'openId'].includes(key) && string(256, 0)(item[key]));
  const shared = { kind: () => true, requestedBy: person }, optional = { ownerRequired: item => item === true, owner: person, dueDate: item => string(10)(item) && isDay(item), priority: string(64) };
  const shapes = {
    create: [{ ...shared, title: string(2000), description: string(100_000, 0) }, { ...optional, dedupeKey: string(256), signalKey: string(256) }],
    update: [{ ...shared, id: item => string(64)(item) && recordPattern.test(item), note: string(100_000), expectedVersion: string(256) }, { ...optional, status: item => ['open', 'done', 'cancelled'].includes(item) }]
  };
  if (!Object.hasOwn(shapes, value.kind)) return undefined;
  const [required, extra] = shapes[value.kind];
  if (Object.keys(required).some(key => !Object.hasOwn(value, key))) return undefined;
  return Object.entries(value).every(([key, item]) => (Object.hasOwn(required, key) ? required : Object.hasOwn(extra, key) ? extra : {})[key]?.(item)) ? value : undefined;
}
const parsers = {
  record: text => recordPattern.test(text) ? text : undefined,
  name,
  limit: text => integer(text, 1, 200),
  offset: text => integer(text, 0, 1_000_000),
  object: text => { const value = json(text); return isObject(value) && Object.keys(value).length && !Object.hasOwn(value, '__proto__') ? value : undefined; },
  // 人员编号要换算，筛选条件里没法可靠地换；先读出来再筛。
  filter: text => { const value = json(text); return isObject(value) && !/\b(?:ou|on)_/.test(text) ? value : undefined; },
  sort: text => { const value = json(text); return Array.isArray(value) ? value : undefined; },
  change
};

/**
 * 把 `base <命令> --参数 值` 解析成操作类别、数据表和重新拼出的命令。
 * 不认识或重复的参数、多余的词、网址、没有配置的表都返回 undefined，由宿主拒绝。
 */
export function resolveBaseCommand(args, config) {
  const [program, action, ...rest] = args;
  if (program !== 'base' || !Object.hasOwn(commands, action)) return undefined;
  const { operation, options, signals } = commands[action], values = {};
  for (let index = 0; index < rest.length; index++) {
    const match = /^--([a-z]+)(?:=([\s\S]*))?$/.exec(rest[index]);
    if (!match || !Object.hasOwn(options, match[1])) return undefined;
    const [, key] = match, text = match[2] ?? rest[++index];
    // 分开写的值以 - 开头时有歧义，要写成 --参数=值。
    if (text === undefined || match[2] === undefined && text.startsWith('-')) return undefined;
    if (options[key] === 'names') { const field = name(text); if (!field || (values[key] ??= []).length >= 50) return undefined; values[key].push(field); continue; }
    if (Object.hasOwn(values, key)) return undefined;
    values[key] = key === 'table' ? text : parsers[options[key].replace('!', '')](text);
    if (values[key] === undefined) return undefined;
  }
  if (Object.entries(options).some(([key, kind]) => kind.endsWith('!') && !Object.hasOwn(values, key))) return undefined;
  const kind = operation ?? values.change.kind;
  const tables = [config.todo, ...(config.signals && kind === 'read' ? [config.signals] : [])];
  const target = values.table === undefined ? config.todo : tables.find(item => resourceOf(item) === values.table);
  if (!target) return undefined;
  const { table: _table, field, ...input } = values;
  const request = { target: { base: target.base, table: target.table }, ...input, ...(field === undefined ? {} : Array.isArray(field) ? { fields: field } : { field }), ...(action === 'list' ? { limit: values.limit ?? 100, offset: values.offset ?? 0 } : {}) };
  // 由核对过的内容重新拼出，不转发原来的参数。
  return { operation: kind, resources: [...new Set([target, ...(signals && config.signals ? [config.signals] : [])].map(resourceOf))], command: [process.execPath, cli, action, JSON.stringify(request)] };
}
