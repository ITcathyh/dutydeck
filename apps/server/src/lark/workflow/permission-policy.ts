import { larkCommandEcho } from '../commands/commands.js';
import { formatUnknownTaskTime as deadlineText } from '../../tasks/resolution.js';
import { canApproveOperation, type PermissionRequestData, permissionDisplayText, freeTextInputMaxBytes, larkConfirmationTimeoutMs } from '@dutydeck/shared';
import { testRegexWithTimeout } from '@dutydeck/acp-client/regex-timeout';
import { createHash } from 'node:crypto';
import type { LarkInteraction } from './types.js';
import { escapeLarkPromptEcho } from '../coordinator/queue-summary.js';

/**
 * 权限卡审批硬上限：任务一直等审批，超过这个时长仍无人处理才自动拒绝。
 * 用户离开几个小时回来仍能批准；上限只防一张没人点的卡无限期堵住同一会话后面的任务。
 */
export const larkPermissionTimeoutMs = larkConfirmationTimeoutMs;
/** 审批发出后无人处理满这个时长，在原话题提醒一次；任务继续等待。 */
export const larkPermissionReminderAfterMs = 30 * 60_000;
export const timeoutHours = larkPermissionTimeoutMs / 3_600_000;
/** 超时拒绝时交给 Agent 的原因（PTY 驱动会把它作为拒绝说明转告 CLI）。 */
export const larkPermissionTimeoutReason = `超过 ${timeoutHours} 小时未处理，已自动拒绝`;
/** 工作区规则在卡片上的写法：行内代码，规则里的反引号去掉。 */
export const workspaceRuleLabel = (pattern: string) => `\`${larkCommandEcho(pattern, 200).replace(/`/g, '')}\``;
/** 「本工作区允许此类命令」的范围与风险：前缀规则覆盖的是项目脚本，脚本内容由仓库决定。 */
export const workspaceRuleNotice = (pattern: string) => {
  const shown = workspaceRuleLabel(pattern);
  return `「本工作区允许此类命令」由机器人所有者或管理员设置：之后这个机器人在上面这个目录里执行 ${shown}（只带允许的参数）都会自动允许（其他机器人不受影响），服务重启后仍有效，可在 Web 设置或 \`dutydeck settings approval-rules\` 撤销。`
    + `风险：规则只看命令文字，不看命令实际执行什么，例如允许 ${shown} 后，Agent 改了 package.json 里的脚本，就能借这条命令执行任意代码。`;
};
/** 审批卡上说明等待与上限的那一行。 */
export const permissionDeadlineNotice = (expiresAt: string) =>
  `任务会一直等待审批：${larkPermissionReminderAfterMs / 60_000} 分钟无人处理会提醒一次，超过 ${timeoutHours} 小时未处理才自动拒绝（${deadlineText(expiresAt)}）。`;
/** 同一任务连续来审批时，60 秒内只在第一张卡上 @ 人。 */
export const approvalMentionWindowMs = 60_000;
/** 发起人不能批准时，一张卡最多 @ 几位被授予高风险审批的成员。 */
export const maxMentionedApprovers = 3;
/** 北京时间的 HH:MM，与 coordinator-cards 的卡片时间同一写法。 */
const shanghaiClockFormat = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export const shanghaiClock = (at: number) => shanghaiClockFormat.format(at);
/**
 * 这条带命令的请求是否确定不高危：未配置高危正则、匹配超时或出错都按可能高危处理。
 * 与执行端拦截同一口径：标题和各项事实逐行拼起来，放进带硬超时的隔离线程匹配。
 * 正则由部署者配置，灾难性回溯不能卡住服务主线程。每条请求都重新跑，不缓存结论。
 */
export const clearOfHighRisk = async (request: PermissionRequestData, highRiskPattern?: string) => {
  const operation = request.operation;
  if (!canApproveOperation(operation) || !operation?.commandExact || !operation.command || !highRiskPattern) return false;
  const facts = [request.title, operation.cwd ?? '', operation.resource ?? '', operation.command];
  return !await testRegexWithTimeout(highRiskPattern, facts.join('\n')).catch(() => true);
};
/**
 * 「本会话允许此命令」的精确匹配键：目录、资源、命令逐字相同才算同一条。
 * 执行端交来的是脱敏、截断后的事实，被脱敏或截断过的命令已经不能逐字比对；高危的命令也不给。
 * 这几种情况都不给按钮，宁可每次都问。
 */
export const sessionAllowKey = (request: PermissionRequestData, riskCleared: boolean) => {
  const operation = request.operation;
  if (!canApproveOperation(operation) || !operation?.commandExact || !operation.command || !riskCleared) return undefined;
  const facts = [operation.source, operation.kind ?? '', operation.cwd ?? '', operation.resource ?? '', operation.command];
  if (/[\r\n]/.test(operation.command) || facts.some(fact => fact.includes('[REDACTED]') || fact.endsWith('…'))) return undefined;
  return createHash('sha256').update(facts.join('\0')).digest('hex');
};
/** 审批与计划卡共用的时限：30 分钟提醒、24 小时上限。 */
export const hasDeadline = (record: LarkInteraction) => record.kind === 'permission' || record.kind === 'plan';
export const pastDeadline = (record: LarkInteraction, now = Date.now()) => hasDeadline(record) && Boolean(record.expiresAt) && Date.parse(record.expiresAt!) <= now;
/**
 * 持久确认没人点的截止时间，与审批、计划卡同为 24 小时：第二天回来仍能点，再久原请求多半已过时。
 * 升级前登记的记录没有 expiresAt，按发卡时间（没有就按最后更新时间）推算。
 */
export const confirmationDeadline = (record: LarkInteraction) => record.expiresAt ? Date.parse(record.expiresAt)
  : Date.parse(record.cardCreatedAt ?? record.updatedAt) + larkPermissionTimeoutMs;
/** 终态文案里的拒绝说明：先脱敏再折成一行并截断；转义在渲染处做。 */
export const rejectReasonSummary = (reason: string) => larkCommandEcho(permissionDisplayText(reason, [], freeTextInputMaxBytes), 120);

export const withRejectReason = (message: string, reason?: string) => reason ? `${message}\n\n原因：${escapeLarkPromptEcho(reason)}` : message;
/** 进度卡上自动批准标注的事件 id 前缀；这类事件只在内存里，重读执行记录后要接回去。 */
export const larkAutoApprovalEventPrefix = 'auto_approved_';

export function permissionDigest(request: PermissionRequestData) {
  if (!canApproveOperation(request.operation)) return undefined;
  return createHash('sha256').update(JSON.stringify([request.id, request.title, request.operation])).digest('hex');
}
