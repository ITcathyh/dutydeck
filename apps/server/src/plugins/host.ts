import { PluginBusinessToolRegistry } from './business-tools.js';
import { PluginBindings } from './bindings.js';
import { errorMessage, RuntimeError, withTimeout, type PluginBinding, type PluginBindingScope, type PluginBindingContext } from '@dutydeck/shared';
import { PluginResultToolRegistry } from './result-tools.js';
import { checkCredentialProviders, CredentialProviderRegistry } from './credential-registry.js';
import { checkFollowupProviders, type RegisteredFollowupProvider } from './followup-providers.js';
import { checkTeamMemoryProviders, type RegisteredTeamMemoryProvider } from './team-memory-providers.js';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pluginHookEvents, scenarioProviderIdPattern, scenarioProviderRefs, type AgentConfig, type CiProvider, type CredentialProvider, type FollowupProvider, type PluginApi, type PluginHookEvent, type PluginTrigger, type PluginWebSlotDeclaration, type PluginWebSlotKind, type ScenarioProvider, type TeamMemoryProvider } from '@dutydeck/shared';
import { CiProviderRegistry } from '../ci/providers.js';
import { LocalFilePluginSecretResolver } from '@dutydeck/secret-provider';
import { prepareSkillPrompt } from '../prompt/skill-delivery.js';
import { defaultBuiltinPluginRoot, listBuiltinPlugins, reservedBuiltinScenarioIds } from './builtin.js';
import { PluginCommandRegistry } from './commands.js';
import { inProcessHookTimeout, PluginHookBus, type HookRegistration } from './hooks.js';
import { isHostApiCompatible, loadPluginDirectory, satisfiesVersionRange, strictPluginIssues, type LoadedPlugin, type PluginIssue } from './manifest.js';
import { ScenarioProviderCaller } from './scenario-providers.js';
import { scenarioPackDigest, ScenarioRegistry, type RegisteredScenarioPack } from './scenario-registry.js';
import { scopeApplies } from './scope.js';
import type { ScopedPluginTrigger } from './triggers.js';
import { pluginSecretKey, PluginStore, type LockFile, type PluginLockEntry } from './store.js';
import { PluginServiceSupervisor } from './service-supervisor.js';
import { registerPluginCodeRoot } from './crash-attribution.js';
import { markProviderLoading, quarantineDetail, quarantineRemedy, readPluginQuarantine } from './quarantine.js';

export interface PluginDiagnostic { plugin: string; scenario?: string; message: string }
/** 内置插件的条目只在内存里：免信任确认，作用域恒为 global。 */
export interface BuiltinPluginEntry { name: string; version?: string; source: { kind: 'builtin'; spec: string }; scope: 'global'; enabled: true; trustedCapabilities: string[] }
export interface ActivePlugin { entry: PluginLockEntry | BuiltinPluginEntry; plugin: LoadedPlugin; config: Readonly<Record<string, string>>; builtin: boolean; slots: PluginWebSlotDeclaration[] }

const configPlaceholder = /\{\{\s*config\.([a-z][a-z0-9_]*)\s*\}\}/g;
/** 把 `{{config.<键>}}` 换成 userConfig 取值；有键没设置时 missing 置位。 */
function configFiller(config: Readonly<Record<string, string>>) {
  const state = { missing: false };
  const fill = (value: string) => value.replace(configPlaceholder, (_match, key: string) => { const found = config[key]; if (found === undefined || found === '') state.missing = true; return found ?? ''; });
  return { state, fill };
}
/** 触发器目标里的 `{{config.<键>}}` 换成 userConfig 取值；有键没设置时返回 undefined（触发器不可用）。 */
export function resolveTriggerTarget(target: PluginTrigger['target'], config: Readonly<Record<string, string>>): PluginTrigger['target'] | undefined {
  const { state, fill } = configFiller(config);
  const resolved = { ...target, botAppId: fill(target.botAppId), chatId: fill(target.chatId) };
  return state.missing ? undefined : resolved;
}

/** 目标与工作项模板引用一起解析；任一处缺配置时触发器不可用。 */
export function resolveTrigger(trigger: PluginTrigger, config: Readonly<Record<string, string>>): PluginTrigger | undefined {
  const target = resolveTriggerTarget(trigger.target, config);
  if (!target) return undefined;
  if (!trigger.workTemplate) return { ...trigger, target };
  const { state, fill } = configFiller(config);
  const { session, id, version } = trigger.workTemplate;
  const workTemplate = { ...trigger.workTemplate, session: fill(session), id: fill(id), version: typeof version === 'string' ? fill(version) : version };
  return state.missing ? undefined : { ...trigger, target, workTemplate };
}

