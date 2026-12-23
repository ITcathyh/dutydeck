// 远端任务接到飞书：核对谁能在哪里用、发卡和改卡、从远端事件里取最终回答。
import type { AgentEvent, PolicyAction, PolicyDecision, RepositoryBundle, StoredLarkConfig } from '@dutydeck/shared';
import { MAX_RESULT_CHARS, NodeCardError, type NodeChatChannel, type NodeChatPlace, type NodeChatView } from '../../nodes/chat-tasks.js';
import { allowedHighRiskActor } from '../../policy/high-risk.js';
import { jsonSha256 } from '../../platform/hash.js';
import { redactTraceText } from '../../platform/secret-redaction.js';
import type { UsageLedger } from '../../usage/ledger.js';
import { larkExecutionConfirmed, readLarkConfig } from '../../bots/config.js';
import { LarkServiceError } from '../../bots/errors.js';
import { externalGroupDeniedReason } from '../../bots/group-facts.js';
import { larkNotice, larkQuietHoursEndAt, type LarkNoticeKind } from '../../bots/notify-tier.js';
import type { NodeChatNotice } from '../../nodes/chat-notices.js';
import { buildLarkCard } from '../cards/layout.js';
import { nodeTaskCardInput, nodeTaskNoticeText } from '../cards/node-task-card.js';
import { renderLarkCardElements } from '../cards/renderer.js';
import { isLarkMessageUnupdatable } from '../cards/renderer-errors.js';
import { loadLarkTaskEvents } from '../cards/task-events.js';
import type { LarkCardService } from '../api/client.js';
import { isLarkReplyTargetUnavailable } from '../api/gate.js';
import { sendTaskCard } from '../coordinator/core.js';
import type { LarkGroupManager } from '../groups/management.js';
import { larkReplyContext } from '../session/resolver.js';
import { readTopicMute, scopeTopicIds, topicIds } from '../session/topic-mute.js';

export interface NodeChatChannelOptions {
  repositories: Pick<RepositoryBundle, 'config' | 'collaboration'>;
  groups: Pick<LarkGroupManager, 'externalStatus' | 'botAdmin' | 'authorize' | 'resolved'>;
  client(config: StoredLarkConfig): LarkCardService;
  usage: Pick<UsageLedger, 'refusal'>;
  executionPolicy?: { authorize(boundary: 'listener' | 'session' | 'high_risk', action: PolicyAction): Promise<PolicyDecision> };
}

const adminOnly = '只有机器人管理员能把任务派给其他机器。高危操作名单和发起人权限目前不会带到那台机器上，放开给其他成员等于绕过这个机器人的风险控制。';
/** 飞书给出业务码就是明确拒收；没有业务码（超时、断线）或服务端出错时可能已经送达。 */
const definite = (error: unknown) => error instanceof LarkServiceError && (Number.isFinite(error.upstreamCode) && !(Number(error.details?.upstreamHttpStatus) >= 500) || error.code === 'LARK_CARD_BUDGET_EXCEEDED');
const noticeKinds: Record<NodeChatNotice['kind'], LarkNoticeKind> = { completed: 'result', failed: 'failure_receipt', unsent: 'failure_receipt', unknown: 'unknown_task_notice', waiting: 'permission_card' };
const resultLimits = [MAX_RESULT_CHARS, 1_500, 400];

