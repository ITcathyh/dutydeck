import type { CliProfile } from '../profile.js';
import { DriverRecoveryError, errorMessage, PromptNotWrittenError } from '@dutydeck/shared';
import { codexHome } from '../cli-paths.js';
import type { AdapterSessionContext, CliAdapter, PtyLike } from '../types.js';
import { isDutydeckSessionId, usableResumeId } from '../resume-id.js';
import { CODEX_BUSY_FOOTER, isInputReady, pollScreenReady, readEmptyComposer } from './screen-ready-helper.js';
import { buildCwdTrustArgs } from './cwd-trust.js';
import { secretGuardHookCommand, secretGuardToolMatcher } from '@dutydeck/shared/secret-guard';
import { pasteAndSubmit, waitForQuietScreen } from './input-settle.js';

/** Codex 活动态 busy 标记：turn 进行中重绘的状态行。 */
const CODEX_ACTIVE_BUSY_PATTERN = /Working[^\r\n]{0,160}esc to interrupt/i;

export function createCodexAdapter(): CliAdapter {
  return {
    id: 'codex',
    capabilities: { resume: true, nativeInputReceipt: true },

    buildArgs({ resume, resumeSessionId, nativeForkSessionId, cwd, model, codexProfile, reasoningEffort, permissionMode, pinPermissionMode }: AdapterSessionContext): string[] {
      const usable = usableResumeId(nativeForkSessionId ?? resumeSessionId);
      const isRealResume = Boolean((resume || nativeForkSessionId) && usable);

      const args: string[] = [
        '--no-alt-screen',
        // 启动更新选择器会吞掉首条消息，进程级关掉（不动用户全局 config）。
        '-c',
        'check_for_update_on_startup=false',
        // 隐藏低额度模型提示；仅作用于本进程，不修改用户全局 config。
        '-c',
        'notice.hide_rate_limit_model_nudge=true',
      ];
      if (permissionMode === 'full-trust') {
        args.unshift('--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust');
        // fresh 与真正 resume 都预置 cwd 信任。我们的信任只来自进程级 -c、从不写盘，
        // 因此 resume 一个「首次启动仅靠 -c 预置信任」的会话时，若本次不带 -c，
        // 该目录仍是未受信任状态、照样弹文件夹信任页（真机 codex 0.156.1 已验证）。
        if (cwd) {
          args.push(...buildCwdTrustArgs(cwd));
          // 凭据保护 hook：非管理员发起的轮次里拒绝读写凭据和 Agent 会话记录，是否生效看会话目录下本轮的策略文件（见 @dutydeck/shared/secret-guard）。
          // 经 -c 注入的 hook 要靠上面的 --dangerously-bypass-hook-trust 才会执行，所以只在 full-trust 装；其余模式命令先经人确认。
          args.push('-c', `hooks.PreToolUse=[{matcher=${JSON.stringify(secretGuardToolMatcher)},hooks=[{type="command",command=${JSON.stringify(secretGuardHookCommand({ policyRoot: cwd }))},timeout=10}]}]`);
        }
      }
      if (pinPermissionMode && permissionMode !== 'full-trust') {
        args.push('-c', 'approval_policy="on-request"', '-c', 'sandbox_mode="workspace-write"');
      }
      if (codexProfile?.trim()) args.push('--profile', codexProfile.trim());
      if (model && model.trim()) {
        args.push('--model', model.trim());
      }
      if (reasoningEffort) {
        args.push('-c', `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`);
      }
      if (cwd) {
        args.push('-C', cwd);
      }
      // 只做精确 id 续接；无 resumeSessionId 时新起会话（不支持通过
      // history.jsonl 模糊反查）。
      // 仅前移 -c 配置覆盖参数到 resume 子命令之前，保证外层/启动器的 -c 生效，
      // 子命令选项保留在 resume 之后。
      if (isRealResume) {
        const rootConfigArgs: string[] = [];
        const subcommandArgs: string[] = [];
        for (let i = 0; i < args.length; i++) {
          const arg = args[i]!;
          if (arg === '-c' || arg === '--profile') {
            rootConfigArgs.push(arg, args[++i]!);
          } else {
            subcommandArgs.push(arg);
          }
        }
        return [...rootConfigArgs, nativeForkSessionId ? 'fork' : 'resume', ...subcommandArgs, ...(nativeForkSessionId ? ['--all'] : []), usable!];
      }
      return args;
    },

    async prepareInput(backend: PtyLike, ctx?: AdapterSessionContext): Promise<void> {
      await pollScreenReady(backend, 'Codex', { cwd: ctx?.cwd, permissionMode: ctx?.permissionMode });
    },

    async writeInput(backend: PtyLike, prompt: string): Promise<void> {
      prompt = prompt.replace(/\r\n?/g, '\n');
      if (!backend.readScreen || !prompt.trim()) {
        throw new PromptNotWrittenError('Codex 写入需要可读的终端和非空内容，本条消息未写入。');
      }
      let pasteAttempted = false;
      let footer: string[] | undefined;
      try {
        await waitForQuietScreen(backend);
        await pasteAndSubmit(backend, prompt, {
          waitForEcho: true,
          beforePaste: async () => {
            footer = await readEmptyComposer(backend, await backend.readScreen!(), 'Codex');
            if (!footer) {
              throw new Error('当前没有可确认的空输入框，请在终端检查弹窗或草稿');
            }
            pasteAttempted = true;
          },
          beforeEnter: async () => {
            if (!isInputReady(await backend.readScreen!(), 'Codex', undefined, prompt, footer)) {
              throw new Error('回车前无法核对当前输入框仍是本次粘贴的内容');
            }
          },
        });
      } catch (error) {
        if (!pasteAttempted) throw new PromptNotWrittenError(`Codex 本条消息未写入终端。 ${errorMessage(error)}`);
        throw new DriverRecoveryError(`Codex 粘贴后提交结果未知，已保留终端现场。 ${errorMessage(error)}`, 'DRIVER_INPUT_UNCONFIRMED');
      }
    },

    /**
     * Codex 自己铸 rollout id（也是 UUID 形态），dutydeck 钉不了。
     *
     * 收到 dutydeck 自己的 `ses_<uuid>` = 反查（session-id/codex.ts 扫
     * history.jsonl）没找到锚点，这个 id codex 从没见过：`codex resume <未知id>`
     * 起不来。返回 null 让 driver 改起新会话——丢上下文是降级，起不来是故障。
     *
     * 注意这里只挡 `ses_` 前缀那一种形态：codex 原生 id 本身就是裸 UUID，
     * 把裸 UUID 一并当成「dutydeck 的」会误杀所有正常 resume（见 resume-id.ts）。
     */
    buildResumeCommand(sessionId: string): string[] | null {
      if (isDutydeckSessionId(sessionId)) return null;
      return ['resume', sessionId];
    },

    busyPattern: CODEX_ACTIVE_BUSY_PATTERN,
    idleToBusyPattern: CODEX_ACTIVE_BUSY_PATTERN,
    screenBusyPattern: CODEX_BUSY_FOOTER,
    // 更新选择器也渲染 `› 1. Update now`，裸 › 会把菜单当成 composer，
    // 所以排除带序号的菜单行。
    readyPattern: /[›»](?!\s*\d+\.)|\d+% left/,
  };
}

export const codexProfile = {
  createAdapter: createCodexAdapter,
  discoveryOrder: 1,
  contributions: [
    { id: 'codex', name: 'Codex', command: 'codex', adapterId: 'codex', capabilities: { pause: false, resume: true } },
    { id: 'codex-cli', name: 'Codex (terminal)', command: 'codex', adapterId: 'codex', capabilities: { pause: false, resume: true } },
  ],
  nativeOrder: 3,
  sessionId: (context, readers) => readers.codex.resolve(context),
  transcript: (options, readers) => new readers.codex(options),
  dataRoot: codexHome,
  insightClient: 'codex',
  automaticResume: true,
} satisfies CliProfile;
