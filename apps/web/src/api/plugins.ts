import type { PluginBinding, PluginBindingScope, PluginConfigSchema, PluginToolGrant, SavePluginBinding } from '@dutydeck/shared';
import { json, send } from './client';

export interface CredentialProviderView { displayName: string; description: string; operations?: Record<string, { label: string; kind: 'read' | 'write' | 'restricted' }> }
export interface PluginPackageView {
  name: string;
  version?: string;
  /** Optional metadata from newer hosts. Older hosts fall back to scope in the UI. */
  source?: string | { kind?: string; spec?: string };
  scope: string;
  apiVersion: number | string;
  configSchema: PluginConfigSchema;
  requiredSkills: string[];
  tools?: Array<{ id: string; effect: 'read' | 'write' }>;
  credentialProviders?: Record<string, CredentialProviderView>;
  legacyGlobal: string[];
  capabilities?: string[];
  permissions?: { secrets: string[]; network: string[]; filesystem: string[]; effects: string[] };
  slots?: Array<{ id: string; slot: string; title: string; description?: string; elements: Array<Record<string, unknown>> }>;
  service?: { mode: string; status: { status: string } };
}

export const pluginBindingsApi = {
  list: () => json<{ bindings: PluginBinding[]; packages: PluginPackageView[]; diagnostics: Array<{ plugin: string; message: string }> }>('/api/plugin-bindings'),
  toolGrants: () => json<PluginToolGrant[]>('/api/plugins/tool-grants'),
  grantTool: (body: PluginToolGrant) => send<PluginToolGrant>('PUT', '/api/plugins/tool-grants', body),
  revokeTool: (id: string) => json<PluginToolGrant>(`/api/plugins/tool-grants/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  save: (body: SavePluginBinding) => send<{ binding: PluginBinding }>('PUT', '/api/plugin-bindings', body),
  explain: (body: PluginBindingScope & { plugin: string }) => send<Record<string, unknown>>('POST', '/api/plugin-bindings/explain', body),
  slot: (plugin: string, slot: string) => json<{ plugin: string; slot: string; declarations: Array<{ id: string; slot: string; title: string; description?: string; elements: Array<Record<string, unknown>> }> }>(`/api/plugins/${encodeURIComponent(plugin)}/slots/${encodeURIComponent(slot)}`)
};

export interface CredentialGrantView { id: string; provider: string; displayName: string; appId: string; openId: string; account?: string; updatedAt: string }
export interface CredentialDelegationView { id: string; displayName: string; appId: string; openId: string; resources: string[]; operations: Array<{ id: string; label: string; restricted: boolean }>; chats?: string[]; allowAutomated: boolean; expiresAt: string }
export interface CredentialUseView { id: string; displayName: string; identity?: 'bot' | 'requester' | 'owner' | 'delegate'; access: 'read' | 'write'; requesterOpenId?: string; requesterName?: string; automated?: boolean; contributors?: Array<{ openId: string; name?: string }>; actingAs?: { openId: string; name?: string }; operation?: { label: string }; resources?: string[]; sessionId: string; result: 'issued' | 'succeeded' | 'failed' | 'unreported' | 'refused'; startedAt: string }
export const credentialGrantsApi = {
  overview: () => json<{ providers: Array<{ id: string; displayName: string; description: string }>; grants: CredentialGrantView[]; delegations: CredentialDelegationView[]; uses: CredentialUseView[] }>('/api/plugins/credentials'),
  revoke: (id: string) => json<{ revoked: number }>(`/api/plugins/credentials/${encodeURIComponent(id)}`, { method: 'DELETE' })
};

export const pluginRequests = {
  /** 已启用插件提供的斜杠命令；没有插件时服务端不注册这个接口，按空列表处理。 */
  pluginCommands: async (cwd?: string) => {
    try { return (await json<{ commands: Array<{ name: string; description: string }> }>(`/api/plugins/commands${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''}`)).commands; }
    catch { return []; }
  },
};
