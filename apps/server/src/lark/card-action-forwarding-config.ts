import { parseLarkCardActionValue } from './card-actions.js';
import { LarkServiceError } from '../bots/errors.js';
import type { CardActionForwarding } from '@dutydeck/shared';

/** Validate at both the save and load boundaries; never accept remote plaintext credentials. */
export function parseCardActionForwarding(value: unknown): CardActionForwarding | undefined {
  if (value === undefined || value === null) return undefined;
  const invalid = () => new LarkServiceError('INVALID_LARK_CONFIG', 'cardActionForwarding 需要 owner、URL 和 token；URL 仅允许 HTTPS 或本机 HTTP，旧动作不能包含内置按钮。', 400);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const input = value as Record<string, unknown>;
  if (typeof input.owner !== 'string' || !input.owner.trim() || typeof input.url !== 'string'
    || typeof input.token !== 'string' || !input.token.trim() || /[\r\n]/.test(input.token)) throw invalid();
  let url: URL;
  try { url = new URL(input.url); } catch { throw invalid(); }
  if (url.username || url.password || url.hash || !(url.protocol === 'https:'
    || url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) throw invalid();
  const legacy = input.legacyActions;
  if (legacy !== undefined && (!Array.isArray(legacy) || legacy.some(action => typeof action !== 'string' || !action.trim()
    || action.trim().startsWith('dutydeck_') || parseLarkCardActionValue({ action, task_id: 'reserved' })))) throw invalid();
  return { owner: input.owner.trim(), url: url.toString(), token: input.token,
    ...(legacy !== undefined ? { legacyActions: [...new Set((legacy as string[]).map(action => action.trim()))] } : {}) };
}
