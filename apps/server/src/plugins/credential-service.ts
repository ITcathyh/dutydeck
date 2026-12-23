import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { credentialResourceSchema, RuntimeError, serialByKey, withTimeout, type ConfigRepository, type CredentialPolicy, type CredentialRequester, type CredentialResolvedCommand, type JsonValue, type OperationContent, type PluginBindingContext, type PluginBindingScope } from '@dutydeck/shared';
import { externalOperationName } from '@dutydeck/shared/role-boundary';
import { runGuardedCommand } from '../platform/guarded-command.js';
import { rememberTemporarySecrets } from '../platform/secret-redaction.js';
import { CredentialAuthorizations, type CredentialAuthorizationDeps } from './credential-authorization.js';
import { CredentialDelegations, type CredentialDelegationScope } from './credential-delegations.js';
import { credentialConfigDigest, credentialGrantId, type CredentialGrantRecord, type CredentialGrants, type LoadedCredentialGrant } from './credential-grants.js';
import type { CredentialAuthority, CredentialTurn, CredentialTurns } from './credential-identity.js';
import { credentialIdentityFor, credentialIdentityMode, type RegisteredCredentialProvider } from './credential-registry.js';
import { credentialUseId, pruneCredentialUses, recentCredentialUses, saveCredentialUse, type CredentialUse } from './credential-uses.js';
import { pluginHookEnvironment } from './hooks.js';
import type { PluginHost } from './host.js';

const maxLifetimeMs = 24 * 60 * 60_000;
const failure = (message = '外部系统没有给出可用的凭据，请稍后重试或联系管理员。') => new RuntimeError('CREDENTIAL_PROVIDER_FAILED', message, 502);
const noticePrefix = 'plugin.credentials.notice.';
const own = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

interface LiveUse { use: CredentialUse; entry: RegisteredCredentialProvider; binding: PluginBindingContext; env: Record<string, string>; grantId?: string; delegationId?: string; controller: AbortController }
/** 这一次用谁的凭据。 */
type CredentialSource = { identity: 'bot' | 'owner' } | { identity: 'requester'; person: CredentialRequester; grantId: string; /** 代写时，本人确认那一刻的授权版本。 */ grantVersion?: string };
interface CredentialPlan {
  source: CredentialSource; access: 'read' | 'write';
  /** 外部系统说凭据失效时怎么办；总是抛错。 */
  missing(): Promise<never>;
  /** 取到凭据后、交出去之前再确认一次授权仍然有效。 */
  assertCurrent?(): Promise<void>;
  /** 有值时由宿主执行，凭据不交给 Agent 的进程。 */
  command?: string[];
  delegationId?: string;
  /** 不由宿主执行时，提供方对命令的解析；签发前后两次核对权限用同一个结果。 */
  resolved?: Promise<CredentialResolvedCommand | undefined>;
  /** 登录失效提醒的编号；重新可用后清掉，下次失效才会再提醒。 */
  noticeId?: string;
}
/** 一个会话受到的约束：权限档案和按类别确认。两者都返回给人看的拒绝原因，允许时返回空。 */
export interface CredentialBoundary {
  /** 直接拒绝的原因。名单里的写法见 externalOperationName。 */
  denied(operation: OperationContent): string | undefined;
  /** 这次操作要不要指定的人确认。 */
  needsApproval(operation: OperationContent): boolean;
  /** 已经批准过这一次就放行，否则发确认卡并返回原因。useId 相同视为同一次执行，再问一次就是按当前规则复核。 */
  approve(operation: OperationContent, useId: string): Promise<string | undefined>;
}
/** 单个参数写成 shell 能原样读回的样子，给确认人看，也用来匹配按命令写的规则。 */
const shellWord = (value: string) => /^[A-Za-z0-9_@%+:,./-][A-Za-z0-9_@%+=:,./-]*$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
export interface CredentialServiceDeps {
  host: Pick<PluginHost, 'credentialProviders' | 'resolveBinding' | 'bindings'>;
  config: ConfigRepository;
  turns: Pick<CredentialTurns, 'resolve'>;
  grants: CredentialGrants;
  identity: CredentialAuthorizationDeps['identity'];
  notify: CredentialAuthorizationDeps['notify'];
  log: { warn(details: Record<string, unknown>, message: string): void };
  /** 机器人现有准入：这个人在这个聊天里还能不能使用机器人。 */
  canUseBot(target: { appId: string; chatId: string; chatType: 'group' | 'p2p' }, openId: string): Promise<boolean>;
  personName(person: CredentialRequester): Promise<string | undefined>;
  /** 会话没有绑定权限档案和确认规则时返回 undefined，不多做任何检查。 */
  boundary?(turn: CredentialTurn, presented: string | undefined): Promise<CredentialBoundary | undefined>;
  /** 任务是否还没有结局。 */
  taskOpen(taskId: string): boolean;
  useLimit?: number;
  timeoutMs?: number;
  commandTimeoutMs?: number;
  now?: () => number;
}
/** 由宿主执行完的结果；info 说明应谁的要求、用谁的身份。 */
export interface HostedCredentialResult { hosted: { exitCode: number; stdout: string; stderr: string; timedOut?: boolean; info: Record<string, unknown> } }
/** cwd 是 Agent 执行命令的目录，只在命令由 Agent 那边执行时有意义。 */
export interface CredentialRunInput { provider: string; access: 'read' | 'write'; command?: string[]; hosted?: boolean; cwd?: string }
export interface IssuedCredential { useId: string; env: Record<string, string>; publicEnv: Record<string, string>; clear: string[] }

/**
 * 按本轮请求人签发外部凭据。宿主不缓存凭据：每次命令都重新核实轮次并向提供方取一次，
 * 只交给发起请求的那个命令进程，命令或本轮结束即通知提供方作废。
 */
