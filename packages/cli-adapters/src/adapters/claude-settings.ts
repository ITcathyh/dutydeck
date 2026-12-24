import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { shellQuote as quote } from '@dutydeck/shared';
import { secretGuardToolMatcher } from '@dutydeck/shared/secret-guard';
import { claudePlanGuardMatcher } from './claude-family.js';
import { planGuardScript } from './plan-guard.js';
import { promptContextDigest, promptContextHooks, promptContextKey, promptContextScript, promptContextScriptFile, promptContextTtlMs } from './prompt-context.js';
import type { LaunchSystemPrompt, StagedPromptContext, SubmittedPromptContext } from '../profile.js';

const planGuardFile = 'plan-guard.mjs';
const planGuardActiveFile = 'plan-guard-active';
const launchGuardFile = 'launch-guard.json';

interface LaunchGuardWiring {
  id: string;
  failureBlock: boolean;
  planGuard: boolean;
  secretGuard: boolean;
  /** 本次启动作为系统提示交付的固定块；接管存活进程时据此决定哪些块不再键入。 */
  systemPrompt?: LaunchSystemPrompt;
  /** 本次启动挂了附带材料的 hook：SessionStart 写下的就绪文件名。旧版本启动的进程没有，全部内容照旧键入。 */
  promptContext?: string;
}

/** 旧版本写的记录没有此字段；字段损坏时按没交付处理，不影响守卫记录本身。 */
function parseLaunchSystemPrompt(value: unknown): LaunchSystemPrompt | undefined {
  if (!Array.isArray(value) || !value.every(block => object(block) && typeof block.kind === 'string'
    && typeof block.digest === 'string' && /^[0-9a-f]{64}$/.test(block.digest) && Number.isSafeInteger(block.chars))) return undefined;
  return value.map(block => ({ kind: block.kind, digest: block.digest, chars: block.chars }));
}

type LaunchGuardRecord =
  | { state: 'valid'; wiring: LaunchGuardWiring }
  | { state: 'missing' | 'invalid' };

function settingsArgs(args: string[]): { rest: string[]; value?: string } {
  const rest: string[] = [];
  let value: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') { rest.push(...args.slice(i)); break; }
    if (arg === '--settings') value = args[++i] ?? '';
    else if (arg.startsWith('--settings=')) value = arg.slice('--settings='.length);
    else rest.push(arg);
  }
  return { rest, value };
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isEnvRecord(value: unknown): value is Record<string, string> {
  if (!object(value)) return false;
  return Object.values(value).every(v => typeof v === 'string');
}

function readSettings(value: string, cwd: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value.trimStart().startsWith('{') ? value : readFileSync(resolve(cwd, value), 'utf8'));
    if (!object(parsed) || (parsed.permissions !== undefined && !object(parsed.permissions)) || (parsed.env !== undefined && !isEnvRecord(parsed.env))) {
      throw new Error();
    }
    return parsed;
  } catch {
    // JSON parser errors can include the settings contents, including credentials.
    throw new Error('Invalid Claude --settings: expected a readable JSON object with object permissions and string env');
  }
}

function hasGuardHook(settings: Record<string, unknown>, expectedMatcher: string, commandMarkers: string[], failureBlockRequired: boolean): boolean {
  if (!object(settings.hooks) || !Array.isArray(settings.hooks.PreToolUse)) return false;
  return settings.hooks.PreToolUse.some(group => object(group) && group.matcher === expectedMatcher && Array.isArray(group.hooks) && group.hooks.some(hook => {
    if (!object(hook) || hook.type !== 'command' || typeof hook.command !== 'string') return false;
    const command = hook.command;
    return commandMarkers.every(marker => command.includes(marker)) && (!failureBlockRequired || hook.onFailure === 'block');
  }));
}

const promptContextFlag = (part: number) => `prompt-context-${part}`;
const promptContextMaterialFile = /^prompt-context-([0-9a-f]{64})-(\d+)\.json$/;
const promptContextSubmittedFile = 'prompt-context-submitted.json';
/** v1 是正文匹配方式的版本：以后改了匹配方式就换一个，接管旧进程时照旧键入全部内容。 */
const promptContextReadyFile = /prompt-context-v1-[0-9a-f-]{36}\.ready/;

