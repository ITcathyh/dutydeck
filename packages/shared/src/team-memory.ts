/** 团队记忆：从群聊里整理出的说法。同一机器人所有生效的群共用一个条目池，时间都是毫秒。 */
export const teamMemoryKinds = ['fact', 'change', 'rule'] as const;
export type TeamMemoryKind = (typeof teamMemoryKinds)[number];
export const teamMemoryKindLabels: Record<TeamMemoryKind, string> = { fact: '事实', change: '临时变化', rule: '团队约定' };

export const teamMemoryStatuses = ['active', 'pending', 'disputed', 'ended', 'removed'] as const;
export type TeamMemoryStatus = (typeof teamMemoryStatuses)[number];
export const teamMemoryStatusLabels: Record<TeamMemoryStatus, string> = { active: '使用中', pending: '待管理员确认', disputed: '说法冲突', ended: '已结束', removed: '已移除' };
/** 还没结束、也没被移除的状态。 */
export const teamMemoryLiveStatuses = ['active', 'pending', 'disputed'] as const satisfies readonly TeamMemoryStatus[];

/** 开启这一项意味着什么；设置页、命令行和文档共用一套说法。 */
export const teamMemoryNotice = '开启后，机器人所在的内部群（含以后新建的）里，成员说的话会被自动整理成条目，并能在同一机器人其他生效的群里被引用（写明说话人和日期）。外部群不会收集，也读不到。';

/** expired 过了截止日期；stale 没有日期、太久没人再提；replaced 被新说法替换；reported 群里有人说结束了；closed 管理员手动结束。 */
export const teamMemoryEndReasons = ['expired', 'stale', 'replaced', 'reported', 'closed'] as const;
/** rejected 管理员不采用；conflict 冲突里选了另一条；disputed 有人指出不对；recalled 原消息都撤回了；deleted 管理员删除，正文和原话都已清掉。 */
export const teamMemoryRemoveReasons = ['rejected', 'conflict', 'disputed', 'recalled', 'deleted'] as const;
export type TeamMemoryCloseReason = (typeof teamMemoryEndReasons)[number] | (typeof teamMemoryRemoveReasons)[number];
export const teamMemoryCloseReasonLabels: Record<TeamMemoryCloseReason, string> = {
  expired: '过了截止日期', stale: '14 天没人再提', replaced: '被新说法替换', reported: '群里说已经结束', closed: '管理员结束',
  rejected: '管理员不采用', conflict: '冲突里选了另一条', disputed: '有人指出不对', recalled: '原消息已撤回', deleted: '管理员删除'
};

/** chatName 是整理时的群名：群可能处理完就解散，之后查不到。question 是整条都在提问、只用来说明对象的，不能单独支持一条说法。 */
export interface TeamMemorySource { chatId: string; chatName?: string; messageId: string; senderId?: string; senderName?: string; quote: string; sentAt: number; question?: true }
/** 写「某某说」时用哪条来源：取最后一条不是提问的，没认出来的铺垫话通常在回答前面；全是提问时取最后一条。来源要按时间排好。 */
export const teamMemorySpeaker = <T extends Pick<TeamMemorySource, 'question'>>(sources: readonly T[]): T | undefined => sources.filter(source => !source.question).at(-1) ?? sources.at(-1);
/** 谁做的；安装管理员在网页或命令行里操作时 id 是 installation_owner。 */
export interface TeamMemoryActor { id: string; name?: string }
export interface TeamMemoryItem {
  appId: string;
  /** 机器人内递增的编号，显示成 #12。 */
  number: number;
  kind: TeamMemoryKind;
  status: TeamMemoryStatus;
  /** 原消息撤回或管理员删除后为空。 */
  content: string;
  /** 截止日期 YYYY-MM-DD，当天仍有效。 */
  until?: string;
  /** 原话里的截止条件，例如「迁移完成前」。 */
  untilText?: string;
  firstSeenAt: number;
  lastSeenAt: number;
  sources: TeamMemorySource[];
  /** 和它说法冲突的条目编号。 */
  conflicts: number[];
  /** 待确认的约定要替换掉的旧条目，确认之后旧条目才结束。 */
  replaces?: number;
  replacedBy?: number;
  confirmedBy?: TeamMemoryActor;
  confirmedAt?: number;
  closedBy?: TeamMemoryActor;
  closedAt?: number;
  closeReason?: TeamMemoryCloseReason;
  /** 关闭时写的原因。 */
  closeNote?: string;
  revision: number;
  createdAt: number;
}

