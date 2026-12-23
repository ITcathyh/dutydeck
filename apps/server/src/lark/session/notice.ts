import { processReplyCandidate } from '../delivery/result-route.js';
import { parseLarkSourceId, type RepositoryBundle, type Session } from '@dutydeck/shared';
import type { SessionNotice } from '@dutydeck/runtime';
import { safeLarkWebUrl } from '../../bots/card/card-actions.js';
import { larkUnknownTaskNoticeKey, larkUnknownTaskNoticeRecordKey } from '../coordinator/task-recovery.js';
import { readLarkConfig, type StoredLarkConfig } from '../../bots/config.js';
import type { PersistedLarkCardTask } from '../coordinator/coordinator.js';
import type { LarkCardService } from '../api/client.js';
import { withholdLarkNotice, type ExternalWithholdDeps, type LarkNoticePlace } from '../groups/external-withhold.js';
import { scheduleKey } from '../../automation/store.js';
import { replyTextOrSend, type DeliveryLog, type DeliveryTarget } from '../delivery/result-delivery.js';

type Target = DeliveryTarget & { appId: string };

/** 运行时写的这条提醒带会话编号和管理命令，留给 Web 时间线；发到飞书时换成普通成员看得懂的说法。 */
const workspaceBlockedText = '这条消息还没有开始执行：同一个代码仓库里还有一个没有处理完的任务。为避免两边同时改同一份代码，要等它处理完，之后这条会自动执行，不用重发；排队超过 24 小时会自动取消。';

/**
 * 运行时的会话提醒（见 SessionNotice）转到飞书：飞书会话回复到这条任务的卡片所在话题，任务没有卡片（定时任务等）时用会话最近一张卡片的话题；
 * 独立定时任务会话发到计划的回报位置。排队受阻的任务自己有卡片时，卡上已写明「排队受阻」，不再另发。其余会话只有 Web 上那条提醒。
 * 回复目标已撤回等平台明确不能回复时，飞书会话改为在原会话里新发；定时任务会话与同一计划的其他投递一致，不改发。
 */
export async function deliverLarkSessionNotice(repos: Pick<RepositoryBundle, 'config' | 'channelMappings'>,
  client: (config: StoredLarkConfig) => Pick<LarkCardService, 'sendText' | 'replyText' | 'callOpenApi'>, session: Session, notice: SessionNotice, log?: DeliveryLog, groups?: ExternalWithholdDeps['groups']) {
  const found = await noticeTarget(repos, session, notice);
  if (!found) return;
  const { target, requester } = found;
  // 已有 master 的结果未知提醒（含发送结果待确认的意图）继续沿用，避免另发一条同类消息。
  if (notice.kind === 'unknown_task_overdue' && notice.attemptId
    && await repos.config.get(larkUnknownTaskNoticeRecordKey(larkUnknownTaskNoticeKey(target.appId, session.id, notice.taskId, notice.attemptId)))) return;
  const config = await readLarkConfig(repos.config, target.appId);
  if (!config?.listening) return;
  const message = notice.kind === 'workspace_blocked' ? workspaceBlockedText : notice.message;
  // 和对账发的结果未知提醒用同一个 key：两条路径只私信一次。
  const unknownKey = notice.kind === 'unknown_task_overdue' && notice.attemptId ? larkUnknownTaskNoticeKey(target.appId, session.id, notice.taskId, notice.attemptId) : undefined;
  if (await withholdLarkNotice({ store: repos.config, groups, client, log }, { ...requester, appId: target.appId, chatId: target.chatId, sessionId: notice.sessionIds[0] ?? session.id },
    unknownKey ?? `session_notice:${notice.id}`, `你在群里的一个会话有提醒：${message}`)) return;
  const base = config.webBaseUrl?.replace(/\/$/, '');
  const links = base ? notice.sessionIds.flatMap(id => safeLarkWebUrl(`${base}/sessions/${encodeURIComponent(id)}`) ?? []) : [];
  const text = links.length ? `${message}\n\nWeb 处理入口：${links.join(' ')}` : notice.kind === 'workspace_blocked' ? `${message}\n\n需要尽快处理的话，请联系管理员。` : message;
  const idempotencyKey = `session_notice_${notice.id}`;
  await replyTextOrSend(client(config), target, { text, idempotencyKey }, log, '回复会话提醒失败，回退为会话内发送', repos.config);
}

async function noticeTarget(repos: Pick<RepositoryBundle, 'config' | 'channelMappings'>, session: Session, notice: SessionNotice): Promise<{ target: Target; requester: Pick<LarkNoticePlace, 'openId' | 'senderType' | 'chatType'> } | undefined> {
  if (session.source === 'schedule') {
    const raw = session.sourceId ? await repos.config.get(`automation.delivery-target.${session.sourceId}`) : undefined;
    // 定时投递一律不回退（见 automation-integration），提醒也一样：回复目标不可用时照旧抛出。
    try {
      const target = raw ? JSON.parse(raw) as Target : undefined;
      if (!target?.appId || !target.chatId) return undefined;
      const schedule = JSON.parse(await repos.config.get(scheduleKey(session.sourceId!)) ?? 'null') as { actorId?: string } | null;
      return { target: { ...target, allowReplyFallback: false }, requester: { openId: schedule?.actorId } };
    }
    catch { return undefined; }
  }
  if (session.source !== 'lark') return undefined;
  const { appId, chatId } = parseLarkSourceId(session.sourceId);
  if (!appId || !chatId) return undefined;
  const cards = (await repos.channelMappings.list(`lark-card:${appId}`)).filter(mapping => mapping.sessionId === session.id)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id))
    .flatMap(mapping => {
      try { const saved = JSON.parse(mapping.extra ?? 'null') as PersistedLarkCardTask | null; return saved?.chat_id === chatId ? [{ mapping, saved }] : []; }
      catch { return []; }
    });
  const own = cards.find(card => card.saved.runtime_task_id === notice.taskId);
  if (own && notice.kind === 'workspace_blocked') return undefined;
  const anchor = own ?? cards[0];
  // 私聊的卡片记录不写 reply_message_id，记录的 externalId 就是那条请求消息。
  const replyMessageId = anchor && (anchor.saved.reply_message_id ?? anchor.mapping.externalId);
  const target = { appId, chatId, ...(anchor && processReplyCandidate(anchor.saved, appId)), ...(replyMessageId?.startsWith('om_') ? { replyMessageId, ...(anchor!.saved.reply_in_thread === true ? { replyInThread: true } : {}) } : {}) };
  return { target, requester: { openId: anchor?.saved.sender_open_id, senderType: anchor?.saved.sender_type, chatType: anchor?.saved.chat_type } };
}
