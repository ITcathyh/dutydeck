import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { claudeDataDir, codexHome, codexSessionsRoot } from '@dutydeck/cli-adapters/paths';
import { claudeImportObservation } from '@dutydeck/cli-adapters/claude-terminal';
import { pinnedSessionUuid } from '@dutydeck/cli-adapters';
import { claudeInputText, codexInputText, findRolloutBySessionId, lastCodexSessionMarker, mapClaudeEntry, mapCodexEntry, type PtyCliDriverOptions } from '@dutydeck/pty-driver';
import { importedSessionIdPrefix, isImportedSessionId, RuntimeError, type AgentConfig, type ImportedSessionHistory, type NativeSessionClient,
  type NativeSessionImportResult, type NativeSessionList, type NativeSessionSummary, type RepositoryBundle, type Session, type StartSessionInput } from '@dutydeck/shared';
import { childEnvironment } from '@dutydeck/shared/child-environment';
import { z } from 'zod';
import { describeNativeSession, isNativeScaffolding, nativeSessionFiles, nativeSessionIdPattern, sessionTail, tailRecords, type NativeSessionFile, type NativeSessionHead } from './discovery.js';
import { claudeProcessRecords, observeTerminal, scanNativeProcesses, type NativeSessionTarget, type ProcessSnapshot, type TerminalObservation } from './processes.js';

const bindingPrefix = 'native_session_import:';
const bindingSchema = z.object({
  client: z.enum(['claude', 'codex']), nativeSessionId: z.string(), dataRoot: z.string(), cwd: z.string(),
  /** 导入时的文件和长度：历史只读到这里，之后的内容属于 Dutydeck 里的轮次。 */
  path: z.string(), size: z.number(),
  pinPermissionMode: z.boolean(),
  /** 判断不了原终端是否退出时，用户明确确认过已退出。 */
  exitConfirmed: z.boolean(),
});
type Binding = z.infer<typeof bindingSchema>;

/** 一次最多打开这么多文件找可导入的会话，其余提示还有更早的。 */
const MAX_EXAMINED = 1000;
const HISTORY_BYTES = 512 * 1024;
const HISTORY_MESSAGES = 40;
const HISTORY_TEXT = 4000;
const clientName: Record<NativeSessionClient, string> = { claude: 'Claude Code', codex: 'Codex' };

interface NativeRoot { client: NativeSessionClient; dataRoot: string; agents: AgentConfig[] }

export interface NativeSessionImportDependencies {
  repos: Pick<RepositoryBundle, 'config' | 'sessions' | 'agents' | 'insight' | 'execution'>;
  env: NodeJS.ProcessEnv;
  start(input: StartSessionInput, stableSessionId: string): Promise<Session>;
  rename(sessionId: string, name: string): Promise<Session>;
  /** 只读观察本机进程；测试里替换。 */
  scan?: () => Promise<ProcessSnapshot>;
}

export class NativeSessionImports {
  private readonly importing = new Map<string, Promise<unknown>>();
  constructor(private readonly deps: NativeSessionImportDependencies) {}

  private async roots(): Promise<NativeRoot[]> {
    const roots = new Map<string, NativeRoot>();
    for (const agent of await this.deps.repos.agents.list()) {
      const adapter = agent.adapterId ?? agent.id;
      if (agent.protocol !== 'pty-cli' || adapter !== 'claude-code' && adapter !== 'codex') continue;
      const client: NativeSessionClient = adapter === 'codex' ? 'codex' : 'claude';
      const env = childEnvironment(this.deps.env, agent.env, { stripClaude: true });
      const configured = client === 'claude' ? claudeDataDir(env) : codexHome(env);
      const dataRoot = await realpath(configured).catch(() => configured);
      const key = `${client}\0${dataRoot}`, root = roots.get(key);
      if (root) root.agents.push(agent); else roots.set(key, { client, dataRoot, agents: [agent] });
    }
    return [...roots.values()];
  }

  private binding(sessionId: string): Binding | undefined {
    if (!isImportedSessionId(sessionId)) return undefined;
    const raw = this.deps.repos.config.getSync?.(bindingPrefix + sessionId);
    return raw ? bindingSchema.parse(JSON.parse(raw)) : undefined;
  }

  /** 同一原生会话总是对应同一个编号；对应的会话已归档时顺延到下一个，归档后还能再次导入。 */
  private async identity(client: NativeSessionClient, dataRoot: string, nativeSessionId: string): Promise<{ id: string; session?: Session }> {
    for (let generation = 0; ; generation++) {
      const id = importedSessionIdPrefix + createHash('sha256').update([client, dataRoot, nativeSessionId, generation].join('\0')).digest('hex');
      const session = await this.deps.repos.sessions.get(id);
      if (!session?.archivedAt) return { id, session };
    }
  }

