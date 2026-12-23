import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

/**
 * 角色机器人的职责边界：按权限档案判断一次工具调用能不能执行，按类别规则判断它要不要指定的人确认。
 *
 * 由拦截 Hook（secret-guard.mjs）和服务端共用，只做词法判断，不执行、不展开任何东西。
 * 档案默认拒绝：没写明的工具、命令和目录一律不可用，看不懂的命令也拒绝。
 * 这不是沙箱：放行的程序以同一系统用户运行，它自己做什么不在判断范围内（见 docs/zh/lark.md「权限档案」）。
 */

const allow = '';

// ---- 工具归类 ----------------------------------------------------------

const toolKinds = new Map(Object.entries({
  read: ['read', 'notebookread', 'glob', 'grep', 'ls', 'find', 'view_image', 'read_file', 'list_dir', 'list_directory', 'grep_files', 'search_files'],
  edit: ['edit', 'write', 'multiedit', 'notebookedit', 'apply_patch', 'delete', 'write_file', 'edit_file', 'create_file', 'delete_file', 'search_replace'],
  execute: ['bash', 'monitor', 'shell', 'exec_command', 'local_shell', 'shell_command', 'run_terminal_cmd', 'run_shell_command', 'execute_command'],
  network: ['webfetch', 'websearch', 'web_fetch', 'web_search'],
  subagent: ['agent', 'task', 'workflow', 'spawn_agent', 'sendmessage', 'send_message'],
  // 只影响 Agent 自己的待办、提问和已启动命令的输出，不碰文件、命令和外部系统。
  internal: ['todowrite', 'todoread', 'taskcreate', 'taskget', 'tasklist', 'taskupdate', 'taskoutput', 'taskstop', 'bashoutput', 'killshell', 'killbash',
    'askuserquestion', 'enterplanmode', 'exitplanmode', 'update_plan', 'toolsearch', 'structuredoutput', 'request_user_input'],
}).flatMap(([kind, names]) => names.map(name => [name, kind])));

/** 归类一次工具调用；不认识的工具是 named，只能按名单放行。不认识但带命令参数的按执行命令判断。 */
export function toolCategory(event) {
  const name = String(event?.tool_name ?? event?.toolName ?? '');
  const input = event?.tool_input ?? event?.toolInput;
  const known = toolKinds.get(name.toLowerCase());
  if (known) return known;
  // Codex 用它轮询已启动的命令；带内容时等于往运行中的程序输入，按未知工具处理。
  if (name === 'write_stdin' && !input?.chars) return 'internal';
  if (!name.includes('__') && !name.startsWith('MCP:') && input && typeof input === 'object' && (input.command !== undefined || input.cmd !== undefined)) return 'execute';
  return 'named';
}

/** 名单项是完整工具名，或以 `*` 结尾的前缀。 */
export const matchesToolName = (pattern, name) => pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern;

const commandText = event => {
  const input = event?.tool_input ?? event?.toolInput ?? {};
  const value = input.command ?? input.cmd;
  if (typeof value === 'string') return value;
  // 数组形式按参数逐个传给程序；`bash -lc '<命令>'` 是 CLI 自己加的外壳，判断里面那条。
  if (Array.isArray(value) && value.length && value.every(item => typeof item === 'string')) {
    if (value.length === 3 && ['bash', 'sh', 'zsh'].includes(basename(value[0])) && /^-l?c$/.test(value[1])) return value[2];
    return value.map(item => `'${item.replaceAll("'", "'\\''")}'`).join(' ');
  }
  return undefined;
};

// ---- 命令解析 ----------------------------------------------------------

/**
 * 只认能逐字确定含义的命令：普通单词、单双引号、反斜杠转义、行尾反斜杠续行、`&& || ; |` 与换行、写明目标的重定向。
 * 变量、命令替换、子 shell、花括号、heredoc、注释等一律解析失败，由调用方拒绝。
 */
