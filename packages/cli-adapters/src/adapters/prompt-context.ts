/**
 * 随用户消息送达的材料：宿主拼的说明、群上下文、引用等不再逐字键入，写成会话私有目录里的 0600 文件，
 * 由 Claude 的 UserPromptSubmit hook 在消息提交时作为 additionalContext 附上。
 *
 * hook 按提交正文的摘要找文件：人在终端里手打的消息、Claude 自己发起的轮次对不上，什么都拿不到。
 * 每份材料取走即删。Claude 对每个 hook 的 additionalContext 单独限 10,000 字符，超出只给模型 2,000 字符预览，
 * 所以启动时挂固定个数的 hook，每个送一段。
 */
import { createHash } from 'node:crypto';

export const promptContextHooks = 8;
/** 每段上限，给 Claude 的 10,000 字符限制留余量。 */
export const promptContextPartChars = 9_000;
/** 没被取走的材料最多留这么久；过期后同一条正文提交时 hook 报失败，由 Claude 拦下。 */
export const promptContextTtlMs = 10 * 60_000;
export const promptContextScriptFile = 'prompt-context.mjs';

/**
 * 提交正文里参与匹配的部分：Claude 会去掉首尾空白，粘贴的正文外面还会包一层标签；空白不参与比较。
 * 自包含（不引用模块里的其它东西），hook 脚本直接内联它的源码。
 */
function comparableBody(prompt: string): string {
  return prompt.replace(/^\s*<pasted_content id="([\w-]+)">\n([\s\S]*)\n<\/pasted_content id="\1">\s*$/, '$2').replace(/\s+/g, '');
}
export const promptContextKey = (prompt: string): string => createHash('sha256').update(comparableBody(prompt), 'utf8').digest('hex');
export const promptContextDigest = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** 写进会话私有目录的 hook 脚本：`node prompt-context.mjs <段号>`，stdin 是 Claude 的 hook 输入。 */
export function promptContextScript(): string {
  return `// dutydeck-prompt-context-v1
import { createHash } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const comparableBody = ${comparableBody.toString()};
const event = JSON.parse(readFileSync(0, 'utf8'));
const key = createHash('sha256').update(comparableBody(String(event.prompt ?? '')), 'utf8').digest('hex');
const path = join(dirname(fileURLToPath(import.meta.url)), \`prompt-context-\${key}-\${Number(process.argv[2])}.json\`);
let raw;
try { raw = readFileSync(path, 'utf8'); }
catch (error) { if (error.code === 'ENOENT') process.exit(0); throw error; }
const { expiresAt, text } = JSON.parse(raw);
if (typeof text !== 'string' || !(expiresAt > Date.now())) throw new Error('Dutydeck 随本条消息附带的材料已过期，消息没有发给 Claude。请清空输入框，在 Dutydeck 里重发。');
process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } }), () => unlinkSync(path));
`;
}
