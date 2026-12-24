import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { backgroundSource, parseLarkSourceId, roleProfileSchema, RuntimeError, toolCategoryLabels, type AgentConfig, type AgentEnforcementReport, type AgentRepository, type ApprovalRule, type ConfigRepository, type LarkHookStatus, type OperationContent, type RoleBoundary, type RoleBoundarySummary, type RoleEnforcementMode, type RoleProfile, type Session, type SessionRepository, type StoredLarkConfig, type StoredRoleProfile, type ToolRiskPolicy } from '@dutydeck/shared';
import { commandPatternError } from '@dutydeck/shared/role-boundary';
import { larkBotsConfigKey, parseRoleProfile, readLarkConfig, readLarkConfigs, roleProfileKeyPrefix as profilePrefix, type DeletedRoleProfile } from '../bots/config.js';
import { agentEnforcement, missingEnforcement } from './agent-enforcement.js';

const groupPrefix = 'role.boundary.group.';
const groupKey = (appId: string, chatId: string) => `${groupPrefix}${appId}.${chatId}`;
/** 会话启动时就受约束的标记：策略文件丢失时 Hook 据此拒绝，而不是当作没有约束。 */
export const roleBoundaryEnvKey = 'dutydeck_role_boundary';

/** 一次操作的内容摘要：确认只对这份内容有效。命令不计工具名，同一条命令换个执行工具仍是同一件事；由宿主执行的操作还要算上绑定、资源和身份。 */
export const operationDigest = ({ kind, name, text, cwd, external, target }: OperationContent) => createHash('sha256')
  .update(JSON.stringify([kind, kind === 'tool' ? name : '', text, cwd,
    ...(external ? [[external.systemId, external.operation?.id ?? '', [...external.resources].sort(), external.identity.kind, external.identity.openId ?? '']] : []),
    ...(target ? [[target.bindingId, target.bindingRevision, [...target.resources].sort()]] : [])])).digest('hex');

interface Scope { appId: string; chatId?: string }
export interface EffectiveBoundary { profiles: RoleProfile[]; rules: ApprovalRule[]; mode: RoleEnforcementMode }
interface HookProbe { (agentId: string, workspace: string | undefined, agent: AgentConfig): Promise<LarkHookStatus> }

export interface RoleBoundaryDependencies {
  store: ConfigRepository;
  sessions: Pick<SessionRepository, 'get'>;
  agents: Pick<AgentRepository, 'get' | 'list'>;
  /** 子会话（定时、工作项、委托）沿用发起它的会话的边界。 */
  originOf(sessionId: string): Promise<string | undefined>;
  processGuarded(agent: AgentConfig): boolean;
  hookStatus: HookProbe;
  /** 绑定后第一次启动时把旧版工作区 Hook 换成当前版本。 */
  upgradeHook?(agentId: string, workspace: string, agent: AgentConfig): Promise<void>;
}

const readinessTtlMs = 60_000;
const invalid = (message: string) => new RuntimeError('ROLE_PROFILE_INVALID', message, 400);

export class RoleBoundaries {
  private readonly ready = new Map<string, number>();
  constructor(private readonly deps: RoleBoundaryDependencies) {}