  /** Dutydeck 自己启动过的原生会话编号。 */
  private async managedIds(): Promise<Set<string>> {
    const sessions = await this.deps.repos.sessions.list();
    return new Set([...this.deps.repos.insight.listNativeSessionIds(), ...sessions.map(session => pinnedSessionUuid(session.id))].map(id => id.toLowerCase()));
  }

  private async observe(target: NativeSessionTarget, dataRoot: string, snapshot?: ProcessSnapshot): Promise<TerminalObservation> {
    return observeTerminal(target, snapshot ?? await (this.deps.scan ?? scanNativeProcesses)(), target.client === 'claude' ? await claudeProcessRecords(dataRoot) : []);
  }

  async list(limit = 30): Promise<NativeSessionList> {
    const roots = await this.roots();
    const candidates = (await Promise.all(roots.map(async root => (await nativeSessionFiles(root.client, root.dataRoot)).map(file => ({ file, root })))))
      .flat().sort((a, b) => b.file.mtimeMs - a.file.mtimeMs);
    const [managed, snapshot] = await Promise.all([this.managedIds(), (this.deps.scan ?? scanNativeProcesses)()]);
    const records = new Map(await Promise.all(roots.map(async root => [root, root.client === 'claude' ? await claudeProcessRecords(root.dataRoot) : []] as const)));
    const sessions: NativeSessionSummary[] = [];
    const seen = new Set<string>();
    let skipped = 0, examined = 0, hasMore = false;
    for (const { file, root } of candidates) {
      const key = `${root.client}\0${root.dataRoot}\0${file.nativeSessionId}`;
      if (seen.has(key)) continue;
      if (sessions.length >= limit || examined >= MAX_EXAMINED) { hasMore = true; break; }
      const { session } = await this.identity(root.client, root.dataRoot, file.nativeSessionId);
      if (!session && !await this.wasImported(root, file.nativeSessionId) && managed.has(file.nativeSessionId)) continue;
      examined++;
      const head = await describeNativeSession(file);
      if (head === 'unreadable') { skipped++; continue; }
      seen.add(key);
      if (head === 'ignored' || !session && this.startedByDutydeck(head)) continue;
      const terminal = await observeTerminal({ client: root.client, nativeSessionId: file.nativeSessionId, cwd: head.cwd }, snapshot, records.get(root)!);
      sessions.push({ client: root.client, nativeSessionId: file.nativeSessionId, agents: root.agents.map(({ id, name }) => ({ id, name })), cwd: head.cwd,
        directoryExists: await isDirectory(head.cwd), lastActivityAt: new Date(file.mtimeMs).toISOString(), ...(head.title ? { title: head.title } : {}),
        terminal: terminal.state, ...(session ? { importedSessionId: session.id } : {}) });
    }
    return { sessions, skipped, hasMore, supported: roots.length > 0 };
  }

  private startedByDutydeck(head: NativeSessionHead) {
    return Boolean(head.dutydeckSessionId && !isImportedSessionId(head.dutydeckSessionId));
  }

  /** 导入过又归档的会话留有来源记录，但它原本是用户自己开的，仍可再次导入。 */
  private async wasImported(root: NativeRoot, nativeSessionId: string): Promise<boolean> {
    const first = importedSessionIdPrefix + createHash('sha256').update([root.client, root.dataRoot, nativeSessionId, 0].join('\0')).digest('hex');
    return this.binding(first) !== undefined;
  }

  private async locate(nativeSessionId: string, agentId: string | undefined): Promise<{ root: NativeRoot; file: NativeSessionFile } | undefined> {
    for (const root of await this.roots()) {
      if (agentId && !root.agents.some(agent => agent.id === agentId)) continue;
      const file = (await nativeSessionFiles(root.client, root.dataRoot)).find(item => item.nativeSessionId === nativeSessionId);
      if (file) return { root, file };
    }
  }

  /** 新建绑定原会话的 Dutydeck 会话，不启动 Agent。重复或并发导入同一个原会话得到同一个 Dutydeck 会话。 */
  async import(input: { nativeSessionId: string; agentId?: string; confirmExited?: boolean }): Promise<NativeSessionImportResult> {
    const nativeSessionId = input.nativeSessionId.toLowerCase();
    if (!nativeSessionIdPattern.test(nativeSessionId)) throw new RuntimeError('INVALID_NATIVE_SESSION', '原生会话编号格式不对。', 400);
    const pending = this.importing.get(nativeSessionId);
    const run = (pending ?? Promise.resolve()).then(() => this.importOnce(nativeSessionId, input));
    const settled = run.catch(() => {});
    this.importing.set(nativeSessionId, settled);
    try { return await run; }
    finally { if (this.importing.get(nativeSessionId) === settled) this.importing.delete(nativeSessionId); }
  }

