import { runtimeStateKeys, type TaskRequestV1 } from '@dutydeck/shared';
import type { LarkMessageEvent } from '../listener/listener.js';
import type { LarkInboxRecord } from '../inbox/task-inbox.js';
import { planTaskOf } from '../../tasks/plan-mode.js';

// 飞书消息协调器 · 派发：为一条请求找到或新建会话、交给 runtime 执行，并跟随这一轮直到终态交付。

/** 入站消息某一轮派发给 runtime 的幂等键；重放同一轮必须用同一个键。 */
export const larkTurnRequestKey = (appId: string, messageId: string, turn: number) => `lark:${appId}:${messageId}:${turn}`;

/** 这一轮禁止开始的标记，值是登记撤回的时间：执行账本取下一条任务时检查，提交之前也能先写下。 */
export const larkStartBlockKey = (appId: string, messageId: string, turn: number) => runtimeStateKeys.startBlock.key('runtime', larkTurnRequestKey(appId, messageId, turn));

export function larkTurnRequest(sessionId: string, appId: string, event: LarkMessageEvent, turn: number, prompt: string, inbox?: LarkInboxRecord): TaskRequestV1 {
  const review = inbox?.lineage?.review;
  const launch = inbox?.request?.launchOptions;
  const options: TaskRequestV1['options'] = review && typeof review === 'object' ? { permissionMode: review.permissionMode,
    ...(launch?.model ? { model: launch.model } : {}), ...(launch?.reasoningEffort ? { reasoningEffort: launch.reasoningEffort } : {}) }
    : planTaskOf(prompt) !== undefined ? { permissionMode: 'deny-all' } : {};
  return { version: 1, namespace: 'runtime', sessionId, key: larkTurnRequestKey(appId, event.messageId, turn),
    actor: event.senderOpenId ? { kind: 'channel', appId, id: event.senderOpenId } : { kind: 'unspecified' },
    prompt, mode: 'queue', skills: [], options,
    sources: [], sourcePayload: {} };
}

/** 还没提交就被 /cancel（或「停」）取消的请求，入站记录上写的原因。 */
export const larkCancelledBeforeSubmit = '请求在执行前被 /cancel 取消';
/** 原消息在执行前被撤回：入站记录上写的原因，和原卡改成的说明。 */
export const larkRecalledBeforeRun = '原消息已撤回，没有执行';
export const larkRecalledCardNote = '**原消息已撤回，这条没有执行。**';
export const larkMergedRecalledCardNote = '**合并在一起的一条消息已撤回，这一轮没有执行。**\n\n其余内容如仍需要，请重新发送。';
