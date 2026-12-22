import type { ApprovalRule, PermissionRequestData, RoleBoundarySummary } from '@dutydeck/shared';
import { matchOperationRules } from '@dutydeck/shared/role-boundary';
import type { StoredLarkConfig } from '../../bots/config.js';
import type { LarkCardElement } from '../cards/renderer-errors.js';
import { TurnPeople, type TurnContributors } from '../../agent-host/turn-people.js';
import { larkCommandEcho } from '../commands/commands.js';
import { larkRequestAuthor } from '../inbox/task-inbox.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { CoordinatorState } from './state.js';

/** 这条规则此刻的确认人（open_id → 名字，按角色解析出的没有名字）：指定的人加上角色对应的人；提出要求的人（发起人和中途补充的人）只有规则允许时才算。 */
export async function categoryApprovers(groupManager: CoordinatorState['groupManager'], rule: ApprovalRule, config: StoredLarkConfig, event: Pick<LarkMessageEvent, 'chatId' | 'chatType'>, ...requesterIds: Array<string | undefined>) {
  const names = new Map(rule.approvers.users.map(user => [user.openId, user.name]));
  for (const role of rule.approvers.roles) {
    for (const id of await groupManager?.approverOpenIds(config.appId, event.chatType === 'group' ? event.chatId : undefined, role) ?? []) if (!names.has(id)) names.set(id, '');
  }
  if (!rule.allowSelfApproval) for (const id of requesterIds) if (id) names.delete(id);
  return names;
}

/** 这一轮（续跑时沿原任务算）中途补充的人，此刻的名单；只在规则命中后才查，只读本地记录。账本读不到时按核实不了处理。 */
export async function turnContributors({ runtime, workflowOptions: { store } }: Pick<CoordinatorState, 'runtime' | 'workflowOptions'>, scope: { appId: string; sessionId: string; taskId: string }): Promise<TurnContributors> {
  if (!runtime.getAcceptedTask || !runtime.getSessionExecutions) return { openIds: [], unverified: true };
  return new TurnPeople({ getAcceptedTask: id => runtime.getAcceptedTask!(id), getSessionExecutions: id => runtime.getSessionExecutions!(id) },
    (appId, messageId) => larkRequestAuthor(store, appId, messageId)).contributorsOf({ appId: scope.appId, sessionId: scope.sessionId, taskId: scope.taskId });
}

/** 逐项审批里的一条请求属于哪个操作类别；执行端没给出完整命令时按标题判断，不确定时宁可多认。 */
export function permissionCategoryRule(rules: ApprovalRule[] | undefined, request: Pick<PermissionRequestData, 'title' | 'operation'> | undefined) {
  if (!rules?.length || !request) return undefined;
  const command = request.operation?.command;
  if (command) return matchOperationRules(rules, { kind: 'command', name: 'Bash', text: command })[0];
  const title = request.title.trim();
  // 标题前后常带说明文字；按 eval 的参数看待，在整段文字里找命令。
  return matchOperationRules(rules, { kind: 'tool', name: title, text: '' })[0] ?? matchOperationRules(rules, { kind: 'command', name: 'Bash', text: `eval ${title}` })[0];
}

/** 只能靠提示词约束时要在状态和结果卡上写明，免得被当成硬性拦截。 */
export function roleBoundaryStatusLine(summary: RoleBoundarySummary | undefined) {
  if (!summary) return undefined;
  const parts = [...(summary.profiles.length ? [`权限档案${summary.profiles.map(name => `「${larkCommandEcho(name, 40)}」`).join('、')}`] : []),
    ...(summary.categories.length ? [`${summary.categories.map(name => `「${larkCommandEcho(name, 40)}」`).join('、')}要指定的人确认`] : [])];
  return `**职责边界**：${parts.join('；')}。${summary.mode === 'prompt' ? '**仅提示词约束**：这个 Agent 不能在执行前硬性拦下所有越界操作。' : '越界操作在执行前拦下。'}`;
}
export function roleBoundaryResultElements(summary: RoleBoundarySummary | undefined): LarkCardElement[] {
  return summary?.mode === 'prompt' ? [{ tag: 'markdown', element_id: 'role_boundary', text_size: 'notation', content: `仅提示词约束：这个 Agent 不能硬性拦下越界操作，${summary.profiles.length ? '权限档案' : '确认规则'}只写在提示词里。` }] : [];
}
