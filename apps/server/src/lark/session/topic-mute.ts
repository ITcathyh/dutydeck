import type { ConfigRepository } from '@dutydeck/shared';
import { larkCommandEcho } from '../commands/commands.js';
import { clock } from '../context/group-task-context.js';
import { escapeLarkPromptEcho } from '../coordinator/queue-summary.js';
import type { LarkMessageEvent } from '../listener/listener.js';

/** 一个话题的静音记录。解除后保留记录并把 muted 置为 false：配置存储没有删除。 */
export interface TopicMute {
  muted: boolean;
  /** 最近一次静音或解除的人。 */
  by: string;
  name?: string;
  at: string;
  /** 这个话题的几个编号（根消息、话题），记录在每个编号下各存一份，解除时一起改。 */
  ids: string[];
}
type TopicEvent = Pick<LarkMessageEvent, 'messageId' | 'threadId' | 'rootId'>;

const muteKey = (appId: string, chatId: string, id: string) => `lark.topic-mute.${appId}.${chatId}.${id}`;

/**
 * 一条消息所在话题的编号。同一话题的后续消息带根消息和话题两个编号；机器人回复一条普通消息开出的话题，根消息就是那条消息本身。
 * 不在话题里的引用回复也带 rootId，但那不是话题，不能拿它当编号。
 */
export const topicIds = (event: TopicEvent): string[] =>
  [...new Set([...(event.threadId ? [event.rootId, event.threadId] : []), event.messageId].flatMap(id => id?.trim() ? [id.trim()] : []))];

/** 会话编号里的话题：`thread:<根消息或话题编号>`。 */
export const scopeTopicIds = (scopeId: string | undefined): string[] => scopeId?.startsWith('thread:') ? [scopeId.slice('thread:'.length)] : [];

/** 话题此刻的静音记录；没静音或已解除时返回 undefined。按话题保存，与会话无关，不过期。 */
export async function readTopicMute(store: Pick<ConfigRepository, 'get'>, appId: string, chatId: string, ids: string[]): Promise<TopicMute | undefined> {
  for (const id of ids) {
    const raw = await store.get(muteKey(appId, chatId, id));
    const record = raw ? JSON.parse(raw) as TopicMute : undefined;
    if (record?.muted) return record;
  }
  return undefined;
}

export const isTopicMuted = async (store: Pick<ConfigRepository, 'get'>, appId: string, event: TopicEvent & Pick<LarkMessageEvent, 'chatId' | 'chatType'>) =>
  event.chatType === 'group' && Boolean(await readTopicMute(store, appId, event.chatId, topicIds(event)));

/**
 * 命令所指的话题。不在话题里返回 undefined：在群里直接发的 /mute 自己会开出一个新话题，静音它没有意义。
 * Agent 代办时，原请求可能是开出话题的那条普通消息，没有 threadId，这时用会话所属的话题。
 */
export function commandTopicIds(event: TopicEvent, scopeId: string): string[] | undefined {
  const scope = scopeTopicIds(scopeId);
  if (event.threadId) return [...new Set([event.rootId ?? scope[0], event.threadId].filter((id): id is string => Boolean(id)))];
  return scope.length && scope[0] !== event.messageId ? scope : undefined;
}

/** 静音或解除；同一话题此前用别的编号记过的一起改。 */
export async function setTopicMute(store: Pick<ConfigRepository, 'get' | 'set'>, appId: string, chatId: string, topic: string[], change: Omit<TopicMute, 'ids'>): Promise<void> {
  const previous = await readTopicMute(store, appId, chatId, topic);
  const ids = [...new Set([...topic, ...previous?.ids ?? []])];
  for (const id of ids) await store.set(muteKey(appId, chatId, id), JSON.stringify({ ...change, ids } satisfies TopicMute));
}

/** /status 的静音行：谁在什么时候静音的，怎么解除。 */
export const topicMuteLine = (mute: TopicMute) =>
  `**本话题已静音**：${mute.name ? escapeLarkPromptEcho(larkCommandEcho(mute.name, 40)) : '一位成员'} 于 ${clock(mute.at)} 设置。没有 @ 我的消息我不接话，也不发进度和提醒；发送 \`/unmute\` 解除`;