export class PluginCredentialService {
  readonly authorizations: CredentialAuthorizations;
  readonly delegations: CredentialDelegations;
  private readonly live = new Map<string, LiveUse>();
  private readonly locks = new Map<string, Promise<unknown>>();
  /** 近期签发给请求人的凭据摘要与归属：提供方缓存串了人时拦下。 */
  private readonly owners = new Map<string, { grantId: string; expiresAt: number }>();
  private readonly now: () => number;
  constructor(private readonly deps: CredentialServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.delegations = new CredentialDelegations(deps.config, deps.grants, this.now, async ({ provider, bindingId }) => {
      const target = await this.savedBinding(provider, bindingId);
      return target && credentialConfigDigest(target.entry.declaration, target.binding);
    });
    this.authorizations = new CredentialAuthorizations({ grants: deps.grants, delegations: this.delegations, identity: deps.identity, notify: deps.notify, now: this.now,
      binding: (entry, bindingId, scope) => this.currentBinding(entry, scope, bindingId), call: (entry, stage, work) => this.call(entry, stage, work) });
  }

  private async call<T>(entry: RegisteredCredentialProvider, stage: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timedOut = false;
    try {
      return await withTimeout(Promise.resolve().then(() => work(controller.signal)), this.deps.timeoutMs ?? 20_000, () => { timedOut = true; controller.abort(); return new Error('timeout'); });
    } catch {
      // 插件抛出的内容可能带凭据，只记阶段。
      this.deps.log.warn({ provider: entry.id, stage, timedOut }, '外部凭据提供方调用失败');
      throw failure(timedOut ? '外部系统没有在限定时间内响应，请稍后重试。' : undefined);
    }
  }

  private async currentBinding(entry: RegisteredCredentialProvider, scope: PluginBindingScope, expected?: string): Promise<PluginBindingContext> {
    let binding: PluginBindingContext | undefined;
    try { binding = await this.deps.host.resolveBinding(entry.plugin, scope); }
    catch { throw new RuntimeError('CREDENTIAL_PROVIDER_DISABLED', `管理员停用了「${entry.declaration.displayName}」，或它的配置不完整。`, 403); }
    if (!binding || this.deps.host.credentialProviders.get(entry.id, scope) !== entry) throw new RuntimeError('CREDENTIAL_PROVIDER_DISABLED', `管理员还没有在这里启用「${entry.declaration.displayName}」。`, 403);
    if (expected && binding.bindingId !== expected) throw new RuntimeError('CREDENTIAL_PROVIDER_DISABLED', `「${entry.declaration.displayName}」的配置已经变化，请重新执行。`, 409);
    return binding;
  }

  /** 不在某一轮里时，按绑定编号读出提供方和它现在的配置；停用、卸载或配置不完整时没有。 */
  private async savedBinding(provider: string, bindingId: string): Promise<{ entry: RegisteredCredentialProvider; binding: PluginBindingContext } | undefined> {
    const saved = this.deps.host.bindings.get(bindingId), scope = saved && { botAppId: saved.botAppId, chatId: saved.chatId, cwd: saved.workspaceRoot };
    const entry = scope && this.deps.host.credentialProviders.get(provider, scope);
    const binding = entry && await this.currentBinding(entry, scope, bindingId).catch(() => undefined);
    return binding && { entry, binding };
  }

  private scope(turn: CredentialTurn): PluginBindingScope { return { botAppId: turn.botAppId, chatId: turn.bindingChatId ?? turn.chatId, cwd: turn.workspaceRoot }; }

  private select(id: string, turn: CredentialTurn): RegisteredCredentialProvider {
    const entry = this.deps.host.credentialProviders.get(id, this.scope(turn));
    if (!entry) throw new RuntimeError('CREDENTIAL_PROVIDER_NOT_FOUND', '这里没有这个外部系统，用 credential list 查看可用的名字。', 404);
    return entry;
  }

  /** 管理员为这个绑定写明的「每类操作用谁的身份」；没有写时按清单的读写模式。 */
  private policy(entry: RegisteredCredentialProvider, binding: PluginBindingContext): CredentialPolicy | undefined {
    const saved = this.deps.host.bindings.get(binding.bindingId);
    if (saved?.revision !== binding.revision) throw new RuntimeError('CREDENTIAL_PROVIDER_DISABLED', `「${entry.declaration.displayName}」的配置刚刚变化，请重新执行。`, 409);
    return own(saved.credentials) && Object.hasOwn(saved.credentials, entry.provider.id) ? saved.credentials[entry.provider.id] : undefined;
  }

  async issue(token: string | undefined, presented: string | undefined, input: CredentialRunInput): Promise<IssuedCredential | HostedCredentialResult> {
    return this.issueFor(await this.deps.turns.resolve(token, presented), presented, input);
  }

  /**
   * 有人点了宿主发的卡片，由宿主执行一条写入命令。没有 Agent 轮次，操作人来自飞书的卡片回调；
   * 身份规则、资源白名单、权限档案、类别确认、执行和审计与 Agent 的 --hosted 命令是同一条路，删除和改结构一律不执行。
   */
  async runForOperator(input: { provider: string; command: string[]; operator: CredentialRequester; origin: { chatId: string; chatType: 'group' | 'p2p' }; bindingChatId: string; reference: string; assertCurrent(): Promise<void> }) {
    const { operator, origin, reference } = input;
    const turn: CredentialTurn = { sessionId: 'followup', runId: reference, taskId: reference, attemptId: reference, botAppId: operator.appId, chatId: origin.chatId, chatType: origin.chatType, bindingChatId: input.bindingChatId, workspaceRoot: '' };
    const result = await this.issueFor({ turn, requester: { appId: operator.appId, openId: operator.openId }, assertCurrent: input.assertCurrent }, undefined,
      { provider: input.provider, access: 'write', command: input.command, hosted: true }, ['write']);
    if (!('hosted' in result)) throw new RuntimeError('CREDENTIAL_NOT_HOSTED', '这个外部系统不支持在卡片上直接写入，没有写入。', 409);
    return result.hosted;
  }

