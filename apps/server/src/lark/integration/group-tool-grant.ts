import type { PluginToolIdentity, RepositoryBundle } from '@dutydeck/shared';
import { larkAgentSessionBinding } from '../../agent-host/turn-authority.js';
import { TurnPeople } from '../../agent-host/turn-people.js';
import { readLarkConfig } from '../../bots/config.js';
import { confirmedInternal, foreignUserKey, readChatFacts } from '../../bots/group-facts.js';
import type { GroupToolUse } from '../../plugins/tool-grants.js';
import { pluginToolActionId } from '../../plugins/tool-ledger.js';
import { operationDigest } from '../../policy/role-boundary.js';
import { readRiskApproval } from '../coordinator/risk-approvals.js';
import type { LarkGroupManager } from '../groups/management.js';
import { larkRequestAuthor } from '../inbox/task-inbox.js';

/** 群成员授权接受内部群里的真人和本应用白名单内的机器人；用户授权（lark_users）只接受真人，私聊也算。审批续跑只继承真人原请求中经确认的那一次调用。 */
export async function isGroupToolMember(repos: RepositoryBundle, groups: Pick<LarkGroupManager, 'authorize' | 'isMember'>,
  identity: PluginToolIdentity, use: GroupToolUse) {
  const { sessionId, taskId, actor } = identity;
  const session = await repos.sessions.get(sessionId);
  const channel = session && larkAgentSessionBinding(session);
  const usersOnly = use.actorKind === 'lark_users';
  if (!channel || !usersOnly && channel.chatType !== 'group' || channel.appId !== identity.botAppId || channel.chatId !== identity.chatId) return false;
  const { appId, chatId, chatType } = channel;
  const authorOf = async (id: string, expectedMessage?: string) => {
    const request = repos.execution.getAcceptedTask(id)?.request;
    if (request?.sessionId !== sessionId || request.actor.kind !== 'channel' || request.actor.id !== actor.id) return;
    return new TurnPeople(repos.execution, async (app, message) => {
      if (expectedMessage && message !== expectedMessage) return;
      return larkRequestAuthor(repos.config, app, message, { sessionId, taskId: id, chatId, chatType, key: request.key });
    }).author(appId, request);
  };
  const author = await authorOf(taskId);
  if (!author) return false;
  if (author.bot) {
    if (usersOnly) return false;
    const config = await readLarkConfig(repos.config, appId, { readOnly: true });
    if (!config?.allowedBots?.some(bot => bot.openId === author.openId)) return false;
  }
  if (author.continues) {
    const r = await readRiskApproval(repos.config, appId, author.continues);
    const { call, bindingId, bindingRevision, toolId, resource } = use;
    if (!r?.decision?.approved || !['approved', 'started'].includes(r.status)
      || r.appId !== appId || r.taskId !== author.continues || r.continuationTaskId !== taskId || r.sessionId !== sessionId || r.runId !== identity.runId
      || r.actorId !== actor.id || !r.event.messageId || r.event.senderType !== 'user' || r.event.senderOpenId !== actor.id || r.event.chatType !== chatType || r.event.chatId !== chatId
      || use.operation !== 'invoke' || !bindingRevision || r.category?.kind !== 'tool' || r.category.tool !== toolId) return false;
    const original = await authorOf(r.taskId, r.event.messageId);
    if (!original || original.bot || original.continues) return false;
    const target = { bindingId, bindingRevision, resources: resource ? [resource] : r.category.resources ?? [] };
    if (operationDigest({ kind: 'tool', name: toolId, text: call?.input ?? r.command, cwd: '', target }) !== r.category.digest) return false;
    // 调用前后的复核须对上审批流程实际放行的调用和执行尝试。
    const consumed = r.category.consumed;
    if (consumed || call?.afterApproval) {
      if (!call || !consumed?.useId || r.startedAttempt !== identity.attemptId) return false;
      // 核对时账本只存了动作编号，用已放行的调用编号还原它，不再申请或消费批准。
      if ('actionId' in call ? pluginToolActionId(toolId, identity, consumed.useId) !== call.actionId : consumed.useId !== call.callId) return false;
    }
    if (call?.afterApproval && chatType === 'group') {
      const access = await groups.authorize(appId, chatId, actor.id, 'task.create', sessionId);
      if (access && !access.allowed) return false;
      if (!access) {
        const config = await readLarkConfig(repos.config, appId);
        if (!config || !await groups.isMember(config, chatId, actor.id)) return false;
      }
    }
  }
  // 私聊过机器人的其他租户的人在收到消息时已有登记。
  if (chatType === 'p2p') return !await repos.config.get(foreignUserKey(appId, actor.id));
  return confirmedInternal(await readChatFacts(repos.config, appId, chatId), new Date());
}
