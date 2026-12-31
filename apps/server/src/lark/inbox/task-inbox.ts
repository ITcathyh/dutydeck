import { dispositionSchema, type Disposition } from './disposition.js';
import type { LarkLaunchOptions } from '../session/new-session.js';
import { createHash, randomUUID } from 'node:crypto';
import { RuntimeError, type ConfigRepository, type PromptPart } from '@dutydeck/shared';
import type { LarkMessageResource } from './message-content.js';
import type { LarkContextCursor } from '../context/task-context.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { LarkRedispatchInfo } from '../coordinator/turn-redispatch.js';
import type { RelayAskChoice } from '@dutydeck/relay';
import { larkStartBlockKey, larkTurnRequestKey } from '../coordinator/turn-request.js';
import { isBotSenderType } from '../../bots/card-mentions.js';

export const larkTurnIdentityError = '这条消息的执行记录对不上，系统没有自动重发。请在网页控制台核对这一轮。';

export type LarkInboxAdoption = Pick<LarkMessageEvent, 'senderOpenId' | 'senderType' | 'scenario' | 'authorization' | 'rootId' | 'threadId' | 'parentId'> & { confirmedInputDigest?: string };
const stableStringify = (value: object) => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
/** Bind confirmation to content, attachments and routing, independently of its confirmer and host evidence. */
export function larkConfirmationInputDigest(event: LarkMessageEvent): string {
  const { senderOpenId: _actor, senderType: _kind, authorization: _authorization, scenario: _scenario, triage: _triage, replyMessageId: _reply, ...input } = event;
  return createHash('sha256').update(stableStringify(input)).digest('hex');
}
/** 决定列为建议时就定下的去向：写进建议卡之前重启的话，恢复后仍列到这里，不当成普通请求执行。 */
export interface LarkSuggestionTarget { sessionId: string; taskId: string; requester: string; scopeId: string; addressed?: true }
export interface LarkInboxRecord {
  reason?: Disposition['reason'];
  detail?: string;
  disposition?: Disposition;
  duplicateCount?: number;
  appId: string;
  event: LarkMessageEvent;
  /** 已验证编辑或内部场景派生时保留原始输入；event 用于重新路由或执行。 */
  originalEvent?: LarkMessageEvent;
  boot: string;
  state: 'unrouted' | 'ignored' | 'received' | 'accepted' | 'command' | 'failed';
  receiptOrder?: number;
  /** 首次落库时间。任务通道的合成事件没有 createTime，启动恢复靠它判断记录是否过期。 */
  receivedAt?: string;
  sessionId?: string;
  cardId?: string;
  taskId?: string;
  turn?: number;
  workflowRequestId?: string;
  sideQuestion?: { questionId: string; scopeId?: string; sessionId?: string; turn?: number; receiptId?: string; replyId?: string; taskId?: string; attemptId?: string };
  /** 同事的话已列为建议（card 是建议卡编号）：原文不进任何任务的上下文。run 表示这是采纳或单独执行后代发的请求，不受此限。 */
  suggestion?: { card: string; run?: true; target?: LarkSuggestionTarget };
  /** 收到这条语音时，发送人还有哪些带选项的提问在等回答（各自的选项）。识别结果对得上就只提示打字，重启后沿用这份判断。 */
  voiceAskChoices?: RelayAskChoice[][];
  /** 作为补充送进哪一次执行；那一次已经结束就按普通请求排队。 */
  supplement?: { taskId: string; attemptId?: string };
  fallbackNote?: string;
  fallbackFromSessionId?: string;
  quotaSwitch?: { status: 'accepted' | 'cancelled'; turn: number; taskId: string; attemptId: string };
  lineage?: { sessionId: string; relation: import('@dutydeck/shared').MatterRelation; review?: true | import('../session/fork.js').LarkForkReview };
  /** 额度恢复后自动续跑的一轮：它接着哪个会话的哪一次失败。派发前据此确认会话没换、没有新输入。 */
  quotaResume?: { sessionId: string; taskId: string; attemptId: string };
  request?: { prompt: string; scopeId: string; resources: LarkMessageResource[]; materialPrompt?: string; launchOptions?: LarkLaunchOptions };
  /** Local attachment directories retained until this inbox and its task settle. */
  resourceDirectories?: string[];
  materials?: { prompt: string; promptParts?: PromptPart[]; cursor?: LarkContextCursor; readMessageIds: string[]; contextBefore?: string };
  /** 这一轮是服务重启切断之后的重投：Agent prompt 前附说明，count 也是下一次能不能自动重投的依据。 */
  redispatch?: LarkRedispatchInfo;
  error?: string;
  /**
   * 这条消息并入了同一人紧挨着的前一条排队消息：前一条的消息 id 与 runtime 任务，以及这条自己的原文。
   * 与合并后的 request.prompt 同一次写入；重启恢复时据此决定按合并后的原文还是自己的原文执行。
   */
  mergeFrom?: { messageId: string; sessionId: string; taskId: string; ownPrompt: string };
  /** 这条排队消息被并进了哪条消息（取消它之前写下）：恢复时据此确认它是被这次合并取消的。 */
  mergedInto?: string;
  /** 收到原消息撤回事件的时间。 */
  recalledAt?: string;
  /** 原消息被修改、但修改没有生效的说明，写在这条的排队卡和过程卡上。 */
  changeNote?: string;
  /** 已忽略的其他机器人消息过了收养宽限后不留正文（event.content 置空），去向页只用这段摘要。 */
  snippet?: string;
  /** 本版本起被忽略的其他机器人消息：到这个时间清理把正文换成 snippet。之前就存在的记录没有这个字段，原样保留到过期。 */
  bodyExpiresAt?: string;
}
/**
 * 其他机器人的消息被忽略后，只在同一进程的场景包收养（botDuty 同步跑完、可能晚于忽略落库）时才会回放落库原文；
 * 宽限过后清理把正文换成摘要，之后不再接受收养。真人消息被忽略后仍可能经群参与确认卡（默认 24 小时有效）收养，
 * 回放和确认摘要都用落库原文，所以原样保留。
 */
