import { fromMarkdown } from 'mdast-util-from-markdown';

/** 逐行扫描时判断某一行在不在代码围栏里；围栏行本身也算在内。结束围栏要与开头同一种符号且不更短。 */
export const codeFenceTracker = () => {
  let open: string | undefined;
  return (line: string): boolean => {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (open === undefined) {
      // 反引号围栏的语言标记里不能再有反引号，否则那是一段行内代码。
      if (!marker || marker[1]![0] === '`' && marker[2]!.includes('`')) return false;
      open = marker[1]!;
      return true;
    }
    if (marker && marker[1]![0] === open[0] && marker[1]!.length >= open.length && !marker[2]!.trim()) open = undefined;
    return true;
  };
};

/**
 * 飞书的表格上限：单个 Markdown 组件最多 4 个表格，整张卡最多 5 个表格组件。官方没写 Markdown 表格是否计入整卡上限，
 * 外部项目报告超过时同样被拒收（230099 / ErrCode 11310），这里按计入处理。
 */
export const larkCardTableLimits = { markdown: 4, card: 5 } as const;
/** Markdown 表格一页固定显示 5 行；表格组件每页最多 10 行、最多 50 列。 */
const markdownPageRows = 5, componentPageRows = 10, componentColumns = 50;

interface MarkdownTable {
  start: number; end: number;
  header: string[]; align: Array<'left' | 'center' | 'right'>; rows: string[][];
  indented: boolean;
}

const delimiterRow = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
/** 按没有转义的 `|` 分格；`\|` 还原成字面的竖线。 */
const cellsOf = (line: string) => line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map(cell => cell.trim().replaceAll('\\|', '|'));

/** 代码块外的表格：表头行后面紧跟分隔行（| --- |），到第一行不带 `|` 的为止。 */
export function markdownTables(text: string): MarkdownTable[] {
  const found: MarkdownTable[] = [];
  const fenced = codeFenceTracker();
  let current: MarkdownTable | undefined;
  let previous: { line: string; start: number } | undefined;
  let offset = 0;
  for (const line of text.split('\n')) {
    const start = offset;
    offset = Math.min(text.length, start + line.length + 1);
    if (fenced(line) || !line.includes('|')) { current = previous = undefined; continue; }
    if (current) { current.rows.push(cellsOf(line)); current.end = offset; continue; }
    if (previous && delimiterRow.test(line)) {
      current = {
        start: previous.start, end: offset, header: cellsOf(previous.line), rows: [], indented: /^\s/.test(previous.line),
        align: cellsOf(line).map(cell => cell.endsWith(':') ? cell.startsWith(':') ? 'center' : 'right' : 'left')
      };
      found.push(current);
    }
    previous = { line, start };
  }
  return found;
}

interface MarkdownNode { type: string; value?: string; alt?: string | null; children?: MarkdownNode[]; position?: { start: { offset?: number }; end: { offset?: number } } }
/** 前面垫一个字，表头或单元格开头的 `#`、`-`、`1.` 就不会被当成标题或列表。 */
const parseInline = (source: string) => {
  const text = `x ${source}`;
  return { text, root: fromMarkdown(text) as MarkdownNode, raw: (node: MarkdownNode) => text.slice(node.position!.start.offset, node.position!.end.offset) };
};

/**
 * 单元格拼成一行之前，把在本格里只是普通字符的星号、反引号和单词边上的下划线换成飞书的转义写法，
 * 否则两格的 `2*3`、`4*5` 会跨格配成斜体。本格内成对的标记、代码、链接和网址不动。
 */
const inlineCell = (cell: string) => {
  if (!/[*`_]/.test(cell)) return cell;
  const { text, root, raw } = parseInline(cell);
  let output = '', cursor = 2;
  const visit = (node: MarkdownNode) => {
    if (node.type === 'text') {
      const start = Math.max(cursor, node.position!.start.offset!);
      output += text.slice(cursor, start) + raw(node).slice(start - node.position!.start.offset!)
        .replace(/https?:\/\/\S+|\\?[*`]|(?<![\p{L}\p{N}_])_+|_+(?![\p{L}\p{N}_])/gu, found => /^h/.test(found) ? found
          : found.replace(/^\\/, '').replaceAll('*', '&#42;').replaceAll('`', '&#96;').replaceAll('_', '&#95;'));
      cursor = node.position!.end.offset!;
    } else node.children?.forEach(visit);
  };
  visit(root);
  return output + text.slice(cursor);
};