  private async issueFor(authority: CredentialAuthority, presented: string | undefined, input: CredentialRunInput, kinds?: Array<'read' | 'write' | 'restricted'>): Promise<IssuedCredential | HostedCredentialResult> {
    const { turn, requester } = authority;
    const entry = this.select(input.provider, turn);
    const use: CredentialUse = { id: credentialUseId(this.now()), provider: entry.id, displayName: entry.declaration.displayName, access: input.access,
      ...(requester ? { requesterOpenId: requester.openId } : {}), ...(authority.automated ? { automated: true } : {}),
      appId: turn.botAppId, chatId: turn.chatId, sessionId: turn.sessionId, taskId: turn.taskId, attemptId: turn.attemptId,
      result: 'issued', startedAt: new Date(this.now()).toISOString() };
    let live: LiveUse | undefined, plan: CredentialPlan, issued: Awaited<ReturnType<PluginCredentialService['obtain']>>;
    try {
      const binding = await this.currentBinding(entry, this.scope(turn));
      const policy = this.policy(entry, binding);
      if (!policy && input.hosted) throw new RuntimeError('CREDENTIAL_NOT_HOSTED', `「${entry.declaration.displayName}」不由宿主执行，请去掉 --hosted。`, 400);
      plan = policy ? await this.planOperation(entry, binding, policy, authority, input.command ?? [], use, kinds)
        : this.planIdentity(entry, binding, authority, use.identity = credentialIdentityFor(credentialIdentityMode(entry, binding), input.access), input.access);
      const { source } = plan, grantId = 'grantId' in source ? source.grantId : undefined;
      const checkBoundary = () => this.checkBoundary(entry, binding, plan, authority, presented, input, use);
      await checkBoundary();
      const work = () => this.obtain(entry, binding, plan);
      issued = await (grantId ? serialByKey(this.locks, grantId, work) : work());
      live = { use, entry, binding, env: issued.env, controller: new AbortController(), ...(grantId ? { grantId } : {}), ...(plan.delegationId ? { delegationId: plan.delegationId } : {}) };
      if (plan.noticeId && await this.deps.config.get(noticePrefix + plan.noticeId)) await this.deps.config.set(noticePrefix + plan.noticeId, '');
      await saveCredentialUse(this.deps.config, use);
      const { grantVersion } = issued;
      const assertUnchanged = async () => {
        if ((await this.currentBinding(entry, this.scope(turn), binding.bindingId)).revision !== binding.revision) throw new RuntimeError('CREDENTIAL_PROVIDER_DISABLED', `「${entry.declaration.displayName}」的配置刚刚变化，请重新执行。`, 409);
        const grant = grantId ? await this.deps.grants.get(grantId) : undefined;
        if (grantId && (grant?.status !== 'active' || grant.version !== grantVersion)) throw new RuntimeError('CREDENTIAL_REVOKED', '本人授权刚刚被撤销或更新。', 403);
        await plan.assertCurrent?.();
      };
      // 等外部系统答复期间，权限档案或确认规则可能收紧了。核对它们可能要等一会儿，所以前后各确认一次配置和授权。
      await assertUnchanged();
      await checkBoundary();
      await assertUnchanged();
      await authority.assertCurrent();
      rememberTemporarySecrets(Object.values(issued.env), Math.min(issued.expiresAt ?? this.now() + maxLifetimeMs, this.now() + maxLifetimeMs));
      this.live.set(use.id, live);
    } catch (error) {
      const known = error instanceof RuntimeError ? error : undefined;
      if (live) await this.release(live);
      await saveCredentialUse(this.deps.config, { ...use, result: 'refused', code: known?.code ?? 'CREDENTIAL_UNAVAILABLE', finishedAt: new Date(this.now()).toISOString() });
      throw error;
    }
    return plan.command ? this.execute(live, plan.command, issued.publicEnv) : { useId: use.id, env: issued.env, publicEnv: issued.publicEnv, clear: entry.declaration.env };
  }

  private async execute(live: LiveUse, command: string[], publicEnv: Record<string, string>): Promise<HostedCredentialResult> {
    const { use } = live;
    let result: Awaited<ReturnType<typeof runGuardedCommand>>;
    try { result = await runGuardedCommand(command, pluginHookEnvironment({ ...publicEnv, ...live.env }), Object.values(live.env), { signal: live.controller.signal, timeoutMs: this.deps.commandTimeoutMs ?? 60_000 }); }
    catch (error) {
      const tooLong = (error as NodeJS.ErrnoException).code === 'E2BIG';
      if (this.live.has(use.id)) await this.settle(live, { result: 'failed' });
      throw new RuntimeError('CREDENTIAL_COMMAND_FAILED', tooLong ? '命令参数太长，没有执行。请分几次写入。' : '命令没能启动，没有执行。请联系管理员检查插件。', tooLong ? 400 : 502);
    }
    // 124 是超时的惯用退出码：命令自己先超时、说不清外部系统有没有执行时也用它。
    const timedOut = result.timedOut || result.exitCode === 124;
    // 执行期间本轮结束、授权被撤销或停服时，这次使用已经结算并中止了命令。
    if (!this.live.has(use.id)) throw new RuntimeError('CREDENTIAL_COMMAND_STOPPED', '执行中途这一轮结束了，或授权被撤销，命令已中止，结果未知。先到外部系统核对，不要直接重试。', 409);
    await this.settle(live, { result: result.exitCode === 0 ? 'succeeded' : 'failed', exitCode: result.exitCode });
    return { hosted: { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, ...(timedOut ? { timedOut: true } : {}), info: {
      requester: use.requesterOpenId ? { openId: use.requesterOpenId, ...(use.requesterName ? { name: use.requesterName } : {}) } : '自动触发，没有请求人', ...(use.contributors?.length ? { contributors: use.contributors } : {}),
      identity: use.identity, ...(use.actingAs ? { actingAs: use.actingAs } : {}), operation: use.operation!.label, resources: use.resources!,
      ...(timedOut ? { warning: '命令超时或没有得到明确答复，结果未知。先到外部系统核对，不要直接重试。' } : {}) } } };
  }