/** 收到、还没整理的群消息。topic 是话题的根消息编号，没有话题时是这条消息自己。 */
export interface TeamMemoryMessage { appId: string; chatId: string; messageId: string; senderId?: string; text: string; topic: string; threadId?: string; sentAt: number }

/** 模型对一批消息给出的一条结果，字段名和提示词里约定的 JSON 一致；sources 是消息编号。 */
export interface TeamMemoryOperation {
  op: 'new' | 'same' | 'replace' | 'conflict' | 'end';
  target?: number;
  kind?: TeamMemoryKind;
  content?: string;
  until?: string;
  untilText?: string;
  sources: string[];
}
/** 一个群还没整理的消息。failing 是其中失败过的；pending 为 0 表示只剩留作前文的原文。 */
export interface TeamMemoryChatQueue { chatId: string; pending: number; failing: number; attempts: number; oldestSentAt?: number }
/** 只看 queuedBefore 及之前收到的、failedBefore 之后没有失败过的；都不给就是全部。 */
export interface TeamMemoryQueueSelect { queuedBefore?: number; failedBefore?: number }
/** 一直整理不了、过期后丢掉的消息。 */
export interface TeamMemoryFailure { id: number; at: number; messages: number; chats: number; error: string }
/** organizedThrough 之前收到的消息都整理过一遍了；lastRunAt 是最近一批整理成功的时间。 */
export interface TeamMemoryRunState { organizedThrough?: number; lastRunAt?: number; lastError?: string; lastErrorAt?: number }
/** 每周发给一位管理员的确认卡：按钮只带条目编号和版本，显示内容按条目当前状态现算。 */
export interface TeamMemoryDigest { id: string; appId: string; adminId: string; week: string; pending: number[]; conflicts: number[][]; added: number; ended: number; more: number; messageId?: string }

export const teamMemoryActions = ['confirm', 'reject', 'end', 'delete', 'dispute', 'drop'] as const;
/** confirm 生效（冲突里就是保留这条）；reject 不采用；end 结束；delete 删除并清掉正文；dispute 成员指出不对；drop 冲突的几条都不要。 */
export type TeamMemoryAction = (typeof teamMemoryActions)[number];

export interface TeamMemoryRepository {
  /** 记下待整理的消息；同一条不重复进。返回新记下的条数，dryRun 时只数不写。 */
  enqueue(messages: TeamMemoryMessage[], now: number, dryRun?: boolean): number;
  /** 还有消息没整理、或还留着前文原文的群，等得最久的在前。 */
  chats(appId: string, select?: TeamMemoryQueueSelect): TeamMemoryChatQueue[];
  /** 一个群还没整理的消息，旧的在前。 */
  pending(appId: string, chatId: string, select: TeamMemoryQueueSelect, limit: number): TeamMemoryMessage[];
  /** 这些消息里原文还在的：撤回的、所在群停用的、插件说不用看的都不在了。 */
  intact(appId: string, messageIds: string[]): string[];
  /** 已经整理过的消息，用作前文：本批话题里的和群里最近的，旧的在前。 */
  context(appId: string, chatId: string, topics: string[], limit: number): TeamMemoryMessage[];
  /** 各群 since 之后说的、原文还在的消息，不管整理没整理，新的在前。 */
  recent(appId: string, since: number, limit: number): TeamMemoryMessage[];
  /** 群关掉开关或变成外部群：没整理的不再整理，留作前文的原文也清掉。 */
  discard(appId: string, chatId: string): void;
  /** 原消息撤回：没整理的出队，条目里删掉这条原话；没有其他来源、或只剩提问的条目移除。 */
  recall(appId: string, messageId: string, now: number): void;
  /**
   * 一批的结果和「已整理」在同一个事务里写入，中途退出就等于没做。
   * 这批消息已经被别处整理过时什么都不写，返回 undefined；期间撤回的、所在群已停用的消息不再作来源。
   * questions 是其中整条都在提问的消息，存进来源的标记。
   */
  commit(input: { appId: string; messageIds: string[]; questions?: string[]; operations: TeamMemoryOperation[]; names: Record<string, string>; chatNames: Record<string, string>; now: number }): { added: number[]; updated: number[]; skipped: number } | undefined;
  /** 记一次失败，消息留着；从 dropBefore 之前就一直失败的丢掉并留下记录。返回丢掉的条数。 */
  failed(input: { appId: string; messageIds: string[]; error: string; dropBefore: number; now: number }): number;
  /** 插件说不用看的消息：算处理过，原文清掉。 */
  skip(appId: string, messageIds: string[]): void;
  /** 暂时没法整理（没有可用的 Agent、额度用完）：等待的时间不算进失败多久才丢。 */
  postpone(appId: string): void;
  /** 丢掉这些群里 queuedBefore 之前就在等的消息并留下记录。 */
  drop(input: { appId: string; chatIds: string[]; queuedBefore: number; error: string; now: number }): number;
  failures(appId: string, limit: number): TeamMemoryFailure[];
  /** 一次整理结束：through 之前收到的都处理过一遍了。 */
  organized(appId: string, through: number): void;
  runState(appId: string): TeamMemoryRunState;
  prune(now: number): void;

