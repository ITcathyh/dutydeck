import type { CredentialIdentityMode, CredentialProvider, CredentialProviderDeclaration, PluginBindingContext, PluginManifest } from '@dutydeck/shared';
import { scopeApplies, type PluginScopeContext } from './scope.js';

export interface RegisteredCredentialProvider {
  /** `<插件>/<提供方>` */
  id: string;
  plugin: string;
  scope: string;
  declaration: CredentialProviderDeclaration;
  provider: CredentialProvider;
}

/** 声明与注册必须一一对应；会用到本人身份的提供方必须能完成授权。 */
export function checkCredentialProviders(plugin: string, scope: string, manifest: PluginManifest, providers: CredentialProvider[]): RegisteredCredentialProvider[] {
  const declared = manifest.credentialProviders ?? {};
  const registered = new Map<string, RegisteredCredentialProvider>();
  for (const provider of providers) {
    const declaration = typeof provider?.id === 'string' && Object.hasOwn(declared, provider.id) ? declared[provider.id] : undefined;
    if (!declaration || registered.has(provider.id) || typeof provider.issue !== 'function') throw new Error('PLUGIN_CREDENTIAL_PROVIDER_INVALID');
    const modes = declaration.identityConfig ? manifest.bindingConfig?.[declaration.identityConfig]?.enum ?? [] : [];
    if ([declaration.identity, ...modes].some(mode => mode !== 'bot') && (typeof provider.beginAuthorization !== 'function' || typeof provider.completeAuthorization !== 'function')) {
      throw new Error('PLUGIN_CREDENTIAL_PROVIDER_INVALID');
    }
    if (declaration.operations && typeof provider.resolveCommand !== 'function') throw new Error('PLUGIN_CREDENTIAL_PROVIDER_INVALID');
    registered.set(provider.id, { id: `${plugin}/${provider.id}`, plugin, scope, declaration, provider });
  }
  if (Object.keys(declared).some(id => !registered.has(id))) throw new Error('PLUGIN_CREDENTIAL_PROVIDER_MISSING');
  return [...registered.values()];
}

export class CredentialProviderRegistry {
  private readonly entries = new Map<string, RegisteredCredentialProvider>();
  add(entries: RegisteredCredentialProvider[]) { for (const entry of entries) this.entries.set(entry.id, entry); }
  get(id: string, context: PluginScopeContext) {
    const entry = this.entries.get(id);
    return entry && scopeApplies(entry.scope, context) ? entry : undefined;
  }
  list(context?: PluginScopeContext) { return [...this.entries.values()].filter(entry => !context || scopeApplies(entry.scope, context)); }
}

export function credentialIdentityMode(entry: RegisteredCredentialProvider, binding: Pick<PluginBindingContext, 'config'>): CredentialIdentityMode {
  const key = entry.declaration.identityConfig;
  return (key ? binding.config[key] as CredentialIdentityMode | undefined : undefined) ?? entry.declaration.identity;
}
export const credentialIdentityFor = (mode: CredentialIdentityMode, access: 'read' | 'write'): 'bot' | 'requester' =>
  mode === 'read_bot_write_requester' ? (access === 'write' ? 'requester' : 'bot') : mode;
