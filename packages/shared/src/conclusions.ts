import type { ChannelMapping } from './session-model.js';

/** 一条可以检索的历史结论：来自群里一轮已完成任务的最终回复，写入前已经脱敏。 */
export interface Conclusion {
  appId: string;
  chatId: string;
  sessionId: string;
  /** 这一轮对应的请求消息，在同一个机器人内唯一。 */
  messageId: string;
  taskId?: string;
  threadId?: string;
  requesterId?: string;
  /** 这一轮开始的时间，毫秒。 */
  startedAt: number;
  title: string;
  summary: string;
}
/** 场景包算出的关联键：match 是必须相同的字段，fields 是完整的键。 */
export interface ConclusionKey { packId: string; match: string; fields: Record<string, string | undefined> }

/**
 * 结论从结果卡映射派生。映射每次写入都由触发器登记到待整理表，读取前先整理，不需要各条投递路径分别通知。
 * 检索只看得到映射、会话和任务都还在、且没有待整理改动的结论。
 */
export interface ConclusionRepository {
  pending(limit: number): Array<{ seq: number; mappingId: string; mapping?: ChannelMapping }>;
  /** 写入或删掉这条映射的结论，并清掉这次登记；期间又有新改动时登记保留。keysPending 表示关联键没算全，之后要补。 */
  settle(entry: { seq: number; mappingId: string }, conclusion?: Conclusion, keys?: ConclusionKey[], keysPending?: boolean): void;
  /** 关联键还没算全的结论对应的映射，随机取：总是算不出来的几条不会一直占着位置。 */
  keysPending(limit: number): ChannelMapping[];
  /** 补上关联键；结论已删或映射又改过时不写。 */
  saveKeys(mappingId: string, keys: ConclusionKey[]): void;
  /** 这个机器人有结论的群。 */
  chats(appId: string): string[];
  /** 按关键词查，最相关的在前；每个群最多 perChat 条。 */
  search(input: { appId: string; chatIds: string[]; query: string; perChat: number }): Conclusion[];
  /** 场景包关联键相同的结论，新的在前。 */
  correlated(input: { appId: string; chatIds: string[]; packId: string; match: string; before: number; limit: number }): Array<Conclusion & { fields: ConclusionKey['fields'] }>;
}