  get(appId: string, number: number): TeamMemoryItem | undefined;
  list(input: { appId: string; statuses?: readonly TeamMemoryStatus[]; kind?: TeamMemoryKind; query?: string; limit: number; offset?: number }): { items: TeamMemoryItem[]; total: number };
  counts(appId: string): Record<TeamMemoryStatus, number>;
  changes(appId: string, since: number): { added: number; ended: number };
  /** 按关键词查还没结束的条目，最相关的在前；matched 是条目里出现的查询词。 */
  search(appId: string, query: string, limit: number): Array<{ item: TeamMemoryItem; matched: string[] }>;
  /** 到期的变化改成已结束：过了截止日期，或没有日期且 staleBefore 之后没人再提。 */
  expire(appId: string, input: { today: string; staleBefore: number; now: number }): number[];
  /** expected 里每条都必须还是这个版本，否则不改并报 TEAM_MEMORY_CHANGED。 */
  act(input: { appId: string; number: number; action: TeamMemoryAction; expected?: Record<number, number>; actor: TeamMemoryActor; note?: string; today: string; now: number }): TeamMemoryItem;

  digest(id: string): TeamMemoryDigest | undefined;
  /** 每位管理员每周一条；已经有了就返回原来那条。 */
  saveDigest(digest: TeamMemoryDigest, now: number): TeamMemoryDigest;
  digestSent(id: string, messageId: string): void;
  /** 又有新说法加入卡片上的冲突：记下来，之后按扩大后的一组处理。 */
  digestConflicts(id: string, conflicts: number[][]): void;
  /** 这一周的确认卡处理完没有（发完，或没有要发的）。 */
  digestWeekDone(appId: string, week: string): boolean;
  finishDigestWeek(appId: string, week: string, now: number): void;
}

/** 管理页和命令行看到的条目。来源所在的群现在被关掉、或已知是外部群时，那条来源的 visible 为 false。 */
export interface TeamMemoryView extends Omit<TeamMemoryItem, 'appId' | 'sources'> {
  sources: Array<TeamMemorySource & { visible: boolean }>;
  /** 至少有一条来源可见，此刻能被生效的群引用。 */
  visible: boolean;
  /** 事实 90 天没人再提，可能过时。 */
  outdated: boolean;
}
export interface TeamMemoryList { items: TeamMemoryView[]; total: number; counts: Record<TeamMemoryStatus, number> }
/** on 生效；off 没开；external 外部群；unconfirmed 开着但还没确认是内部群，消息先存着不整理。 */
export type TeamMemoryGroupState = 'on' | 'off' | 'external' | 'unconfirmed';
export interface TeamMemoryOverview {
  /** 机器人级开关。 */
  enabled: boolean;
  /** 用来整理的 Agent；ready 为 false 时 reason 说明为什么不能用。 */
  organizer: { agentId?: string; model?: string; ready: boolean; reason?: string };
  /** 正在整理。 */
  running: boolean;
  /** 下一次整理的时间：每天 0 点（服务所在时区），或失败后当晚的重试。 */
  nextRunAt: number;
  /** 待处理的消息：unconfirmed 所在群还没确认是内部群；failing 失败过、在等重试。 */
  queue: TeamMemoryRunState & { pending: number; unconfirmed: number; failing: number; oldestSentAt?: number };
  /** 机器人见过的群各是什么状态。 */
  groups: Record<TeamMemoryGroupState, number>;
  /** 有待处理消息的群，等得最久的在前，最多 50 个。 */
  pendingGroups: Array<TeamMemoryChatQueue & { name?: string; state: TeamMemoryGroupState }>;
  failures: TeamMemoryFailure[];
  /** 对本机器人生效的插件来源，和它最近一次判断失败。 */
  providers: Array<{ id: string; name: string; lastError?: { at: number; message: string } }>;
}
export interface TeamMemoryBackfill { dryRun: boolean; total: number; groups: Array<{ chatId: string; name?: string; messages: number }> }
/** 立即整理已经开始，在后台跑；pending 是这次要处理的条数，为 0 时没有要整理的。 */
export interface TeamMemoryOrganizeStart { pending: number }