  private async importOnce(nativeSessionId: string, input: { agentId?: string; confirmExited?: boolean }): Promise<NativeSessionImportResult> {
    const located = await this.locate(nativeSessionId, input.agentId);
    if (!located) throw new RuntimeError('NATIVE_SESSION_NOT_FOUND', '没有找到这个原生会话，或没有能续接它的终端 Agent。', 404);
    const { root, file } = located;
    const { id, session: existing } = await this.identity(root.client, root.dataRoot, nativeSessionId);
    if (existing) {
      const binding = this.binding(id);
      if (input.confirmExited && binding && !binding.exitConfirmed) await this.save(id, { ...binding, exitConfirmed: true });
      return { session: existing, created: false };
    }
    const head = await describeNativeSession(file);
    if (head === 'ignored' || head === 'unreadable') throw new RuntimeError('NATIVE_SESSION_UNSUPPORTED', '这个会话记录已损坏，或不是在终端里开的对话，不能导入。', 422);
    if (this.startedByDutydeck(head) || !await this.wasImported(root, nativeSessionId) && (await this.managedIds()).has(nativeSessionId)) {
      throw new RuntimeError('NATIVE_SESSION_MANAGED', '这个会话本来就由 Dutydeck 管理，请在任务列表里打开它。', 409);
    }
    if (!await isDirectory(head.cwd)) throw new RuntimeError('NATIVE_SESSION_DIRECTORY_MISSING', '原会话的工作目录已不存在，不能导入。恢复该目录后再试。', 422);
    const cwd = await realpath(head.cwd);
    if (root.client === 'claude' && !claudeImportObservation(nativeSessionId, cwd, { CLAUDE_CONFIG_DIR: root.dataRoot })) {
      throw new RuntimeError('NATIVE_SESSION_UNSUPPORTED', '无法确认这个会话的对话记录，不能导入。', 422);
    }
    const terminal = await this.observe({ client: root.client, nativeSessionId, cwd }, root.dataRoot);
    if (terminal.state === 'running') throw runningError(root.client, terminal.pid);
    if (terminal.state === 'unknown' && !input.confirmExited) {
      throw new RuntimeError('NATIVE_SESSION_UNVERIFIED', `无法确认原终端里的 ${clientName[root.client]} 是否已退出。两边同时写同一个会话会弄乱对话记录。请先在原终端退出它，再确认导入。`, 409);
    }
    // 先存绑定再建会话：中途退出只会留下没有会话的绑定，再次导入会用同一个编号补上。
    await this.save(id, { client: root.client, nativeSessionId, dataRoot: root.dataRoot, cwd, path: file.path, size: file.size,
      pinPermissionMode: root.client === 'claude' || await codexNeedsApprovalPin(file), exitConfirmed: input.confirmExited === true });
    const agentId = input.agentId ?? root.agents[0]!.id;
    const session = await this.deps.start({ agentId, cwd, workspaceMode: 'shared' }, id);
    // 还没有 Dutydeck 任务可作标题，用原会话的首句命名，方便在列表里认出来。
    return { session: head.title ? await this.deps.rename(id, nameOf(head.title)) : session, created: true };
  }

  private save(sessionId: string, binding: Binding) { return this.deps.repos.config.set(bindingPrefix + sessionId, JSON.stringify(binding)); }

  /** Claude 续接要用的来源。运行中观察到的来源优先，这里只在还没有时兜底。 */
  claudeSource(sessionId: string): PtyCliDriverOptions['claudeResumeSource'] {
    const binding = this.binding(sessionId);
    return binding?.client === 'claude' ? claudeImportObservation(binding.nativeSessionId, binding.cwd, { CLAUDE_CONFIG_DIR: binding.dataRoot }) : undefined;
  }

