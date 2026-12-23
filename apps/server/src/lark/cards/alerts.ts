import { type AgentEvent, isChildDiagnostic } from '@dutydeck/shared';
import { claudeUsageLimitMayContinue } from '@dutydeck/pty-driver';
import type { TraceEntry, LarkCardElement, TraceGroup } from './renderer-errors.js';
import { escapeCardInline } from '../../bots/card/card-elements.js';
import { truncateTrace } from './trace-redact.js';
import {
  unresolvedFailureFlags,
  groupToolEntries,
  toolPresentation,
  type TraceToolKind,
  toolKindCount
} from './tool-presentation.js';
import { redactTraceText } from '../../platform/secret-redaction.js';
import { personalCapNotice, personalCapUndelivered } from '../../usage/ledger.js';

// 旧会话保存的启动命令与当前版本不一致（acp-client 启动器保护）：在旧会话上重试必然再失败，
// 只能 /new 开新会话。错误码同时作为结果卡「不可重试」与文案改写的唯一依据。
export const LARK_LAUNCHER_VERSION_CHANGED_CODE = 'ACP_LAUNCHER_VERSION_CHANGED';

export const LARK_LAUNCHER_RECOVERY_NOTE = '原来的对话因运行环境更新接不上，已自动开了新对话，之前的上下文没有带过来。';
const larkLauncherVersionChangedHint = '这个对话的运行环境更新了，旧对话接不上。发送 /new 开一个新对话后再发一次请求（旧对话的上下文不会带过去）。';
export function isLarkLauncherVersionChanged(events: AgentEvent[]): boolean {
  return events.some(event => event.type === 'error'
    && String((event.data as { message?: unknown } | undefined)?.message ?? '').startsWith(LARK_LAUNCHER_VERSION_CHANGED_CODE));
}

const larkGroupErrorFallback = 'Agent 执行未完全成功，请在有权访问的 Dutydeck Web 查看诊断。';
const larkQuotaWait = 'Claude 上游限流或额度已用尽。请等额度恢复后再重发，或换用其他模型。';
const larkQuotaContinue = 'Claude 额度已用完。重置后回复「继续」让它接着做，请勿重发原消息。';
const larkOverload529 = '模型服务返回 529：当前负载过高，请稍后重试';
const larkGroupErrorReasons = new Map([
  ['EACCES', '执行所需的文件或目录权限不足（EACCES）。'],
  ['EPERM', '执行环境拒绝了此操作（EPERM）。'],
  ['ENOENT', '执行所需的文件或目录不存在（ENOENT）。'],
  ['WORKSPACE_NOT_FOUND', '工作目录不可用。'],
  ['WORKSPACE_UNAVAILABLE', '工作目录不可用。'],
  ['AGENT_LOGIN_REQUIRED', 'Agent 未登录，请重新登录后重试。'],
  ['AGENT_NOT_FOUND', '配置的 Agent 不存在。'],
  ['AGENT_UNAVAILABLE', 'Agent 当前不可用，请在有权访问的 Dutydeck Web 查看诊断。'],
  ['PROMPT_NOT_WRITTEN', '请求尚未送给 Agent，可以重试。'],
  ['DRIVER_INPUT_UNCONFIRMED', '无法确认请求是否送达 Agent，请先核对执行记录。'],
  ['codex_capacity', 'Codex 当前模型容量已满，请稍后重试或切换模型。'],
  ['claude_context_too_long', '本会话上下文已超出模型上限。请用 /new 开新会话（可用 --handoff 交接）。'],
  ['claude_api_model_not_found', 'Claude 拒绝了此模型，请检查 Agent 配置或 /new 的 --model 参数。'],
  ['claude_api_invalid_request', 'Claude 拒绝了这次请求，请检查 Agent 配置。'],
  ['claude_api_overloaded', 'Claude 上游负载过高，请稍后重发。'],
  ['claude_api_server_error', 'Claude 上游暂时不可用，请稍后重发。']
]);

