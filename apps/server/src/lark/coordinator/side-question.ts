import { jsonSha256 } from '../../platform/hash.js';
import { readLarkConfig, type StoredLarkConfig } from '../../bots/config.js';
import { clock } from '../context/group-task-context.js';
import { legacyBtwCommands } from '../commands/plugin-commands.js';
import { sideQuestionReply, sideQuestionReplyStatus, sideReplyPrefix, sideUsage, type SideQuestionStatus } from '../inbox/side-question.js';
import { matchesLarkForkTopic, verifiedLarkForkRoot } from '../inbox/task-inbox.js';
import { findLarkThreadContinuation, larkGroupKey, resolveLarkScopeId } from '../session/resolver.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { IntakeDependencies } from './inbound.js';
import { withLarkContextReadTimeout } from '../agent-tools/context-read-timeout.js';
import type { CoordinatorState } from './state.js';
import type { PersistedLarkCardTask } from './turn-record.js';

const waitingQuestion = /^(?:在等谁|等什么|为什么没动|卡在哪里|卡在哪了|waiting)[？?。！!]*$/i;
const unavailable = '无法确认你发起的当前轮次。请回原任务话题查询。';
type Published = PersistedLarkCardTask['published_progress'];

export function sideAnswer(question: string, progress: Published, live: { queued: number; waiting?: string }) {
  const text = question.trim().replace(/[？?。！!]+$/u, '');
  const source = progress ? `任务卡 · ${clock(progress.at)}` : '';
  if (!text || /^(?:进度|进展|做到哪了|进度怎么样|现在在做什么|status|progress)$/i.test(text)) {
    const lines = progress && [progress.phase, progress.step].filter(Boolean).join('\n');
    return [lines ? `${source}\n${lines}` : '这轮尚无可核对的公开进度。', !text && sideUsage].filter(Boolean).join('\n');
  }
  if (waitingQuestion.test(text)) return live.waiting ?? '尚未收到新的执行回执。';
  if (/^(?:还有多少|还剩多少|排队|排队多少|queue)$/i.test(text)) return `当前会话有 ${live.queued} 项排队。无法据此估计完成比例。`;
  if (/^(?:后台在做什么|后台|后台任务|background)$/i.test(text)) return progress?.background
    ? `${source}\n${progress.background}` : '本轮暂无可核对的后台状态。';
  const reason = text.match(/^(?:为什么|为何)(.+)$/u)?.[1]?.trim();
  if (reason) {
    const line = progress?.phase;
    return line && line.includes(reason) && /(?:因为|原因是|理由是|为了|因此)/u.test(line)
      ? `${source} 的公开说明\n「${line}」` : '当前进度没有说明原因。';
  }
  return '这里只能查询。要改变工作，请使用原任务上的操作。\n' + sideUsage;
}

