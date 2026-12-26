import type { TraceEntry, LarkCardElement, TraceGroup } from './renderer-errors.js';
import { toolIcon, toolKindLabel } from './tool-kind.js';
import {
  toolPresentation,
  toolPanelDetails,
  mergeTerminalFrames,
  stripTerminalChrome,
  truncateInline,
  groupToolEntries,
  unresolvedFailureFlags,
  dominantKindCount,
  toolHeadline,
  traceElapsed,
  strong
} from './tool-presentation.js';
import { redactTraceText } from '../../platform/secret-redaction.js';
import { collapsiblePanel, textFence, escapeCardInline } from '../../bots/card/card-elements.js';
import { truncateTrace } from './trace-redact.js';

type StageRecord = { kind: 'tool'; entry: TraceEntry } | { kind: 'terminal'; entries: TraceEntry[]; text: string };

// 终端回显不是工具调用。把每一条 raw_terminal 都套成工具，会得到一排完全相同、
// 零信息量的「运行命令 · terminal」标题，真正的输出反而被压进折叠层——一次翻页拉取
// 就是 18 个同名面板。连续回显合并成一段终端输出，由一个折叠面板承载全部内容。
const stageRecords = (actions: TraceEntry[], keepScreenFallback = false): StageRecord[] => {
  const records: StageRecord[] = [];
  // 屏幕流是兜底，不是第二份执行记录。pty-driver 同时发两路：transcript 解析出的
  // 结构化 tool_call/tool_result，和「永不丢」的整屏快照（driver.ts:42-48）。两路讲的是
  // 同一批事实——一次 Bash 调用，结构化那份是命令加结果两行，屏幕那份是几十帧带 TUI
  // 边框的重绘。同一个阶段里两者都在时只留结构化的那份；阶段里一个工具记录都没有
  // （transcript 缺席或中途断开）时仍然渲染屏幕流，否则那个阶段会变成一片空白。
  const hasStructuredTools = actions.some(entry => entry.type === 'tool_call' || entry.type === 'tool_result');
  // 例外：任务已经收尾，工具却还停在「执行中」——结果永远不会来了。CLI 崩了、卡在交互
  // 授权、鉴权失败都是这个形状，而结构化记录此时只有一行「执行中」，一个字的原因都没有。
  // 屏幕上那几行是唯一说得清原因的东西，这时必须留。运行态不走这条：那时「还没拿到结果」
  // 是正常的，留下屏幕流就等于把 TUI 录像原样搬回卡片。
  const awaitingResultForever = keepScreenFallback && actions.some(entry =>
    (entry.type === 'tool_call' || entry.type === 'tool_result')
    && toolPresentation(entry).statusLabel === '执行中');
  for (const entry of actions) {
    if (entry.type === 'raw_terminal') {
      if (hasStructuredTools && !awaitingResultForever) continue;
      // PTY 每吐一个提示符就是一条纯空白回显。它们不值得占一个面板，也不该被算进条数。
      if (!String(entry.data.text ?? '').trim()) continue;
      const last = records.at(-1);
      if (last?.kind === 'terminal') last.entries.push(entry);
      else records.push({ kind: 'terminal', entries: [entry], text: '' });
      continue;
    }
    if (entry.type === 'tool_call' || entry.type === 'tool_result') records.push({ kind: 'tool', entry });
  }
  // 合并、脱敏和去装饰都在这里做完，面板只负责显示。整屏快照里可能一行正文都没有
  // （一屏全是状态栏和转圈动画），那样的记录不能留下一个点开是空的折叠箭头。
  //
  // 拼完再脱敏，不能逐条脱敏后拼接：stderr 是逐行发事件的，一份多行私钥必然被切成多条，
  // 逐条脱敏时只有带 BEGIN 标记的那条被替换，密钥体所在的几条一个规则都不命中，会原样
  // 进群消息。代价是一条含 BEGIN 字样、又没等到 END 的输出会把后面的内容一起吞成
  // [REDACTED_PRIVATE_KEY]——宁可让读者去 Web 看全文，不能漏密钥。
  return records.filter(record => {
    if (record.kind !== 'terminal') return true;
    // 先滤装饰再合并，顺序不能反：破坏帧间重叠的正是那几行每帧都在变的装饰（转圈动画、
    // 带秒数的状态栏）。它们留在帧里时，新帧与尾部的重叠会掉到 0，整屏被原样再追加一遍
    // ——合并等于没做。实测同一块屏幕的 5 帧，先合并后滤会让正文重复 5 次。
    record.text = redactTraceText(mergeTerminalFrames(
      record.entries.map(entry => stripTerminalChrome(String(entry.data.text ?? '')))
    )).trim();
    return Boolean(record.text);
  });
};

