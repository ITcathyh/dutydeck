import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RuntimeError, type AddBotAdminInput, type BotAdmin, type BotAdminList, type RepositoryBundle, type RoleAssignment, type StoredLarkConfig } from '@dutydeck/shared';
import { readLarkConfig, readTransactionBot } from '../../bots/config.js';
import { ownerKey, principalId, type LiveOwner } from '../../bots/projection.js';
import { parseOrThrow } from '../../platform/route-validation.js';
import { hasPluginTaskCredentials } from '../../plugins/management-auth.js';
import { isLarkPermissionError } from '../agent-tools/history-permission.js';
import type { LarkCardService } from '../api/client.js';
import { isDefinitiveUserIdCode, isEmailEntry, larkErrorCode } from '../api/owner-identity.js';

/** 设为管理员不附带高危操作、终端写入和群工具发送；高危操作由安装管理员另外勾选。 */
const noGates = { terminalWrite: false, highRisk: false, groupToolsSend: false };
const principalKey = (id: string) => `lark.principal.${id}`;
const isActive = (role: RoleAssignment, now: string) => role.state === 'active' && (!role.expiresAt || role.expiresAt > now);

/** 机器人级 admin 角色（不限定群），含已撤销的记录。 */
const adminRoles = async (repos: RepositoryBundle, channelBotId: string) => (await repos.roleAssignments.listByScope(channelBotId)).filter(role => role.role === 'admin');
export const activeAdminRoles = async (repos: RepositoryBundle, channelBotId: string, now: Date) => {
  const at = now.toISOString();
  return (await adminRoles(repos, channelBotId)).filter(role => isActive(role, at));
};

interface BotAdminDependencies {
  repos: RepositoryBundle;
  client(config: StoredLarkConfig): Pick<LarkCardService, 'getContactUser' | 'batchGetIdByEmail'>;
  now(): Date;
  /** 名单变化后，让正在运行的会话马上按新身份判断。 */
  onChanged(): Promise<void>;
}

/** 机器人管理员名单。存的就是 `botAdmin` 判断用的角色记录，不另存一份。 */
export class BotAdmins {
  constructor(private readonly deps: BotAdminDependencies) {}

  private async scope(appId: string) {
    const config = await readLarkConfig(this.deps.repos.config, appId);
    if (!config) throw new RuntimeError('LARK_BOT_NOT_FOUND', '此机器人已被删除。', 404);
    const raw = await this.deps.repos.config.get(ownerKey(appId));
    return { config, owner: raw ? JSON.parse(raw) as LiveOwner : undefined };
  }
  private async managedScope(appId: string) {
    const { config, owner } = await this.scope(appId);
    if (!owner) throw new RuntimeError('LARK_GROUP_SYNC_REQUIRED', '这个机器人还没有接入群管理，请先同步群聊再设置管理员。', 409);
    return { config, owner };
  }

  async list(appId: string): Promise<BotAdminList> {
    const { config, owner } = await this.scope(appId);
    if (!owner) return { managed: false, admins: [] };
    const listed = new Map([...config.allowedUsers, ...config.highRiskAllowedUsers].map(user => [user.openId, user.name]));
    const admins = await Promise.all((await activeAdminRoles(this.deps.repos, owner.channelBotId, this.deps.now())).map(async (role): Promise<BotAdmin> => {
      const raw = await this.deps.repos.config.get(principalKey(role.principalId));
      const { openId, name } = raw ? JSON.parse(raw) as { openId?: string; name?: string } : {};
      const shown = [name, openId && listed.get(openId)].find(value => value && value !== openId);
      return { principalId: role.principalId, revision: role.revision, highRisk: role.actionGates.highRisk, ...(openId ? { openId } : {}), ...(shown ? { name: shown } : {}), ...(role.expiresAt ? { expiresAt: role.expiresAt } : {}) };
    }));
    return { managed: true, admins };
  }

  /** 已经是管理员时 added 为 false，只会补上高危授权；要收回高危授权，先移除再添加。 */
  async add(appId: string, { user, highRisk = false, expectedRevision }: AddBotAdminInput): Promise<BotAdminList & { added: boolean; admin: BotAdmin }> {
    const { config, owner } = await this.managedScope(appId);
    const person = await this.resolve(config, user);
    const id = principalId(appId, person.openId);
    let added = false, changed = false;
    // 另一个进程可能同时在改同一个人：按最新记录重新判断，不覆盖。
    for (let attempt = 0; ; attempt++) {
      const previous = (await adminRoles(this.deps.repos, owner.channelBotId)).find(role => role.principalId === id);
      const active = previous && isActive(previous, this.deps.now().toISOString()) ? previous : undefined;
      if (expectedRevision !== undefined && active?.revision !== expectedRevision) throw changedConcurrently();
      if (active && (!highRisk || active.actionGates.highRisk)) break;
      try {
        await this.deps.repos.groupPolicy.transact(tx => {
          const live = tx.config.get(ownerKey(appId));
          if (!readTransactionBot(tx.config.get('lark.bots'), appId, this.deps.repos.config.databasePath) || !live || (JSON.parse(live) as LiveOwner).channelBotId !== owner.channelBotId) {
            throw new RuntimeError('LARK_CONFIG_REVISION_CONFLICT', '保存期间机器人已被删除或更换，请刷新后重试。', 409);
          }
          tx.config.set(principalKey(id), JSON.stringify({ appId, openId: person.openId, name: person.name ?? person.openId }));
          if (previous) tx.roleAssignments.update(previous.id, { expectedRevision: previous.revision, state: 'active', ...(active ? { actionGates: { ...active.actionGates, highRisk } } : { actionGates: { ...noGates, highRisk }, expiresAt: null }) });
          else tx.roleAssignments.create({ id: `live_bot_admin_${id}`, channelBotId: owner.channelBotId, principalId: id, role: 'admin', operateScope: 'none', actionGates: { ...noGates, highRisk } });
        });
        added = !active; changed = true;
        break;
      } catch (error) {
        if (attempt >= 2 || !(error instanceof RuntimeError) || !error.code.startsWith('FOUNDATION_')) throw error;
      }
    }
    if (changed) await this.deps.onChanged();
    const list = await this.list(appId);
    const admin = list.admins.find(item => item.principalId === id);
    if (!admin) throw changedConcurrently();
    return { ...list, added, admin };
  }