export const LARK_IGNORED_BOT_BODY_GRACE_MS = 3_600_000;
/**
 * 已忽略记录按时间保留 30 天。每个机器人下其他机器人的消息和其余消息各自计数，另设安全上限：
 * 线上单机器人每天收 1,100–2,000 条入站消息（峰值 1,992），30 天峰值约 6 万条；瘦身后单条约 600B，约 36MB。
 */
export const LARK_IGNORED_RETENTION_LIMIT = 60_000;
export const LARK_IGNORED_RETENTION_MS = 30 * 86_400_000;
// 清空后重写字段会改变落库键顺序；只比较执行值，数组顺序仍有意义。撤回和修改的登记来自外部事件，不能让持有认领的一方对不上。
const executionRecord = ({ reason: _reason, detail: _detail, disposition: _disposition, duplicateCount: _duplicates,
  recalledAt: _recalled, changeNote: _note, ...rest }: LarkInboxRecord) => stableStringify(rest);
/** 请求的执行人不是发消息的人：由别人确认、采纳或重新执行。原作者撤回时不影响它。 */
export const startedByAnother = (record: LarkInboxRecord) =>
  record.originalEvent !== undefined && record.originalEvent.senderOpenId !== record.event.senderOpenId;
const prefix = (appId: string) => `lark.inbox.${appId}.`;

export async function readInboxRecord(store: ConfigRepository, appId: string, messageId: string): Promise<LarkInboxRecord | undefined> {
  const raw = await store.get(prefix(appId) + messageId);
  return raw ? JSON.parse(raw) as LarkInboxRecord : undefined;
}

/**
 * 这条消息的真人作者；用来决定能不能动用本人的外部授权，宁可拒绝也不猜。
 * 场景代发、原文出自别人而由他人确认或重发的，都返回 undefined；机器人发的单独标出。
 * 审批通过后的续跑不是谁新发的消息，continues 指出它接着做的那个任务，由调用方回到那里核实。
 */
