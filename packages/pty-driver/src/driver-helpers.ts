/** PtyCliDriver 的无状态辅助函数与常量。 */
import { createHash } from 'node:crypto';
import { childEnvironment } from '@dutydeck/shared/child-environment';
import type { PermissionMode, PromptAssemblyData, PromptSegment, SessionPromptBlock } from '@dutydeck/shared';
import type { LaunchSystemPrompt } from '@dutydeck/cli-adapters';

/** 计划阶段（deny-all）里 CLI 弹出的工具确认一律拒绝，不发审批卡。 */
export const planPhaseDenyReason = '先出计划阶段不执行需要确认的操作，已被 Dutydeck 拒绝。请把这一步写进计划，等用户批准后再执行。';
export const maintenancePromptNotWritten = '上下文压缩还没结束，或无法确认终端已恢复，本条消息没有写入。请稍后重发；一直这样请发 /new 开新会话。';

/** 会话本身的权限模式（runtime 只给终端模式注入）：任务以 deny-all 运行时 CLI 仍按它启动。 */
export const sessionPermissionMode = (env: Record<string, string>): PermissionMode =>
  env.dutydeck_session_permission_mode === 'full-trust' || env.dutydeck_session_permission_mode === 'approve-reads' ? env.dutydeck_session_permission_mode : 'ask';

/** 写进终端前的提示词：换行统一成 \n，再删掉除 \n、\t 外的 C0/C1 控制字符。
 *  正文里夹带的 ESC[201~ 会提前结束括号粘贴，后面的换行就成了回车提交。 */
export const terminalSafePrompt = (text: string): string =>
  text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

export const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** 作为系统提示交付的会话固定说明。命令前缀和凭证只在每轮消息里，改过的说明会在消息里重发。 */
export function renderSystemPrompt(blocks: readonly SessionPromptBlock[]): string {
  return ['<dutydeck_session_context>',
    'Dutydeck 为本会话提供的固定说明，整个会话有效。命令前缀和本轮凭证见每轮消息；消息里出现同类说明的新版本时，以消息为准。',
    ...blocks.map(block => `\n${block.content}`), '</dutydeck_session_context>'].join('\n');
}

/** 去掉进程启动时已作为系统提示交付、内容未变的固定段；拼回去对不上原文时原样键入。 */
export function omitDeliveredSegments(prompt: string, segments: readonly PromptSegment[] | undefined, delivered: LaunchSystemPrompt | undefined): { text: string; omitted: NonNullable<PromptAssemblyData['systemPrompt']> } {
  const digests = new Set(delivered?.map(block => block.digest));
  if (!segments || !digests.size || segments.map(segment => segment.text).join('') !== prompt) return { text: prompt, omitted: [] };
  const omitted: NonNullable<PromptAssemblyData['systemPrompt']> = [];
  let text = '';
  let gap = false;
  for (const segment of segments) {
    if (segment.fixed && digests.has(segment.fixed.digest)) {
      omitted.push({ kind: segment.fixed.kind, chars: delivered!.find(block => block.digest === segment.fixed!.digest)!.chars, sha256: segment.fixed.digest });
      gap = true;
      continue;
    }
    // Where a block was left out, keep exactly one blank line between its neighbours.
    if (gap) text = text ? `${text.replace(/\n+$/, '')}\n\n${segment.text.replace(/^\n+/, '')}` : segment.text.replace(/^\n+/, '');
    else text += segment.text;
    gap = false;
  }
  if (gap) text = text.replace(/\n+$/, '');
  return omitted.length ? { text, omitted } : { text: prompt, omitted };
}

/** 屏幕行和提示词按同一口径比较：框线当空白，连续空白折成一个。 */
export const screenText = (text: string): string =>
  text.replace(/[─━│┌┐└┘├┤┬┴┼╭╮╯╰]/g, ' ').replace(/\s+/g, ' ').trim();

/** seen：本轮开始时已在屏上的行，以及已判定为输入框或回显的行；prompt：写入的提示词。 */
export interface TurnEcho { seen: Set<string>; prompt: string }

/** 本轮新出现的 CLI 输出行：已在屏上的行、输入框和提示词回显（含折行片段）都不算。 */
export function isTurnOutputLine(line: string, echo: TurnEcho, readyPattern?: RegExp): boolean {
  const text = screenText(line);
  if (echo.seen.has(text)) return false;
  const body = text.replace(/^[❯›»>$#]+\s*/, '');
  if (body !== '' && !readyPattern?.test(line) && !echo.prompt.includes(body)) return true;
  echo.seen.add(text);
  return false;
}

export const DEFAULT_COLS = 120;
export const DEFAULT_ROWS = 30;
/** raw_terminal 节流窗口：窗口内屏幕文本没变就不发。 */
export const RAW_TERMINAL_THROTTLE_MS = 200;

export function mergedEnv(agentEnv: Record<string, string>): Record<string, string> {
  // 剥离桥接进程自身的 ANTHROPIC_* / CLAUDE_* 环境变量——这些是 dutydeck
  // daemon 的运行身份，不是被桥接 CLI 的。CLI 应该用自己的配置（~/.claude/）
  // 或 agent.env 里显式声明的变量。
  return childEnvironment(process.env, agentEnv, { stripClaude: true });
}
