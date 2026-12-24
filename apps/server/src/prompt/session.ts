import { taskReportHint } from '@dutydeck/relay';
import type { ActiveTaskContext, PromptAssembler } from '@dutydeck/runtime';
import type { PromptPart, PromptSegment, Session, SessionPromptBlock, TaskExecutionContext } from '@dutydeck/shared';
import type { TurnTokens } from '../agent-host/turn-token.js';
import type { HerdrSessions } from '../terminal/herdr.js';
import type { PluginHost } from '../plugins/host.js';
import type { ProjectMemoryService } from '../memory/project-memory.js';
import type { SessionAutomationService } from '../automation/session-automation.js';
import { assemblePrompt, promptDigest, promptSegments, sessionFixedBlocks } from './context.js';
import { composePromptParts, renderPromptParts, type PromptContributor } from './composer.js';

interface SessionPromptSources {
  channelTools(session: Session, active?: ActiveTaskContext): PromptContributor;
  plugins?: Pick<PluginHost, 'resultTools' | 'businessTools'> & Partial<Pick<PluginHost, 'availableCredentialProviders'>>;
  tokens: Pick<TurnTokens, 'finalTurnToken' | 'workbenchTurnToken'>;
  isAutomatedTask(taskId: string): boolean;
  command: string;
  projectMemory: Pick<ProjectMemoryService, 'prompt'>;
  scheduleResult: SessionAutomationService['resultContext'];
  herdr: Pick<HerdrSessions, 'prompt'>;
  /** 权限档案与类别确认规则的说明；没有绑定时为空。 */
  roleBoundary?(session: Session): Promise<string | undefined>;
}

function pluginTools(session: Session, sources: SessionPromptSources, active?: ActiveTaskContext): PromptContributor {
  return { stage: 'capability', order: 20, sessions: 'host-enabled', contribute: () => {
    const resultTools = sources.plugins?.resultTools.list({ botAppId: session.sourceId?.split(':')[0], cwd: session.cwd }) ?? [];
    const resultPrompt = session.source === 'lark' && active?.actorId && active.attemptId && !sources.isAutomatedTask(active.taskId) && resultTools.length ? `受控插件结果工具：只返回回执，正文仅原请求者登录下载。调用 dutydeck plugin-tool call <工具> --json '<参数>' --call-id <稳定调用ID> --turn ${sources.tokens.finalTurnToken(session.id, active.taskId, active.attemptId)}；重试保持 call-id。可用工具：` : '';
    const business = sources.plugins?.businessTools.list({ botAppId: session.sourceId?.split(':')[0], cwd: session.workspaceSourceCwd ?? session.cwd }).length && active?.attemptId && !sources.isAutomatedTask(active.taskId);
    const parts: PromptPart[] = resultPrompt ? [
      { kind: 'dynamic_context', trustScope: 'host:current_authority', content: resultPrompt },
      { kind: 'dynamic_context', trustScope: 'plugin:description', suffix: '\n\n', content: resultTools.map(t => `${t.id}：${t.description}`).join('；') }
    ] : [];
    // One command per line: the full command prefix is long, and a single
    // paragraph repeating it is wider than the terminal can show unwrapped.
    // Only the first line carries this turn's credential; the guide after it stays fixed for the session.
    if (business && active?.attemptId) parts.push(
      { kind: 'dynamic_context', trustScope: 'host:current_authority', suffix: '\n',
        content: `业务工具：使用本轮凭证执行 ${sources.command} tool list --turn ${sources.tokens.workbenchTurnToken(session.id, active.taskId, active.attemptId)}。` },
      { kind: 'dynamic_context', sourceId: 'dutydeck:business-tools', trustScope: 'host:current_authority', suffix: '\n\n', content: [
        `- 大目录可用 ${sources.command} tool list --summary --turn <本轮凭证>。`,
        `- 已知工具可直接 ${sources.command} tool describe <工具> --turn <本轮凭证>。`,
        `- 详情中的可选手册按逻辑 ID 用 ${sources.command} tool manual <工具> <ID> --turn <本轮凭证> 读取；必需 SOP 仍完整冻结。`,
        `- 按返回 schema 调用 ${sources.command} tool call <工具> --json '<参数>' --call-id <稳定ID> --turn <本轮凭证>。同次重试保留 call-id；unknown 仅用 tool reconcile 核对，不新建写操作。`,
        '- MCP tools 端点为 /api/plugin-tools/mcp，使用会话 relay Bearer 与 x-dutydeck-tool-turn；身份由宿主决定。',
      ].join('\n') });
    const [botAppId, chatId] = session.source === 'lark' ? session.sourceId?.split(':') ?? [] : [];
    const systems = botAppId && active?.attemptId ? sources.plugins?.availableCredentialProviders?.({ botAppId, chatId, cwd: session.workspaceSourceCwd ?? session.cwd }) ?? [] : [];
    if (systems.length) parts.push({ kind: 'dynamic_context', sourceId: 'dutydeck:credentials', trustScope: 'host:current_authority', content:
      '外部系统身份：访问下列系统时用 dutydeck agent credential run <外部系统> [--write] -- <命令>，由宿主按本轮请求人决定身份；不要使用本机已有的登录，会改动数据时必须加 --write。先看 credential --help。'
    }, ...systems.flatMap(({ id, declaration, hosted }, index): PromptPart[] => {
      const end = index === systems.length - 1 ? '\n\n' : '';
      return [
        { kind: 'dynamic_context', trustScope: 'plugin:description', prefix: '\n', content: `- ${id}：${declaration.displayName}。${declaration.description}`, suffix: hosted ? '' : end },
        ...(hosted ? [{ kind: 'dynamic_context' as const, trustScope: 'host:current_authority', content: `这个系统由宿主执行，写成 credential run ${id} --hosted -- <命令>。`, suffix: end }] : [])
      ];
    }));
    return parts;
  } };
}

