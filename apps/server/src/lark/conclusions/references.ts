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

/** 还没核对的引用行，以及发送前怎么核对它。 */
const unchecked = new WeakMap<LarkCardElement, () => Promise<LarkCardElement[]>>();
const referenceLine = (citations: string[]): LarkCardElement[] => {
  const shown = [...new Set(citations)];
  return !shown.length ? [] : [{ tag: 'markdown', element_id: 'conclusion_refs', text_size: 'notation',
    content: `📎 本轮查到的历史结论：${shown.slice(0, shownLimit).join('；')}${shown.length > shownLimit ? ` 等 ${shown.length} 条` : ''}` }];
};

/**
 * 结果卡上的一行，这时只按记录占位，不能直接发出去：润色、传附件可能要几分钟，期间来源群会关共享。
 * 所有结果卡都在 {@link checkedConclusionReferences} 核对过才发。这一轮没用到历史结论时为空，读取失败不影响交付结果。
 */
export async function conclusionReferenceElements(store: ConfigRepository, conclusions: Pick<LarkConclusions, 'recheck'> | undefined,
  place: { appId: string; chatId: string; group: boolean }, taskId?: string): Promise<LarkCardElement[]> {
  let left = taskId && conclusions ? parse(await store.get(key(taskId)).catch(() => undefined)) : [];
  const { appId, ...viewer } = place, line = referenceLine(left.map(conclusionCitation));
  for (const element of line) unchecked.set(element, async () => {
    const sources = new Map<string, ReturnType<LarkConclusions['recheck']>>();
    const checked = await Promise.all(left.map(async item => {
      const { chatId, requester, url, ...rest } = item, id = JSON.stringify([chatId, requester]);
      if (!sources.has(id)) sources.set(id, conclusions!.recheck(appId, { ...viewer, ...(requester ? { requester } : {}) }, chatId).catch(() => undefined));
      const source = await sources.get(id);
      return source ? [{ item, citation: conclusionCitation({ ...rest, ...(source.link && url ? { url } : {}) }) }] : [];
    }));
    // 同一次投递改用附件重发时只核对剩下的：去掉过的不再出现，也不为查不到的再等一次。
    left = checked.flat().map(({ item }) => item);
    return referenceLine(checked.flat().map(({ citation }) => citation));
  });
  return line;
}

/** 卡片首次实际发出前调用，在上传附件等准备都做完之后：来源群关了共享、变成外部群或核对不了的引用整条去掉。 */
export async function checkedConclusionReferences<T extends LarkCardElement>(elements: T[]): Promise<T[]> {
  if (!elements.some(element => unchecked.has(element))) return elements;
  return (await Promise.all(elements.map(async element => await unchecked.get(element)?.() as T[] | undefined ?? [element]))).flat();
}
