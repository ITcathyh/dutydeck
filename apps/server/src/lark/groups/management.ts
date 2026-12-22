import { riskApprovalKey, riskContinuationText, riskOriginalSession, type RiskApproval } from '../coordinator/risk-approvals.js';
import { allowedHighRiskActor } from '../../policy/high-risk.js';
import { sha256Hex as hash } from '../../platform/hash.js';
import { access, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  type ApproverRole,
  type ManagedGroupBot, type ManagedGroup, RuntimeError, canonicalExecutionJson, parseLarkSourceId, createGroupBindingInputSchema, createRoleAssignmentInputSchema, evaluatePolicyAction, installationOwnerTaskActor,
  groupBindingSchema, remoteChatFactValidity, resolveGroupEffectiveConfig, serialByKey, updateRoleAssignmentInputSchema,
  type ChannelBotFoundation, type ChannelBotGroupPolicy, type GroupBinding, type PolicyAction,
  type GroupPolicyTransactionContext, type PolicyDecision, type PresentationSettings, type RepositoryBundle, type RemoteChatFact, type RemoteIdentityFact, type RoleAssignment, type SecretRefMetadata, type Session, type ToolRiskPolicy
} from '@dutydeck/shared';
import { botPolicyFields, ownerKey, principalId, refreshBotProjection, type LiveOwner } from '../../bots/projection.js';
import { defaultLarkTraceLimit, larkExecutionConfirmed, readLarkConfig, readLarkConfigs, readTransactionBot, type StoredLarkConfig } from '../../bots/config.js';
import { createLarkCardService, LarkServiceError, type LarkCardService, type LarkChat } from '../api/client.js';
import { isLarkPermissionError } from '../agent-tools/history-permission.js';
import type { LarkMessageEvent } from '../listener/listener.js';
import { larkSourceId } from '../session/resolver.js';
import { discoverAgentModels } from '../../models/agent-models.js';

export type { ManagedGroupBot, ManagedGroup } from '@dutydeck/shared';
interface RunContext { activeOpenId?: string; appId: string; chatId: string; bindingId: string; principalId: string; openId: string; sourceId: string; revision: number; agentId: string; cwd: string; model?: string; reasoningEffort?: string }
const runKey = (sessionId: string) => `lark.run-context.${sessionId}`;
const fingerprint = (config: StoredLarkConfig) => hash(`${config.brand ?? 'feishu'}\0${config.appId}\0${config.appSecret}`);
/** 群身份核验结果的有效期；过期后下次用到时重新核验。 */
const groupFactTtlMs = 60 * 60_000;
const groupSyncBatch = 200;
/** 读到的群信息；undefined 表示机器人已不在群里。 */
type ObservedChat = Pick<LarkChat, 'chatMode'> & { name?: string } | undefined;
/** 同时逐个核验的群数上限。再多就合并成一次全量列表，免得挤占应用的调用频率、让消息等到超时。 */
const singleChatChecks = 4;
const parse = <T>(value: string | undefined): T | undefined => value ? JSON.parse(value) as T : undefined;
const deny = (action: PolicyAction, reason: string): PolicyDecision => ({ allowed: false, action, code: 'LARK_GROUP_POLICY_DENIED', reason, source: 'explicit_deny' });
const buildRunContext = (session: Session, config: StoredLarkConfig, event: Pick<LarkMessageEvent, 'chatId' | 'chatType' | 'senderOpenId'>, scopeId: string): RunContext | undefined => {
  if (!config.managedGroup || !event.senderOpenId) return undefined;
  return {
    appId: config.appId, chatId: event.chatId, bindingId: config.managedGroup.bindingId, principalId: principalId(config.appId, event.senderOpenId), openId: event.senderOpenId,
    sourceId: larkSourceId(config, event.chatId, event.chatType, scopeId), revision: config.managedGroup.revision, agentId: session.agentId, cwd: session.cwd, model: session.model, reasoningEffort: session.reasoningEffort
  };
};
const patchSchema = groupBindingSchema.pick({ agentOverride: true, workspaceOverride: true, modelOverride: true, reasoningOverride: true, routingOverride: true, accessOverride: true, groupToolsOverride: true, presentationOverride: true, oncall: true, state: true }).partial();
export type GroupConfigPatch = z.infer<typeof patchSchema>;
/** Bot 级呈现默认；群级 presentationOverride 逐字段覆盖它。 */
const presentationDefaults = (config: StoredLarkConfig): PresentationSettings => ({
  structuredAskCards: config.structuredAskCards !== false,
  groupCardMention: config.groupCardMention === true,
  pushIntervalMs: config.pushIntervalMs,
  traceLimit: config.traceLimit ?? defaultLarkTraceLimit,
  hideTraceOnComplete: config.hideTraceOnComplete,
  completionReactionOnly: config.completionReactionOnly === true,
  silentProgress: config.silentProgress === true
});
const roleCreateSchema = z.object({ kind: z.literal('create'), principalId: z.string(), role: z.enum(['can_talk', 'can_operate']), operateScope: z.enum(['none', 'own_runs', 'group_runs']), actionGates: z.object({ terminalWrite: z.boolean(), highRisk: z.boolean(), groupToolsSend: z.boolean() }) }).strict();
const roleUpdateSchema = z.object({ kind: z.literal('update'), id: z.string(), expectedRevision: z.number().int().positive(), patch: z.object({ state: z.enum(['active', 'revoked']).optional(), operateScope: z.enum(['none', 'own_runs', 'group_runs']).optional(), actionGates: z.object({ terminalWrite: z.boolean(), highRisk: z.boolean(), groupToolsSend: z.boolean() }).optional() }).strict() }).strict();
const saveSchema = z.object({ expectedRevision: z.number().int().nonnegative(), patch: patchSchema, roleChanges: z.array(z.discriminatedUnion('kind', [roleCreateSchema, roleUpdateSchema])).max(200).optional() }).strict();

export class LarkGroupManager {
  private readonly synchronizing = new Map<string, Promise<void>>();
  private readonly refreshingChats = new Map<string, Promise<void>>();
  private readonly committing = new Map<string, Promise<unknown>>();
  /** 每个机器人上次成功的全量同步从何时开始，后台补全量时据此限频。 */
  private readonly syncedAt = new Map<string, number>();
  /**
   * 单群核验和全量列表的读取会重叠，谁更新无法从时间判断，靠下面两项发现：
   * 全量列表读取期间单独核验过的群及结论；全量列表落库的次数，单群核验前后不一致就说明期间落过库。
   */
  private readonly checkedWhileListing = new Map<string, Map<string, ObservedChat>>();
  private readonly listings = new Map<string, number>();
  private readonly preparingParticipation = new Map<string, Promise<void>>();
  constructor(readonly repos: RepositoryBundle, private readonly options: {
    client?: (config: StoredLarkConfig) => LarkCardService;
    now?: () => Date;
    onPolicyChanged?: () => Promise<void>;
    env?: NodeJS.ProcessEnv;
    fetcher?: typeof globalThis.fetch;
    onBackgroundSyncError?: (error: unknown, appId: string) => void;
  } = {}) {}

  private now() { return this.options.now?.() ?? new Date(); }
  private client(config: StoredLarkConfig) { return this.options.client?.(config) ?? createLarkCardService(this.options.env ?? process.env, this.options.fetcher ?? globalThis.fetch, config); }
  private async config(appId: string) {
    const config = await readLarkConfig(this.repos.config, appId);
    if (!config) throw new RuntimeError('LARK_BOT_NOT_FOUND', '此机器人已被删除。', 404);
    return config;
  }
  async isLiveManagedBot(channelBotId: string) {
    const bot = await this.repos.channelBots.get(channelBotId);
    if (!bot?.externalAppId || (await this.owner(bot.externalAppId))?.channelBotId !== channelBotId) return false;
    // Deleting or renaming a live configuration leaves its historical owner record behind.
    const configs = parse<Array<{ appId?: string }>>(await this.repos.config.get('lark.bots'));
    return configs?.some(config => typeof config?.appId === 'string' && config.appId.trim() === bot.externalAppId) ?? false;
  }
  async owner(appId: string) { return parse<LiveOwner>(await this.repos.config.get(ownerKey(appId))); }

