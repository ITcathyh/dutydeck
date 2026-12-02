import type { DockEvent } from '../api';
import type { EventWindow } from '../stream/event-history';

export type ComposerReference = { id: string; kind: 'file' | 'skill'; label: string; value: string };
export type ContextStats = { used?: number; size?: number; compacted?: number; percentage?: number; observedAt?: string; source?: import('@dutydeck/shared').ContextUsage['source'] };
export type ModelReadiness =
  | { kind: 'ready' }
  | { kind: 'loading'; label: string; reason: string }
  | { kind: 'blocked'; label: string; reason: string };

export function getModelReadiness({ loaded, loading, switching, failed }: { loaded: boolean; loading: boolean; switching: boolean; failed: boolean }): ModelReadiness {
  if (switching) return { kind: 'loading', label: '模型切换中…', reason: '模型切换完成后才能发送消息' };
  if (loaded) return { kind: 'ready' };
  if (loading) return { kind: 'loading', label: '模型加载中…', reason: '模型加载完成后才能发送消息' };
  if (failed) return { kind: 'blocked', label: '模型加载失败', reason: '模型加载失败，请刷新模型列表后重试' };
  return { kind: 'blocked', label: '模型未加载', reason: '模型加载完成后才能发送消息' };
}

export function buildPrompt(message: string, references: ComposerReference[]) {
  const referenceLines = references.filter(reference => reference.kind === 'file').map(reference => `/file ${reference.value}`);
  const prompt = [...referenceLines, message.trim()].filter(Boolean).join('\n\n');
  return prompt || (references.some(reference => reference.kind === 'skill') ? '请按所选 Skill 执行。' : '');
}

export function splitPromptFileReferences(prompt: string): { text: string; references: ComposerReference[] } {
  const references: ComposerReference[] = [];
  let text = prompt;
  // buildPrompt stores file references as leading paragraphs in the original prompt.
  const fileParagraph = /^\/file ([^\r\n]+)(?:\n\n|$)/;
  for (let match = fileParagraph.exec(text); match; match = fileParagraph.exec(text)) {
    const value = match[1]!;
    references.push({ id: `file-${value}`, kind: 'file', label: value.split('/').at(-1) || value, value });
    text = text.slice(match[0].length);
  }
  return { text, references };
}

export function slashQuery(value: string, caret = value.length) {
  const beforeCaret = value.slice(0, caret);
  const match = beforeCaret.match(/(?:^|\s)\/([^\s/]*)$/);
  return match ? match[1]!.toLowerCase() : undefined;
}

export function replaceSlashQuery(value: string, replacement: string, caret = value.length) {
  const beforeCaret = value.slice(0, caret);
  const match = beforeCaret.match(/(?:^|\s)\/[^\s/]*$/);
  if (!match || match.index === undefined) return value;
  const leadingWhitespace = match[0].startsWith('/') ? '' : match[0][0]!;
  return `${beforeCaret.slice(0, match.index)}${leadingWhitespace}${replacement}${value.slice(caret)}`;
}

export function contextStatsFromEvents(events: DockEvent[] = [], previous?: ContextStats): ContextStats {
  let { used, size, observedAt } = previous ?? {};
  let compacted = previous?.compacted ?? 0;
  let hasUsage = false;
  for (const event of events) {
    if (event.type !== 'status' || event.data?.state !== 'usage') continue;
    hasUsage = true;
    const nextUsed = Number.isFinite(event.data.used) && event.data.used >= 0 ? Number(event.data.used) : undefined;
    const nextSize = Number.isFinite(event.data.size) && event.data.size > 0 ? Number(event.data.size) : undefined;
    if (used !== undefined && nextUsed !== undefined && nextUsed < used) compacted += used - nextUsed;
    if (nextUsed !== undefined) { used = nextUsed; size = nextSize; observedAt = event.timestamp; }
  }
  if (!hasUsage && previous) return previous;
  return { used, size, ...(observedAt ? { observedAt } : {}), ...(hasUsage ? { compacted } : {}), ...(used !== undefined && size ? { percentage: Math.min(100, used / size * 100) } : {}) };
}

type CommandsEvent = Omit<DockEvent, 'data'> & { data: { availableCommands: Array<{ name?: unknown; description?: unknown } | null> } };

export function findLatestCommandsEvent(events: DockEvent[]): CommandsEvent | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!;
    if (event.type === 'status' && event.data?.state === 'commands' && Array.isArray(event.data.availableCommands)) return event;
  }
}

export function commandsFromEvent(event: CommandsEvent | undefined) {
  return event?.data.availableCommands.flatMap(command => typeof command?.name === 'string'
    ? [{ name: command.name.replace(/^\//, ''), description: typeof command.description === 'string' ? command.description : '' }]
    : []) ?? [];
}

/** Appends cannot change earlier usage totals or replace an earlier command catalog. */
export function createComposerEventProjector() {
  let previous: DockEvent[] | undefined;
  let context = contextStatsFromEvents();
  let latestCommandsEvent: CommandsEvent | undefined;
  return (window?: EventWindow) => {
    const events = window?.events, changes = window?.changes;
    if (events !== previous) {
      if (previous && window?.previousEvents === previous && changes?.length
        && changes[0]!.sequence > (previous.at(-1)?.sequence ?? -Infinity)) {
        context = contextStatsFromEvents(changes, context);
        latestCommandsEvent = findLatestCommandsEvent(changes) ?? latestCommandsEvent;
      } else {
        context = contextStatsFromEvents(events);
        latestCommandsEvent = events && findLatestCommandsEvent(events);
      }
      previous = events;
    }
    return { context, latestCommandsEvent };
  };
}

export function currentContextStats(live: ContextStats, snapshot?: import('@dutydeck/shared').ContextUsage): ContextStats {
  if (!snapshot || live.used !== undefined && live.observedAt && Date.parse(live.observedAt) >= Date.parse(snapshot.observedAt)) return live;
  return { ...snapshot, ...(snapshot.size ? { percentage: Math.min(100, snapshot.used / snapshot.size * 100) } : {}) };
}