export interface PluginHostOptions {
  /** daemon 数据目录（数据库所在目录）；插件装在其下 plugins/。 */
  dataDir: string;
  database?: string;
  /** 内置插件目录；默认随包发布的 builtin-plugins。 */
  builtinRoot?: string;
  log?: { warn(data: Record<string, unknown>, message: string): void };
}

/** 插件库整体不可用时，诊断记在这个名字下；带下划线，不会和合法插件名（kebab-case）重名。 */
export const PLUGIN_STORE_DIAGNOSTIC = 'plugin_store';

const configEnvName = (key: string) => `DUTYDECK_PLUGIN_CONFIG_${key.toUpperCase()}`;
/** 模块加载和 register(api) 共用启动时限；超时放弃插件，daemon 照常启动。 */
const PROVIDER_REGISTER_TIMEOUT_MS = 15_000;

/**
 * daemon 启动时先加载内置插件，再加载已启用、能力已信任的外部插件。单个插件出错只记诊断、跳过它，不影响 daemon；
 * 单个场景包出错只跳过那个包。安装/启停在下次启动时生效；update 只准备候选，显式激活后加载新包。
 */
export class PluginHost {
  readonly diagnostics: PluginDiagnostic[] = [];
  readonly active: ActivePlugin[] = [];
  readonly ciProviders: CiProviderRegistry;
  readonly resultTools = new PluginResultToolRegistry();
  readonly businessTools = new PluginBusinessToolRegistry();
  readonly credentialProviders = new CredentialProviderRegistry();
  /** 团队待办的外部来源，键是 `<插件>/<提供方>`。 */
  readonly followupProviders = new Map<string, RegisteredFollowupProvider>();
  /** 团队记忆的业务补充，键同上。 */
  readonly teamMemoryProviders = new Map<string, RegisteredTeamMemoryProvider>();
  readonly services: PluginServiceSupervisor;
  /** 场景注册表总是存在，只有内置包时也一样。 */
  readonly scenarios = new ScenarioRegistry();
  commands = new PluginCommandRegistry([]);
  hooks = new PluginHookBus([]);
  /** 有外部插件，或内置插件带了场景包以外的东西（命令、agents、skills、触发器、hooks、CI 提供方）时才需要接到 daemon。 */
  needsWiring = false;
  /** 插件库不可用、只加载了内置插件时的原因。 */
  degraded: string | undefined;
  private releaseHost: (() => Promise<void>) | undefined;
  async dispose(): Promise<void> {
    await this.services.stopAll();
    const release = this.releaseHost; this.releaseHost = undefined; await release?.();
  }
  readonly bindings: PluginBindings;
  private constructor(readonly store: PluginStore, private readonly builtinRoot: string, private readonly log?: PluginHostOptions['log']) {
    this.services = new PluginServiceSupervisor(this.log);
    this.ciProviders = new CiProviderRegistry({ log: this.log });
    this.bindings = new PluginBindings(store.dataDir, reference => {
      const provider = store.secretProvider(false);
      return provider ? new LocalFilePluginSecretResolver(provider).read(reference) : undefined;
    });
  }

  /** snapshot 是调用方本次已读出的绑定与锁文件；getSecret 时仍现读。 */
  async resolveBinding(pluginName: string, context: PluginBindingScope, snapshot?: { bindings: () => PluginBinding[]; lock: () => LockFile }): Promise<PluginBindingContext | undefined> {
    const active = this.active.find(item => item.entry.name === pluginName);
    if (!active || !scopeApplies(active.entry.scope, context)) throw new RuntimeError('PLUGIN_UNAVAILABLE', 'Plugin is not active in this scope', 403);
    if (!active.builtin && !this.store.get(pluginName, snapshot?.lock()).enabled) throw new RuntimeError('PLUGIN_DISABLED', 'Plugin was disabled', 403);
    const binding = this.bindings.resolve(pluginName, context, active.plugin.manifest, snapshot?.bindings);
    return binding ? Object.freeze({ ...binding, getSecret: async (key: string) => {
      if (!active.builtin && !this.store.get(pluginName).enabled) throw new RuntimeError('PLUGIN_DISABLED', 'Plugin was disabled', 403);
      return binding.getSecret(key);
    } }) : undefined;
  }

