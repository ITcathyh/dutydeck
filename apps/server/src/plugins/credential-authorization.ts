import { createHash, randomBytes } from 'node:crypto';
import { RuntimeError, type CredentialRequester, type JsonValue, type PluginBindingContext, type PluginBindingScope } from '@dutydeck/shared';
import type { PluginResultIdentity } from '../lark/delivery/plugin-result-identity.js';
import { credentialDelegationLines, type CredentialDelegations, type CredentialDelegationScope } from './credential-delegations.js';
import { credentialConfigDigest, type CredentialGrants } from './credential-grants.js';
import type { RegisteredCredentialProvider } from './credential-registry.js';

export const credentialAuthorizationTtlMs = 30 * 60_000;
export const credentialLoginCallbackPath = '/api/credential-authorizations/login/callback';
const providerCallbackPath = '/api/credential-authorizations/provider/callback';
const token = () => randomBytes(32).toString('base64url');
export const credentialHash = (value: string) => createHash('sha256').update(value).digest('hex');
const invalid = (message = '授权链接已失效。请回到原来的话题，让机器人重新执行一次。') => new RuntimeError('CREDENTIAL_AUTHORIZATION_INVALID', message, 403);

interface PendingAuthorization {
  token: string; grantId: string; entry: RegisteredCredentialProvider; bindingId: string; scope: PluginBindingScope;
  requester: CredentialRequester; expiresAt: number; sent: Promise<void>;
  /** 有值时确认的是「允许别人触发、以我的身份写」，不只是授权自己使用。 */
  delegation?: CredentialDelegationScope;
}
interface PendingState {
  kind: 'login' | 'provider'; token: string; nonceHash: string; expiresAt: number; pending?: JsonValue;
  /** 去外部系统授权时的绑定配置；回跳时变了就不再继续，授权码不会发给另一个系统。 */
  configDigest?: string;
}
export interface CredentialAuthorizationDeps {
  grants: CredentialGrants;
  delegations: CredentialDelegations;
  /** 用飞书登录核实打开链接的人就是请求人；回跳地址是 credentialLoginCallbackPath。 */
  identity: PluginResultIdentity;
  /** 只私信给请求人本人。 */
  notify(requester: CredentialRequester, text: string, idempotencyKey: string): Promise<unknown>;
  /** 每一步都重新确认提供方和绑定仍然有效。 */
  binding(entry: RegisteredCredentialProvider, bindingId: string, scope: PluginBindingScope): Promise<PluginBindingContext>;
  /** 带时限调用插件，错误内容不外传。 */
  call<T>(entry: RegisteredCredentialProvider, stage: string, work: (signal: AbortSignal) => Promise<T>): Promise<T>;
  now(): number;
}

/**
 * 请求人授权：私信链接 → 飞书登录核实是本人 → 外部系统授权页 → 回跳保存。
 * 链接和回跳 state 只在内存里保存哈希，重启即失效，用户重新执行一次即可。
 * 先核实本人是为了挡住「把自己的授权链接发给别人点」：否则别人的外部账号会挂到发链接的人名下。
 */
export class CredentialAuthorizations {
  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly states = new Map<string, PendingState>();
  constructor(private readonly deps: CredentialAuthorizationDeps) {}

  private prune() {
    const now = this.deps.now();
    for (const [id, item] of this.pending) if (item.expiresAt <= now) this.pending.delete(id);
    for (const [id, item] of this.states) if (item.expiresAt <= now || !this.pending.has(credentialHash(item.token))) this.states.delete(id);
  }

