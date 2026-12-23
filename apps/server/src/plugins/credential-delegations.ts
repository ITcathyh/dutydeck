import { createHash } from 'node:crypto';
import { RuntimeError, type ConfigRepository, type CredentialRequester } from '@dutydeck/shared';
import { credentialGrantId, type CredentialGrantRecord, type CredentialGrants } from './credential-grants.js';

const prefix = 'plugin.credentials.delegation.';
const dayMs = 24 * 60 * 60_000;

/** 本人在授权页上看到并确认的全部内容。 */
export interface CredentialDelegationScope {
  provider: string; displayName: string; bindingId: string; appId: string;
  resources: string[];
  operations: Array<{ id: string; label: string; restricted: boolean }>;
  days: number;
  /** 只允许这些群触发；不写就是机器人现有的使用范围。 */
  chats?: string[];
  allowAutomated: boolean;
  /** 提出授权时所在的聊天，用来持续核对授权人仍能使用机器人。 */
  chatId: string; chatType: 'group' | 'p2p';
}
export interface CredentialDelegation extends CredentialDelegationScope {
  id: string; openId: string; status: 'active' | 'revoked'; createdAt: string; expiresAt: string; reminded?: boolean;
  /** 确认时本人那份个人授权的版本；那份授权没了或换了账号，代写也就停了。 */
  grantVersion: string;
}
type Target = Pick<CredentialDelegation, 'bindingId' | 'provider'>;

export const credentialDelegationLines = (scope: CredentialDelegationScope): string[] => {
  const restricted = scope.operations.filter(item => item.restricted), usual = scope.operations.filter(item => !item.restricted);
  return [
    `机器人：${scope.appId}`, `外部系统：${scope.displayName}`, `资源：${scope.resources.join('、')}`,
    ...(usual.length ? [`操作：${usual.map(item => item.label).join('、')}`] : []),
    ...(restricted.length ? [`高危操作：${restricted.map(item => item.label).join('、')}`] : []),
    `谁能触发：${scope.chats ? `能使用这个机器人的人，且只在这些群里：${scope.chats.join('、')}` : '所有能使用这个机器人的人'}`,
    `定时任务和其他机器人：${scope.allowAutomated ? '可以触发' : '不能触发'}`, `有效期：确认后 ${scope.days} 天`
  ];
};

/** 个人代写授权：只能由凭据所有者本人确认产生，管理员只能撤销。 */
export class CredentialDelegations {
  /** configDigest 读出外部系统此刻的配置摘要；停用等读不到时返回 undefined，按没有变化处理，管理员照样看得到、撤得掉。 */
  constructor(private readonly config: ConfigRepository, private readonly grants: Pick<CredentialGrants, 'get'>, private readonly now: () => number,
    private readonly configDigest: (target: Target) => Promise<string | undefined>) {}

  /** 记录上没有停用的全部许可，其中可能有本人授权已经没了、还没来得及停用的。 */
  private async stored(): Promise<CredentialDelegation[]> {
    return (await this.config.list?.(prefix) ?? []).map(row => JSON.parse(row.value) as CredentialDelegation).filter(item => item.status === 'active');
  }
  /**
   * 本人那份个人授权还在的许可。每次都按本人授权的现状判断，不只看许可自己的状态：
   * 两份记录分开保存，中途退出时授权已经撤销而许可还没停用，也不能算数。
   * current 为假表示授权是发给旧地址或旧客户端的，用不了，也不占资源。
   */
  private async backed(): Promise<Array<{ item: CredentialDelegation; current: boolean }>> {
    return (await Promise.all((await this.stored()).map(async item => {
      const grant = await this.grants.get(credentialGrantId(item.provider, item.bindingId, { appId: item.appId, openId: item.openId }));
      if (grant?.status !== 'active' || grant.version !== item.grantVersion) return [];
      return [{ item, current: (await this.configDigest(item) ?? grant.configDigest) === grant.configDigest }];
    }))).flat();
  }
  /** 现在能用的许可（含已到期、可以续期的）。管理列表、提醒、冲突检查和执行都以它为准。 */
  async list(): Promise<CredentialDelegation[]> { return (await this.backed()).filter(({ current }) => current).map(({ item }) => item); }
  async get(id: string): Promise<CredentialDelegation | undefined> {
    const raw = await this.config.get(prefix + id);
    return raw ? JSON.parse(raw) as CredentialDelegation : undefined;
  }
  private async save(item: CredentialDelegation) { await this.config.set(prefix + item.id, JSON.stringify(item)); return item; }
  expired(item: CredentialDelegation) { return Date.parse(item.expiresAt) <= this.now(); }

