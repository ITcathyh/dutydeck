import { larkFailureText } from './group-failure.js';
import { larkMessageAnchor } from '../inbox/message-anchor.js';
import type { ConfigRepository, PublicSessionSchedule } from '@dutydeck/shared';
import { RuntimeError, describeScheduleTrigger, installationOwnerTaskActor, renderScheduleMentions } from '@dutydeck/shared';
import type { SessionAutomationService } from '../../automation/session-automation.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { StoredLarkConfig } from '../../bots/config.js';
import type { LarkCardInput } from '../api/client.js';
import { collapsiblePanel, escapeCardInline, neutralizeCardTags } from '../../bots/card/card-elements.js';
import { renderGroupMention } from '../../bots/card-mentions.js';
import { safeLarkWebUrl } from '../../bots/card/card-actions.js';
import { sha256Hex } from '../../platform/hash.js';

export type LarkScheduleTarget = { appId: string; chatId: string; replyMessageId: string; replyInThread: boolean; messageId?: string };
export const scheduleConfirmationKey = (appId: string, messageId: string) => `lark.schedule_confirmation.${appId}.${messageId}`;

export function scheduleTargetVersion(target: LarkScheduleTarget): string {
  return sha256Hex(JSON.stringify([target.appId, target.chatId, target.replyMessageId, target.replyInThread === true]));
}

/** 通知正文里提到的人换成真正的 @；其余内容里的卡片标签一律失效。 */
export const scheduleNoticeText = (text: string) => renderScheduleMentions(neutralizeCardTags(text), openId => renderGroupMention(openId) ?? openId);

const cardTime = (value: string, timezone: string) => new Date(value).toLocaleString('zh-CN', { timeZone: timezone, hour12: false });

/** 列表里只写名字，不 @ 人：看一眼列表不该通知别人。 */
const namesFrom = (config: Pick<StoredLarkConfig, 'allowedUsers'>, viewer?: string) => (id: string) =>
  id === installationOwnerTaskActor ? 'Web 管理员' : id === viewer ? '你' : config.allowedUsers?.find(user => user.openId === id)?.name || `成员 ${id}`;

/** 等什么、等到什么时候、没等到怎么办；确认卡与列表共用。 */
function waitLines(schedule: PublicSessionSchedule, person: (id: string) => string, chatType?: string) {
  const { wait } = schedule;
  if (!wait) return [];
  return [`**等什么**：${renderScheduleMentions(escapeCardInline(wait.description), person)}`,
    `**最多等到**：${cardTime(wait.until, schedule.timezone)}（没等到就${wait.onTimeout === 'wake' ? '唤醒一次并说明没等到' : '只在这里说一声，不启动任务'}）`,
    ...(wait.repeat ? [`**持续等待**：每次等到都触发，最多 ${wait.maxFires} 次${wait.fireCount ? `，已触发 ${wait.fireCount} 次` : ''}`] : []),
    ...(wait.checkError ? [`**注意**：最近一次没查成（${escapeCardInline(larkFailureText(chatType, wait.checkError, '原因请联系管理员查看'))}），会继续重试`] : [])];
}

function groupLines(schedule: PublicSessionSchedule, person: (id: string) => string) {
  const { ownership } = schedule;
  if (ownership?.scope !== 'group') return [];
  return [`**归属**：本群。本群有操作权限的成员都能修改和停用；改了执行内容要重新确认才会继续`,
    `**负责人**：${ownership.responsibleId ? `${person(ownership.responsibleId)}${ownership.accepted ? '' : '（还没有亲自确认，第一次要由负责人点「确认启用」）'}` : '第一个点「确认启用」的人'}`,
    `**用谁的身份执行**：${ownership.identityRule === 'responsible' ? '始终用负责人的身份' : `最近一次点「确认启用」的人${schedule.enabled && ownership.runsAs ? `，现在是${person(ownership.runsAs)}` : ''}；此人失去本群权限后由负责人接手`}`];
}