export async function larkRequestAuthor(store: ConfigRepository, appId: string, messageId: string,
  turn?: { sessionId: string; taskId: string; chatId: string; chatType: 'group' | 'p2p'; key: string }): Promise<{ openId: string; bot: boolean; continues?: string } | undefined> {
  const record = await readInboxRecord(store, appId, messageId);
  if (!record || record.appId !== appId || record.event.scenario) return undefined;
  const original = record.originalEvent;
  // 与 coordinator/risk-approvals.ts 的 riskMessageId 一致。
  const continues = /^risk_approval_(.+)$/.exec(messageId)?.[1];
  // 平台原消息由 capture 登记接收顺序。宿主代发的续作也可能标为 user 且有真实消息号，不能只认发送人。
  if (turn && ((continues ? record.workflowRequestId !== continues : !record.receiptOrder || !messageId.startsWith('om_'))
    || record.event.messageId !== messageId
    || record.event.authorization?.strength !== 'explicit'
    || original && (original.messageId !== messageId || original.chatType !== turn.chatType || original.chatId !== turn.chatId)
    || record.event.chatType !== turn.chatType || record.event.chatId !== turn.chatId || record.recalledAt
    || record.state !== 'accepted' || record.sessionId !== turn.sessionId || record.taskId !== turn.taskId
    || !record.turn || larkTurnRequestKey(appId, messageId, record.turn) !== turn.key)) return undefined;
  const { senderOpenId, senderType } = record.event;
  if (!senderOpenId || original && (original.senderOpenId !== senderOpenId || original.senderType !== senderType)) return undefined;
  if (turn && isBotSenderType(senderType) && (continues || record.event.authorization?.via !== 'mention')) return undefined;
  return senderType === 'user' ? { openId: senderOpenId, bot: false, ...(continues ? { continues } : {}) } : isBotSenderType(senderType) ? { openId: senderOpenId, bot: true } : undefined;
}

/** /fork and /agents review seed the inbox with the bot's message ID before the real thread ID is known. */
export async function verifiedLarkForkRoot(store: ConfigRepository | undefined, origin: {
  appId: string; chatId: string; chatType: 'group' | 'p2p'; messageId: string; threadId?: string; scopeId?: string;
  sessionId?: string; taskId?: string; turn?: number;
}) {
  const { appId, chatId, chatType, messageId, threadId, scopeId, sessionId, taskId, turn } = origin;
  if (!store || !messageId.startsWith('om_') || threadId !== messageId || scopeId !== `thread:${messageId}` || !taskId || !turn) return;
  const record = await readInboxRecord(store, appId, messageId);
  if (record?.state === 'accepted' && record.appId === appId && record.lineage?.relation === 'fork'
    && record.event.chatType === chatType && record.event.chatId === chatId && record.event.messageId === messageId
    && record.event.rootId === messageId && record.event.threadId === messageId && record.request?.scopeId === scopeId
    && (!sessionId || record.sessionId === sessionId) && record.taskId === taskId && record.turn === turn) return messageId;
}

export const matchesLarkForkTopic = (rootId: string | undefined, message: { rootId?: string; threadId?: string }) =>
  rootId !== undefined && message.rootId === rootId && message.threadId?.startsWith('omt_') === true;

/**
 * 首张进度卡没送达时抛出的错误带这个标记：runtime 还没接到这条任务，
 * 入站侧据此保留 received 记录，稍后重试整条入站处理，而不是标成 failed。
 */