  /**
   * 权限档案和按类别确认，在取凭据之前判断。`--hosted` 免去的是工具审批，不是这一步。
   * 不带约束的会话直接通过；其他检查都过了才发确认卡，免得批准之后才发现做不了。
   */
  private async checkBoundary(entry: RegisteredCredentialProvider, binding: PluginBindingContext, plan: CredentialPlan, authority: CredentialAuthority, presented: string | undefined, input: CredentialRunInput, use: CredentialUse): Promise<void> {
    const { displayName, operations } = entry.declaration, args = input.command ?? [];
    let boundary: CredentialBoundary | undefined;
    try { boundary = await this.deps.boundary?.(authority.turn, presented); }
    catch (error) { throw new RuntimeError('CREDENTIAL_BOUNDARY_DENIED', error instanceof RuntimeError ? error.message : '权限检查出错，按拒绝处理。没有执行。', 403); }
    if (!boundary) return;
    if (!args.length) throw new RuntimeError('CREDENTIAL_COMMAND_UNRECOGNIZED', '没有写明要执行的命令，没有执行。', 400);
    // 不由宿主执行的命令也尽量解析出操作和资源；解析不了就按判断不出类别处理。
    const resolved = plan.command ? { operation: use.operation!.id, resources: use.resources! } : operations && entry.provider.resolveCommand
      ? await (plan.resolved ??= this.call(entry, 'resolveCommand', async signal => this.validCommand(operations, await entry.provider.resolveCommand!({ binding, signal, args: Object.freeze([...args]) }))).catch(() => undefined)) : undefined;
    const name = externalOperationName(entry.id, resolved?.operation);
    const command = args.map(shellWord).join(' ');
    const external = { systemId: entry.id, system: displayName, ...(resolved ? { operation: { id: resolved.operation, label: operations![resolved.operation]!.label } } : {}), resources: resolved?.resources ?? [],
      identity: { kind: use.identity!, label: '' }, command, declared: Object.keys(operations ?? {}) };
    const target = { bindingId: binding.bindingId, bindingRevision: binding.revision, resources: external.resources };
    const operation: OperationContent = { kind: 'tool', name, text: `credential run ${entry.id}${plan.command ? ' --hosted' : input.access === 'write' ? ' --write' : ''} -- ${command}`, cwd: plan.command ? '' : input.cwd ?? '',
      ...(resolved ? { category: resolved.operation } : {}), external, target };
    const denied = boundary.denied(operation);
    if (denied) throw new RuntimeError('CREDENTIAL_BOUNDARY_DENIED', denied, 403);
    if (!boundary.needsApproval(operation)) return;
    // 本人还没授权时先请本人授权，不让确认人批准一件做不成的事。
    if ('grantId' in plan.source && !await this.usableGrant(entry, binding, plan.source)) await plan.missing();
    await authority.assertCurrent();
    const reason = await boundary.approve({ ...operation, external: { ...external, identity: await this.describeIdentity(use, authority) } }, use.id);
    if (reason) throw new RuntimeError('CREDENTIAL_APPROVAL_REQUIRED', reason, 403);
  }
  private async describeIdentity(use: CredentialUse, { requester }: CredentialAuthority): Promise<NonNullable<OperationContent['external']>['identity']> {
    const shown = (label: string, name?: string) => name ? `${label}（${name}）` : label;
    if (use.identity === 'owner' || use.identity === 'delegate') return { kind: use.identity, openId: use.actingAs!.openId, label: shown(use.identity === 'owner' ? '机器主人' : '授权代写的人', use.actingAs!.name ?? use.actingAs!.openId) };
    if (use.identity === 'requester') return { kind: 'requester', openId: requester!.openId, label: shown('请求人本人', await this.personName(requester!)) };
    return { kind: 'bot', label: '机器人账号' };
  }

  /** 机器人账号或请求人本人。 */
  private planIdentity(entry: RegisteredCredentialProvider, binding: PluginBindingContext, authority: CredentialAuthority, identity: 'bot' | 'requester', access: 'read' | 'write'): CredentialPlan {
    if (identity === 'bot') return { source: { identity }, access, missing: async () => { throw failure('机器人账号的凭据不可用，请联系管理员检查插件配置。'); } };
    const person = authority.requester;
    if (!person) throw new RuntimeError('CREDENTIAL_REQUESTER_REQUIRED', `「${entry.declaration.displayName}」的这个操作只能用请求人本人的身份。${authority.refusal}`, 403);
    const grantId = credentialGrantId(entry.id, binding.bindingId, person);
    return { source: { identity, person, grantId }, access, missing: () => this.requireAuthorization(entry, binding, authority, grantId) };
  }

