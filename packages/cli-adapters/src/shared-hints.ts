/**
 * 会话提示块注入机制。Third-party attribution: see THIRD_PARTY_NOTICES.md.
 *
 * 用于引导 CLI 了解环境，并在需要时通过 `dutydeck session send` /
 * `dutydeck session ask`（通用回传通道，见 @dutydeck/relay）回传消息。
 * 注入机制保留：
 *
 *  - 不实现 `injectSessionContext` 的适配器（codex / gemini / opencode /
 *    cursor / kimi / traex）：driver 用 `prependRoutingBlock` 把路由块拼进
 *    首轮 prompt 前。
 *  - 实现 `injectSessionContext` 的适配器（grok 等）：适配器返回上下文块，
 *    driver 同样拼进首轮 prompt 前。
 *
 * 契约默认走 prompt 前缀。唯一例外是适配器实现了 `systemPromptArgs` 且本次启动
 * 探测通过（目前只有官方 Claude Code 2.1.201 起，用 `--append-system-prompt-file`）：
 * driver 在启动进程时把路由块和宿主给的会话固定说明写进会话私有目录、作为系统
 * 提示交给 CLI，之后内容没变的块不再键入；会话指纹、含本轮凭证的命令和其余
 * 每轮内容照旧键入。探测失败、其他适配器或接管的旧进程都按 prompt 前缀处理。
 *
 * ## 为什么回传命令这几行要「运行期算」
 *
 * 正确的命令前缀是 `'<node>' '<abs>/cli.js'` 这种绝对路径形态（理由见
 * `apps/server/src/lark/agent-tools/tools.ts` 的 `larkGroupToolsPrompt`：多安装共存时
 * 裸 `dutydeck` 可能命中另一个安装，其凭证在本会话无效）。静态常量拿不到运行期路径。
 *
 * 解法是**经会话 env 下发**：服务端注入子进程的 `dutydeck_relay_command` 就是那个
 * 运行期前缀，`relayHintLines(env)` 在拼文案时读回。所以下面的
 * `DUTYDECK_SHELL_HINTS` 退化为「与回传无关的通用提示」，回传相关的行由
 * `buildDutydeckRoutingBlock(locale, env)` 在运行期补。不传 env 时回退到
 * 「直接输出文本」的旧文案，行为不回归。
 */
import { relayHintLines, type RelayPromptEnv } from '@dutydeck/relay';

/** 与回传通道无关的通用提示（静态部分） */
export const DUTYDECK_SHELL_HINTS: readonly string[] = [
  '你运行在一个 IM 桥接的会话中：用户看不到你的终端，只能看到你回传的内容。',
  '多行或长内容用引号 / heredoc 包裹，避免被拆成多条消息。',
];

/**
 * 路由块文本。
 * @param locale 预留给后续语言选择；当前产品文案为中文
 * @param env    会话 env（含 relay 注入的 url/token/command）；不传则不含回传命令说明
 */
export function buildDutydeckRoutingBlock(locale?: string, env?: RelayPromptEnv): string {
  void locale;
  if (env?.dutydeck_frozen_materials === 'true') return '';
  return [
    '<dutydeck_routing>',
    ...DUTYDECK_SHELL_HINTS.map(hint => `  ${hint}`),
    ...relayHintLines(env ?? {}).map(hint => `  ${hint}`),
    '</dutydeck_routing>',
  ].join('\n');
}

/** 把路由块拼到首轮 prompt 前（非 injectSessionContext 适配器的注入入口）。 */
export function prependRoutingBlock(prompt: string, locale?: string, env?: RelayPromptEnv): string {
  return `${buildDutydeckRoutingBlock(locale, env)}\n\n${prompt}`;
}
