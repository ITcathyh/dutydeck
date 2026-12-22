import type { ConfigRepository } from '@dutydeck/shared';
import { sha256Hex } from '../../platform/hash.js';
import type { LarkMessageEvent } from '../listener/listener.js';

/** 一条建议原消息的长度上限；超过的只显示开头，不能一键采纳。 */
export const suggestionTextLimit = 1_500;
/** 一张卡最多放几条、累计多少字；放不下时另起一张。 */
const pageItems = 8;
const pageChars = 4_000;

export interface SuggestionItem {
  /** 原消息编号。 */
  id: string;
  senderOpenId: string;
  name?: string;
  /** 卡上显示的原文；truncated 时只有开头。 */
  text: string;
  /** 显示时原消息的指纹：按钮带着它，采纳前再读一次原消息核对。 */
  digest: string;
  /** 对方明确 @ 了机器人：可以由对方自己作为新任务单独执行。 */
  addressed?: true;
  /** 不能一键采纳的原因；transcribing 是语音还没转成文字，转好后去掉。 */
  blocked?: 'truncated' | 'attachment' | 'transcribing' | 'voice';
  /** 语音消息的原始内容，只在等着转成文字时保留。 */
  voice?: string;
  link?: string;
  state: 'pending' | 'adopted' | 'ignored' | 'separate' | 'recalled';
}

/** 点了采纳（或单独执行）之后要提交的一条请求。先随记录落库再提交，中途退出由对账补上；messageId 固定，不会提交两次。 */
export interface SuggestionRun {
  messageId: string;
  kind: 'adopt' | 'separate';
  operator: string;
  prompt: string;
  at: string;
  itemIds: string[];
  /** 单独执行时点击那一刻核对过的原消息内容。 */
  source?: Pick<LarkMessageEvent, 'messageType' | 'content' | 'mentions'>;
  /** 点击时的目标：只有这一次执行还在跑，才送进去；否则作为下一轮排队。 */
  target?: { taskId: string; attemptId?: string };
  submitted?: true;
}

/** 一次任务执行期间收到的建议，对应话题里的一张卡。 */
export interface SuggestionRecord {
  version: 1;
  id: string;
  /** open：对账还有事要做（任务没结束、有请求没提交或卡片没更新）。 */
  status: 'open' | 'closed';
  appId: string;
  chatId: string;
  sessionId: string;
  taskId: string;
  /** 任务的发起人：只有这个人能采纳或忽略。 */
  requester: string;
  scopeId: string;
  /** 卡片回复到的位置：第一条建议所在的消息和话题。 */
  place: { messageId: string; threadId?: string; rootId?: string };
  cardMessageId?: string;
  /** 卡片被撤回等更新不了时重发的次数，进幂等键。 */
  resend?: number;
  revision: number;
  renderedRevision?: number;
  ended?: { at: string; notice: 'due' | 'done' };
  items: SuggestionItem[];
  runs: SuggestionRun[];
}

type Store = Pick<ConfigRepository, 'get' | 'compareAndSet' | 'list' | 'listByJsonField'>;
const prefix = (appId: string) => `lark.suggestions.${appId}.`;
export const suggestionId = (appId: string, sessionId: string, taskId: string, page: number) => sha256Hex(JSON.stringify([appId, sessionId, taskId, page])).slice(0, 32);

export async function readSuggestions(store: Store, appId: string, id: string): Promise<SuggestionRecord | undefined> {
  const raw = await store.get(prefix(appId) + id);
  return raw ? JSON.parse(raw) as SuggestionRecord : undefined;
}

/**
 * 按最新值改一条记录并落库；change 返回 undefined 表示不改。silent 用于只记渲染结果、不需要重绘的修改。
 * 并发的点击、入站和对账都走这里，由存储的比较交换保证同一条建议只会从待处理改走一次。
 */
export async function mutateSuggestions(store: Store, appId: string, id: string, change: (current: SuggestionRecord | undefined) => SuggestionRecord | undefined, silent = false): Promise<SuggestionRecord | undefined> {
  const key = prefix(appId) + id;
  for (;;) {
    const raw = await store.get(key);
    const next = change(raw ? JSON.parse(raw) as SuggestionRecord : undefined);
    if (!next) return undefined;
    const saved: SuggestionRecord = silent ? next : { ...next, status: 'open', revision: next.revision + 1 };
    if (await store.compareAndSet!(key, raw, JSON.stringify(saved))) return saved;
  }
}

export async function openSuggestions(store: Store, appId: string): Promise<SuggestionRecord[]> {
  const rows = store.listByJsonField ? await store.listByJsonField(prefix(appId), { field: 'status', values: ['open'] }) : await store.list!(prefix(appId));
  return rows.map(row => JSON.parse(row.value) as SuggestionRecord).filter(record => record.status === 'open');
}

/** 语音转成文字之前按上限预留位置。 */
const reserved = (item: Pick<SuggestionItem, 'text' | 'blocked'>) => item.blocked === 'transcribing' ? suggestionTextLimit : item.text.length;
/** 这张卡还放不放得下一条；同一条消息已经在里面时不算新增。 */
export const suggestionFits = (record: SuggestionRecord | undefined, item: Pick<SuggestionItem, 'id' | 'text' | 'blocked'>) => !record || record.items.some(old => old.id === item.id)
  || record.items.length < pageItems && record.items.reduce((sum, old) => sum + reserved(old), reserved(item)) <= pageChars;

export const transcribing = (item: SuggestionItem) => item.state === 'pending' && item.blocked === 'transcribing';
export const adoptable = (item: SuggestionItem) => item.state === 'pending' && !item.blocked;
/** 「全部采纳」绑定的内容：点击时此刻可采纳的条目和卡上显示的不一致就不执行。 */
export const adoptAllDigest = (record: SuggestionRecord) => sha256Hex(JSON.stringify(record.items.filter(adoptable).map(item => [item.id, item.digest]))).slice(0, 16);