  /** 配置存储没有删除操作：解除的群绑定留空值，删掉的档案只留版本号。 */
  private async rows(prefix: string) { return (await this.deps.store.list!(prefix)).filter(row => row.value); }
  async list(): Promise<StoredRoleProfile[]> {
    return (await this.rows(profilePrefix)).flatMap(row => parseRoleProfile(row.value) ?? []).sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  }
  async get(id: string): Promise<StoredRoleProfile | undefined> {
    return parseRoleProfile(await this.deps.store.get(profilePrefix + id));
  }
  /** expectedRevision：0 表示新建；不传时按当前版本覆盖（命令行）。 */
  async save(input: unknown, expectedRevision?: number): Promise<StoredRoleProfile> {
    const parsed = roleProfileSchema.safeParse(input);
    if (!parsed.success) { const issue = parsed.error.issues[0]!; throw invalid(`权限档案不正确（${issue.path.join('.') || '整体'}）：${issue.message}`); }
    for (const pattern of parsed.data.commands) {
      const problem = commandPatternError(pattern);
      if (problem) throw invalid(`命令「${pattern}」不能加入名单：${problem}`);
    }
    const key = profilePrefix + parsed.data.id, raw = await this.deps.store.get(key);
    const current = parseRoleProfile(raw), used = raw ? (JSON.parse(raw) as { revision: number }).revision : 0;
    if (expectedRevision !== undefined && expectedRevision !== (current?.revision ?? 0)) throw new RuntimeError('ROLE_PROFILE_CHANGED', current ? '这份权限档案已被别人改过，请刷新后再改。' : '这份权限档案已被删除，请刷新。', 409);
    const next: StoredRoleProfile = { ...parsed.data, revision: used + 1, updatedAt: new Date().toISOString() };
    if (!await this.deps.store.compareAndSet!(key, raw, JSON.stringify(next))) throw new RuntimeError('ROLE_PROFILE_CHANGED', '这份权限档案刚被别人改过，请刷新后再改。', 409);
    return next;
  }
  async usage(id: string) {
    const bots = (await readLarkConfigs(this.deps.store, { includeUnavailable: true, readOnly: true })).filter(bot => bot.roleProfileId === id).map(bot => ({ appId: bot.appId, name: bot.displayName ?? bot.name ?? bot.appId }));
    return { bots, groups: (await this.groups()).filter(group => group.profileId === id) };
  }
  /** 版本、机器人和群的引用与删除在同一事务里核对，不会删掉别人刚改过或刚绑上的档案。 */
  async remove(id: string, expectedRevision: number): Promise<void> {
    const raw = await this.deps.store.get(profilePrefix + id), current = parseRoleProfile(raw);
    if (!current) throw new RuntimeError('ROLE_PROFILE_NOT_FOUND', '这份权限档案不存在或已删除。', 404);
    if (current.revision !== expectedRevision) throw new RuntimeError('ROLE_PROFILE_CHANGED', '这份权限档案已被别人改过，没有删除。请刷新后再决定。', 409);
    const savedBots = await this.deps.store.get(larkBotsConfigKey);
    const { bots, groups } = await this.usage(id);
    if (bots.length || groups.length) throw new RuntimeError('ROLE_PROFILE_IN_USE', `还有 ${[...(bots.length ? [`机器人 ${bots.map(bot => bot.name).join('、')}`] : []), ...(groups.length ? [`${groups.length} 个群`] : [])].join('和')}在用这份权限档案，请先解除绑定。`, 409);
    let bound = false;
    const removed = await this.deps.store.compareAndSetBatch!([{ key: profilePrefix + id, expected: raw }, { key: larkBotsConfigKey, expected: savedBots }], [{ key: profilePrefix + id, value: JSON.stringify({ deleted: true, revision: current.revision } satisfies DeletedRoleProfile) }], ({ config }) => {
      bound = config.list(groupPrefix).some(row => row.value && (JSON.parse(row.value) as { profileId: string }).profileId === id);
      if (bound) throw new Error('ROLE_PROFILE_IN_USE');
    }).catch(error => { if (bound) return false; throw error; });
    // 核对期间有人改了档案、机器人或群绑定：按最新内容重新判断，由上面的检查给出原因。
    if (!removed) return this.remove(id, expectedRevision);
  }
  async groups(appId?: string): Promise<Array<{ appId: string; chatId: string; profileId: string }>> {
    return (await this.rows(groupPrefix + (appId ? `${appId}.` : ''))).map(row => JSON.parse(row.value));
  }
  /** expectedProfileId：页面上看到的当前绑定，没有绑定是 null；不传时按当前绑定覆盖（命令行）。 */
  async bindGroup(appId: string, chatId: string, profileId: string | null, expectedProfileId?: string | null): Promise<void> {
    const key = groupKey(appId, chatId), raw = await this.deps.store.get(key);
    if (expectedProfileId !== undefined && expectedProfileId !== (raw ? (JSON.parse(raw) as { profileId: string }).profileId : null)) throw new RuntimeError('ROLE_PROFILE_BINDING_CHANGED', '这个群的权限档案刚被别人改过，没有保存。请刷新后再选。', 409);
    if (profileId && !await readLarkConfig(this.deps.store, appId, { readOnly: true })) throw new RuntimeError('LARK_BOT_NOT_FOUND', `没有 App ID 为 ${appId} 的机器人。`, 404);
    const profile = profileId ? await this.deps.store.get(profilePrefix + profileId) : undefined;
    if (profileId && !parseRoleProfile(profile)) throw this.missing(profileId);
    // 档案和群里原来的绑定都没变才写入；变了就按最新内容重新判断。
    if (!await this.deps.store.compareAndSetBatch!([{ key, expected: raw }, ...(profileId ? [{ key: profilePrefix + profileId, expected: profile }] : [])],
      [{ key, value: profileId ? JSON.stringify({ appId, chatId, profileId }) : '' }])) return this.bindGroup(appId, chatId, profileId, expectedProfileId);
  }
  private missing(id: string) { return new RuntimeError('ROLE_PROFILE_MISSING', `绑定的权限档案「${id}」不存在，已停止执行。请让管理员重新选择权限档案。`, 409); }

