import type { TeamMemoryProvider } from '@dutydeck/shared';

export interface RegisteredTeamMemoryProvider { id: string; plugin: string; scope: string; provider: TeamMemoryProvider }
const guidanceLimit = 2_000;

export function checkTeamMemoryProviders(plugin: string, scope: string, providers: TeamMemoryProvider[]): RegisteredTeamMemoryProvider[] {
  const seen = new Set<string>();
  return providers.map(provider => {
    if (typeof provider?.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(provider.id) || seen.has(provider.id) || typeof provider.displayName !== 'string' || !provider.displayName.trim()
      || typeof provider.guidance !== 'string' || provider.guidance.length > guidanceLimit || [provider.accept, provider.chatName].some(member => member !== undefined && typeof member !== 'function')) {
      throw new Error('PLUGIN_TEAM_MEMORY_PROVIDER_INVALID');
    }
    seen.add(provider.id);
    // 抄一份：之后不再读插件的对象，它的取值器出错也影响不到整理。
    const { id, displayName, guidance } = provider;
    return { id: `${plugin}/${id}`, plugin, scope, provider: { id, displayName, guidance, ...(provider.accept ? { accept: message => provider.accept!(message) } : {}),
      ...(provider.chatName ? { chatName: name => provider.chatName!(name) } : {}) } };
  });
}