  // 未在 Web 配置（绑定）的群默认不可被读取上下文。
  /** Read-only context policy; live membership and message access are checked by the reader. */
  async contextReadAllowed(appId: string, chatId: string): Promise<boolean> {
    const config = await readLarkConfig(this.repos.config, appId);
    if (!config?.listening || !config.groupToolsEnabled || !larkExecutionConfirmed(config)) return false;
    const owner = await this.owner(appId);
    if (!owner) return false;
    const bot = await this.repos.channelBots.get(owner.channelBotId);
    if (bot?.state === 'disabled') return false;
    const binding = await this.repos.groupBindings.getByNaturalKey(owner.channelBotId, chatId);
    if (!binding) return false;
    if (binding.state !== 'staged' || !owner.activeGroups.includes(binding.id)) return false;
    const effective = resolveGroupEffectiveConfig(this.policy(config, owner.channelBotId), binding);
    return effective.access.mode !== 'disabled' && effective.groupTools.read.allowed;
  }

  /** A Bot-wide participation default authorizes inherited setup in verified joined groups. */
  async ensureParticipationGroup(appId: string, chatId: string): Promise<void> {
    const key = JSON.stringify([appId, chatId]);
    const existing = this.preparingParticipation.get(key);
    if (existing) return existing;
    const pending = this.prepareParticipationGroup(appId, chatId);
    this.preparingParticipation.set(key, pending);
    try { await pending; } finally { if (this.preparingParticipation.get(key) === pending) this.preparingParticipation.delete(key); }
  }
  private async prepareParticipationGroup(appId: string, chatId: string) {
    const config = await this.config(appId);
    if (!config.listening || !config.defaultGroupParticipation || config.defaultGroupParticipation === 'off' || !larkExecutionConfirmed(config)) return;
    const settings = await this.repos.collaboration.getSettings({ appId, chatId });
    if (!settings.inheritParticipation && settings.participation === 'off') return;
    let owner = await this.owner(appId);
    // Existing bindings, including disabled or unapproved ones, remain under group control.
    if (owner && await this.repos.groupBindings.getByNaturalKey(owner.channelBotId, chatId)) return;
    const detail = owner && await this.detail(config, owner, chatId);
    if (!detail || detail.validity !== 'valid' || detail.membership !== 'member') {
      await this.refreshChat(appId, chatId);
      owner = await this.owner(appId);
    }
    if (!owner || await this.repos.groupBindings.getByNaturalKey(owner.channelBotId, chatId)) return;
    await this.save(appId, chatId, { expectedRevision: 0, patch: {} }, true);
  }

  private async ensureOwner(config: StoredLarkConfig) {
    const id = hash(config.appId).slice(0, 24);
    let owner!: LiveOwner;
    await this.repos.config.compareAndSetBatch!([], [], tx => {
      const saved = readTransactionBot(tx.config.get('lark.bots'), config.appId, this.repos.config.databasePath);
      if (!saved || (saved.revision ?? 1) !== (config.revision ?? 1)) throw new RuntimeError('LARK_CONFIG_REVISION_CONFLICT', '保存期间 Bot 默认设置已变化，请比较后重试。', 409);
      const mapped = parse<LiveOwner>(tx.config.get(ownerKey(config.appId)));
      if (!mapped && tx.channelBots.getByAppId(config.appId)) throw new RuntimeError('LARK_IMPORTED_BOT_CONFLICT', '此 App 已有迁移草稿，请先处理草稿冲突；同步不会激活导入配置。', 409);
      owner = mapped ?? { channelBotId: `live_lark_${id}`, credentialRefId: `live_lark_secret_${id}`, fingerprint: fingerprint(config), activeGroups: [] };
      if (!mapped) tx.config.set(ownerKey(config.appId), JSON.stringify(owner));
      if (!tx.secretRefs.get(owner.credentialRefId)) tx.secretRefs.create({ id: owner.credentialRefId, kind: 'lark_app_secret', provider: 'live_lark_config', referenceKey: config.appId, status: 'configured' });
      if (!tx.channelBots.get(owner.channelBotId)) tx.channelBots.create({ id: owner.channelBotId, channel: 'lark', externalAppId: config.appId, displayName: config.name ?? config.appId, brand: config.brand ?? 'feishu', credentialRef: owner.credentialRefId, state: 'staged' });
      refreshBotProjection(tx, config);
    });
    return owner;
  }

  private policy(config: StoredLarkConfig, channelBotId: string): ChannelBotGroupPolicy {
    const now = this.now().toISOString();
    return {
      id: `live_policy_${channelBotId}`, schemaVersion: 1, revision: config.revision ?? 1, channelBotId,
      ...botPolicyFields(config),
      createdAt: now, updatedAt: now
    };
  }

  private async detail(config: StoredLarkConfig, owner: LiveOwner, chatId: string, botState?: {
    identity: RemoteIdentityFact | undefined; roles: RoleAssignment[]; bot: ChannelBotFoundation | undefined;
    binding: GroupBinding | undefined; fact: RemoteChatFact | undefined;
  }): Promise<ManagedGroupBot> {
    const [binding, fact, identity, roles, bot] = await Promise.all([
      botState ? botState.binding : this.repos.groupBindings.getByNaturalKey(owner.channelBotId, chatId),
      botState ? botState.fact : this.repos.remoteChatFacts.getByNaturalKey(owner.channelBotId, chatId),
      botState ? botState.identity : this.repos.remoteIdentityFacts.getByChannelBot(owner.channelBotId),
      botState ? botState.roles : this.repos.roleAssignments.listByChannelBot(owner.channelBotId),
      botState ? botState.bot : this.repos.channelBots.get(owner.channelBotId)
    ]);
    const validity = owner.fingerprint !== fingerprint(config) ? 'credential_mismatch' : fact ? remoteChatFactValidity(fact, identity, this.now()) : 'unknown';
    const effective = binding ? resolveGroupEffectiveConfig(this.policy(config, owner.channelBotId), binding, presentationDefaults(config)) : undefined;
    if (effective && binding?.routingOverride.groupReplyMode.mode === 'inherit' && !config.groupReplyMode) effective.routing.groupReplyMode = { value: undefined, source: 'unconfigured' };
    const enabled = Boolean(binding && binding.state === 'staged' && owner.activeGroups.includes(binding.id) && bot?.state !== 'disabled');
    const applied = enabled && validity === 'valid' && fact?.membershipState === 'member' && larkExecutionConfirmed(config);
    return { appId: config.appId, channelBotId: owner.channelBotId, binding, effective,
      roles: roles.filter(role => role.groupBindingId === binding?.id), membership: fact?.membershipState ?? 'unknown', validity, checkedAt: fact?.observedAt, applied,
      ...(!applied && binding ? { error: validity !== 'valid' ? '群身份或凭据校验已失效，请重新同步群聊。' : '群配置已停用或 Bot 尚未确认运行权限。' } : {}) };
  }

  async explain(appId: string, chatId: string) {
    const config = await readLarkConfig(this.repos.config, appId, { readOnly: true });
    const owner = config ? await this.owner(appId) : undefined;
    return config && owner ? this.detail(config, owner, chatId) : undefined;
  }

  async groups(): Promise<{ groups: ManagedGroup[] }> {
    const groups = new Map<string, ManagedGroup>();
    for (const config of await readLarkConfigs(this.repos.config)) {
      const owner = await this.owner(config.appId);
      if (!owner) continue;
      const identity = await this.repos.remoteIdentityFacts.getByChannelBot(owner.channelBotId);
      const facts = new Map((await this.repos.remoteChatFacts.listByChannelBot(owner.channelBotId)).map(fact => [fact.externalChatId, fact]));
      const bindings = new Map((await this.repos.groupBindings.listByChannelBot(owner.channelBotId)).map(binding => [binding.externalChatId, binding]));
      const [roles, bot] = await Promise.all([this.repos.roleAssignments.listByChannelBot(owner.channelBotId), this.repos.channelBots.get(owner.channelBotId)]);
      for (const chatId of new Set([...facts.keys(), ...bindings.keys()])) {
        const fact = facts.get(chatId);
        const key = `${config.brand ?? 'feishu'}:${identity?.tenantRef ?? config.appId}:${chatId}`;
        const group = groups.get(key) ?? { key, chatId, name: fact?.displayName ?? chatId, bots: [] };
        group.bots.push(await this.detail(config, owner, chatId, { identity, roles, bot, fact, binding: bindings.get(chatId) }));
        groups.set(key, group);
      }
    }
    return { groups: [...groups.values()].sort((a, b) => a.name.localeCompare(b.name)) };
  }

