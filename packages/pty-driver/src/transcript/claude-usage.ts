/** Per-message token usage of Claude assistant records. */
export interface ClaudeMessageUsage { model?: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }
const usageNumber = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
/** Cap on remembered message ids; only guards against re-reading the same records after a restore. */
export const REPORTED_USAGE_IDS_MAX = 20_000;

/**
 * Per-message usage of an assistant record, or undefined when it reports none. Provider-synthesised
 * placeholders (`<synthetic>`, API-error lines) made no model call and carry zeros, so they are not usage.
 */
export function claudeMessageUsage(entry: any): ({ id: string } & ClaudeMessageUsage) | undefined {
  if (!entry || typeof entry !== 'object' || entry.type !== 'assistant' || entry.isApiErrorMessage === true) return undefined;
  const message = entry.message;
  const usage = message?.usage;
  if (typeof message?.id !== 'string' || !message.id || !usage || typeof usage !== 'object' || message.model === '<synthetic>') return undefined;
  return {
    id: message.id,
    ...(typeof message.model === 'string' && message.model.trim() ? { model: message.model.trim() } : {}),
    inputTokens: usageNumber(usage.input_tokens), outputTokens: usageNumber(usage.output_tokens),
    cacheReadTokens: usageNumber(usage.cache_read_input_tokens), cacheWriteTokens: usageNumber(usage.cache_creation_input_tokens),
  };
}

/** An assistant record that should carry usage but does not: the sub-agent file is in a shape we do not know. */
export function claudeUsageUnreadable(entry: any): boolean {
  if (entry?.type !== 'assistant' || entry.isApiErrorMessage === true || entry.message?.model === '<synthetic>') return false;
  return typeof entry.message?.id !== 'string' || !entry.message.id || !entry.message.usage || typeof entry.message.usage !== 'object';
}