/** 手机上代码块里的宽表要横向滑动、中文也对不齐，所以改成每行一条，每格写成「列名：值」，第一格的值加粗。 */
const tableAsList = ({ header, rows }: MarkdownTable, inline: (cell: string) => string) => {
  const names = header.map(inline);
  return rows.map(row => `- ${row.map((cell, index) => {
    if (!cell) return '';
    const value = inline(cell);
    return `${names[index] ? `${names[index]}：` : ''}${index === 0 && !/[*`[\]]/.test(value) ? `**${value}**` : value}`;
  }).filter(Boolean).join('；')}`).join('\n') || `- ${names.join('；')}`;
};

/** 每段最多 4 个、合计最多 5 个表格；从前往后保留，多出的改成逐行列表。 */
export function limitMarkdownTables(parts: string[]): string[] {
  // 逐格解析约 0.1 毫秒一格；这么长的正文在 24 KiB 的卡上放不下，本来就要转附件，不花时间转义。
  const inline = parts.reduce((sum, part) => sum + part.length, 0) > 32 * 1024 ? (cell: string) => cell : inlineCell;
  let left: number = larkCardTableLimits.card;
  return parts.map(part => {
    let kept = 0, cursor = 0, output = '';
    for (const table of markdownTables(part)) {
      if (kept < larkCardTableLimits.markdown && left > 0) { kept++; left--; continue; }
      output += `${part.slice(cursor, table.start)}${tableAsList(table, inline)}${part[table.end - 1] === '\n' ? '\n' : ''}`;
      cursor = table.end;
    }
    return output + part.slice(cursor);
  });
}

/**
 * 表格组件的列名是纯文字：去掉成对的 Markdown 标记，其余字符照原样。夹在字母数字之间的星号（2*3*4、单价*数量*折扣）
 * 和 `__init__` 这类标识符虽然能配成斜体或粗体，也按普通字符保留。
 */
const plainHeader = (source: string) => {
  const { text, root, raw } = parseInline(source);
  const plain = (node: MarkdownNode): string => {
    if (node.type === 'text') return node.value!.replace(/~~(?=\S)([^~]+)(?<=\S)~~/g, '$1');
    if (node.type === 'image') return node.alt ?? '';
    const inner = node.children?.map(plain).join('') ?? node.value ?? '';
    if (node.type !== 'strong' && node.type !== 'emphasis') return inner;
    const source = raw(node), marker = source.slice(0, node.type === 'strong' ? 2 : 1);
    const around = (text[node.position!.start.offset! - 1] ?? '') + (text[node.position!.end.offset!] ?? '');
    const literal = marker[0] === '_' && /^\w+$/.test(source) || (node.type === 'strong' ? /[A-Za-z0-9]/ : /[\p{L}\p{N}]/u).test(around);
    return literal ? `${marker}${inner}${marker}` : inner;
  };
  return plain(root).slice(2).trim();
};

/**
 * 飞书表格组件只能放在卡片根节点，行高 auto 需要客户端 7.33+，更早的版本忽略它、每格只显示一行。
 * 列数对不齐、超过 50 列或缩进在列表里的表格不转换；不同的列名去掉标记后重名或变成空白的也不转换，否则分不清是哪一列。
 */
const tableComponent = ({ header, align, rows, indented }: MarkdownTable, elementId: string): Record<string, unknown> | undefined => {
  if (rows.length <= markdownPageRows || indented || header.length > componentColumns || align.length !== header.length || rows.some(row => row.length !== header.length)) return undefined;
  const names = header.map(plainHeader);
  if (names.some((name, index) => name ? header[names.indexOf(name)] !== header[index] : header[index])) return undefined;
  return {
    tag: 'table', element_id: elementId, margin: '0px', page_size: componentPageRows, row_height: 'auto', row_max_height: '999px',
    header_style: { bold: true, background_style: 'grey', lines: 2 },
    columns: names.map((name, index) => ({ name: `c${index}`, display_name: name, data_type: 'markdown', horizontal_align: align[index], vertical_align: 'top' })),
    rows: rows.map(row => Object.fromEntries(row.map((cell, index) => [`c${index}`, cell])))
  };
};

/** 组件替换掉的那段 Markdown 原文，供核对「整份结论都在卡上」；只在同一次渲染里使用，不进卡片 JSON。 */
const componentSource = new WeakMap<object, string>();
export const tableComponentSource = (element: object) => componentSource.get(element);

/** 露在外面的正文：超过 5 行的表格换成表格组件，前后的文字各成一段 Markdown；没有这种表格时原样返回。 */
export function splitTableComponents(element: Record<string, unknown> & { content: string }): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = [];
  let cursor = 0, count = 0, texts = 0;
  const pushText = (content: string) => {
    if (content) result.push({ ...element, content, ...(texts++ ? { element_id: `${element.element_id}_${texts}` } : {}) });
  };
  for (const table of markdownTables(element.content)) {
    const component = tableComponent(table, `final_table_${count + 1}`);
    if (!component) continue;
    count++;
    pushText(element.content.slice(cursor, table.start));
    // 表格后面的空行跟着表格走，不单独成一段空文字。
    cursor = table.end + /^\s*/.exec(element.content.slice(table.end))![0].length;
    componentSource.set(component, element.content.slice(table.start, cursor));
    result.push(component);
  }
  pushText(element.content.slice(cursor));
  return result;
}