  /** 全量核对这个机器人所在的群，返回最新列表。群多时要翻几十页，只给需要完整列表的调用方用。 */
  async sync(appId: string) {
    await this.syncFacts(appId);
    return this.groups();
  }
  private async syncFacts(appId: string) {
    const existing = this.synchronizing.get(appId);
    if (existing) return existing;
    const checked = new Map<string, ObservedChat>();
    this.checkedWhileListing.set(appId, checked);
    const pending = this.syncOnce(appId, checked);
    this.synchronizing.set(appId, pending);
    try { await pending; } finally { this.synchronizing.delete(appId); this.checkedWhileListing.delete(appId); }
  }

  private async readIdentity(client: LarkCardService, appId: string) {
    const [botInfo, application] = await Promise.all([client.getBotInfo(), client.checkApplicationIdentity(appId)]);
    if (!application.verified || !botInfo.openId) throw new RuntimeError('LARK_IDENTITY_UNVERIFIED', '无法确认此 Bot 的应用身份，请检查凭据和应用权限。', 409);
    if (application.reportedAppId && application.reportedAppId !== appId) throw new RuntimeError('LARK_APP_ID_MISMATCH', '凭据对应的应用与当前 Bot 不一致。', 409);
    return { botOpenId: botInfo.openId, tenantKey: application.tenantKey };
  }

  /**
   * 远端读取期间凭据没变才落库；凭据已轮换过的，先更新密钥引用的版本。同一个机器人依次执行，归属轮到时再读：
   * 几个群同时核验时，只有第一个更新版本，后面的沿用，不会互相冲突或作废。
   */
  private commitFacts(config: StoredLarkConfig, write: (tx: GroupPolicyTransactionContext, secret: SecretRefMetadata) => void) {
    return serialByKey(this.committing, config.appId, async () => {
      if (fingerprint(await this.config(config.appId)) !== fingerprint(config)) throw new RuntimeError('LARK_CREDENTIAL_CHANGED', '同步期间凭据已变更，请重试。', 409);
      const owner = (await this.owner(config.appId))!;
      const stored = (await this.repos.secretRefs.get(owner.credentialRefId))!;
      const secret = owner.fingerprint === fingerprint(config) ? stored : await this.repos.secretRefs.update(stored.id, { expectedRevision: stored.revision, status: 'configured' });
      await this.repos.groupPolicy.transact(tx => {
        const live = readTransactionBot(tx.config.get('lark.bots'), config.appId, this.repos.config.databasePath);
        if (!live || fingerprint(live) !== fingerprint(config)) throw new RuntimeError('LARK_CREDENTIAL_CHANGED', '同步期间凭据已变更，请重试。', 409);
        write(tx, secret);
      });
    });
  }

  private saveIdentity(tx: GroupPolicyTransactionContext, config: StoredLarkConfig, owner: LiveOwner, secret: SecretRefMetadata, remote: { botOpenId: string; tenantKey?: string }, now: Date) {
    const { appId } = config;
    const live = parse<LiveOwner>(tx.config.get(ownerKey(appId)))!;
    live.fingerprint = fingerprint(config);
    tx.config.set(ownerKey(appId), JSON.stringify(live));
    const before = tx.remoteIdentityFacts.getByChannelBot(owner.channelBotId);
    return tx.remoteIdentityFacts.upsert({ id: before?.id ?? `live_identity_${hash(appId)}`, expectedRevision: before?.revision ?? 0, channelBotId: owner.channelBotId,
      credentialRefId: secret.id, credentialRevision: secret.revision, credentialFingerprint: fingerprint(config), appFingerprint: hash(appId),
      botIdentityRef: `remote_bot_${hash(remote.botOpenId)}`, ...(remote.tenantKey ? { tenantRef: `remote_tenant_${hash(remote.tenantKey)}` } : {}), appIdMatch: true,
      checkedAt: now.toISOString(), expiresAt: new Date(now.getTime() + groupFactTtlMs).toISOString() });
  }

  /** 已不在群里时只更新已有记录，从没见过的群不建记录。 */
  private saveChat(tx: GroupPolicyTransactionContext, appId: string, identity: RemoteIdentityFact, chatId: string, chat: ObservedChat, now: Date) {
    const before = tx.remoteChatFacts.getByNaturalKey(identity.channelBotId, chatId);
    if (!chat && before?.membershipState !== 'member') return;
    const at = now.toISOString();
    const fact = tx.remoteChatFacts.upsert({ id: before?.id ?? `live_chat_${hash(`${appId}\0${chatId}`)}`, expectedRevision: before?.revision ?? 0, channelBotId: identity.channelBotId, externalChatId: chatId,
      membershipState: chat ? 'member' : 'not_member', chatType: chat ? chat.chatMode === 'topic' ? 'topic_group' : 'group' : before!.chatType,
      ...(!chat && before?.displayName ? { displayName: before.displayName } : {}), observedAt: at, ...(chat ? { lastSuccessAt: at } : before?.lastSuccessAt ? { lastSuccessAt: before.lastSuccessAt } : {}),
      credentialRefId: identity.credentialRefId, credentialRevision: identity.credentialRevision, credentialFingerprint: identity.credentialFingerprint,
      identityFactId: identity.id, identityRevision: identity.revision, expiresAt: identity.expiresAt });
    // 群名没变就不改：update 每次都写一条带完整旧实体的版本记录。观测与过期时间由上面的 upsert 刷新，它不记版本。
    if (chat?.name && fact.displayName !== chat.name) tx.remoteChatFacts.update(fact.id, { expectedRevision: fact.revision, displayName: chat.name });
  }