export function createNodeChatChannel({ repositories: repos, groups, client, usage, executionPolicy }: NodeChatChannelOptions): NodeChatChannel {
  const bot = async (appId: string) => {
    const config = await readLarkConfig(repos.config, appId);
    if (!config?.listening) throw new NodeCardError('机器人已停用或没有在监听。', false);
    return config;
  };
  /** 机器人级管理员。没接入群管理的机器人没有管理员角色，只认部署时配置的非空白名单，和工作区审批规则同一口径。 */
  const administrator = async (config: StoredLarkConfig, openId: string) => {
    const managed = await groups.botAdmin(config.appId, openId);
    if (managed !== undefined) return managed;
    return config.allowedUsers.some(user => user.openId === openId)
      || config.allowedEmails.length > 0 && (await client(config).getUserEmails(openId)).some(email => config.allowedEmails.includes(email));
  };
  const input = (view: NodeChatView, webBaseUrl: string | undefined) => {
    // 渲染器在整卡超出大小时会丢掉正文和按钮，这里核对每个元素都还在，不在就把回答截得更短。
    for (const limit of resultLimits) {
      const candidate = nodeTaskCardInput(view, webBaseUrl, limit), drawn = JSON.stringify(buildLarkCard(candidate));
      if (candidate.elements!.every(element => drawn.includes(`"${String(element.element_id)}"`))) return candidate;
    }
    return nodeTaskCardInput({ ...view, task: { ...view.task, result: undefined, ...(view.task.result ? { resultState: 'missing' as const } : {}) } }, webBaseUrl, 0);
  };
  const anchor = (place: NodeChatPlace) => ({ messageId: place.messageId, chatId: place.chatId, chatType: place.chatType, messageType: 'text', content: '', mentions: [],
    ...(place.replyMessageId ? { replyMessageId: place.replyMessageId } : {}), ...(place.threadId ? { threadId: place.threadId } : {}), ...(place.rootId ? { rootId: place.rootId } : {}) });

  return {
    refusal: async (place, openId, action, requesterId, actor) => {
      const config = await readLarkConfig(repos.config, place.appId);
      if (!config?.listening || !larkExecutionConfirmed(config)) return '机器人已停用、没有在监听，或执行权限还没有确认。';
      const group = place.chatType !== 'p2p';
      if (group) {
        const external = await groups.externalStatus(config, place.chatId, actor ? { actor } : {});
        if (external.denied) return externalGroupDeniedReason;
        if (external.state === 'external') return '外部群里不能把任务派给其他机器，请在内部群或和机器人的私聊里使用。';
        if (external.state !== 'internal') return '暂时无法确认这个群是不是外部群，没有执行。请稍后重试，或在和机器人的私聊里使用。';
      }
      if (!await administrator(config, openId)) return adminOnly;
      const decision = group ? await groups.authorize(place.appId, place.chatId, openId, action, undefined, { taskRequesterOpenId: requesterId ?? openId }) : undefined;
      if (decision && !decision.allowed) return action === 'high_risk.execute' ? '你在本群没有高危操作权限，不能批准。' : '你现在不能在本群执行这个操作。';
      if (action === 'high_risk.execute' && !decision && !await allowedHighRiskActor(config, openId, id => client(config).getUserEmails(id))) return '你不在这个机器人的高危操作名单里，不能批准。';
      const policy = await executionPolicy?.authorize(action === 'high_risk.execute' ? 'high_risk' : 'listener', action);
      if (policy && !policy.allowed) return policy.reason;
      return action === 'task.create' ? usage.refusal(place.appId, place.chatId, { namespace: 'lark', key: place.messageId, actor: { kind: 'channel', appId: place.appId, id: openId } },
        true, place.chatType === 'p2p' ? 'private' : 'shared') : undefined;
    },
    paused: async place => place.chatType !== 'p2p' && (await repos.collaboration.getSettings({ appId: place.appId, chatId: place.chatId })).notificationsPaused,
    digest: view => jsonSha256(buildLarkCard(input(view, 'https://web.invalid'))),
    send: async view => {
      const { task } = view, config = await bot(task.place.appId);
      try { return (await sendTaskCard(client(config), anchor(task.place), { ...input(view, config.webBaseUrl), permissionMode: 'ask', idempotencyKey: task.id })).messageId; }
      catch (error) { throw new NodeCardError(error instanceof Error ? error.message : '发送失败', definite(error)); }
    },
    update: async view => {
      const config = await bot(view.task.place.appId);
      try { await client(config).update({ ...input(view, config.webBaseUrl), permissionMode: 'ask', messageId: view.task.card.messageId! }); }
      catch (error) { if (isLarkMessageUnupdatable(error)) throw new NodeCardError(error.message, true); throw error; }
    },
    noticeGate: async (place, kind) => {
      const config = await readLarkConfig(repos.config, place.appId);
      if (!config?.listening || larkQuietHoursEndAt(config.notifyQuietHours, Date.now()) !== undefined) return 'hold';
      if (place.chatType === 'p2p') return 'send';
      if ((await repos.collaboration.getSettings({ appId: place.appId, chatId: place.chatId })).notificationsPaused) return 'hold';
      if (kind === 'completed' && await readTopicMute(repos.config, place.appId, place.chatId, [...topicIds(place), ...scopeTopicIds(place.scopeId)])) return 'drop';
      const external = await groups.externalStatus(config, place.chatId);
      return external.denied || external.state === 'external' ? 'drop' : external.state === 'internal' ? 'send' : 'hold';
    },
    notify: async (task, notice, idempotencyKey) => {
      const { place, requesterId } = task, config = await bot(place.appId), service = client(config), event = anchor(place), group = place.chatType !== 'p2p';
      const settings = group ? await groups.resolved(config, place.chatId) : config;
      const { mention } = larkNotice(noticeKinds[notice.kind], settings, { chatType: place.chatType, senderOpenId: requesterId, senderType: 'user' });
      const text = `${mention ? `<at user_id="${requesterId}"></at> ` : ''}${nodeTaskNoticeText(task, notice)}`;
      const post = () => service.sendText({ chatId: place.chatId, text, idempotencyKey });
      try {
        // 原消息已撤回时回复不了，改为直接发到群里；其他失败可能已经送达，不换接口。
        return (group ? await service.replyText({ ...larkReplyContext(event), text, idempotencyKey }).catch(error => { if (!isLarkReplyTargetUnavailable(error)) throw error; return post(); }) : await post()).messageId;
      } catch (error) { throw new NodeCardError(error instanceof Error ? error.message : '发送失败', definite(error)); }
    },
    outcome: async (read, sessionId, taskId, status) => {
      const events = await loadLarkTaskEvents({ getRecentEvents: (_id, limit) => read(limit) }, sessionId, taskId, 500);
      if (status === 'completed') {
        const final = renderLarkCardElements(events, { hideTraceOnComplete: true } as StoredLarkConfig, true, 'result', { state: 'completed' }).find(element => element.element_id === 'final_output')?.content;
        return typeof final === 'string' ? redactTraceText(final) : undefined;
      }
      const failure = (events as AgentEvent[]).filter(event => event.type === 'error').at(-1)?.data as { message?: unknown } | undefined;
      return typeof failure?.message === 'string' ? redactTraceText(failure.message) : undefined;
    }
  };
}
