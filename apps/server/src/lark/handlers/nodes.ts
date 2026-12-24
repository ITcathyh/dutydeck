import { RuntimeError } from '@dutydeck/shared';
import { parseNodeCommand } from '../../nodes/chat-command.js';
import { larkFailureText } from '../cards/group-failure.js';
import { larkCommandEcho } from '../commands/commands.js';
import type { ChatCommandHandler } from './command-context.js';

export const handleNode: ChatCommandHandler = async ctx => {
  const { event, config, replyCard, route, scopeId } = ctx, tasks = ctx.nodeTasks!;
  const refuse = async (reason: string) => { await replyCard('/node 未执行', reason, { failed: true }); return 'handled' as const; };
  // Agent 代发、场景合成的消息没有本人当场发出的命令作依据。
  if (!event.senderOpenId || event.replyKey || event.scenario) return refuse('这条命令只能由机器人管理员本人在飞书里发送。');
  const place = { appId: config.appId, chatId: event.chatId, chatType: event.chatType, scopeId, messageId: event.messageId,
    ...(event.replyMessageId ? { replyMessageId: event.replyMessageId } : {}), ...(event.threadId ? { threadId: event.threadId } : {}), ...(event.rootId ? { rootId: event.rootId } : {}) };
  const refused = await tasks.refusal(place, event.senderOpenId, { senderTenantKey: event.senderTenantKey, tenantKey: event.tenantKey });
  if (refused) return refuse(refused);
  const command = parseNodeCommand(route.argsText, tasks.machines());
  if (command.kind === 'error') return refuse(larkCommandEcho(command.message, 400));
  const request = { place, requesterId: event.senderOpenId };
  try {
    if (command.kind === 'continue') await tasks.continue({ ...request, prompt: command.prompt, waitForNode: command.waitForNode, quoted: [event.parentId, event.rootId].filter((id): id is string => Boolean(id)) });
    else await tasks.open({ ...request, ...command });
  } catch (error) {
    if (error instanceof RuntimeError) return refuse(larkFailureText(event.chatType, error, '没有派出去，请稍后再试；还是不行，请联系管理员。'));
    throw error;
  }
  return 'handled';
};
