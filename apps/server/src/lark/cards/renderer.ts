import { backgroundWorkElements } from './background-work.js';
import { type AgentEvent, isChildDiagnostic, isBackgroundFollowup } from '@dutydeck/shared';
import type { StoredLarkConfig } from '../../bots/config.js';
import type { LarkCardElement, TraceEntry } from './renderer-errors.js';
import { compactTraceEntries } from './trace-compact.js';
import {
  larkIdleTimeout,
  memoryFinalText,
  errorAlert,
  larkGroupErrorReason,
  contextPressureElement,
  toolCountSummary,
  receiptNarration,
  unresolvedFailureCount
} from './alerts.js';
import { escapeCardInline } from '../../bots/card/card-elements.js';
import { redactTraceText } from '../../platform/secret-redaction.js';
import { truncateTrace, agentMarkdownBody, fenced, redactTraceValue } from './trace-redact.js';
import {
  traceGroups,
  splitGroupByToolKind,
  permissionAlert,
  failureStepElement,
  traceOmissionElement,
  historyGroupPanel,
  currentRunningStagePanel
} from './trace-panels.js';
import { groupToolEntries, unresolvedFailureFlags, toolPresentation } from './tool-presentation.js';
import type { LarkCardService } from '../api/client.js';

const visibleTraceGroupLimit = 5;
type RenderOptions = { state?: string; agentName?: string; chatType?: string;
  /** Agent 返回的图片会上传到结果卡（见 delivery/result-images.ts）：正文不再写「未随卡投递」。 */
  agentImagesOnCard?: boolean };
/** 最后一段答复，以及它是不是在所有活动之后。 */
const lastAnswer = (entries: TraceEntry[]) => {
  const lastIndex = (predicate: (entry: TraceEntry) => boolean) => {
    for (let index = entries.length - 1; index >= 0; index--) if (predicate(entries[index]!)) return index;
    return -1;
  };
  const index = lastIndex(entry => entry.type === 'text' && entry.data.role !== 'user');
  // final 文本必须位于最后一次**活动**之后：工具调用前的阶段描述不得提升为 final_output，
  // 未决的 permission_request / error 也必须继续挡住提升。
  // raw_terminal 例外——它是屏幕回显，不是活动。PTY 形态的 Agent 给出最终答复之后，
  // 屏幕上必然还会再吐一个提示符；把它算作活动会让真实答复失去 final 资格，
  // 而 hideTraceOnComplete 默认隐去 trace，用户最终一个字都看不到。
  return index > lastIndex(entry => entry.type !== 'text' && entry.type !== 'raw_terminal' && !isChildDiagnostic(entry.data)) ? entries[index] : undefined;
};
const imageParts = (entry: TraceEntry | undefined): any[] => (Array.isArray(entry?.data.parts) ? entry.data.parts : []).filter((part: any) => part?.type === 'image');
/** 最终答复里 Agent 直接返回的图片；只有引用、没有字节的也列出来，由上传方计入没显示。 */
export const larkAgentResultImages = (events: AgentEvent[]): Array<{ data?: string }> => imageParts(lastAnswer(compactTraceEntries(events)))
  .map(part => typeof part.data === 'string' ? { data: part.data } : {});
