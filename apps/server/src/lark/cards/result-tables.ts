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

/** 手机上代码块里的宽表要横向滑动、中文也对不齐，所以改成每行一条：第一列加粗，其余写成「列名：值」。 */
const tableAsList = ({ header, rows }: MarkdownTable) => rows.map(row => {
  const [first = '', ...rest] = row;
  const lead = first && !/[*`[\]]/.test(first) ? `**${first}**` : first;
  return `- ${[lead, ...rest.map((cell, index) => cell && (header[index + 1] ? `${header[index + 1]}：${cell}` : cell))].filter(Boolean).join('；')}`;
}).join('\n') || `- ${header.join('；')}`;

/** 每段最多 4 个、合计最多 5 个表格；从前往后保留，多出的改成逐行列表。 */
export function limitMarkdownTables(parts: string[]): string[] {
  let left: number = larkCardTableLimits.card;
  return parts.map(part => {
    let kept = 0, cursor = 0, output = '';
    for (const table of markdownTables(part)) {
      if (kept < larkCardTableLimits.markdown && left > 0) { kept++; left--; continue; }
      output += `${part.slice(cursor, table.start)}${tableAsList(table)}${part[table.end - 1] === '\n' ? '\n' : ''}`;
      cursor = table.end;
    }
    return output + part.slice(cursor);
  });
}

const plainHeader = (text: string) => text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/<[^>]*>/g, '').replace(/\*\*|__|~~|[*`]/g, '')
  .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&').trim();

/**
 * 飞书表格组件只能放在卡片根节点，行高 auto 需要客户端 7.33+，更早的版本忽略它、每格只显示一行。
 * 列数对不齐、超过 50 列或缩进在列表里的表格不转换。
 */
const tableComponent = ({ header, align, rows, indented }: MarkdownTable, elementId: string): Record<string, unknown> | undefined => {
  if (rows.length <= markdownPageRows || indented || header.length > componentColumns || align.length !== header.length || rows.some(row => row.length !== header.length)) return undefined;
  return {
    tag: 'table', element_id: elementId, margin: '0px', page_size: componentPageRows, row_height: 'auto', row_max_height: '999px',
    header_style: { bold: true, background_style: 'grey', lines: 2 },
    columns: header.map((name, index) => ({ name: `c${index}`, display_name: plainHeader(name), data_type: 'markdown', horizontal_align: align[index], vertical_align: 'top' })),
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
