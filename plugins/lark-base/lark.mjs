import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BaseError } from './config.mjs';

/** 记录读取从这个版本起默认输出 NDJSON，字段类型随清单一起返回。 */
const minimum = [1, 0, 98];
const inherited = ['PATH', 'HOME', 'USER', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ'];
const retryDelays = [500, 1500, 3500];
const outputLimit = 16 * 1024 * 1024;
const openId = /^ou_[A-Za-z0-9_-]{1,64}$/;

/** lark-cli 的失败。definite：请求确定没有生效，或被飞书明确拒绝。 */
class LarkError extends BaseError {
  constructor(message, { type, subtype, code, definite, retryable }) { super(message); Object.assign(this, { type, subtype, code, definite, retryable }); }
}

/** 按 lark-cli 的错误分类说明原因。只用固定文字和错误码：原始信息里可能有记录内容。 */
function classify({ type, subtype, code, retryable }) {
  const login = type === 'authentication' || type === 'config';
  const reason = subtype === 'rate_limit' ? '飞书限流，请稍后再试'
    : login ? 'lark-cli 的登录不可用，请在机器上重新登录'
      : ['missing_scope', 'app_scope_not_applied', 'token_scope_insufficient'].includes(subtype) ? '这个身份缺少需要的飞书权限'
        : type === 'authorization' ? '这个身份没有权限访问这张表'
          : subtype === 'not_found' ? '表格、字段或记录不存在'
            : subtype === 'conflict' ? '表格正在被其他人修改，请稍后再试'
              : type === 'network' ? '没有收到飞书的完整答复' : type === 'validation' ? 'lark-cli 不接受这次请求的参数' : '飞书没有接受这次请求';
  // 1255xxx 是飞书侧内部错误和超时，写入可能已经生效。
  const answered = type === 'api' && Number.isInteger(code) && code !== 0 && subtype !== 'server_error' && !(code >= 1255000 && code < 1256000);
  return new LarkError(`${reason}${code ? `（错误码 ${code}）` : ''}。`, { type, subtype, code,
    definite: answered || login || ['validation', 'authorization', 'confirmation'].includes(type) || type === 'network' && subtype === 'dns' || type === 'policy' && subtype !== 'content_safety',
    retryable: Boolean(retryable) || type === 'network' || ['rate_limit', 'server_error', 'conflict'].includes(subtype) });
}

/**
 * 一次操作里对 lark-cli 的全部调用：固定的临时目录、总时限和干净环境。
 * group 为 true 时每次调用单独成组，超时能连同它启动的程序一起结束；由宿主执行的命令不分组，宿主会结束整组。
 */
export async function withLark({ signal, deadlineMs, group = false, writeTimeoutMs = 30_000 }, work) {
  const cwd = await mkdtemp(join(tmpdir(), 'lark-base-')), until = Date.now() + deadlineMs, versions = new Map(), apps = new Map();
  let serial = 0;
  const remaining = () => until - Date.now();

  const run = ({ cli, dir, profile }, args, timeoutMs) => new Promise((resolve, reject) => {
    if (signal?.aborted || timeoutMs <= 0) return reject(new LarkError('没有在限定时间内完成。', { type: 'timeout', definite: true }));
    const env = Object.fromEntries(inherited.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
    Object.assign(env, { LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' }, dir ? { LARKSUITE_CLI_CONFIG_DIR: dir } : {});
    const child = spawn(cli, [...args, ...(profile ? [`--profile=${profile}`] : [])], { cwd, env, detached: group, stdio: ['ignore', 'pipe', 'pipe'] });
    let stopped = false, size = 0;
    const stop = () => { stopped = true; try { if (group) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { /* 已经退出 */ } settle(); };
    const timer = setTimeout(stop, timeoutMs), chunks = { stdout: [], stderr: [] };
    for (const name of ['stdout', 'stderr']) child[name].on('data', chunk => { size += chunk.length; if (size > outputLimit) stop(); else chunks[name].push(chunk); });
    const settle = code => {
      clearTimeout(timer); signal?.removeEventListener('abort', stop);
      resolve({ code: stopped ? undefined : code, stdout: Buffer.concat(chunks.stdout).toString('utf8'), stderr: Buffer.concat(chunks.stderr).toString('utf8') });
    };
    signal?.addEventListener('abort', stop, { once: true });
    child.once('error', error => {
      clearTimeout(timer); signal?.removeEventListener('abort', stop);
      reject(new LarkError(error.code === 'ENOENT' ? '找不到 lark-cli，请安装 @larksuite/cli，或在配置 cli_path 里写它的绝对路径。' : 'lark-cli 没能启动，请检查配置 cli_path。', { type: 'spawn', definite: true }));
    });
    child.once('close', code => settle(code ?? undefined));
  });

  /** 版本只认测过的主版本；更早的版本输出格式不同。 */
  const checkVersion = connection => {
    if (!versions.has(connection.cli)) versions.set(connection.cli, (async () => {
      const { stdout } = await run({ cli: connection.cli }, ['--version'], Math.min(remaining(), 15_000));
      const found = /\bversion v?(\d+)\.(\d+)\.(\d+)/.exec(stdout)?.slice(1).map(Number);
      const older = found && (found[1] - minimum[1] || found[2] - minimum[2]) < 0;
      if (!found || found[0] !== minimum[0] || older) throw new LarkError(`lark-cli 的版本不受支持，需要 ${minimum.join('.')} 或更新的 ${minimum[0]}.x 版本。`, { type: 'version', definite: true });
      return found.join('.');
    })());
    return versions.get(connection.cli);
  };

  const parse = text => { try { const value = JSON.parse(text); return value && typeof value === 'object' ? value : undefined; } catch { return undefined; } };
  /** 失败时 stderr 里是错误信封，前面可能有别的提示行。 */
  const envelope = text => { for (let at = text.indexOf('{'); at !== -1; at = text.indexOf('\n{', at)) { if (text[at] === '\n') at++; const value = parse(text.slice(at)); if (value) return value; } return undefined; };
  const once = async (connection, args, timeoutMs) => {
    const { code, stdout, stderr } = await run(connection, args, Math.min(remaining(), timeoutMs));
    const output = code === 0 ? parse(stdout) : envelope(stderr) ?? envelope(stdout);
    if (code === 0 && output && output.ok !== false) return output;
    if (output?.ok === false && output.error && typeof output.error === 'object') throw classify(output.error);
    throw new LarkError(code === undefined ? 'lark-cli 没有在限定时间内完成。' : 'lark-cli 的输出格式不认识，可能是版本不兼容。', { type: code === undefined ? 'timeout' : 'output', definite: false });
  };

  /** 读取：限流和网络错误退避重试。 */
  const read = async (connection, args) => {
    await checkVersion(connection);
    for (let attempt = 0; ; attempt++) {
      try { return await once(connection, args, 30_000); }
      catch (error) {
        if (!error.retryable || attempt >= retryDelays.length || remaining() <= retryDelays[attempt]) throw error;
        await sleep(retryDelays[attempt], undefined, { signal });
      }
    }
  };
  const table = ({ base, table: id }) => [`--base-token=${base}`, `--table-id=${id}`];

  const lark = {
    remaining,
    version: checkVersion,
    async fields(connection, target) {
      const { data } = await read(connection, ['base', '+field-list', ...table(target), `--as=${connection.as}`, '--format=json']);
      if (!Array.isArray(data?.fields) || data.fields.some(field => typeof field?.id !== 'string' || typeof field.name !== 'string' || typeof field.type !== 'string')) throw new LarkError('lark-cli 返回的字段列表格式不认识，可能是版本不兼容。', { type: 'output', definite: true });
      return data.fields;
    },
    /** 读一页记录。返回 { rows, columns, next }；还有下一页时 next 是它的起点。 */
    async page(connection, target, { fields = [], filter, sort, offset = 0, limit = 2000, record }) {
      const name = `records-${++serial}`, file = join(cwd, `${name}.ndjson`);
      const manifest = await read(connection, ['base', record ? '+record-get' : '+record-list', ...table(target), `--as=${connection.as}`, ...fields.map(field => `--field-id=${field}`),
        ...(record ? [`--record-id=${record}`] : [`--limit=${limit}`, `--offset=${offset}`]), ...(filter ? [`--filter-json=${JSON.stringify(filter)}`] : []), ...(sort ? [`--sort-json=${JSON.stringify(sort)}`] : []),
        '--format=ndjson', `--output=${name}.ndjson`, '--overwrite']);
      let rows;
      try { rows = (await readFile(file, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line)); } catch { /* 下面统一报格式不对 */ }
      await Promise.all([file, join(cwd, `${name}.manifest.json`)].map(path => rm(path, { force: true })));
      const { records_count: count, has_more: more, next_offset: next, columns } = manifest;
      if (!rows || rows.length !== count || typeof more !== 'boolean' || !columns || typeof columns !== 'object' || rows.some(row => typeof row?.record_id !== 'string')
        || more && !(Number.isInteger(next) && next > offset)) throw new LarkError('lark-cli 返回的记录格式不认识，可能是版本不兼容。', { type: 'output', definite: true });
      return { rows, columns, ...(more ? { next } : {}) };
    },
    /** 写入只执行一次，不重试。结果说不清时抛 unknown。 */
    async write(connection, args, body) {
      await checkVersion(connection);
      if (remaining() < 5_000) throw new BaseError('剩余时间不够，没有写入，请重新执行。');
      const file = `body-${++serial}.json`;
      if (body) await writeFile(join(cwd, file), JSON.stringify(body), { mode: 0o600 });
      try { return (await once(connection, ['base', ...args, ...(body ? [`--json=@${file}`] : []), `--as=${connection.as}`, '--format=json'], writeTimeoutMs)).data ?? {}; }
      catch (error) {
        if (error.definite) throw new BaseError(`没有写入：${error.message}`);
        throw new BaseError(`写入结果未知：${error.message}请先到表格里核对，不要直接重试。`, 'unknown');
      }
    },
    upsert: (connection, target, record, body) => lark.write(connection, ['+record-upsert', ...table(target), ...(record ? [`--record-id=${record}`] : [])], body),
    remove: (connection, target, record) => lark.write(connection, ['+record-delete', ...table(target), `--record-id=${record}`, '--yes']),
    schema: (connection, target, action, field, body) => lark.write(connection, [`+field-${action}`, ...table(target), ...(field ? [`--field-id=${field}`] : []), ...(action === 'create' ? [] : ['--yes'])], body),

    /** 确认机器主人的登录仍有效：true 有效，false 需要重新登录；其他失败抛错。 */
    async loggedIn(connection) {
      try { await read(connection, ['api', 'GET', '/open-apis/authen/v1/user_info', '--as=user', '--format=json']); return true; }
      catch (error) { if (['authentication', 'config'].includes(error.type) || error.subtype === 'user_unauthorized') return false; throw error; }
    },
    appId(connection) {
      const key = JSON.stringify(connection);
      if (!apps.has(key)) apps.set(key, read(connection, ['auth', 'status', '--json']).then(({ appId }) => {
        if (typeof appId !== 'string' || !appId) throw new LarkError('lark-cli 返回的登录状态格式不认识，可能是版本不兼容。', { type: 'output', definite: true });
        return appId;
      }));
      return apps.get(key);
    },
    /** 按 open_id 或 union_id 查人。一个编号无效会让整批失败，所以失败时对半拆开再查。 */
    async users(connection, type, ids) {
      if (!ids.length) return [];
      if (ids.length > 50) return (await Promise.all([lark.users(connection, type, ids.slice(0, 50)), lark.users(connection, type, ids.slice(50))])).flat();
      try {
        const { data } = await read(connection, ['api', 'GET', '/open-apis/contact/v3/users/batch', `--params=${JSON.stringify({ user_id_type: type, user_ids: ids })}`, `--as=${connection.as}`, '--format=json']);
        return Array.isArray(data?.items) ? data.items.filter(user => user && ids.includes(user[type])) : [];
      } catch (error) {
        // 网络和限流问题不能当成「查不到这个人」。
        if (error.type === 'api' && !error.retryable) {
          if (ids.length === 1) return [];
          const middle = Math.ceil(ids.length / 2);
          return (await Promise.all([lark.users(connection, type, ids.slice(0, middle)), lark.users(connection, type, ids.slice(middle))])).flat();
        }
        if (error.type === 'authorization') return [];
        throw error;
      }
    },
    /** 把 from 应用下的 open_id 换成 to 应用下的，中间经过 union_id。换不出来的不在结果里。 */
    async translate(from, to, ids) {
      const wanted = [...new Set(ids)].filter(id => openId.test(id)), result = new Map();
      if (!wanted.length || !from || !to) return result;
      const [source, target] = await Promise.all([lark.appId(from), lark.appId(to)]);
      if (source === target) return new Map(wanted.map(id => [id, id]));
      const known = (await lark.users(from, 'open_id', wanted)).filter(user => typeof user.union_id === 'string' && user.union_id);
      const found = new Map((await lark.users(to, 'union_id', [...new Set(known.map(user => user.union_id))])).map(user => [user.union_id, user.open_id]));
      for (const user of known) { const id = found.get(user.union_id); if (openId.test(id ?? '')) result.set(user.open_id, id); }
      return result;
    }
  };
  try { return await work(lark); }
  finally { await rm(cwd, { recursive: true, force: true }).catch(() => undefined); }
}