  /**
   * 运行时只核验正在用的这一个群：机器人是否还在群里、群是否正常。机器人可能在几千个群里，
   * 为一个群翻完整个群列表要十几秒，期间消息和重启后的建连都得等。完整列表随后在后台补。
   */
  private async refreshChat(appId: string, chatId: string) {
    const key = JSON.stringify([appId, chatId]);
    const existing = this.refreshingChats.get(key);
    if (existing) return existing;
    const checking = [...this.refreshingChats.keys()].filter(other => (JSON.parse(other) as string[])[0] === appId).length;
    if (checking >= singleChatChecks) return this.syncFacts(appId);
    const pending = this.refreshChatOnce(appId, chatId).catch((error: unknown) => {
      // 应用没有单群查询的权限时，退回全量列表核验；其他失败照常抛出，不放行。
      if (error instanceof LarkServiceError && (isLarkPermissionError(error) || error.details?.upstreamHttpStatus === 403)) return this.syncFacts(appId);
      throw error;
    });
    this.refreshingChats.set(key, pending);
    try { await pending; } finally { if (this.refreshingChats.get(key) === pending) this.refreshingChats.delete(key); }
  }
  private async refreshChatOnce(appId: string, chatId: string): Promise<void> {
    const config = await this.config(appId);
    const owner = await this.ensureOwner(config);
    const client = this.client(config);
    const usable = (identity: RemoteIdentityFact | undefined) => identity?.appIdMatch && !identity.errorCode && identity.credentialFingerprint === fingerprint(config)
      && Date.parse(identity.expiresAt) > this.now().getTime() ? identity : undefined;
    // 身份一刷新，其他群的记录就全部作废；还有效时沿用，只重新核验这个群。
    const known = usable(await this.repos.remoteIdentityFacts.getByChannelBot(owner.channelBotId));
    const readChat = async () => {
      const [member, info] = await Promise.all([client.checkBotInChat(chatId), client.getChatPreflightInfo(chatId).catch((error: unknown) => ({ error }))]);
      if (!member) return undefined;
      if ('error' in info) throw info.error;
      // 和群列表的范围一致：私聊、已解散的都不算群。
      return info.chatMode !== 'p2p' && (!info.chatStatus || info.chatStatus === 'normal') ? info : undefined;
    };
    const listings = this.listings.get(appId);
    let overlapped = false;
    const [remote, chat] = await Promise.all([known ? undefined : this.readIdentity(client, appId), readChat()]);
    await this.commitFacts(config, (tx, secret) => {
      overlapped = this.listings.get(appId) !== listings;
      if (overlapped) return;
      const now = this.now();
      // 读远端期间其他群的核验可能已换过身份：以库里此刻的为准，不重复刷新。
      let identity = usable(tx.remoteIdentityFacts.getByChannelBot(owner.channelBotId));
      if (!identity && remote) {
        identity = this.saveIdentity(tx, config, owner, secret, remote, now);
        // 换了身份（例如凭据轮换），其他群的记录随之作废，不等满一小时就补一次全量。
        this.syncedAt.delete(appId);
      }
      if (!identity) throw new RuntimeError('LARK_IDENTITY_UNVERIFIED', '群身份在核验期间过期，请重试。', 409);
      this.checkedWhileListing.get(appId)?.set(chatId, chat);
      this.saveChat(tx, appId, identity, chatId, chat, now);
    });
    if (overlapped) return this.refreshChatOnce(appId, chatId);
    this.syncInBackground(appId, chatId, chat);
  }
  private syncInBackground(appId: string, chatId: string, chat: ObservedChat) {
    if (this.now().getTime() - (this.syncedAt.get(appId) ?? -Infinity) < groupFactTtlMs) return;
    const sync = () => {
      const pending = this.syncFacts(appId);
      // 刚核验完的这个群也要参与比对：列表不一定带群状态，不能把已解散的群又认成正常。
      this.checkedWhileListing.get(appId)?.set(chatId, chat);
      return pending;
    };
    // 读列表期间换了凭据，那份列表作废，用新凭据再读一次。
    void sync().catch((error: unknown) => { if (error instanceof RuntimeError && error.code === 'LARK_CREDENTIAL_CHANGED') return sync(); throw error; })
      .catch((error: unknown) => this.options.onBackgroundSyncError?.(error, appId));
  }

  private async syncOnce(appId: string, checked: ReadonlyMap<string, ObservedChat>) {
    const startedAt = this.now().getTime();
    const config = await this.config(appId);
    const owner = await this.ensureOwner(config);
    const client = this.client(config);
    const remote = await this.readIdentity(client, appId);
    const chats = new Map<string, LarkChat>();
    let pageToken: string | undefined;
    const seen = new Set<string>();
    do {
      if (seen.size >= 100) throw new RuntimeError('LARK_PAGINATION_LIMIT', '群列表分页过多，无法安全完成群同步。', 502);
      const page = await client.listChats(pageToken, 'ByCreateTimeAsc');
      for (const chat of page.items) chats.set(chat.chatId, chat);
      if (!page.hasMore) break;
      if (!page.pageToken || seen.has(page.pageToken)) throw new RuntimeError('LARK_PAGINATION_INCOMPLETE', '群列表分页不完整，请重新同步。', 502);
      pageToken = page.pageToken; seen.add(pageToken);
    } while (true);
    const now = this.now();
    // 退群比对要看全部在群的事实：按条数截断会漏掉超出部分的退群。
    const left = (await this.repos.remoteChatFacts.listMembersByChannelBot(owner.channelBotId)).map(fact => fact.externalChatId).filter(chatId => !chats.has(chatId));
    const pending = [...new Set([...chats.keys(), ...left])];
    // 换身份会作废所有群记录。已绑定的群正在被使用，全部和身份放进同一个事务；其余的分批写，批间让出事件循环，几千个群不会让所有会话一起卡住。
    const bound = new Set((await this.repos.groupBindings.listByChannelBot(owner.channelBotId)).map(binding => binding.externalChatId));
    const rest = pending.filter(chatId => !bound.has(chatId));
    const batches = [pending.filter(chatId => bound.has(chatId))];
    for (let start = 0; start < rest.length; start += groupSyncBatch) batches.push(rest.slice(start, start + groupSyncBatch));
    let identity: RemoteIdentityFact | undefined;
    for (const [index, batch] of batches.entries()) {
      if (index) await new Promise<void>(resolve => setImmediate(resolve));
      await this.commitFacts(config, (tx, secret) => {
        if (!identity) {
          identity = this.saveIdentity(tx, config, owner, secret, remote, now);
          this.listings.set(appId, (this.listings.get(appId) ?? 0) + 1);
        }
        for (const chatId of batch) {
          const listed = chats.get(chatId);
          const chat = checked.has(chatId) ? checked.get(chatId) : listed;
          if (Boolean(chat) === Boolean(listed)) { this.saveChat(tx, appId, identity, chatId, chat, now); continue; }
          // 和期间单独核验的结论相反：两边都不采信，作废已有记录，下次用到时重新核验。
          const fact = tx.remoteChatFacts.getByNaturalKey(owner.channelBotId, chatId);
          if (fact && !fact.invalidatedAt) tx.remoteChatFacts.invalidate(fact.id, { expectedRevision: fact.revision, invalidatedAt: now.toISOString(), errorCode: 'REMOTE_CHAT_DISPUTED' });
        }
      });
    }
    this.syncedAt.set(appId, startedAt);
  }

  async members(appId: string, chatId: string, pageToken?: string) {
    const config = await this.config(appId);
    const owner = await this.owner(appId);
    if (!owner) throw new RuntimeError('LARK_GROUP_SYNC_REQUIRED', '请先同步此 Bot 的群聊。', 409);
    const page = await this.client(config).listChatMembers({ chatId, memberTypes: ['user'], pageSize: 100, pageToken });
    const members = page.items.filter(item => item.memberType === 'user').map(item => ({ openId: item.openId ?? item.memberId, name: item.name }));
    const result = [];
    for (const member of members) {
      if (!member.openId.startsWith('ou_')) continue;
      const id = principalId(appId, member.openId);
      await this.repos.config.set(`lark.principal.${id}`, JSON.stringify({ appId, ...member }));
      result.push({ ...member, principalId: id });
    }
    return { members: result, hasMore: page.hasMore, ...(page.pageToken ? { pageToken: page.pageToken } : {}) };
  }

