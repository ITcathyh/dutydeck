import { repairCardStrongPunctuation } from './strong-punctuation.js';
import { neutralizeCardTags, textFence } from '../../bots/card/card-elements.js';
import { redactTraceText, sensitiveTraceKey } from '../../platform/secret-redaction.js';

/** Agent 产出的卡片 markdown 正文：中和飞书标签，并修复标点紧贴 `**` 导致的粗体失效。 */
export const agentMarkdownBody = (text: string) => repairCardStrongPunctuation(neutralizeCardTags(text));
export const fenced = (value: unknown) => {
  if (value === undefined) return '';
  return `\n\n${textFence(typeof value === 'string' ? value : JSON.stringify(value, null, 2))}`;
};

export const truncate = (value: unknown, limit: number) => {
  const text = (typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '').trim();
  if (text.length <= limit) return text;
  const characters = Array.from(text);
  if (characters.length <= limit) return text;
  return `${characters.slice(0, limit).join('').trimEnd()}\n…（内容过长，已截断）`;
};

/** 工具步骤里的命令：脱敏，再去掉只对 Agent 有用的本轮参数（脱敏后是 `agent --turn [REDACTED]`）。 */
export const redactToolText = (text: string) => redactTraceText(text).replace(/\bagent --turn(?:=|\s+)\[REDACTED\]\s+/g, 'agent ');

export const redactTraceValue = (value: unknown, seen = new WeakSet<object>(), depth = 0): unknown => {
  if (typeof value === 'string') return redactToolText(value);
  if (!value || typeof value !== 'object') return value;
  if (depth >= 12) return '[REDACTED: nested value]';
  if (seen.has(value)) return '[REDACTED: circular value]';
  seen.add(value);
  if (Array.isArray(value)) return value.map(item => redactTraceValue(item, seen, depth + 1));
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [
    key,
    sensitiveTraceKey.test(key) ? '[REDACTED]' : redactTraceValue(item, seen, depth + 1)
  ]));
};
export const truncateTrace = (value: unknown, limit: number) => truncate(redactTraceValue(value), limit);