/** 附带材料的 hook 是否完整：每段各一个，都要求失败时拦下消息。返回就绪文件名。 */
function wiredPromptContext(settings: Record<string, unknown> | undefined, directory: string): string | undefined {
  if (!object(settings?.hooks)) return undefined;
  const commands = (event: string, block: boolean) => {
    const groups = (settings.hooks as Record<string, unknown>)[event];
    return (Array.isArray(groups) ? groups : []).flatMap(group => object(group) && Array.isArray(group.hooks) ? group.hooks : [])
      .flatMap(hook => object(hook) && hook.type === 'command' && typeof hook.command === 'string' && (!block || hook.onFailure === 'block') ? [hook.command] : []);
  };
  const submit = commands('UserPromptSubmit', true);
  const script = quote(join(directory, promptContextScriptFile));
  for (let part = 1; part <= promptContextHooks; part++) if (!submit.some(command => command.endsWith(`${script} ${part}`))) return undefined;
  return commands('SessionStart', false).flatMap(command => command.includes(directory) ? promptContextReadyFile.exec(command)?.[0] ?? [] : [])[0];
}

/** The session directory survives daemon detach so an adopted pane keeps its settings. */
export class ClaudeSettings {
  private readonly directory: string;
  private readonly files = new Set<string>();
  private launchGuard?: LaunchGuardWiring;
  /** 本实例正在送的附带材料：正文摘要到这一次的标识。 */
  private readonly staged = new Map<string, symbol>();