// Match complete host notices so appended diagnostics never reach group cards.
const larkPreDispatchErrors = new Set([
  personalCapNotice, personalCapUndelivered,
  '这条请求没有执行：期间收到了 /new。请在新会话中重新发送。',
  '这条请求没有执行：会话因启动器更新已自动更换。请在新会话中重新发送。',
  '这条请求没有执行：执行前收到了 /cancel。需要时请重新发送。',
  '上下文读取超时或失败，Agent 尚未执行。请稍后重新发送请求。'
]);
// Variable fields in these host notices are limited to amounts and counts.
// 用正则字面量的 source 拼接：打包产物不允许标签模板里出现中文。
const usageItem = /(?:成本已达上限 \$\d+\.\d{2}（已用 \$\d+\.\d{2}）|token 用量已达上限 [\d,]+（已用 [\d,]+）|任务次数已达上限 [\d,]+ 次（已用 [\d,]+ 次）)/.source;
const usageRefusalTail = /新任务不再执行，正在执行的任务不受影响。安装管理员可在 Dutydeck Web 的「用量与成本」里调高上限，否则下月 1 日起重新计算。(?:注意：部分用量未知，上限可能不准（\d+ 次任务的费用未知：\d+ 次缺单价、\d+ 次无用量数据，未计入已用金额）。)?(?:注意：(?:有 \d+ 次任务没有用量数据|有 \d+ 次任务只读到部分 token)(?:，有 \d+ 次任务只读到部分 token)?，token 上限只按读到的数量计算，可能偏低。)?/.source;
const usageRefusal = new RegExp(`^(?:本群|本机器人)本月${usageItem}(?:，${usageItem})*，${usageRefusalTail}$`, 'u');
const backgroundUsageRefusal = /^本机器人本月自动任务已达 \d+ 次上限，新的后台、主动介入和定时任务暂停。显式请求与在途任务不受影响；安装管理员可调整自动任务月度次数配置。$/u;

export function larkGroupErrorReason({ code, message, timeoutMinutes }: { code?: unknown; message?: unknown; timeoutMinutes?: unknown }): string {
  const text = typeof message === 'string' ? message.trim() : '';
  const reason = typeof code === 'string' ? code : /^([A-Z][A-Z0-9_]+)(?=\s|:|$)/.exec(text)?.[1];
  if (reason === LARK_LAUNCHER_VERSION_CHANGED_CODE) return larkLauncherVersionChangedHint;
  if (reason === 'AGENT_IDLE_TIMEOUT') {
    return Number.isSafeInteger(timeoutMinutes) && Number(timeoutMinutes) > 0
      ? `${timeoutMinutes} 分钟没有任何输出，已停止。` : 'Agent 长时间没有任何输出，已停止。';
  }
  if (reason === 'claude_api_rate_limit' || reason === 'claude_api_billing_error') {
    // The active and stopped-session versions of this hint share the same
    // provider quote. Only the active version may tell the user to continue.
    if (text.startsWith('Claude 额度已用完，') && claudeUsageLimitMayContinue({ code, message })) {
      return larkQuotaContinue;
    }
    return larkQuotaWait;
  }
  if (reason === 'rate_limit' || reason === 'usage_limit_exceeded') return '模型服务限流或额度已用尽，请等额度恢复后重试。';
  if (reason && /^claude_api_(?:authentication_failed|oauth_org_not_allowed|account_on_hold|verification_required|cloud_credential_error)$/.test(reason)) {
    return 'Claude 登录或凭据已失效，请重新登录或检查凭据配置。';
  }
  if (larkPreDispatchErrors.has(text) || usageRefusal.test(text) || backgroundUsageRefusal.test(text)) return text;
  if (/^(?:模型服务返回\s*529|API Error:\s*529)(?=\D|$)/i.test(text)) return larkOverload529;
  return (reason && larkGroupErrorReasons.get(reason)) || larkGroupErrorFallback;
}

