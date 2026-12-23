import type { FollowupProvider, PluginManifest } from '@dutydeck/shared';

export interface RegisteredFollowupProvider { id: string; plugin: string; scope: string; provider: FollowupProvider }

/** 写入只能经凭据提供方执行，所以声明了写入的来源必须指向同一个插件里声明了操作类别的凭据提供方。 */
export function checkFollowupProviders(plugin: string, scope: string, manifest: PluginManifest, providers: FollowupProvider[]): RegisteredFollowupProvider[] {
  const seen = new Set<string>();
  return providers.map(provider => {
    const { write } = provider ?? {};
    const declared = manifest.credentialProviders ?? {};
    if (typeof provider?.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(provider.id) || seen.has(provider.id) || typeof provider.displayName !== 'string' || !provider.displayName.trim()
      || typeof provider.list !== 'function' || typeof provider.get !== 'function' || provider.signals !== undefined && typeof provider.signals !== 'function'
      || provider.target !== undefined && typeof provider.target !== 'function' || [write?.notice, write?.title].some(member => member !== undefined && typeof member !== 'function')
      || write && (typeof write.command !== 'function' || typeof write.created !== 'function' || !Object.hasOwn(declared, write.credentialProvider) || !declared[write.credentialProvider]!.operations)) {
      throw new Error('PLUGIN_FOLLOWUP_PROVIDER_INVALID');
    }
    seen.add(provider.id);
    return { id: `${plugin}/${provider.id}`, plugin, scope, provider };
  });
}