  /** 当前范围里已启用绑定的业务工具；没有绑定的工具查目录也看不到，不必提示。 */
  availableBusinessTools(context: PluginBindingScope) {
    let bindings: PluginBinding[] | undefined;
    return this.businessTools.list(context).filter(([, entry]) => this.bindings.select(entry.plugin, context, () => bindings ??= this.bindings.list())?.enabled);
  }

  /** 当前机器人和群里已启用绑定的外部凭据提供方。 */
  availableCredentialProviders(context: PluginBindingScope) {
    let bindings: PluginBinding[] | undefined;
    return this.credentialProviders.list(context).flatMap(entry => {
      const binding = this.bindings.select(entry.plugin, context, () => bindings ??= this.bindings.list());
      return binding?.enabled ? [{ ...entry, hosted: Object.hasOwn(binding.credentials ?? {}, entry.provider.id) }] : [];
    });
  }

  toolManuals(pluginName: string) {
    const active = this.active.find(item => item.entry.name === pluginName);
    return active ? { root: active.plugin.root, version: active.plugin.manifest.version ?? 'unversioned', manuals: active.plugin.manifest.toolManuals ?? {} } : undefined;
  }

  async requiredSkillRequests(context: PluginBindingScope) {
    const requests: Array<{ ref: string; binding: { id: string; revision: number } }> = [];
    // 本次只读一遍绑定文件和锁文件（锁文件用到才读）。
    const bindings = this.bindings.list();
    let lock: LockFile | undefined;
    const snapshot = { bindings: () => bindings, lock: () => lock ??= this.store.readLock() };
    for (const name of new Set(bindings.map(binding => binding.plugin))) {
      if (this.bindings.select(name, context, snapshot.bindings)?.enabled && !this.active.some(item => item.entry.name === name)) throw new RuntimeError('PLUGIN_BINDING_UNAVAILABLE', `Bound package ${name} failed to load or is disabled; repair it or disable this binding before accepting tasks`, 409);
    }
    for (const active of this.active) {
      if (!scopeApplies(active.entry.scope, context)) continue;
      const selected = this.bindings.select(active.entry.name, context, snapshot.bindings);
      if (!selected?.enabled) continue;
      const binding = await this.resolveBinding(active.entry.name, context, snapshot);
      if (!binding) continue;
      for (const ref of new Set([...(active.plugin.manifest.requiredSkills ?? []), ...selected.skills])) requests.push({ ref, binding: { id: binding.bindingId, revision: binding.revision } });
    }
    return requests;
  }

  skillEntries(context: { workspaceRoot: string; botAppId?: string; chatId?: string }) {
    // 绑定文件和锁文件各至多读一遍，用到才读。
    let lock: LockFile | undefined, bindings: PluginBinding[] | undefined;
    return this.active.filter(({ entry, plugin, builtin }) => (builtin || this.store.get(entry.name, lock ??= this.store.readLock()).enabled) && this.bindings.select(entry.name, { ...context, cwd: context.workspaceRoot }, () => bindings ??= this.bindings.list())?.enabled !== false && plugin.skillsDir && scopeApplies(entry.scope, { cwd: context.workspaceRoot, botAppId: context.botAppId })).map(({ entry, plugin }) => ({ path: plugin.skillsDir!, plugin: entry.name, version: plugin.manifest.version, root: plugin.root, resources: plugin.manifest.skillResources }));
  }

  static empty(dataDir: string): PluginHost { return new PluginHost(new PluginStore(dataDir), defaultBuiltinPluginRoot()); }

  static async load(options: PluginHostOptions): Promise<PluginHost> {
    const builtinRoot = options.builtinRoot ?? defaultBuiltinPluginRoot();
    const host = new PluginHost(new PluginStore(options.dataDir, builtinRoot, options.database), builtinRoot, options.log);
    // 插件库（锁文件、库锁、租约）不可用时不让 daemon 起不来：一个外部插件都不加载（不会用到未核实的包），
    // 只加载内置插件，并在诊断、日志和 doctor 里明确报出。绑定了外部插件的会话会照常拒绝新任务。
    let lease: Awaited<ReturnType<PluginStore['acquireHost']>>;
    try { lease = await host.store.acquireHost(); }
    catch (error) {
      const reason = errorMessage(error);
      host.degraded = reason;
      host.diagnostics.push({ plugin: PLUGIN_STORE_DIAGNOSTIC, message: `插件库不可用，本次只加载了内置插件，外部插件全部未加载：${reason}` });
      host.log?.warn({ plugin: PLUGIN_STORE_DIAGNOSTIC, error: reason, degraded: true }, '插件库不可用，只加载内置插件；修复后重启 daemon');
      host.releaseHost = await host.store.recordDegradedHost(reason);
      try { await host.initialize([]); return host; }
      catch (initializeError) { await host.dispose(); throw initializeError; }
    }
    host.releaseHost = lease.release;
    try {
      await host.initialize(lease.entries);
      await lease.record(host.active.filter(item => !item.builtin).map(item => item.entry.name), host.diagnostics);
      return host;
    } catch (error) { await host.dispose(); throw error; }
  }

