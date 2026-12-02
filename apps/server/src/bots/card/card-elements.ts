// 多处卡片共用的元素构造。不 import 任何模块：commands.ts 等纯模块也要能引用。

type CardElement = Record<string, any>;

export const markdownElement = (elementId: string, content: string): CardElement => ({
  tag: 'markdown', element_id: elementId, content
});

const codePointWidth = (value: string, offset: number) => value.codePointAt(offset)! > 0xffff ? 2 : 1;

const codePointEnd = (value: string, limit: number): number => {
  if (value.length <= limit) return value.length;
  let end = 0;
  for (let count = 0; count < limit && end < value.length; count++) end += codePointWidth(value, end);
  return end;
};

export const takeCodePoints = (value: string, limit: number): string => {
  const end = codePointEnd(value, limit);
  if (end === value.length) return value;
  // Copy only the prefix so a retained excerpt cannot keep the full answer alive.
  return Buffer.from(value.slice(0, end), 'utf16le').toString('utf16le');
};

export const countCodePoints = (value: string): number => {
  let count = 0;
  for (let offset = 0; offset < value.length; offset += codePointWidth(value, offset)) count++;
  return count;
};

export const clipCardField = (value: string, limit: number) => {
  return codePointEnd(value, limit) === value.length ? value : `${takeCodePoints(value, Math.max(1, limit - 1))}…`;
};

export const escapeCardInline = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export const textFence = (text: string) => `\`\`\`text\n${text.replaceAll('```', '``\\`')}\n\`\`\``;

/**
 * Agent 产出的卡片 markdown 正文：保留 markdown 写法，只把能拼出飞书卡片标签（@ 人、彩色标签、字体、链接等）的 < 换成全角，
 * 平台就不会把 Agent 写的 <at id=all></at> 渲染成 @所有人。系统要 @ 的人由 renderGroupMention 另行拼在正文外。
 */
export const neutralizeCardTags = (value: string) =>
  value.replace(/<(?=\/?\s*(?:at|text_tag|font|a|link|local_datetime|number_tag|person|img|raw|br|hr)\b)/giu, '＜');

/** 标题行右侧带展开箭头的折叠面板；版式未传的项取最常用的值。 */
export const collapsiblePanel = (elementId: string, title: CardElement, elements: CardElement[], layout: {
  expanded?: boolean; verticalSpacing?: string; padding?: string; margin?: string; iconSize?: string;
} = {}): CardElement => ({
  tag: 'collapsible_panel', element_id: elementId, expanded: layout.expanded ?? false,
  direction: 'vertical', vertical_spacing: layout.verticalSpacing ?? '4px', padding: layout.padding ?? '4px 0px 0px 0px', margin: layout.margin ?? '0px',
  header: {
    title,
    vertical_align: 'center', icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', color: 'grey', size: layout.iconSize ?? '14px 14px' },
    icon_position: 'right', icon_expanded_angle: -180
  },
  elements
});

/** 带字符串 tag 的对象算一个组件，包含所有嵌套字段。 */
export const countCardComponents = (value: unknown): number => {
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + countCardComponents(item), 0);
  if (!value || typeof value !== 'object') return 0;
  const record = value as Record<string, unknown>;
  return (typeof record.tag === 'string' ? 1 : 0)
    + Object.values(record).reduce<number>((sum, item) => sum + countCardComponents(item), 0);
};

/** 容错解析卡片回调 action.value：字符串按 JSON 解析；结果不是普通对象时返回 undefined。 */
export const parseCardActionValue = (raw: unknown): Record<string, unknown> | undefined => {
  if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { return undefined; } }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
};