/** 点确认就是认可的那份执行内容：启用确认卡与转移卡写的完全一样，正文放不下时另附可展开的全文。 */
function executionLines(schedule: PublicSessionSchedule, person: (id: string) => string) {
  const characters = Array.from(schedule.prompt.trim());
  const { condition, workTemplate } = schedule;
  return [`**做什么**：${escapeCardInline(characters.length > 140 ? characters.slice(0, 139).join('') + '…' : characters.join(''))}`,
    ...(schedule.wait ? waitLines(schedule, person) : [`**什么时候**：${describeScheduleTrigger(schedule.trigger, schedule.timezone)}`]),
    `**时区**：${escapeCardInline(schedule.timezone)}`,
    ...(condition.kind === 'ci_new_failure' ? [`**条件**：${escapeCardInline(condition.repository.slug)} 的提交 ${condition.headSha.slice(0, 12)} ${condition.workflow ? `在工作流「${escapeCardInline(condition.workflow)}」` : ''}出现新的失败构建时才执行`] : []),
    ...(schedule.completionCondition ? [`**直到**：${escapeCardInline(schedule.completionCondition)}（达成后自动停用）`] : []),
    ...(schedule.deadlineAt ? [`**截止**：${cardTime(schedule.deadlineAt, schedule.timezone)}（到点仍未完成就停用并告知）`] : []),
    // 飞书里没写模式的旧循环计划也是每次开新会话。
    workTemplate ? `**工作项模板**：${escapeCardInline(workTemplate.id)}（版本 ${workTemplate.version}），每次按模板启动一个工作项`
      : `**怎么执行**：${schedule.mode === 'independent' ? '在这个计划专用的工作区里' : schedule.mode === 'fresh' || !schedule.mode && schedule.trigger.kind !== 'at' ? '每次开新会话' : '接着原来的会话'}`];
}

const promptPanel = (schedule: PublicSessionSchedule, elementId: string) => Array.from(schedule.prompt.trim()).length > 140
  ? [collapsiblePanel(elementId, { tag: 'plain_text', content: '完整任务正文' }, [{ tag: 'div', text: { tag: 'plain_text', content: schedule.prompt.trim() } }])] : [];

const waitStates = { draft: '未启用', waiting: '在等', fired: '已等到', timed_out: '到时没等到', stopped: '已停止' } as const;

/** 转移归属的确认卡：说清楚转给谁、之后用谁的身份执行、还差谁确认。 */
export function scheduleTransferCard(schedule: PublicSessionSchedule, outcome?: 'done' | 'rejected'): LarkCardInput & { elements: Array<Record<string, unknown>> } {
  const transfer = outcome ? undefined : schedule.ownership?.transfer;
  const at = (id: string) => renderGroupMention(id) ?? id;
  const name = escapeCardInline(schedule.name);
  const wasGroup = schedule.ownership?.scope === 'group';
  const content = outcome === 'done' ? `「${name}」现在归${wasGroup ? '本群' : '个人'}所有。`
    : outcome === 'rejected' ? `「${name}」的转移已取消，归属和执行身份都没有变。`
    : !transfer ? `「${name}」的这次转移已经结束或过期。`
    : [`把「${name}」${transfer.to === 'personal' ? `转为 ${at(transfer.targetId)} 个人所有` : wasGroup ? `的负责人换成 ${at(transfer.targetId)}` : `转为本群所有，负责人是 ${at(transfer.targetId)}`}。`,
      transfer.to === 'personal' ? '生效后用新所有者的身份执行，只按个人权限管理。'
        : transfer.identityRule === 'responsible' ? '生效后始终用负责人的身份执行；本群有操作权限的成员都能修改和停用。'
          : wasGroup ? '生效后用新负责人的身份执行。' : '生效后先用原所有者的身份执行，原所有者失去本群权限时由负责人接手；本群有操作权限的成员都能修改和停用。',
      `还差 ${transfer.waitingFor.map(at).join('、')} 本人确认。全部确认之前，计划照原来的归属和身份继续运行。`,
      ...executionLines(schedule, at)].join('\n');
  const button = (decision: 'approve' | 'reject', label: string, type: string) => ({ tag: 'button', element_id: `schedule_transfer_${decision}`, text: { tag: 'plain_text', content: label }, type,
    behaviors: [{ type: 'callback', value: { dutydeck_schedule_transfer: schedule.id, transfer: transfer!.id, decision } }], margin: '0px' });
  return { taskId: schedule.id, taskName: schedule.name || '定时计划', readOnly: true, retryable: false,
    ...(transfer ? { state: 'running' as const, statusLabel: '等待双方确认', awaitingHuman: true } : { state: 'completed' as const, statusLabel: outcome === 'done' ? '已转移' : '已结束' }),
    elements: [{ tag: 'markdown', element_id: 'schedule_transfer', content },
      ...(transfer ? [...promptPanel(schedule, 'schedule_transfer_prompt'), button('approve', '确认转移', 'primary'), button('reject', '不转移', 'default')] : [])] };
}

