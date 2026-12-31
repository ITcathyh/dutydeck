import { collapsiblePanel } from '../../bots/card/card-elements.js';
import { larkCardDateTime } from './status.js';
import type { LarkCardElement } from './renderer-errors.js';

type HandoffStage = '发送' | '接单' | '执行' | '回报';

/**
 * Handoff status is deliberately projected from the durable status wording.
 * A card callback or a missing receipt never counts as completion here.
 * The old one-line form is accepted so cards written by older versions remain
 * readable after an upgrade.
 */
function handoffStages(row: string): string {
  const separator = row.indexOf(' · ');
  if (separator < 0) return row;
  const name = row.slice(0, separator);
  const status = row.slice(separator + 3);
  const send = status === '发送结果待核对' || status === '发送被拒绝' ? status : '已发送';
  const accepted = status === '已发送，待确认' || status === '发送结果待核对' ? '待确认'
    : status === '已拒绝' || status === '未接单' ? status : '已接单';
  const executing = status === '已发送，待确认' || status === '发送结果待核对' || status === '未接单' ? '待确认'
    : status === '已接单，排队中' ? '排队中'
    : status === '已取消' ? '已取消'
    : status === '执行失败' ? '执行失败'
    : status === '已中断' ? '已中断'
    : status === '已接单，执行轮次待核对' ? '轮次待核对'
    : status === '已完成，回报待核对' ? '已完成，回报待核对'
    // A report proves receipt, not that the target task reached a terminal
    // state. Keep execution conservative until the runtime status says so.
    : status === '已回报' ? '执行结果待核对' : '执行中';
  const report = status === '已回报' ? '已回报'
    : status === '已完成，回报待核对' ? '待核对'
    : status === '执行失败' || status === '已取消' || status === '已中断' ? '不适用'
    : '待回报';
  // The source receipt currently has no per-stage timestamp for legacy rows.
  // Say so explicitly instead of manufacturing a time from card refresh time.
  const time = '时间待核对';
  const stages: Array<[HandoffStage, string]> = [['发送', send], ['接单', accepted], ['执行', executing], ['回报', report]];
  return `${name}\n${stages
    .map(([stage, value]) => `${stage}：${value}（${time}）`).join('\n')}`;
}

export function withAgentHandoffs(elements: LarkCardElement[], input: { agentHandoffs?: string[] }, terminal: boolean) {
  const rows = input.agentHandoffs;
  if (!rows?.length) return elements;
  const content = [...rows.slice(0, 30).map(handoffStages), ...(rows.length > 30 ? [`另有 ${rows.length - 30} 项，请在原话题核对。`] : [])].join('\n\n');
  const previous = elements.find(item => item.element_id === 'agent_handoffs');
  if (previous?.elements?.[0]?.text?.content === content && (!terminal || previous.header?.title?.content?.includes('截至'))) return elements;
  const title = `机器人交接（${rows.length}）${terminal ? ' · 截至 ' + larkCardDateTime(Date.now()) : ''}`;
  const panel = collapsiblePanel('agent_handoffs', { tag: 'markdown', content: title, text_size: 'notation' },
    [{ tag: 'div', text: { tag: 'plain_text', content } }]);
  return [...elements.filter(item => item !== previous), panel];
}
