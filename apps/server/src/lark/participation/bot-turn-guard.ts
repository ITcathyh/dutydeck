import { serialByKey } from '@dutydeck/shared';
import { BOT_LOOP_DEPTH_LIMIT, BOT_LOOP_GATE, BOT_TURN_RECORD } from '@dutydeck/shared';
import { jsonSha256 as digest } from '../../platform/hash.js';
import type { CollaborationScope } from '@dutydeck/shared';
import { type StoredLarkConfig } from '../../bots/config.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { GroupParticipationOptions, BotTurnGate } from './types.js';
import { keyFor, HOUR_MS } from './types.js';

/** 机器人连续回合按话题计数的键。 */
const botTopicKey = (scope: CollaborationScope, threadId?: string) => `${keyFor(scope)}::${threadId ?? ''}`;
export const botTurnLimitReason = `同一话题内已连续 ${BOT_LOOP_DEPTH_LIMIT} 轮由机器人触发，在人类发言前不再响应`;

export type BotTurnInput = { botOpenId?: string; participationWake?: boolean; refusal?: boolean };

export class BotTurnGuard {
  constructor(private readonly options: GroupParticipationOptions, private readonly calls: {
    isClosed: () => boolean;
    track: <T>(operation: () => Promise<T>) => Promise<T>;
    now: () => Date;
  }) {}

  /** 同一话题内连续由机器人触发的回合数；人类触发的回合把它清零。 */
  readonly botTurnDepth = new Map<string, number>();
  /** 与连续深度同属本进程，避免用旧进程的留痕绕过当前额度。 */
  private readonly admittedMessages = new Set<string>();
  /** 保留首次拒绝说明，同时避免未获授权的机器人来回触发拒绝回执。 */
  private readonly refusalTopics = new Set<string>();

  /** 每群一条门禁串行链。门禁是跨 await 的读-改-写，并发进入会让同一份用量被重复放行。 */
  readonly botTurnChain = new Map<string, Promise<unknown>>();

  /** 真人发言进入同一串行链，避免已在写入的旧回合覆盖清零。 */
  noteHumanMessage(appId: string, event: Pick<LarkMessageEvent, 'chatId' | 'threadId'>) {
    if (this.calls.isClosed()) return;
    const scope = { appId, chatId: event.chatId };
    return this.calls.track(() => serialByKey(this.botTurnChain, keyFor(scope), async () => {
      this.resetTopic(botTopicKey(scope, event.threadId));
    }));
  }

  private resetTopic(topicKey: string) {
    this.botTurnDepth.delete(topicKey);
    this.refusalTopics.delete(topicKey);
  }

  /** 收件认领后调用。返回拦截理由时保持静默，获准的拒绝说明单独限频。 */
  guardBotTurn(event: LarkMessageEvent, config: StoredLarkConfig, input: BotTurnInput): Promise<BotTurnGate> {
    if (event.chatType !== 'group') return Promise.resolve(undefined);
    if (this.calls.isClosed()) return Promise.resolve('机器人回合门禁已停止');
    const key = keyFor({ appId: config.appId, chatId: event.chatId });
    return this.calls.track(() => serialByKey(this.botTurnChain, key, () => this.checkBotTurn(event, config, input)));
  }

  private async checkBotTurn(event: LarkMessageEvent, config: StoredLarkConfig, input: BotTurnInput): Promise<BotTurnGate> {
    const scope = { appId: config.appId, chatId: event.chatId };
    const topicKey = botTopicKey(scope, event.threadId);
    const bot = event.senderType === 'app' || event.senderType === 'bot' || Boolean(input.botOpenId && event.senderOpenId === input.botOpenId);
    if (!bot) { this.resetTopic(topicKey); return undefined; }
    if (config.botLoopGuard !== true && !input.participationWake) return undefined;
    const id = `decision_bot_turn_${digest([scope, event.messageId])}`;
    // 首卡重试可以重新认领同一入站消息，沿用首次计数。
    if (!input.refusal && this.admittedMessages.has(id)) return undefined;
    const depth = (this.botTurnDepth.get(topicKey) ?? 0) + 1;
    if (depth > BOT_LOOP_DEPTH_LIMIT) {
      await this.recordBotGate(scope, botTurnLimitReason, 'depth');
      return botTurnLimitReason;
    }
    if (input.refusal) {
      if (this.refusalTopics.has(topicKey)) return '同一话题已说明机器人请求被拒，在人类发言前不再回复拒绝说明';
      this.refusalTopics.add(topicKey);
      if (this.refusalTopics.size > 5_000) this.refusalTopics.delete(this.refusalTopics.keys().next().value!);
      return undefined;
    }
    await this.options.repository.recordDecision({
      id, scope, contextRevision: 0, policyVersion: 'bot-loop-guard',
      action: 'silent', reason: `机器人触发的回合，同话题连续第 ${depth} 轮`,
      evidenceIds: [], status: 'suppressed',
      inputSnapshot: { gate: BOT_TURN_RECORD, messageId: event.messageId, ...(event.threadId ? { threadId: event.threadId } : {}) },
      createdAt: this.calls.now().toISOString()
    });
    this.admittedMessages.add(id);
    if (this.admittedMessages.size > 5_000) this.admittedMessages.delete(this.admittedMessages.keys().next().value!);
    // 先 delete 再 set：Map 对已存在的键不会移到末尾，不删就等于按「最早插入」淘汰，
    // 正在刷屏的话题反而可能被丢掉、连续深度归零，回路上限从此拦不住它。
    this.botTurnDepth.delete(topicKey);
    this.botTurnDepth.set(topicKey, depth);
    // 话题键只增不减，长驻进程会累积；上限与 coordinator 的 handledMessages 同款，惰性丢最久未用的。
    if (this.botTurnDepth.size > 5_000) this.botTurnDepth.delete(this.botTurnDepth.keys().next().value!);
    return undefined;
  }

  /**
   * 门禁留痕按小时分桶：recordDecision 遇到已存在的 id 直接返回，所以每群每小时每类最多一条。
   * 按每条消息写会让几百条门禁记录把 500 条统计窗口占满，用量从此再也读不准。
   */
  private async recordBotGate(scope: CollaborationScope, reason: string, kind: 'depth') {
    const hour = Math.floor(this.calls.now().getTime() / HOUR_MS);
    await this.options.repository.recordDecision({
      id: `decision_bot_gate_${digest([scope, hour, kind])}`, scope, contextRevision: 0, policyVersion: 'bot-loop-guard',
      action: 'silent', reason, evidenceIds: [], status: 'suppressed',
      inputSnapshot: { gate: BOT_LOOP_GATE, kind }, createdAt: this.calls.now().toISOString()
    }).catch(error => this.options.log?.warn({ error, scope, kind }, '机器人回合门禁留痕失败'));
  }
}