/**
 * 飞书里面向人的建计划入口撞上同名计划时的中文说明：不新建，也不自动更新。
 * 不是同名冲突时返回 undefined，由调用方按原错误处理。
 */
export async function scheduleNameConflictNotice(error: unknown, automation: Pick<SessionAutomationService, 'listBySession'>, sessionId: string, actorId: string | undefined, name: string, config: Pick<StoredLarkConfig, 'webBaseUrl'>) {
  if (!(error instanceof RuntimeError) || error.code !== 'SESSION_AUTOMATION_SCHEDULE_NAME_CONFLICT') return undefined;
  const existing = (await automation.listBySession(sessionId, actorId).catch(() => undefined))?.schedules.find(item => item.name === name.trim());
  if (!existing) return `本对话已有同名定时任务「${escapeCardInline(name.trim())}」，未重复创建；如需修改请编辑该任务。`;
  const base = config.webBaseUrl?.trim().replace(/\/$/, '');
  const link = base ? safeLarkWebUrl(`${base}/?nav=automation&automationSession=${encodeURIComponent(sessionId)}&schedule=${encodeURIComponent(existing.id)}`) : undefined;
  return `本对话已有同名定时任务「${escapeCardInline(existing.name)}」（状态：${existing.enabled ? '启用' : '已停用'}），未重复创建；如需修改请编辑该任务。`
    + `\n\n${existing.enabled ? '停用' : '启用'}：\`/schedule ${existing.enabled ? 'disable' : 'enable'} ${existing.id}\``
    + (link ? `\n\n[在 Web 中编辑](${link})` : '');
}

/**
 * Agent 代建计划的确认卡，发出和点按钮后原位重绘共用：做什么、什么时候、发到哪。
 * 没启用时给「确认启用」，启用后给「停用」；按钮带 card: 'request'，回调据此只重绘这张卡。
 */
export function scheduleRequestCard(schedule: PublicSessionSchedule, target: LarkScheduleTarget, targetLink?: string): LarkCardInput & { elements: Array<Record<string, unknown>> } {
  const person = (id: string) => renderGroupMention(id) ?? id;
  const { wait } = schedule;
  const ended = wait && ['fired', 'timed_out'].includes(wait.state) ? wait : undefined;
  const next = schedule.nextDueAt ? new Date(schedule.nextDueAt).toLocaleString('zh-CN', { timeZone: schedule.timezone, hour12: false }) : undefined;
  const link = target.replyInThread ? safeLarkWebUrl(targetLink) : undefined;
  const canConfirm = !target.replyInThread || Boolean(link);
  return {
    taskId: schedule.id, taskName: schedule.name || '定时计划', readOnly: true, retryable: false,
    ...(ended ? { state: 'completed' as const, statusLabel: waitStates[ended.state] } : schedule.enabled ? { state: 'completed' as const, statusLabel: wait ? '正在等' : '已启用' } : { state: 'running' as const, statusLabel: '未启用', awaitingHuman: true }),
    elements: [
      { tag: 'markdown', element_id: 'schedule_request', content: [
        ...executionLines(schedule, person),
        `**发到哪**：${target.replyInThread ? link ? `[打开计划回报话题](${link})` : '暂时无法获取计划回报话题链接' : '本会话'}`,
        ...groupLines(schedule, person),
        ended ? `这条等待已经结束${ended.lastEvent ? `：${escapeCardInline(ended.lastEvent.summary)}` : ''}。`
          : schedule.enabled && wait ? '已启用，正在等。等到之后在这里接着做；不想等了点「取消等待」。'
          : schedule.enabled ? `已启用${next ? `，下一次 ${next}` : ''}。每次的结果卡上也能停用。`
          : canConfirm ? '当前未启用。核对回报位置后，点「确认启用」。' : '当前未启用。请到实际回报话题核对位置，再通过计划管理入口启用。'
      ].join('\n') },
      ...(!ended && (schedule.enabled || canConfirm) ? [{ tag: 'button', element_id: 'schedule_request_toggle', text: { tag: 'plain_text', content: schedule.enabled ? wait ? '取消等待' : '停用' : '确认启用' }, type: schedule.enabled ? 'default' : 'primary',
        behaviors: [{ type: 'callback', value: schedule.enabled ? { dutydeck_schedule_disable: schedule.id, card: 'request' }
          : { dutydeck_schedule_enable: schedule.id, card: 'request', revision: schedule.revision, delivery: scheduleTargetVersion(target), ...(link ? { targetLinkShown: true } : {}) } }], margin: '0px' }] : []),
      ...promptPanel(schedule, 'schedule_request_prompt')
    ]
  };
}