const firstCardUndelivered = Symbol('larkFirstCardUndelivered');
export const markLarkFirstCardUndelivered = (error: unknown): never => {
  throw error instanceof Error ? Object.assign(error, { [firstCardUndelivered]: true }) : error;
};
export const isLarkFirstCardUndelivered = (error: unknown) => error instanceof Error && firstCardUndelivered in error;
export class LarkTaskInbox {
  private readonly boot = randomUUID();
  private readonly updates = new WeakMap<LarkInboxRecord, Promise<void>>();
  private receiptOrder = 0;
  constructor(private readonly store: ConfigRepository, private readonly onDisposition?: (record: LarkInboxRecord) => void) {
    if (!store.compareAndSet || !store.list) throw new Error('Lark inbox requires persistent CAS and prefix listing');
  }
  /** ACK 前仅做本地 CAS；重投不能替换原文，也不能重复启动路由。写入异常直接交给 SDK。 */
  async capture(appId: string, event: LarkMessageEvent, trustedReplyMessageId?: string): Promise<LarkInboxRecord | undefined> {
    const { authorization: _untrustedAuthorization, scenario: _untrustedScenario, triage: _untrustedTriage, replyMessageId: _untrustedReplyMessageId, ...original } = event;
    const key = prefix(appId) + event.messageId;
    for (;;) {
      const raw = await this.store.get(key);
      const old = raw ? JSON.parse(raw) as LarkInboxRecord : undefined;
      if (old && (old.state !== 'unrouted' || old.boot === this.boot)) {
        const next = { ...old, duplicateCount: (old.duplicateCount ?? 0) + 1 };
        if (!await this.store.compareAndSet!(key, raw, JSON.stringify(next))) continue;
        // A released request can re-enter routing. claim() arbitrates concurrent redeliveries.
        return next.state === 'received' && !next.boot ? next : undefined;
      }
      const next: LarkInboxRecord = { ...(old ?? { appId, event: trustedReplyMessageId ? { ...original, replyMessageId: trustedReplyMessageId } : original,
        state: 'unrouted', receivedAt: new Date().toISOString(), receiptOrder: ++this.receiptOrder }), boot: this.boot };
      if (await this.store.compareAndSet!(key, raw, JSON.stringify(next))) return next;
    }
  }
  async lookup(appId: string, messageId: string): Promise<LarkInboxRecord | undefined> {
    return readInboxRecord(this.store, appId, messageId);
  }
  /** 登记原消息变化的结果：不需要认领，按最新值改。 */
  async revise(appId: string, messageId: string, change: (latest: LarkInboxRecord) => LarkInboxRecord) {
    const key = prefix(appId) + messageId;
    for (;;) {
      const raw = await this.store.get(key);
      if (!raw || await this.store.compareAndSet!(key, raw, JSON.stringify(change(JSON.parse(raw) as LarkInboxRecord)))) return;
    }
  }
  /** 从这条顺着合并关系到此刻真正承载它内容的那条消息；没合并过就只有它自己。两边的记录对得上才算并入。 */
  private async mergeChain(record: LarkInboxRecord): Promise<LarkInboxRecord[]> {
    const next = record.mergedInto ? await this.lookup(record.appId, record.mergedInto) : undefined;
    return next?.mergeFrom?.messageId === record.event.messageId ? [record, ...await this.mergeChain(next)] : [record];
  }
  async carrierOf(record: LarkInboxRecord) { return (await this.mergeChain(record)).at(-1)!; }
  /**
   * 登记原消息已撤回，并在同一次提交里给带着它内容的每一轮写下「禁止开始」，执行账本据此不再开始它们，重启后也一样。
   * 由别人发起的不受影响。liveTurn 给出内存里进行到第几轮。返回库里现有的记录，没有返回 undefined。
   */
  async recall(appId: string, messageId: string, liveTurn: (messageId: string) => number | undefined): Promise<LarkInboxRecord | undefined> {
    for (;;) {
      const record = await this.lookup(appId, messageId);
      if (!record || record.recalledAt || startedByAnother(record)) return record;
      const recalled = { ...record, recalledAt: new Date().toISOString() }, checks = [], writes = [];
      for (const item of await this.mergeChain(record)) {
        const id = item.event.messageId;
        checks.push({ key: prefix(appId) + id, expected: JSON.stringify(item) });
        // 合并按发起人判断，这里也一样：采纳来的同事的话由撤回的人发起，照样停；别人重新执行的不停。
        if (item.event.senderOpenId === record.event.senderOpenId) for (const turn of new Set([item.turn ?? 1, liveTurn(id) || 1])) writes.push({ key: larkStartBlockKey(appId, id, turn), value: recalled.recalledAt });
      }
      writes.push({ key: prefix(appId) + messageId, value: JSON.stringify(recalled) });
      if (await this.store.compareAndSetBatch!(checks, writes)) return recalled;
    }
  }
  /** 这条此刻的一轮因撤回禁止开始的时间；没有返回 undefined。 */
  withdrawnAt(record: LarkInboxRecord) {
    return this.store.get(larkStartBlockKey(record.appId, record.event.messageId, record.turn ?? 1));
  }
  private async mutateClaim(record: LarkInboxRecord, change: (latest: LarkInboxRecord) => LarkInboxRecord): Promise<LarkInboxRecord | undefined> {
    const key = prefix(record.appId) + record.event.messageId;
    for (;;) {
      const raw = await this.store.get(key);
      const latest = raw ? JSON.parse(raw) as LarkInboxRecord : undefined;
      if (!latest || executionRecord(latest) !== executionRecord(record)) return;
      const next = change(latest);
      if (await this.store.compareAndSet!(key, raw, JSON.stringify(next))) return next;
    }
  }
  async ownUnrouted(record: LarkInboxRecord) {
    return this.mutateClaim(record, latest => ({ ...latest, boot: this.boot }));
  }
  /** 已验证编辑可重开 ignored 或已交还的 unrouted；正在认领/已受理的记录不替换。 */
  async reopenIgnored(appId: string, event: LarkMessageEvent) {
    const { authorization: _untrustedAuthorization, scenario: _untrustedScenario, triage: _untrustedTriage, replyMessageId: _untrustedReplyMessageId, ...original } = event;
    const old = await this.lookup(appId, event.messageId);
    if (!old || old.sideQuestion || (old.state !== 'ignored' && (old.state !== 'unrouted' || old.boot))) return;
    const next: LarkInboxRecord = { appId, event: original, originalEvent: old.originalEvent ?? old.event,
      state: 'unrouted', boot: '', receivedAt: new Date().toISOString(), receiptOrder: ++this.receiptOrder };
    await this.mutateClaim(old, latest => ({ ...next, ...(latest.duplicateCount ? { duplicateCount: latest.duplicateCount } : {}) }));
  }
  /**
   * 已忽略记录保留 30 天去向，两类各自最多 limit 条；正文到期的其他机器人消息换成摘要。
   * 由存储用带索引的单条 SQL 完成，不把记录读进 JS；未路由、已受理和命令记录绝不参与。没有这个能力的存储不清理。
   */
  async pruneIgnored(appId: string, limit = LARK_IGNORED_RETENTION_LIMIT) {
    if (!this.store.pruneIgnoredLarkInbox) return;
    const now = Date.now();
    await this.store.pruneIgnoredLarkInbox(appId, { receivedBefore: new Date(now - LARK_IGNORED_RETENTION_MS).toISOString(), keep: limit, now: new Date(now).toISOString() });
  }
  async claim(appId: string, event: LarkMessageEvent, allowIgnored = false, adoption?: LarkInboxAdoption): Promise<LarkInboxRecord | undefined> {
    const key = prefix(appId) + event.messageId;
    for (;;) {
      const raw = await this.store.get(key);
      const old = raw ? JSON.parse(raw) as LarkInboxRecord : undefined;
      if (adoption?.confirmedInputDigest && (!old || larkConfirmationInputDigest(old.event) !== adoption.confirmedInputDigest)) {
        throw new RuntimeError('LARK_CONFIRMATION_INPUT_CHANGED', '原消息已修改，请重新确认', 409);
      }
      if (adoption?.confirmedInputDigest && old?.recalledAt) throw new RuntimeError('LARK_CONFIRMATION_INPUT_CHANGED', '原消息已撤回，没有执行。', 409);
      if (old && old.state !== 'unrouted' && !(allowIgnored && old.state === 'ignored') && (old.state !== 'received' || old.boot === this.boot)) return undefined;
      // 正文已换成摘要的已忽略记录没有可回放的原文，不再收养。
      if (old?.sideQuestion || old?.snippet !== undefined) return undefined;
      // Always replay the originally persisted request, never replacement event content.
      const next: LarkInboxRecord = { ...(old ?? { appId, event, receivedAt: new Date().toISOString() }), state: 'received', boot: this.boot };
      if (adoption) {
        next.originalEvent = old?.originalEvent ?? old?.event;
        const { confirmedInputDigest: _expected, ...fields } = adoption;
        next.event = { ...next.event, ...fields };
      }
      if (await this.store.compareAndSet!(key, raw, JSON.stringify(next))) return next;
    }
  }
  /**
   * Agent 代发、用户已确认的命令（lark/agent-tools/command.ts）：执行前按确认卡的消息落库为执行中的命令。
   * 进程在执行中退出时，重启后和用户自己发的命令一样回执「无法确认是否完成」。已登记过返回 undefined。
   */
  async startCommand(appId: string, event: LarkMessageEvent): Promise<LarkInboxRecord | undefined> {
    const record: LarkInboxRecord = { appId, event, boot: this.boot, state: 'command', receivedAt: new Date().toISOString() };
    return await this.store.compareAndSet!(prefix(appId) + event.messageId, undefined, JSON.stringify(record)) ? record : undefined;
  }
  /**
   * 结果卡续问按钮代发的一条消息：请求内容和所属 scope 由服务端按原任务定好，交给 handle 之前先落库。
   * boot 留空，handle 里的 claim 会像认领上个进程留下的记录一样认领它；进程在认领前退出时，
   * 重启后 recoverable 也会把它捞回来重放。返回 false 说明这条消息已经登记过。
   */
  async seed(appId: string, event: LarkMessageEvent, request: NonNullable<LarkInboxRecord['request']>, target?: Pick<LarkInboxRecord, 'sessionId' | 'workflowRequestId' | 'lineage' | 'quotaResume' | 'suggestion' | 'supplement'>): Promise<boolean> {
    const record: LarkInboxRecord = { appId, event, boot: '', state: 'received', receivedAt: new Date().toISOString(), request, ...target };
    return this.store.compareAndSet!(prefix(appId) + event.messageId, undefined, JSON.stringify(record));
  }
  /**
   * 交还本进程的认领：boot 置空，保留 unrouted/received。本进程稍后可重新认领；
   * 进程先退出的话，重启后 recoverable 也会把它捞回来。记录已被改动时返回 undefined。
   */
  async release(record: LarkInboxRecord): Promise<LarkInboxRecord | undefined> {
    if (record.state !== 'received' && record.state !== 'unrouted') return undefined;
    return this.mutateClaim(record, latest => ({ ...latest, boot: '' }));
  }
  /** 这条记录现在落库的版本；已被删除时返回 undefined。 */
  async reload(record: LarkInboxRecord): Promise<LarkInboxRecord | undefined> {
    const raw = await this.store.get(prefix(record.appId) + record.event.messageId);
    return raw ? JSON.parse(raw) as LarkInboxRecord : undefined;
  }
  /** 交还之后没被别的路径接手：记录原样还在。 */
  async unclaimed(record: LarkInboxRecord) {
    const latest = await this.reload(record);
    return Boolean(latest && executionRecord(latest) === executionRecord(record));
  }
  async adoptAccepted(record: LarkInboxRecord) {
    if (record.state !== 'accepted') return undefined;
    return this.mutateClaim(record, latest => ({ ...latest, boot: this.boot }));
  }
  /** 已认领、尚未实际派发的机器人消息被门禁挡下，可与其他已忽略消息一起清理。 */
  async ignoreClaimed(record: LarkInboxRecord, disposition: Disposition) {
    if (!['received', 'command'].includes(record.state) || record.request || record.sessionId || record.taskId || record.cardId || record.workflowRequestId || record.resourceDirectories?.length) {
      await this.update(record, { state: 'failed', reason: disposition.reason, detail: disposition.detail });
      return;
    }
    const next = await this.mutateClaim(record, latest => ({ ...latest, state: 'ignored', disposition,
      reason: disposition.reason, detail: disposition.detail, bodyExpiresAt: new Date(Date.now() + LARK_IGNORED_BOT_BODY_GRACE_MS).toISOString() }));
    if (!next) throw new Error('Lark inbox claim was lost');
    Object.assign(record, next);
  }
  async update(record: LarkInboxRecord, patch: Partial<Pick<LarkInboxRecord, 'state' | 'sideQuestion' | 'suggestion' | 'voiceAskChoices' | 'sessionId' | 'cardId' | 'taskId' | 'error' | 'turn' | 'request' | 'materials' | 'resourceDirectories' | 'event' | 'workflowRequestId' | 'lineage' | 'fallbackNote' | 'fallbackFromSessionId' | 'quotaSwitch' | 'redispatch' | 'mergeFrom' | 'mergedInto' | 'originalEvent' | 'recalledAt' | 'reason' | 'detail' | 'disposition'>>) {
    // 同一认领的准备和 /new 可并发更新；串行合并字段，同时保留跨进程 CAS。
    const operation = (this.updates.get(record) ?? Promise.resolve()).then(async () => {
      const next = await this.mutateClaim(record, latest => {
        // 只有还没认领的记录能改成 ignored：它此时不可能带任务、交接链接或附件目录，附件清理据此跳过已忽略记录。
        if (patch.state === 'ignored' && latest.state !== 'unrouted') throw new RuntimeError('LARK_INBOX_IGNORE_REJECTED', `只有未路由的入站记录能标为已忽略，当前是 ${latest.state}`, 409);
        const confirmed = patch.taskId && latest.event.authorization?.via === 'participation_confirmed';
        const acceptedDisposition = confirmed ? dispositionSchema.parse({ schemaVersion: 1, reason: 'participation_handled', decisionId: latest.event.authorization?.decisionId }) : undefined;
        const bodyExpiresAt = patch.state === 'ignored' && isBotSenderType(latest.event.senderType)
          ? { bodyExpiresAt: new Date(Date.now() + LARK_IGNORED_BOT_BODY_GRACE_MS).toISOString() } : {};
        return { ...latest, ...patch, ...bodyExpiresAt, ...(patch.taskId ? { reason: acceptedDisposition?.reason, detail: undefined, disposition: acceptedDisposition } : {}),
          ...(patch.reason ? { disposition: dispositionSchema.parse({ schemaVersion: 1, reason: patch.reason, ...(patch.detail ? { detail: patch.detail } : {}) }) } : {}) };
      });
      if (!next) throw new Error('Lark inbox claim was lost');
      Object.assign(record, next);
      if (patch.state && ['accepted', 'failed', 'ignored'].includes(patch.state) && isBotSenderType(next.event.senderType)) this.onDisposition?.(next);
    });
    this.updates.set(record, operation.catch(() => {}));
    await operation;
  }

