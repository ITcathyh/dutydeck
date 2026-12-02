import type { TraceEntry, TraceGroup } from './renderer-errors.js';
import { redactTraceText } from '../../platform/secret-redaction.js';
import { truncate, redactTraceValue, truncateTrace } from './trace-redact.js';
import type { AgentEvent } from '@dutydeck/shared';
import { compactTraceEntries } from './trace-compact.js';
import { escapeCardInline } from '../../bots/card/card-elements.js';

export type TraceToolKind = 'command' | 'read' | 'edit' | 'search' | 'web' | 'git' | 'test' | 'data' | 'agent' | 'tool';
// 值自己就能说清自己是什么的字段。命令、路径、URL 裸着放也不会被读错，
// 其余字段名必须留着：`{cwd:'/srv/repo'}` 去掉 cwd 之后就成了「执行了 /srv/repo」，
// 与事实相反。toolPresentation 判断标题是否已覆盖输入时用的也是这一份。
const selfEvidentInputKeys = new Set(['command', 'cmd', 'path', 'file_path', 'url', 'href']);

// JSON.stringify 把值里的换行写成字面 `\n`：一段 20 行的 python heredoc 会挤成一行带
// `\n` 的长字符串，读者得在脑子里反转义一遍才能看懂自己刚跑过的脚本。JSON 在这里唯一
// 的作用是标注字段名，不该拿值的可读性去换。自解释的单字段直接给值，其余保留字段名，
// 多行的值原样成段。
const readableInput = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return JSON.stringify(value, null, 2) ?? '';
  const entries = Object.entries(value as Record<string, unknown>);
  if (!entries.length) return '';
  const [soleKey, soleValue] = entries[0]!;
  if (entries.length === 1 && typeof soleValue === 'string' && selfEvidentInputKeys.has(soleKey)) return soleValue;
  return entries.map(([key, item]) => typeof item === 'string'
    ? (item.includes('\n') ? `${key}:\n${item}` : `${key}: ${item}`)
    : `${key}: ${JSON.stringify(item)}`).join('\n');
};

export const truncateInline = (value: string, limit = 64) => {
  const chars = Array.from(value.replace(/\s+/g, ' ').trim());
  return chars.length <= limit ? chars.join('') : `${chars.slice(0, Math.max(1, limit - 1)).join('').trimEnd()}…`;
};
// CLI 命令常以一串环境变量赋值开头（`FOO=1 BAR=2 真正的命令 …`）。标题只有 64 个字符，
// 两三个 NO_UPDATE_NOTIFIER 之类的开关就能把它占满：真实会话里三条不同的 lark-cli 调用
// 渲染出了三行一模一样的标题，真正的子命令一个字都没露出来。前缀对读者没有可操作性，
// 标题从第一个真实命令词开始；完整命令仍由展开区的「完整内容」保留。
// 只认全大写的名字。环境变量名按惯例大写，而小写的 `key=value` 多半是日志字段：
// `level=error msg=数据库连接失败 retry=3` 按大小写不敏感的规则会被剥成 `retry=3`，
// 标题于是指向一件没发生的事。
const stripEnvAssignments = (value: string) =>
  value.replace(/^(?:[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)[ \t]+)+/, '');

// raw_terminal 有两种形态，合并只对第一种成立：
//   · pty-driver 每 200ms 发一帧整屏快照（driver.ts:713），相邻帧大面积重叠；
//   · transports 的 stdio stderr 逐行发（transports/src/index.ts:32），每条就是一行增量。
// 对第一种直接首尾相接等于把同一屏抄几十遍——真实会话里终端行重复率 88–90%，出现最多
// 的那一行被抄了 1778 次。对第二种做重叠合并则会吞掉内容：连着两行相同的
// `npm warn deprecated foo@1.0.0` 会被当成重复帧，只剩一行。
// 用行数区分：整屏快照必然多行，逐行增量必然单行，单行条目一律原样追加。
//
// 重叠从长到短试：终端滚动一行时新帧与尾部有 rows-1 行重叠，取最长的才不会把整屏重新
// 追加一遍。已知取舍——内容高度周期性（例如「失败/重试」两行循环）且每帧滚动量整除该周期
// 时，贪心会匹配到比真实滚动更长的重叠，把中间几轮折叠掉。失败方向是少显示重复行，
// 不会拼出不存在的内容，完整记录在 Dutydeck Web。
export const mergeTerminalFrames = (frames: string[]) => {
  const output: string[] = [];
  for (const frame of frames) {
    const lines = frame.split('\n');
    if (lines.length < 2) { output.push(...lines); continue; }
    let overlap = Math.min(lines.length, output.length);
    while (overlap > 0) {
      let same = true;
      for (let index = 0; index < overlap; index++) {
        if (output[output.length - overlap + index] !== lines[index]) { same = false; break; }
      }
      if (same) break;
      overlap--;
    }
    output.push(...lines.slice(overlap));
  }
  return output.join('\n');
};