// 头尾都要保留：命令回显和第一条报错在开头，当前进度在结尾，中间是翻页噪声。
// 只留尾部会让「FAIL src/critical.test.ts」这类只出现一次的关键行彻底消失。
const terminalHeadLimit = 300;

const terminalTailLimit = 600;
// 被掐掉的中间段里，报错行和翻页噪声不等权：一整屏 PASS 里那一行 FAIL 是读者
// 唯一要读的东西，按字符位置一起丢掉，卡上就只剩「1 failed」而看不到失败在哪。
const terminalAlertPattern = /(?:\bFAIL(?:ED)?\b|\bERROR\b|\bTraceback\b|\bpanic:|error:)/i;
const terminalAlertLimit = 5;
const clipTerminalText = (text: string) => {
  if (text.length <= terminalHeadLimit + terminalTailLimit) return text;
  const middle = text.slice(terminalHeadLimit, text.length - terminalTailLimit);
  const alerts = middle.split('\n').map(line => line.trim())
    .filter(line => terminalAlertPattern.test(line)).slice(0, terminalAlertLimit);
  const notice = alerts.length
    ? `…（已省略中间 ${middle.length} 个字符，其中的报错行保留如下）`
    : `…（已省略中间 ${middle.length} 个字符）`;
  return [text.slice(0, terminalHeadLimit), notice, ...alerts, text.slice(-terminalTailLimit)].join('\n');
};
const terminalPanel = (record: Extract<StageRecord, { kind: 'terminal' }>, index: string | number, margin = '0px 0px 0px 20px'): LarkCardElement => {
  const clipped = clipTerminalText(record.text);
  return collapsiblePanel(`trace_tool_${index}`, {
    tag: 'markdown',
    // 不写条数：合并去重之后它与面板里实际有多少内容再无关系。40 帧同一块屏幕会
    // 合并成几行，标题却写着「40 条」，读者会以为剩下的被省略了。
    content: '终端输出',
    text_size: 'notation',
    icon: { tag: 'standard_icon', token: toolIcon('command'), color: 'grey' }
  }, [{ tag: 'markdown', content: textFence(clipped), text_size: 'notation', margin: '0px' }], { margin, iconSize: '12px 12px' });
};
const stageRecordPanel = (record: StageRecord, index: string | number, margin = '0px 0px 0px 20px'): LarkCardElement =>
  record.kind === 'terminal' ? terminalPanel(record, index, margin) : toolPanel(record.entry, index, margin);

