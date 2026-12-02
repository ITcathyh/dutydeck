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

export class BotTurnGuard {
  constructor(private readonly options: GroupParticipationOptions, private readonly calls: {
    isClosed: () => boolean;
    track: <T>(operation: () => Promise<T>) => Promise<T>;
    now: () => Date;
  }) {}

  /** 同一话题内连续由机器人触发的回合数；人类触发的回合把它清零。 */
  readonly botTurnDepth = new Map<string, number>();

  /** 每群一条门禁串行链。门禁是跨 await 的读-改-写，并发进入会让同一份用量被重复放行。 */
  readonly botTurnChain = new Map<string, Promise<unknown>>();

  /**
   * 机器人回合门禁，与 participation 设置无关。
   *
   * 唤醒判据里的 mentionsBot 分支不受 `!botSender` 约束，访问控制在没配成员名单时
   * 又对任何机器人一律放行——两个机器人互相 @ 就能无限往返。开启 `botLoopGuard` 时，
   * 这里是唯一封口的地方；关闭时 @ 唤醒的机器人回合不记录也不拦截。
   * 群参与判定唤醒的受信机器人回合（participationWake）不看开关，始终计入同话题连续上限。
   * 它只读自己的状态，不看 participation 开关。（真实接线见 service.ts，participation
   * 实例始终存在。）
   *
   * 按群串行执行：coordinator.handle 由长连接 fire-and-forget 调起，同一 tick 到达的
   * 多条机器人消息会并发进来。不串行的话它们会读到同一份深度后一起放行——
   * 而「同一 tick 涌进一批」正是刷屏事故的形态，门禁必须在这里就是准的。
   * decide() 靠 enqueue/drain 的按群 slot 拿到同样的保证。
   *
   * 返回拦截理由，放行返回 undefined。调用方拦下后只留日志与门禁记录，不向群里发消息。
   */
  /** 真人在群里说了话（不论唤醒与否）：同话题的机器人连续回合清零。 */
  noteHumanMessage(appId: string, event: Pick<LarkMessageEvent, 'chatId' | 'threadId'>) {
    this.botTurnDepth.delete(botTopicKey({ appId, chatId: event.chatId }, event.threadId));
  }

  guardBotTurn(event: LarkMessageEvent, config: StoredLarkConfig, input: { botOpenId?: string; participationWake?: boolean }): Promise<BotTurnGate> {
    if (this.calls.isClosed() || event.chatType !== 'group') return Promise.resolve(undefined);
    const key = keyFor({ appId: config.appId, chatId: event.chatId });
    return this.calls.track(() => serialByKey(this.botTurnChain, key, () => this.checkBotTurn(event, config, input)));
  }

  private async checkBotTurn(event: LarkMessageEvent, config: StoredLarkConfig, input: { botOpenId?: string; participationWake?: boolean }): Promise<BotTurnGate> {
    const scope = { appId: config.appId, chatId: event.chatId };
    const topicKey = botTopicKey(scope, event.threadId);
    const bot = event.senderType === 'app' || event.senderType === 'bot' || Boolean(input.botOpenId && event.senderOpenId === input.botOpenId);
    if (!bot) { this.botTurnDepth.delete(topicKey); return undefined; }
    if (config.botLoopGuard !== true && !input.participationWake) return undefined;
    const depth = (this.botTurnDepth.get(topicKey) ?? 0) + 1;
    if (depth > BOT_LOOP_DEPTH_LIMIT) {
      // 深度不再往上累加：挡住之后每条消息都在这里返回，不读库也不写库。
      const reason = `同一话题内已连续 ${BOT_LOOP_DEPTH_LIMIT} 轮由机器人触发，在人类发言前不再响应`;
      await this.recordBotGate(scope, reason, 'depth');
      return reason;
    }
    await this.options.repository.recordDecision({
      id: `decision_bot_turn_${digest([scope, event.messageId])}`, scope, contextRevision: 0, policyVersion: 'bot-loop-guard',
      action: 'silent', reason: `机器人触发的回合，同话题连续第 ${depth} 轮`,
      evidenceIds: [], status: 'suppressed',
      inputSnapshot: { gate: BOT_TURN_RECORD, messageId: event.messageId, ...(event.threadId ? { threadId: event.threadId } : {}) },
      createdAt: this.calls.now().toISOString()
    });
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
