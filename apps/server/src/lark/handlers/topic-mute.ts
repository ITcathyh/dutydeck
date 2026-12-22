import { larkMemberName } from '../session/member-name.js';
import { commandTopicIds, readTopicMute, setTopicMute, topicMuteLine } from '../session/topic-mute.js';
import type { ChatCommandHandler } from './command-context.js';

const change = (muted: boolean): ChatCommandHandler => async ctx => {
  const { config, event, scopeId, route, store, replyCard } = ctx;
  const name = muted ? 'mute' : 'unmute';
  if (route.argsText) {
    await replyCard(`/${name} 未执行`, `**用法：\`/${name}\`**\n\n这条命令不带其他内容，只对当前话题生效${muted ? '，静音不会自动过期' : ''}。`, { failed: true });
    return 'handled';
  }
  const topic = event.chatType === 'group' ? commandTopicIds(event, scopeId) : undefined;
  if (!topic) {
    await replyCard(`/${name} 未执行`, `**请在要${muted ? '静音' : '解除静音'}的群话题里发送这条命令。**\n\n静音只针对单个话题；私聊和群里的普通消息没有话题可以静音。`, { failed: true });
    return 'handled';
  }
  const current = await readTopicMute(store, config.appId, event.chatId, topic);
  if (Boolean(current) === muted) {
    await replyCard(muted ? '本话题已经静音' : '本话题没有静音', muted ? topicMuteLine(current!) : '没有需要解除的静音，我会照常接话。');
    return 'handled';
  }
  const by = event.senderOpenId!;
  const at = new Date().toISOString();
  const person = await larkMemberName(ctx.service, config, event.chatId, by);
  await setTopicMute(store, config.appId, event.chatId, topic, { muted, by, ...(person ? { name: person } : {}), at });
  await replyCard(muted ? '本话题已静音' : '本话题已解除静音', muted
    ? '**没有 @ 我的消息，我不再接话，也不再判断要不要处理；进度和提醒也不发了。**\n\n@ 我和斜杠命令照常。已经在跑的任务会照常做完并发结果，需要你们审批或回答的卡片照发。定时任务只在没做成或需要人处理时发言。\n\n只影响这个话题，不会自动过期；发送 `/unmute` 解除。'
    : '**我会按本群原来的设置继续接话，进度和提醒也恢复。**');
  return 'handled';
};
export const handleMute = change(true);
export const handleUnmute = change(false);