// TUI 把自己的界面装饰画在屏幕上，快照就把装饰一并收下：底部的模式状态栏、
// 「Thought for 2s (ctrl+o to expand)」这类折叠占位、转圈动画帧和它带的 token 计数。
// 它们每帧都在变（所以躲得过 driver 那道「屏幕文本没变就不发」的闸），对读者却是零信息量
// ——真实会话里这类行占终端全部非空行的 43%。去掉它们剩下的才是命令与输出。
// 每条都要窄到只认 TUI 自己画的那一行。这些规则作用在 agent 的真实输出上，宽一分就会
// 吃掉别人的日志：只匹配 `esc to interrupt` 的话，一句「press esc to interrupt the run」
// 的 README 摘录会整行消失；只匹配 `(ctrl+? to expand)` 结尾的话，`Compiled main.ts
// (ctrl+c to expand)` 这种真实编译输出会被当成折叠占位。
const terminalChromePattern = new RegExp([
  // 底部模式状态栏，形如
  // `⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt · ← for agents`。
  // 要求任意两个特征词同现，单独引用其中一句的正常输出因此不受影响。
  '^(?=(?:.*(?:esc to interrupt|shift\\+tab to cycle|bypass permissions|for agents)){2}).*$',
  // 折叠占位行，只有这两种形态：`Thought for 2s (ctrl+o to expand)`、`… +23 lines (…)`。
  '^\\s*(?:Thought for \\d+[smh]|…\\s*\\+\\d+ lines?)\\b.*\\(ctrl\\+[a-z] to (?:expand|toggle)\\)\\s*$',
  // 转圈动画帧：`✻ Seasoning… (2s · ⚒ 1.6k tokens)`。后面那个耗时括号是必需的——
  // 少了它，`* Building…`、`· 正在同步…` 这类真实进度行会一起被吃掉。
  '^\\s*[✢✳✶✻✽]\\s+\\S+…\\s*\\(\\d+[smh]',
  // Claude Code 的随机提示行：`⎿  Tip: Use /memory …`
  '^\\s*⎿\\s*Tip:'
].join('|'));

export const stripTerminalChrome = (text: string) => text.split('\n')
  .filter(line => !terminalChromePattern.test(line)).join('\n');
// 耗时只在「值得注意」时才占用标题里的一段位置。毫秒级和一两秒的步骤是绝大多数，
// 读者不会因为一条 1ms 改变任何判断，但每一条都会挤掉真正要读的命令。
const notableElapsedMs = 3_000;
export const traceElapsed = (startedAt?: string, completedAt?: string) => {
  if (!startedAt) return '';
  const start = Date.parse(startedAt);
  const end = completedAt ? Date.parse(completedAt) : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '';
  const milliseconds = end - start;
  if (milliseconds < notableElapsedMs) return '';
  const seconds = Math.round(milliseconds / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes >= 60) return minutes % 60 ? `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分` : `${Math.floor(minutes / 60)} 小时`;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
};
const firstValue = (value: unknown, keys: string[]): string | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  for (const candidate of Object.values(record)) {
    const nested = firstValue(candidate, keys);
    if (nested) return nested;
  }
  return undefined;
};

export const toolIcon = (kind: TraceToolKind) => ({
  command: 'command_outlined',
  read: 'file-link-text_outlined',
  edit: 'edit_outlined',
  search: 'search_outlined',
  web: 'web-card_outlined',
  git: 'code_outlined',
  test: 'doc-checklist_outlined',
  data: 'data-sheet_outlined',
  agent: 'robot_outlined',
  tool: 'setting_outlined'
}[kind]);