  /** Used only by the trusted, isolated activation worker; no runtime lease or live dataDir. */
  static async validatePlugin(input: { root: string; dataDir: string; entry: PluginLockEntry; config: Record<string, string>; dependencies?: Array<Pick<PluginLockEntry, 'name' | 'version'>> }): Promise<boolean> {
    const builtinRoot = join(input.dataDir, 'no-builtins');
    const host = new PluginHost(new PluginStore(input.dataDir, builtinRoot), builtinRoot);
    try {
      await host.initialize([input.entry], input);
      return host.active.length === 1 && host.diagnostics.length === 0;
    } finally { await host.dispose(); }
  }

  /** 使用真实 Host 注册表、命令展开和技能投递管线执行作者自检，不写正式插件库。 */
  static async testPlugin(input: { root: string; dataDir: string; strict?: boolean }) {
    const plugin = await loadPluginDirectory(input.root);
    const issues: PluginIssue[] = input.strict ? await strictPluginIssues(plugin) : [];
    const config = Object.fromEntries(Object.keys(plugin.manifest.userConfig ?? {}).map(key => [key, `test_${key}`]));
    const now = new Date().toISOString();
    const entry: PluginLockEntry = {
      name: plugin.manifest.name,
      ...(plugin.manifest.version ? { version: plugin.manifest.version } : {}),
      source: { kind: 'local', spec: input.root },
      resolved: { ...(plugin.manifest.version ? { version: plugin.manifest.version } : {}) },
      scope: 'global', enabled: true, trustedCapabilities: plugin.capabilities, installedAt: now, updatedAt: now
    };
    const builtinRoot = join(input.dataDir, 'no-builtins');
    const host = new PluginHost(new PluginStore(input.dataDir, builtinRoot), builtinRoot);
    await host.initialize([entry], { root: input.root, config });
    for (const command of plugin.commands) {
      if (command.query) {
        const query = host.businessTools.get(`${plugin.manifest.name}/${command.query.tool}`, {});
        if (!query || query.kind !== 'query') issues.push({ file: `${plugin.manifest.commands ?? 'commands'}/${command.name}.md`, message: '查询命令引用的工具未在 Host 中注册' });
        continue;
      }
      const expanded = host.commands.expand(`/${plugin.manifest.name}:${command.name} test-arg`, {});
      if (!expanded?.trim()) issues.push({ file: `${plugin.manifest.commands ?? 'commands'}/${command.name}.md`, message: '命令模板在 Host 中未能展开' });
    }
    if (plugin.skillsDir && plugin.manifest.requiredSkills?.length) {
      try {
        await prepareSkillPrompt(input.root, 'test', [], { pluginRoots: [{ path: plugin.skillsDir, plugin: plugin.manifest.name, root: plugin.root, resources: plugin.manifest.skillResources }], requiredSkills: plugin.manifest.requiredSkills.map(ref => ({ ref })) });
      } catch (error) { issues.push({ file: '.dutydeck-plugin/plugin.json', field: 'requiredSkills', message: error instanceof Error ? error.message : String(error) }); }
    }
    await host.dispose();
    return {
      ok: issues.length === 0 && host.active.length === 1 && host.diagnostics.length === 0,
      issues, diagnostics: host.diagnostics, active: host.active.length === 1,
      summary: {
        name: plugin.manifest.name, ...(plugin.manifest.version ? { version: plugin.manifest.version } : {}),
        commands: host.commands.commands.map(command => command.qualifiedName),
        tools: host.businessTools.listForPlugin(plugin.manifest.name).map(tool => tool.id),
        scenarios: host.scenarios.list().map(item => item.pack.id),
        teamMemory: [...host.teamMemoryProviders.values()].map(item => item.provider.id),
        slots: host.slotsForPlugin(plugin.manifest.name).map(slot => `${slot.slot}:${slot.id}`),
        hooks: plugin.capabilities.filter(capability => capability.startsWith('hooks:'))
      }
    };
  }