  async save(appId: string, chatId: string, body: unknown, requireParticipationDefault = false) {
    const parsed = saveSchema.safeParse(body);
    if (!parsed.success) throw new RuntimeError('INVALID_GROUP_CONFIG', `群配置字段或版本无效：${parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`, 400);
    const input = parsed.data;
    const config = await this.config(appId);
    if (requireParticipationDefault && (!config.listening || !config.defaultGroupParticipation || config.defaultGroupParticipation === 'off')) {
      throw new RuntimeError('LARK_PARTICIPATION_DEFAULT_DISABLED', '机器人默认群参与已关闭。', 409);
    }
    const owner = await this.owner(appId);
    if (!owner) throw new RuntimeError('LARK_GROUP_SYNC_REQUIRED', '请先同步此 Bot 的群聊。', 409);
    const detail = await this.detail(config, owner, chatId);
    const disabling = input.patch.accessOverride?.mode === 'disabled' || ['disabled', 'archived', 'needs_review'].includes(input.patch.state ?? '');
    // 「群身份已失效时仍允许撤销角色」的唯一逃生口：patch 必须逐字段等于现状。
    // 这里用确定性序列化而不是 JSON.stringify——后者把键序算进比较，
    // 任何一次字段重排都会让已迁移的绑定再也走不进这个分支，
    // 「群失效时撤销某人角色」会在最需要它的时候报 409。
    const revokingOnly = Boolean(detail.binding && input.roleChanges?.length && input.roleChanges.every(change => change.kind === 'update' && change.patch.state === 'revoked')
      && Object.entries(input.patch).every(([key, value]) => canonicalExecutionJson(value) === canonicalExecutionJson(detail.binding![key as keyof GroupBinding])));
    const reducingAccess = disabling || revokingOnly;
    if (!reducingAccess && (detail.validity !== 'valid' || detail.membership !== 'member')) throw new RuntimeError('LARK_GROUP_VERIFY_REQUIRED', '请先同步并确认 Bot 在此群中。', 409);
    if (!reducingAccess && !larkExecutionConfirmed(config)) throw new RuntimeError('LARK_FULL_TRUST_CONFIRMATION_REQUIRED', '请先在 Bot 接入设置中确认无人值守运行权限。', 409);
    const { state: _state, ...newOverrides } = input.patch;
    const projected = detail.binding ? { ...detail.binding, ...input.patch } : createGroupBindingInputSchema.parse({ id: `live_binding_${hash(`${appId}\0${chatId}`)}`, channelBotId: owner.channelBotId, externalChatId: chatId, ...newOverrides });
    const effective = resolveGroupEffectiveConfig(this.policy(config, owner.channelBotId), projected as GroupBinding, presentationDefaults(config));
    const executionChanged = !detail.binding || (['agentOverride', 'workspaceOverride', 'modelOverride', 'reasoningOverride'] as const).some(key => input.patch[key] !== undefined && JSON.stringify(input.patch[key]) !== JSON.stringify(detail.binding![key]));
    if (!disabling && executionChanged) {
      const agent = effective.agent.value ? await this.repos.agents.get(effective.agent.value) : undefined;
      if (!agent) throw new RuntimeError('LARK_AGENT_CONFIG_REQUIRED', '请选择可用的 Agent。', 400);
      const cwd = effective.workspace.value ?? agent.cwd;
      if (!cwd || !isAbsolute(cwd) || !(await stat(cwd).catch(() => undefined))?.isDirectory()) throw new RuntimeError('LARK_WORKSPACE_INVALID', '工作目录不存在，请选择服务器上的有效目录。', 400);
      await access(cwd, constants.R_OK | constants.X_OK);
      if (agent.protocol === 'acp' && (effective.model.value || effective.reasoningEffort.value)) {
        const available = await discoverAgentModels(agent, effective.model.value);
        if (available.models.length && effective.model.value && !available.models.some(model => model.id === effective.model.value)) throw new RuntimeError('LARK_MODEL_UNAVAILABLE', '所选 Agent 不支持此模型，请重新选择或使用 Agent 默认模型。', 400);
        if (available.reasoningEfforts.length && effective.reasoningEffort.value && !available.reasoningEfforts.some(effort => effort.id === effective.reasoningEffort.value)) throw new RuntimeError('LARK_REASONING_UNAVAILABLE', '此模型不支持所选推理强度，请重新选择。', 400);
      }
    }
    if (detail.binding && detail.binding.revision !== input.expectedRevision || !detail.binding && input.expectedRevision !== 0) throw new RuntimeError('LARK_GROUP_REVISION_CONFLICT', '此群配置已被修改，请比较最新配置后再保存。', 409);
    for (const id of input.patch.accessOverride?.mode === 'allowlist' ? input.patch.accessOverride.principalIds : []) {
      const member = parse<{ appId: string }>(await this.repos.config.get(`lark.principal.${id}`));
      if (member?.appId !== appId) throw new RuntimeError('LARK_PRINCIPAL_SCOPE_MISMATCH', '成员身份不属于当前 Bot，请重新选择。', 400);
    }
    for (const change of input.roleChanges ?? []) {
      if (change.kind === 'create') {
        const member = parse<{ appId: string }>(await this.repos.config.get(`lark.principal.${change.principalId}`));
        if (member?.appId !== appId) throw new RuntimeError('LARK_PRINCIPAL_SCOPE_MISMATCH', '成员身份不属于当前 Bot，请重新选择。', 400);
      }
    }
    await this.repos.groupPolicy.transact(tx => {
      const liveConfig = readTransactionBot(tx.config.get('lark.bots'), appId, this.repos.config.databasePath);
      if (!liveConfig || (liveConfig.revision ?? 1) !== (config.revision ?? 1)) throw new RuntimeError('LARK_CONFIG_REVISION_CONFLICT', '保存期间 Bot 默认设置已变化，请比较后重试。', 409);
      const live = parse<LiveOwner>(tx.config.get(ownerKey(appId)));
      if (!live || !reducingAccess && live.fingerprint !== fingerprint(config)) throw new RuntimeError('LARK_CREDENTIAL_CHANGED', '凭据已变化，请重新同步。', 409);
      let binding = tx.groupBindings.getByNaturalKey(owner.channelBotId, chatId);
      if ((binding?.revision ?? 0) !== input.expectedRevision) throw new RuntimeError('LARK_GROUP_REVISION_CONFLICT', '此群配置已被其他人修改。', 409);
      if (binding) binding = tx.groupBindings.update(binding.id, { expectedRevision: input.expectedRevision, ...(Object.keys(input.patch).length ? input.patch : { oncall: binding.oncall }) });
      else {
        binding = tx.groupBindings.create(createGroupBindingInputSchema.parse(projected));
        if (input.patch.state) binding = tx.groupBindings.update(binding.id, { expectedRevision: binding.revision, state: input.patch.state });
      }
      for (const change of input.roleChanges ?? []) {
        if (change.kind === 'create') {
          const id = `live_role_${hash(`${binding.id}\0${change.principalId}\0${change.role}`)}`;
          const previous = tx.roleAssignments.get(id);
          if (previous?.state === 'revoked') tx.roleAssignments.update(id, { expectedRevision: previous.revision, state: 'active', operateScope: change.operateScope, actionGates: change.actionGates });
          else tx.roleAssignments.create(createRoleAssignmentInputSchema.parse({ id, channelBotId: owner.channelBotId, groupBindingId: binding.id,
            principalId: change.principalId, role: change.role, operateScope: change.operateScope, actionGates: change.actionGates }));
        } else {
          const role = tx.roleAssignments.get(change.id);
          if (!role || role.channelBotId !== owner.channelBotId || role.groupBindingId !== binding.id || role.role === 'admin') throw new RuntimeError('LARK_ROLE_SCOPE_MISMATCH', '不能通过此群修改其他作用域的授权。', 400);
          tx.roleAssignments.update(change.id, updateRoleAssignmentInputSchema.parse({ ...change.patch, expectedRevision: change.expectedRevision }));
        }
      }
      live.activeGroups = [...new Set([...live.activeGroups, binding.id])];
      tx.config.set(ownerKey(appId), JSON.stringify(live));
    });
    await this.options.onPolicyChanged?.();
    return this.detail(await this.config(appId), (await this.owner(appId))!, chatId);
  }

  /**
   * 本群当前的授权口径与绑定版本号，供聊天内 /grant、/revoke 做「读—改—写」。
   * 群还没同步或还没绑定时返回 undefined：此时聊天里没有可改的授权，命令必须如实拒绝，
   * 而不是替用户新建一份群配置。
   */
  async groupAccess(appId: string, chatId: string) {
    const config = await readLarkConfig(this.repos.config, appId);
    const owner = config ? await this.owner(appId) : undefined;
    if (!config || !owner) return undefined;
    const detail = await this.detail(config, owner, chatId);
    return detail.binding
      ? { revision: detail.binding.revision, override: detail.binding.accessOverride, effective: detail.effective!.access, oncall: detail.binding.oncall }
      : undefined;
  }

  /**
   * 把群成员 open_id 解析成策略 principal 并登记身份（{@link save} 的作用域校验要求已登记）。
   * 不是本群成员、或不是 ou_ 形态的 open_id 一律返回 undefined —— 调用方据此拒绝，
   * 绝不能把一个解析不出来的人静默写进名单。
   */
  async resolveGroupPrincipal(appId: string, chatId: string, openId: string) {
    const config = await readLarkConfig(this.repos.config, appId);
    if (!config || !openId.startsWith('ou_')) return undefined;
    if (!await this.isMember(config, chatId, openId)) return undefined;
    const id = principalId(appId, openId);
    await this.repos.config.set(`lark.principal.${id}`, JSON.stringify({ appId, openId, name: openId }));
    return id;
  }

