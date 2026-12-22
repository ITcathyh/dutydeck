import { execFile } from 'node:child_process';
import { accessSync, constants as fsConstants, readFileSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { editTargets, matchOperationRules, operationOf, roleBoundaryReason, toolCategory } from './role-boundary.mjs';

/**
 * 凭据保护：非管理员发起的这一轮里，Agent 的工具调用要读取或改动凭据、Agent 会话记录时拒绝。
 *
 * Dutydeck 把本文件作为 Claude Code / Codex 的 PreToolUse hook 运行（stdin 收工具调用，stdout 回拒绝）。
 * 是否生效看本轮的会话策略文件（runtime 每轮写入 <cwd>/.dutydeck/security/sessions/<会话>.json）：
 * 风险管控开启且发起人不在高危操作允许名单时才拦，管理员和未开风险管控的机器人不受影响。
 * 同一个 hook 也按本轮策略里的高危正则拦截，所以带着它启动的 Agent 开强制拦截不用再装工作区 Hook。
 * 机器人绑定了权限档案或类别确认规则时（策略里的 boundary），不管发起人有没有授权都按它检查，见 role-boundary.mjs。
 * 规则按文本匹配，换写法（脚本里拼路径、编码后读取）能绕过，所以它只是其中一层；发往飞书的文本另有脱敏。
 */

const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const word = String.raw`[\w.@+-]`;
// 命令里单独的一个路径参数：前面是开头、空白、引号、=、:、/ 或重定向符，后面是结尾、空白、引号或命令分隔符。
// 用来认 app.env、server.key 这类相对路径，同时不把代码里的 obj.key、process.env 当成文件。
const argStart = String.raw`(?<=^|[\s'"=<>:/])`;
const argEnd = String.raw`(?=$|[\s'";|&)<>])`;

/** 文件路径规则：命中即拒绝。匹配前把家目录写成 ~。 */
const pathRules = [
  // Claude Code 的自动记忆在 projects/<项目>/memory/ 下，由 Agent 自己用文件工具读写，不拦。
  ['Claude Code 会话记录', new RegExp(String.raw`(?<![\w-])\.claude/(?:projects(?!/[^/\s'"]+/memory(?:/|(?![\w.-])))|sessions|transcripts|paste-cache|file-history|shell-snapshots|todos|history\.jsonl)(?![\w-])`)],
  ['Claude Code 登录信息', new RegExp(String.raw`(?<![\w-])\.claude/\.credentials\.json|(?<![\w-])\.claude\.json|~/\.claude/settings(?:\.local)?\.json`)],
  ['Codex 登录信息或会话记录', new RegExp(String.raw`(?<![\w-])\.codex/(?:auth\.json|sessions|archived_sessions|history\.jsonl|session_index\.jsonl|[\w.-]*\.sqlite(?:-wal|-shm)?)(?![\w-])`)],
  ['SSH 私钥', new RegExp(String.raw`(?<![\w-])\.ssh/(?!known_hosts(?:\.old)?(?![\w.-])|config(?![\w.-])|${word}+\.pub(?![\w.-]))${word}+|(?<![\w.-])id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?(?![\w.-])`)],
  ['私钥或证书文件', new RegExp(String.raw`(?<![\w.-])${word}+\.(?:pem|p12|pfx|ppk|jks|keystore)(?![\w-])|${argStart}${word}+\.key${argEnd}`)],
  ['云服务或工具凭据', new RegExp(String.raw`(?<![\w-])\.aws/(?:credentials|sso/cache|cli/cache)|(?<![\w-])\.config/gcloud/(?:credentials\.db|access_tokens\.db|legacy_credentials|application_default_credentials\.json)|(?<![\w-])\.azure/(?:accessTokens\.json|msal_token_cache)|(?<![\w-])\.kube/config(?![\w-])|(?<![\w.-])kubeconfig(?![\w-])|(?<![\w-])\.docker/config\.json|(?<![\w-])\.config/gh/hosts\.yml|(?<![\w-])\.(?:gnupg|password-store)(?:/|(?![\w-]))|(?<![\w.-])\.(?:netrc|git-credentials|npmrc|pypirc|vault-token)(?![\w-])`)],
  ['凭据文件', new RegExp(String.raw`(?<![\w.-])(?:credentials?|secrets?|tokens?|auth|oauth[\w-]*)\.(?:json|ya?ml|toml|ini|txt|db)(?![\w-])`)],
  ['.env 文件', new RegExp(String.raw`(?<![\w.$-])\.env(?:\.(?!example(?![\w-])|sample(?![\w-])|template(?![\w-])|dist(?![\w-])|defaults?(?![\w-]))[\w-]+)*(?![\w.-])|${argStart}(?!process\.env)[\w-]+\.env${argEnd}`)],
  // 含密钥目录和本轮策略文件：删掉策略文件就能让这个 hook 放行，所以除发布目录 releases/<版本>/ 里的程序外都不让碰
  // （Agent 调用的群工具、relay 命令在那里）；路径里带 ../ 的不算发布目录。
  ['Dutydeck 数据目录', new RegExp(String.raw`(?<![\w-])\.dutydeck(?![\w.-])(?!/(?:[^\s'"/]+/)*releases/[^\s'"/]+/(?![^\s'"]*\.\./))`)],
  // 工作区拦截 Hook 的配置：改成空操作就能关掉拦截（见 apps/server/src/lark/security/hooks.ts）。
  ['Agent 拦截 Hook 配置', new RegExp(String.raw`(?<![\w-])\.(?:codex|cursor|trae)/hooks\.json(?![\w.-])|(?<![\w-])\.claude/settings(?:\.local)?\.json(?![\w.-])|(?<![\w-])\.pi/extensions(?:/|(?![\w.-]))`)],
  ['进程环境变量', /\/proc\/[^/\s]+\/environ/],
];

/** 只对命令文本生效的规则：整体导出环境变量、打印凭据变量。 */
const commandRules = [
  ['全部环境变量', /(?:^|[;&|(`\n]|\$\()\s*(?:env|printenv|export\s+-p|declare\s+-x|set)\s*(?=$|[|;&>)`\n])/],
  // 只拦取值的写法；在代码里搜这些变量名是正常开发。
  ['凭据环境变量', /(?:\$\{?|\benviron(?:\.get\()?\[?\s*["']|\benv\.|\bgetenv\(\s*["'])(?:ANTHROPIC_(?:AUTH_TOKEN|API_KEY)|CLAUDE_CODE_OAUTH_TOKEN|OPENAI_API_KEY|CODEX_API_KEY|CODEX_ACCESS_TOKEN|LARK_APP_SECRET|dutydeck_(?:relay|group_tools)_token)\b/i],
  ['凭据环境变量', /\bprintenv\s+\w*(?:TOKEN|SECRET|PASSW|KEY|AUTH)|\b(?:echo|printf|print)\b[^\n;|&]*\$\{?\w*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)/i],
];

/** cd 进 Agent 数据目录后用相对路径读取：命令或会话目录提到 .claude / .codex，同时提到其中的敏感文件名。 */
const agentDirectory = /(?<![\w-])\.(?:claude|codex)(?:\/|(?![\w.-]))/;
const agentDataName = /(?<![\w./-])(?:auth\.json|\.credentials\.json|sessions|archived_sessions|projects|paste-cache|history\.jsonl|session_index\.jsonl)(?![\w-])/;

/**
 * hook 覆盖全部工具：高危正则要看每个工具的输入（和工作区拦截 Hook 一致）。
 * 凭据规则只看命令类的命令文本和文件类的路径参数，其余工具（待办、子 agent 提示等）是自然语言，不检查。
 */
export const secretGuardToolMatcher = '.*';

const CLAUDE_FAILURE_BLOCK_MIN_VERSION = [2, 1, 295];
const claudeVersionProbes = new Map();

function claudeExecutableIdentity(command, env, cwd) {
  const pathValue = env.PATH ?? '';
  const extensions = process.platform === 'win32' && !extname(command)
    ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';')]
    : [''];
  const directories = command.includes('/') || command.includes('\\') ? [''] : pathValue.split(delimiter);
  for (const directory of directories) {
    for (const extension of extensions) {
      const path = resolve(cwd, directory || '.', `${command}${extension}`);
      try {
        const stat = statSync(path);
        if (!stat.isFile()) continue;
        accessSync(path, fsConstants.X_OK);
        return JSON.stringify([path, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
      } catch {}
    }
  }
}

/**
 * The official Claude Code version of the exact executable, probed with the child's
 * environment. Errors and other Claude-family forks are not a version. Cache
 * recognized versions keyed by executable identity; never keep failures.
 */
export function probeClaudeCodeVersion({ command, env, cwd = process.cwd() }) {
  const identity = claudeExecutableIdentity(command, env, cwd);
  if (!identity) return Promise.resolve(undefined);
  const key = JSON.stringify([command, env.PATH ?? '', cwd, identity]);
  const cached = claudeVersionProbes.get(key);
  if (cached) return cached;
  const probe = new Promise(resolve => {
    execFile(command, ['--version'], {
      cwd, env: { ...env, NO_COLOR: '1' }, encoding: 'utf8', timeout: 3000,
      killSignal: 'SIGKILL', maxBuffer: 4096, windowsHide: true,
    }, (error, stdout, stderr) => {
      const line = `${stdout ?? ''}\n${stderr ?? ''}`.split(/\r?\n/).map(value => value.trim()).find(Boolean) ?? '';
      const match = /^(\d+)\.(\d+)\.(\d+) \(Claude Code\)$/.exec(line);
      if (error || !match) {
        claudeVersionProbes.delete(key);
        return resolve(undefined);
      }
      resolve(match.slice(1, 4).map(Number));
    });
  });
  // Concurrent launch probes share one execution.
  claudeVersionProbes.set(key, probe);
  return probe;
}

/** Whether a probed version is at least the given [major, minor, patch]. */
export function claudeVersionAtLeast(version, minimum) {
  if (!version) return false;
  for (let index = 0; index < minimum.length; index++) {
    if (version[index] !== minimum[index]) return version[index] > minimum[index];
  }
  return true;
}

/** Claude 2.1.295 added PreToolUse command-hook onFailure:"block". */
export async function probeClaudeHookFailureBlock(options) {
  return claudeVersionAtLeast(await probeClaudeCodeVersion(options), CLAUDE_FAILURE_BLOCK_MIN_VERSION);
}

function homes(home) {
  const list = [home];
  try { list.push(realpathSync(home)); } catch {}
  return [...new Set(list.filter(Boolean).map(item => item.replace(/\/+$/, '')))].sort((a, b) => b.length - a.length);
}

function normalize(text, home) {
  let value = text.replace(/\$\{HOME\}|\$HOME(?![\w])/g, '~');
  for (const item of homes(home)) value = value.split(item).join('~');
  return value;
}

function match(rules, text) {
  for (const [label, pattern] of rules) {
    const found = pattern.exec(text);
    if (found) return { label, match: found[0].trim().slice(0, 120) };
  }
  return undefined;
}

/** 一个文件路径是否属于受保护的凭据或会话记录。相对路径按 cwd 解析。 */
export function protectedPathFinding(path, { cwd = process.cwd(), home = process.env.HOME || homedir() } = {}) {
  if (typeof path !== 'string' || !path.trim()) return undefined;
  const expanded = path.trim().replace(/^~(?=\/|$)/, home);
  return match(pathRules, normalize(isAbsolute(expanded) ? expanded : resolve(cwd, expanded), home));
}

/**
 * 执行命令的工具名：Claude Code / Codex 的 Bash、Monitor，Cursor 的 Shell，Pi 的 bash，以及其他 CLI 常见的写法。
 * 不认识的工具只要输入里带 command / cmd 也按命令检查，新接入的 CLI 换了工具名不会漏拦。
 */
const commandTools = new Set(['bash', 'monitor', 'shell', 'exec_command', 'local_shell', 'shell_command', 'run_terminal_cmd', 'run_shell_command', 'execute_command']);
const fileKeys = ['file_path', 'notebook_path', 'path', 'glob'];

const strings = value => typeof value === 'string' ? [value]
  : Array.isArray(value) ? value.flatMap(strings)
    : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];

/** 一次工具调用是否触碰凭据或会话记录；返回命中的类别和片段，没有命中返回 undefined。 */
export function secretGuardFinding(event, { home = process.env.HOME || homedir() } = {}) {
  const tool = String(event?.tool_name ?? event?.toolName ?? '');
  const input = event?.tool_input ?? event?.toolInput ?? {};
  const cwd = typeof event?.cwd === 'string' && event.cwd ? event.cwd : process.cwd();
  const options = { cwd, home };
  if (tool === 'apply_patch') {
    const paths = strings(input).flatMap(text => [...text.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)].map(item => item[1]));
    for (const path of paths) { const found = protectedPathFinding(path, options); if (found) return found; }
    return undefined;
  }
  for (const key of fileKeys) {
    const found = protectedPathFinding(input[key], options);
    if (found) return found;
  }
  if (commandTools.has(tool.toLowerCase()) || input.command !== undefined || input.cmd !== undefined) {
    const command = normalize(strings(input.command ?? input.cmd).join(' '), home);
    const found = match(pathRules, command) ?? match(commandRules, command);
    if (found) return found;
    if ((agentDirectory.test(command) || agentDirectory.test(normalize(cwd, home))) && agentDataName.test(command)) {
      return { label: 'Agent 登录信息或会话记录', match: agentDataName.exec(command)[0] };
    }
  }
  return undefined;
}

// A receipt contains only a digest. Both the attempt token and the exact command must agree.
function denialReceipt(root, sessionId, token, command) {
  if (!root || !safeSessionComponent(sessionId) || !token || typeof command !== 'string') return undefined;
  const digest = createHash('sha256').update(JSON.stringify([token, command])).digest('hex');
  return join(resolve(root), '.dutydeck', 'security', 'sessions', sessionId + '.denials', digest);
}

export function recordRiskDenial(root, sessionId, policy, event) {
  const input = event?.tool_input ?? event?.toolInput;
  const token = policy?.requestPrefix?.match(/ agent --turn ([^ ]+)$/)?.[1];
  const path = denialReceipt(root, sessionId, token, input?.cmd ?? input?.command ?? event?.command);
  if (!path || secretGuardFinding(event)) return;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, '', { mode: 0o600, flag: 'wx' });
  } catch { /* Unavailable evidence cannot authorize a request. */ }
}

export function hasRiskDenial(root, sessionId, token, command) {
  const path = denialReceipt(root, sessionId, token, command);
  try { return Boolean(path && statSync(path).isFile()); } catch { return false; }
}

/** Only literal CLI arguments are data. Never exempt shell operators, expansions or another tool payload. */
export function riskRequestInvocation(event, prefix) {
  if (!prefix || typeof prefix !== 'string') return false;
  const name = String(event?.tool_name ?? event?.toolName ?? '').toLowerCase();
  const input = event?.tool_input ?? event?.toolInput;
  if (!['bash','shell','exec_command','shell_command'].includes(name) || !input || typeof input !== 'object') return false;
  if (!Object.keys(input).every(key => ['cmd','command','description','timeout','yield_time_ms','max_output_tokens','workdir'].includes(key))) return false;
  if (input.workdir !== undefined && input.workdir !== event.cwd) return false;
  if (input.cmd !== undefined && input.command !== undefined) return false;
  const command = input.command ?? input.cmd;
  const start = prefix + ' risk request ';
  if (typeof command !== 'string' || !command.startsWith(start) || event.command !== undefined && event.command !== command) return false;
  // Single/double quoted literals, including POSIX concatenated quotes for an apostrophe. Unquoted shell syntax is rejected.
  const rest = command.slice(start.length);
  const literal = /(?:'[^']*'|"[^"$`\\!]*"|\\'|[\p{L}\p{N}.,_:/@+=-])+/uy;
  const words = [];
  let cursor = 0;
  while (cursor < rest.length) {
    literal.lastIndex = cursor;
    const match = literal.exec(rest);
    if (!match) return false;
    words.push(match[0]); cursor = literal.lastIndex;
    if (cursor < rest.length && !/[ \t]/.test(rest[cursor])) return false;
    while (/[ \t]/.test(rest[cursor] ?? '')) cursor++;
  }
  return words.length === 4 && ((words[0] === '--summary' && words[2] === '--command') || (words[0] === '--command' && words[2] === '--summary'));
}

/** A stale policy file (including while the daemon is down) cannot extend an approved attempt. */
export async function liveRiskApproval(policy) {
  if (!policy.approvedAttempt || !policy.approvalCheckUrl) return false;
  try {
    const address = process.env.dutydeck_group_tools_url + '/risk/status';
    if (address !== policy.approvalCheckUrl) return false;
    const endpoint = new URL(address);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) return false;
    const response = await fetch(endpoint, { redirect: 'error', signal: AbortSignal.timeout(1000),
      headers: { authorization: 'Bearer ' + process.env.dutydeck_group_tools_token, 'x-dutydeck-work-turn': policy.approvedAttempt } });
    return response.ok && (await response.json()).approved === true;
  } catch { return false; }
}

const integrityLabels = new Set(['Dutydeck 数据目录', 'Agent 拦截 Hook 配置']);
/** 写入或用命令触碰本轮策略文件、拦截 Hook 配置：改掉它们就能关掉下面的检查。 */
function integrityFinding(event) {
  const rules = pathRules.filter(([label]) => integrityLabels.has(label));
  const input = event?.tool_input ?? event?.toolInput ?? {}, home = process.env.HOME || homedir();
  const kind = toolCategory(event);
  if (kind === 'execute') return match(rules, normalize(strings(input.command ?? input.cmd).join(' '), home));
  if (kind !== 'edit') return undefined;
  const cwd = typeof event?.cwd === 'string' && event.cwd ? event.cwd : process.cwd();
  return editTargets(event).filter(path => typeof path === 'string').map(path => match(rules, normalize(resolve(cwd, path.replace(/^~(?=\/|$)/, home)), home))).find(Boolean);
}

const operationTimeoutMs = 4_000;
/** 请宿主核对这次类别操作：确认人已批准这一次就放行，否则由宿主发确认卡并给出说明。拿不到明确答复一律拒绝。 */
async function operationDecision(boundary, operation, rule, event) {
  const denied = reason => ({ reason: `「${rule.category.name}」需要指定的人确认：${reason}` });
  const gate = boundary.gate;
  if (!gate) return denied('当前任务不是由飞书里的人直接发起的，没有地方发确认卡。没有执行，请告诉用户在飞书里直接发起这一步。');
  try {
    const address = process.env.dutydeck_group_tools_url + '/risk/operations';
    if (address !== gate.url) return denied('确认通道与当前会话不符。没有执行。');
    const useId = event?.tool_use_id ?? event?.toolUseId;
    const response = await fetch(address, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(operationTimeoutMs),
      headers: { authorization: 'Bearer ' + process.env.dutydeck_group_tools_token, 'x-dutydeck-work-turn': gate.turn, 'content-type': 'application/json' },
      body: JSON.stringify({ ...operation, ...(typeof useId === 'string' && useId ? { useId } : {}) }) });
    const result = await response.json();
    if (response.ok && result?.decision === 'allow') return { approved: true };
    // 规则刚被管理员改掉，这次操作不再属于任何类别：交还给原来的高危检查和逐项审批。
    if (response.ok && result?.decision === 'unmatched') return {};
    const reason = response.ok ? result?.reason : result?.error?.message;
    return denied(typeof reason === 'string' && reason ? reason : '没有拿到批准。没有执行。');
  } catch { return denied('确认通道没有及时答复。没有执行；可以稍后原样再试一次，仍不行就告诉用户。'); }
}

/**
 * 权限档案和类别规则对这次工具调用的裁决。没有绑定时返回 undefined；
 * reason 表示拒绝；approved 表示确认人批准了这一次，不必再过高危正则。
 */
export async function boundaryDecision(policy, event, root) {
  const boundary = policy?.boundary;
  if (!boundary) return undefined;
  const integrity = integrityFinding(event);
  if (integrity) return { reason: secretGuardReason(integrity) };
  const reason = roleBoundaryReason(boundary, event, { root: resolve(root) });
  if (reason) return { reason };
  const operation = operationOf(event);
  if (!operation || riskRequestInvocation(event, policy.requestPrefix)) return {};
  const [rule, ...others] = matchOperationRules(boundary.rules, operation, boundary.host);
  if (!rule) return {};
  if (others.length && new Set([rule, ...others].map(item => item.category.id)).size > 1 && operation.kind === 'command' && /[;&|\n]/.test(operation.text)) {
    return { reason: `这条命令同时涉及${[...new Set([rule, ...others].map(item => `「${item.category.name}」`))].join('、')}，要由不同的人确认。没有执行，请拆成几条命令分别执行。` };
  }
  return operationDecision(boundary, operation, rule, event);
}

/** 高危拦截的统一说明，接在拦截原因后面：不回显命令，只告诉 Agent 不要绕过、该找谁。 */
const highRiskBlockedSuffix = '没有执行。不要重试同一命令或换写法绕过，请让有高危授权的人确认。';
/** 高危正则没能跑完（超时、语法错误、隔离线程失败）时的说明：按拒绝处理，但不是权限问题，找授权人没用。 */
const highRiskCheckFailedSuffix = '已按拒绝处理，没有执行。这是风险管控的检查本身出错，不是权限不够；请让管理员检查配置的高危操作正则。';
/** 原因本身已以句末标点结尾时不再补句号，避免拼出“。。”。 */
const sentence = text => /[。！？.!?]$/.test(text) ? text : `${text}。`;
export const highRiskBlockedReason = (reason, prefix) => sentence(reason.trim()) + (prefix
  ? `没有执行。请用 ${prefix} risk request --summary … --command … 申请管理员批准；不重试或换方法绕过。`
  : highRiskBlockedSuffix);
export const highRiskCheckFailedReason = detail => sentence(detail) + highRiskCheckFailedSuffix;

export function secretGuardReason(finding) {
  return `Dutydeck 凭据保护：这一步会读取或改动${finding.label}（${finding.match}），已拦截，没有执行。`
    + '不要换别的方式读取、复制或输出它；需要用凭据时直接运行已登录的命令行工具，确实要看内容就请用户本人在终端处理。';
}

/**
 * hook 脚本的位置。源码树里就是本文件；打包进 dist/cli.js 后改用构建复制到 dist/agents/ 的那份。
 * 部署目录是 releases/<版本>/，经 releases/current 引用，旧版本目录被清理后长期会话的 hook 仍然可用。
 */
export function secretGuardScriptPath() {
  const self = fileURLToPath(import.meta.url);
  const path = basename(self) === 'secret-guard.mjs' ? self : join(dirname(self), 'agents', 'secret-guard.mjs');
  const release = /^(.*\/releases)\/[^/]+(\/.+)$/.exec(path);
  if (!release) return path;
  const current = join(release[1], 'current', release[2]);
  try { return realpathSync(current) === realpathSync(path) ? current : path; }
  catch { return path; }
}

const policyFile = (root, sessionId) => join(resolve(root), '.dutydeck', 'security', 'sessions', `${sessionId}.json`);
const safeSessionComponent = sessionId => typeof sessionId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(sessionId);
const shellSafePolicyRoot = root => Buffer.byteLength(root) <= 2048
  && root.split(/[\\/]/).every(component => Buffer.byteLength(component) <= 200)
  && !/[\u0000-\u001f\u007f]/.test(root);

/**
 * 给 Agent CLI 配置的 hook 命令。会话 id 为空时 shell 直接放行，不启动 Node。
 * 沿目标路径逐级检查，只有之前的祖先都可读、可进入且当前组件确实不存在时才按 ENOENT 快放；
 * EACCES、ENOTDIR、不可读/不可进入、悬空或不可解析的符号链接和任何不确定状态都交给 Node，只有 Node 读到的 ENOENT 才放行。
 * 文件存在时由 Node 解析并检查，读取、JSON 或脚本错误都退出 2，不用 enabled:false 等文本快路径猜策略，也不缓存结果。
 */
export function secretGuardHookCommand({ nodePath = process.execPath, policyRoot }) {
  const absoluteRoot = resolve(policyRoot);
  const root = quote(absoluteRoot);
  const runNode = `DUTYDECK_POLICY_ROOT=${root} ${quote(nodePath)} ${quote(secretGuardScriptPath())} || exit 2`;
  // test status 1 also covers ENAMETOOLONG and other errors. Only conservative
  // path bounds may use the shell ENOENT shortcut; everything else reaches Node.
  if (!shellSafePolicyRoot(absoluteRoot)) return `[ -z "$dutydeck_session_id" ] && exit 0; ${runNode}`;
  const sessions = quote(join(absoluteRoot, '.dutydeck', 'security', 'sessions'));
  const target = `${sessions}/"$dutydeck_session_id".json`;
  const traverse = [
    '[ -z "$dutydeck_session_id" ] && exit 0;',
    // 启动时就受权限档案或类别规则约束的会话：策略文件不见了也要交给 Node 拒绝，不走快放。
    `[ -n "$dutydeck_role_boundary" ] && { ${runNode}; exit 0; };`,
    `[ "\${#dutydeck_session_id}" -gt 128 ] && { ${runNode}; };`,
    `case $dutydeck_session_id in *[!A-Za-z0-9_-]*) ${runNode} ;; esac;`,
    `dutydeck_guard_path=${target};`,
    'dutydeck_guard_rest=${dutydeck_guard_path#/}; dutydeck_guard_current=;',
    'while [ -n "$dutydeck_guard_rest" ]; do',
    'case $dutydeck_guard_rest in */*) dutydeck_guard_component=${dutydeck_guard_rest%%/*}; dutydeck_guard_rest=${dutydeck_guard_rest#*/} ;; *) dutydeck_guard_component=$dutydeck_guard_rest; dutydeck_guard_rest= ;; esac;',
    '[ -n "$dutydeck_guard_component" ] || continue;',
    'dutydeck_guard_current=$dutydeck_guard_current/$dutydeck_guard_component;',
    '[ -e "$dutydeck_guard_current" ]; dutydeck_guard_status=$?;',
    'if [ "$dutydeck_guard_status" -eq 0 ]; then',
    '[ -z "$dutydeck_guard_rest" ] && break;',
    'if [ ! -d "$dutydeck_guard_current" ] || [ ! -r "$dutydeck_guard_current" ] || [ ! -x "$dutydeck_guard_current" ]; then break; fi;',
    'elif [ "$dutydeck_guard_status" -ne 1 ]; then break;',
    'else',
    '[ -L "$dutydeck_guard_current" ]; dutydeck_guard_status=$?;',
    'if [ "$dutydeck_guard_status" -ne 1 ]; then break; else exit 0; fi;',
    'fi;',
    'done;',
  ].join(' ');
  return `${traverse} ${runNode}`;
}

/**
 * 本轮要拦时返回策略：风险管控开启（enabled）且发起人未获授权（guarded），或绑定了权限档案、类别规则（boundary）。
 * 文件不存在放行；启动时就受档案约束的会话例外，按出错处理。其他读取或解析错误向上抛出。
 */
function activePolicy(root, sessionId) {
  if (!sessionId) return undefined;
  if (!safeSessionComponent(sessionId)) throw new Error('invalid Dutydeck session id');
  let raw;
  try { raw = readFileSync(policyFile(root, sessionId), 'utf8'); }
  catch (error) { if (error?.code === 'ENOENT' && !process.env.dutydeck_role_boundary) return undefined; throw error; }
  const policy = JSON.parse(raw);
  const guarded = policy?.enabled === true && policy.authorized === false;
  return guarded || policy?.boundary ? { ...policy, guarded } : undefined;
}

/** 本轮策略是否要求凭据守卫。读取或解析失败按需要保护处理。 */
export function secretGuardActive({ root, sessionId }) {
  try { return Boolean(activePolicy(root, sessionId)); }
  catch { return true; }
}

const regexWorker = "const { parentPort, workerData } = require('node:worker_threads'); try { parentPort.postMessage({ matched: new RegExp(workerData.pattern, 'i').test(workerData.input) }); } catch (error) { parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) }); }";

/** 工具输入命中本轮高危正则时返回拒绝原因。正则在隔离线程里跑，超过 1 秒或出错按拒绝处理。 */
async function highRiskReason(policy, event, root, sessionId) {
  if (riskRequestInvocation(event, policy.requestPrefix) || await liveRiskApproval(policy)) return '';
  if (!policy.pattern) return '';
  const input = strings({ tool_name: event?.tool_name ?? event?.toolName, tool_input: event?.tool_input ?? event?.toolInput, command: event?.command }).join('\n');
  return new Promise(resolve => {
    const worker = new Worker(regexWorker, { eval: true, workerData: { pattern: policy.pattern, input } });
    let settled = false;
    const finish = reason => { if (settled) return; settled = true; clearTimeout(timer); worker.removeAllListeners(); void worker.terminate(); resolve(reason); };
    const timer = setTimeout(() => finish(highRiskCheckFailedReason('高危正则匹配超过 1000ms，已终止')), 1000);
    worker.once('message', result => {
      if (result.matched && !result.error) recordRiskDenial(root, sessionId, policy, event);
      finish(result.error ? highRiskCheckFailedReason(`高危正则无法使用：${result.error}`) : result.matched ? highRiskBlockedReason(policy.reason || '当前飞书发送人无权执行高危操作', policy.requestPrefix) : '');
    });
    worker.once('error', error => finish(highRiskCheckFailedReason(`高危正则匹配的隔离线程失败：${error.message}`)));
    worker.once('exit', code => { if (code !== 0) finish(highRiskCheckFailedReason(`高危正则匹配的隔离线程异常退出：${code}`)); });
  });
}

async function runHook() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let event;
  try { event = JSON.parse(raw); }
  catch {
    process.stderr.write('Dutydeck 凭据保护无法解析这次工具调用，已拦截。');
    process.exit(2);
  }
  const root = process.env.DUTYDECK_POLICY_ROOT || event?.cwd || process.cwd();
  let policy;
  try { policy = activePolicy(root, process.env.dutydeck_session_id); }
  catch {
    process.stderr.write('Dutydeck 凭据保护无法读取本轮策略，已拦截。');
    process.exit(2);
    return;
  }
  if (!policy) return;
  const finding = policy.guarded ? secretGuardFinding(event) : undefined;
  let reason = finding ? secretGuardReason(finding) : '', approved = false;
  if (!reason && policy.boundary) {
    try { ({ reason = '', approved = false } = await boundaryDecision(policy, event, root)); }
    catch { reason = 'Dutydeck 权限检查出错，已拦截，没有执行。'; }
  }
  if (!reason && !approved && policy.guarded) reason = await highRiskReason(policy, event, root, process.env.dutydeck_session_id);
  if (!reason) {
    // 确认人已逐字批准这一次，不再让发起人在逐项审批里重复确认；完全信任下 CLI 本来就不问。
    if (approved && typeof event?.permission_mode === 'string' && event.permission_mode !== 'bypassPermissions') {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: '指定的确认人已批准这一次操作' } }));
    }
    return;
  }
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
}

const entry = process.argv[1];
if (entry && basename(fileURLToPath(import.meta.url)) === 'secret-guard.mjs') {
  let main = false;
  try { main = realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url)); } catch {}
  // 不用顶层 await：打包后它让每个导入方都变成异步初始化，落在循环导入里时 esbuild 会生成非法代码。
  if (main) void runHook();
}