/** Old card frames can be written again during recovery or content-audit repair. */
export function larkGroupCachedErrorAlerts(elements?: LarkCardElement[]): LarkCardElement[] | undefined {
  return elements?.map(element => /^execution_alert_\d+$/.test(String(element.element_id))
    && !safeCachedErrorReasons.has(element.content)
    ? { ...element, content: larkGroupErrorReason({ message: element.content }) } : element);
}
const safeCachedErrorReasons = new Set([...larkGroupErrorReasons.values(), larkQuotaWait, larkQuotaContinue, larkLauncherVersionChangedHint]);
// 失败已经由卡片顶部的红色色带和状态行说清楚了，这里再挂一个「执行异常」标签加一句
// 「需要关注」，是把同一件事说到第四遍，而且「需要关注」没有说明要关注什么。
// 这一行唯一值得占位置的是失败原因本身，图标承担「这是异常」的语义。
export const errorAlert = (entry: TraceEntry, index: number, chatType?: string): LarkCardElement => ({
  tag: 'markdown', element_id: `execution_alert_${index}`,
  // 兜底放在 truncateTrace 之后：`?? ` 挡不住空串，而 ACP 侧的 message 可以是空串
  // （acp-client/src/launch.ts 的 `event.message ?? ...`，第三方 agent 回 `{"error":{"message":""}}` 即是），
  // truncateTrace 内部的 trim 又会把纯空白压成空串——两条路都会得到一个 content 为空的
  // markdown，正好出现在任务真的出错的时候。
  // 启动器版本变化只给人话说明和 /new 指引。
  content: chatType === 'group' ? larkGroupErrorReason(entry.data)
    : String(entry.data.message ?? '').startsWith(LARK_LAUNCHER_VERSION_CHANGED_CODE)
    ? larkLauncherVersionChangedHint
    : escapeCardInline(truncateTrace(entry.data.message, 1_500)) || 'Agent 执行未完全成功',
  text_size: 'normal', margin: '6px 0px 8px 0px',
  icon: { tag: 'standard_icon', token: 'warning_outlined', color: 'red' }
});

// 飞书看不到 Web 输入框上的上下文用量。本轮最后一次用量读数到了窗口的 80%，或本轮发生过
// 压缩（含压缩失败）时，结果卡上提示一行怎么换新会话。只认驱动上报的 status 事件，
// 没有这类信号的驱动不出提示；读数里没有窗口大小时不写百分比。
export const contextPressureElement = (events: AgentEvent[]): LarkCardElement | undefined => {
  let percent: number | undefined;
  let compaction: 'happened' | 'failed' | 'cancelled' | undefined;
  let unsupported = false;
  for (const event of events) {
    if (event.type !== 'status') continue;
    const data = event.data as Record<string, any> | undefined;
    if (data?.state === 'compaction' && data.proactive && data.phase === 'unsupported') unsupported = true;
    if (data?.state === 'usage') {
      const used = Number(data.used);
      const size = Number(data.size);
      percent = Number.isFinite(used) && Number.isFinite(size) && size > 0 ? Math.min(100, Math.floor(used / size * 100)) : undefined;
    } else if (data?.state === 'compaction' && compaction !== 'failed' && ['start', 'completed', 'failed', 'cancelled'].includes(data.phase)) compaction = data.phase === 'failed' ? 'failed' : data.phase === 'cancelled' ? 'cancelled' : 'happened';
  }
  if (!compaction && (percent === undefined || percent < 80)) return unsupported
    ? { tag: 'markdown', element_id: 'context_hint', content: '当前 Agent 不支持主动压缩，已继续处理本轮请求。', text_size: 'notation', margin: '4px 0px 0px 0px' } : undefined;
  const parts = [
    compaction === 'failed' ? '本轮上下文压缩失败' : compaction === 'cancelled' ? '本轮上下文压缩已中断' : compaction ? '本轮发生过上下文压缩' : '',
    percent !== undefined ? `上下文已用 ${percent}%` : ''
  ].filter(Boolean);
  return { tag: 'markdown', element_id: 'context_hint', content: `${parts.join('，')}，可用 /new --handoff 带交接开新会话。`, text_size: 'notation', margin: '4px 0px 0px 0px' };
};

export const unresolvedFailureCount = (groups: TraceGroup[]) => groups.reduce(
  (sum, group) => sum + unresolvedFailureFlags(groupToolEntries(group).map(toolPresentation)).filter(Boolean).length, 0);

// 结束后的步骤计数：按类别从多到少，最多 4 类；最终没有恢复的失败另写一项。
export const toolCountSummary = (groups: TraceGroup[]) => {
  const counts = new Map<TraceToolKind, number>();
  const unresolved = unresolvedFailureCount(groups);
  for (const group of groups) {
    for (const tool of groupToolEntries(group).map(toolPresentation)) counts.set(tool.kind, (counts.get(tool.kind) ?? 0) + 1);
  }
  const kinds = [...counts].sort((left, right) => right[1] - left[1]).slice(0, 4)
    .map(([kind, count]) => `${toolKindCount[kind][0]} ${count} ${toolKindCount[kind][1]}`);
  return [...kinds, ...(unresolved ? [`未恢复的失败 ${unresolved} 次`] : [])].join('、');
};