const toolPanel = (entry: TraceEntry, index: string | number, margin = '0px 0px 0px 20px'): LarkCardElement => {
  const tool = toolPresentation(entry);
  // 标题写这一步实际做的事：优先用工具自带的描述，其次用命令、URL 或文件路径这类
  // 自己就能说清自己的值。分类名（「运行命令」「搜索内容」）退到兜底位置——左边的图标
  // 已经表达了分类，再用四个汉字复述一遍，只会把唯一有信息量的那段挤到后半行。
  //
  // 只有自解释的值才能独占标题。cwd 是反例：它和 file_path 会被归并成同一个 detail，
  // 但语义相反，裸着放进标题时 `{cwd:'/srv/repo'}` 会被读成「执行了 /srv/repo」，
  // 此时「运行命令」这四个字正是唯一能说清那是工作目录的东西。
  const description = tool.description ? escapeCardInline(truncateInline(tool.description, 72)) : '';
  const detail = escapeCardInline(tool.detail || '');
  const action = escapeCardInline(truncateInline(tool.action, 72));
  const headline = description || (tool.selfEvidentDetail && detail ? `${action}：${detail}` : action);
  // 描述已经用人话说清这一步在做什么，后面再拼一段命令只是把同一件事用机器语言重讲，
  // 而它通常比描述长得多——标题被撑成两行，真正要读的那半句反倒退到第一行末尾。
  // 命令不会丢：它就在展开区的输入里。没有描述时命令仍要留在标题上，那时它是唯一线索。
  const detailSuffix = detail && !tool.selfEvidentDetail && !description ? `　<font color='grey'>${detail}</font>` : '';
  const elapsedSuffix = tool.elapsed ? `　<font color='grey'>${tool.elapsed}</font>` : '';
  // 成功是默认预期。每条都点一个绿灯，等于把「没有异常」重复 N 遍，
  // 还会让真正需要人看的那一个失败灯淹在同色的一排里。只有失败和执行中值得占这个位置。
  const stateLamp = tool.indicatorColor === 'trace_success' ? '' : `<font color='${tool.indicatorColor}'>●</font>　`;
  // 零参工具的 input 会被序列化成 `{}`，那是个真值但没有内容——展开只会看到一对括号。
  // titleCoversInput 的前提是「标题上写的就是那个唯一的输入字段」。description 占了标题
  // 时这个前提不成立，必须把输入放出来——否则 `{command:'pnpm install'}` 配一句「安装依赖」
  // 会让命令既不在标题也不在展开区，上面那句「命令就在展开区的输入里」会落空。
  const { input, output, titleCoversInput } = toolPanelDetails(entry, tool);
  const showInput = Boolean(input) && !['{}', '[]'].includes(input)
    && (!titleCoversInput || Boolean(description));
  const parts: Array<{ label: string; text: string }> = [];
  // 标题被截断且没有输入区兜底时，展开区必须还能拿到完整命令。
  if (tool.fullDetail && tool.fullDetail !== tool.detail && !showInput) parts.push({ label: '完整内容', text: tool.fullDetail });
  if (showInput) parts.push({ label: '输入', text: input });
  if (output) parts.push({ label: '结果', text: output });
  // 只有一段内容时省掉标签：面板标题已经说明这是哪个工具，一个「结果」字样只多占一行。
  const sections = parts.map(part => {
    const fenced = textFence(part.text);
    return parts.length > 1 ? `${part.label}\n\n${fenced}` : fenced;
  });
  const title = {
    tag: 'markdown',
    content: `${stateLamp}${headline}${detailSuffix}${elapsedSuffix}`,
    text_size: 'notation',
    icon: { tag: 'standard_icon', token: toolIcon(tool.kind), color: 'grey' }
  };
  // 没有可展开内容时不给折叠面板：一个点开只显示「暂无内容」的箭头是空承诺。
  // 正在执行、还没拿到结果的工具本来就只有标题这一行信息，直接平铺即可。
  if (!sections.length) return { ...title, element_id: `trace_tool_${index}`, margin };
  return collapsiblePanel(`trace_tool_${index}`, title,
    sections.map(content => ({ tag: 'markdown', content, text_size: 'notation', margin: '0px' })), { margin, iconSize: '12px 12px' });
};

export const traceGroups = (entries: TraceEntry[]): TraceGroup[] => {
  const groups: TraceGroup[] = [];
  let narratives: TraceEntry[] = [];
  let actions: TraceEntry[] = [];
  const flush = () => {
    if (narratives.length || actions.length) groups.push({ narratives, actions });
    narratives = [];
    actions = [];
  };
  for (const entry of entries) {
    if (entry.type === 'thinking' || entry.type === 'text') {
      if (actions.length) flush();
      narratives.push(entry);
      continue;
    }
    actions.push(entry);
  }
  flush();
  return groups;
};

