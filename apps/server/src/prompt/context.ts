import { parseLarkSourceId, type PromptPart, type PromptSegment, type PromptSourceDiagnostics, type Session, type SessionPromptBlock } from '@dutydeck/shared';
import { sha256Hex } from '../platform/hash.js';

export function isFrozenCollaborationSession(session: Pick<Session, 'source' | 'sourceId' | 'permissionMode'>): boolean {
  const { appId, chatId, chatType, scope } = parseLarkSourceId(session.sourceId);
  return session.source === 'lark' && session.permissionMode === 'deny-all' && chatType === 'group' && Boolean(appId && chatId) && scope[0] === 'collaboration';
}

export const promptDigest = (content: string) => sha256Hex(content);

/**
 * 会话内固定的提示来源：同一会话每轮内容相同，只在设置变化时变。终端 Agent 能在启动时把它们收作系统提示，之后内容没变就不再键入。
 * 含本轮凭证、随发送人变化的安全策略、记忆、群上下文和用户请求都不在此列。
 */
const sessionFixedSources: Readonly<Record<string, string>> = {
  'dutydeck:lark-tools': 'lark_tools', 'dutydeck:business-tools': 'business_tools', 'dutydeck:task-report': 'task_report', 'dutydeck:herdr': 'herdr',
};
export const larkFixedSourceId = (appId: string, chatId: string, kind: string) => `lark:${appId}:${chatId}:fixed:${kind}`;
export function sessionFixedKind(part: Pick<PromptPart, 'sourceId'>): string | undefined {
  if (!part.sourceId) return undefined;
  return sessionFixedSources[part.sourceId] ?? /^lark:[^:]*:[^:]*:fixed:([a-z_]+)$/.exec(part.sourceId)?.[1];
}
/** 他人写的资料：群消息、引用、记忆、执行结果、场景原文、插件提供的内容。其余来源是宿主、管理者或 Skill 的说明。 */
const isDataPart = (part: PromptPart) => part.kind === 'reference' || part.kind === 'memory' || part.trustScope === 'plugin_hook' || /^(?:reference|untrusted|memory|automation|plugin):/.test(part.trustScope);
/** 本轮要做的事：用户原话，或主控派来的步骤说明。 */
const isRequestPart = (part: PromptPart) => part.kind === 'user_request' || part.trustScope === 'host:work_handoff';
/** 每段就是一个提示来源渲染出的原文（含它的分隔符），拼起来等于整条提示；请求前后的分隔文字单独成段，不算用户原话。 */
export function promptSegments(parts: readonly PromptPart[]): PromptSegment[] {
  return parts.flatMap((part): PromptSegment[] => {
    if (isRequestPart(part)) return [{ text: part.prefix ?? '' }, { text: part.content, role: 'request' as const }, { text: part.suffix ?? '' }].filter(segment => segment.text);
    const text = `${part.prefix ?? ''}${part.content}${part.suffix ?? ''}`;
    const kind = sessionFixedKind(part);
    return [{ text, ...(kind ? { fixed: { kind, digest: promptDigest(part.content) } } : {}), ...(isDataPart(part) ? { role: 'data' } : {}) }];
  });
}
export function sessionFixedBlocks(parts: readonly PromptPart[]): SessionPromptBlock[] {
  return parts.flatMap(part => {
    const kind = sessionFixedKind(part);
    return kind ? [{ kind, digest: promptDigest(part.content), content: part.content }] : [];
  });
}
export const promptTemplateVersion = (mode: 'legacy' | 'optimized'): 'legacy-v1' | 'optimized-v1' => mode === 'optimized' ? 'optimized-v1' : 'legacy-v1';
/** A reference retains its own wrapper (identity, time, reason and coverage).
 * Only complete, explicitly versioned snapshots in one trust scope can share a body.
 */
export function assemblePrompt(parts: PromptPart[], legacyPrompt: string, policyVersion = 'legacy-v1'): { prompt: string; diagnostics: PromptSourceDiagnostics } {
  const optimized = policyVersion === 'optimized-v1';
  const groups = new Map<string, number[]>();
  for (const [index, part] of parts.entries()) {
    const identity = part.sourceId && (part.version || part.digest) && (!part.digest || part.digest === promptDigest(part.content)) && part.complete === true
      ? JSON.stringify([part.kind, part.sourceId, part.version ?? null, part.digest ?? null, part.trustScope, part.content]) : undefined;
    if (identity !== undefined) groups.set(identity, [...(groups.get(identity) ?? []), index]);
  }
  const replacements = new Map<number, string>();
  let deduplicated = 0;
  if (optimized) for (const indices of groups.values()) {
    if (indices.length < 2) continue;
    const first = indices[0]!;
    const label = `[同轮材料 ${first + 1}]\n`;
    const reference = `[正文见同轮材料 ${first + 1}；同来源与版本]`;
    // Include the first body's anchor in the savings calculation, even for a single duplicate.
    if (parts[first]!.content.length <= label.length + reference.length) continue;
    replacements.set(first, label + parts[first]!.content);
    for (const index of indices.slice(1)) { replacements.set(index, reference); deduplicated++; }
  }
  const rendered = parts.map((part, index) => `${part.prefix ?? ''}${replacements.get(index) ?? part.content}${part.suffix ?? ''}`);
  const candidate = rendered.join('');
  // The parts are allowed to optimize only the exact original representation.
  // A producer error preserves the established input rather than dropping material.
  const original = parts.map(part => `${part.prefix ?? ''}${part.content}${part.suffix ?? ''}`).join('');
  const fallbackReason = original !== legacyPrompt ? 'source_render_mismatch' : undefined;
  const prompt = optimized && !fallbackReason ? candidate : legacyPrompt;
  return { prompt, diagnostics: {
    templateVersion: policyVersion, beforeChars: legacyPrompt.length, afterChars: prompt.length,
    deduplicatedParts: fallbackReason ? 0 : deduplicated,
    ...(fallbackReason ? { fallbackReason } : {}),
    parts: parts.map(part => ({ kind: part.kind, chars: part.content.length, sha256: promptDigest(part.content),
      ...(part.sourceId ? { sourceIdDigest: promptDigest(part.sourceId) } : {}),
      ...(part.version ? { versionDigest: promptDigest(part.version) } : {}), complete: part.complete === true }))
  } };
}
export function deliveryPrompt(mode: { background?: boolean; reactionOnly?: boolean }): string {
  return mode.background ? '本轮最终内容直接输出，由后台调度器负责投递，不额外群发。'
    : mode.reactionOnly ? '本会话开启完成表情：普通请求成功时用户只看到完成表情，失败时看到结果卡。最终内容仍按结果说明照常输出，不用群发绕过展示设置。'
    : '本轮最终答复直接输出，由运行时交付到原消息范围；不再用普通 group send 重复交付。';
}