  private async initialize(entries: PluginLockEntry[], validation?: { root: string; config: Record<string, string>; dependencies?: Array<Pick<PluginLockEntry, 'name' | 'version'>> }) {
    const builtins = listBuiltinPlugins(this.builtinRoot);
    const builtinNames = new Set(builtins.map(item => item.name));
    const reservedScenarioIds = reservedBuiltinScenarioIds(this.builtinRoot);
    const candidates = [
      ...builtins.map(item => ({ entry: { name: item.name, source: { kind: 'builtin', spec: item.root }, scope: 'global', enabled: true, trustedCapabilities: [] } as BuiltinPluginEntry, root: item.root, builtin: true })),
      ...entries.filter(item => item.enabled).sort((left, right) => left.name.localeCompare(right.name)).map(entry => ({ entry, root: validation?.root ?? this.store.pluginDir(entry.name, entry), builtin: false }))
    ];
    const available = new Map<string, Pick<PluginLockEntry, 'name' | 'version'>>([
      ...(validation?.dependencies ?? []).map(entry => [entry.name, entry] as const),
      ...candidates.map(candidate => [candidate.entry.name, candidate.entry] as const)
    ]);
    const registrations: HookRegistration[] = [];
    let secrets: LocalFilePluginSecretResolver | undefined;
    for (const { entry: candidate, root, builtin } of candidates) {
      let entry = candidate;
      let providerCodeEvaluated = false;
      // Quarantine tracks crashes of installed plugin code; builtins and validation runs are outside it.
      const quarantinable = !builtin && !validation;
      try {
        if (!builtin && builtinNames.has(entry.name)) throw new Error(`和内置插件 ${entry.name} 同名，没有加载；卸载后改名重新安装`);
        const quarantine = quarantinable ? readPluginQuarantine(this.store.pluginsDir, entry.name) : undefined;
        if (quarantine) throw new Error(`${quarantineDetail(quarantine)}；${quarantineRemedy(entry.name)}`);
        const plugin = builtin || validation ? await loadPluginDirectory(root)
          : await this.store.loadActiveDirectory(entry.name, entry as PluginLockEntry);
        if (plugin.manifest.name !== entry.name) throw new Error(builtin ? `内置插件目录 ${entry.name} 里的插件名是 ${plugin.manifest.name}，两者必须一致` : `目录里的插件名是 ${plugin.manifest.name}，与锁文件记录的 ${entry.name} 不一致`);
        if (plugin.manifest.host?.api && !isHostApiCompatible(plugin.manifest.host.api)) throw new Error(`宿主 API ${plugin.manifest.host.api} 不兼容当前版本`);
        for (const [dependency, range] of Object.entries(plugin.manifest.dependencies ?? {})) {
          const installed = available.get(dependency);
          if (!installed) throw new Error(`依赖插件 ${dependency} 未安装或未启用`);
          if (installed.version && !satisfiesVersionRange(installed.version, range)) throw new Error(`依赖插件 ${dependency} 的版本 ${installed.version} 不满足 ${range}`);
        }
        if (builtin) entry = { ...entry as BuiltinPluginEntry, ...(plugin.manifest.version ? { version: plugin.manifest.version } : {}), trustedCapabilities: plugin.capabilities };
        const untrusted = plugin.capabilities.filter(capability => !entry.trustedCapabilities.includes(capability));
        if (untrusted.length) throw new Error(`能力未经确认：${untrusted.join('、')}；运行 dutydeck plugin update ${entry.name} 确认后重启`);
        for (const issue of plugin.scenarioIssues) {
          const message = `场景包未加载：${issue.file}${issue.field ? ` ${issue.field}` : ''}：${issue.message}`;
          this.diagnostics.push({ plugin: entry.name, message });
          this.log?.warn({ plugin: entry.name, error: message }, '场景包已跳过');
        }
        const config: Record<string, string> = { ...(validation?.config ?? this.store.plainConfig(entry.name)) };
        for (const [key, declared] of Object.entries(plugin.manifest.userConfig ?? {})) {
          if (!declared.sensitive) continue;
          secrets ??= (() => { const provider = this.store.secretProvider(false); return provider ? new LocalFilePluginSecretResolver(provider) : undefined; })();
          const value = secrets?.read(pluginSecretKey(entry.name, key));
          if (value !== undefined) config[key] = value;
        }
        const dataDir = this.store.pluginDataDir(entry.name);
        const pluginRegistrations: HookRegistration[] = [];
        const resultTools: import('@dutydeck/shared').PluginResultTool[] = [];
        const businessTools: Array<{ kind: 'query' | 'action'; tool: import('@dutydeck/shared').PluginQuery | import('@dutydeck/shared').PluginAction }> = [];
        const env = {
          DUTYDECK_PLUGIN_NAME: entry.name, DUTYDECK_PLUGIN_ROOT: plugin.root, DUTYDECK_PLUGIN_DATA: dataDir,
          ...Object.fromEntries(Object.entries(config).filter(([key]) => !plugin.manifest.userConfig?.[key]?.sensitive).map(([key, value]) => [configEnvName(key), value]))
        };
        for (const event of pluginHookEvents) for (const spec of plugin.hooks[event] ?? []) {
          pluginRegistrations.push({ kind: 'command', plugin: entry.name, scope: entry.scope, event, spec, cwd: plugin.root, env, ...(spec.matcher ? { matcher: new RegExp(spec.matcher) } : {}) });
        }
        const providers: CiProvider[] = [];
        const credentialProviders: CredentialProvider[] = [];
        const followupProviders: FollowupProvider[] = [];
        const teamMemoryProviders: TeamMemoryProvider[] = [];
        const scenarioProviders = new Map<string, ScenarioProvider>();
        if (plugin.providersEntry) {
          providerCodeEvaluated = true;
          registerPluginCodeRoot(entry.name, plugin.root, quarantinable ? this.store.pluginsDir : undefined);
          // 内置插件随每次启动加载，不为它们建数据目录：没装插件时数据目录下什么都不多（用到时插件自己建）。
          if (!builtin) await mkdir(dataDir, { recursive: true });
          let registering = true;
          const api: PluginApi = {
            plugin: { name: entry.name, ...(plugin.manifest.version ? { version: plugin.manifest.version } : {}), root: plugin.root, dataDir },
            config: Object.freeze({ ...config }),
            registerQuery: tool => { if (registering) businessTools.push({ kind: 'query', tool }); },
            registerAction: tool => { if (registering) businessTools.push({ kind: 'action', tool }); },
            registerResultTool: tool => { if (registering) resultTools.push(tool); },
            registerCiProvider: provider => { if (registering) providers.push(provider); },
            registerCredentialProvider: provider => { if (registering) credentialProviders.push(provider); },
            registerFollowupProvider: provider => { if (registering) followupProviders.push(provider); },
            registerTeamMemoryProvider: provider => { if (registering) teamMemoryProviders.push(provider); },
            registerHookHandler: (event: PluginHookEvent, handler, options) => {
              if (!registering) return;
              if (!pluginHookEvents.includes(event)) throw new Error(`未知的 hook 事件：${event}`);
              pluginRegistrations.push({ kind: 'handler', plugin: entry.name, scope: entry.scope, event, handler, timeout: inProcessHookTimeout(options?.timeout), ...(options?.matcher ? { matcher: new RegExp(options.matcher) } : {}) });
            },
            registerScenarioProvider: provider => {
              if (!registering) return;
              if (typeof provider?.id !== 'string' || !scenarioProviderIdPattern.test(provider.id)) throw new Error(`场景 provider id 无效：${String(provider?.id)}`);
              if (scenarioProviders.has(provider.id)) throw new Error(`场景 provider ${provider.id} 重复注册`);
              scenarioProviders.set(provider.id, provider);
            }
          };
          // 同步死循环拦不住；标记留到下次启动、写标记的进程已退出时，这个插件按隔离处理。
          const loaded = quarantinable ? markProviderLoading(this.store.pluginsDir, entry.name) : undefined;
          try {
            await withTimeout((async () => {
              const module = await import(pathToFileURL(plugin.providersEntry!).href) as { default?: unknown; register?: unknown };
              if (!registering) return;
              const register = typeof module.default === 'function' ? module.default : module.register;
              if (typeof register !== 'function') throw new Error(`${plugin.manifest.providers} 没有默认导出 register(api) 函数`);
              await register(api);
            })(), PROVIDER_REGISTER_TIMEOUT_MS);
          } finally { registering = false; loaded?.(); }
        }
        // 先登记到临时表做完检查，失败的插件不留下一部分提供方。
        const checked = new CiProviderRegistry();
        for (const provider of providers) {
          checked.register(entry.name, provider);
          const existing = this.ciProviders.list().find(item => item.provider.id === provider.id);
          if (existing) throw new Error(`CI 提供方 ${provider.id} 已由插件 ${existing.plugin} 注册`);
        }
        const checkedBusiness = new PluginBusinessToolRegistry();
        for (const { kind, tool } of businessTools) checkedBusiness.register(entry.name, entry.scope, plugin.manifest.version ?? 'unversioned', kind, tool);
        for (const command of plugin.commands) if (command.query) {
          const query = checkedBusiness.get(`${entry.name}/${command.query.tool}`, { botAppId: entry.scope.startsWith('bot:') ? entry.scope.slice(4) : undefined, cwd: entry.scope.startsWith('workspace:') ? entry.scope.slice(10) : undefined });
          if (!query || query.kind !== 'query' || query.tool.commandOutput !== 'chat' || query.tool.inputSchema.properties?.[command.query.argument]?.type !== 'string' || query.tool.inputSchema.required?.some(key => key !== command.query!.argument)) throw new Error(`PLUGIN_COMMAND_QUERY_INVALID: ${command.name}`);
        }
        const checkedResults = new PluginResultToolRegistry();
        for (const tool of resultTools) checkedResults.register(entry.name, entry.scope, tool);
        const checkedCredentials = checkCredentialProviders(entry.name, entry.scope, plugin.manifest, credentialProviders);
        const checkedFollowups = checkFollowupProviders(entry.name, entry.scope, plugin.manifest, followupProviders);
        const checkedTeamMemory = checkTeamMemoryProviders(entry.name, entry.scope, teamMemoryProviders);
        const scenarios = this.resolveScenarios(entry.name, entry.scope, builtin, plugin, scenarioProviders, reservedScenarioIds);
        for (const provider of providers) this.ciProviders.register(entry.name, provider);
        for (const tool of resultTools) this.resultTools.register(entry.name, entry.scope, tool);
        for (const { kind, tool } of businessTools) this.businessTools.register(entry.name, entry.scope, plugin.manifest.version ?? 'unversioned', kind, tool);
        this.credentialProviders.add(checkedCredentials);
        for (const provider of checkedFollowups) this.followupProviders.set(provider.id, provider);
        for (const provider of checkedTeamMemory) this.teamMemoryProviders.set(provider.id, provider);
        this.scenarios.add(scenarios);
        const slots = this.resolveSlots(entry.name, plugin, businessTools);
        registrations.push(...pluginRegistrations);
        this.active.push({ entry, plugin, config: Object.freeze({ ...config }), builtin, slots });
        if (plugin.service) {
          const serviceConfig = Object.fromEntries(Object.entries(config).filter(([key]) => !plugin.manifest.userConfig?.[key]?.sensitive));
          this.services.register({ plugin: entry.name, root: plugin.root, entry: plugin.service.entry, dataDir, mode: plugin.service.spec.mode, args: plugin.service.spec.args, config: serviceConfig });
          // 校验和自检只登记服务：服务进程自成进程组，校验 worker 退出时回收不到它。
          if (plugin.service.spec.mode === 'auto' && !validation) await this.services.start(entry.name);
        }
        if (!builtin || plugin.commands.length || plugin.agents.length || plugin.skillsDir || plugin.triggers.size || pluginRegistrations.length || providers.length || resultTools.length || businessTools.length || checkedCredentials.length || checkedFollowups.length || checkedTeamMemory.length || plugin.service || slots.length) this.needsWiring = true;
      } catch (error) {
        // Provider exceptions may include installation secrets or other private input.
        // Keep the package and registration stage, never its arbitrary error text.
        this.fail(entry.name, providerCodeEvaluated ? new Error('PLUGIN_PROVIDER_REGISTRATION_FAILED: provider import or registration failed; check package compatibility and installation configuration') : error);
      }
    }
    this.commands = new PluginCommandRegistry(this.active.map(({ entry, plugin }) => ({ name: entry.name, scope: entry.scope, commands: plugin.commands })));
    this.hooks = new PluginHookBus(registrations, this.log);
  }