  /** 旁问只保留标识，和未进入任务的消息一起过期。原子认领，重启不回放，中间不保存可执行的命令。 */
  async claimSideQuestion(appId: string, event: LarkMessageEvent) {
    const key = prefix(appId) + event.messageId;
    const raw = await this.store.get(key);
    const old: LarkInboxRecord | undefined = raw ? JSON.parse(raw) : undefined;
    if (old && old.state !== 'unrouted' && (old.state !== 'received' || old.boot === this.boot || old.request)) return;
    const record: LarkInboxRecord = {
      appId, boot: this.boot, state: 'ignored', reason: 'command_handled', receivedAt: old?.receivedAt ?? new Date().toISOString(),
      event: { ...event, content: '', mentions: [] }, sideQuestion: { questionId: event.messageId }
    };
    return await this.store.compareAndSet!(key, raw, JSON.stringify(record)) ? record : undefined;
  }

  async markSideQuestion(record: LarkInboxRecord, sideQuestion: NonNullable<LarkInboxRecord['sideQuestion']>) {
    await this.update(record, { sideQuestion });
    const replyId = sideQuestion.replyId ?? sideQuestion.receiptId;
    if (!replyId) return;
    const reply = { ...record, receivedAt: new Date().toISOString(),
      event: { ...record.event, messageId: replyId, senderType: 'app', senderOpenId: undefined } };
    const key = prefix(record.appId) + replyId;
    const raw = await this.store.get(key);
    // 自己发出的回执也可能先经长连接返回。已被登记的正常请求不能被替换。
    const old: LarkInboxRecord | undefined = raw ? JSON.parse(raw) : undefined;
    if (!old || isBotSenderType(old.event.senderType) && ['ignored', 'unrouted'].includes(old.state)) {
      await this.store.compareAndSet!(key, raw, JSON.stringify(reply));
    }
  }
  /** 按 state 读整条记录：有索引的存储只读命中的行，不把已忽略的记录读进来。 */
  private async inState(appId: string, states: LarkInboxRecord['state'][]): Promise<LarkInboxRecord[]> {
    const rows = this.store.listByJsonField ? await this.store.listByJsonField(prefix(appId), { field: 'state', values: states }) : await this.store.list!(prefix(appId));
    return rows.map(row => JSON.parse(row.value) as LarkInboxRecord).filter(record => states.includes(record.state));
  }
  async cardRecoveryRecords(appId: string) {
    return (await this.inState(appId, ['accepted', 'failed'])).filter(record =>
      record.sessionId && (record.state === 'accepted' || record.error === larkTurnIdentityError));
  }
  async orphanedCommands(appId: string): Promise<LarkInboxRecord[]> {
    return (await this.inState(appId, ['command'])).filter(record => record.boot !== this.boot);
  }
  async recoverable(appId: string): Promise<LarkInboxRecord[]> {
    return (await this.inState(appId, ['received', 'unrouted'])).filter(record => record.boot !== this.boot)
      .sort((a, b) => Date.parse(a.receivedAt ?? '') - Date.parse(b.receivedAt ?? '') || (a.receiptOrder ?? 0) - (b.receiptOrder ?? 0));
  }
}