  /** 同一个人对同一份授权只发一条私信；链接有效期内重复执行不再打扰。 */
  async request(entry: RegisteredCredentialProvider, bindingId: string, grantId: string, scope: PluginBindingScope, requester: CredentialRequester, delegation?: CredentialDelegationScope): Promise<void> {
    this.prune();
    const existing = [...this.pending.values()].find(item => item.grantId === grantId && JSON.stringify(item.delegation) === JSON.stringify(delegation));
    if (existing) return existing.sent;
    const value = token(), id = credentialHash(value);
    const send = async () => {
      let base: string;
      try { base = (await this.deps.identity.redirectUri(requester.appId)).slice(0, -credentialLoginCallbackPath.length); }
      catch { throw new RuntimeError('CREDENTIAL_WEB_URL_REQUIRED', '机器人没有配置可访问的 HTTPS Web 地址，无法发起本人授权。请管理员先在机器人设置里填写。', 409); }
      const link = `${base}/credential-authorizations/${value}`;
      const text = delegation ? `你要求允许别人通过机器人，用你的身份操作「${entry.declaration.displayName}」：\n${credentialDelegationLines(delegation).join('\n')}\n打开链接，用当前飞书账号登录后确认：${link}\n链接 30 分钟内有效，只有你本人能确认，请不要转发。确认前不会生效，之后可以随时让机器人撤销。如果不是你要求的，忽略这条消息即可。`
        : `你刚才让机器人访问「${entry.declaration.displayName}」，这一步需要你本人授权。\n打开链接，用当前飞书账号登录后完成授权：${link}\n链接 30 分钟内有效，只有你本人能用，请不要转发。授权后回到原来的话题回复「继续」。如果不是你要求的，忽略这条消息即可。`;
      try { await this.deps.notify(requester, text, `credential_${id.slice(0, 32)}`); }
      catch { throw new RuntimeError('CREDENTIAL_NOTICE_FAILED', '授权说明没能私信给请求人。请对方先给机器人发一条私聊消息，再重新执行。', 502); }
    };
    const sent = send();
    this.pending.set(id, { token: value, grantId, entry, bindingId, scope, requester, expiresAt: this.deps.now() + credentialAuthorizationTtlMs, sent, ...(delegation ? { delegation } : {}) });
    try { await sent; } catch (error) { this.pending.delete(id); throw error; }
  }

  describe(value: string): { displayName: string; delegation?: string[] } | undefined {
    this.prune();
    const item = this.pending.get(credentialHash(value));
    return item && { displayName: item.entry.declaration.displayName, ...(item.delegation ? { delegation: credentialDelegationLines(item.delegation) } : {}) };
  }

  private issueState(state: Omit<PendingState, 'expiresAt'>) {
    // 同一链接同一步只保留最近一次，重复点击不会堆积。
    for (const [id, item] of this.states) if (item.token === state.token && item.kind === state.kind) this.states.delete(id);
    const value = token();
    this.states.set(credentialHash(value), { ...state, expiresAt: this.deps.now() + 10 * 60_000 });
    return value;
  }
  /** 一次性取走：浏览器随机数、步骤都对上才算数，取走后重放无效。 */
  private takeState(kind: PendingState['kind'], state: unknown, nonce: unknown) {
    this.prune();
    if (typeof state !== 'string' || typeof nonce !== 'string') throw invalid();
    const id = credentialHash(state), found = this.states.get(id);
    if (!found || found.kind !== kind || found.nonceHash !== credentialHash(nonce)) throw invalid();
    this.states.delete(id);
    return { state: found, item: this.pending.get(credentialHash(found.token))! };
  }

  async origin(value: string): Promise<string> {
    const item = this.pending.get(credentialHash(value));
    if (!item) throw invalid();
    return new URL(await this.deps.identity.redirectUri(item.requester.appId)).origin;
  }

  async startLogin(value: string, nonce: string): Promise<string> {
    this.prune();
    const item = this.pending.get(credentialHash(value));
    if (!item) throw invalid();
    const appId = item.requester.appId;
    return this.deps.identity.authorize(appId, await this.deps.identity.redirectUri(appId), this.issueState({ kind: 'login', token: value, nonceHash: credentialHash(nonce) }));
  }

