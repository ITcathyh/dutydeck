import type { CliProfile } from '../profile.js';
import { traeHome } from '../cli-paths.js';
import type { AdapterSessionContext, CliAdapter, PtyLike } from '../types.js';
import { DriverRecoveryError, errorMessage, PromptNotWrittenError } from '@dutydeck/shared';
import { isDutydeckSessionId, usableResumeId } from '../resume-id.js';
import { isInputReady, pollScreenReady, readEmptyComposer } from './screen-ready-helper.js';
import { buildCwdTrustArgs } from './cwd-trust.js';
import { pasteAndSubmit, delay } from './input-settle.js';
import { isTraexBusyScreen } from './traex-footer.js';

/**
 * TRAE CLI（traex / traecli）适配器：Codex 家族，共享 bracketed-paste 输入
 * 协议、`--dangerously-bypass-approvals-and-sandbox` / `--no-alt-screen` flag、
 * `resume <uuid>` 子命令和 `›` prompt 标记。数据在 ~/.trae（TRAE_HOME 可配）。
 */

// 下面的 busy 标记全部从 traex 二进制的 TUI 字符串表提取、跨 9 个本地版本
// 验证过（0.201.1-alpha.5 … 0.201.2-alpha.2）：
//  - spinner 帧：连续字符串 "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
//  - spinner 标签集 1（思考/工作轮换）与集 2（审批/排队）
// 新版本也会显示行首 "esc to interrupt"；旧版本仍只显示 spinner/排队状态。
const TRAEX_SPINNER_FRAMES = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';

const TRAEX_SPINNER_LABELS = [
  // 集 1 — 思考/工作轮换（编译进二进制的 spinner 字符串表）。
  'Thinking longer…',
  'Deep in thought…',
  'Almost there…',
  'Running command…',
  'Command in flight…',
  'Chugging along…',
  'Finishing up…',
  'Executing…',
  'Hang tight…',
  'Waiting for response…',
  'Any second now…',
  'Poking the model…',
  'On its way…',
  "Shh, it's thinking…",
  'Thinking…',
  'Reasoning through it…',
  'Mulling it over…',
  'Pondering…',
  'Working it out…',
  'Piecing it together…',
  // 集 2 — 审批/工作/排队。
  'Reviewing approval request',
  'Working…',
  'Working on it…',
  'Queued for capacity',
  'Queued for next turn',
] as const;

/** 行锚定的独立排队提示串，active busy pattern 与 pre-idle 静态 latch 共用。 */
const TRAEX_QUEUE_STATIC_ARMS = [
  'Queued for capacity',
  'Queued for next turn',
  'esc to interrupt',
  "Too many requests right now\\. You're in the queue",
];

const TRAEX_ACTIVE_BUSY_PATTERN = new RegExp(
  [
    `[${TRAEX_SPINNER_FRAMES}][ \\t]?(?:${TRAEX_SPINNER_LABELS.join('|')})`,
    ...TRAEX_QUEUE_STATIC_ARMS.map(arm => `(?:^|[\\n\\r])[ \\t]*${arm}`),
  ].join('|'),
  'i',
);

/**
 * 排队屏的 pre-idle static-busy latch：排队屏可以静态渲染（无动画 spinner、
 * 无新 PTY 字节），busyPattern 的视口探测在这类后端上不可靠，所以用原始
 * PTY 流里的排队证据 latch 住 busy，直到带 composer 证据的新 chunk 重绘。
 */
const TRAEX_STATIC_BUSY_PATTERN = new RegExp(
  [
    `[${TRAEX_SPINNER_FRAMES}][ \\t]?Queued for (?:capacity|next turn)`,
    ...TRAEX_QUEUE_STATIC_ARMS.map(arm => `(?:^|[\\n\\r])[ \\t]*${arm}`),
  ].join('|'),
  'i',
);

/** Match the active native question page, not a historical page above a composer. */
function isTraexQuestionScreen(screen: string): boolean {
  const lines = screen.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').split(/\r?\n/).map(line => line.trim());
  let header = -1;
  for (let index = lines.length - 1; index >= 0; index--) {
    if (/^Question [1-9]\d*\/[1-9]\d* \(\d+ unanswered\)$/.test(lines[index]!)) { header = index; break; }
  }
  if (header < 0) return false;
  let options = 0;
  for (const line of lines.slice(header + 1)) {
    // A later composer proves that this question is only scrollback.
    if (/^[›❯»>](?!\s*\d+\.)/.test(line)) return false;
    if (/^(?:[›❯»>]\s*)?\d+\.\s+\S+/.test(line)) options++;
  }
  return options > 0;
}

/** Return only after the latest authoritative read proves a writable composer. */
async function confirmTraexComposer(backend: PtyLike): Promise<void> {
  if (!backend.readScreen) throw new PromptNotWrittenError('TraeX screen reader is unavailable; prompt was not written');
  const deadline = Date.now() + 30_000;
  for (;;) {
    let screen: string;
    try { screen = await backend.readScreen(); }
    catch (error) {
      throw new PromptNotWrittenError(`TraeX screen could not be verified before paste; prompt was not written: ${errorMessage(error)}`);
    }
    if (isTraexQuestionScreen(screen)) {
      throw new PromptNotWrittenError('TraeX has a native question waiting for an answer; prompt was not written');
    }
    if (await readEmptyComposer(backend, screen, 'TraeX', TRAEX_ACTIVE_BUSY_PATTERN)) return;
    if (Date.now() >= deadline) throw new PromptNotWrittenError('TraeX has no ready composer; prompt was not written');
    await delay(100);
  }
}

