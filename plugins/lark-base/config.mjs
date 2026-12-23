import { isAbsolute } from 'node:path';

/**
 * kind：refused 确定没有写入；unknown 写入结果未知。
 * userMessage 是可以给人看的说明，不含凭据、表格 token 和记录内容。
 */
export class BaseError extends Error {
  constructor(message, kind = 'refused') { super(message); this.userMessage = message; this.kind = kind; }
}
const invalid = (key, message) => new BaseError(`配置 ${key} 不对：${message}`);

export const basePattern = /^[A-Za-z0-9]{8,64}$/;
export const tablePattern = /^tbl[A-Za-z0-9]{4,60}$/;
export const recordPattern = /^rec[A-Za-z0-9]{4,60}$/;

/** 待办字段在配置里的名字。 */
export const fieldKeys = { title: 'title_field', status: 'status_field', owner: 'owner_field', due: 'due_field', priority: 'priority_field', description: 'description_field', updated: 'updated_field', closed: 'closed_field', url: 'url_field', requester: 'requester_field', signalKeys: 'signal_keys_field' };

/** 把绑定配置整理成固定结构；有问题时指出是哪一项。 */
export function parseConfig(raw) {
  const text = key => { const value = raw[key]; return typeof value === 'string' && value.trim() ? value.trim() : undefined; };
  const list = key => {
    const values = (Array.isArray(raw[key]) ? raw[key] : []).map(value => String(value).trim()).filter(Boolean);
    if (new Set(values).size !== values.length) throw invalid(key, '有重复的取值。');
    return values;
  };
  const required = key => { const value = text(key); if (!value) throw invalid(key, '必须填写。'); return value; };
  const matching = (key, pattern, message, value = text(key)) => { if (value !== undefined && !pattern.test(value)) throw invalid(key, message); return value; };
  const absolute = key => { const value = text(key); if (value && !isAbsolute(value)) throw invalid(key, '要写绝对路径。'); return value; };
  const tokenHint = '只填地址里 /base/ 后面那一段字母和数字，不要填整个网址。', tableHint = '要填以 tbl 开头的数据表 ID。';

  const base = matching('base_token', basePattern, tokenHint, required('base_token'));
  const table = matching('table_id', tablePattern, tableHint, required('table_id'));
  required('title_field'); required('status_field');
  const fields = Object.fromEntries(Object.entries(fieldKeys).map(([name, key]) => [name, text(key)]).filter(([, value]) => value));

  const status = { open: list('open_values'), done: list('done_values'), cancelled: list('cancelled_values') };
  for (const [key, values] of [['open_values', status.open], ['done_values', status.done]]) if (!values.length) throw invalid(key, '至少写一个状态取值。');
  const all = [...status.open, ...status.done, ...status.cancelled], twice = all.find((value, index) => all.indexOf(value) !== index);
  if (twice) throw invalid('open_values、done_values、cancelled_values', `「${twice}」出现在两类里，一个取值只能属于一类。`);

  const priorities = list('priorities');
  if (fields.priority && !priorities.length) throw invalid('priorities', '填了 priority_field，就要从高到低写出全部优先级。');
  if (!fields.priority && priorities.length) throw invalid('priority_field', '填了 priorities，就要写明是哪个字段。');

  const signalTable = matching('signal_table_id', tablePattern, tableHint), signalBase = matching('signal_base_token', basePattern, tokenHint) ?? base;
  const group = text('signal_group_field'), time = text('signal_time_field'), title = text('signal_title_field');
  if (!signalTable && (group || time || title || text('signal_base_token'))) throw invalid('signal_table_id', '填了其他 signal_ 开头的配置，就要写明信号在哪张数据表。');
  if (signalTable && !group) throw invalid('signal_group_field', '填了 signal_table_id，就要写明按哪个字段分组计数。');
  if (signalTable && !time) throw invalid('signal_time_field', '填了 signal_table_id，就要写明发生时间在哪个字段。');
  if (signalTable && !fields.signalKeys) throw invalid('signal_keys_field', '填了 signal_table_id，就要写明待办表里哪个字段记录对应的信号，否则同一类信号会重复立项。');

  const tableUrl = text('table_url');
  if (tableUrl && !/^https:\/\/[^\s<>()[\]?#]+$/.test(tableUrl)) throw invalid('table_url', '要写 https 开头的地址，并去掉 ? 和后面的部分。');

  const cli = absolute('cli_path') ?? 'lark-cli', readAs = raw.read_as ?? 'bot';
  const connection = (name, as) => { const dir = absolute(`${name}_config_dir`), profile = text(`${name}_profile`); return { cli, as, ...(dir ? { dir } : {}), ...(profile ? { profile } : {}) }; };
  const bot = connection('bot', 'bot'), owner = connection('owner', 'user');
  if (!['bot', 'owner'].includes(readAs)) throw invalid('read_as', '只能是 bot 或 owner。');
  if (!bot.dir && !bot.profile && readAs === 'bot') throw invalid('bot_config_dir', '用机器人应用读取表格时，要写明它在 lark-cli 里的配置目录，或填 bot_profile。');
  return { todo: { base, table }, ...(signalTable ? { signals: { base: signalBase, table: signalTable, group, time, ...(title ? { title } : {}) } } : {}),
    fields, status, priorities, tableUrl, readAs, connections: { owner, ...(bot.dir || bot.profile ? { bot } : {}) } };
}

/** 取一种身份对应的 lark-cli 登录；没有配置就拒绝，不换另一种。 */
export function connectionFor(config, identity) {
  const connection = config.connections[identity];
  if (!connection) throw invalid('bot_config_dir', '这个操作用机器人应用的身份，但没有写明它在 lark-cli 里的配置目录或 bot_profile。');
  return connection;
}
/** 影响读写哪份数据、用谁的登录读写的配置。链接怎么拼、lark-cli 装在哪里不算。 */
export function targetOf(raw) {
  const { todo, signals, fields: { url: _url, ...fields }, status, priorities, readAs, connections } = parseConfig(raw);
  return JSON.stringify([todo, signals, fields, status, priorities, readAs, ['bot', 'owner'].map(name => [connections[name]?.dir, connections[name]?.profile])]);
}
export const resourceOf = ({ base, table }) => `${base}/${table}`;
