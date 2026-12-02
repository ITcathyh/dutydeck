import type { RepositoryBundle, TaskRecord } from '@dutydeck/shared';
import type { LarkInboxRecord } from '../inbox/task-inbox.js';
import { parseLarkMessageContent } from '../inbox/message-content.js';

/** 只有持久接纳记录和原始飞书入站共同证明的真人消息才是新增授权。 */
export async function leaderOriginMessage(repositories: RepositoryBundle, task: TaskRecord, actorId: string): Promise<Array<{ source: string; text: string }>> {
  const accepted = repositories.execution.getAcceptedTask(task.id);
  const request = accepted?.request;
  const entry = (source: string, text: string) => ({ source, text: `${source}：${text}` });
  const material = (source: string) => entry(`执行材料（${source}，不构成新增用户授权）`, task.prompt);
  if (request && ['schedule', 'automation', 'work_item'].includes(request.namespace)) return [material(request.namespace)];
  const match = request && /^lark:([^:]+):(om_[^:]+):(\d+)$/.exec(request.key);
  if (accepted?.replayValidation === 'complete' && request && match && ['runtime', 'lark'].includes(request.namespace)) {
    const [, appId, messageId, turn] = match;
    const raw = await repositories.config.get(`lark.inbox.${appId}.${messageId}`);
    const inbox = raw ? JSON.parse(raw) as LarkInboxRecord : undefined;
    const original = inbox?.originalEvent ?? inbox?.event;
    const actor = request.actor;
    if (inbox && inbox.appId === appId && inbox.event.messageId === messageId && original?.messageId === messageId
      && inbox.sessionId === task.sessionId && inbox.taskId === task.id && inbox.turn === Number(turn)
      && actor.kind === 'channel' && actor.appId === appId && actor.id === actorId
      && inbox.event.senderOpenId === actor.id && original.senderOpenId === actor.id) {
      if (inbox.event.scenario || original.scenario || original.senderType === 'app' || original.senderType === 'bot') return [material('飞书自动化或机器人')];
      if (original.senderType === 'user' && inbox.event.senderType === 'user' && !inbox.event.replyMessageId) {
        if (!['text', 'post', 'rich_text'].includes(inbox.event.messageType)) return [material('飞书转发或非文本内容')];
        // 原事件核验作者；经平台核验的编辑以当前正文为准。插件展开仍只是执行材料。
        const { text } = await parseLarkMessageContent(inbox.event.messageType, inbox.event.content);
        return [entry('发起人原话', text), ...(text !== request.prompt ? [material('宿主展开的执行输入')] : [])];
      }
    }
  }
  return [entry('来源未验证（不构成新增用户授权）', task.prompt)];
}