/** 本话题能看到的计划，加上本群其他话题里归本群的计划。 */
export async function visibleSchedules(automation: Pick<SessionAutomationService, 'listBySession'> & Partial<Pick<SessionAutomationService, 'listGroupSchedules'>>, sessionId: string, actorId: string | undefined): Promise<PublicSessionSchedule[]> {
  let denied: unknown;
  const own = await automation.listBySession(sessionId, actorId).then(list => list.schedules, error => {
    if (!(error instanceof RuntimeError) || error.code !== 'SESSION_AUTOMATION_FORBIDDEN') throw error;
    denied = error;
    return [];
  });
  const shared = (await automation.listGroupSchedules?.(sessionId, actorId) ?? []).filter(item => !own.some(mine => mine.id === item.id));
  if (denied && !shared.length) throw denied;
  return [...own, ...shared];
}

/** `/schedule group|personal 编号 [@某人]`：只发起转移，返回要双方点确认的卡；不是这两个命令时返回 undefined。 */
export async function proposeScheduleTransfer(automation: SessionAutomationService, sessionId: string, text: string, event: LarkMessageEvent, botOpenId?: string) {
  const [action, id] = text.trim().split(/\s+/);
  if (action !== 'group' && action !== 'personal' || !id) return undefined;
  // 命令文本里的 @ 已换成名字；开头叫机器人的那个 @ 不算。
  const people = event.mentions.filter(mention => mention.openId && mention.openId !== botOpenId && text.includes(`@${mention.name}`));
  if (people.length > 1) throw new RuntimeError('SCHEDULE_COMMAND_INVALID', '一次只能指定一个人', 400);
  const existing = (await visibleSchedules(automation, sessionId, event.senderOpenId)).find(item => item.id === id);
  if (!existing) throw new RuntimeError('SCHEDULE_NOT_FOUND', '当前话题没有此计划', 404);
  const target = people[0]?.openId;
  return scheduleTransferCard(await automation.proposeTransfer(existing.sessionId, id, action === 'group' ? { to: 'group', ...(target ? { responsibleId: target } : {}) } : { to: 'personal', ...(target ? { ownerId: target } : {}) }, event.senderOpenId!));
}

