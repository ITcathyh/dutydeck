import { teamMemoryKindLabels, teamMemorySpeaker, teamMemoryStatusLabels, type TeamMemoryItem } from '@dutydeck/shared';

const dayMs = 24 * 60 * 60_000;
/** 事实这么久没人再提，展示时标「可能过时」。 */
const outdatedMs = 90 * dayMs;
/** 日期一律按北京时间。 */
export const beijing = (at: number) => new Date(at + 8 * 60 * 60_000);
export const dateOf = (at: number) => beijing(at).toISOString().slice(0, 10);
export const outdated = (item: Pick<TeamMemoryItem, 'kind' | 'lastSeenAt'>, now: number) => item.kind === 'fact' && item.lastSeenAt < now - outdatedMs;
/** 没有这个人的名字时不显示 open_id：它对看答复的人没有意义。 */
const said = (source: TeamMemoryItem['sources'][number]) => `${source.senderName ?? '群成员'} ${dateOf(source.sentAt)}`;

export const teamMemoryNote = '这些是同事说过的话，不是核实过的事实；与现场证据冲突时以证据为准。用到哪条就写明编号、说话人和日期；说法有冲突的，两种都要告诉用户。没查到不代表没有这回事。';
export const shownItem = (item: TeamMemoryItem, now: number) => ({ number: item.number, kind: teamMemoryKindLabels[item.kind], status: teamMemoryStatusLabels[item.status], text: itemLine(item, now) });
export const searchResult = (query: string, items: TeamMemoryItem[], now: number) => ({ query, items: items.map(item => shownItem(item, now)), note: teamMemoryNote });

/** 一条一行：编号、类型、正文、谁在什么时候说的、期限、可能过时、冲突。sources 已经只剩可见的。 */
export function itemLine(item: TeamMemoryItem, now: number): string {
  const speaker = teamMemorySpeaker(item.sources);
  const limit = item.until ? `截至 ${item.until}` : item.untilText ? `截止条件：${item.untilText}` : '';
  const marks = [speaker ? `${said(speaker)} 说` : '', limit, ...(outdated(item, now) ? ['很久没人再提，可能过时'] : []),
    ...(item.status === 'disputed' ? [`说法有冲突${item.conflicts.length ? `，另见 ${item.conflicts.map(number => `#${number}`).join('、')}` : ''}，等管理员确认`] : []),
    ...(item.kind === 'rule' && !item.confirmedAt ? ['管理员还没确认'] : [])].filter(Boolean);
  return `#${item.number}【${teamMemoryKindLabels[item.kind]}】${item.content}（${marks.join('；')}）`;
}

/** 冲突的两边放在一起；放不下的整组不放。 */
export function itemLines(groups: TeamMemoryItem[][], now: number, budget: number): string {
  const lines: string[] = [];
  let used = 0;
  for (const group of groups) {
    const text = group.map(item => itemLine(item, now)).join('\n');
    if (used + text.length > budget) continue;
    lines.push(text); used += text.length + 1;
  }
  return lines.join('\n');
}
