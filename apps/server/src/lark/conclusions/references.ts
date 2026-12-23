// 一轮任务里给过 Agent 哪些别处的历史结论：宿主记下来，结果卡上照着列，不靠 Agent 自觉说明。

import type { ConfigRepository } from '@dutydeck/shared';
import type { LarkCardElement } from '../cards/renderer-errors.js';
import type { ConclusionReference, ConclusionViewer, LarkConclusions } from './service.js';

/** requester 是查的时候核实过的提问人，发卡前按同一个人重新核对。 */
type Recorded = Pick<ConclusionReference, 'chatId' | 'group' | 'date' | 'url'> & Pick<ConclusionViewer, 'requester'>;
const key = (taskId: string) => `lark.conclusion-refs.${taskId}`;
const shownLimit = 5;
const parse = (raw: string | undefined): Recorded[] => { try { return raw ? JSON.parse(raw) as Recorded[] : []; } catch { return []; } };
const same = (a: Recorded) => (b: Recorded) => a.chatId === b.chatId && a.date === b.date && a.group === b.group && a.url === b.url && a.requester === b.requester;

export async function recordConclusionReferences(store: ConfigRepository, taskId: string, references: readonly ConclusionReference[], requester?: string) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const raw = await store.get(key(taskId)), known = parse(raw);
    const added = references.map(({ chatId, group, date, url }): Recorded => ({ chatId, group, date, ...(url ? { url } : {}), ...(requester ? { requester } : {}) }))
      .filter((item, index, all) => !known.some(same(item)) && all.findIndex(same(item)) === index);
    if (!added.length || await store.compareAndSet!(key(taskId), raw, JSON.stringify([...known, ...added]))) return;
  }
  throw new Error('历史结论的引用记录一直在被改写');
}

export const conclusionCitation = ({ date, group, url }: Pick<Recorded, 'date' | 'group' | 'url'>) => `${date}「${group}」${url ? ` [原话题](${url})` : ''}`;

/**
 * 结果卡上的一行，每次发卡和补发都向 conclusions 重新核对：来源群关了共享、变成外部群或核对不了的整条去掉。
 * 这一轮没用到历史结论时为空，读取失败不影响交付结果。
 */
export async function conclusionReferenceElements(store: ConfigRepository, conclusions: Pick<LarkConclusions, 'recheck'> | undefined,
  place: { appId: string; chatId: string; group: boolean }, taskId?: string): Promise<LarkCardElement[]> {
  const recorded = taskId ? parse(await store.get(key(taskId)).catch(() => undefined)) : [];
  const { appId, ...viewer } = place, sources = new Map<string, ReturnType<LarkConclusions['recheck']>>();
  const citations = await Promise.all(recorded.map(async ({ chatId, requester, url, ...item }) => {
    const id = JSON.stringify([chatId, requester]);
    if (!sources.has(id)) sources.set(id, conclusions?.recheck(appId, { ...viewer, ...(requester ? { requester } : {}) }, chatId).catch(() => undefined) ?? Promise.resolve(undefined));
    const source = await sources.get(id);
    return source ? [conclusionCitation({ ...item, ...(source.link && url ? { url } : {}) })] : [];
  }));
  const shown = [...new Set(citations.flat())];
  if (!shown.length) return [];
  return [{ tag: 'markdown', element_id: 'conclusion_refs', text_size: 'notation',
    content: `📎 本轮查到的历史结论：${shown.slice(0, shownLimit).join('；')}${shown.length > shownLimit ? ` 等 ${shown.length} 条` : ''}` }];
}
