import type { CommandContext } from '../handlers/command-context.js';
import type { LarkLaunchOptions } from './new-session.js';
import type { Session } from '@dutydeck/shared';
import { earliestTask } from '../../tasks/earliest-task.js';
import { larkForkWorkspaceMode, larkNativeForkId } from './branches.js';

export type LarkForkReview = { scopeId: string; sourceTaskId: string; actorId: string; agentId: string; revision: string; permissionMode: Session['permissionMode'] };
export const larkForkReviewExpired = '复核尚未派发。来源权限或复核设置已变化，请回源话题发送 /agents 重新确认。';

export type ForkContext = Pick<CommandContext, 'config' | 'event' | 'sessionId' | 'runtime' | 'isTaskOperatorAllowed' | 'larkTaskOrigin' | 'validateNewSession'>;

export async function readForkSource(ctx: ForkContext) {
  const { config, event, sessionId } = ctx;
  if (event.chatType !== 'group' && config.p2pMode !== 'thread') throw new Error('当前私聊整段共用一个会话，没有独立话题，不能并行开分身。请在机器人设置把私聊模式改成“每条消息一个话题”后再试。');
  if (!sessionId) throw new Error('当前没有可分身的会话，或未接入新话题存储。请先在此话题开始一个任务。');
  const source = await ctx.runtime.getSession(sessionId);
  if (!source || source.archivedAt || ['stopped', 'failed'].includes(source.state)) throw new Error('源会话已关闭，请先恢复它再开分身。');
  const tasks = await ctx.runtime.getTasks?.(source.id) ?? [];
  const first = earliestTask(tasks);
  if (!first || !await ctx.isTaskOperatorAllowed(config, event, { id: first.id, sessionId: source.id }, 'task.view_result')) throw new Error('当前账号没有访问源会话的权限。');
  const requester = (await ctx.larkTaskOrigin(config, event.chatId, { id: first.id, sessionId: source.id }))?.requester;
  if (!requester || requester !== event.senderOpenId) throw new Error('分身沿用源会话的请求人，请由源会话的第一条任务发起人开分身；无法核实原请求人时不能开分身。');
  return { source, tasks, sourceTaskId: first.id };
}

export async function prepareLarkFork(ctx: ForkContext, options: LarkLaunchOptions | undefined, review = false) {
  const { config, event } = ctx;
  const { source, tasks, sourceTaskId } = await readForkSource(ctx);
  const sourceConfig = { ...config, defaultAgentWeights: undefined, defaultAgentId: source.agentId, defaultModel: source.model, defaultReasoningEffort: source.reasoningEffort, workspace: source.cwd };
  const explicit = options ? await ctx.validateNewSession(sourceConfig, event, options) : {};
  const switchingAgent = explicit.agentId !== undefined && explicit.agentId !== source.agentId;
  const agent = (await ctx.runtime.listAgents?.())?.find(item => item.id === source.agentId);
  if (!agent) throw new Error('找不到源会话的 Agent。');
  const cwd = explicit.cwd ?? source.cwd;
  const workspaceMode = await larkForkWorkspaceMode(cwd, explicit.workspaceMode);
  // A copied Codex rollout in the same cwd also carries its parent's marker.
  // Keep that case on handoff so later native discovery cannot choose the child as its parent.
  const nativeForkSessionId = review || (agent.adapterId ?? agent.id) === 'codex' && workspaceMode === 'shared' && cwd === source.cwd
    ? undefined : larkNativeForkId(source, agent, explicit.agentId ?? source.agentId);
  const launchOptions = { useAgentDefaults: true, agentId: source.agentId, cwd, ...(!switchingAgent && source.model ? { model: source.model } : {}), ...(!switchingAgent && source.reasoningEffort ? { reasoningEffort: source.reasoningEffort } : {}),
    workspaceMode, ...explicit,
    ...(nativeForkSessionId ? { nativeForkSessionId } : {}) };
  return { source, tasks, sourceTaskId, launchOptions, nativeForkSessionId };
}