// 没有 Agent 旁白的阶段（PTY 版 Agent 很少上报中间旁白）：148 步的任务展开后只有 1 行，什么也看不出来。
// 结束后按「工具类别」自动分段，每段的标题写类别和第一个操作对象；运行中仍是一个阶段，当前阶段本来就在滚动。
export const splitGroupByToolKind = (group: TraceGroup): TraceGroup[] => {
  if (group.narratives.length) return [group];
  const kinds = [...new Set(groupToolEntries(group).map(entry => toolPresentation(entry).kind))];
  if (kinds.length < 2) return [group];
  const parts: TraceGroup[] = kinds.map(() => ({ narratives: [], actions: [] }));
  for (const entry of group.actions) {
    const isTool = entry.type === 'tool_call' || entry.type === 'tool_result';
    parts[isTool ? kinds.indexOf(toolPresentation(entry).kind) : 0]!.actions.push(entry);
  }
  return parts;
};

/** 阶段面板的状态与计数。只算最终没有恢复的失败：失败后同类调用成功的不算。 */
const stageStatus = (tools: Array<ReturnType<typeof toolPresentation>>) => {
  const failed = unresolvedFailureFlags(tools).filter(Boolean).length;
  const succeeded = tools.filter(item => item.statusLabel === '已完成').length;
  const running = tools.filter(item => item.statusLabel === '执行中').length;
  const status = failed > 0 && succeeded > 0
    ? { label: '有失败', color: 'grey' }
    : failed > 0
      ? { label: '失败', color: 'grey' }
      : running > 0 ? { label: '执行中', color: 'trace_running' }
      : { label: '已完成', color: 'green' };
  return { ...status, failed, succeeded, running };
};

