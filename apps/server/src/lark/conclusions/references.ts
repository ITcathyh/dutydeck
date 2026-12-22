// 一轮任务里给过 Agent 哪些别处的历史结论：宿主记下来，结果卡上照着列，不靠 Agent 自觉说明。

import type { ConfigRepository } from '@dutydeck/shared';
import type { LarkCardElement } from '../cards/renderer-errors.js';
import type { ConclusionReference } from './service.js';

type Shown = Pick<ConclusionReference, 'group' | 'date' | 'url'>;
const key = (taskId: string) => `lark.conclusion-refs.${taskId}`;
const shownLimit = 5;
const parse = (raw: string | undefined): Shown[] => { try { return raw ? JSON.parse(raw) as Shown[] : []; } catch { return []; } };
const same = (a: Shown) => (b: Shown) => a.date === b.date && a.group === b.group && a.url === b.url;

export async function recordConclusionReferences(store: ConfigRepository, taskId: string, references: readonly ConclusionReference[]) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const raw = await store.get(key(taskId)), known = parse(raw);
    const added = references.map(({ group, date, url }): Shown => ({ group, date, ...(url ? { url } : {}) })).filter((item, index, all) => !known.some(same(item)) && all.findIndex(same(item)) === index);
    if (!added.length || await store.compareAndSet!(key(taskId), raw, JSON.stringify([...known, ...added]))) return;
  }
  throw new Error('历史结论的引用记录一直在被改写');
}

export const conclusionCitation = ({ date, group, url }: Shown) => `${date}「${group}」${url ? ` [原话题](${url})` : ''}`;

/** 结果卡上的一行；这一轮没用到历史结论时为空，读取失败不影响交付结果。 */
export async function conclusionReferenceElements(store: ConfigRepository, taskId?: string): Promise<LarkCardElement[]> {
  const shown = taskId ? parse(await store.get(key(taskId)).catch(() => undefined)) : [];
  if (!shown.length) return [];
  return [{ tag: 'markdown', element_id: 'conclusion_refs', text_size: 'notation',
    content: `📎 本轮查到的历史结论：${shown.slice(0, shownLimit).map(conclusionCitation).join('；')}${shown.length > shownLimit ? ` 等 ${shown.length} 条` : ''}` }];
}