/** 返回回执文字；归群计划要先核对内容才能启用时，返回待确认的计划，由调用方发确认卡。 */
export async function executeScheduleCommand(automation: SessionAutomationService, store: ConfigRepository | undefined, sessionId: string, text: string, event: LarkMessageEvent, config: StoredLarkConfig): Promise<string | { confirm: PublicSessionSchedule }> {
  const [action, id, ...rest] = text.trim().split(/\s+/).filter(Boolean);
  if (!action) {
    const items = await visibleSchedules(automation, sessionId, event.senderOpenId);
    const person = namesFrom(config, event.senderOpenId);
    return items.map(item => {
      const { wait, ownership } = item;
      const change = ownership?.lastChange;
      return [`**${wait ? waitStates[wait.state] : item.enabled ? '已启用' : '已停用'} · ${item.name}**`, item.prompt, ...(wait ? waitLines(item, person, event.chatType) : [`下一次：${item.nextDueAt ?? '停用中'}`]),
        ...(ownership?.scope === 'group' ? [`归属：本群 · 负责人：${ownership.responsibleId ? person(ownership.responsibleId) : '待定'} · 执行身份：${ownership.runsAs ? person(ownership.runsAs) : '待定'}`] : []),
        ...(change ? [`最后修改：${person(change.actorId)}（${change.action}，${cardTime(change.at, item.timezone)}）`] : []),
        ...(item.disabledReason && (wait || ownership?.scope === 'group') ? [`停用原因：${renderScheduleMentions(larkFailureText(event.chatType, item.disabledReason, '计划不能继续执行，请联系管理员查看。'), person)}`] : []),
        ...(wait && ['fired', 'timed_out'].includes(wait.state) ? [] : [`${wait && item.enabled ? '取消等待：' : ''}\`/schedule ${item.enabled ? 'disable' : 'enable'} ${item.id}\``])].join('\n');
    }).join('\n\n') || '此话题暂无计划。\n\n`/schedule every 分钟 指令` 创建停用的计划；核对回执后用 `/schedule enable 编号` 启用。';
  }
  let schedule: PublicSessionSchedule;
  if (action === 'every' && id && rest.length) {
    const minutes = Number(id);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 525600) throw new RuntimeError('SCHEDULE_INTERVAL_INVALID', '分钟数须为 1 到 525600 的整数', 400);
    const prompt = rest.join(' ');
    try {
      schedule = await automation.createSchedule(sessionId, { name: prompt.slice(0, 100), prompt,
        trigger: { kind: 'interval', everySeconds: minutes * 60, anchorAt: '1970-01-01T00:00:00.000Z' }, timezone: 'Asia/Shanghai', dstPolicy: { gap: 'skip', overlap: 'first' }, condition: { kind: 'always' }, mode: 'fresh' }, event.senderOpenId, {
        key: `${config.appId}:${event.messageId}`,
        prepareDelivery: async automationId => {
          if (!store?.compareAndSet) throw new RuntimeError('SCHEDULE_ORIGIN_UNAVAILABLE', '无法持久保存此话题的回报位置', 503);
          await store.compareAndSet(`automation.delivery-target.${automationId}`, undefined, JSON.stringify({ appId: config.appId, chatId: event.chatId, replyMessageId: larkMessageAnchor(event), replyInThread: event.chatType === 'group' }));
        }
      });
    } catch (error) {
      const notice = await scheduleNameConflictNotice(error, automation, sessionId, event.senderOpenId, prompt.slice(0, 100), config);
      if (notice) return notice;
      throw error;
    }
    return `已保存「${schedule.name}」，每 ${minutes} 分钟在新会话里执行一次，当前停用。\n\n执行内容：${schedule.prompt}\n\n启用：\`/schedule enable ${schedule.id}\``;
  }
  if (['enable', 'disable'].includes(action) && id && !rest.length) {
    const existing = (await visibleSchedules(automation, sessionId, event.senderOpenId)).find(item => item.id === id);
    if (!existing) throw new RuntimeError('SCHEDULE_NOT_FOUND', '当前话题没有此计划', 404);
    try { schedule = await automation.updateSchedule(existing.sessionId, id, { expectedRevision: existing.revision, enabled: action === 'enable' }, event.senderOpenId); }
    catch (error) {
      if (error instanceof RuntimeError && error.code === 'SCHEDULE_CONFIRMATION_REQUIRED') return { confirm: existing };
      throw error;
    }
    return `「${schedule.name}」${schedule.enabled ? '已启用' : '已停用'}。${schedule.nextDueAt ? `\n下一次：${schedule.nextDueAt}` : ''}`;
  }
  throw new RuntimeError('SCHEDULE_COMMAND_INVALID', '用法：/schedule；/schedule every 分钟 指令；/schedule enable 编号；/schedule disable 编号；/schedule group 编号 [@负责人]；/schedule personal 编号 [@所有者]', 400);
}