export const historyGroupPanel = (
  group: TraceGroup,
  index: number,
  showElapsed = false,
  expanded = false,
  keepScreenFallback = false,
  compact = false
): LarkCardElement => {
  const records = compact ? [] : stageRecords(group.actions, keepScreenFallback);
  const tools = compact ? groupToolEntries(group) : records.flatMap(record => record.kind === 'tool' ? [record.entry] : []);
  const statuses = tools.map(entry => toolPresentation(entry));
  const { failed: failedCount, succeeded: succeededCount, running: runningCount, ...status } = stageStatus(statuses);
  const hasFailed = failedCount > 0;

  const assistantNarrative = [...group.narratives].reverse().find(entry => entry.type === 'text');
  const narrativeText = assistantNarrative?.data.text ? redactTraceText(String(assistantNarrative.data.text)).trim() : '';

  const primaryTool = statuses[0];
  // 阶段标题是收起态唯一露出来的一行，它要回答的是「这一步在干什么」，不是「敲了什么命令」。
  // Agent 自己的旁白最好，其次是工具自带的描述——真实会话里 86–94% 的工具调用都带着一句
  // 中文描述（「拉取群内 9月8日以来的全部消息」），此前却一直被跳过，标题退化成
  // 「读取文件 · lark-cli im +chat-messages-list --chat-id oc_f34138…」：分类名重复了左边的
  // 图标，命令被截断在参数中间，三个不同的阶段因此渲染出三行几乎一样的标题。
  // 命令留在展开区，那里才是查细节的地方。
  // 没有旁白、又有多步的阶段，写这一组里次数最多的那类动作和次数：「运行命令 23 次」。
  // 第一条命令原文说不清整组在做什么；只有一步时才用那一步自己的标题。
  const mainTitle = narrativeText
    || (statuses.length > 1 ? dominantKindCount(statuses) : primaryTool ? toolHeadline(primaryTool) : '')
    || ((compact ? stageRecords(group.actions, keepScreenFallback) : records).some(record => record.kind === 'terminal') ? '终端输出' : '')
    || (group.narratives.some(e => e.type === 'thinking') ? '分析与规划' : '执行过程');

  const first = group.narratives[0] ?? group.actions[0];
  const last = group.actions.at(-1) ?? group.narratives.at(-1);
  const elapsed = showElapsed ? traceElapsed(first?.data.startedAt ?? first?.timestamp, last?.data.completedAt ?? last?.timestamp) : '';

  const preview = escapeCardInline(truncateInline(mainTitle, 92));
  const elapsedSuffix = elapsed ? `　<font color='grey'>${elapsed}</font>` : '';
  // 成功是默认预期，不需要标注。一次顺利的执行会有五个阶段，五个绿点「已完成」
  // 只是在重复「没有异常」这件事，同时把失败的那一个淹掉。
  const stateSuffix = status.label === '已完成' ? '' : `　<font color='${status.color}'>● ${status.label}</font>`;
  const headerTitle = `${preview}${elapsedSuffix}${stateSuffix}`;

  // 精简模式：阶段只留一行，不渲染任何工具/终端面板。左边的图标说明这个阶段结束了没有、
  // 是不是整段失败，耗时单独一列靠右，旁白长了折行也不会把耗时挤到下一行开头。
  // 部分步骤失败（通常是失败后重试成功）仍按原样标「有失败」：图标只区分「整段失败」。
  if (compact) {
    const allFailed = hasFailed && succeededCount === 0 && runningCount === 0;
    const suffix = status.label === '有失败' || status.label === '执行中' ? stateSuffix : '';
    return {
      tag: 'column_set', element_id: `trace_group_${index}`, flex_mode: 'none', horizontal_spacing: '8px', margin: '0px',
      columns: [
        { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'top', elements: [{
          tag: 'markdown', content: `${preview}${suffix}`, text_size: 'notation', margin: '0px',
          icon: allFailed
            ? { tag: 'standard_icon', token: 'close_outlined', color: 'grey' }
            : { tag: 'standard_icon', token: 'done_outlined', color: 'grey' }
        }] },
        ...(elapsed ? [{ tag: 'column', width: 'auto', vertical_align: 'top', elements: [
          { tag: 'markdown', content: `<font color='grey'>${elapsed}</font>`, text_size: 'notation', margin: '0px' }
        ] }] : [])
      ]
    };
  }

  let actionElements: LarkCardElement[] = [];
  // 单条记录（一个工具、或一段合并后的终端输出）直接摊平：阶段本身已经是一层折叠，
  // 再套一层意味着读者要点三次才能看到内容。
  if (records.length === 1) {
    const panel = stageRecordPanel(records[0]!, `${index}_0`, '0px');
    // 无内容的工具已经是一行纯文本，没有 header/elements 可以摊平。
    actionElements = panel.tag === 'collapsible_panel' ? [{
      tag: 'interactive_container',
      element_id: panel.element_id,
      behaviors: [],
      has_border: false,
      padding: '0px',
      margin: '0px',
      direction: 'vertical',
      vertical_spacing: '4px',
      elements: [
        panel.header.title,
        ...panel.elements
      ]
    }] : [panel];
  } else if (records.length) {
    actionElements = records.map((record, actionIndex) => stageRecordPanel(record, `${index}_${actionIndex}`));
  } else if (narrativeText) {
    actionElements = [{
      tag: 'markdown',
      content: escapeCardInline(truncateTrace(narrativeText, 1_500)),
      text_size: 'notation',
      margin: '0px'
    }];
  } else if (group.narratives.some(e => e.type === 'thinking')) {
    actionElements = [{
      tag: 'markdown',
      content: "<font color='grey'>内部分析已完成</font>",
      text_size: 'notation',
      margin: '0px'
    }];
  }

  // 一个阶段可能什么都没留下：纯空白终端回显被跳过，又没有叙述或思考。
  // 折叠面板在这种时候只是一个点开是空的箭头，直接退化成标题行。
  if (!actionElements.length) {
    return { tag: 'markdown', element_id: `trace_group_${index}`, content: headerTitle, text_size: 'notation', margin: '0px' };
  }

  return collapsiblePanel(`trace_group_${index}`, { tag: 'markdown', content: headerTitle, text_size: 'notation' }, actionElements,
    { expanded, verticalSpacing: '2px', padding: '2px 0px 0px 0px' });
};