  /**
   * 这个人是否是机器人级管理员：在本 Bot 上有生效、未过期、不限定群的 admin 角色。
   * Bot 还没接入群管理（没有 live owner）时返回 undefined，由调用方回落非托管口径。
   */
  async botAdmin(appId: string, openId: string): Promise<boolean | undefined> {
    const owner = await this.owner(appId);
    if (!owner) return undefined;
    if ((await this.repos.channelBots.get(owner.channelBotId))?.state === 'disabled') return false;
    const id = principalId(appId, openId);
    const now = this.now().toISOString();
    return (await this.repos.roleAssignments.listByScope(owner.channelBotId)).some(role =>
      role.role === 'admin' && role.principalId === id && role.state === 'active' && (!role.expiresAt || role.expiresAt > now));
  }

  /**
   * 本群被显式授予高风险审批门的成员 open_id，只供审批卡挑选 @ 对象；
   * 某人此刻能不能批准，仍由调用方按审批时的同一道判断逐个确认。
   */
  async highRiskOpenIds(appId: string, chatId: string): Promise<string[]> {
    const config = await readLarkConfig(this.repos.config, appId);
    const owner = config ? await this.owner(appId) : undefined;
    if (!config || !owner) return [];
    const now = this.now().toISOString();
    const principals = new Set((await this.detail(config, owner, chatId)).roles
      .filter(role => role.state === 'active' && role.actionGates.highRisk && (!role.expiresAt || role.expiresAt > now)).map(role => role.principalId));
    const openIds: string[] = [];
    for (const id of principals) {
      const openId = parse<{ openId?: string }>(await this.repos.config.get(`lark.principal.${id}`))?.openId;
      if (openId) openIds.push(openId);
    }
    return openIds;
  }

  /** 按角色解析类别操作的确认人；chatId 缺省表示私聊，只有机器人管理员这一种角色可用。 */
  async approverOpenIds(appId: string, chatId: string | undefined, role: ApproverRole): Promise<string[]> {
    const config = await readLarkConfig(this.repos.config, appId);
    const owner = config ? await this.owner(appId) : undefined;
    if (!config || !owner) return [];
    const now = this.now().toISOString();
    const roles = role === 'bot_admin' ? (await this.repos.roleAssignments.listByScope(owner.channelBotId)).filter(item => item.role === 'admin')
      : !chatId ? [] : (await this.detail(config, owner, chatId)).roles.filter(item => role === 'group_high_risk' ? item.actionGates.highRisk
        : item.role === 'can_operate' && item.operateScope === 'group_runs');
    const openIds = new Set<string>();
    for (const item of roles) {
      if (item.state !== 'active' || item.expiresAt && item.expiresAt <= now) continue;
      const openId = parse<{ openId?: string }>(await this.repos.config.get(`lark.principal.${item.principalId}`))?.openId;
      if (openId) openIds.add(openId);
    }
    return [...openIds];
  }

  private async runtimeDetail(config: StoredLarkConfig, owner: LiveOwner, chatId: string, propagateRefreshErrors = false) {
    let detail = await this.detail(config, owner, chatId);
    if (detail.binding && detail.validity !== 'valid' && detail.binding.state === 'staged') {
      try { await this.refreshChat(config.appId, chatId); detail = await this.detail(config, (await this.owner(config.appId))!, chatId); }
      catch (error) { if (propagateRefreshErrors) throw error; return { ...detail, applied: false, error: '无法重新验证群身份，请检查连接并同步群聊。' }; }
    }
    return detail;
  }
  async resolved(config: StoredLarkConfig, chatId: string, readOnly = false, propagateRefreshErrors = false) {
    const owner = await this.owner(config.appId);
    if (!owner) return config;
    const detail = readOnly ? await this.detail(config, owner, chatId) : await this.runtimeDetail(config, owner, chatId, propagateRefreshErrors);
    if (!detail.binding) return config;
    if (!detail.applied) throw new RuntimeError('LARK_GROUP_NOT_APPLIED', detail.error ?? '群配置尚未生效。', 403);
    const effective = detail.effective!;
    const presentation = effective.presentation;
    return { ...config, defaultAgentWeights: detail.binding.agentOverride.mode === 'set' ? undefined : config.defaultAgentWeights, defaultAgentId: effective.agent.value, workspace: effective.workspace.value, defaultModel: effective.model.value, defaultReasoningEffort: effective.reasoningEffort.value,
      groupReplyMode: effective.routing.groupReplyMode.value, mentionPolicy: effective.routing.mentionPolicy.value, groupToolsEnabled: effective.groupTools.read.allowed || effective.groupTools.discover.allowed || effective.groupTools.send.allowed,
      groupToolsAllowSend: effective.groupTools.send.allowed,
      // 呈现逐字段落到本群的运行配置上；未解析出来的项保留 Bot 级取值。
      structuredAskCards: presentation.structuredAskCards.value ?? config.structuredAskCards,
      groupCardMention: presentation.groupCardMention.value ?? config.groupCardMention,
      pushIntervalMs: presentation.pushIntervalMs.value ?? config.pushIntervalMs,
      traceLimit: presentation.traceLimit.value ?? config.traceLimit,
      hideTraceOnComplete: presentation.hideTraceOnComplete.value ?? config.hideTraceOnComplete,
      completionReactionOnly: presentation.completionReactionOnly.value ?? config.completionReactionOnly,
      silentProgress: presentation.silentProgress.value ?? config.silentProgress,
      managedGroup: { bindingId: detail.binding.id, revision: detail.binding.revision } } satisfies StoredLarkConfig;
  }

  private async isMember(config: StoredLarkConfig, chatId: string, openId: string) {
    const tokens = new Set<string>();
    let pageToken: string | undefined;
    do {
      const page = await this.client(config).listChatMembers({ chatId, memberTypes: ['user', 'bot'], pageSize: 100, pageToken });
      if (page.items.some(item => (item.openId ?? item.memberId) === openId)) return true;
      if (!page.hasMore) return false;
      if (!page.pageToken || tokens.has(page.pageToken)) return false;
      pageToken = page.pageToken; tokens.add(pageToken);
    } while (true);
  }

