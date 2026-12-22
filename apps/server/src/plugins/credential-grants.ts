import { createHash } from 'node:crypto';
import { LocalFilePluginSecretResolver, type LocalFileSecretProvider } from '@dutydeck/secret-provider';
import { RuntimeError, type ConfigRepository, type CredentialRequester, type JsonValue } from '@dutydeck/shared';

const prefix = 'plugin.credentials.grant.';
/** 一个人对一个提供方、一份插件绑定的授权。授权内容只在密钥目录，这里不含。 */
export interface CredentialGrantRecord {
  id: string; provider: string; displayName: string; bindingId: string; appId: string; openId: string;
  account?: string; status: 'active' | 'revoked'; createdAt: string; updatedAt: string;
}
export interface LoadedCredentialGrant { record: CredentialGrantRecord; grant: JsonValue; fingerprint: string }
const reference = (id: string) => `credential.${id}`;
const encode = (grant: JsonValue) => Buffer.from(JSON.stringify({ version: 1, grant }));

/** 编号由提供方、绑定和请求人共同决定，不同的人或不同绑定不可能读到同一份。 */
export const credentialGrantId = (provider: string, bindingId: string, requester: CredentialRequester) =>
  createHash('sha256').update(JSON.stringify([provider, bindingId, requester.appId, requester.openId])).digest('hex').slice(0, 40);

export class CredentialGrants {
  private readonly resolver?: LocalFilePluginSecretResolver;
  constructor(private readonly config: ConfigRepository, private readonly secrets?: LocalFileSecretProvider) {
    if (secrets) this.resolver = new LocalFilePluginSecretResolver(secrets);
  }
  private requireSecrets() {
    if (!this.secrets || !this.resolver) throw new RuntimeError('CREDENTIAL_STORE_UNAVAILABLE', '本实例没有可用的密钥目录，不能保存个人授权。', 503);
    return { secrets: this.secrets, resolver: this.resolver };
  }
  async get(id: string): Promise<CredentialGrantRecord | undefined> {
    const raw = await this.config.get(prefix + id);
    return raw ? JSON.parse(raw) as CredentialGrantRecord : undefined;
  }
  async active(): Promise<CredentialGrantRecord[]> {
    return (await this.config.list?.(prefix) ?? []).map(row => JSON.parse(row.value) as CredentialGrantRecord).filter(record => record.status === 'active');
  }
  async load(id: string): Promise<LoadedCredentialGrant | undefined> {
    const { resolver } = this.requireSecrets();
    const record = await this.get(id);
    if (record?.status !== 'active') return undefined;
    const text = resolver.read(reference(id));
    if (text === undefined) return undefined;
    return { record, grant: (JSON.parse(text) as { grant: JsonValue }).grant, fingerprint: createHash('sha256').update(text).digest('hex') };
  }
  async save(input: Pick<CredentialGrantRecord, 'provider' | 'displayName' | 'bindingId' | 'account'>, requester: CredentialRequester, grant: JsonValue): Promise<CredentialGrantRecord> {
    const { secrets } = this.requireSecrets();
    const id = credentialGrantId(input.provider, input.bindingId, requester);
    if (secrets.inspect(reference(id)).availability === 'missing') secrets.writeExclusive(reference(id), encode(grant));
    else secrets.replaceConditional(reference(id), encode(grant), secrets.fingerprint(reference(id)));
    const now = new Date().toISOString();
    const record: CredentialGrantRecord = { ...input, id, ...requester, status: 'active', createdAt: now, updatedAt: now };
    await this.config.set(prefix + id, JSON.stringify(record));
    return record;
  }
  /** 只替换读到的那一份；期间被撤销或重新授权过则不写。 */
  rotate(loaded: LoadedCredentialGrant, grant: JsonValue): boolean {
    try { this.requireSecrets().secrets.replaceConditional(reference(loaded.record.id), encode(grant), loaded.fingerprint); return true; }
    catch { return false; }
  }
  /** 先标记撤销再删除内容，中途退出也不会再被读到。返回删除前的内容，供通知外部系统。 */
  async revoke(id: string): Promise<LoadedCredentialGrant | undefined> {
    const loaded = await this.load(id).catch(() => undefined);
    const record = await this.get(id);
    if (!record) return undefined;
    if (record.status === 'active') await this.config.set(prefix + id, JSON.stringify({ ...record, status: 'revoked', updatedAt: new Date().toISOString() }));
    if (this.secrets && this.secrets.inspect(reference(id)).availability !== 'missing') this.secrets.removeConditional(reference(id));
    return loaded;
  }
}
