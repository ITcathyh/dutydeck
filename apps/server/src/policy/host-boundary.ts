// 由宿主执行的操作（插件工具、外部系统）不依赖 Agent 的 Hook：权限档案和类别确认在这里硬性检查。没有约束时返回 undefined。
import { randomUUID } from 'node:crypto';
import { RuntimeError, type ApprovalRule, type OperationContent, type RepositoryBundle, type RoleProfile } from '@dutydeck/shared';
import { matchOperationRules, possibleOperationRules, roleBoundaryReason } from '@dutydeck/shared/role-boundary';
import { isAutomatedRequest } from '../agent-host/automated-request.js';
import type { LarkRiskRequest } from '../lark/agent-tools/command.js';
import type { CredentialBoundary } from '../plugins/credential-service.js';
import type { CredentialTurn } from '../plugins/credential-identity.js';
import type { RoleBoundaries } from './role-boundary.js';

export interface HostBoundary {
  /** 这次操作直接被拒绝的原因；名单里外部系统的写法见 externalOperationName。 */
  denied(operation: OperationContent): string | undefined;
  /** 这次操作要不要指定的人确认。 */
  needsApproval(operation: OperationContent): boolean;
  /** 已经批准过这一次就放行，否则发确认卡并返回原因。useId 相同视为同一次执行。 */
  approve(operation: OperationContent, useId: string, summary?: string): Promise<string | undefined>;
}
export interface HostBoundaryDeps {
  roleBoundaries: Pick<RoleBoundaries, 'forSession' | 'effective'>;
  sessions: Pick<RepositoryBundle['sessions'], 'get'>;
  execution: Pick<RepositoryBundle['execution'], 'getAcceptedTask'>;
  riskRequest(appId: string, request: LarkRiskRequest): Promise<{ decision?: string; reason?: unknown }>;
}

/** 命中的规则；一条都没命中但判断不出类别时，取可能涉及的那条，uncertain 为真。 */
function ruleFor(rules: ApprovalRule[], operation: OperationContent) {
  const [known] = matchOperationRules(rules, operation), rule = known ?? possibleOperationRules(rules, operation)[0];
  return rule && { rule, uncertain: !known };
}
const profileReason = (profiles: RoleProfile[], { name }: OperationContent, root: string) => roleBoundaryReason({ profiles }, { tool_name: name, tool_input: {} }, { root }) || undefined;

/** Agent 在自己那一轮里发起的操作。 */
export async function sessionBoundary(deps: HostBoundaryDeps, call: { sessionId: string; taskId: string; attemptId: string; turn?: string }): Promise<HostBoundary | undefined> {
  const session = await deps.sessions.get(call.sessionId);
  // 查不到会话就不知道受什么约束，不能当作没有约束。
  if (!session) throw new RuntimeError('SESSION_NOT_FOUND', '找不到这一轮所属的会话，按拒绝处理。没有执行。', 409);
  const boundary = await deps.roleBoundaries.forSession(session);
  if (!boundary) return undefined;
  return {
    denied: operation => profileReason(boundary.profiles, operation, session.cwd),
    needsApproval: operation => Boolean(ruleFor(boundary.rules, operation)),
    approve: async (operation, useId, summary = '') => {
      const found = ruleFor(boundary.rules, operation);
      if (!found) return undefined;
      const { rule, uncertain } = found;
      const reject = (reason: unknown) => `${uncertain && operation.external ? `没能判断这次操作属于哪一类，按「${rule.category.name}」处理，` : `「${rule.category.name}」`}需要指定的人确认：${typeof reason === 'string' && reason ? reason : '没有拿到批准。没有执行。'}`;
      const request = deps.execution.getAcceptedTask(call.taskId)?.request;
      if (session.source !== 'lark' || request?.actor.kind !== 'channel' || !call.turn || isAutomatedRequest(request)) return reject('当前任务不是由飞书里的人直接发起的，没有地方发确认卡。没有执行，请告诉用户在飞书里直接发起这一步。');
      try {
        const result = await deps.riskRequest(request.actor.appId, { turnToken: call.turn, sessionId: call.sessionId, taskId: call.taskId, actorId: request.actor.id,
          command: operation.text, summary, operation: { ...operation, useId, attemptId: call.attemptId } });
        return result.decision === 'allow' || result.decision === 'unmatched' ? undefined : reject(result.reason);
      } catch (error) { return reject(`${error instanceof Error ? error.message : String(error)} 没有执行。`); }
    }
  };
}

/**
 * 有人点了宿主发的卡片，没有 Agent 会话：按机器人和相关的群取约束，任何一个不允许就拒绝。
 * 没有会话可以停下来等批准再续跑，所以要确认的操作不发卡，直接说明去哪里做。原因显示在卡片上，写给点按钮的人看。
 */
async function operatorBoundary({ roleBoundaries }: HostBoundaryDeps, appId: string, chats: Array<string | undefined>): Promise<CredentialBoundary | undefined> {
  const found = (await Promise.all([...new Set(chats)].map(chatId => roleBoundaries.effective({ appId, ...(chatId ? { chatId } : {}) })))).filter(item => item !== undefined);
  if (!found.length) return undefined;
  const profiles = [...new Map(found.flatMap(item => item.profiles).map(profile => [profile.id, profile])).values()], { rules } = found[0]!;
  return {
    denied: operation => {
      const refusing = profiles.find(profile => profileReason([profile], operation, '/'));
      if (refusing) return `权限档案「${refusing.name}」没有放行这个操作（${operation.name}），没有写入。需要时请管理员调整权限档案。`;
      const match = ruleFor(rules, operation);
      return match && `${match.uncertain ? `没能判断这次操作属于哪一类，可能涉及「${match.rule.category.name}」。` : `这属于「${match.rule.category.name}」。`}这类操作要由指定的人确认，请在话题里让机器人执行。没有写入。`;
    },
    needsApproval: () => false, approve: async () => undefined
  };
}

/** 使用外部系统时的约束。点按钮触发的写入没有会话（带 bindingChatId），按钮所在的群和巡检所属的群都要算。 */
export async function credentialBoundary(deps: HostBoundaryDeps, turn: CredentialTurn, presented: string | undefined): Promise<CredentialBoundary | undefined> {
  if (turn.bindingChatId !== undefined) return operatorBoundary(deps, turn.botAppId, [turn.chatType === 'group' ? turn.chatId : undefined, turn.bindingChatId]);
  const boundary = await sessionBoundary(deps, { ...turn, turn: presented });
  // 每次执行都是新的一次，批准不能在同一轮里重复使用。
  return boundary && { ...boundary, approve: operation => boundary.approve(operation, randomUUID()) };
}