  /** readOnly previews local policy for a known actor; membership/email and platform grants are rechecked on invocation. */
  async authorize(appId: string, chatId: string, openId: string | undefined, action: PolicyAction, sessionId?: string, options: { memberObserved?: boolean; installationOwner?: boolean; taskRequesterOpenId?: string; readOnly?: boolean; propagateRefreshErrors?: boolean } = {}): Promise<PolicyDecision | undefined> {
    const config = await readLarkConfig(this.repos.config, appId, { readOnly: options.readOnly });
    if (!config) return deny(action, '此 Bot 已删除。');
    const owner = await this.owner(appId);
    if (!owner) return undefined;
    // Unmanaged chats have no binding to decide on; skip loading facts, roles and identity.
    if (!await this.repos.groupBindings.getByNaturalKey(owner.channelBotId, chatId)) return undefined;
    const detail = options.readOnly ? await this.detail(config, owner, chatId) : await this.runtimeDetail(config, owner, chatId, options.propagateRefreshErrors);
    if (!detail.binding) return undefined;
    if (options.installationOwner && action === 'task.view_result') return { allowed: true, action, code: 'allowed_owner', reason: '安装管理员可查看任务记录。', source: 'owner' };
    if (!detail.applied) return deny(action, detail.error ?? '群配置已停用。');
    if (!openId && !options.installationOwner) return deny(action, '缺少当前 App 的成员身份。');
    const id = options.installationOwner ? 'principal_installation_owner' : principalId(appId, openId!);
    const isMember = options.installationOwner || options.memberObserved || options.readOnly || await this.isMember(config, chatId, openId!);
    if (!isMember) return deny(action, '无法确认当前账号仍在此群中。');
    if (openId && !options.readOnly) {
      const principalKey = `lark.principal.${id}`;
      const principal = JSON.stringify({ appId, openId, name: openId });
      if (await this.repos.config.get(principalKey) !== principal) await this.repos.config.set(principalKey, principal);
    }
    const effective = detail.effective!;
    if (effective.access.mode === 'disabled') return deny(action, '此群已禁止发起和操作任务。');
    const run = sessionId ? parse<RunContext>(await this.repos.config.get(runKey(sessionId))) : undefined;
    if (run && (run.appId !== appId || run.chatId !== chatId || run.bindingId !== detail.binding.id)) return deny(action, '任务不属于当前 Bot 和群。');
    const now = this.now().toISOString();
    const assignments = [...detail.roles];
    // Default talk grants permit operating one's own tasks, never another member's tasks.
    const emailAllowed = !options.readOnly && config.allowedEmails.length && openId ? (await this.client(config).getUserEmails(openId)).some(email => config.allowedEmails.includes(email)) : false;
    const botDefaultAllowed = config.allowedUsers.some(user => user.openId === openId) || Boolean(emailAllowed);
    const canTalk = options.installationOwner || detail.binding.oncall || effective.access.mode === 'all_chat_members' || effective.access.mode === 'allowlist' && effective.access.principalIds.includes(id)
      || detail.binding.accessOverride.mode === 'inherit' && botDefaultAllowed || assignments.some(role => role.principalId === id && role.state === 'active' && (!role.expiresAt || role.expiresAt > now) && role.role === 'can_talk');
    if (canTalk) assignments.push({ schemaVersion: 1, id: `live_default_${id}`, revision: 1, channelBotId: owner.channelBotId, groupBindingId: detail.binding.id, principalId: id,
      role: 'can_operate', operateScope: options.installationOwner ? 'bot_runs' : 'own_runs', state: 'active', actionGates: { terminalWrite: Boolean(options.installationOwner), highRisk: Boolean(options.installationOwner), groupToolsSend: config.groupToolsAllowSend }, createdAt: now, updatedAt: now });
    return evaluatePolicyAction({ action, now, mode: 'enforce', runtimeActivation: { source: 'live_lark', channelBotId: owner.channelBotId, groupBindingId: detail.binding.id },
      channelBot: { id: owner.channelBotId, state: 'staged' }, binding: detail.binding, effectiveConfig: effective, assignments,
      principal: { id, channelBotId: owner.channelBotId, isOwner: Boolean(options.installationOwner), isChatMember: true },
      target: { channelBotId: owner.channelBotId, groupBindingId: detail.binding.id, runOwnerPrincipalId: options.taskRequesterOpenId ? principalId(appId, options.taskRequesterOpenId) : run?.principalId ?? id },
      sessionGroupTools: { read: config.groupToolsEnabled, discover: config.groupToolsEnabled, send: config.groupToolsAllowSend } });
  }

  async recordRun(session: Session, config: StoredLarkConfig, event: Pick<LarkMessageEvent, 'chatId' | 'chatType' | 'senderOpenId'>, scopeId: string) {
    if (!config.managedGroup || !event.senderOpenId) return;
    const previous = await this.repos.config.get(runKey(session.id));
    const existing = parse<RunContext>(previous);
    if (existing) {
      if (existing.appId !== config.appId || existing.chatId !== event.chatId) throw new RuntimeError('LARK_RUN_SCOPE_MISMATCH', '任务上下文不属于当前群。', 403);
      return;
    }
    const value = buildRunContext(session, config, event, scopeId);
    if (!value) return;
    if (this.repos.config.compareAndSet) await this.repos.config.compareAndSet(runKey(session.id), undefined, JSON.stringify(value));
    else await this.repos.config.set(runKey(session.id), JSON.stringify(value));
  }

  async authorizeSession(sessionId: string, action: PolicyAction, installationOwner = false, readOnly = false, options: { propagateRefreshErrors?: boolean } = {}) {
    const run = parse<RunContext>(await this.repos.config.get(runKey(sessionId)));
    if (run) {
      const actor = run.activeOpenId;
      const owner = installationOwner || actor === installationOwnerTaskActor;
      return this.authorize(run.appId, run.chatId, owner ? undefined : actor, action, sessionId, { ...options, installationOwner: owner, readOnly, ...(actor && !owner ? { taskRequesterOpenId: actor } : {}) });
    }
    const session = await this.repos.sessions.get(sessionId);
    const { appId, chatId, chatType } = parseLarkSourceId(session?.sourceId);
    if (session?.source !== 'lark' || !appId || !chatId || chatType !== 'group') return undefined;
    return this.authorize(appId, chatId, undefined, action, sessionId, { ...options, installationOwner, readOnly });
  }

  async prepareTurn(sessionId: string, actorId?: string): Promise<(() => Promise<void>) | undefined> {
    const run = parse<RunContext>(await this.repos.config.get(runKey(sessionId)));
    const owner = actorId === installationOwnerTaskActor;
    // Tasks queued before activation have no verified actor; never borrow a later task's identity.
    if (run && !actorId) throw new RuntimeError('LARK_TASK_ACTOR_REQUIRED', '此排队任务缺少可验证的发起人，请重新发送。', 403);
    const decision = run ? await this.authorize(run.appId, run.chatId, owner ? undefined : actorId, 'turn.append', sessionId, { installationOwner: owner }) : await this.authorizeSession(sessionId, 'turn.append', owner);
    if (decision && !decision.allowed) throw new RuntimeError(decision.code, decision.reason, 403);
    if (!decision) return undefined;

    let targetScope: { appId: string; chatId: string; bindingId: string } | undefined;
    const hadRun = Boolean(run);
    let candidateRun: RunContext | undefined;

    if (run) {
      targetScope = { appId: run.appId, chatId: run.chatId, bindingId: run.bindingId };
    } else if (owner) {
      const session = await this.repos.sessions.get(sessionId);
      const { appId, chatId, chatType, scope } = parseLarkSourceId(session?.sourceId);
      if (!session || session.source !== 'lark' || !appId || !chatId || chatType !== 'group') return undefined;
      const config = await this.resolved(await this.config(appId), chatId);
      const scopeId = scope.join(':') || chatType;
      candidateRun = buildRunContext(session, config, { chatId, chatType, senderOpenId: actorId }, scopeId);
      if (!candidateRun) return undefined;
      targetScope = { appId: candidateRun.appId, chatId: candidateRun.chatId, bindingId: candidateRun.bindingId };
    } else {
      return undefined;
    }

    return async () => {
      const current = parse<RunContext>(await this.repos.config.get(runKey(sessionId)));
      if (hadRun && !current) {
        throw new RuntimeError('LARK_RUN_SCOPE_MISMATCH', '任务上下文已被删除。', 403);
      }
      if (current) {
        if (current.appId !== targetScope.appId || current.chatId !== targetScope.chatId || current.bindingId !== targetScope.bindingId) {
          throw new RuntimeError('LARK_RUN_SCOPE_MISMATCH', '任务上下文不属于当前群。', 403);
        }
        const nextRun: RunContext = { ...current, ...(actorId ? { activeOpenId: actorId } : {}) };
        await this.repos.config.set(runKey(sessionId), JSON.stringify(nextRun));
        return;
      }
      if (candidateRun) {
        const toWrite: RunContext = { ...candidateRun, ...(actorId ? { activeOpenId: actorId } : {}) };
        if (this.repos.config.compareAndSet) {
          const inserted = await this.repos.config.compareAndSet(runKey(sessionId), undefined, JSON.stringify(toWrite));
          if (inserted === false) {
            const raced = parse<RunContext>(await this.repos.config.get(runKey(sessionId)));
            if (!raced || raced.appId !== targetScope.appId || raced.chatId !== targetScope.chatId || raced.bindingId !== targetScope.bindingId) {
              throw new RuntimeError('LARK_RUN_SCOPE_MISMATCH', '任务上下文不属于当前群。', 403);
            }
            await this.repos.config.set(runKey(sessionId), JSON.stringify({ ...raced, ...(actorId ? { activeOpenId: actorId } : {}) }));
          }
        } else {
          await this.repos.config.set(runKey(sessionId), JSON.stringify(toWrite));
        }
      }
    };
  }

  async beginTurn(sessionId: string, actorId?: string) {
    const commit = await this.prepareTurn(sessionId, actorId);
    await commit?.();
  }