  private resolveSlots(plugin: string, loaded: LoadedPlugin, businessTools: Array<{ tool: { name: string } }>): PluginWebSlotDeclaration[] {
    const registeredTools = new Set(businessTools.map(item => item.tool.name));
    const registeredCommands = new Set(loaded.commands.map(item => item.name));
    const resolved: PluginWebSlotDeclaration[] = [];
    for (const slot of loaded.slots) {
      const problems: string[] = [];
      for (const element of slot.elements) {
        if (element.kind !== 'action') continue;
        if (element.target.kind === 'command' && !registeredCommands.has(element.target.command)) problems.push(`动作引用了未注册命令 ${element.target.command}`);
        else if (element.target.kind === 'tool' && !registeredTools.has(element.target.tool)) problems.push(`动作引用的工具 ${element.target.tool} 未在 providers 中注册`);
      }
      if (problems.length) {
        const message = `Web 插槽 ${slot.id} 已跳过：${problems.join('；')}`;
        this.diagnostics.push({ plugin, message });
        this.log?.warn({ plugin, slot: slot.id, problems }, 'Web 插槽已跳过');
        continue;
      }
      resolved.push(slot);
    }
    return resolved;
  }

  slotsForPlugin(pluginName: string, slot?: PluginWebSlotKind): PluginWebSlotDeclaration[] {
    const active = this.active.find(item => item.entry.name === pluginName);
    if (!active) return [];
    return slot ? active.slots.filter(item => item.slot === slot) : [...active.slots];
  }

