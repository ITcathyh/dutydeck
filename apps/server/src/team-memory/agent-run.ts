// 整理用的后台调用。群聊是不可信输入，所以只用能关掉全部工具的 Agent；万一还是出现了工具调用，马上中止并作废这次结果。
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { backgroundSource, noToolsUnsupportedReason, RuntimeError, type AgentConfig, type StoredLarkConfig } from '@dutydeck/shared';
import { runReadonlyPrompt, type BackgroundRuntime } from '../background/run-once.js';
import type { AttemptResultRepositories } from '../tasks/results.js';
import type { TeamMemoryAgent } from './organizer.js';

export interface TeamMemoryAgentOptions {
  runtime: BackgroundRuntime & { listAgents(): Promise<AgentConfig[]> };
  repos: AttemptResultRepositories;
  /** 整理会话的工作目录建在这个目录下面，里面不放任何东西。 */
  root: string;
  refusal(appId: string): Promise<string | undefined>;
  timeoutMs?: number;
}
const failures: Record<string, string> = { COLLABORATION_DECISION_TIMEOUT: '整理用的 Agent 超时没有返回。', COLLABORATION_DECISION_FAILED: '整理用的 Agent 没有正常结束。', COLLABORATION_RESULT_UNAVAILABLE: '没有读到整理用的 Agent 的结果。' };

export function createTeamMemoryAgent(options: TeamMemoryAgentOptions): TeamMemoryAgent {
  const { runtime, root } = options;
  // 被强杀的进程会留下结果未知的任务，挡住同一目录里后面的任务，所以每次启动、每次失败后都换新目录。
  // 成功时接着用同一个：Claude 会为每个新目录在用户的全局配置里留一条记录。
  // 换下来的目录不删：结果未知的任务还记着它，数据目录在 Git 仓库里时，删掉会让这个仓库的所有会话都无法核对而排队。
  let workspace: string | undefined;
  return {
    refusal: options.refusal,
    async resolve(config: StoredLarkConfig) {
      const agentId = config.teamMemoryAgentId ?? config.memoryAgentId ?? config.defaultAgentId, model = config.teamMemoryModel ?? config.memoryModel ?? config.defaultModel;
      const base = { ...(agentId ? { agentId } : {}), ...(model ? { model } : {}) };
      const agent = (await runtime.listAgents()).find(item => item.id === agentId);
      const reason = !agentId ? '机器人没有设置 Agent。' : !agent ? `Agent「${agentId}」不存在。` : noToolsUnsupportedReason(agent);
      return reason ? { ...base, ready: false, reason: `${reason}可以在机器人设置里单独指定「团队记忆 Agent」。` } : { ...base, ready: true };
    },
    async run({ agentId, model, appId, prompt, signal }) {
      await mkdir(root, { recursive: true, mode: 0o700 });
      const cwd = workspace ??= await mkdtemp(join(root, 'run-'));
      const guard = new AbortController();
      let cleanup: Promise<void> | undefined;
      try {
        return await runReadonlyPrompt({
          start: input => runtime.start(input), dispatch: (...args) => runtime.dispatch(...args), stop: id => runtime.stop?.(id) ?? Promise.resolve(),
          subscribe: (id, listener) => runtime.subscribe(id, event => {
            if (event.type === 'tool_call') guard.abort(new RuntimeError('TEAM_MEMORY_TOOL_USED', '整理用的 Agent 调用了工具，这次结果作废。请换一个能关掉全部工具的 Agent。', 409));
            listener(event);
          })
        }, options.repos, { agentId, cwd, ...(model ? { model } : {}), permissionMode: 'ask', source: backgroundSource.teamMemory, sourceId: `${appId}:team-memory`, prompt,
          timeoutMs: options.timeoutMs ?? 5 * 60_000, signal: AbortSignal.any([signal, guard.signal]), onCleanup: done => { cleanup = done; } });
      } catch (error) {
        workspace = undefined;
        const reason = failures[(error as { code?: string })?.code ?? ''];
        throw reason ? new RuntimeError('TEAM_MEMORY_RUN_FAILED', `${reason}第一次使用请先在 ${root} 手动启动一次该 Agent 并确认信任。`, 502) : error;
      } finally {
        // 会话停掉之前不放行下一批。
        await cleanup?.catch(() => undefined);
      }
    }
  };
}