const shanghaiClockFormat = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

const shanghaiClock = (at: string): string | undefined => {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? undefined : shanghaiClockFormat.format(date);
};
export const currentRunningStagePanel = (group: TraceGroup, index: number, showFallbackTitle = true, compact = false, lastActivityAt?: string): LarkCardElement => {
  const records = compact ? [] : stageRecords(group.actions);
  const tools = compact ? groupToolEntries(group) : records.flatMap(record => record.kind === 'tool' ? [record.entry] : []);
  const assistantNarrative = [...group.narratives].reverse().find(entry => entry.type === 'text');
  const narrativeText = assistantNarrative?.data.text ? redactTraceText(String(assistantNarrative.data.text)).trim() : '';

  const toolPresentations = tools.map(toolPresentation);
  const primaryTool = toolPresentations[0];

  // 精简模式下旁白截断放宽到 200：工具行不再展示，旁白是这一阶段唯一的可读信息。
  const narrativeLimit = compact ? 200 : 92;
  // 没有旁白时用工具自带的描述，再没有才落到分类名。detail 不参与：它就是紧挨着的那行
  // 工具摘要的内容，再拼一次等于同一条命令连着出现两行。
  const currentTitle = narrativeText
    ? truncateInline(narrativeText, narrativeLimit)
    : (primaryTool ? truncateInline(toolHeadline(primaryTool), 92) : '正在执行…');

  const { failed: failedCount, ...status } = stageStatus(toolPresentations);
  const hasFailed = failedCount > 0;

  const statusSuffix = hasFailed
    ? `　<font color='${status.color}'>● ${status.label}</font>`
    : '';

  const elements: LarkCardElement[] = [];
  if (compact) {
    // 精简模式不展开工具，当前阶段回答三件事：这一阶段在做什么（旁白）、此刻在做哪一步
    // （最新一个工具的描述）、到目前为止做了哪些事（按类型计数）。真实任务里一个阶段常常
    // 连跑几十次工具，只有旁白和总数时，这块在整个阶段里一动不动，看起来像卡住了。
    // 没有旁白时标题直接用最新一步——取第一步同样会让标题定格。
    const latest = toolPresentations.at(-1);
    const latestHeadline = latest ? toolHeadline(latest) : '';
    const title = narrativeText
      ? truncateInline(narrativeText, narrativeLimit)
      : latestHeadline ? truncateInline(latestHeadline, 92) : '正在执行…';
    // 图标由 service 按卡片状态换成加载动图或等待标识；这里放的是没有动图时的兜底。
    elements.push({
      tag: 'column_set', element_id: 'current_head', flex_mode: 'none', horizontal_spacing: '8px', margin: '0px',
      columns: [
        { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'top', elements: [{
          tag: 'markdown', element_id: 'current_title', content: strong(escapeCardInline(title)), text_size: 'normal', margin: '0px',
          icon: { tag: 'standard_icon', token: 'loading_outlined', color: 'blue' }
        }] }
      ]
    });
    // 缩进与标题文字对齐（让出标题前的图标）。
    const indent = '0px 0px 0px 20px';
    if (narrativeText && latest) {
      const step = escapeCardInline(truncateInline(latestHeadline, 72));
      elements.push({
        tag: 'markdown', element_id: 'current_now', text_size: 'notation', margin: indent,
        content: latest.statusLabel === '失败'
          ? `<font color='grey'>失败：${step}</font>`
          : `<font color='grey'>${latest.statusLabel === '执行中' ? '正在' : '最近一步'}：${step}</font>`
      });
    }
    // 终端回显不算步骤：它只是屏幕流，不是结构化工具调用。
    if (tools.length > 0) {
      const counts = new Map<string, number>();
      for (const tool of toolPresentations) counts.set(toolKindLabel[tool.kind], (counts.get(toolKindLabel[tool.kind]) ?? 0) + 1);
      const chips = [...counts].map(([label, count]) => `<text_tag color='neutral'>${label} ${count}</text_tag>`);
      if (failedCount > 0) chips.push(`<text_tag color='neutral'>失败 ${failedCount}</text_tag>`);
      elements.push({ tag: 'markdown', element_id: 'current_steps', content: chips.join(' '), text_size: 'notation', margin: indent });
    }
    const activityClock = lastActivityAt ? shanghaiClock(lastActivityAt) : undefined;
    if (activityClock) {
      elements.push({
        tag: 'markdown',
        element_id: 'current_activity',
        text_size: 'notation',
        margin: indent,
        content: `<font color='grey'>最近活动 ${activityClock}</font>`
      });
    }
    return {
      tag: 'interactive_container',
      element_id: `trace_group_${index}`,
      behaviors: [],
      has_border: false,
      padding: '0px',
      margin: '0px',
      direction: 'vertical',
      vertical_spacing: '4px',
      elements
    };
  }
  const omitFallbackTitle = !showFallbackTitle && !narrativeText && !primaryTool && records.length > 0;
  if (!omitFallbackTitle) {
    elements.push({
      tag: 'markdown',
      element_id: 'current_title',
      // 「Agent 此刻在做什么」是运行态卡片的信息主体，用正文字号；
      // 用 notation 会让最该读的一行成为卡上最小的字。
      content: `${escapeCardInline(currentTitle)}${statusSuffix}`,
      text_size: 'normal',
      margin: '0px'
    });
  }

  for (let actionIndex = 0; actionIndex < records.length; actionIndex++) {
    elements.push(stageRecordPanel(records[actionIndex]!, `${index}_${actionIndex}`, '0px'));
  }

  return {
    tag: 'interactive_container',
    element_id: `trace_group_${index}`,
    behaviors: [],
    background_style: 'current_bg',
    has_border: false,
    corner_radius: '8px',
    padding: '8px 10px 8px 10px',
    margin: '0px',
    direction: 'vertical',
    vertical_spacing: '4px',
    elements
  };
};