  /** 可信阶段：把包里引用的 provider 解析到本插件注册的对象。解析不到、包 id 已被别的插件占用或保留给内置插件时只跳过那个包。 */
  private resolveScenarios(plugin: string, scope: string, builtin: boolean, loaded: LoadedPlugin, providers: ReadonlyMap<string, ScenarioProvider>, reserved: ReadonlyMap<string, string>): RegisteredScenarioPack[] {
    const resolved: RegisteredScenarioPack[] = [];
    for (const { pack } of loaded.scenarios) {
      const problems: string[] = [];
      const callers = new Map<string, ScenarioProviderCaller>();
      for (const ref of scenarioProviderRefs(pack)) {
        const provider = providers.get(ref.id);
        if (!provider) problems.push(`${ref.field} 引用的 provider ${ref.id} 没有注册`);
        else if (typeof provider[ref.method] !== 'function') problems.push(`provider ${ref.id} 没有 ${ref.method} 方法（${ref.field} 需要）`);
        else callers.set(ref.id, new ScenarioProviderCaller(plugin, provider, this.log, (scope, cwd) => this.resolveBinding(plugin, { botAppId: scope.appId, chatId: scope.chatId, cwd })));
      }
      const owner = this.scenarios.get(pack.id);
      const reservedBy = builtin ? undefined : reserved.get(pack.id);
      if (reservedBy) problems.push(`场景包 id ${pack.id} 保留给内置插件 ${reservedBy}`);
      else if (owner) problems.push(`场景包 id ${pack.id} 已由插件 ${owner.plugin} 提供`);
      if (problems.length) { this.diagnostics.push({ plugin, scenario: pack.id, message: `场景包 ${pack.id} 已跳过：${problems.join('；')}` }); this.log?.warn({ plugin, scenario: pack.id, problems }, '场景包已跳过'); continue; }
      resolved.push({ plugin, builtin, scope, pack, digest: scenarioPackDigest(pack), providers: callers });
    }
    return resolved;
  }