export function createTraexAdapter(): CliAdapter {
  return {
    id: 'traex',
    capabilities: { resume: true, nativeInputReceipt: true },

    buildArgs({ resume, resumeSessionId, cwd, model, reasoningEffort, permissionMode }: AdapterSessionContext): string[] {
      const usable = usableResumeId(resumeSessionId);
      const isRealResume = Boolean(resume && usable);

      const args: string[] = [
        '--no-alt-screen',
        // 隐藏低额度模型提示；仅作用于本进程，不修改用户全局 config。
        '-c',
        'notice.hide_rate_limit_model_nudge=true',
      ];
      if (permissionMode === 'full-trust') {
        args.unshift('--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust');
        // fresh 与真正 resume 都预置 cwd 信任。我们的信任只来自进程级 -c、从不写盘，
        // 因此 resume 一个「首次启动仅靠 -c 预置信任」的会话时，若本次不带 -c，
        // 该目录仍是未受信任状态、照样弹文件夹信任页（真机 traex 0.207.1 已验证）。
        if (cwd) {
          args.push(...buildCwdTrustArgs(cwd));
        }
      }
      if (model && model.trim()) {
        args.push('--model', model.trim());
      }
      if (reasoningEffort) {
        args.push('-c', `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`);
      }
      if (cwd) {
        args.push('-C', cwd);
      }
      // 只做精确 id 续接；无 resumeSessionId 时新起会话（不支持 history
      // 反查机制）。
      if (isRealResume) {
        return ['resume', ...args, usable!];
      }
      return args;
    },

    async prepareInput(backend: PtyLike, ctx?: AdapterSessionContext): Promise<void> {
      await pollScreenReady(backend, 'TraeX', {
        busyPattern: TRAEX_ACTIVE_BUSY_PATTERN,
        cwd: ctx?.cwd,
        permissionMode: ctx?.permissionMode,
      });
    },

    async writeInput(backend: PtyLike, prompt: string): Promise<void> {
      prompt = prompt.replace(/\r\n?/g, '\n');
      // 与 Codex 相同的 bracketed-paste 策略：多行消息不能被内嵌 \n 拆成多个 turn。
      await pasteAndSubmit(backend, prompt, {
        beforePaste: () => confirmTraexComposer(backend),
        beforeEnter: async () => {
          let screen: string;
          try {
            if (!backend.readScreen) throw new Error('terminal screen reader unavailable');
            screen = await backend.readScreen();
          } catch (error) {
            throw new DriverRecoveryError(`TraeX screen could not be verified after paste; Enter was not sent and the prompt was not resent: ${errorMessage(error)}`, 'DRIVER_INPUT_UNCONFIRMED');
          }
          if (!isInputReady(screen, 'TraeX', TRAEX_ACTIVE_BUSY_PATTERN, prompt)) {
            const reason = isTraexQuestionScreen(screen) ? 'a native question' : 'a native menu or a different composer';
            throw new DriverRecoveryError(`TraeX showed ${reason} after paste; Enter was not sent and the prompt was not resent`, 'DRIVER_INPUT_UNCONFIRMED');
          }
        },
      });
    },

    /** 与 codex 同源：自己铸 rollout id。收到 dutydeck 的 `ses_<uuid>` 说明反查
     *  失败，`resume <未知id>` 起不来 → 返回 null，driver 改起新会话。 */
    buildResumeCommand(sessionId: string): string[] | null {
      if (isDutydeckSessionId(sessionId)) return null;
      return ['resume', sessionId];
    },

    isBusyScreen: isTraexBusyScreen,
    busyPattern: TRAEX_ACTIVE_BUSY_PATTERN,
    idleToBusyPattern: TRAEX_ACTIVE_BUSY_PATTERN,
    staticBusyPattern: TRAEX_STATIC_BUSY_PATTERN,
    // 只认真实 composer 证据（行首 ›/❯，排除带序号的选择器行）来清 latch：
    // 宽 readyPattern 也匹配排队屏自带的 `\d+% left` 状态栏，会误清。
    staticBusyClearPattern: /(?:^|[\n\r])\s*[›❯](?!\s*\d+\.)/,
    // traex 同时出现过 Codex 风格 `›` 和 Claude 风格 `❯`；启动公告/选择器屏
    // 也用 `❯ 1.` 当菜单光标，排除带序号的行。
    readyPattern: /(?:^|[\n\r])\s*[›❯](?!\s*\d+\.)|\d+% left/,
  };
}

export const traexProfile = {
  createAdapter: createTraexAdapter,
  discoveryOrder: 8,
  contributions: [
    { id: 'traex', name: 'TRAE', command: 'traex', adapterId: 'traex', capabilities: { pause: false, resume: true } },
  ],
  nativeOrder: 4,
  sessionId: (context, readers) => readers.traex.resolve(context),
  transcript: (options, readers) => new readers.traex(options),
  dataRoot: traeHome,
  insightClient: 'traex',
} satisfies CliProfile;
