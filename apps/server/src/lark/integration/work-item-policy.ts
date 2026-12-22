import { installationOwnerTaskActor, parseLarkSourceId, type RepositoryBundle, type ToolRiskPolicy } from '@dutydeck/shared';
import type { LarkGroupManager } from '../groups/management.js';
import { allowedHighRiskActor, defaultHighRiskPattern, inheritedRiskPolicy } from '../../policy/high-risk.js';
import { readLarkConfig } from '../../bots/config.js';
import { createLarkCardService } from '../api/client.js';
import { capRiskPolicy } from '../../work/work-item-policy.js';

/**
 * Resolve the captured actor without replacing the parent conversation's current actor.
 * captured 是发起任务时记下的策略：它判为未授权时，结果也是未授权；风控现在没开时照旧返回 fallback。
 */
export async function workItemRiskPolicy(repos: RepositoryBundle, groups: LarkGroupManager, parentSessionId: string, actorId: string, fallback?: ToolRiskPolicy, env: NodeJS.ProcessEnv = process.env, fetcher: typeof globalThis.fetch = globalThis.fetch, captured?: ToolRiskPolicy): Promise<ToolRiskPolicy | undefined> {
  return capRiskPolicy(await currentWorkItemRiskPolicy(repos, groups, parentSessionId, actorId, inheritedRiskPolicy(fallback), env, fetcher), captured);
}

async function currentWorkItemRiskPolicy(repos: RepositoryBundle, groups: LarkGroupManager, parentSessionId: string, actorId: string, fallback: ToolRiskPolicy | undefined, env: NodeJS.ProcessEnv, fetcher: typeof globalThis.fetch): Promise<ToolRiskPolicy | undefined> {
  const parent = await repos.sessions.get(parentSessionId);
  if (parent?.source !== 'lark') return fallback;
  const { appId, chatId, chatType } = parseLarkSourceId(parent.sourceId);
  const bot = appId ? await readLarkConfig(repos.config, appId) : null;
  if (!bot || !chatId) return { enabled: true, authorized: false, pattern: '.*', reason: '原机器人配置已失效' };
  const config = chatType === 'group' ? await groups.resolved(bot, chatId) : bot;
  if (config.riskControlMode !== 'enforced') return fallback;
  const owner = actorId === installationOwnerTaskActor;
  let authorized = await allowedHighRiskActor(config, actorId, id => createLarkCardService(env, fetcher, config).getUserEmails(id));
  if (chatType === 'group') {
    const decision = await groups.authorize(appId!, chatId, owner ? undefined : actorId, 'high_risk.execute', parentSessionId, { installationOwner: owner, taskRequesterOpenId: actorId });
    if (decision && !decision.allowed) authorized = false;
  }
  return { enabled: true, authorized, pattern: config.highRiskPattern || defaultHighRiskPattern, reason: '目标发起人没有此高风险操作权限' };
}

/**
 * 群里用与话题会话不同的 Agent 需要 run.change_agent（管理员）权限。
 * 分层协作的 Leader 与 Worker 是管理员在 Bot 配置里选定的，能发起任务的成员直接可用。
 */
export async function authorizeWorkItemAgent(repos: RepositoryBundle, groups: LarkGroupManager, authorize: (sessionId: string, actorId: string) => Promise<boolean>, sessionId: string, actorId: string, agentId: string): Promise<boolean> {
  const parent = await repos.sessions.get(sessionId);
  if (!parent || !await authorize(sessionId, actorId)) return false;
  if (parent.agentId === agentId || parent.source !== 'lark') return true;
  const { appId, chatId, chatType } = parseLarkSourceId(parent.sourceId);
  if (chatType !== 'group' || !appId || !chatId) return true;
  const config = await readLarkConfig(repos.config, appId);
  if (config?.executionMode === 'layered' && [config.leaderAgentId, ...config.workerAgentIds ?? []].includes(agentId)) return true;
  const owner = actorId === installationOwnerTaskActor;
  const decision = await groups.authorize(appId, chatId, owner ? undefined : actorId, 'run.change_agent', sessionId, { installationOwner: owner });
  return decision?.allowed ?? true;
}

/** Recheck the approving human, even if the original native request is still pending. */
export async function authorizeWorkItemInteraction(repos: RepositoryBundle, groups: LarkGroupManager, parentSessionId: string, actorId: string, action: 'high_risk.execute' | 'terminal.write' | 'terminal.read', env: NodeJS.ProcessEnv = process.env, fetcher: typeof globalThis.fetch = globalThis.fetch): Promise<boolean> {
  const parent = await repos.sessions.get(parentSessionId);
  if (!parent) return false;
  if (parent.source !== 'lark') return actorId === installationOwnerTaskActor;
  const { appId, chatId, chatType } = parseLarkSourceId(parent.sourceId);
  if (!appId || !chatId) return false;
  const owner = actorId === installationOwnerTaskActor;
  if (chatType === 'group') {
    for (const required of new Set(action === 'terminal.read' ? [action] : [action, 'high_risk.execute'] as const)) {
      const decision = await groups.authorize(appId, chatId, owner ? undefined : actorId, required, parentSessionId, { installationOwner: owner, taskRequesterOpenId: actorId });
      if (decision && !decision.allowed) return false;
    }
  }
  if (action === 'terminal.read') return true;
  const policy = await workItemRiskPolicy(repos, groups, parentSessionId, actorId, undefined, env, fetcher);
  return !policy?.enabled || policy.authorized;
}