  async riskPolicy(sessionId: string, fallback?: ToolRiskPolicy, active?: { taskId: string; attemptId?: string; actorId?: string; token: string; command: string; url: string }): Promise<ToolRiskPolicy | undefined> {
    // A parent, scheduler or old driver may supply a previously resolved fallback. Live grants never travel through it.
    if (fallback) {
      const { approvedAttempt: _grant, requestPrefix: _prefix, approvalCheckUrl: _url, ...base } = fallback;
      fallback = base;
    }
    const accepted = active && this.repos.execution.getAcceptedTask(active.taskId);
    const { policy, restricted } = await this.baseRiskPolicy(sessionId, accepted?.input?.executionContext.riskPolicy ?? fallback);
    if (restricted || !policy?.enabled || !active?.actorId || !active.attemptId || accepted?.request?.actor.kind !== 'channel'
      || accepted.request.actor.id !== active.actorId || accepted.task.sessionId !== sessionId || !accepted.request.key.startsWith('lark:')) return policy;
    const session = await this.repos.sessions.get(sessionId);
    if (session?.source !== 'lark' || session.archivedAt || ['stopped','failed'].includes(session.state)) return policy;
    const appId = accepted.request.actor.appId;
    const config = await readLarkConfig(this.repos.config, appId);
    if (config?.riskControlMode !== 'enforced') return policy;
    const prefix = `${active.command} agent --turn ${active.token}`;
    const id = accepted.input?.executionContext.riskPolicy?.approvalRequestId;
    if (!id) return policy.authorized ? policy : { ...policy, requestPrefix: prefix };
    const key = riskApprovalKey(appId, id);
    const raw = await this.repos.config.get(key);
    const record = parse<RiskApproval>(raw);
    const task = this.repos.execution.getTaskExecution(active.taskId);
    if (!record?.decision?.approved || record.continuationTaskId !== active.taskId || record.sessionId !== sessionId || record.runId !== session.runId ||
      record.actorId !== active.actorId || accepted.request.prompt !== riskContinuationText(record) || task?.task.status !== 'running'
      || task.currentAttempt?.attemptId !== active.attemptId || !['preparing','active'].includes(task.currentAttempt.state)) return policy;
    if (record.status === 'approved' && task.currentAttempt.number === 1) {
      const effective = record.event.chatType === 'group' ? await this.resolved(config, record.event.chatId, true) : config;
      if (!await riskOriginalSession(record, effective, { listSessions: () => this.repos.sessions.list(), listAgents: () => this.repos.agents.list() }, this.repos.channelMappings)
        || record.expiresAt <= Date.now()) return policy;
      const started: RiskApproval = { ...record, status: 'started', waiting: false, startedAttempt: active.attemptId };
      if (!await this.repos.config.compareAndSet!(key, raw, JSON.stringify(started))) return this.riskPolicy(sessionId, fallback, active);
    } else if (record.status !== 'started' || record.startedAttempt !== active.attemptId) return policy;
    const attempt = task.currentAttempt;
    // A started approval whose attempt never recorded a submission and whose window elapsed
    // across a restart must not mint a continuation grant. Flip the record to the existing
    // expired state via CAS; a lost race re-enters riskPolicy and reruns every guard.
    if (record.status === 'started' && record.startedAttempt === active.attemptId
      && attempt.state === 'preparing' && attempt.submissionState === 'not_submitted'
      && record.expiresAt <= Date.now()) {
      const expired: RiskApproval = { ...record, status: 'expired' };
      if (!await this.repos.config.compareAndSet!(key, raw, JSON.stringify(expired))) return this.riskPolicy(sessionId, fallback, active);
      return policy;
    }
    // Abnormal shape: an active attempt that still has no submission is fail-closed (no grant),
    // but it is not the stale pre-submission restart shape, so do not forge an expired record.
    if (record.status === 'started' && record.startedAttempt === active.attemptId
      && attempt.state === 'active' && attempt.submissionState === 'not_submitted') return policy;
    return { ...policy, authorized: false, approvedAttempt: active.token, approvalCheckUrl: active.url + '/risk/status' };
  }

  private async baseRiskPolicy(sessionId: string, fallback?: ToolRiskPolicy): Promise<{ policy?: ToolRiskPolicy; restricted?: boolean }> {
    const run = parse<RunContext>(await this.repos.config.get(runKey(sessionId)));
    if (!run) {
      const decision = await this.authorizeSession(sessionId, 'turn.append');
      return decision && !decision.allowed ? { restricted: true, policy: { enabled: true, authorized: false, pattern: '.*', reason: decision.reason } } : { policy: fallback };
    }
    if (!run.activeOpenId) return { restricted: true, policy: { enabled: true, authorized: false, pattern: '.*', reason: '等待当前任务身份验证。' } };
    const config = await readLarkConfig(this.repos.config, run.appId);
    const talk = await this.authorizeSession(sessionId, 'turn.append');
    if (!config || talk && !talk.allowed) return { restricted: true, policy: { enabled: true, authorized: false, pattern: '.*', reason: '群访问权限已撤销。' } };
    if (config.riskControlMode !== 'enforced') return {};
    const allowedByBot = await allowedHighRiskActor(config, run.activeOpenId, id => this.client(config).getUserEmails(id));
    const decision = await this.authorizeSession(sessionId, 'high_risk.execute');
    return { policy: { enabled: true, authorized: allowedByBot && decision?.allowed === true, pattern: config.highRiskPattern, reason: '当前群成员没有高风险操作授权。' } };
  }

  async refreshPolicies(runtime: { isRiskContinuation?(id: string): boolean; listSessions(): Promise<Session[]>; setRiskPolicy(sessionId: string, policy?: ToolRiskPolicy): Promise<void> }) {
    for (const session of await runtime.listSessions()) {
      if (session.source !== 'lark' || ['stopped', 'failed'].includes(session.state)) continue;
      if (!runtime.isRiskContinuation?.(session.id) && !await this.repos.config.get(runKey(session.id)) && !await this.authorizeSession(session.id, 'turn.append')) continue;
      await runtime.setRiskPolicy(session.id, await this.riskPolicy(session.id));
    }
  }

  async ownsTopic(config: StoredLarkConfig, event: LarkMessageEvent, scopeId: string) {
    if (!event.threadId || !scopeId.startsWith('thread:')) return false;
    return this.hasActiveSession(config, event, scopeId);
  }

  /** 该 scope 下是否有未归档、未停止的会话。 */
  async hasActiveSession(config: StoredLarkConfig, event: LarkMessageEvent, scopeId: string) {
    const source = larkSourceId(config, event.chatId, event.chatType, scopeId);
    return (await this.repos.sessions.list()).some(session => session.source === 'lark' && session.sourceId === source && !session.archivedAt && !['stopped', 'failed'].includes(session.state));
  }
}

export async function registerLarkGroupManagementRoutes(app: FastifyInstance, manager?: LarkGroupManager) {
  const requireManager = () => { if (!manager) throw new RuntimeError('LARK_GROUP_MANAGEMENT_UNAVAILABLE', '群管理尚未接入当前服务。', 503); return manager; };
  app.get('/api/lark/management/groups', async (_request, reply) => { reply.header('Cache-Control', 'no-store'); return requireManager().groups(); });
  app.post<{ Params: { appId: string } }>('/api/lark/bots/:appId/sync-groups', async request => requireManager().sync(request.params.appId));
  app.get<{ Params: { appId: string; chatId: string }; Querystring: { pageToken?: string } }>('/api/lark/bots/:appId/groups/:chatId/members', async request => requireManager().members(request.params.appId, request.params.chatId, request.query.pageToken));
  app.put<{ Params: { appId: string; chatId: string } }>('/api/lark/bots/:appId/groups/:chatId', async (request, reply) => {
    try { return await requireManager().save(request.params.appId, request.params.chatId, request.body); }
    catch (error) {
      if ((error instanceof RuntimeError || error instanceof LarkServiceError) && error.statusCode === 409) {
        const groups = await requireManager().groups();
        const current = groups.groups.find(group => group.chatId === request.params.chatId && group.bots.some(bot => bot.appId === request.params.appId))?.bots.find(bot => bot.appId === request.params.appId);
        return reply.code(409).send({ error: { code: error.code, message: error.message }, current });
      }
      throw error;
    }
  });
}