  /** 终端驱动的续接设置。 */
  driverOptions(sessionId: string): PtyCliDriverOptions['imported'] {
    const binding = this.binding(sessionId);
    if (!binding) return undefined;
    const introduced = () => this.deps.repos.execution.getSessionExecutions(sessionId)
      .some(({ attempts }) => attempts.some(attempt => attempt.submissionState === 'acknowledged' || attempt.outcome === 'completed'));
    return { nativeSessionId: binding.nativeSessionId, introduced: introduced(), pinPermissionMode: binding.pinPermissionMode,
      // 用户可能又在别的终端里继续这个会话，所以每次启动前都重新核对；在终端里切换过会话时，核对的是切换后的那个。
      beforeLaunch: async resuming => {
        const nativeSessionId = resuming.toLowerCase();
        const terminal = await this.observe({ client: binding.client, nativeSessionId, cwd: binding.cwd }, binding.dataRoot);
        if (terminal.state === 'running') throw runningError(binding.client, terminal.pid);
        if (terminal.state === 'unknown' && nativeSessionId === binding.nativeSessionId && !introduced() && !this.binding(sessionId)?.exitConfirmed) {
          throw new RuntimeError('NATIVE_SESSION_UNVERIFIED', `无法确认原终端里的 ${clientName[binding.client]} 是否已退出，消息没有发给 Agent。请先在原终端退出它，再执行 dutydeck session import ${binding.nativeSessionId} --confirm-exited，然后重发。`, 409);
        }
        if (binding.client === 'codex' && !findRolloutBySessionId(codexSessionsRoot({ CODEX_HOME: binding.dataRoot }), nativeSessionId)) {
          throw new RuntimeError('NATIVE_SESSION_MISSING', '导入的原会话记录已不存在，没有启动 Agent。', 409);
        }
      } };
  }

  /** 导入前的最近对话，只供查看，不进入 Dutydeck 的轮次、用量和事件。 */
  async history(sessionId: string): Promise<ImportedSessionHistory> {
    const binding = this.binding(sessionId);
    if (!binding) throw new RuntimeError('NATIVE_SESSION_NOT_IMPORTED', '这个会话不是从终端导入的。', 404);
    const tail = await sessionTail(binding, HISTORY_BYTES).catch(() => ({ entries: [], partial: true, mixed: false }));
    if (tail === 'mismatch') return { client: binding.client, messages: [], complete: false, mismatch: true };
    const { entries, partial, mixed } = tail;
    const messages: ImportedSessionHistory['messages'] = [];
    let complete = !partial;
    let previousSource: string | undefined;
    const add = (role: 'user' | 'assistant', text: string, source: string) => {
      const value = text.trim();
      // Codex 会把同一段话分别记进模型记录和界面事件。
      if (!value) return;
      const previous = messages.at(-1);
      if (value.length > HISTORY_TEXT) complete = false;
      const shown = value.slice(0, HISTORY_TEXT);
      if (binding.client === 'codex' && previousSource && previousSource !== source && previous?.role === role && previous.text === shown) return;
      previousSource = source;
      messages.push({ role, text: shown });
    };
    for (const entry of entries) {
      if (entry.isSidechain === true) continue;
      if (entry.type === 'event_msg' && entry.payload?.type === 'task_started') previousSource = undefined;
      const input = binding.client === 'claude' ? claudeInputText(entry) : codexInputText(entry);
      if (input !== undefined) { if (!isNativeScaffolding(input) && !lastCodexSessionMarker(input)) add('user', input, entry.type); continue; }
      const events = binding.client === 'claude' ? mapClaudeEntry(entry) : mapCodexEntry(entry);
      for (const event of events ?? []) if (event.type === 'text' && typeof event.data?.text === 'string') add('assistant', event.data.text, entry.type);
    }
    if (messages.length > HISTORY_MESSAGES) complete = false;
    return { client: binding.client, messages: messages.slice(-HISTORY_MESSAGES), complete, ...(mixed ? { mixed: true } : {}) };
  }
}

/** 会话名最长 80 个 UTF-16 单元，按 40 个字符截断总能放下。 */
function nameOf(title: string) {
  const characters = [...title];
  return characters.length > 40 ? `${characters.slice(0, 39).join('')}…` : title;
}

const isDirectory = (path: string) => stat(path).then(info => info.isDirectory(), () => false);

const runningError = (client: NativeSessionClient, pid?: number) => new RuntimeError('NATIVE_SESSION_RUNNING',
  `原终端里的 ${clientName[client]} 还在使用这个会话${pid ? `（进程 ${pid}）` : ''}。请先在原终端退出它，再重试。Dutydeck 不会替你结束它。`, 409);

/** 原 Codex 会话最后一轮跳过了审批或沙箱，或看不出来时，续接要显式给出审批设置。 */
async function codexNeedsApprovalPin(file: NativeSessionFile): Promise<boolean> {
  const { entries } = await tailRecords(file.path, file.size, HISTORY_BYTES);
  const context = entries.filter(entry => entry.type === 'turn_context').at(-1)?.payload;
  const sandbox = context?.sandbox_policy?.type ?? context?.sandbox_policy;
  return !(typeof context?.approval_policy === 'string' && context.approval_policy !== 'never' && typeof sandbox === 'string' && sandbox !== 'danger-full-access');
}