// 步骤是否失败、是否仍在执行。只看状态、命令和输出原文，不做脱敏：只要状态的地方（如判断还有没有工具没返回）
// 不必为每一步跑整套脱敏正则；toolPresentation 也用这一份，两处判断不会分叉。
const toolStatus = (entry: TraceEntry) => {
  const data = entry.data;
  const normalized = (String(data.name ?? data.title ?? '').trim() || '工具').toLowerCase();
  const command = typeof data.input === 'string' ? data.input.trim() : firstValue(data.input, ['command', 'cmd']);
  const status = String(data.status ?? (entry.type === 'tool_result' ? 'completed' : 'running')).toLowerCase();
  // grep / rg / find / test 这类命令「没有匹配」时以非零码退出，那是答案不是故障：
  // 命令属于这一类、输出里又没有报错字样时，不按失败算。
  const outputText = data.output === undefined ? '' : typeof data.output === 'string' ? data.output : JSON.stringify(data.output);
  const noMatchExit = /^(?:sudo\s+)?(?:grep|egrep|fgrep|rg|find|test|\[|diff|cmp)(?:\s|$)/.test(stripEnvAssignments(command ?? '').trim())
    || /^(?:grep|glob|search)$/.test(normalized);
  const benignNonZeroExit = /fail|error/.test(status) && noMatchExit
    && !/(?:error|fatal|denied|no such file|not found|cannot|can't|invalid|unrecognized|usage:|timed? ?out)/i.test(outputText);
  const failed = /fail|error|reject|cancel/.test(status) && !benignNonZeroExit;
  const running = /running|pending|started|in_progress/.test(status);
  return { failed, running };
};

export const toolPresentation = (entry: TraceEntry) => {
  const cached = toolPresentations.get(entry);
  if (cached && cached.type === entry.type && cached.data === entry.data && cached.timestamp === entry.timestamp) return cached.value;
  const value = presentTool(entry);
  toolPresentations.set(entry, { type: entry.type, data: entry.data, timestamp: entry.timestamp, value });
  return value;
};

const presentTool = (entry: TraceEntry) => {
  const data = entry.data;
  const name = String(data.name ?? data.title ?? '').trim() || '工具';
  const normalized = name.toLowerCase();
  const command = typeof data.input === 'string' ? data.input.trim() : firstValue(data.input, ['command', 'cmd']);
  const url = firstValue(data.input, ['url', 'href']);
  const path = firstValue(data.input, ['path', 'file_path', 'cwd']);
  const description = firstValue(data.input, ['description']) ?? (typeof data.description === 'string' ? data.description.trim() : undefined);
  let action = /^(?:tool|tool call)$/i.test(name) ? '工具调用' : name;
  let kind: TraceToolKind = 'tool';
  // 分类只看命令的第一段管道。`lark-cli im +chat-messages-list --help 2>&1 | head -60`
  // 这一步做的是查参数说明，末尾的 head 只是把输出截短；按整条命令匹配时那个 head 会把
  // 它判成「读取文件」，于是图标和分类名一起指向一件没发生的事。
  const haystack = `${normalized} ${stripEnvAssignments(command ?? '').split('|')[0] ?? ''}`;
  if (/\b(?:apply_patch|patch|edit|write|replace|create_file)\b/.test(haystack)) { action = '修改文件'; kind = 'edit'; }
  else if (/\b(?:read|cat|head|tail|sed\s+-n|open_file)\b/.test(haystack)) { action = '读取文件'; kind = 'read'; }
  else if (/\b(?:rg|grep|find|search|glob|query)\b/.test(haystack)) { action = '搜索内容'; kind = 'search'; }
  else if (url || /\b(?:browser|web|fetch|curl|wget|open_url)\b/.test(haystack)) { action = '访问网页'; kind = 'web'; }
  else if (/\bgit\b/.test(haystack)) { action = 'Git 操作'; kind = 'git'; }
  else if (/\b(?:vitest|jest|pytest|go\s+test|pnpm\s+test|npm\s+test|yarn\s+test)\b/.test(haystack)) { action = '运行测试'; kind = 'test'; }
  else if (/\b(?:sqlite|sql|database|postgres|mysql)\b/.test(haystack)) { action = '查询数据'; kind = 'data'; }
  else if (/\b(?:agent|spawn|delegate|group\s+(?:self|peers|messages|send|wait))\b/.test(haystack)) { action = 'Agent 协作'; kind = 'agent'; }
  else if (command || /shell|bash|terminal|exec|command/.test(normalized)) { action = '运行命令'; kind = 'command'; }
  // 文件路径留最后两段：`/home/user/.claude/skills/lark-shared/SKILL.md` 前面那几层目录
  // 对聊天里的读者没有可操作性，却占掉标题一大半，把文件名挤到截断线外。留两段而不是
  // 只留文件名，是因为 `SKILL.md`、`index.ts` 这类名字在一个仓库里能有几十份，
  // 上一层目录往往正是区分它们的那一段。完整路径仍由展开区的输入保留。
  // 只削文件，不削目录——cwd 的最后一段是它唯一的内容，削成 `repo` 就什么都没剩下。
  const filePath = firstValue(data.input, ['path', 'file_path']);
  const shortPath = path && path === filePath
    ? path.split('/').filter(Boolean).slice(-2).join('/') || path
    : path;
  const fullDetail = redactTraceText(command ?? url ?? shortPath ?? (/^(?:tool|tool call)$/i.test(name) ? '' : name));
  const detail = truncateInline(stripEnvAssignments(fullDetail));
  // 标题已经完整展示了唯一的输入字段时，展开区里的「输入」只是把同一条内容再用
  // JSON 包一层：三行括号讲一件标题上已经写着的事。只有输入里还有标题没覆盖的字段，
  // 或标题被截断（fullDetail !== detail）时，展开才有内容可看。
  //
  // 字段名必须在白名单内，因为隐藏输入会连字段名一起隐藏。cwd 就是反例：
  // `{cwd:'/srv/repo'}` 的标题是「运行命令 /srv/repo」，把工作目录读成了被执行的命令，
  // 此时那层 JSON 是唯一能说清「这是 cwd」的东西，不能省。
  const inputEntries = data.input && typeof data.input === 'object' && !Array.isArray(data.input)
    ? Object.entries(data.input as Record<string, unknown>)
    : [];
  const soleEntry = inputEntries.length === 1 ? inputEntries[0]! : undefined;
  const titleCoversInput = Boolean(fullDetail) && fullDetail === detail && (
    typeof data.input === 'string'
      ? redactTraceText(data.input.trim()) === fullDetail
      : Boolean(soleEntry) && selfEvidentInputKeys.has(soleEntry![0])
        && typeof soleEntry![1] === 'string' && redactTraceText((soleEntry![1] as string).trim()) === fullDetail
  );
  // 判定必须落在 fullDetail 实际取到的那个值上，不能各查各的：firstValue 先扫顶层再递归，
  // `{cwd:'/srv/repo', args:{file_path:'a.ts'}}` 会让 path 取到 cwd、而独立查一次
  // ['path','file_path'] 递归到 a.ts 判成 true，标题就退化成一个裸的 /srv/repo。
  const selfEvidentDetail = Boolean(command || url || (path && path === firstValue(data.input, ['path', 'file_path'])));
  const { failed, running } = toolStatus(entry);
  // 步骤标题只用人话：英文的工具描述（"Search for … in home directory"）不进标题，
  // 中文描述保留——它比「分类 + 命令」更能说清这一步在做什么。
  const readableDescription = description && /[\u4e00-\u9fff]/.test(description) ? description : undefined;
  return {
    kind,
    action: redactTraceText(action),
    description: readableDescription ? redactTraceText(readableDescription) : undefined,
    detail,
    statusLabel: failed ? '失败' : running ? '执行中' : '已完成',
    statusColor: failed ? 'yellow' : running ? 'orange' : 'green',
    // 普通的工具失败不用醒目颜色：任务真的失败时有红色标题栏，步骤级的失败只是过程。
    indicatorColor: failed ? 'grey' : running ? 'trace_running' : 'trace_success',
    elapsed: traceElapsed(data.startedAt ?? entry.timestamp, running ? undefined : data.completedAt ?? entry.timestamp),
    selfEvidentDetail,
    fullDetail,
    titleCoversInput,
    // 顺序不能反：redactTraceValue 里那条「字段名命中就整值替换」的规则（sensitiveTraceKey）
    // 只在对象形态下生效。先拍成文本再脱敏的话，它就退化成纯文本正则——而文本正则的值形状
    // 停在第一个空白或逗号处，`{password:'S3cret Pass Phrase'}` 会漏出 `Pass Phrase`，
    // 数组形态的 `{access_token:[...]}` 会漏掉除第一个以外的全部元素。
    input: truncate(readableInput(redactTraceValue(data.input)), 250),
    output: truncateTrace(data.output, 450)
  };
};

type ToolPresentation = ReturnType<typeof presentTool>;

// 一次渲染里同一步骤会被分组、状态、计数和面板反复取呈现（每次都要跑整套脱敏正则）；按条目缓存结果。
// 条目在 compactTraceEntries 结束后不再被改写，缓存仍核对 type/data/timestamp，任何一个换了就重算。
const toolPresentations = new WeakMap<TraceEntry, { type: TraceEntry['type']; data: TraceEntry['data']; timestamp: string; value: ToolPresentation }>();
// 一句话说清这一步在做什么：中文描述优先，其次是「分类：关键对象」（运行命令：bytedcli babi bill cost list），
// 对象说不清自己时只写分类名。与 toolPanel 的标题同一套取舍，只是不转义——调用方各自按落点转义。
export const toolHeadline = (tool: ToolPresentation) => tool.description
  || (tool.selfEvidentDetail && tool.detail ? `${tool.action}：${tool.detail}` : tool.action);

// 步骤的计数与单位：「运行命令 31 次、读文件 12 个」。
export const toolKindCount: Record<TraceToolKind, [label: string, unit: string]> = {
  command: ['运行命令', '次'], read: ['读文件', '个'], edit: ['改文件', '个'], search: ['搜索', '次'], web: ['联网', '次'],
  git: ['Git 操作', '次'], test: ['运行测试', '次'], data: ['查询数据', '次'], agent: ['Agent 协作', '次'], tool: ['调用工具', '次']
};

// 一组步骤里次数最多的那类动作加次数（并列时取先出现的）：「运行命令 23 次」。
export const dominantKindCount = (tools: ToolPresentation[]) => {
  const counts = new Map<TraceToolKind, number>();
  for (const tool of tools) counts.set(tool.kind, (counts.get(tool.kind) ?? 0) + 1);
  const [kind, count] = [...counts].reduce((best, item) => item[1] > best[1] ? item : best);
  return `${toolKindCount[kind][0]} ${count} ${toolKindCount[kind][1]}`;
};

// 最终没有恢复的失败：同一阶段里后面重试了同一个操作（同类、同命令或对象）并成功的才算恢复。
// 只看同类不行：git push 失败后 git status 成功，不能把推送失败藏掉。
// 与 toolPresentation 里的「无匹配退出不算失败」合在一起，就是卡上「有失败」的全部来源。
const sameOperation = (a: ToolPresentation, b: ToolPresentation) =>
  a.kind === b.kind && a.action === b.action && a.fullDetail === b.fullDetail && a.description === b.description;

export const unresolvedFailureFlags = (tools: ToolPresentation[]) => tools.map((tool, index) =>
  tool.statusLabel === '失败' && !tools.slice(index + 1).some(next => sameOperation(tool, next) && next.statusLabel === '已完成'));
export const groupToolEntries = (group: TraceGroup) => group.actions.filter(entry => entry.type === 'tool_call' || entry.type === 'tool_result');

export const toolKindLabel: Record<TraceToolKind, string> = {
  command: '命令', read: '读文件', edit: '改文件', search: '搜索', web: '网页',
  git: 'Git', test: '测试', data: '数据', agent: '协作', tool: '工具'
};

// 标题整行加粗；文本自带 * 时不包，免得和它自己的 Markdown 拼出一串字面星号。
export const strong = (markdown: string) => markdown.includes('*') ? markdown : `**${markdown}**`;

/** 与过程卡共用脱敏后的旁白和工具摘要，不暴露 thinking 或终端原文；返回值已转义，可直接拼进卡片 markdown。 */
export function busyProgressSummary(events: AgentEvent[]): { phase: string; latest: string } {
  const entries = compactTraceEntries(events);
  const narrative = entries.filter(entry => entry.type === 'text' && entry.data.role !== 'user').at(-1);
  const tool = entries.filter(entry => entry.type === 'tool_call' || entry.type === 'tool_result').at(-1);
  return { phase: narrative?.data.text ? escapeCardInline(truncateInline(redactTraceText(String(narrative.data.text)), 200)) : '正在执行',
    latest: tool ? escapeCardInline(truncateInline(toolHeadline(toolPresentation(tool)), 200)) : '暂无可见步骤' };
}

// 「执行中」即 statusLabel 的判定：没失败且状态像在跑。
export const hasUnresolvedToolCalls = (events: AgentEvent[]) => compactTraceEntries(events).some(entry => {
  if (entry.type !== 'tool_call' && entry.type !== 'tool_result') return false;
  const { failed, running } = toolStatus(entry);
  return !failed && running;
});