export function renderLarkCardElements(
  events: AgentEvent[],
  config: Pick<StoredLarkConfig, 'traceLimit' | 'hideTraceOnComplete' | 'compactTrace'>,
  completed = false,
  view: 'combined' | 'process' | 'result' = 'combined',
  /** 结果卡按任务终态补内容：失败时带上最后没恢复的失败步骤；agentName 用于「没有任何输出」那句。 */
  resultOptions: RenderOptions = {}
): LarkCardElement[] {
  const effectiveLastActivityAt = events.at(-1)?.timestamp;
  const compact = config.compactTrace === true;
  const entries = compactTraceEntries(events);
  const finalMessage = completed ? lastAnswer(entries) : undefined;
  const idleTimeout = view === 'result' ? larkIdleTimeout(events) : undefined;
  const preservedMemoryText = completed ? memoryFinalText(events, entries) : undefined;
  const finalRawText = view === 'result' ? redactTraceText(preservedMemoryText ?? String(finalMessage?.data.text ?? '')).trim() : truncateTrace(preservedMemoryText ?? finalMessage?.data.text, 6_000);
  const finalParts = Array.isArray(finalMessage?.data.parts) ? finalMessage.data.parts : [];
  const finalImageCount = imageParts(finalMessage).length;
  const finalDroppedImageCount = finalParts.filter((part: any) => part?.type === 'unsupported' && part.originalType === 'image' && part.reason === 'content_budget').length;
  const retainedFinalText = finalImageCount && resultOptions.agentImagesOnCard ? finalRawText || `Agent 返回了 ${finalImageCount} 张图片。`
    : finalImageCount ? finalRawText ? `${finalRawText}\n\n另有 ${finalImageCount} 个图片结果未随卡投递，请在 Web 工作台查看图片详情或引用。`
      : `Agent 返回了 ${finalImageCount} 个图片结果；飞书卡片不附带图片，请在 Web 工作台查看图片详情或引用。`
    : finalRawText;
  const droppedImageText = finalDroppedImageCount
    ? retainedFinalText ? `另有 ${finalDroppedImageCount} 个图片结果超过保存上限，图片内容未保留。`
      : `Agent 返回了 ${finalDroppedImageCount} 个图片结果，但图片超过保存上限，图片内容未保留。`
    : '';
  const finalText = [retainedFinalText, droppedImageText].filter(Boolean).join('\n\n');
  const activityEntries = entries.filter(entry => entry !== finalMessage);
  const permissionEntries = activityEntries.filter(entry => entry.type === 'permission_request');
  // 任务已经答完：中途报过、可重试且已恢复的错只留在过程里，不再压在结论上面。
  const recovered = view === 'result' && resultOptions.state === 'completed';
  const errorEntries = activityEntries.filter(entry => entry.type === 'error' && !(recovered && entry.data?.retryable === true));
  const elements: LarkCardElement[] = [];
  const capacityRetry = [...events].reverse().find(event => event.type === 'status' && (event.data as any)?.state === 'capacity_retry')?.data as Record<string, any> | undefined;
  if (!completed && capacityRetry) elements.push({ tag: 'markdown', element_id: 'capacity_retry', content: `Codex 当前模型容量已满，等待第 ${capacityRetry.ordinal} 次自动续跑（最多 2 次）。新的输入或停止会取消续跑。`, text_size: 'notation', margin: '4px 0px' });
  elements.push(...backgroundWorkElements(events, completed));
  if (view !== 'result') elements.push(...events.filter(event => event.type === 'status' && (event.data as any)?.state === 'notice' && (event.data as any).kind === 'steering_unused')
    .map((event, index): LarkCardElement => ({ tag: 'markdown', element_id: `steering_unused_${index}`, content: escapeCardInline(redactTraceText(String((event.data as any).message))), text_size: 'normal', margin: '4px 0px',
      icon: { tag: 'standard_icon', token: 'warning_outlined', color: 'orange' } })));

  elements.push(...permissionEntries.map(permissionAlert));
  elements.push(...errorEntries.map((entry, index) => errorAlert(entry, index, resultOptions.chatType)));
  if (finalText && view !== 'process') {
    elements.push({ tag: 'markdown', element_id: 'final_output', content: completed ? agentMarkdownBody(finalText) : `**当前进展**\n\n${agentMarkdownBody(finalText)}`, text_align: 'left', text_size: 'normal_v2', margin: '0px' });
  } else if (completed && view !== 'process' && idleTimeout) {
    // 一轮因长时间没有输出被停掉：原因写清楚，而不是「结果不完整」。「继续」按钮由 buildLarkCard 按这个 id 补上。
    const silence = idleTimeout.minutes ? `${idleTimeout.minutes} 分钟` : '很长时间';
    elements.push({
      tag: 'markdown', element_id: 'execution_alert_idle_timeout', content: `${resultOptions.agentName?.trim() || 'Agent'} ${silence}没有任何输出，已停止`,
      text_size: 'normal', margin: '6px 0px 8px 0px', icon: { tag: 'standard_icon', token: 'warning_outlined', color: 'red' }
    });
  } else if (completed && view !== 'process' && errorEntries.length === 0) {
    elements.push({ tag: 'markdown', element_id: 'result_missing', content: "<text_tag color='orange'>结果不完整</text_tag>　Agent 未返回最终输出，可直接要求 Agent 总结本轮结论。", text_size: 'normal', margin: '4px 0px' });
  }
  const contextHint = completed && view !== 'process' ? contextPressureElement(events) : undefined;
  if (contextHint) elements.push(contextHint);

  // 最后一个没有恢复的失败步骤（同一阶段里之后有同类调用成功的，不算）。
  const showUnresolvedFailure = view === 'result' ? resultOptions.state === 'failed' : completed;
  if (view === 'result' && !showUnresolvedFailure) return elements;
  const traceEntries = activityEntries.filter(entry => entry.type !== 'permission_request' && entry.type !== 'error');
  // 先全量分组，再只展示最近五组有效活动。traceLimit 控制上游取样/对账规模，
  // 不控制卡片视觉密度；否则默认 50 会把运行态重新变成日志墙。
  // 若在 entry 级别切片，滑动窗口可能切断 group 边界，导致 group 数量随新事件到来而跳变。
  // 按 group 级别裁剪后，卡片始终保留最近且完整的阶段。
  const allGroups = completed ? traceGroups(traceEntries).flatMap(splitGroupByToolKind) : traceGroups(traceEntries);
  const lastUnresolvedFailure = showUnresolvedFailure ? (() => {
    for (let groupIndex = allGroups.length - 1; groupIndex >= 0; groupIndex--) {
      const group = allGroups[groupIndex]!;
      const tools = groupToolEntries(group);
      const flags = unresolvedFailureFlags(tools.map(toolPresentation));
      const index = flags.lastIndexOf(true);
      if (index >= 0) return tools[index];
    }
    return undefined;
  })() : undefined;
  if (view === 'result') {
    if (lastUnresolvedFailure) elements.push(failureStepElement(lastUnresolvedFailure));
    return elements;
  }

  // 全部阶段的步骤（含卡上省略掉的更早阶段），由 service 放进底部那一行：运行中写总步数，
  // 结束后写按类别的计数（运行命令 31 次、读文件 12 个），再加上最终没有恢复的失败数。
  const toolEntries = traceEntries.filter(entry => entry.type === 'tool_call' || entry.type === 'tool_result');
  if (toolEntries.length) {
    elements.push({ tag: 'markdown', element_id: 'trace_steps', content: completed ? toolCountSummary(allGroups) : `共 ${toolEntries.length} 步`, text_size: 'notation', margin: '0px' });
  }
  // 回执收起时的一句话；原来的完整计数 trace_steps 由 service 挪进展开区第一行。
  const narration = completed && toolEntries.length ? receiptNarration(allGroups) : undefined;
  if (narration) {
    const unresolved = unresolvedFailureCount(allGroups);
    elements.push({ tag: 'markdown', element_id: 'trace_summary', content: unresolved ? `${narration} · 有 ${unresolved} 步没成功` : narration, text_size: 'notation', margin: '0px' });
  }
  if (lastUnresolvedFailure) elements.push(failureStepElement(lastUnresolvedFailure));

  const groups = allGroups.slice(-visibleTraceGroupLimit);
  const omittedGroupCount = allGroups.length - groups.length;
  if (groups.length) {
    if (completed) {
      if (omittedGroupCount) elements.push(traceOmissionElement(omittedGroupCount, '0px 0px 4px 0px'));
      // 精简模式下历史阶段退化为无 expanded 属性的单行，arrange 按默认规则折叠总面板，
      // hideTraceOnComplete 对过程卡不再生效。展开后要能看出每段花了多久，所以带耗时。
      const expanded = !compact && config.hideTraceOnComplete === false;
      elements.push(...groups.map((group, index) => historyGroupPanel(group, index, compact, expanded, true, compact)));
    } else {
      const historyGroups = groups.slice(0, -1);
      const currentGroup = groups.at(-1)!;

      if (historyGroups.length > 0) {
        // 历史阶段就排在当前阶段下面，位置本身已经说明了它们是历史，不必再用一行
        // 灰字讲一遍「此前阶段」——那一行只是把当前阶段继续往下推。位置表达不了的
        // 只有「还有多少个更早阶段没展示」，所以这里只在真的省略了阶段时才出一行。
        if (omittedGroupCount) elements.push(traceOmissionElement(omittedGroupCount, '4px 0px 2px 0px'));
        elements.push(...historyGroups.map((group, index) => historyGroupPanel(group, index, true, false, false, compact)));
      }
      elements.push(currentRunningStagePanel(currentGroup, groups.length - 1, view !== 'process', compact, effectiveLastActivityAt));
    }
  }
  // 完成时的占位带 id：过程卡的回执自己会说结果在不在下一条，service 据此把它拿掉。
  if (!elements.length) elements.push(completed
    ? { tag: 'markdown', element_id: 'trace_empty', content: '执行过程已结束，结果见单独的结果消息。', text_size: 'normal', margin: '0px' }
    : { tag: 'markdown', content: '正在思考中…', text_size: 'normal', margin: '0px' });
  return elements;
}