  /** 解析命令并按管理员写明的规则选定唯一一种身份；任何一步对不上都拒绝，不换另一种身份再试。 */
  private async planOperation(entry: RegisteredCredentialProvider, binding: PluginBindingContext, policy: CredentialPolicy, authority: CredentialAuthority, args: string[], use: CredentialUse, kinds?: Array<'read' | 'write' | 'restricted'>): Promise<CredentialPlan> {
    const { turn, requester } = authority, { displayName, operations = {} } = entry.declaration;
    const resolved = args.length ? await this.call(entry, 'resolveCommand', async signal => this.validCommand(operations, await entry.provider.resolveCommand!({ binding, signal, args: Object.freeze([...args]) }))) : undefined;
    if (!resolved) throw new RuntimeError('CREDENTIAL_COMMAND_UNRECOGNIZED', `无法确定这条命令要对「${displayName}」的哪个资源做什么，没有执行。请按用法只写一条完整命令，不要加其他参数、环境变量或 shell。`, 400);
    const { label, kind } = operations[resolved.operation]!;
    use.access = kind === 'read' ? 'read' : 'write'; use.operation = { id: resolved.operation, label }; use.resources = resolved.resources;
    if (kinds && !kinds.includes(kind)) throw new RuntimeError('CREDENTIAL_OPERATION_DENIED', `这里只允许新增和修改，不能对「${displayName}」执行「${label}」。`, 403);
    const identity = Object.hasOwn(policy.operations, resolved.operation) ? policy.operations[resolved.operation]! : undefined;
    if (!identity) throw new RuntimeError('CREDENTIAL_OPERATION_DENIED', `管理员没有开放对「${displayName}」的「${label}」，没有执行。`, 403);
    use.identity = identity;
    if (requester) { const name = await this.personName(requester); if (name) use.requesterName = name; }
    if (identity === 'bot' || identity === 'requester') return { ...this.planIdentity(entry, binding, authority, identity, use.access), command: resolved.command };

    const delegation = identity === 'delegate' ? await this.delegations.find({ bindingId: binding.bindingId, provider: entry.id }, resolved.operation, resolved.resources) : undefined;
    if (identity === 'delegate' && !delegation) throw new RuntimeError('CREDENTIAL_DELEGATION_REQUIRED', `「${displayName}」的 ${resolved.resources.join('、')} 没有人授权代写「${label}」，没有执行。需要有权限的人本人让机器人发起授权。`, 403);
    const range = delegation ?? policy.owner!, person: CredentialRequester = { appId: turn.botAppId, openId: range.openId };
    if (!delegation && !policy.owner!.enabled) throw new RuntimeError('CREDENTIAL_DELEGATION_DISABLED', `机器主人已停用对「${displayName}」的代写，没有执行。`, 403);
    if (delegation && this.delegations.expired(delegation)) throw new RuntimeError('CREDENTIAL_DELEGATION_EXPIRED', `对「${displayName}」的代写授权已到期，没有执行。需要授权人本人重新确认。`, 403);
    // 机器主人的身份和范围是固定的，插话的人借不到别人的授权，所以多人补充时照常执行，但每个人都要核实。
    const origin = identity === 'owner' && authority.mixed ? await this.assertContributors(authority.mixed, turn, use) : authority;
    if (!origin.requester && !(origin.automated && range.allowAutomated)) throw new RuntimeError('CREDENTIAL_REQUESTER_REQUIRED', `代写要能确认是谁提出的，没有执行。${origin.refusal ?? authority.refusal}`, 403);
    if (range.chats && !range.chats.includes(turn.chatId)) throw new RuntimeError('CREDENTIAL_CHAT_DENIED', `「${displayName}」的代写没有对这个聊天开放，没有执行。`, 403);
    const outside = resolved.resources.filter(resource => !range.resources.includes(resource));
    if (outside.length) throw new RuntimeError('CREDENTIAL_RESOURCE_DENIED', `${outside.join('、')} 不在「${displayName}」的代写范围内，没有执行。`, 403);
    if (delegation && !await this.deps.canUseBot({ appId: turn.botAppId, chatId: delegation.chatId, chatType: delegation.chatType }, delegation.openId).catch(() => false)) {
      throw new RuntimeError('CREDENTIAL_DELEGATOR_UNAVAILABLE', `授权人已不能使用这个机器人，对「${displayName}」的代写停止，没有执行。`, 403);
    }
    const name = await this.personName(person);
    use.actingAs = { openId: person.openId, ...(name ? { name } : {}) };
    const noticeId = delegation ? `delegation.${delegation.id}` : `owner.${binding.bindingId}.${entry.provider.id}`;
    return { access: use.access, command: resolved.command, noticeId, missing: () => this.reportLostLogin(entry, noticeId, person, Boolean(delegation)),
      source: delegation ? { identity: 'requester', person, grantId: credentialGrantId(entry.id, binding.bindingId, person), grantVersion: delegation.grantVersion } : { identity: 'owner' },
      ...(delegation ? { delegationId: delegation.id, assertCurrent: async () => {
        const latest = await this.delegations.get(delegation.id);
        if (latest?.status !== 'active' || latest.createdAt !== delegation.createdAt || this.delegations.expired(latest)) throw new RuntimeError('CREDENTIAL_REVOKED', '代写授权刚刚被撤销或修改，没有执行。', 403);
      } } : {}) };
  }

  /** 中途补充的人必须都是能核实、且仍能使用机器人的真人；审计里和原请求人分开记。 */
  private async assertContributors(mixed: NonNullable<CredentialAuthority['mixed']>, turn: CredentialTurn, use: CredentialUse) {
    if (mixed.requester) { use.requesterOpenId = mixed.requester.openId; const name = await this.personName(mixed.requester); if (name) use.requesterName = name; }
    if (mixed.automated) use.automated = true;
    use.contributors = await Promise.all(mixed.contributors.map(person => this.named(person)));
    if (mixed.unverified) throw new RuntimeError('CREDENTIAL_CONTRIBUTOR_DENIED', '这一轮并入的插话里，有人无法核实是真人本人发出的，没有执行。请需要操作的人单独发一条新消息。', 403);
    for (const person of mixed.contributors) {
      if (!await this.deps.canUseBot({ appId: turn.botAppId, chatId: turn.chatId, chatType: turn.chatType }, person.openId).catch(() => false)) {
        throw new RuntimeError('CREDENTIAL_CONTRIBUTOR_DENIED', '这一轮并入的插话里，有人没有这个机器人的使用权，没有执行。请有权限的人单独发一条新消息。', 403);
      }
    }
    return { requester: mixed.requester, automated: mixed.automated, refusal: mixed.requester ? undefined : '这一轮最初的请求人无法核实，或由定时、自动触发。' };
  }