  /** 机器人与群各自绑定的档案同时生效，每份都允许才算允许，所以群里只能收紧。 */
  async effective(scope: Scope, bot?: Pick<StoredLarkConfig, 'roleProfileId' | 'roleProfileEnforcement' | 'approvalRules'>): Promise<EffectiveBoundary | undefined> {
    const config = bot ?? await readLarkConfig(this.deps.store, scope.appId, { readOnly: true });
    const raw = scope.chatId ? await this.deps.store.get(groupKey(scope.appId, scope.chatId)) : undefined;
    const ids = new Set([config?.roleProfileId, raw ? (JSON.parse(raw) as { profileId: string }).profileId : undefined].filter((id): id is string => Boolean(id)));
    const rules = config?.approvalRules ?? [];
    if (!ids.size && !rules.length) return undefined;
    const profiles: RoleProfile[] = [];
    for (const id of ids) {
      const stored = await this.get(id);
      if (!stored) throw this.missing(id);
      const { revision: _revision, updatedAt: _updatedAt, ...profile } = stored;
      profiles.push(profile);
    }
    return { profiles, rules, mode: config?.roleProfileEnforcement ?? 'strict' };
  }

  /** 会话属于哪个机器人的哪个群；子会话往上找到发起它的会话。记忆整理、团队记忆整理和回复润色不替用户办事，不受约束。 */
  async scopeOf(session: Pick<Session, 'id' | 'source' | 'sourceId'>, depth = 0): Promise<Scope | undefined> {
    if (session.source === backgroundSource.memory || session.source === backgroundSource.replyPolish || session.source === backgroundSource.teamMemory) return undefined;
    const { appId, chatId, chatType } = parseLarkSourceId(session.sourceId);
    if (appId?.startsWith('cli_') && chatId) return { appId, ...(chatType === 'p2p' ? {} : { chatId }) };
    const origin = depth < 5 ? await this.deps.originOf(session.id) : undefined;
    const parent = origin && origin !== session.id ? await this.deps.sessions.get(origin) : undefined;
    return parent ? this.scopeOf(parent, depth + 1) : undefined;
  }
  async forSession(session: Pick<Session, 'id' | 'source' | 'sourceId'>) {
    const scope = await this.scopeOf(session);
    return scope && this.effective(scope);
  }