export const renderLarkProcessElements = (events: AgentEvent[], config: Pick<StoredLarkConfig, 'traceLimit' | 'hideTraceOnComplete' | 'compactTrace'>, terminal = false, chatType?: string) =>
  renderLarkCardElements(events, config, terminal, 'process', { chatType });

export const renderLarkResultElements = (events: AgentEvent[], options: RenderOptions = {}) =>
  renderLarkCardElements(events, { hideTraceOnComplete: true }, true, 'result', options);

/** 主动取消的操作者名称只用于当次终态卡；机器人、系统身份与查询失败都保留旧文案。 */
export async function larkCancellationActorLabel(
  service: Pick<LarkCardService, 'getContactUser'>, actorId: string | undefined
): Promise<string | undefined> {
  const id = actorId?.trim();
  if (!id?.startsWith('ou_')) return undefined;
  try {
    const name = (await service.getContactUser(id, 'open_id', { sharedCircuit: false }))?.name?.trim();
    return name ? `由 ${name} 取消` : undefined;
  } catch { return undefined; }
}

export async function larkCancellationStatusLabel(
  service: Pick<LarkCardService, 'getContactUser'>, actorId: string | undefined,
  frozenInput: { statusLabel?: unknown } | undefined
): Promise<string | undefined> {
  if (!actorId) return undefined;
  if (frozenInput) return typeof frozenInput.statusLabel === 'string' ? frozenInput.statusLabel : undefined;
  return larkCancellationActorLabel(service, actorId);
}