  /** 提供方的解析结果本身也要合规：类别已声明、资源是精确标识、可执行文件是绝对路径。 */
  private validCommand(operations: NonNullable<RegisteredCredentialProvider['declaration']['operations']>, raw: unknown): CredentialResolvedCommand | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (!own(raw) || typeof raw.operation !== 'string' || !Object.hasOwn(operations, raw.operation)) throw new Error();
    const { resources, command } = raw;
    if (!Array.isArray(resources) || !resources.length || resources.length > 20 || resources.some(item => !credentialResourceSchema.safeParse(item).success)) throw new Error();
    if (!Array.isArray(command) || !command.length || command.some(item => typeof item !== 'string' || item.includes('\0')) || !isAbsolute(command[0])) throw new Error();
    return { operation: raw.operation, resources: [...new Set(resources as string[])], command: [...command as string[]] };
  }

  /** 登录失效时私信身份所有者一次；恢复之前不重复，也不让 Agent 在群里反复说。 */
  private async reportLostLogin(entry: RegisteredCredentialProvider, id: string, person: CredentialRequester, delegated: boolean): Promise<never> {
    await serialByKey(this.locks, `notice.${id}`, async () => {
      if (await this.deps.config.get(noticePrefix + id)) return;
      const text = `机器人不能再用你的身份操作「${entry.declaration.displayName}」：${delegated ? '你的登录或授权已失效。需要继续代写时，请私聊机器人，让它重新发起代写授权。' : '这台机器上你的登录已失效。请在机器上重新登录，之后会自动恢复。'}在恢复之前，相关操作都会被拒绝，不会再次提醒。`;
      await this.deps.config.set(noticePrefix + id, new Date(this.now()).toISOString());
      try { await this.deps.notify(person, text, `credential_lost_${credentialUseId(this.now()).slice(-32)}`); }
      catch { await this.deps.config.set(noticePrefix + id, ''); this.deps.log.warn({ provider: entry.id }, '登录失效说明没能私信给身份所有者'); }
    });
    throw new RuntimeError('CREDENTIAL_IDENTITY_LOGIN_EXPIRED', `代写使用的身份登录已失效，没有执行。已通知身份所有者本人，恢复之前不要重试，也不要反复提示。`, 403);
  }

  private async named(person: CredentialRequester) {
    const name = await this.personName(person);
    return { openId: person.openId, ...(name ? { name } : {}) };
  }
  private readonly names = new Map<string, { name?: string; until: number }>();
  /** 只用于审计和展示；查不到就显示 open_id，不影响执行。 */
  private async personName({ appId, openId }: CredentialRequester): Promise<string | undefined> {
    const key = `${appId} ${openId}`, cached = this.names.get(key);
    if (cached && cached.until > this.now()) return cached.name;
    const name = (await withTimeout(Promise.resolve().then(() => this.deps.personName({ appId, openId })), 2_000).catch(() => undefined))?.replace(/\s+/g, ' ').trim().slice(0, 60) || undefined;
    if (this.names.size > 1_000) this.names.clear();
    this.names.set(key, { name, until: this.now() + (name ? 60 : 1) * 60_000 });
    return name;
  }

  /** 这份个人授权此刻能用时返回它。没有了、签发后外部系统换了，或代写确认之后本人换了授权，都算不能用，由它派生的代写一并停用。 */
  private async usableGrant(entry: RegisteredCredentialProvider, binding: PluginBindingContext, { person, grantId, grantVersion }: CredentialSource & { identity: 'requester' }): Promise<LoadedCredentialGrant | undefined> {
    const loaded = await this.deps.grants.load(grantId), owner = { provider: entry.id, bindingId: binding.bindingId, ...person };
    if (!loaded) { await this.delegations.endWith(owner); return undefined; }
    const { version, configDigest } = loaded.record;
    if (configDigest !== credentialConfigDigest(entry.declaration, binding)) {
      // 先确认手里的配置是最新的，免得误删刚按新配置签发的授权。旧授权只在本地删除，不发给新地址。
      this.policy(entry, binding);
      await this.deps.grants.revoke(grantId); await this.delegations.endWith(owner);
      return undefined;
    }
    if (grantVersion !== undefined && grantVersion !== version) { await this.delegations.endWith(owner, version); return undefined; }
    return loaded;
  }

  private async obtain(entry: RegisteredCredentialProvider, binding: PluginBindingContext, { source, access, missing, command }: CredentialPlan) {
    const personal = source.identity === 'requester';
    const loaded = personal ? await this.usableGrant(entry, binding, source) : undefined;
    if (personal && !loaded) return missing();
    const result = await this.call(entry, 'issue', async signal => this.validIssue(entry, source.identity,
      await entry.provider.issue({ binding, signal, access, ...(personal ? { identity: 'requester' as const, requester: source.person, grant: loaded!.grant } : { identity: source.identity }) })));
    if (result === 'authorization_required') {
      if (personal) { await this.deps.grants.revoke(source.grantId); await this.delegations.endWith(loaded!.record); }
      return missing();
    }
    if (personal && loaded) {
      const { grantId } = source;
      const digest = createHash('sha256').update(JSON.stringify(Object.entries(result.env).sort(([a], [b]) => a < b ? -1 : 1))).digest('hex');
      for (const [id, item] of this.owners) if (item.expiresAt <= this.now()) this.owners.delete(id);
      const owner = this.owners.get(digest);
      if (owner && owner.grantId !== grantId) {
        this.deps.log.warn({ provider: entry.id }, '外部凭据提供方把同一份凭据给了不同的请求人，已拒绝');
        throw failure('外部系统返回的凭据属于另一个人，已拒绝使用。请联系管理员检查插件。');
      }
      this.owners.set(digest, { grantId, expiresAt: result.expiresAt! });
      // 刷新令牌可能已在外部系统轮换，先存下再做其余检查，否则这份授权会丢。
      if (result.grant !== undefined && !this.deps.grants.rotate(loaded, result.grant)) throw new RuntimeError('CREDENTIAL_REVOKED', '本人授权刚刚被撤销或更新，请重新执行。', 409);
    }
    return { ...result, ...(loaded ? { grantVersion: loaded.record.version } : {}) };
  }

  private async requireAuthorization(entry: RegisteredCredentialProvider, binding: PluginBindingContext, authority: CredentialAuthority, grantId: string): Promise<never> {
    // 停止或换人之后不再打扰原请求人。
    await authority.assertCurrent();
    await this.authorizations.request(entry, binding.bindingId, grantId, this.scope(authority.turn), authority.requester!);
    throw new RuntimeError('CREDENTIAL_AUTHORIZATION_REQUIRED', `请求人还没有授权「${entry.declaration.displayName}」，命令没有执行。已私信本人授权说明。`, 403);
  }

  private validIssue(entry: RegisteredCredentialProvider, identity: CredentialSource['identity'], raw: unknown) {
    const personal = identity === 'requester';
    if (own(raw) && raw.status === 'authorization_required') return 'authorization_required' as const;
    if (!own(raw) || raw.status !== 'issued' || !own(raw.env) || raw.publicEnv !== undefined && !own(raw.publicEnv)) throw new Error();
    const allowed = new Set(entry.declaration.env), env = Object.entries(raw.env), open = Object.entries(raw.publicEnv ?? {});
    // 太短的值没法可靠地从输出里抹掉。
    // 机器主人的登录可以由命令自己从本机读取，这时没有要注入的值。
    if (!env.length && identity !== 'owner' || env.some(([name, value]) => !allowed.has(name) || typeof value !== 'string' || value.trim().length < 8 || value.length > 16_000 || value.includes('\0'))) throw new Error();
    if (open.some(([name, value]) => !allowed.has(name) || Object.hasOwn(raw.env as object, name) || typeof value !== 'string' || value.length > 4_000 || value.includes('\0'))) throw new Error();
    const { expiresAt, grant } = raw;
    if (expiresAt === undefined ? personal : typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= this.now() || expiresAt > this.now() + maxLifetimeMs) throw new Error();
    if (grant !== undefined && (!personal || grant === null || JSON.stringify(grant).length > 32_000)) throw new Error();
    return { env: Object.fromEntries(env) as Record<string, string>, publicEnv: Object.fromEntries(open) as Record<string, string>,
      ...(expiresAt === undefined ? {} : { expiresAt: expiresAt as number }), ...(grant === undefined ? {} : { grant: grant as JsonValue }) };
  }

  private async release(live: LiveUse) {
    this.live.delete(live.use.id);
    if (!live.entry.provider.release) return;
    await this.call(live.entry, 'release', signal => live.entry.provider.release!({ binding: live.binding, signal, env: Object.freeze({ ...live.env }) })).catch(() => undefined);
  }

  /** 命令结束时由同一轮的命令进程回报；编号对不上或已处理过都不改记录。 */
  async finish(token: string | undefined, presented: string | undefined, id: string, exitCode: number): Promise<void> {
    const { turn } = await this.deps.turns.resolve(token, presented);
    const live = this.live.get(id);
    if (!live || live.use.attemptId !== turn.attemptId) return;
    await this.settle(live, { result: exitCode === 0 ? 'succeeded' : 'failed', exitCode });
  }
  private async settle(live: LiveUse, outcome: Pick<CredentialUse, 'result' | 'exitCode'>) {
    this.live.delete(live.use.id);
    live.controller.abort();
    await saveCredentialUse(this.deps.config, { ...live.use, ...outcome, finishedAt: new Date(this.now()).toISOString() });
    await this.release(live);
  }
  /** 本轮结束或停止：还没回报的凭据一律作废。 */
  async taskSettled(taskId: string): Promise<void> {
    await Promise.all([...this.live.values()].filter(live => live.use.taskId === taskId).map(live => this.settle(live, { result: 'unreported' })));
  }
  /** 审计只留最近的固定条数；正在使用、或任务还没结束（结果卡还要读）的不动。 */
  async pruneUses(): Promise<number> {
    return pruneCredentialUses(this.deps.config, use => this.live.has(use.id) || this.deps.taskOpen(use.taskId), this.now(), this.deps.useLimit);
  }
  /** 停服时尽量通知作废，但不拖住退出。 */
  async close(): Promise<void> {
    await withTimeout(Promise.all([...this.live.values()].map(live => this.settle(live, { result: 'unreported' }))), 3_000).catch(() => undefined);
  }

  async list(token?: string, presented?: string) {
    const { turn, requester, refusal, mixed } = await this.deps.turns.resolve(token, presented);
    const mine = (item: { appId: string; openId: string }) => item.appId === requester?.appId && item.openId === requester.openId;
    const grants = (await this.deps.grants.active()).filter(mine);
    const providers: Array<Record<string, unknown> & { id: string }> = [];
    for (const entry of this.deps.host.credentialProviders.list(this.scope(turn))) {
      const binding = await this.currentBinding(entry, this.scope(turn)).catch(() => undefined);
      if (!binding) continue;
      const policy = this.policy(entry, binding);
      const mode = credentialIdentityMode(entry, binding);
      const record = grants.find(item => item.id === (requester && credentialGrantId(entry.id, binding.bindingId, requester)) && item.configDigest === credentialConfigDigest(entry.declaration, binding));
      const personal = policy ? Object.values(policy.operations).some(identity => identity === 'requester' || identity === 'delegate') : mode !== 'bot';
      providers.push({ id: entry.id, name: entry.declaration.displayName, description: entry.declaration.description,
        ...(policy ? { hosted: true, operations: Object.entries(policy.operations).map(([id, identity]) => ({ id, label: entry.declaration.operations?.[id]?.label ?? id, identity })),
          ...(policy.owner ? { ownerResources: policy.owner.enabled ? policy.owner.resources : [] } : {}),
          ...(Object.values(policy.operations).includes('delegate') ? { delegatedResources: [...new Set((await this.delegations.list()).filter(item => item.bindingId === binding.bindingId && item.provider === entry.id && !this.delegations.expired(item)).flatMap(item => item.resources))] } : {}) }
          : { read: credentialIdentityFor(mode, 'read'), write: credentialIdentityFor(mode, 'write') }),
        ...(personal ? { authorized: Boolean(record) } : {}),
        // 外部账号名只在私聊里给，群里不展示。
        ...(record?.account && turn.chatType === 'p2p' ? { account: record.account } : {}) });
    }
    const others = grants.filter(record => !providers.some(item => item.id === record.provider)).map(record => ({ id: record.provider, name: record.displayName }));
    const delegations = (await this.delegations.list()).filter(mine).map(({ id, provider, resources, operations, expiresAt }) => ({ id, provider, resources, operations: operations.map(item => item.label), expiresAt }));
    const name = requester && await this.personName(requester);
    const askedBy = mixed && { ...(mixed.requester ? { requester: await this.named(mixed.requester) } : {}), contributors: await Promise.all(mixed.contributors.map(person => this.named(person))) };
    return { ...(askedBy ? { askedBy } : {}), requester: requester ? { openId: requester.openId, ...(name ? { name } : {}) } : { unavailable: refusal }, providers,
      ...(delegations.length ? { myDelegations: delegations } : {}), ...(others.length ? { otherAuthorizations: others } : {}) };
  }

  /** 请求人为自己的身份发起代写授权；只发私信，本人在授权页确认后才生效。 */
  async requestDelegation(token: string | undefined, presented: string | undefined, input: { provider: string; resources: string[]; operations?: string[]; restricted?: string[]; days: number; chats?: string[]; allowAutomated: boolean }) {
    const authority = await this.deps.turns.resolve(token, presented), { turn, requester } = authority;
    if (!requester) throw new RuntimeError('CREDENTIAL_REQUESTER_REQUIRED', `只有本人能授权别人用自己的身份。${authority.refusal}`, 403);
    const entry = this.select(input.provider, turn), binding = await this.currentBinding(entry, this.scope(turn)), policy = this.policy(entry, binding);
    const declared = entry.declaration.operations ?? {}, { displayName } = entry.declaration;
    const open = Object.keys(declared).filter(id => policy && Object.hasOwn(policy.operations, id) && policy.operations[id] === 'delegate');
    const chosen = [...new Set([...input.operations ?? open.filter(id => declared[id]!.kind === 'write'), ...input.restricted ?? []])];
    const invalid = (message: string) => new RuntimeError('CREDENTIAL_DELEGATION_INVALID', message, 400);
    const closed = chosen.filter(id => !open.includes(id));
    if (!chosen.length || closed.length) throw invalid(`管理员没有把「${displayName}」的${closed.map(id => Object.hasOwn(declared, id) ? `「${declared[id]!.label}」` : `「${id}」`).join('') || '写操作'}设为由个人授权代写。`);
    const risky = (input.operations ?? []).filter(id => declared[id]!.kind === 'restricted');
    if (risky.length) throw invalid(`「${risky.map(id => declared[id]!.label).join('、')}」是高危操作，要用 --restricted 单独写明。`);
    const badResource = input.resources.find(item => !credentialResourceSchema.safeParse(item).success);
    if (badResource !== undefined) throw invalid('资源要写唯一标识，不能用网址、通配符或空格。');
    const chats = input.chats?.map(id => id === 'current' ? turn.chatId : id);
    if (chats?.some(id => !/^oc_[A-Za-z0-9_-]{1,64}$/.test(id))) throw invalid('群要写群 ID，或用 current 表示当前群。');
    const scope: CredentialDelegationScope = { provider: entry.id, displayName, bindingId: binding.bindingId, appId: turn.botAppId, resources: [...new Set(input.resources)],
      operations: chosen.map(id => ({ id, label: declared[id]!.label, restricted: declared[id]!.kind === 'restricted' })), days: input.days,
      ...(chats ? { chats: [...new Set(chats)] } : {}), allowAutomated: input.allowAutomated, chatId: turn.chatId, chatType: turn.chatType };
    await this.delegations.assertFree(scope, requester.openId);
    await authority.assertCurrent();
    await this.authorizations.request(entry, binding.bindingId, credentialGrantId(entry.id, binding.bindingId, requester), this.scope(turn), requester, scope);
    return { sent: true, message: '已私信本人确认，确认后才生效。' };
  }
  async revokeOwnDelegation(token: string | undefined, presented: string | undefined, id: string) {
    const { requester } = await this.deps.turns.resolve(token, presented), item = await this.delegations.get(id);
    if (!requester || item?.appId !== requester.appId || item.openId !== requester.openId) throw new RuntimeError('CREDENTIAL_GRANT_NOT_FOUND', '没有找到属于你的这份代写授权。', 404);
    return { revoked: await this.revokeDelegation(id) ? 1 : 0 };
  }
  private async revokeDelegation(id: string) {
    const revoked = await this.delegations.revoke(id);
    await Promise.all([...this.live.values()].filter(live => live.delegationId === id).map(live => this.settle(live, { result: 'unreported' })));
    return revoked;
  }
  /** 到期前私信授权人本人续期；机器主人预设的范围不过期，也不提醒。 */
  async remindExpiring(): Promise<void> {
    for (const item of await this.delegations.expiring()) {
      const until = new Date(item.expiresAt).toLocaleString('zh-CN', { hour12: false });
      try {
        await this.deps.notify({ appId: item.appId, openId: item.openId }, `你允许别人用你的身份操作「${item.displayName}」（${item.resources.join('、')}）的授权将在 ${until} 到期，到期后会停止。需要继续时，在原来的聊天里让机器人续期这份代写授权，再打开新的确认链接；不需要就不用处理。`, `credential_renew_${item.id.slice(0, 32)}`);
        await this.delegations.markReminded(item);
      } catch { this.deps.log.warn({ provider: item.provider }, '代写授权到期提醒没能私信给授权人'); }
    }
  }

  /** 本人撤销自己在这个机器人下对一个外部系统的全部授权。 */
  async revokeOwn(token: string | undefined, presented: string | undefined, provider: string) {
    const { requester, refusal } = await this.deps.turns.resolve(token, presented);
    if (!requester) throw new RuntimeError('CREDENTIAL_REQUESTER_REQUIRED', `只能撤销请求人自己的授权。${refusal}`, 403);
    this.authorizations.cancel(provider, requester);
    const records = (await this.deps.grants.active()).filter(record => record.provider === provider && record.appId === requester.appId && record.openId === requester.openId);
    let ended = 0;
    // 自己的授权没了，以自己名义的代写也一并停止。
    for (const record of records) ended += await this.revoke(record);
    const delegated = (await this.delegations.list()).filter(item => item.provider === provider && item.appId === requester.appId && item.openId === requester.openId);
    for (const item of delegated) await this.revokeDelegation(item.id);
    ended += delegated.length;
    return { revoked: records.length, ...(ended ? { delegationsRevoked: ended } : {}) };
  }
  async revokeById(id: string) {
    const record = await this.deps.grants.get(id);
    if (!record && await this.delegations.get(id)) return { revoked: await this.revokeDelegation(id) ? 1 : 0 };
    if (!record) throw new RuntimeError('CREDENTIAL_GRANT_NOT_FOUND', '没有这份授权。', 404);
    this.authorizations.cancel(record.provider, record);
    const ended = await this.revoke(record);
    return { revoked: record.status === 'active' ? 1 : 0, ...(ended ? { delegationsRevoked: ended } : {}) };
  }
  /** 返回一并停用的代写份数。 */
  private async revoke(record: CredentialGrantRecord): Promise<number> {
    const loaded = await this.deps.grants.revoke(record.id), ended = await this.delegations.endWith(record);
    await Promise.all([...this.live.values()].filter(live => live.grantId === record.id).map(live => this.settle(live, { result: 'unreported' })));
    const target = loaded && await this.savedBinding(record.provider, record.bindingId);
    if (!target?.entry.provider.revokeAuthorization) return ended;
    const { entry, binding } = target, requester: CredentialRequester = { appId: record.appId, openId: record.openId };
    // 只通知当初签发它的外部系统；管理员换过地址后，旧令牌不发给新地址。
    if (record.configDigest === credentialConfigDigest(entry.declaration, binding)) await this.call(entry, 'revokeAuthorization', signal => entry.provider.revokeAuthorization!({ binding, signal, requester, grant: loaded!.grant })).catch(() => undefined);
    return ended;
  }

  async overview() {
    return {
      providers: this.deps.host.credentialProviders.list().map(({ id, scope, declaration }) => ({ id, scope, displayName: declaration.displayName, description: declaration.description, identity: declaration.identity })),
      grants: await this.deps.grants.active(),
      delegations: await this.delegations.list(),
      uses: await recentCredentialUses(this.deps.config)
    };
  }
}
