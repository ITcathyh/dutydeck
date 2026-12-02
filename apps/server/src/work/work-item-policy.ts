import type { RepositoryBundle, ToolRiskPolicy } from '@dutydeck/shared';
import { inheritedRiskPolicy } from '../policy/high-risk.js';

/** 发起任务时记下的风险策略（例如机器人发起的任务恒为未授权）；工作项和 Leader 运行都以它为上限。 */
export function capturedRiskPolicy(repos: Pick<RepositoryBundle, 'execution'>, parentTaskId?: string): ToolRiskPolicy | undefined {
  return parentTaskId ? inheritedRiskPolicy(repos.execution.getAcceptedTask(parentTaskId)?.task.executionContext?.riskPolicy) : undefined;
}

/** 发起时已判为没有高危授权的，现场重算只能更严，不能放宽。 */
export const capRiskPolicy = (policy: ToolRiskPolicy | undefined, captured?: ToolRiskPolicy) =>
  policy?.enabled && policy.authorized && captured?.enabled && !captured.authorized ? { ...policy, authorized: false, reason: captured.reason ?? policy.reason } : policy;