  async enforcement(agent: AgentConfig, workspace: string | undefined, permissionMode?: string) {
    const processGuarded = this.deps.processGuarded(agent);
    let result = agentEnforcement(agent, { processGuarded, permissionMode });
    if (!processGuarded && !result.enforceable.length && workspace && /^codex(?:-acp)?$/i.test(agent.adapterId ?? agent.id)) {
      result = agentEnforcement(agent, { processGuarded, permissionMode, hook: await this.deps.hookStatus(agent.id, workspace, agent) });
    }
    return result;
  }
  /** 严格模式下，Agent 拦不住档案要求拦的类别就不让它开始；返回给人看的原因。 */
  async enforcementProblem(boundary: EffectiveBoundary, agent: AgentConfig, workspace: string | undefined, permissionMode?: string): Promise<string | undefined> {
    if (workspace && !this.deps.processGuarded(agent)) await this.deps.upgradeHook?.(agent.id, workspace, agent).catch(() => undefined);
    const enforcement = await this.enforcement(agent, workspace, permissionMode);
    const missing = missingEnforcement(boundary, enforcement);
    if (!missing.length) return undefined;
    const source = [...boundary.profiles.map(profile => `权限档案「${profile.name}」`), ...(boundary.rules.length ? ['按类别确认规则'] : [])].join('、');
    return `Agent「${agent.name || agent.id}」做不到在执行前拦下${missing.map(category => toolCategoryLabels[category]).join('、')}，而${source}要求拦下，所以没有启动。${enforcement.note}可以换成 Claude Code，或由管理员把约束方式改成「仅提示词约束」。`;
  }
  /** 每轮执行前核对一次：绑定可能在会话启动之后才加上，或 Hook 已失去信任。 */
  async assertEnforceable(session: Session, permissionMode = session.permissionMode, launching?: AgentConfig) {
    const boundary = await this.forSession(session);
    if (!boundary || boundary.mode === 'prompt') return;
    const agent = launching ?? await this.deps.agents.get(session.agentId);
    if (!agent) return;
    const key = JSON.stringify([session.id, agent, permissionMode, boundary.profiles, boundary.rules.length > 0]);
    if ((this.ready.get(key) ?? 0) > Date.now()) return;
    const problem = await this.enforcementProblem(boundary, agent, session.cwd, permissionMode);
    if (problem) throw new RuntimeError('ROLE_BOUNDARY_UNENFORCEABLE', problem, 409);
    if (this.ready.size > 500) this.ready.clear();
    this.ready.set(key, Date.now() + readinessTtlMs);
  }
  /** 会话受到的约束，给 /status、Web 和结果卡显示；mode 是实际效果，不只是设置值。 */
  async summary(session: Session): Promise<RoleBoundarySummary | undefined> {
    const boundary = await this.forSession(session);
    if (!boundary) return undefined;
    const agent = boundary.mode === 'prompt' ? await this.deps.agents.get(session.agentId) : undefined;
    const soft = boundary.mode === 'prompt' && (!agent || missingEnforcement(boundary, await this.enforcement(agent, session.cwd, session.permissionMode)).length > 0);
    return { profiles: boundary.profiles.map(profile => profile.name), categories: boundary.rules.map(rule => rule.category.name), mode: soft ? 'prompt' : 'strict' };
  }
  async report(workspace?: string): Promise<AgentEnforcementReport[]> {
    return Promise.all((await this.deps.agents.list()).map(async agent => ({ agentId: agent.id, name: agent.name, ...await this.enforcement(agent, workspace, agent.permissionMode) })));
  }

  /** 把边界附到本轮的风险策略上；没有绑定时原样返回。 */
  async attach(session: Session | null | undefined, policy: ToolRiskPolicy | undefined, extra: Pick<RoleBoundary, 'host' | 'gate'> = {}): Promise<ToolRiskPolicy | undefined> {
    const boundary = session ? await this.forSession(session) : undefined;
    if (!boundary) return policy;
    return { ...(policy ?? { enabled: false, authorized: true, pattern: '' }), boundary: {
      profiles: boundary.profiles, mode: boundary.mode, rules: boundary.rules.map(({ id, category, commands, tools }) => ({ id, category, commands, tools })),
      ...(extra.host ? { host: extra.host } : {}), ...(extra.gate ? { gate: extra.gate } : {})
    } };
  }
  async markAgent(agent: AgentConfig, session: Pick<Session, 'id' | 'source' | 'sourceId'>): Promise<AgentConfig> {
    // 只认绑定关系：Agent 环境变量里手写的同名键不算数。
    const { [roleBoundaryEnvKey]: ignored, ...env } = agent.env ?? {};
    if (await this.forSession(session)) return { ...agent, env: { ...env, [roleBoundaryEnvKey]: '1' } };
    return ignored === undefined ? agent : { ...agent, env };
  }
}

