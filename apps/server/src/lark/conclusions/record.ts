// 从一条结果卡映射取出可以检索的历史结论。只收群里已完成、已送达的一轮：过程、失败、计划和私聊都不收。

import { SCENARIO_LIMITS, type ChannelMapping, type Conclusion, type ConclusionKey } from '@dutydeck/shared';
import { redactTraceText } from '../../platform/secret-redaction.js';
import { sha256Hex } from '../../platform/hash.js';
import type { RegisteredScenarioPack } from '../../plugins/scenario-registry.js';
import { parseOptionalCardTask } from '../coordinator/persisted-card-task.js';
import { planTaskOf } from '../../tasks/plan-mode.js';
import { materialEntries } from '../scenarios/recall.js';

const summaryLimit = 1_500;
const clip = (text: string, limit: number) => { const chars = [...text]; return chars.length <= limit ? text : `${chars.slice(0, limit - 1).join('')}…`; };
/** 去掉 @ 人、图片等卡片标签；链接和代码保留。 */
const plain = (markdown: string) => markdown.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/<\/?[a-z_]+(?:\s[^>]*)?>/gi, '')
  .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&').replace(/\n{3,}/g, '\n\n').trim();

export function conclusionOf(mapping: ChannelMapping): { conclusion: Conclusion; material?: string } | undefined {
  let saved: ReturnType<typeof parseOptionalCardTask>;
  try { saved = parseOptionalCardTask(mapping.extra); } catch { return undefined; }
  if (!saved || saved.chat_type !== 'group' || saved.state !== 'completed' || !['delivered', 'reaction'].includes(saved.final_delivery_state ?? '') || planTaskOf(saved.prompt) !== undefined) return undefined;
  const output = saved.final_elements?.find(element => element.element_id === 'final_output')?.content;
  // 先脱敏再截断：凭据被截掉一半后就认不出来了。
  const summary = typeof output === 'string' ? clip(redactTraceText(plain(output)), summaryLimit) : '';
  if (!summary) return undefined;
  return {
    conclusion: {
      appId: saved.app_id, chatId: saved.chat_id, sessionId: mapping.sessionId, messageId: mapping.externalId, startedAt: saved.started_at,
      ...(saved.runtime_task_id ? { taskId: saved.runtime_task_id } : {}), ...(saved.thread_id?.trim() ? { threadId: saved.thread_id.trim() } : {}),
      ...(saved.sender_open_id ? { requesterId: saved.sender_open_id } : {}),
      title: clip(redactTraceText(plain(saved.task_name)).replace(/\s+/g, ' '), 120), summary
    },
    ...(saved.retry_material_prompt ? { material: saved.retry_material_prompt } : {})
  };
}

/** 一个包对这份材料算出的关联键；字段只存摘要，不留材料原文。没有键返回 undefined，超时或 provider 出错时抛错。 */
export async function conclusionKey({ pack, providers }: Pick<RegisteredScenarioPack, 'pack' | 'providers'>, material: string | undefined, remainingMs: number = SCENARIO_LIMITS.correlationTimeoutMs): Promise<ConclusionKey | undefined> {
  const correlation = pack.correlation, entries = materialEntries(material);
  const provider = correlation && providers.get(correlation.provider);
  if (!correlation || !provider || !entries.length) return undefined;
  const result = await provider.correlationKey({ entries }, remainingMs);
  if (result.status !== 'ok') throw new Error(result.status === 'timeout' ? '关联超时' : result.error);
  const value = result.value;
  if (!value || !correlation.requiredFields.every(field => typeof value[field] === 'string')) return undefined;
  const fields = Object.fromEntries([...correlation.requiredFields, ...correlation.optionalFields ?? []].flatMap(field => value[field] ? [[field, sha256Hex(value[field])]] : []));
  return { packId: pack.id, match: sha256Hex(JSON.stringify(correlation.requiredFields.map(field => fields[field] ?? ''))), fields };
}