// 收起回执那一行的「做了什么」：Agent 本轮第一句中间旁白（开始动手时说的打算，执行中显示在过程卡上的那类文字；
// 越往后的旁白越是收尾的小步骤，说不出这一轮做了什么），
// 去掉开头的「正在」和结尾的省略号，按显示宽度裁到约 40 个汉字（汉字算 2）。最终输出不在分组里，不会取到它。
// 没有旁白（PTY 版 Agent 很少上报）时返回 undefined，回执退回步骤计数。
const receiptNarrationWidth = 80;

export const receiptNarration = (groups: TraceGroup[]) => {
  const first = groups.flatMap(group => group.narratives).find(entry => entry.type === 'text' && String(entry.data.text ?? '').trim());
  const sentence = redactTraceText(String(first?.data.text ?? '')).split('\n').map(line => line.trim()).find(Boolean)
    ?.replace(/[*`]/g, '').split(/[。！？!?]/)[0]?.replace(/^正在/, '').replace(/[\s.…：:，,、；;]+$/u, '').trim();
  if (!sentence) return undefined;
  let width = 0;
  let clipped = '';
  for (const char of sentence) {
    width += char.charCodeAt(0) <= 0xff ? 1 : 2;
    if (width > receiptNarrationWidth) {
      // 括号补充说明被截在半截时整段丢掉，不留一个没关的括号。
      const open = Math.max(clipped.lastIndexOf('（'), clipped.lastIndexOf('('));
      const unclosed = open > Math.max(clipped.lastIndexOf('）'), clipped.lastIndexOf(')'));
      return escapeCardInline(`${(unclosed ? clipped.slice(0, open) : clipped).replace(/[\s，、；：,;:]+$/u, '')}…`);
    }
    clipped += char;
  }
  return escapeCardInline(sentence);
};
/** 一轮因「连续 N 分钟没有任何输出」被停止的原因码，由任务失败原因携带（分钟数跟在码后面）。 */
export const LARK_AGENT_IDLE_TIMEOUT_CODE = 'AGENT_IDLE_TIMEOUT';

export function memoryFinalText(events: AgentEvent[], entries: TraceEntry[]): string | undefined {
  const calls = new Map<string, string>();
  const paired = new Map<string, string>();
  for (const event of events) {
    const data = event.data as Record<string, any>;
    if (data?.nativeSource !== 'claude' || typeof data.nativeTurnId !== 'string' || data.memoryPostprocess !== true) continue;
    if (event.type === 'tool_call' && ['Write', 'Edit'].includes(data.name)) calls.set(data.id, data.nativeTurnId);
    if (event.type === 'tool_result' && data.status === 'completed' && calls.get(data.id) === data.nativeTurnId) paired.set(data.id, data.nativeTurnId);
  }
  const suffix: TraceEntry[] = [];
  let turn: string | undefined, hasMemory = false;
  for (const entry of [...entries].reverse()) {
    if (entry.type === 'raw_terminal' || isChildDiagnostic(entry.data)) continue;
    const data = entry.data;
    if (data.nativeSource !== 'claude' || typeof data.nativeTurnId !== 'string' || turn && data.nativeTurnId !== turn) break;
    turn ??= data.nativeTurnId;
    if (entry.type === 'text') suffix.unshift(entry);
    else if ((entry.type === 'tool_call' || entry.type === 'tool_result') && paired.get(data.id) === turn) hasMemory = true;
    else break;
  }
  // A memory write can follow a complete answer with no extra closing text.
  // This only affects a result whose runtime already reached completion.
  const lastMemory = entries.length - 1 - [...entries].reverse().findIndex(entry => paired.get(entry.data.id) === turn);
  return hasMemory && suffix.length && entries.indexOf(suffix[0]!) < lastMemory
    ? suffix.map(entry => String(entry.data.text ?? '')).join('\n\n') : undefined;
}

export function larkIdleTimeout(events: AgentEvent[]): { minutes?: number } | undefined {
  for (const event of [...events].reverse()) {
    if (event.type !== 'error' && event.type !== 'task') continue;
    const text = JSON.stringify(event.data ?? {});
    if (!text.includes(LARK_AGENT_IDLE_TIMEOUT_CODE)) continue;
    const minutes = /AGENT_IDLE_TIMEOUT\D{0,12}(\d+)/.exec(text)?.[1] ?? /"(?:idleMinutes|idle_minutes|minutes)"\s*:\s*"?(\d+)/.exec(text)?.[1];
    return minutes && Number(minutes) > 0 ? { minutes: Number(minutes) } : {};
  }
  return undefined;
}
