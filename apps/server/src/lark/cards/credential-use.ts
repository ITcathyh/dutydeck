import type { ConfigRepository } from '@dutydeck/shared';
import { escapeCardInline } from '../../bots/card/card-elements.js';
import { credentialUseSummary, taskCredentialUses } from '../../plugins/credential-uses.js';

/** 本轮用过外部系统身份时，在结果卡上加一行；读取失败不影响交付结果。 */
export async function credentialUseCardElements(store: ConfigRepository, taskId?: string) {
  const text = taskId ? credentialUseSummary(await taskCredentialUses(store, taskId).catch(() => [])) : undefined;
  return text ? [{ tag: 'markdown', element_id: 'credential_use', content: escapeCardInline(text) }] : [];
}