export const parseShellCommand = command => parseCommand(command);
const quotedHeredoc = /<<(-?)[ \t]*(['"])([A-Za-z0-9_.-]+)\2(?=[\s;&|<>]|$)/y;
/** heredocs 为真时跳过分隔符带引号的 heredoc：正文原样作为输入，不参与分词。确定不了正文从哪开始、到哪结束的仍算失败。 */
function parseCommand(command, { heredocs = false } = {}) {
  const fail = reason => ({ error: reason });
  if (typeof command !== 'string' || !command.trim()) return fail('没有命令内容');
  if (/[\0-\x08\x0b-\x1f\x7f]/.test(command)) return fail('含有控制字符');
  const segments = [];
  let words = [], redirects = [], word, redirect, pending = [];
  const start = () => word ??= { text: '', bare: true, glob: false };
  const endWord = () => {
    if (!word) return undefined;
    if (redirect) {
      redirects.push({ ...redirect, target: word }); redirect = undefined;
    } else words.push(word);
    word = undefined;
    return undefined;
  };
  const endSegment = operator => {
    endWord();
    if (redirect) return '重定向没有写明目标';
    if (words.length || redirects.length) segments.push({ words, redirects, operator });
    words = []; redirects = [];
    return undefined;
  };
  for (let index = 0; index < command.length; index++) {
    const char = command[index], next = command[index + 1];
    if (char === ' ' || char === '\t') { endWord(); continue; }
    if (char === '\n') {
      const error = endSegment('\n'); if (error) return fail(error);
      for (const { tabs, delimiter } of pending) {
        for (let line; line !== delimiter;) {
          if (index + 1 >= command.length) return fail('heredoc 没有结束');
          const end = command.indexOf('\n', index + 1), stop = end < 0 ? command.length : end;
          line = command.slice(index + 1, stop); if (tabs) line = line.replace(/^\t+/, '');
          index = stop;
        }
      }
      pending = []; continue;
    }
    if (/\s/.test(char)) return fail('含有特殊空白字符');
    if (char === "'") {
      const end = command.indexOf("'", index + 1);
      if (end < 0) return fail('引号没有闭合');
      if (pending.length && command.slice(index, end).includes('\n')) return fail('heredoc 所在的行没有结束');
      start().text += command.slice(index + 1, end); word.bare = false;
      index = end; continue;
    }
    if (char === '"') {
      start(); word.bare = false;
      let closed = false;
      for (index++; index < command.length; index++) {
        const inner = command[index];
        if (inner === '"') { closed = true; break; }
        if (inner === '$' || inner === '`') return fail('含有变量或命令替换');
        if (inner === '\n' && pending.length) return fail('heredoc 所在的行没有结束');
        if (inner === '\\') {
          const escaped = command[index + 1];
          if (escaped === '\n' && !pending.length) { index++; continue; }
          if (escaped === '"' || escaped === '\\' || escaped === '$' || escaped === '`') { word.text += escaped; index++; continue; }
        }
        word.text += inner;
      }
      if (!closed) return fail('引号没有闭合');
      continue;
    }
    if (char === '\\') {
      if (next === undefined) return fail('反斜杠后面没有内容');
      // 续行：shell 先删掉反斜杠和换行再分词，所以不结束当前单词。
      if (next === '\n') { if (pending.length) return fail('heredoc 所在的行没有结束'); index++; continue; }
      start().text += next; word.bare = false; index++; continue;
    }
    if (char === '$' || char === '`') return fail('含有变量或命令替换');
    if (char === '(' || char === ')') return fail('含有子 shell');
    if (char === '{' || char === '}') return fail('含有花括号');
    if (!word && char === '#') return fail('含有注释');
    if (!word && char === '=') return fail('以等号开头的写法会被 shell 展开');
    if (char === ';' || char === '|' || char === '&') {
      if (char === '&' && next === '>') {
        endWord(); if (redirect) return fail('重定向没有写明目标');
        index++; if (command[index + 1] === '>') index++;
        redirect = { mode: 'write' }; continue;
      }
      let operator = char;
      if (next === char || char === '|' && next === '&') { operator += next; index++; }
      if (operator === ';;') return fail('含有不支持的分隔符');
      const error = endSegment(operator); if (error) return fail(error);
      continue;
    }
    if (char === '<' || char === '>') {
      if (word?.bare && /^\d+$/.test(word.text)) word = undefined; else endWord();
      if (redirect) return fail('重定向没有写明目标');
      if (char === '<') {
        quotedHeredoc.lastIndex = index;
        const heredoc = heredocs && quotedHeredoc.exec(command);
        if (heredoc) { pending.push({ tabs: heredoc[1] === '-', delimiter: heredoc[3] }); index = quotedHeredoc.lastIndex - 1; continue; }
        if (next === '<' || next === '>') return fail('含有 heredoc 或读写重定向');
        if (next === '&') index++;
        redirect = { mode: 'read', duplicate: next === '&' };
      } else {
        if (next === '>' || next === '|' || next === '&') index++;
        redirect = { mode: 'write', duplicate: next === '&' };
      }
      continue;
    }
    if (!word && char === '~') {
      if (next !== undefined && !/[\s/;&|]/.test(next)) return fail('含有其他用户的家目录');
      start().text = process.env.HOME || homedir(); word.bare = false; continue;
    }
    start();
    if (char === '*' || char === '?' || char === '[') word.glob = true;
    word.text += char;
  }
  const error = endSegment('');
  if (error) return fail(error);
  if (pending.length) return fail('heredoc 没有正文');
  if (!segments.length) return fail('没有命令内容');
  return { segments };
}

// ---- 命令名单 ----------------------------------------------------------

const words = text => text.split(/\s+/).filter(Boolean);
/** 会把参数当命令再执行一次的程序，以及能改变后续命令含义的 shell 内建和关键字。 */
const wrappers = new Set(words(`env exec eval source . command builtin sudo doas su xargs parallel nohup setsid nice ionice timeout time stdbuf unbuffer script
  strace ltrace watch flock chroot unshare nsenter setpriv runuser busybox toybox ssh mosh alias unalias function hash enable trap set shopt setopt export declare typeset
  local readonly unset coproc noglob nocorrect - if then else elif fi for while until do done case esac select repeat [[ !`));
const interpreters = new Set(words('sh bash zsh dash ksh fish csh tcsh node nodejs deno bun ruby perl php lua luajit tclsh rscript osascript'));
const isInterpreter = program => interpreters.has(program.toLowerCase()) || /^python[\d.]*$/i.test(program);
/** 自带执行命令或写任意文件的能力，从参数看不出会做什么。 */
const opaque = new Set(words('awk gawk mawk nawk tar unzip zip 7z cpio rsync scp dd wget make-kpkg split csplit vi vim nvim view emacs nano ed ex less more man gdb lldb expect at batch crontab screen tmux install'));

const pathProgram = program => program.includes('/');

/** 确认规则里的命令写法：只要求程序名加子命令；包装类命令也能写，规则是要人确认，不是放行。 */
export function operationPatternError(pattern) {
  const parts = words(String(pattern));
  if (!parts.length) return '命令不能为空';
  if (!parts.every(part => /^[A-Za-z0-9._/@:+,%-]+$/.test(part))) return '只能写程序名和子命令，不能带引号、通配符、变量或重定向';
  if (parts.join(' ') !== String(pattern)) return '程序名和子命令之间只留一个空格';
  if (!isInterpreter(basename(parts[0])) && parts.slice(1).some(part => part.startsWith('-'))) return '子命令不能以 - 开头';
  return undefined;
}

/** 名单项能不能用；不能时返回给管理员看的原因。 */
export function commandPatternError(pattern) {
  const syntax = operationPatternError(pattern);
  if (syntax) return syntax;
  const parts = words(String(pattern));
  const name = basename(parts[0]);
  if (wrappers.has(name)) return `${name} 会再去执行别的命令，不能加入名单`;
  if (opaque.has(name)) return `${name} 能执行其他程序或写任意文件，不能加入名单；请写成固定脚本再把脚本加入名单`;
  if (isInterpreter(name)) {
    const module = /^python/i.test(name) && parts[1] === '-m';
    if (module ? parts.length < 3 : !parts[1] || parts[1].startsWith('-')) return `${name} 后面要写明脚本文件`;
    if (parts.slice(module ? 2 : 1).some(part => part.startsWith('-'))) return '子命令不能以 - 开头';
    return undefined;
  }
  if (name === 'git' && parts.length < 2) return 'git 要写明子命令，例如 git log';
  return undefined;
}

/** 名单里的程序自带的「执行别的程序」「写文件」参数；长参数按唯一前缀缩写也算。 */
const unsafeOptions = {
  git: { long: ['--output', '--output-directory', '--ext-diff', '--textconv', '--open-files-in-pager', '--upload-pack', '--receive-pack', '--exec', '--config', '--config-env', '--exec-path', '--template'], short: /^-(?:[a-zA-Z]*O|[cxo])/ },
  find: { short: /^-(?:exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)$/ },
  fd: { long: ['--exec', '--exec-batch'], short: /^-[a-zA-Z]*[xX]/ },
  fdfind: { long: ['--exec', '--exec-batch'], short: /^-[a-zA-Z]*[xX]/ },
  rg: { long: ['--pre', '--hostname-bin'] },
  sort: { long: ['--output', '--compress-program'], short: /^-[a-zA-Z]*o/ },
  shuf: { long: ['--output'], short: /^-[a-zA-Z]*o/ },
  tree: { short: /^-[a-zA-Z]*o/ },
  iconv: { long: ['--output'], short: /^-[a-zA-Z]*o/ },
  yq: { long: ['--inplace', '--in-place', '--split-exp'], short: /^-[a-zA-Z]*[is]/ },
  curl: { long: ['--output', '--output-dir', '--remote-name', '--remote-name-all', '--config', '--dump-header', '--trace', '--trace-ascii', '--cookie-jar', '--libcurl', '--stderr', '--hsts', '--alt-svc', '--etag-save'], short: /^-[a-zA-Z#]*[oOKDc]/ },
};
const unsafeOption = (program, args) => {
  const rule = unsafeOptions[program];
  if (!rule) return undefined;
  return args.find(arg => {
    if (arg.startsWith('--')) { const name = arg.split('=', 1)[0]; return name.length > 2 && rule.long?.some(option => option.startsWith(name)); }
    return rule.short?.test(arg);
  });
};
const sedScript = /^(?:(?:\d+|\$)?(?:,(?:\d+|\$))?p|s\/(?:[^/\\\n]|\\.)*\/(?:[^/\\\n]|\\.)*\/[gIip\d]*)$/;

const networkPrograms = new Set(words('curl nc ncat netcat telnet ftp sftp http https xh websocat dig nslookup host ping'));
/** 只改写参数指到的文件的程序：每个路径都要在可写目录里。cp 的来源只需要读。 */
const writePrograms = new Set(words('cp mv rm mkdir rmdir touch tee ln chmod truncate unlink'));
const chmodOption = /^-(?:[cfvRhHLP]+|-(?:changes|quiet|silent|verbose|recursive|(?:no-)?preserve-root|(?:no-)?dereference))$/;

/** 照抄另一个文件的权限或时间；touch、truncate 的其他选项也带值，所以只认写在最前面的。 */
const referenceOptions = { chmod: ['--reference'], touch: ['--reference', '-r'], truncate: ['--reference', '-r'] };

const protectedDirectories = new Set(['.git', '.dutydeck', '.claude', '.codex', '.cursor', '.trae', '.pi', '.mcp.json']);

/** 真实路径：逐级找到存在的祖先再拼回剩余部分；末端是悬空链接时返回 undefined。 */
function realTarget(path) {
  const rest = [];
  for (let current = path; ; current = dirname(current)) {
    try { return join(realpathSync(current), ...rest); } catch { /* 往上找存在的祖先 */ }
    try { lstatSync(current); return undefined; } catch { /* 确实不存在 */ }
    if (dirname(current) === current) return undefined;
    rest.unshift(basename(current));
  }
}
const inside = (directory, path) => { const rest = relative(directory, path); return rest === '' || !rest.startsWith('..') && !isAbsolute(rest); };
const expandDirectory = (directory, root) => resolve(root, directory.replace(/^~(?=\/|$)/, process.env.HOME || homedir()));

function writeReason(profile, path, context) {
  if (!profile.tools.edit) return '修改文件不在允许范围内';
  if (typeof path !== 'string' || !path || path.includes('\0')) return '没有写明要改的文件';
  if (!isAbsolute(path) && !context.cwd) return '无法确定要改的文件在哪个目录，请使用绝对路径';
  const target = realTarget(resolve(context.cwd ?? '/', path));
  if (!target) return '无法确定要改的文件的真实位置';
  // 整个工作区里有本轮的策略文件，删掉或移走它等于关掉拦截。
  if (inside(target, realTarget(context.root) ?? context.root)) return '不能改动整个工作区';
  if (target.split(/[\\/]/).some(part => protectedDirectories.has(part.toLowerCase()))) return '这个位置存放仓库或 Agent 的配置，不允许修改';
  const permitted = profile.writableDirs.some(directory => { const real = realTarget(expandDirectory(directory, context.root)); return real && inside(real, target); });
  return permitted ? allow : '要改的文件不在可写目录里';
}

/** 命令词与名单项逐个相同；按路径写的程序和脚本按实际位置比较。返回命中的名单项。 */
function listedCommand(profile, argv, context) {
  const samePath = (word, entry) => (isAbsolute(word) || context.cwd) && resolve(context.cwd ?? '/', word) === expandDirectory(entry, context.root);
  return profile.commands.map(pattern => words(pattern)).filter(entry => argv.length >= entry.length && entry.every((part, index) => {
    const word = argv[index];
    if (index === 0) return pathProgram(part) || pathProgram(word.text) ? pathProgram(part) && samePath(word.text, part) : word.text === part;
    if (index === 1 && isInterpreter(basename(entry[0])) && part !== '-m') return samePath(word.text, part);
    return word.text === part;
  })).sort((a, b) => b.length - a.length)[0];
}

function segmentReason(profile, argv, context) {
  const program = argv[0].text, name = basename(program);
  if (argv[0].glob) return '程序名里有通配符';
  if (argv[0].bare && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(program)) return '命令前面带了环境变量赋值';
  if (program === 'cd') return argv.length === 2 && !argv[1].glob && !argv[1].text.startsWith('-') ? allow : '只能切换到一个写明的目录';
  if (wrappers.has(name)) return `不能通过 ${name} 执行命令`;
  if (opaque.has(name)) return `无法从参数判断 ${name} 会做什么`;
  const entry = listedCommand(profile, argv, context);
  if (!entry) return pathProgram(program) ? '按路径指定的程序不在允许的命令里' : '这条命令不在允许的命令里';
  const args = argv.slice(1);
  // 解释器按路径写时，它自己和它加载的脚本都要看。
  for (const script of [pathProgram(program) ? program : undefined, isInterpreter(name) && args[0]?.text !== '-m' ? args[0]?.text : undefined]) {
    if (script === undefined) continue;
    const target = realTarget(resolve(context.cwd ?? '/', script));
    if (!target) return '无法确定脚本的真实位置';
    if (profile.tools.edit && profile.writableDirs.some(directory => { const real = realTarget(expandDirectory(directory, context.root)); return real && inside(real, target); })) return '脚本在可写目录里，内容可能被改过';
  }
  // 通配符展开出的文件名可能以 - 开头而变成选项。
  if (args.some(word => word.glob && /^[*?[]/.test(word.text))) return '参数以通配符开头，展开后可能变成选项，请写成 ./*';
  const texts = args.map(word => word.text);
  const unsafe = unsafeOption(name, texts);
  if (unsafe) return `${name} 的 ${unsafe.split('=', 1)[0].slice(0, 40)} 会执行其他程序或写文件`;
  if (name === 'sed') {
    const positional = texts.filter(text => !text.startsWith('-'));
    if (texts.some(text => text.startsWith('-') && !['-n', '-E', '-r'].includes(text)) || !sedScript.test(positional[0] ?? '')) return '无法从参数判断 sed 会做什么';
  }
  if (name === 'uniq' && texts.filter(text => !text.startsWith('-')).length > 1) return 'uniq 的第二个文件会被改写';
  if (networkPrograms.has(name) && !profile.tools.network) return '联网不在允许范围内';
  if (writePrograms.has(name)) {
    if (['cp', 'mv', 'ln'].includes(name) && texts.some(text => /^-[a-zA-Z]*[tST]|^--t|^--su/.test(text))) return `请把 ${name} 的目标写在最后`;
    const end = texts.indexOf('--');
    // 参考文件只是读取，从要检查的参数里去掉；其余参数照旧逐个检查。
    const targets = [...args];
    if (referenceOptions[name]) {
      if (!profile.tools.read && texts.slice(0, end < 0 ? undefined : end).some(text => text.startsWith('--reference'))) return '读取文件不在允许范围内';
      for (;;) {
        const at = targets.findIndex(word => word.text === '--' || referenceOptions[name].includes(word.text));
        if (at < 0 || targets[at].text === '--' || at > 0 && name !== 'chmod') break;
        const [, reference] = targets.splice(at, 2);
        if (!profile.tools.read) return '读取文件不在允许范围内';
        if (reference?.glob) return '参考文件里有通配符，请写明是哪个文件';
      }
    }
    const operands = targets.findIndex(word => word.text === '--');
    let paths = targets.filter((word, index) => operands >= 0 && index > operands || !word.text.startsWith('-'));
    // `-w`、`-rwx` 这类权限也以 - 开头；只有选项都认识时，第一个参数才是权限，否则剩下的全按文件检查。
    if (name === 'chmod' && texts.slice(0, end < 0 ? undefined : end).every(text => !text.startsWith('-') || chmodOption.test(text))) paths = paths.slice(1);
    if (paths.some(word => word.glob)) return '要改的文件里有通配符，请逐个写明';
    if (name === 'cp') {
      if (!profile.tools.read) return '读取文件不在允许范围内';
      paths = paths.slice(-1);
    }
    for (const word of paths) { const reason = writeReason(profile, word.text, context); if (reason) return reason; }
  }
  return allow;
}

/** 去掉 Dutydeck 命令前缀后的参数；不是 Dutydeck 命令时返回 undefined。 */
function hostArguments(host, argv) {
  for (const prefix of host?.prefixes ?? []) {
    const parsed = parseShellCommand(prefix).segments;
    if (parsed?.length !== 1 || parsed[0].redirects.length) continue;
    const head = parsed[0].words;
    if (argv.length > head.length && head.every((word, index) => word.text === argv[index].text)) return argv.slice(head.length);
  }
  return undefined;
}

/** `credential run`：外部系统的操作类别由服务端解析后按同一份规则判断，这里不重复要求确认。 */
const credentialRun = texts => {
  const args = texts[0] === 'agent' ? texts.slice(texts[1] === '--turn' ? 3 : 1) : [];
  return args[0] === 'credential' && args[1] === 'run';
};
/** 带 `--hosted` 的写法：命令交给服务端解析并执行，本机不启动任何程序。只认固定位置，藏在别处的不算。 */
const hostedCredentialRun = argv => {
  const texts = argv.map(word => word.text), at = texts[1] === '--turn' ? 3 : 1;
  return credentialRun(texts) && texts.length > at + 5 && !texts[at + 2].startsWith('-') && texts[at + 3] === '--hosted' && texts[at + 4] === '--'
    && !argv.slice(0, at + 5).some(word => word.glob);
};

/** 本机执行的写法：`--` 前只能有一个系统名和认识的开关，否则 CLI 当成命令启动的词会漏过检查。CLI 同样拒绝。 */
const localCredentialRun = texts => {
  const before = texts.slice(texts[1] === '--turn' ? 5 : 3, texts.indexOf('--'));
  return texts.includes('--') && before.filter(text => !['--write', '--dry-run', '--hosted'].includes(text)).length === 1 && before.some(text => !text.startsWith('-'));
};

const helpFlags = ['--help', '-h'];
/** 只看帮助：没有 `--`，除了系统名也没有别的词，所以没有可执行的命令。 */
const credentialRunHelp = texts => {
  const rest = texts.slice(texts[1] === '--turn' ? 5 : 3);
  return !rest.includes('--') && rest.some(text => helpFlags.includes(text)) && rest.filter(text => !text.startsWith('-')).length <= 1;
};

/** Dutydeck 自己的命令：能查看的和管理员写进名单的可以用，其余拒绝；`--` 后面是另一条命令，照名单判断。 */
function hostCommandReason(profile, argv, context) {
  const host = context.host;
  let rest = hostArguments(host, argv);
  if (!rest) return undefined;
  // 和插件工具一样由服务端按同一份档案判断，名单里写 `credential:<外部系统>/<操作>`。
  if (hostedCredentialRun(rest)) return allow;
  const all = rest.map(word => word.text);
  if (credentialRun(all) && !localCredentialRun(all) && !credentialRunHelp(all)) return 'credential run 要写成 credential run <外部系统> [--write] -- <命令>，-- 不能省略';
  const separator = rest.findIndex(word => word.text === '--');
  if (separator >= 0) {
    const inner = rest.slice(separator + 1);
    const reason = !inner.length ? '没有写明要执行的命令' : profile.tools.execute ? segmentReason(profile, inner, context) : '执行命令不在允许范围内';
    if (reason) return reason;
    rest = rest.slice(0, separator);
  }
  if (rest.some(word => word.glob)) return '参数里有通配符';
  const texts = rest.map(word => word.text);
  // 插件工具由服务端按同一份档案判断；提问和进度只发给本会话的用户。
  if (texts[0] === 'tool' && ['list', 'describe', 'manual', 'call', 'reconcile'].includes(texts[1])) return allow;
  if (texts[0] === 'session' && ['send', 'report', 'ask', 'ask-result', 'ask-wait'].includes(texts[1]) && !texts.some(text => text.startsWith('--diff'))) return allow;
  if (texts[0] !== 'agent') return 'Dutydeck 的这条命令不在允许范围内';
  const args = texts.slice(texts[1] === '--turn' ? 3 : 1);
  if (!args.length || ['help', ...helpFlags].includes(args[0]) || helpFlags.includes(args[1])) return allow;
  const pair = `${args[0]}.${args[1]}`;
  const command = host.reads.includes(pair) || host.writes.includes(pair) ? pair : args[0];
  if (host.reads.includes(command)) return allow;
  return profile.namedTools.some(pattern => matchesToolName(pattern, `dutydeck:${command}`)) ? allow : `Dutydeck 的 ${command.slice(0, 60)} 不在允许范围内`;
}

/** 一条命令按档案判断；允许返回空字符串，否则返回原因。 */
export function commandReason(profile, command, { cwd, root, host }) {
  const parsed = parseShellCommand(command);
  if (parsed.error) return `无法判断这条命令会做什么（${parsed.error}）`;
  const context = { cwd, root, host };
  let moved = false, before;
  for (const segment of parsed.segments) {
    for (const item of segment.redirects) {
      if (item.target.glob) return '重定向目标里有通配符';
      const target = item.target.text;
      if (item.duplicate && /^(?:\d+|-)$/.test(target) || ['/dev/null', '/dev/stdout', '/dev/stderr'].includes(target)) continue;
      if (target.startsWith('/dev/') || target.startsWith('!')) return '不支持的重定向目标';
      const reason = item.mode === 'read' ? profile.tools.read ? allow : '读取文件不在允许范围内' : writeReason(profile, target, context);
      if (reason) return reason;
    }
    if (segment.words.length) {
      const hosted = hostCommandReason(profile, segment.words, context);
      const reason = hosted ?? (profile.tools.execute ? segmentReason(profile, segment.words, context) : '执行命令不在允许范围内');
      if (reason) return reason;
      if (segment.words[0].text === 'cd') {
        // 接在 || 后面的 cd 可能被跳过，管道里的 cd 在子 shell 里执行，都不能当作已经切换。
        const skippable = before === '||' || before === '|' || before === '|&';
        context.cwd = context.cwd && !skippable ? resolve(context.cwd, segment.words[1].text) : undefined;
        moved = true;
      }
    }
    // 只有 && 能保证前面的 cd 成功；其他分隔符之后不再知道当前目录。
    if (moved && segment.operator !== '&&') context.cwd = undefined;
    before = segment.operator;
  }
  return allow;
}

const strings = value => typeof value === 'string' ? [value]
  : Array.isArray(value) ? value.flatMap(strings) : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];

/** 改文件的工具要改哪些文件：看它写明的文件参数；只有补丁工具才看补丁正文里的文件头，别的工具正文里的补丁只是内容。 */
export function editTargets(event) {
  const input = event?.tool_input ?? event?.toolInput ?? {};
  const named = ['file_path', 'notebook_path', 'path', 'filePath', 'target_file'].map(key => input[key]).filter(value => value !== undefined);
  if (String(event?.tool_name ?? event?.toolName ?? '').toLowerCase() !== 'apply_patch') return named;
  const patches = strings(input).filter(text => text.includes('*** Begin Patch'));
  return [...named, ...patches.flatMap(text => [...text.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)].map(match => match[1].trim()))];
}

function profileReason(profile, event, context) {
  const kind = toolCategory(event);
  const name = String(event?.tool_name ?? event?.toolName ?? '');
  switch (kind) {
    case 'internal': return allow;
    case 'read': return profile.tools.read ? allow : '读取文件不在允许范围内';
    case 'network': return profile.tools.network ? allow : '联网不在允许范围内';
    case 'subagent': return profile.tools.subagent ? allow : '启动子 Agent 不在允许范围内';
    case 'edit': {
      const targets = editTargets(event);
      if (!targets.length) return '没有写明要改的文件';
      return targets.map(path => writeReason(profile, path, context)).find(Boolean) ?? allow;
    }
    case 'execute': return commandReason(profile, commandText(event), context);
    default: return profile.namedTools.some(pattern => matchesToolName(pattern, name)) ? allow : `工具 ${name.slice(0, 80) || '（未命名）'} 不在允许范围内`;
  }
}

/** 每一份档案都允许才算允许：群级档案因此只能收窄机器人的档案。允许返回空字符串。 */
export function roleBoundaryReason(boundary, event, { root }) {
  const cwd = typeof event?.cwd === 'string' && isAbsolute(event.cwd) ? event.cwd : root;
  for (const profile of boundary?.profiles ?? []) {
    let reason;
    try { reason = profileReason(profile, event, { cwd, root, host: boundary.host }); }
    catch { reason = '权限检查出错，按拒绝处理'; }
    if (reason) return `这一步超出了权限档案「${profile.name}」的范围：${reason}。没有执行。不要换写法重试；确实需要时，请告诉用户找管理员调整权限档案。`;
  }
  return allow;
}

// ---- 操作类别 ----------------------------------------------------------

/** 行尾的反斜杠可能是续行（前后是一个词），也可能在注释或引号里（前后是两个词）；按文本找时两种都算，用它标出位置。 */
const joint = '\x01';
const looseTokens = text => text.replace(/\\+\n/g, joint).replace(/['"\\]/g, '').split(/[\s;&|()<>`{}$=,]+/).filter(Boolean);
/** 单词本身、或它在续行处拆开后任意相邻几段拼起来，等于要找的词。 */
const looseWord = (token, expected) => token.split(joint).some((_, start, parts) => {
  for (let end = start, text = ''; end < parts.length && text.length <= expected.length; end++) if ((text += parts[end]) === expected) return true;
  return false;
});
const containsInOrder = (list, expected, same = (item, word) => item === word) => { let index = 0; for (const item of list) if (index < expected.length && same(item, expected[index])) index++; return index >= expected.length; };
const looseMatch = (text, pattern) => {
  const tokens = looseTokens(text);
  // 从第一次出现的程序名往后找，已经包含从后面几次出现往后找的结果。
  const first = tokens.findIndex(token => looseWord(basename(token), basename(pattern[0])));
  return first >= 0 && containsInOrder(tokens.slice(first + 1), pattern.slice(1), looseWord);
};

/** 只读写文本、不会把输入或文件当命令执行的程序。 */
const textPrograms = new Set(words('cat tee echo ls mkdir cd'));
/** 整条命令只由上面的程序组成时，带引号的 heredoc 正文只是文本；掺了别的程序就可能执行刚写出的文件，仍按文本找。 */
const parseTextCommand = command => {
  const parsed = parseCommand(command, { heredocs: true });
  return parsed.segments?.every(({ words: [program] }) => program && textPrograms.has(program.text)) ? parsed : undefined;
};

/**
 * 命令是否属于某个类别。这里宁可多认：子命令前后夹着选项也算，包在 sudo、sh -c、xargs、脚本解释器里的按文本找，
 * 解析不了的整条按文本找。写在脚本文件里或编码过的命令认不出来，要靠权限档案的默认拒绝。
 */
function commandMatches(command, pattern, host) {
  const expected = words(pattern);
  const strict = parseShellCommand(command), parsed = strict.error ? parseTextCommand(command) : strict;
  if (!parsed) return looseMatch(command, expected);
  // Dutydeck 命令的参数是给人看的文字，不是要执行的内容；`--` 后面那条命令除外。credential run 整条由服务端判断。
  const segments = parsed.segments.map(({ words: argv }) => {
    const rest = hostArguments(host, argv);
    if (rest && credentialRun(rest.map(word => word.text))) return [];
    const separator = rest?.findIndex(word => word.text === '--') ?? -1;
    return (rest ? separator < 0 ? [] : rest.slice(separator + 1) : argv).map(word => word.text);
  }).filter(texts => texts.length);
  if (segments.some(texts => basename(texts[0]) === basename(expected[0]) && containsInOrder(texts.slice(1), expected.slice(1)))) return true;
  const nested = segments.some(([program, ...args]) => wrappers.has(basename(program)) || opaque.has(basename(program)) || isInterpreter(basename(program))
    || args.includes('--') || /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(program) || args.some(text => /^-(?:exec|execdir|ok|okdir)$/.test(text)));
  // 内容可能经管道交给 shell，所以看整条命令，不只看那一段。
  return nested && looseMatch(segments.flat().join(' '), expected);
}

/** 外部系统的操作在名单和规则里的写法。 */
export const externalOperationName = (systemId, operation) => `credential:${systemId}/${operation ?? '无法识别的操作'}`;

/** 这次操作命中的类别规则，按配置顺序。kind 是 command 或 tool；category 是插件工具自己声明的类别。 */
export function matchOperationRules(rules, operation, host) {
  return (rules ?? []).filter(rule => operation.category !== undefined && rule.category.id === operation.category
    || (operation.kind === 'command' ? rule.commands.some(pattern => commandMatches(operation.text, pattern, host))
      : rule.tools.some(pattern => matchesToolName(pattern, operation.name)))
    || operation.external !== undefined && rule.commands.some(pattern => commandMatches(operation.external.command, pattern, host)));
}

/** 判断不出外部系统操作属于哪一类时可能涉及的规则：先看提供方声明过的操作，都对不上就算全部。宁可多问。 */
export function possibleOperationRules(rules, { external }) {
  if (!external || external.operation) return [];
  const related = (rules ?? []).filter(rule => external.declared.includes(rule.category.id)
    || rule.tools.some(pattern => external.declared.some(id => matchesToolName(pattern, externalOperationName(external.systemId, id)))));
  return related.length ? related : rules ?? [];
}

const stable = value => Array.isArray(value) ? value.map(stable)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;

/** 从工具调用取出用于匹配类别、展示和计算摘要的操作内容；内部工具没有操作。 */
export function operationOf(event) {
  const kind = toolCategory(event);
  if (kind === 'internal') return undefined;
  const name = String(event?.tool_name ?? event?.toolName ?? '');
  const input = event?.tool_input ?? event?.toolInput;
  const description = typeof input?.description === 'string' ? input.description : undefined;
  if (kind === 'execute') return { kind: 'command', name, text: commandText(event) ?? '', cwd: typeof event?.cwd === 'string' ? event.cwd : '', ...(description ? { description } : {}) };
  return { kind: 'tool', name, text: JSON.stringify(stable(input ?? {})), cwd: '', ...(description ? { description } : {}) };
}
