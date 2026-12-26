import { canonicalExecutionJson, pluginToolGrantSchema, RuntimeError, type ConfigRepository, type PluginCommandIdentity, type PluginToolGrant, type PluginToolIdentity } from '@dutydeck/shared';
export const pluginToolGrantPrefix = 'plugin.tools.grant.';
// 旧版逐条校验个人授权，不能让它读到不认识的群授权。
const groupPrefix = 'plugin.tools.group-grant.';
export type ToolInvocation = { input: string; callId: string; afterApproval?: boolean }
  | { input: string; actionId: string; afterApproval: true };
export interface GroupToolUse {
  toolId: string; bindingId: string; operation: 'invoke' | 'reconcile'; resource?: string;
  bindingRevision?: number; call?: ToolInvocation;
}
export class PluginToolGrants {
  constructor(private readonly config: ConfigRepository, private readonly isGroupMember?: (identity: PluginToolIdentity, use: GroupToolUse) => Promise<boolean>) {}
  async list(): Promise<PluginToolGrant[]> {
    const rows = await Promise.all([pluginToolGrantPrefix, groupPrefix].map(prefix => this.config.list?.(prefix) ?? []));
    const byId = new Map<string, PluginToolGrant>();
    for (const { value } of rows.flat()) {
      if (!value) continue;
      const grant = pluginToolGrantSchema.parse(JSON.parse(value));
      // 回退期间若旧版写了同号的有效个人授权，不再叠加群权限。
      if (!byId.get(grant.id)?.enabled) byId.set(grant.id, grant);
    }
    return [...byId.values()];
  }
  async set(input: unknown) {
    const grant = pluginToolGrantSchema.parse(input);
    const group = grant.actor.kind === 'lark_group_members';
    const other = (group ? pluginToolGrantPrefix : groupPrefix) + grant.id;
    const previous = await this.config.get(other);
    const writes = [{ key: (group ? groupPrefix : pluginToolGrantPrefix) + grant.id, value: JSON.stringify(grant) }];
    // 同号覆盖必须同时使旧授权失效。个人授权只能留旧版能解析的停用记录。
    if (previous) writes.push({ key: other, value: group ? JSON.stringify({ ...JSON.parse(previous), enabled: false }) : '' });
    if (!await this.config.compareAndSetBatch!([{ key: other, expected: previous }], writes))
      throw new RuntimeError('PLUGIN_TOOL_GRANT_CONFLICT', 'Grant changed, reload before saving', 409);
    return grant;
  }
  async revoke(id: string) {
    const grant = (await this.list()).find(item => item.id === id);
    if (!grant) throw new RuntimeError('PLUGIN_TOOL_GRANT_NOT_FOUND', 'Grant not found', 404);
    return this.set({ ...grant, enabled: false });
  }
  async permits(identity: PluginToolIdentity | PluginCommandIdentity, toolId: string, bindingId: string, effect: 'read' | 'write', operation: 'invoke' | 'reconcile', resource?: string, exact = false, bindingRevision?: number, call?: ToolInvocation) {
    let group: PluginToolGrant | undefined;
    for (const grant of await this.list()) {
      if (!grant.enabled || grant.toolId !== toolId || grant.bindingId !== bindingId || !grant.effects.includes(effect) || !grant.operations.includes(operation)) continue;
      if (resource !== undefined && !grant.resources.includes(resource) && (exact || !grant.resources.includes('*'))) continue;
      if (grant.actor.kind === 'lark_group_members') {
        if (identity.actor.kind === 'channel' && grant.actor.appId === identity.actor.appId && grant.actor.appId === identity.botAppId) group = grant;
      } else if (canonicalExecutionJson(grant.actor) === canonicalExecutionJson(identity.actor)) return true;
    }
    // 按人授权独立生效。只有本轮任务才能用群授权，聊天命令不能借用。
    if (!group || !('taskId' in identity) || identity.channel !== 'lark' || !identity.chatId) return false;
    if (!await this.isGroupMember?.(identity, { toolId, bindingId, operation, resource, bindingRevision, call })) return false;
    // 续跑时核实成员需要等平台响应，期间授权可能已被撤销或替换。
    return !call?.afterApproval || await this.config.get(groupPrefix + group.id) === JSON.stringify(group);
  }
  async assert(identity: PluginToolIdentity | PluginCommandIdentity, toolId: string, bindingId: string, effect: 'read' | 'write', operation: 'invoke' | 'reconcile', resource: string, exact = false, bindingRevision?: number, call?: ToolInvocation) {
    if (!await this.permits(identity, toolId, bindingId, effect, operation, resource, exact, bindingRevision, call)) throw new RuntimeError('PLUGIN_TOOL_FORBIDDEN', 'Tool, binding, actor, effect or resource is not authorized', 403);
  }
}