  /** 同一资源的同一类操作只能有一个授权人，执行时就不需要在几个人之间挑。 */
  async assertFree(scope: CredentialDelegationScope, openId: string): Promise<void> {
    const taken = (await this.list()).some(item => item.openId !== openId && !this.expired(item) && item.bindingId === scope.bindingId && item.provider === scope.provider
      && item.resources.some(resource => scope.resources.includes(resource)) && item.operations.some(operation => scope.operations.some(own => own.id === operation.id)));
    if (taken) throw new RuntimeError('CREDENTIAL_DELEGATION_CONFLICT', '其中有资源已经由另一个人授权了同类操作。请先让对方或管理员撤销。', 409);
  }
  /** 同一个人对同样资源再次确认就是续期或改范围，覆盖原来那份。 */
  async confirm(scope: CredentialDelegationScope, requester: CredentialRequester): Promise<CredentialDelegation> {
    await this.assertFree(scope, requester.openId);
    const grant = await this.grants.get(credentialGrantId(scope.provider, scope.bindingId, requester));
    if (grant?.status !== 'active') throw new RuntimeError('CREDENTIAL_REVOKED', '本人对这个外部系统的授权刚刚失效，请重新发起代写授权。', 403);
    const id = createHash('sha256').update(JSON.stringify([scope.provider, scope.bindingId, requester.appId, requester.openId, [...scope.resources].sort()])).digest('hex').slice(0, 40);
    const now = this.now();
    return this.save({ ...scope, id, openId: requester.openId, status: 'active', grantVersion: grant.version, createdAt: new Date(now).toISOString(), expiresAt: new Date(now + scope.days * dayMs).toISOString() });
  }
  async revoke(id: string): Promise<boolean> {
    const item = await this.get(id);
    if (item?.status !== 'active') return false;
    await this.save({ ...item, status: 'revoked' });
    return true;
  }
  /** 个人授权撤销、失效或换了账号后，停掉由它派生的代写；keep 是仍然有效的那一版。机器主人的预设不在这里，不受影响。 */
  async endWith({ provider, bindingId, appId, openId }: Pick<CredentialGrantRecord, 'provider' | 'bindingId' | 'appId' | 'openId'>, keep?: string): Promise<number> {
    const ended = (await this.stored()).filter(item => item.provider === provider && item.bindingId === bindingId && item.appId === appId && item.openId === openId && item.grantVersion !== keep);
    for (const item of ended) await this.revoke(item.id);
    return ended.length;
  }
  /** 一次执行的全部资源必须落在同一个人的同一份授权里。只剩过期的，或按旧配置授权的那份时也返回，由调用方说明原因。 */
  async find(target: Target, operation: string, resources: string[]): Promise<CredentialDelegation | undefined> {
    const matching = (await this.backed()).filter(({ item }) => item.bindingId === target.bindingId && item.provider === target.provider
      && item.operations.some(own => own.id === operation) && resources.every(resource => item.resources.includes(resource)));
    const usable = matching.filter(({ item, current }) => current && !this.expired(item));
    // 同一个人的多份授权可能重叠，取最晚到期的一份；不同的人不会重叠，见 assertFree。
    if (new Set(usable.map(({ item }) => item.openId)).size > 1) throw new RuntimeError('CREDENTIAL_DELEGATION_CONFLICT', '同一资源有多个授权人，无法确定用谁的身份。请管理员撤销多余的授权。', 409);
    return (usable.length ? usable : matching).map(({ item }) => item).sort((a, b) => b.expiresAt.localeCompare(a.expiresAt) || a.id.localeCompare(b.id))[0];
  }
  /** 快到期、还没提醒过的授权；短期授权在剩余四分之一时间时提醒。 */
  async expiring(): Promise<CredentialDelegation[]> {
    return (await this.list()).filter(item => {
      const left = Date.parse(item.expiresAt) - this.now();
      return !item.reminded && left > 0 && left <= Math.min(3, item.days / 4) * dayMs;
    });
  }
  async markReminded(item: CredentialDelegation) {
    const latest = await this.get(item.id);
    if (latest?.status === 'active' && latest.expiresAt === item.expiresAt) await this.save({ ...latest, reminded: true });
  }
}
