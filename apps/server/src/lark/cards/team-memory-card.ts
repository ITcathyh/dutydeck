// 团队记忆的每周确认卡。按钮带条目编号和卡片上显示的版本，点的时候内容变过就不执行。
import { teamMemoryCloseReasonLabels, teamMemorySpeaker, teamMemoryStatusLabels, type TeamMemoryItem } from '@dutydeck/shared';
import { markdownElement } from '../../bots/card/card-elements.js';
import type { TeamMemoryDigestAction, TeamMemoryDigestCard } from '../../team-memory/digest.js';
import { plainText } from '../../followup/checks.js';
import { dateOf } from '../../team-memory/view.js';
import type { LarkCardInput } from '../api/types.js';
import { buildLarkCard } from './layout.js';

type Element = Record<string, any>;
const said = ({ sources }: TeamMemoryItem) => { const speaker = teamMemorySpeaker(sources); return speaker ? `${plainText(speaker.senderName ?? '群成员', 40)} ${dateOf(speaker.sentAt)} 说` : '原话已撤回'; };
const describe = (item: TeamMemoryItem, limit = 300) => `**#${item.number}** ${plainText(item.content || '（内容已删除）', limit)}\n<font color='grey'>${[said(item), ...(item.until ? [`截至 ${item.until}`] : []), ...(item.untilText ? [`截止条件：${plainText(item.untilText, 100)}`] : [])].join('；')}</font>`;
const outcome = (item: TeamMemoryItem) => `<font color='grey'>#${item.number} ${teamMemoryStatusLabels[item.status]}${item.closeReason ? `：${teamMemoryCloseReasonLabels[item.closeReason]}` : ''}</font>`;

function buttons(card: TeamMemoryDigestCard, id: string, items: TeamMemoryItem[], choices: Array<[TeamMemoryDigestAction, TeamMemoryItem, string, string?]>): Element {
  const expected = Object.fromEntries(items.map(item => [item.number, item.revision]));
  return { tag: 'column_set', element_id: `${id}_actions`, flex_mode: 'flow', horizontal_spacing: '8px', margin: '0px', columns: choices.map(([action, item, label, type = 'default']) => ({ tag: 'column', width: 'auto', elements: [
    { tag: 'button', element_id: `${id}_${action}_${item.number}`, type, text: { tag: 'plain_text', content: label }, behaviors: [{ type: 'callback', value: { dutydeck_team_memory: action, digest: card.id, number: item.number, expected } }] }] })) };
}

/** 卡片超出大小时渲染器会丢掉正文、只剩按钮，所以装不下就从后面减条目，减掉的算进「还有几项」。 */
export function teamMemoryCardInput(card: TeamMemoryDigestCard): LarkCardInput {
  for (let current = card; ;) {
    const input = draw(current), drawn = JSON.stringify(buildLarkCard(input));
    const { pending, conflicts, more } = current;
    if (pending.length + conflicts.length <= 1 || input.elements!.every(element => drawn.includes(`"${element.element_id}"`))) return input;
    current = { ...current, more: more + 1, ...(conflicts.length * 2 >= pending.length ? { conflicts: conflicts.slice(0, -1) } : { pending: pending.slice(0, -1) }) };
  }
}

function draw(card: TeamMemoryDigestCard): LarkCardInput {
  const waiting = [...card.pending, ...card.conflicts].some(entry => entry.open);
  const sections: Element[][] = [];
  card.pending.forEach(({ item, open, replaces }, index) => {
    const id = `tm_rule_${index}`;
    const body = [...(index ? [] : ['**待确认的团队约定**（生效后机器人才会引用）']), describe(item, open ? 300 : 80), ...(replaces && open ? [`生效后替换 #${replaces.number}：${plainText(replaces.content || '（内容不显示）', 200)}`] : []), ...(open ? [] : [outcome(item)])];
    sections.push([markdownElement(id, body.join('\n')), ...(open ? [buttons(card, id, [item], [['confirm', item, '生效', 'primary'], ['reject', item, '不采用']])] : [])]);
  });
  card.conflicts.forEach(({ items, open }, index) => {
    const id = `tm_conflict_${index}`;
    const body = [...(index ? [] : ['**说法有冲突**（处理前两种说法会一起给出）']), ...items.map(item => describe(item, open ? 300 : 80)), ...(open ? [] : items.map(outcome))];
    sections.push([markdownElement(id, body.join('\n')), ...(open && items[0] ? [buttons(card, id, items, [...items.map((item): [TeamMemoryDigestAction, TeamMemoryItem, string] => ['keep', item, `保留 #${item.number}`]), ['drop', items[0], '都不要']])] : [])]);
  });
  return { taskName: '团队记忆每周确认', readOnly: true, retryable: false, state: waiting ? 'running' : 'completed', statusLabel: waiting ? '等你确认' : '已处理', ...(waiting ? { awaitingHuman: true } : {}),
    elements: [markdownElement('tm_lead', `最近 7 天新增 ${card.added} 条，结束 ${card.ended} 条。`), ...sections.flatMap((section, index) => [{ tag: 'hr', element_id: `tm_hr_${index}` }, ...section]),
      ...(card.more ? [markdownElement('tm_more', `还有 ${card.more} 项没有列出，请到管理页处理。`)] : [])] };
}
