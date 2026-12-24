/** 总览里一行「现状」的取法：从最终答复或提问里挑第一句有内容的话。纯规则，不调用模型。 */
import { redactCredentialText, redactCredentialValues } from './credential-redaction.js';

const fence = /^\s{0,3}(`{3,}|~{3,})/;
const listMarker = /^\s*(?:[-*+]|\d{1,9}[.)])\s+/;
const tableDelimiter = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const separator = /^\s*(?:(?:[-*_]\s*){3,}|[=-]+\s*)$/;
const skipped = [
  /^\s{0,3}#{1,6}(?:\s|$)/, // 标题
  /^\s*(\*\*|__)[^*_]{1,20}\1\s*[:：]?\s*$/, // 整行加粗的小标题
  /^\s*(?:!\[[^\]]*\]\([^)]*\)\s*)+$/, // 只有图片
  /^\s*(?:<[^>]*>\s*)+$/, // 只有 HTML 标签或注释
  /^\s*>?\s*$/,
  /^\s*warning:/i
];

/** 第一行正文的行号；没有正文时返回 -1。 */
function meaningfulLineIndex(lines: string[]): number {
  let open: string | undefined, blankBefore = true, indented = false, table = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const mark = fence.exec(line)?.[1];
    if (open) {
      if (mark && mark[0] === open[0] && mark.length >= open.length && line.trim() === mark) open = undefined;
      blankBefore = false;
      continue;
    }
    if (mark) { open = mark; continue; }
    if (!line.trim()) { blankBefore = true; table = false; continue; }
    indented = /^(?: {4}|\t)/.test(line) && !listMarker.test(line) && (indented || blankBefore);
    blankBefore = false;
    if (indented) continue;
    const next = lines[index + 1] ?? '';
    if (line.trimStart().startsWith('|') || (line.includes('|') && (table || next.includes('|') && tableDelimiter.test(next)))) { table = true; continue; }
    table = false;
    if (separator.test(line) || /^\s*(?:=+|-{2,})\s*$/.test(next) && !listMarker.test(line)) continue;
    if (skipped.some(pattern => pattern.test(line))) continue;
    return index;
  }
  return -1;
}

/** 超长单行只看前面这些字符，避免去标记的匹配拖慢。 */
const plainLimit = 4_000;

/** 去掉一行里的 Markdown 标记。 */
function plainText(line: string): string {
  const code: string[] = [];
  return line.slice(0, plainLimit)
    .replace(/`+([^`]*)`+/g, (_match, content: string) => `\u0000${code.push(content) - 1}\u0000`)
    .replace(/^\s*(?:>\s*)*/, '')
    .replace(listMarker, '')
    .replace(/^\[[ xX]\]\s+/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<(https?:\/\/[^>\s]+)>/g, '$1')
    .replace(/<\/?[a-zA-Z][^>]*>/g, '')
    .replace(/(\*\*|~~)(?=\S)([\s\S]*?\S)\1/g, '$2')
    .replace(/(^|[^\p{L}\p{N}_])__(?=\S)([^_]*\S)__(?![\p{L}\p{N}_])/gu, '$1$2')
    .replace(/(^|[^\p{L}\p{N}_*])([*_])(?=[^\s*_])([^*_]*[^\s*_])\2(?![\p{L}\p{N}_*])/gu, '$1$3')
    .replace(/\u0000(\d+)\u0000/g, (_match, index: string) => code[Number(index)] ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 正文第一行，已去掉 Markdown 标记并脱敏。必须先去标记再脱敏：加粗、行内代码或链接文字夹在字段名和值之间时，
 * 按原文匹配不到。脱敏连同前后几行一起做，字段名和值分在两行也能认出；私钥等按格式认的值先对整段处理。
 */
export function redactedExcerptLine(text: string): string | undefined {
  const lines = redactCredentialValues(text).split(/\r?\n/);
  const index = meaningfulLineIndex(lines);
  if (index < 0) return;
  // 只处理这一行附近：整段逐行去标记的耗时随答复长度涨，长答复一多总览首次读取要好几秒。
  const from = Math.max(0, index - 8);
  const plain = lines.slice(from, index + 4).map(plainText).join('\n');
  // 代码里保留下来的 * ` ~ 同样会隔开字段名；全角冒号规则不认。只有这样能认出更多时才用这个版本。
  const bare = plain.replace(/[*`~]/g, '').replace(/((?:password|passwd|pwd|token|secret|key|authorization|cookie)["']?\s*)：/gi, '$1: ');
  const redactedBare = redactCredentialText(bare);
  const redacted = (redactedBare === bare ? redactCredentialText(plain) : redactedBare).split('\n');
  // 多行的值整段替换后行数会变少；取到的任何一行都已经脱敏。
  return redacted[Math.min(index - from, redacted.length - 1)] || undefined;
}

/** 取第一句（太短就带上下一句），按字符截断。输入是已去标记的文字。 */
export function clipExcerpt(plain: string, limit = 80): string {
  let end = 0;
  for (const match of plain.matchAll(/[。！？]|[.!?](?=\s|$)/g)) {
    end = match.index + 1;
    if (end >= 12) break;
  }
  const sentence = end >= 12 ? plain.slice(0, end) : plain;
  const characters = Array.from(sentence);
  return characters.length <= limit ? sentence : `${characters.slice(0, limit - 1).join('').trimEnd()}…`;
}

/** 服务端凭据值经过同样的去标记处理后长什么样，用于在摘录里一并抹掉。 */
export const plainExcerptValue = (value: string): string => plainText(value);