  private fail(plugin: string, error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    this.diagnostics.push({ plugin, message });
    this.log?.warn({ plugin, error: message }, '插件加载失败，已跳过');
  }

  /** 插件 agents，先于 DUTYDECK_AGENTS_JSON 合并（同 id 以环境变量为准）。 */
  get agents(): AgentConfig[] { return this.active.flatMap(({ entry, plugin }) => plugin.agents.map(agent => ({ ...agent, origin: `plugin:${entry.name}` }))); }

  skillRoots(context: { workspaceRoot: string; botAppId?: string }): string[] {
    return this.active.filter(({ entry, plugin }) => plugin.skillsDir && scopeApplies(entry.scope, { cwd: context.workspaceRoot, ...(context.botAppId ? { botAppId: context.botAppId } : {}) }))
      .map(({ plugin }) => plugin.skillsDir!);
  }

  /** 触发器的目标机器人由触发器声明（可引用 userConfig）；bot 作用域的插件只能把任务投给它限定的那个机器人。 */
  trigger(pluginName: string, triggerId: string): ScopedPluginTrigger | undefined {
    const active = this.active.find(({ entry }) => entry.name === pluginName);
    const trigger = active?.plugin.triggers.get(triggerId);
    if (!active || !trigger) return undefined;
    const resolved = resolveTrigger(trigger, active.config);
    if (!resolved) return undefined;
    return scopeApplies(active.entry.scope, { botAppId: resolved.target.botAppId }) || active.entry.scope.startsWith('workspace:') ? { ...resolved, scope: active.entry.scope } : undefined;
  }

  triggerToken(pluginName: string, triggerId: string): string | undefined {
    return this.store.triggerToken(pluginName, triggerId);
  }
}