export async function answerSideQuestion(state: CoordinatorState, parts: IntakeDependencies, event: LarkMessageEvent,
  config: StoredLarkConfig, question: string, textOnly: boolean) {
  const started = Date.now();
  const { appId } = config;
  const { chatId, messageId, senderOpenId: actor } = event;
  const inbox = await parts.core.inbox.claimSideQuestion(appId, event);
  if (!inbox) return;
  const record = { questionId: messageId };
  if (event.senderType !== 'user' || !actor || event.scenario || !messageId.startsWith('om_')) return;
  const scopeId = await resolveLarkScopeId(event, config, state.chatModeResolver);
  const groupKey = larkGroupKey(event, scopeId, appId);
  const allowed = (current: StoredLarkConfig, sessionId?: string) => parts.core.currentAccess(current, chatId, event.chatType,
    actor, 'task.view_result', sessionId, actor);
  const resolve = async (current: StoredLarkConfig) => {
    const group = state.groups.get(groupKey) ?? { tail: Promise.resolve() };
    // 限流交接期间原会话可能暂时解绑。只有同一组、同一轮、同一尝试才可说明还在等待交接。
    const switching = [...state.tasks.values()].flatMap(item => {
      const pending = item.quotaSwitch;
      return pending && item.group === group && item.epoch === (group.epoch ?? 0) && item.sessionId === pending.sessionId && item.turn === pending.turn
        && item.runtimeTaskId === pending.taskId && item.config.appId === appId && item.scopeId === scopeId
        && item.event.chatId === chatId && item.event.senderOpenId === actor ? [pending] : [];
    });
    if (switching.length > 1) return;
    const handover = switching[0];
    const bound = group.sessionId ?? handover?.sessionId ?? (await parts.routing.findScopeSession(current, event, scopeId, group))?.id;
    const continuation = !bound && event.threadId && event.rootId
      ? await findLarkThreadContinuation(state.runtime, current, event, scopeId, state.cardMappings) : undefined;
    const sessionId = bound ?? continuation?.id;
    if (!sessionId || group.retiredSessionIds?.has(sessionId) && handover?.sessionId !== sessionId || !state.runtime.getTasks) return;
    if (!await allowed(current, sessionId)) throw new Error('SIDE_QUESTION_DENIED');
    const session = await state.runtime.getSession(sessionId);
    if (!session || session.id !== sessionId || session.archivedAt) return;
    const tasks = await state.runtime.getTasks(sessionId);
    const running = tasks.filter(task => task.status === 'running');
    const task = handover && !running.length ? tasks.find(item => item.status === 'failed' && item.id === handover.taskId
      && item.currentAttemptId === handover.attemptId && sessionId === handover.sessionId) : running.length === 1 ? running[0] : undefined;
    if (!task?.currentAttemptId || task.sessionId !== sessionId || event.createTime && Number(event.createTime) < Date.parse(task.createdAt)) return;
    const { mapping, saved } = await parts.reconcile.cardTaskFor(appId, sessionId, task.id);
    if (!mapping || mapping.sessionId !== sessionId || !saved || !saved.turn || saved.runtime_task_id !== task.id || saved.app_id !== appId || saved.chat_id !== chatId
      || saved.chat_type !== event.chatType || saved.sender_type !== 'user' || saved.sender_open_id !== actor
      || event.createTime && Number(event.createTime) < saved.started_at
      || task.status === 'failed' && saved.turn !== handover?.turn) return;
    if (saved.thread_id && saved.thread_id !== event.threadId) {
      const { chatType } = event;
      if (saved.scope_id !== scopeId || chatType !== 'group' && !(chatType === 'p2p' && current.p2pMode === 'thread')) return;
      const root = await verifiedLarkForkRoot(state.workflowOptions.store, {
        appId, chatId, chatType, messageId: mapping.externalId, threadId: saved.thread_id, scopeId, sessionId, taskId: task.id, turn: saved.turn
      });
      if (!matchesLarkForkTopic(root, event)) return;
    }
    // /status 等只读命令也会把顶层会话缓存进话题组。缓存能定位会话，不能代替根消息的续接授权。
    if (saved.scope_id !== scopeId) {
      if (mapping.externalId !== event.rootId || saved.scope_id !== 'user:' + actor) return;
      const root = continuation ?? await findLarkThreadContinuation(state.runtime, current, event, scopeId, state.cardMappings);
      if (root?.id !== sessionId) return;
    }
    const live = state.tasks.get(mapping.externalId);
    if (live && (live.turn !== saved.turn || live.runtimeTaskId !== task.id || live.cardMessageId !== saved.card_message_id)) return;
    if (task.status === 'failed') {
      const prior = await parts.core.inbox.lookup(appId, mapping.externalId);
      if (prior?.state !== 'accepted' || prior.sessionId !== sessionId || prior.taskId !== task.id || prior.turn !== saved.turn
        || prior.quotaSwitch?.turn === saved.turn) return;
    }
    const origin = state.runtime.getAcceptedTask?.(task.id)?.request?.actor;
    if (origin?.kind !== 'channel' || origin.appId !== appId || origin.id !== actor) return;
    const identity = { sessionId, taskId: task.id, attemptId: task.currentAttemptId, turn: saved.turn, cardId: saved.card_message_id, handover: task.status === 'failed' };
    const published = saved.published_progress;
    const progress = published && published.cardId === identity.cardId && published.turn === identity.turn
      && published.taskId === identity.taskId && published.attemptId === identity.attemptId ? published : undefined;
    return { identity, progress, queued: tasks.filter(task => task.status === 'queued').length,
      stopping: live?.state === 'interrupting' || saved.state === 'interrupting' };
  };
  const conflicts = legacyBtwCommands({ botAppId: appId, cwd: config.workspace });
  const target = textOnly && !conflicts.length ? await resolve(config) : undefined;
  const identity = target?.identity;
  if (!identity && !await allowed(config)) return;
  const beforeSend = async () => {
    const original = await withLarkContextReadTimeout(signal => state.service.getMessage(messageId, signal), '核对旁问原文');
    if (original.deleted || original.updated || original.chatId !== chatId || original.messageId !== messageId
      || original.sender.type !== 'user' || original.sender.id !== actor || original.threadId !== event.threadId
      || original.rootId !== event.rootId || original.parentId !== event.parentId) throw new Error('SIDE_QUESTION_UNAVAILABLE');
    let fresh = await readLarkConfig(state.workflowOptions.store, appId);
    if (!fresh?.listening || fresh.revision !== config.revision) throw new Error('SIDE_QUESTION_DISABLED');
    if (event.chatType === 'group' && state.groupManager) fresh = await state.groupManager.resolved(fresh, chatId);
    if (fresh.managedGroup?.bindingId !== config.managedGroup?.bindingId || fresh.managedGroup?.revision !== config.managedGroup?.revision
      || await resolveLarkScopeId(event, fresh, state.chatModeResolver) !== scopeId
      || (identity ? jsonSha256((await resolve(fresh))?.identity ?? {}) !== jsonSha256(identity) : !await allowed(fresh))
      || state.stopped) throw new Error('SIDE_QUESTION_OBSOLETE');
  };
  const reference = { ...record, scopeId, ...(identity && { sessionId: identity.sessionId, taskId: identity.taskId, attemptId: identity.attemptId, turn: identity.turn }) };
  await parts.core.inbox.markSideQuestion(inbox, reference);
  const reply = (status: SideQuestionStatus, text: string, kind: 'receipt' | 'answer' | 'failure') => state.service.replyText({
    messageId, replyInThread: Boolean(event.threadId), text: sideQuestionReply(status, text),
    idempotencyKey: jsonSha256([appId, chatId, scopeId, identity, messageId, kind]), retry: false, beforeSend
  });
  const getAnswer = async () => {
    if (conflicts.length) return `当前有同名插件，请先为插件命令改名。原命令可用 ${conflicts.join('、')}。`;
    if (!textOnly) return '旁问只支持纯文字。请单独发送 /btw 和问题。';
    if (!target || !identity) return question ? unavailable : unavailable + '\n' + sideUsage;
    let waiting: string | undefined;
    if (waitingQuestion.test(question)) {
      if (identity.handover) waiting = '原任务限流，尚未交接。';
      else if (target.stopping) waiting = '已请求停止，正在等执行端确认。';
      else if (typeof state.runtime.getLatestPermissionRequest === 'function' && await parts.runner.steeringPermissionStatus(identity.sessionId, identity) === 'confirmed-pending') {
        waiting = '正在等有权限的成员审批。';
      } else {
        const asks = await parts.core.workflows.pendingAsks(appId, identity.sessionId);
        if (asks.some(ask => ask.taskId === identity.taskId && ask.turn === identity.turn && ask.event.chatId === chatId)) {
          waiting = '正在等原提问的接收人回答。';
        } else if (target.queued && state.runtime.isQueueHeld?.()) waiting = '新任务暂时排队，等待恢复调度。';
      }
    }
    return sideAnswer(question, target.progress, { queued: target.queued, waiting });
  };
  let receiptId: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  const pending = getAnswer();
  try {
    if (identity && await Promise.race([pending.then(() => false), new Promise<boolean>(done => {
      timer = setTimeout(() => done(true), Math.max(0, 2000 - (Date.now() - started)));
    })])) {
      receiptId = (await reply('querying', '正在核对本轮进度。', 'receipt')).messageId;
      await parts.core.inbox.markSideQuestion(inbox, { ...reference, receiptId });
    }
  } finally { clearTimeout(timer); }
  let answer: string;
  try { answer = await pending; }
  catch (error) {
    const failed = await reply('failed', '查询失败，未能核对这条旁问。', 'failure').catch(() => undefined);
    if (failed) await parts.core.inbox.markSideQuestion(inbox, { ...reference, receiptId, replyId: failed.messageId });
    throw error;
  }
  const status = sideQuestionReplyStatus(answer) === 'no_facts' ? 'no_facts' : 'answered';
  const result = await reply(status, answer, 'answer');
  await parts.core.inbox.markSideQuestion(inbox, { ...reference, receiptId, replyId: result.messageId });
}