// 失败卡上最该讲清的是失败在哪一步。任务事件里没有任务级的失败原因，这里能给的只有
// 执行记录里最后一个失败的步骤——它之后可能已经重试成功，所以标题写「最后失败的步骤」，
// 不写「失败原因」。报错行按终端的报错规则挑，挑不到就用输出的最后一行。
// service 只在失败卡上放这一块，其余终态丢弃。
export const failureStepElement = (entry: TraceEntry): LarkCardElement => {
  const tool = toolPresentation(entry);
  const output = entry.data.output === undefined ? '' : typeof entry.data.output === 'string' ? entry.data.output : JSON.stringify(entry.data.output);
  const lines = redactTraceText(output).split('\n').map(line => line.trim()).filter(Boolean);
  const alertLine = [...lines].reverse().find(line => terminalAlertPattern.test(line));
  const errorLine = alertLine ?? lines.at(-1);
  const code = (text: string) => `\`${escapeCardInline(text).replaceAll('`', "'")}\``;
  const headline = toolHeadline(tool);
  const facts = [
    // 标题已经是这条命令/路径本身时不再重复一遍。
    tool.selfEvidentDetail && tool.detail && !headline.includes(tool.detail) ? code(tool.detail) : '',
    tool.elapsed,
    errorLine ? `${alertLine ? '报错' : '输出末行'} ${code(truncateInline(errorLine, 120))}` : ''
  ].filter(Boolean).join(' · ');
  return {
    tag: 'interactive_container', element_id: 'failure_step', behaviors: [], background_style: 'failure_bg',
    has_border: false, corner_radius: '8px', padding: '8px 10px 8px 10px', margin: '0px', direction: 'vertical', vertical_spacing: '2px',
    elements: [
      {
        tag: 'markdown', content: strong(`最后失败的步骤：${escapeCardInline(truncateInline(headline, 72))}`), text_size: 'normal', margin: '0px',
        icon: { tag: 'standard_icon', token: 'warning_outlined', color: 'red' }
      },
      ...(facts ? [{ tag: 'markdown', content: facts, text_size: 'notation', margin: '0px 0px 0px 20px' }] : [])
    ]
  };
};