const has = (value: boolean) => value ? '可以' : '不可以';
/** 写进提示词的说明：让 Agent 事先知道边界，不靠撞墙试探；拦截本身不依赖它。 */
export function roleBoundaryPrompt(boundary: EffectiveBoundary): string {
  return [
    '本会话有管理员设定的职责边界。被拦下的操作不要换写法重试，告诉用户需要什么权限。',
    ...boundary.profiles.map(profile => [
      `权限档案「${profile.name}」：`,
      `- 读文件和搜索：${has(profile.tools.read)}；联网：${has(profile.tools.network)}；子 Agent：${has(profile.tools.subagent)}`,
      `- 执行命令：${profile.tools.execute && profile.commands.length ? `只能用 ${profile.commands.join('、')}，不要用子 shell、变量、通配符或包装命令` : '不可以'}`,
      `- 改文件：${profile.tools.edit && profile.writableDirs.length ? `只能在 ${profile.writableDirs.join('、')}` : '不可以'}`,
      `- MCP、插件工具和外部系统：${profile.namedTools.length ? `只能用 ${profile.namedTools.join('、')}` : '不可以'}`
    ].join('\n')),
    ...(boundary.rules.length ? [`下列操作执行前要由指定的人确认：${boundary.rules.map(rule => `「${rule.category.name}」（${[...rule.commands, ...rule.tools].join('、') || '由插件声明'}）`).join('；')}。直接执行即可，Dutydeck 会拦下并替你发确认卡；拦下后结束本轮，批准后会自动继续。`] : [])
  ].join('\n');
}

export interface RoleBoundaryRouteOptions {
  service: RoleBoundaries;
  /** 安装管理员校验；档案跨机器人共用，未授权一律 403。 */
  authorize(request: FastifyRequest): Promise<boolean> | boolean;
  /** 改了档案或群绑定后，正在执行的会话马上换成新边界。 */
  onChanged(): Promise<void>;
}
const saveBody = z.object({ profile: z.unknown(), expectedRevision: z.number().int().min(0).optional() }).strict();
const profileReference = z.string().trim().min(1).max(64).nullable();
const groupBody = z.object({ profileId: profileReference, expectedProfileId: profileReference.optional() }).strict();
const removeQuery = z.object({ expectedRevision: z.coerce.number().int().min(1) }).strict();

/** Web 设置与 `dutydeck settings role-profiles` 共用。 */
export function registerRoleBoundaryRoutes(app: FastifyInstance, options: RoleBoundaryRouteOptions) {
  const { service } = options;
  const authorize = async (request: FastifyRequest) => {
    if (!await options.authorize(request)) throw new RuntimeError('ROLE_PROFILES_OWNER_REQUIRED', '安装管理员授权后才能查看和修改权限档案', 403);
  };
  const snapshot = async () => ({ profiles: await Promise.all((await service.list()).map(async profile => ({ ...profile, usage: await service.usage(profile.id) }))), groups: await service.groups() });
  app.get('/api/role-profiles', async request => { await authorize(request); return snapshot(); });
  app.get<{ Querystring: { workspace?: string } }>('/api/role-profiles/agents', async request => { await authorize(request); return { agents: await service.report(request.query.workspace?.trim() || undefined) }; });
  app.post('/api/role-profiles', async request => {
    await authorize(request);
    const { profile, expectedRevision } = saveBody.parse(request.body);
    const saved = await service.save(profile, expectedRevision);
    await options.onChanged();
    return { profile: saved };
  });
  app.delete<{ Params: { id: string } }>('/api/role-profiles/:id', async request => {
    await authorize(request);
    await service.remove(request.params.id, removeQuery.parse(request.query).expectedRevision);
    return { removed: request.params.id };
  });
  app.put<{ Params: { appId: string; chatId: string } }>('/api/role-profiles/groups/:appId/:chatId', async request => {
    await authorize(request);
    const { profileId, expectedProfileId } = groupBody.parse(request.body);
    await service.bindGroup(request.params.appId, request.params.chatId, profileId, expectedProfileId);
    await options.onChanged();
    return { groups: await service.groups(request.params.appId) };
  });
}