  async remove(appId: string, principal: string, expectedRevision: number): Promise<BotAdminList> {
    const { owner } = await this.managedScope(appId);
    const role = (await activeAdminRoles(this.deps.repos, owner.channelBotId, this.deps.now())).find(item => item.principalId === principal);
    if (!role) throw new RuntimeError('LARK_BOT_ADMIN_NOT_FOUND', '这个人已经不在管理员名单里，请刷新。', 404);
    try { await this.deps.repos.roleAssignments.update(role.id, { expectedRevision, state: 'revoked' }); }
    catch (error) {
      if (error instanceof RuntimeError && error.code === 'FOUNDATION_REVISION_CONFLICT') throw changedConcurrently();
      throw error;
    }
    await this.deps.onChanged();
    return this.list(appId);
  }

  /** 只接受飞书确认存在的人。通讯录接口只返回真人，机器人的 open_id 查不到。 */
  private async resolve(config: StoredLarkConfig, input: string): Promise<{ openId: string; name?: string }> {
    const client = this.deps.client(config);
    if (isEmailEntry(input)) {
      const openId = await client.batchGetIdByEmail(input).catch(error => { throw lookupFailure(error); });
      if (!openId) throw new RuntimeError('LARK_USER_NOT_FOUND', '用这个邮箱找不到人。请确认邮箱写全，并且对方在机器人飞书应用的可用范围内。', 400);
      const name = await client.getContactUser(openId, 'open_id').then(user => user?.name, () => undefined);
      return { openId, name: name ?? input };
    }
    if (!/^ou_\S+$/.test(input)) throw new RuntimeError('INVALID_INPUT', '请填写 ou_ 开头的 open_id，或完整邮箱。', 400);
    const user = await client.getContactUser(input, 'open_id').catch(error => {
      if (isDefinitiveUserIdCode(larkErrorCode(error))) return undefined;
      throw lookupFailure(error);
    });
    if (user?.openId !== input) throw new RuntimeError('LARK_USER_NOT_FOUND', '在机器人的飞书应用里查不到这个人。open_id 只在所属应用里有效，从别的应用复制来的不能用；机器人也不能当管理员。', 400);
    return { openId: input, ...(user.name ? { name: user.name } : {}) };
  }
}

const changedConcurrently = () => new RuntimeError('LARK_BOT_ADMIN_CONFLICT', '管理员名单刚被别人改过，请刷新后重试。', 409);

/** 没能核对身份时不添加，并说明是权限、可见范围还是暂时失败。 */
function lookupFailure(error: unknown): RuntimeError {
  const code = larkErrorCode(error);
  if (code === 41050) return new RuntimeError('LARK_USER_NOT_VISIBLE', '这个人不在机器人飞书应用的通讯录可见范围内，无法核对身份。请在飞书开放平台调整可见范围后重试。', 400);
  if (code === 99991672 || code === 99991679 || isLarkPermissionError(error as Parameters<typeof isLarkPermissionError>[0])) {
    return new RuntimeError('LARK_CONTACT_PERMISSION_REQUIRED', '机器人的飞书应用没有读取通讯录的权限，无法核对身份。请在飞书开放平台开通通讯录权限并发布版本后重试。', 409);
  }
  return new RuntimeError('LARK_USER_LOOKUP_FAILED', '暂时没能从飞书核对这个人的身份，没有添加，请稍后重试。', 502);
}

const addSchema = z.object({ user: z.string().trim().min(1, '请填写 open_id 或邮箱。').max(320), highRisk: z.boolean().optional(), expectedRevision: z.number().int().positive().optional() }).strict();
const removeSchema = z.object({ expectedRevision: z.coerce.number().int().positive() });

/** 名单和修改都只给安装管理员；任务凭证和没接授权判断时一律拒绝。 */
export function registerBotAdminRoutes(app: FastifyInstance, admins: () => BotAdmins, authorize?: (request: FastifyRequest) => Promise<boolean> | boolean) {
  const owner = async (request: FastifyRequest) => {
    if (hasPluginTaskCredentials(request) || !await authorize?.(request)) throw new RuntimeError('LARK_BOT_ADMINS_OWNER_REQUIRED', '只有安装管理员能查看和修改机器人管理员。', 403);
  };
  app.get<{ Params: { appId: string } }>('/api/lark/bots/:appId/admins', async (request, reply) => {
    await owner(request);
    reply.header('Cache-Control', 'no-store');
    return admins().list(request.params.appId);
  });
  app.post<{ Params: { appId: string } }>('/api/lark/bots/:appId/admins', async request => {
    await owner(request);
    return admins().add(request.params.appId, parseOrThrow('INVALID_INPUT', addSchema, request.body));
  });
  app.delete<{ Params: { appId: string; principalId: string } }>('/api/lark/bots/:appId/admins/:principalId', async request => {
    await owner(request);
    return admins().remove(request.params.appId, request.params.principalId, parseOrThrow('INVALID_INPUT', removeSchema, request.query).expectedRevision);
  });
}
