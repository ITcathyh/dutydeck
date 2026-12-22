import { safeLarkWebUrl } from '../../bots/card/card-actions.js';
import { neutralizeCardTags } from '../../bots/card/card-elements.js';
import { larkCommandEcho } from '../commands/commands.js';
import type { LarkCardElement } from './renderer-errors.js';
import { adoptable, adoptAllDigest, suggestionTextLimit, type SuggestionItem, type SuggestionRecord } from '../coordinator/suggestion-store.js';

export type SuggestionAction = 'adopt' | 'ignore' | 'adopt_all' | 'separate';
const button = (record: SuggestionRecord, action: SuggestionAction, label: string, version: string, item?: SuggestionItem): LarkCardElement => ({
  tag: 'button', type: action === 'adopt' || action === 'adopt_all' ? 'primary' : 'default', text: { tag: 'plain_text', content: label },
  behaviors: [{ type: 'callback', value: { dutydeck_suggestion: action, record: record.id, ...(item ? { item: item.id } : {}), version } }]
});
const row = (buttons: LarkCardElement[]): LarkCardElement => ({ tag: 'column_set', flex_mode: 'flow', horizontal_spacing: '8px', margin: '0px',
  columns: buttons.map(item => ({ tag: 'column', width: 'auto', vertical_align: 'center', elements: [item] })) });
const markdown = (content: string): LarkCardElement => ({ tag: 'markdown', content });
/** 群成员写的名字和正文用纯文本显示：里面的 @、链接和格式都不生效。 */
const plain = (content: string): LarkCardElement => ({ tag: 'div', text: { tag: 'plain_text', content: neutralizeCardTags(content) } });

export const suggestionAuthor = (item: Pick<SuggestionItem, 'name' | 'senderOpenId'>) => item.name ? larkCommandEcho(item.name, 40) : `一位同事（${item.senderOpenId.slice(-6)}）`;
const settledLabels: Record<Exclude<SuggestionItem['state'], 'pending'>, string> = {
  adopted: '已采纳', ignored: '已忽略', separate: '已由提出人作为新任务单独执行', recalled: '原消息已撤回，不再处理'
};
const blockedNotes: Record<NonNullable<SuggestionItem['blocked']>, string> = {
  truncated: `内容太长，上面只显示了前 ${suggestionTextLimit} 字，不能一键采纳。`,
  transcribing: '这条语音正在转成文字，转好后才能采纳。',
  voice: '这条语音没有转成文字，不能一键采纳。',
  attachment: '原消息带有图片、文件或卡片，这里只显示文字，不能一键采纳。'
};

export function suggestionElements(record: SuggestionRecord, mention?: string): LarkCardElement[] {
  const pending = record.items.filter(item => item.state === 'pending');
  const heading = !pending.length ? '**这些建议都处理过了。**'
    : record.ended ? `**任务已经结束，还有 ${pending.length} 条建议没处理。**\n采纳后会作为下一轮请求执行；不处理就不会执行。`
    : `**任务执行期间，同事提了 ${pending.length} 条建议。**\n发起人点「采纳」后才会送进任务；采纳前任务不会看到这些内容。`;
  const elements: LarkCardElement[] = [markdown(`${mention && pending.length ? `${mention}\n\n` : ''}${heading}`)];
  for (const item of pending) {
    elements.push({ tag: 'hr' }, plain(`${suggestionAuthor(item)} 说：`), plain(item.text || (item.blocked === 'transcribing' || item.blocked === 'voice' ? '（语音消息）' : '（没有文字内容）')));
    if (item.blocked === 'transcribing') elements.push(markdown(blockedNotes.transcribing));
    else if (item.blocked) {
      const link = safeLarkWebUrl(item.link);
      elements.push(markdown(`${blockedNotes[item.blocked]}请${link ? `[查看原消息](${link})` : '查看原消息'}后，自己把要点发给我。`));
    }
    elements.push(row([
      ...(item.blocked ? [] : [button(record, 'adopt', '采纳', item.digest, item)]),
      button(record, 'ignore', '忽略', item.digest, item),
      ...(item.addressed ? [button(record, 'separate', '作为新任务单独执行', item.digest, item)] : [])
    ]));
  }
  if (pending.filter(adoptable).length > 1) elements.push({ tag: 'hr' }, row([button(record, 'adopt_all', `全部采纳（${pending.filter(adoptable).length} 条）`, adoptAllDigest(record))]));
  if (pending.some(item => item.addressed)) elements.push(markdown("<font color='grey'>「作为新任务单独执行」只有提出这条建议的人自己能点，当前任务结束后以提出人的身份执行。</font>"));
  const settled = record.items.filter(item => item.state !== 'pending');
  if (settled.length) elements.push({ tag: 'hr' }, ...settled.map(item => plain(`${settledLabels[item.state as keyof typeof settledLabels]}：${suggestionAuthor(item)}「${larkCommandEcho(item.text || '没有文字的消息', 40)}」`)));
  return elements;
}

/** 采纳后以发起人身份提交的正文：写明是谁提的，原文照录。 */
export function adoptedPrompt(items: SuggestionItem[]): string {
  if (items.length === 1) return `采纳 ${suggestionAuthor(items[0]!)} 的建议：\n${items[0]!.text}`;
  return `采纳以下同事的建议：\n${items.map((item, index) => `${index + 1}. ${suggestionAuthor(item)}：${item.text}`).join('\n')}`;
}