  /** 返回外部系统的授权地址；代写授权在本人已授权过外部系统时，登录核实后直接生效。 */
  async finishLogin(state: unknown, nonce: unknown, code: unknown): Promise<{ location: string } | { confirmed: string }> {
    if (typeof code !== 'string' || !code || code.length > 4096) throw invalid();
    const { state: login, item } = this.takeState('login', state, nonce);
    const { requester, entry } = item;
    const redirect = await this.deps.identity.redirectUri(requester.appId);
    const person = await this.deps.identity.exchange(requester.appId, redirect, code).catch(() => { throw invalid('飞书登录没有完成，请重新打开私信里的链接。'); });
    if (person.tenant !== requester.appId || person.subject !== requester.openId) throw invalid('当前登录的飞书账号不是发起请求的人，不能替对方授权。');
    const binding = await this.deps.binding(entry, item.bindingId, item.scope);
    const configDigest = credentialConfigDigest(entry.declaration, binding), grant = await this.deps.grants.get(item.grantId);
    if (item.delegation && grant?.status === 'active' && grant.configDigest === configDigest) {
      await this.confirmDelegation(item);
      return { confirmed: entry.declaration.displayName };
    }
    const redirectUri = redirect.slice(0, -credentialLoginCallbackPath.length) + providerCallbackPath;
    const next = this.issueState({ kind: 'provider', token: login.token, nonceHash: login.nonceHash, configDigest });
    const begun = await this.deps.call(entry, 'beginAuthorization', signal => entry.provider.beginAuthorization!({ binding, signal, requester, redirectUri, state: next }));
    let url: URL;
    try { url = new URL(begun.url); } catch { throw invalid('外部系统的授权地址无效，请联系管理员检查插件。'); }
    const loopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !loopback || url.username || url.password || url.searchParams.get('state') !== next) throw invalid('外部系统的授权地址无效，请联系管理员检查插件。');
    const stored = this.states.get(credentialHash(next));
    if (!stored) throw invalid();
    stored.pending = begun.pending;
    return { location: url.href };
  }

  /** 链接一次有效；取走之后才保存，撤销过或用过的链接不会再生效。 */
  private async confirmDelegation(item: PendingAuthorization) {
    if (!this.pending.delete(credentialHash(item.token))) throw invalid();
    await this.deps.delegations.confirm(item.delegation!, item.requester);
  }

  async finishProvider(params: Record<string, string>, nonce: unknown): Promise<{ displayName: string; delegated: boolean }> {
    const { state, ...rest } = params;
    const { state: saved, item } = this.takeState('provider', state, nonce);
    const { requester, entry } = item;
    const unchanged = async () => {
      const current = await this.deps.binding(entry, item.bindingId, item.scope);
      if (credentialConfigDigest(entry.declaration, current) !== saved.configDigest) throw invalid('管理员刚刚修改了这个外部系统的配置，授权没有保存。请回到原来的话题，让机器人重新执行一次。');
      return current;
    };
    const binding = await unchanged();
    const redirectUri = (await this.deps.identity.redirectUri(requester.appId)).slice(0, -credentialLoginCallbackPath.length) + providerCallbackPath;
    const done = await this.deps.call(entry, 'completeAuthorization', async signal => {
      const result = await entry.provider.completeAuthorization!({ binding, signal, requester, redirectUri, params: Object.freeze(rest), ...(saved.pending === undefined ? {} : { pending: saved.pending }) });
      if (result?.grant === undefined || result.grant === null || JSON.stringify(result.grant).length > 32_000 || result.account !== undefined && typeof result.account !== 'string') throw new Error();
      return result;
    });
    await unchanged();
    // 等待外部系统期间链接可能已被撤销或用掉。
    if (!this.pending.delete(credentialHash(item.token))) throw invalid();
    const account = done.account?.replace(/\s+/g, ' ').trim().slice(0, 100);
    const grant = await this.deps.grants.save({ provider: entry.id, displayName: entry.declaration.displayName, bindingId: item.bindingId, configDigest: saved.configDigest!, ...(account ? { account } : {}) }, requester, done.grant);
    await this.deps.delegations.endWith(grant, grant.version);
    if (item.delegation) await this.deps.delegations.confirm(item.delegation, requester);
    return { displayName: entry.declaration.displayName, delegated: Boolean(item.delegation) };
  }

  /** 撤销时一并作废还没走完的授权。 */
  cancel(provider: string, requester: CredentialRequester) {
    for (const [id, item] of this.pending) if (item.entry.id === provider && item.requester.appId === requester.appId && item.requester.openId === requester.openId) this.pending.delete(id);
  }
}
