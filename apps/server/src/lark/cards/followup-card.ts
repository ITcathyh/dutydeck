// 待办巡检的四种卡：预览、个人私信、群汇总、话题收尾。按钮只带卡片编号和条目编号，写什么以存档为准。
import type { FollowupAction } from '../../followup/patrol.js';
import type { FollowupCard, FollowupEntry } from '../../followup/store.js';
import { plainText } from '../../followup/checks.js';
import { markdownElement } from '../../bots/card/card-elements.js';
import type { LarkCardInput } from '../api/types.js';

type Element = Record<string, any>;
const link = (title: string, url?: string) => url && url.length <= 500 ? `[${plainText(title)}](${url})` : plainText(title);
const value = (card: FollowupCard, action: FollowupAction, entry?: FollowupEntry) => ({ dutydeck_followup: action, card: card.id, ...(entry ? { entry: entry.id } : {}) });

function entryElements(card: FollowupCard, entry: FollowupEntry): Element[] {
  const id = `followup_${entry.id}`;
  const button = (action: FollowupAction, label: string, type = 'default'): Element => ({
    tag: 'button', element_id: `${id}_${action}`, type, text: { tag: 'plain_text', content: label }, behaviors: [{ type: 'callback', value: value(card, action, entry) }] });
  const row = (buttons: Element[]): Element => ({ tag: 'column_set', element_id: `${id}_actions`, flex_mode: 'flow', horizontal_spacing: '8px', margin: '0px',
    columns: buttons.map(item => ({ tag: 'column', width: 'auto', elements: [item] })) });
  const open = entry.state === 'open';
  const body = [`**${link(entry.title, entry.url)}**`, ...(open || entry.state === 'writing' ? entry.reasons : []), ...(entry.note ? [`<font color='${open ? 'orange' : 'grey'}'>${plainText(entry.note, 300)}</font>`] : entry.state === 'writing' ? ["<font color='grey'>正在写入…</font>"] : [])];
  const elements = [markdownElement(`${id}_body`, body.join('\n'))];
  if (!open) return elements;
  const mute = entry.kind === 'candidate' ? [] : [button('mute', '这条别再提醒', 'text')];
  if (!card.writable) return mute.length ? [...elements, row(mute)] : elements;
  if (entry.kind === 'item' && card.kind === 'direct') {
    const due = entry.suggested.dueDate ?? entry.dueDate, name = `${id}_form`;
    const stale = !entry.missing.length;
    return [...elements, { tag: 'form', name, direction: 'vertical', vertical_spacing: '8px', margin: '0px', elements: [
      { tag: 'date_picker', name: 'due', placeholder: { tag: 'plain_text', content: '新的完成日期' }, ...(due ? { initial_date: due } : {}) },
      ...(entry.missing.includes('priority') && card.priorities ? [{ tag: 'select_static', name: 'priority', placeholder: { tag: 'plain_text', content: '优先级' }, ...(entry.suggested.priority ? { initial_option: entry.suggested.priority } : {}),
        options: card.priorities.map(priority => ({ text: { tag: 'plain_text', content: priority }, value: priority })) }] : []),
      { tag: 'button', name: `${name}_submit`, type: 'primary', text: { tag: 'plain_text', content: stale ? '继续做，更新日期' : '按这个补上' }, form_action_type: 'submit', behaviors: [{ type: 'callback', value: value(card, 'keep', entry) }] }
    ] }, row([button('done', '已做完'), button('drop', '不做了'), ...mute])];
  }
  if (entry.kind === 'reopen') return [...elements, row([button('reopen', `重新打开${entry.suggested.dueDate ? `（${entry.suggested.dueDate} 完成）` : ''}`, 'primary'), ...mute])];
  if (entry.kind === 'candidate') return [...elements, row([button('record', '记下', 'primary'), button('skip', '不用记')])];
  return [...elements, row([button('claim', entry.kind === 'signal' ? '我来认领并立项' : '我来负责', 'primary'), ...mute])];
}

/** compact：超出卡片大小时去掉列表和链接，只留要人处理的条目。 */
export function followupCardInput(card: FollowupCard, compact = false): LarkCardInput {
  const start: Element[] = card.kind === 'preview' ? card.started ? [markdownElement('followup_started', '已开始。之后每周按设置汇总。')]
    : [{ tag: 'button', element_id: 'followup_start', type: 'primary', text: { tag: 'plain_text', content: '开始发到群里' }, behaviors: [{ type: 'callback', value: value(card, 'start') }] }] : [];
  const entries = card.entries.flatMap((entry, index) => [...index ? [{ tag: 'hr', element_id: `followup_hr_${index}` }] : [], ...entryElements(card, compact ? { ...entry, url: undefined, reasons: entry.reasons.map(reason => plainText(reason, 80)) } : entry)]);
  const tail = compact ? card.tail.length ? ['内容较多，其余没有列出，请到原系统查看。'] : [] : card.tail;
  const waiting = card.kind === 'preview' ? !card.started : card.entries.some(entry => entry.state === 'open');
  return { taskName: card.title, readOnly: true, retryable: false, state: waiting && card.kind !== 'group' ? 'running' : 'completed',
    statusLabel: card.kind === 'preview' ? card.started ? '已开始' : '只有你能看到' : card.kind === 'group' ? '每周汇总' : waiting ? '等你确认' : '已处理', ...(waiting && card.kind !== 'group' ? { awaitingHuman: true } : {}),
    elements: [markdownElement('followup_lead', card.lead.join('\n\n')), ...entries, ...(card.notice ? [markdownElement('followup_notice', `<font color='orange'>${plainText(card.notice, 300)}</font>`)] : []), ...(tail.length ? [{ tag: 'hr', element_id: 'followup_tail_hr' }, markdownElement('followup_tail', tail.join('\n\n'))] : []), ...start] };
}