  constructor(sessionId: string, private readonly enabled = true) {
    const key = createHash('sha256').update(sessionId).digest('hex');
    this.directory = join(tmpdir(), `dutydeck-claude-settings-${process.getuid?.() ?? 'user'}-${key}`);
    if (this.enabled) {
      try {
        this.assertPrivateDirectory();
        let expired = false;
        for (const file of readdirSync(this.directory)) {
          if (file === launchGuardFile) continue;
          const path = join(this.directory, file);
          // 上次服务中途退出时没送出的附带材料，过期就清掉；没过期的留给仍停在输入框里的那条消息。
          if (promptContextMaterialFile.test(file) && lstatSync(path).mtimeMs < Date.now() - promptContextTtlMs) { rmSync(path, { force: true }); expired = true; }
          this.files.add(path);
        }
        if (expired) this.syncPromptContextFlags();
        const launch = this.readLaunchGuard();
        if (launch.state === 'valid') this.launchGuard = launch.wiring;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }

  args(userArgs: string[], generatedArgs: string[], cwd: string, explicitEnv?: Record<string, string>): string[] {
    if (!this.enabled) return [...userArgs, ...generatedArgs];
    const user = settingsArgs(userArgs);
    const generated = settingsArgs(generatedArgs);
    const hasExplicitEnv = explicitEnv !== undefined && Object.keys(explicitEnv).length > 0;
    const hasMergeRequirement = user.value !== undefined && generated.value !== undefined;
    if (!hasMergeRequirement && !hasExplicitEnv) return [...userArgs, ...generatedArgs];

    const original = user.value !== undefined ? readSettings(user.value, cwd) : {};
    const overrides = generated.value !== undefined ? readSettings(generated.value, cwd) : {};
    const userEnv = object(original.env) ? original.env : undefined;
    const generatedEnv = object(overrides.env) ? overrides.env : undefined;
    const hasEnv = userEnv !== undefined || generatedEnv !== undefined || hasExplicitEnv;

    const merged: Record<string, unknown> = {
      ...original,
      ...overrides,
      ...((original.permissions || overrides.permissions) ? { permissions: {
        ...(object(original.permissions) ? original.permissions : {}),
        ...(object(overrides.permissions) ? overrides.permissions : {}),
      } } : {}),
      ...(object(overrides.hooks) ? { hooks: {
        ...original.hooks as object,
        ...Object.fromEntries(Object.entries(overrides.hooks).map(([event, hooks]) => {
          const existing = object(original.hooks) ? original.hooks[event] : undefined;
          return [event, [...(Array.isArray(existing) ? existing : []), ...(Array.isArray(hooks) ? hooks : [])]];
        })),
      } } : {}),
      ...(hasEnv ? { env: {
        ...userEnv,
        ...generatedEnv,
        ...(hasExplicitEnv ? explicitEnv : {}),
      } } : {}),
    };
    this.ensurePrivateDirectory();
    const path = join(this.directory, `${randomUUID()}.json`);
    writeFileSync(path, JSON.stringify(merged), { mode: 0o600, flag: 'wx' });
    this.files.add(path);
    return [...user.rest, ...generated.rest, '--settings', path];
  }

  /**
   * 计划阶段守卫脚本和 active 元数据的位置。无 active 元数据时放行；
   * active 已启用但脚本缺失或跑不起来都退出 2，不把启用状态与脚本是否存在混为一谈。
   */
  planGuardCommand(nodePath = process.execPath): string {
    const script = quote(join(this.directory, planGuardFile));
    const active = quote(join(this.directory, planGuardActiveFile));
    return `test ! -e ${active} && exit 0; test -f ${script} || exit 2; ${quote(nodePath)} ${script} || exit 2`;
  }

  /** 打开或关掉计划阶段守卫：写入或删除会话私有目录里的 active 元数据与守卫脚本。 */
  setPlanGuard(active: boolean): void {
    const path = join(this.directory, planGuardFile);
    const activePath = join(this.directory, planGuardActiveFile);
    if (!active) {
      // Remove the script first: an interrupted deactivation stays fail-closed.
      rmSync(path, { force: true });
      rmSync(activePath, { force: true });
      this.files.delete(path);
      this.files.delete(activePath);
      return;
    }
    this.ensurePrivateDirectory();
    writeFileSync(path, planGuardScript(), { mode: 0o600 });
    writeFileSync(activePath, '1', { mode: 0o600 });
    this.files.add(path);
    this.files.add(activePath);
  }

  /**
   * 附带材料的 hook 命令，每次启动生成一组。ready 挂在 SessionStart：它写下就绪文件，证明这个进程真的会跑我们的 hook
   * （用户或组织设置可能整体关掉 hook）。没有待送材料时 submit 只花一次 test。
   */
  promptContextCommands(nodePath = process.execPath): { ready: string; submit: string[] } {
    this.ensurePrivateDirectory();
    const script = join(this.directory, promptContextScriptFile);
    writeFileSync(script, promptContextScript(), { mode: 0o600 });
    const ready = join(this.directory, `prompt-context-v1-${randomUUID()}.ready`);
    this.files.add(script);
    this.files.add(ready);
    return {
      ready: `umask 077; test -d ${quote(this.directory)} && : > ${quote(ready)}; exit 0`,
      submit: Array.from({ length: promptContextHooks }, (_, index) =>
        `test -e ${quote(join(this.directory, promptContextFlag(index + 1)))} || exit 0; ${quote(nodePath)} ${quote(script)} ${index + 1}`),
    };
  }

  /** wired：当前进程启动时挂了附带材料的 hook；ready：这个进程已实际跑过我们的 hook。 */
  promptContextState(): 'unwired' | 'wired' | 'ready' {
    const file = this.launchGuard?.promptContext;
    return !file ? 'unwired' : existsSync(join(this.directory, file)) ? 'ready' : 'wired';
  }

  /** 把随 prompt 送达的各段材料写好，等 Claude 提交这条正文时取走。正文或段数用不了时返回 undefined。 */
  stagePromptContext(prompt: string, parts: readonly string[], ttlMs = promptContextTtlMs): StagedPromptContext | undefined {
    const key = promptContextKey(prompt), attempt = Symbol(key);
    if (!parts.length || parts.length > promptContextHooks || this.staged.has(key)) return undefined;
    this.ensurePrivateDirectory();
    const current = () => this.staged.get(key) === attempt;
    const release = () => {
      if (!current()) return;
      this.staged.delete(key);
      this.removePromptContext(key);
    };
    this.staged.set(key, attempt);
    try {
      // 服务异常退出会留下同一条正文的旧材料，段数可能更多：先整个清掉，新旧才不会混着送出去。
      this.removePromptContext(key);
      parts.forEach((text, index) => {
        const path = join(this.directory, `prompt-context-${key}-${index + 1}.json`);
        writeFileSync(path, JSON.stringify({ expiresAt: Date.now() + ttlMs, text }), { mode: 0o600, flag: 'wx' });
        this.files.add(path);
      });
      this.syncPromptContextFlags();
    } catch (error) { release(); throw error; }
    return {
      intact: () => {
        const files = this.promptContextMaterial().filter(file => file.key === key);
        return current() && files.length === parts.length && files.every(file => file.part <= parts.length && existsSync(join(this.directory, promptContextFlag(file.part))));
      },
      submitted: turnId => {
        const path = join(this.directory, promptContextSubmittedFile);
        writeFileSync(path, JSON.stringify({ turnId, key, parts: parts.map(promptContextDigest) } satisfies SubmittedPromptContext), { mode: 0o600 });
        this.files.add(path);
      },
      release,
      abandon: () => { if (current()) this.staged.delete(key); },
    };
  }

  submittedPromptContext(): SubmittedPromptContext | undefined {
    try {
      const value: unknown = JSON.parse(readFileSync(join(this.directory, promptContextSubmittedFile), 'utf8'));
      return object(value) && typeof value.turnId === 'string' && typeof value.key === 'string' && Array.isArray(value.parts) && value.parts.every(part => typeof part === 'string')
        ? { turnId: value.turnId, key: value.key, parts: value.parts } : undefined;
    } catch { return undefined; }
  }

  forgetSubmittedPromptContext(): void { rmSync(join(this.directory, promptContextSubmittedFile), { force: true }); }

  discardPromptContext(): void {
    this.staged.clear();
    this.removePromptContext();
  }

  private promptContextMaterial(): Array<{ path: string; key: string; part: number }> {
    let names: string[];
    try { names = readdirSync(this.directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    return names.flatMap(name => {
      const match = promptContextMaterialFile.exec(name);
      return match ? [{ path: join(this.directory, name), key: match[1]!, part: Number(match[2]) }] : [];
    });
  }

  /** 删掉一条正文（不给 key 时是全部）的材料和提交记录。 */
  private removePromptContext(key?: string): void {
    for (const file of this.promptContextMaterial()) {
      if (key !== undefined && file.key !== key) continue;
      rmSync(file.path, { force: true });
      this.files.delete(file.path);
    }
    if (key === undefined || this.submittedPromptContext()?.key === key) rmSync(join(this.directory, promptContextSubmittedFile), { force: true });
    this.syncPromptContextFlags();
  }

  /** 启用标记跟着磁盘上的材料走，不只看本实例写的：重启前留给旧草稿的材料也要能被取走。 */
  private syncPromptContextFlags(): void {
    const needed = new Set(this.promptContextMaterial().map(file => file.part));
    for (let part = 1; part <= promptContextHooks; part++) {
      const flag = join(this.directory, promptContextFlag(part));
      if (needed.has(part)) { writeFileSync(flag, '', { mode: 0o600 }); this.files.add(flag); }
      else { rmSync(flag, { force: true }); this.files.delete(flag); }
    }
  }

  writeSystemPrompt(content: string): string {
    this.ensurePrivateDirectory();
    const path = join(this.directory, `system-prompt-${randomUUID()}.md`);
    writeFileSync(path, content, { mode: 0o600, flag: 'wx' });
    this.files.add(path);
    return path;
  }

  /** 真实 spawn/respawn 后记录本次进程实际加载的设置与启动探测结果；之后的轮次不再探测磁盘 CLI。 */
  recordLaunch(launchArgs: string[], cwd: string, failureBlock: boolean, systemPrompt?: LaunchSystemPrompt): void {
    if (!this.enabled) return;
    const { value } = settingsArgs(launchArgs);
    const settings = value === undefined ? undefined : readSettings(value, cwd);
    const promptContext = wiredPromptContext(settings, this.directory);
    const wired = (matcher: string, markers: string[]) => settings !== undefined && hasGuardHook(settings, matcher, markers, failureBlock);
    this.launchGuard = {
      id: randomUUID(),
      failureBlock,
      planGuard: wired(claudePlanGuardMatcher, [join(this.directory, planGuardFile)]),
      secretGuard: wired(secretGuardToolMatcher, ['secret-guard.mjs', 'DUTYDECK_POLICY_ROOT=', quote(cwd)]),
      ...(systemPrompt?.length ? { systemPrompt } : {}),
      ...(promptContext ? { promptContext } : {}),
    };
    this.ensurePrivateDirectory();
    writeFileSync(join(this.directory, launchGuardFile), JSON.stringify(this.launchGuard), { mode: 0o600 });
    // 上一个进程已经不在，留给它的材料不会再有人取。
    this.discardPromptContext();
  }

  /** 接管只认上次真实启动记录；缺失或损坏记录不能由历史 settings 证明存活进程的实参。 */
  launchGuardWiring(): Readonly<LaunchGuardWiring> | undefined {
    return this.launchGuard;
  }

  /**
   * 正在跑的 CLI 有没有守卫 hook：核对本次启动参数里的设置。
   * marker、精确 matcher 和 command type 始终核对；确认支持 onFailure:block 的官方新版还必须带这个字段。
   */
  planGuardWired(launchArgs: string[], cwd: string, failureBlockRequired = false): boolean {
    return this.guardWired(launchArgs, cwd, claudePlanGuardMatcher, [join(this.directory, planGuardFile)], failureBlockRequired);
  }

  /** 新版恢复或接管时，凭据守卫还必须带策略 marker 和 onFailure:block。 */
  secretGuardWired(launchArgs: string[], cwd: string, failureBlockRequired = false): boolean {
    return this.guardWired(launchArgs, cwd, secretGuardToolMatcher, ['secret-guard.mjs', 'DUTYDECK_POLICY_ROOT=', quote(cwd)], failureBlockRequired);
  }

  private guardWired(launchArgs: string[], cwd: string, expectedMatcher: string, commandMarkers: string[], failureBlockRequired: boolean): boolean {
    if (!launchArgs.length) return false;
    const { value } = settingsArgs(launchArgs);
    if (value === undefined) return false;
    try { return hasGuardHook(readSettings(value, cwd), expectedMatcher, commandMarkers, failureBlockRequired); }
    catch { return false; }
  }

  cleanup(): void {
    if (!this.enabled) return;
    // An old process can exit after a replacement has spawned. Only remove
    // files this driver created or adopted, never the replacement's settings.
    const recorded = this.readLaunchGuard();
    // 材料、标记和 hook 脚本的文件名各进程共用：换过进程后它们属于新进程。
    const replaced = recorded.state === 'valid' && recorded.wiring.id !== this.launchGuard?.id;
    for (const path of this.files) if (!replaced || !/^prompt-context[-.](?!v1-)/.test(basename(path))) rmSync(path, { force: true });
    this.files.clear();
    this.staged.clear();
    if (this.launchGuard && recorded.state === 'valid' && recorded.wiring.id === this.launchGuard.id) {
      rmSync(join(this.directory, launchGuardFile), { force: true });
    }
    this.launchGuard = undefined;
    try { rmdirSync(this.directory); }
    catch (error) { if (!['ENOENT', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
  }

  private readLaunchGuard(): LaunchGuardRecord {
    const path = join(this.directory, launchGuardFile);
    let value: string;
    try {
      if (!lstatSync(path).isFile()) return { state: 'invalid' };
      value = readFileSync(path, 'utf8');
    }
    catch (error) { return { state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'invalid' }; }
    try {
      const parsed: unknown = JSON.parse(value);
      if (!object(parsed) || typeof parsed.id !== 'string' || !parsed.id
        || typeof parsed.failureBlock !== 'boolean' || typeof parsed.planGuard !== 'boolean' || typeof parsed.secretGuard !== 'boolean') return { state: 'invalid' };
      const systemPrompt = parseLaunchSystemPrompt(parsed.systemPrompt);
      return { state: 'valid', wiring: { id: parsed.id, failureBlock: parsed.failureBlock, planGuard: parsed.planGuard, secretGuard: parsed.secretGuard, ...(systemPrompt ? { systemPrompt } : {}),
        ...(typeof parsed.promptContext === 'string' && promptContextReadyFile.test(parsed.promptContext) && !parsed.promptContext.includes('/') ? { promptContext: parsed.promptContext } : {}) } };
    } catch { return { state: 'invalid' }; }
  }

  private ensurePrivateDirectory(): void {
    try { mkdirSync(this.directory, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    this.assertPrivateDirectory();
  }

  private assertPrivateDirectory(): void {
    const directory = lstatSync(this.directory);
    if (!directory.isDirectory() || (directory.mode & 0o777) !== 0o700 || (process.getuid && directory.uid !== process.getuid())) {
      throw new Error('Claude settings directory must be private and owned by the current user');
    }
  }
}
