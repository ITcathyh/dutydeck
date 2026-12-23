/** 总览里一行「现状」的取法：从最终答复或提问里挑第一句有内容的话。纯规则，不调用模型。 */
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

/** 第一行正文（保留行内标记）；没有正文时返回 undefined。 */
export function meaningfulLine(text: string): string | undefined {
  const lines = text.split(/\r?\n/);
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
    return line;
  }
}

/** 去掉 Markdown 标记，取第一句（太短就带上下一句），按字符截断。 */
export function excerptText(line: string, limit = 80): string {
  const code: string[] = [];
  const plain = line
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
  let end = 0;
  for (const match of plain.matchAll(/[。！？]|[.!?](?=\s|$)/g)) {
    end = match.index + 1;
    if (end >= 12) break;
  }
  const sentence = end >= 12 ? plain.slice(0, end) : plain;
  const characters = Array.from(sentence);
  return characters.length <= limit ? sentence : `${characters.slice(0, limit - 1).join('').trimEnd()}…`;
}