export function renderLarkResultTextElements(text: string): LarkCardElement[] {
  const finalText = redactTraceText(text).trim();
  const elements: LarkCardElement[] = [];
  if (finalText) {
    elements.push({
      tag: 'markdown',
      element_id: 'final_output',
      content: agentMarkdownBody(finalText),
      text_align: 'left',
      text_size: 'normal_v2',
      margin: '0px'
    });
  } else {
    elements.push({
      tag: 'markdown',
      element_id: 'result_missing',
      content: "<text_tag color='orange'>结果不完整</text_tag>　Agent 未返回最终输出，可直接要求 Agent 总结本轮结论。",
      text_size: 'normal',
      margin: '4px 0px'
    });
  }
  return elements;
}

export function renderLarkTrace(events: AgentEvent[], config: Pick<StoredLarkConfig, 'traceLimit'>) {
  let entries = compactTraceEntries(events);
  if (config.traceLimit) entries = entries.slice(-config.traceLimit);
  if (!entries.length) return '正在思考中…';
  return entries.map(entry => {
    const data = entry.data;
    if (entry.type === 'text') return `**Agent**\n\n${redactTraceText(String(data.text ?? ''))}`;
    if (entry.type === 'thinking') return '**内部分析**\n\n> Agent 已完成内部分析（推理原文不展示）';
    if (entry.type === 'tool_call' || entry.type === 'tool_result') return `**工具 · ${redactTraceText(String(data.name ?? 'tool'))}** · ${data.status ?? (entry.type === 'tool_result' ? 'completed' : 'running')}${fenced(redactTraceValue(data.output ?? data.input))}`;
    if (entry.type === 'permission_request') return `**权限请求** · ${data.status ?? 'pending'}\n\n${redactTraceText(String(data.title ?? ''))}`;
    if (entry.type === 'error') return `**错误**\n\n${redactTraceText(String(data.message ?? 'Agent 执行失败'))}`;
    if (entry.type === 'raw_terminal') return `**终端**${fenced(redactTraceText(String(data.text ?? '')))}`;
    return '';
  }).filter(Boolean).join('\n\n---\n\n');
}

/** Full public execution record: do not export internal analysis or opaque PTY
 * screens, which may contain a CLI's private reasoning. No visual trace limits. */
export function renderLarkRecordExport(events: AgentEvent[], chatType?: string): string {
  const sections = compactTraceEntries(events.filter(event => !isBackgroundFollowup(event))).flatMap(entry => {
    const data = entry.data;
    const time = entry.timestamp;
    if (entry.type === 'text') return [`## ${time} · Agent\n\n${redactTraceText(String(data.text ?? ''))}`];
    if (entry.type === 'tool_call' || entry.type === 'tool_result') {
      return [`## ${time} · 工具 ${redactTraceText(String(data.name ?? 'tool'))}\n\n状态：${redactTraceText(String(data.status ?? (entry.type === 'tool_result' ? 'completed' : 'running')))}\n\n输入${fenced(redactTraceValue(data.input))}\n\n输出${fenced(redactTraceValue(data.output))}`];
    }
    if (entry.type === 'permission_request') return [`## ${time} · 权限请求\n\n${redactTraceText(String(data.title ?? ''))}\n\n状态：${redactTraceText(String(data.status ?? 'pending'))}`];
    if (entry.type === 'error') return [`## ${time} · 错误\n\n${chatType === 'group' ? larkGroupErrorReason(data) : redactTraceText(String(data.message ?? 'Agent 执行未完全成功'))}`];
    return [];
  });
  return '# 公开执行记录\n\n包含本轮公开输出、工具输入输出、审批及错误；已脱敏，不含内部分析、用户原始请求与原始终端屏幕。\n\n'
    + (sections.join('\n\n---\n\n') || '本轮没有可导出的结构化公开记录。');
}