export const traceOmissionElement = (omittedGroupCount: number, margin: string): LarkCardElement => ({
  tag: 'markdown', element_id: 'trace_omission',
  content: `<font color='grey'>另有 ${omittedGroupCount} 个更早阶段未展示。</font>`,
  text_size: 'notation', margin
});

// 待审批的卡上，读者只需要知道两件事：要批的是什么、去哪批。
// 这里原先在这两件事之前还压着一个「高风险待确认」标签和一行「任务已暂停，需要人工
// 确认」——连同卡片顶部的橙色色带和状态行里的「等待审批」，同一件事被说了四遍，
// 而真正要批的那个操作被挤到第三行。
//
// 剩下的只有「要批的是什么」。「去哪批」这一层说不准：带按钮的审批卡要 workflows 已装配
// 且 runtime 实现了 resolvePermission / getPendingPermissions 才会发出来
// （lark/workflow/interactions.ts:110-113），Web 出口要配了 webBaseUrl 页脚才有，两个条件
// 渲染这一层都看不见。指一条可能不存在的路比不指更糟，所以 pending 不写指引。
export const permissionAlert = (entry: TraceEntry, index: number): LarkCardElement => {
  const status = String(entry.data.status ?? 'pending').toLowerCase();
  const pending = /pending|waiting|requested/.test(status);
  const rejected = /reject|denied|blocked|cancel/.test(status);
  // title 是 Agent 侧内容，转义后才不会自带「已授权」之类的卡片标签冒充审批结果。
  const title = escapeCardInline(truncateTrace(entry.data.title, 800)) || 'Agent 请求执行受保护操作';
  // pending 不带标签：卡片顶部已经是橙色色带，状态行也已经写着「等待审批」，
  // 这里再挂一个「待审批」就是同一件事的第三遍，而它正好压在要批的那个操作前面。
  // 已拦截 / 已授权则必须自己说——那时任务状态行显示的是「执行中」，不是审批结果。
  const resolvedTag = pending ? '' : rejected
    ? "<text_tag color='red'>已拦截</text_tag>　"
    // 按「本会话允许」或工作区规则自动批准的不发审批卡，进度卡上这一行就是它唯一的记录。
    : typeof entry.data.workspaceRule === 'string' && entry.data.workspaceRule
      ? `<text_tag color='green'>按工作区规则自动允许：${escapeCardInline(truncateTrace(entry.data.workspaceRule, 200))}</text_tag>　`
    : entry.data.sessionAllowed === true ? "<text_tag color='green'>本会话已允许</text_tag>　"
    : "<text_tag color='green'>已授权</text_tag>　";
  // 已拦截是唯一需要指引的分支：它是终局，而且下一步与部署形态无关。
  const guidance = rejected && !pending ? '可调整指令后重试，或由有权限的成员重新发起。' : '';
  const visualStatus = pending ? 'pending' : rejected ? 'rejected' : 'resolved';
  return {
    tag: 'markdown', element_id: `risk_alert_${visualStatus}_${index}`,
    // title 是 agent 侧内容，可能自带 ** 或换行。用 ** 包住它，遇到「写入文件 **README.md**」
    // 会渲染出一串字面星号，遇到多行标题则加粗跨段落直接失效。这一行是块内唯一的正文，
    // 靠字号和它下面那行灰字指引就分得出层级，不需要再加粗。
    content: `${resolvedTag}${title}${guidance ? `\n\n<font color='grey'>${guidance}</font>` : ''}`,
    text_size: 'normal', margin: '6px 0px 8px 0px'
  };
};
