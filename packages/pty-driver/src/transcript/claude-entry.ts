/** Mapping Claude transcript entries to normalized events (see the entry table in claude.ts). */
import { BACKGROUND_FOLLOWUP, type NormalizedDriverEvent } from '@dutydeck/shared';

/** Flatten a tool_result block's content (string, or array of text blocks)
 *  to a display string. Non-text blocks (images) are skipped. */
function stringifyToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b: any) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b: any) => b.text)
    .join('\n');
}

/** Whether an assistant transcript record contains a tool call block. */
export function claudeEntryHasToolUse(entry: any): boolean {
  return Array.isArray(entry?.message?.content)
    && entry.message.content.some((block: any) => block && typeof block === 'object' && block.type === 'tool_use');
}

/** Map one parsed Claude transcript entry to normalized events. Exported
 *  for direct unit testing. */
export function mapClaudeEntry(entry: any): NormalizedDriverEvent[] | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  if (entry.isSidechain === true) return undefined;
  // Request blobs copy historical messages, not new model/tool activity.
  if (entry.type === 'api-request-blob') return undefined;
  const role = entry.message?.role ?? entry.type;

  if (role === 'assistant') {
    // API-error lines are execution metadata, not model answers.
    if (entry.isApiErrorMessage === true) return undefined;
    // Claude can persist a provider-generated assistant placeholder when no
    // model call happened. Treat the exact provider model sentinel as a
    // retryable terminal failure; its text is not an assistant reply.
    if (entry.message?.model === '<synthetic>' && !claudeEntryHasToolUse(entry)) {
      return [{
        type: 'error',
        data: {
          message: 'Claude 未产生模型回复，请重试此任务。',
          code: 'provider_no_model_reply',
          retryable: true,
        },
      }];
    }
    const content = entry.message?.content;
    if (typeof content === 'string') {
      return content.length > 0 ? [{ type: 'text', data: { text: content } }] : undefined;
    }
    if (!Array.isArray(content)) return undefined;
    const events: NormalizedDriverEvent[] = [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.length > 0) {
        events.push({ type: 'thinking', data: { text: block.thinking } });
      } else if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
        events.push({ type: 'text', data: { text: block.text } });
      } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
        events.push({
          type: 'tool_call',
          data: {
            id: block.id,
            name: block.name,
            ...(block.input !== undefined ? { input: block.input } : {}),
            status: 'running',
          },
        });
      }
    }
    return events.length > 0 ? events : undefined;
  }

  if (role === 'user') {
    const content = entry.message?.content;
    if (!Array.isArray(content)) return undefined;
    const events: NormalizedDriverEvent[] = [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        events.push({
          type: 'tool_result',
          data: {
            id: block.tool_use_id,
            status: block.is_error ? 'failed' : 'completed',
            output: stringifyToolResultContent(block.content),
          },
        });
      }
    }
    return events.length > 0 ? events : undefined;
  }

  // Context compaction (auto or /compact). Same status shape the ACP driver
  // reports, so the Lark result card can suggest a fresh session.
  if (entry.type === 'system' && entry.subtype === 'compact_boundary') {
    return [{ type: 'status', data: { state: 'compaction', phase: 'completed' } }];
  }

  return undefined;
}

/** Assistant prose of a background-task continuation; its tool activity stays private. */
export function backgroundFollowupText(entry: any): NormalizedDriverEvent[] {
  const uuid = typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : undefined;
  return (mapClaudeEntry(entry) ?? []).filter(event => event.type === 'text').map((event, index) => ({
    ...event,
    data: { ...event.data, origin: BACKGROUND_FOLLOWUP },
    ...(uuid ? { sourceId: `claude-background-followup:${uuid}:${index}` } : {}),
  }));
}

/**
 * Background work a main-thread turn ended with. Claude writes a
 * `system/turn_duration` record at every turn end; while sub-agents (or
 * dynamic workflows) it launched in the background are still running, the
 * record carries their count and the screen shows `✻ Waiting for 1 background
 * agent to finish`. Their completion re-wakes the session as a new turn whose
 * own record reports what is left. Undefined for every other entry.
 */
export function claudePendingBackgroundWork(entry: any): number | undefined {
  if (!entry || entry.isSidechain === true || entry.type !== 'system' || entry.subtype !== 'turn_duration') return undefined;
  const count = (value: unknown) => (Number.isSafeInteger(value) && (value as number) > 0 ? value as number : 0);
  return count(entry.pendingBackgroundAgentCount) + count(entry.pendingWorkflowCount);
}