/**
 * Host additions placed before the accepted prompt. capability is one audit entry; its sub-parts
 * keep the fixed and per-turn pieces apart for terminals that receive fixed text at launch.
 * launch skips the dynamic sources that never become part of a system prompt.
 */
async function hostAdditions(sources: SessionPromptSources, session: Session, version: string, active: ActiveTaskContext | undefined, launch: boolean) {
  const hostRule = (sourceId: string, content: string): PromptPart => ({
    kind: 'host_rules', sourceId, version, digest: promptDigest(content), trustScope: 'host', complete: true, content, suffix: '\n\n'
  });
  const host = (order: number, contribute: PromptContributor['contribute']): PromptContributor =>
    ({ stage: 'host', order, sessions: 'host-enabled', contribute });
  const capability: { merged?: PromptPart; parts: PromptPart[] } = { parts: [] };
  const additions = await composePromptParts(session, [
    { stage: 'capability', order: 10, sessions: 'host-enabled', contribute: async () => {
      // These capabilities share one audit entry. Preserving it keeps later optimized reference indices stable.
      capability.parts = await composePromptParts(session, [sources.channelTools(session, active), pluginTools(session, sources, active)]);
      const content = renderPromptParts(capability.parts);
      capability.merged = content ? { kind: 'dynamic_context', trustScope: 'host:current_authority', content } : undefined;
      return capability.merged ? [capability.merged] : [];
    } },
    host(10, () => [hostRule('dutydeck:task-report', taskReportHint(sources.command))]),
    host(15, async () => {
      const content = launch ? undefined : await sources.roleBoundary?.(session);
      return content ? [{ kind: 'dynamic_context', trustScope: 'host:role_boundary', content, suffix: '\n\n' }] : [];
    }),
    host(20, async () => {
      const content = launch ? undefined : await sources.projectMemory.prompt(session);
      return content ? [{ kind: 'dynamic_context', trustScope: 'memory:data', content }] : [];
    }),
    host(30, async () => {
      const content = launch ? undefined : await sources.scheduleResult(session).catch(() => undefined);
      return content ? [{ kind: 'dynamic_context', trustScope: 'automation:result_data', content, suffix: '\n\n' }] : [];
    }),
    host(40, previous => {
      const boundCommand = previous.some(part => part.trustScope === 'host:current_authority');
      const content = session.terminalBackend === 'herdr' ? '你正在 Herdr 的真实主终端 pane 内运行；HERDR_* 由 Herdr 注入，使用 herdr pane current 核实自身上下文，可用 --current 管理本 pane。不要伪造身份或操作用户 default session。侧边任务可继续使用本会话的 dutydeck session herdr 专属入口。' : sources.herdr.prompt(boundCommand ? 'dutydeck' : undefined);
      return content ? [hostRule('dutydeck:herdr', content)] : [];
    })
  ]);
  /** Every part with the capability entry opened into its sub-parts. */
  const expand = (parts: readonly PromptPart[]) => parts.flatMap(part => part === capability.merged ? capability.parts : [part]);
  return { additions, expand };
}

export function createSessionPrompt(sources: SessionPromptSources): PromptAssembler['atExecute'] {
  return async (session, prompt, context, active) => {
    const version = context?.promptPolicyVersion ?? 'legacy-v1';
    const { additions, expand } = await hostAdditions(sources, session, version, active, false);
    const parts: PromptPart[] = [
      ...additions,
      ...(context?.promptParts ?? [{ kind: 'user_request' as const, trustScope: 'user_request', content: prompt }])
    ];
    const result = assemblePrompt(parts, renderPromptParts(additions) + prompt, version);
    if (context?.promptDiagnostics?.fallbackReason && !result.diagnostics.fallbackReason) result.diagnostics.fallbackReason = context.promptDiagnostics.fallbackReason;
    // Only a prompt rendered exactly from its parts can be sliced; deduplicated or fallback prompts are typed whole.
    const segments: PromptSegment[] | undefined = result.prompt === renderPromptParts(parts) ? promptSegments(expand(parts)) : undefined;
    return { ...result, ...(segments && segments.length > 1 ? { segments } : {}) };
  };
}

/** The session-fixed blocks atExecute would produce for this turn, for a terminal being launched now. */
export function createSessionSystemPrompt(sources: SessionPromptSources) {
  return async (session: Session, context?: TaskExecutionContext, active?: ActiveTaskContext): Promise<SessionPromptBlock[]> => {
    const { additions, expand } = await hostAdditions(sources, session, context?.promptPolicyVersion ?? 'legacy-v1', active, true);
    return sessionFixedBlocks(expand([...additions, ...context?.promptParts ?? []]));
  };
}
