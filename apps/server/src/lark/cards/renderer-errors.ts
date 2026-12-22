import type { AgentEvent } from '@dutydeck/shared';
import type { LarkCardElement } from '../../bots/card/card-actions.js';
import { LarkServiceError } from '../api/client.js';
import { boundLarkCardElements } from './layout.js';

export type { LarkCardElement };

// 卡片渲染与限流/拒绝判断辅助。
// 飞书只展示可观察的阶段摘要、工具活动和最终结果；模型 thinking 属于内部推理，
// 只能用于计数和阶段状态判断，不得把原文写入卡片或降级 Markdown。
// compactTrace 开启时过程卡进入精简模式：历史阶段与当前阶段都只保留一行标题/旁白，
// 不再展开工具与终端面板；完整细节仍由 renderLarkTrace / renderLarkRecordExport 保留。
export type TraceEntry = { type: AgentEvent['type']; data: Record<string, any>; timestamp: string };

export type TraceGroup = { narratives: TraceEntry[]; actions: TraceEntry[] };
export const isLarkMessageRateLimit = (error: unknown): error is LarkServiceError => error instanceof LarkServiceError
  && error.upstreamCode === 230020;

export const larkRateLimitBackoffMs = (failures: number) => Math.min(60_000, 5_000 * (2 ** Math.max(0, failures - 1)));

export const isLarkCardContentRejected = (error: unknown): error is LarkServiceError => error instanceof LarkServiceError
  && [230028, 230099].includes(error.upstreamCode);

export const isLarkMessageUnupdatable = (error: unknown): error is LarkServiceError => error instanceof LarkServiceError
  && [230011, 230012, 230030, 230031].includes(error.upstreamCode);

const rejectedDeltaElement = (changedCount: number): LarkCardElement => ({
  tag: 'markdown',
  element_id: 'dutydeck_rejected_delta',
  content: `<font color='orange'>本次新增或变化的 ${Math.max(1, changedCount)} 个内容区块未通过飞书审核，已保留上一次成功内容。</font>`,
  text_size: 'notation',
  margin: '8px 0px 0px 0px'
});

export function patchRejectedCardDelta(previous: LarkCardElement[] = [], current: LarkCardElement[] = []): LarkCardElement[] {
  // previous 来自库里存的上一版快照，改名前存下的用的是旧 id。
  // 只按新 id 过滤会让旧提示留在原地，再叠一条新的上去。
  const baseline = previous.filter(element =>
    element.element_id !== 'dutydeck_rejected_delta' && element.element_id !== 'dockmux_rejected_delta');
  const same = (left: LarkCardElement, right: LarkCardElement) => JSON.stringify(left) === JSON.stringify(right);
  let prefix = 0;
  while (prefix < baseline.length && prefix < current.length && same(baseline[prefix]!, current[prefix]!)) prefix++;
  let suffix = 0;
  while (
    suffix < baseline.length - prefix
    && suffix < current.length - prefix
    && same(baseline[baseline.length - 1 - suffix]!, current[current.length - 1 - suffix]!)
  ) suffix++;
  const previousChangedEnd = baseline.length - suffix;
  const currentChangedCount = Math.max(1, current.length - prefix - suffix);
  return boundLarkCardElements([
    ...baseline.slice(0, prefix),
    ...baseline.slice(prefix, previousChangedEnd),
    rejectedDeltaElement(currentChangedCount),
    ...(suffix ? current.slice(current.length - suffix) : [])
  ]);
}
