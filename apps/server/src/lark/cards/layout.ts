import { collapsiblePanel, countCardComponents, clipCardField, countCodePoints, takeCodePoints } from '../../bots/card/card-elements.js';
import { toolIcon, toolKindLabel, type TraceToolKind } from './tool-kind.js';
import { sideUsage } from '../inbox/side-question.js';
import { redactTraceText } from '../../platform/secret-redaction.js';
import type { LarkCardInput, PublishedProgress } from '../api/types.js';
import { cardLinkElements } from '../../bots/card-links.js';
import { LarkServiceError } from '../../bots/errors.js';
import {
  type LarkCardCapabilities,
  buildLarkCardActions,
  buildLarkCardFollowUpActions,
  safeLarkWebUrl,
  buildLarkCardDetailButton
} from '../../bots/card/card-actions.js';
import { larkElapsedLabel, larkUserStatus, larkStoppedAtLabel, larkConclusionHeadline } from './status.js';
import { larkSessionDetailUrl } from './detail-link.js';
import { needsYouLine, needsYouRequest, renderNeedsYouMentions } from './needs-you.js';
import { codeFenceTracker, limitMarkdownTables, splitTableComponents, tableComponentSource } from './result-tables.js';

// header 的 template 是整条卡宽的饱和色块，一张卡上最重的一块颜色，也是在群里滚动时
// 唯一能不读字就分出来的东西：灰=排队或已取消，蓝=在跑，绿=跑完，红=失败。
// 等人处理的卡在 buildLarkCard 里强制转 orange——橙色在这套配色里没有别的用途，
// 一眼就能从一片蓝绿里跳出来。
const statePresentation = {
  queued: { title: '排队中', color: 'grey', template: 'grey' },
  running: { title: '正在执行', color: 'wathet', template: 'blue' },
  completed: { title: '已完成', color: 'green', template: 'green' },
  failed: { title: '已失败', color: 'red', template: 'red' },
  interrupted: { title: '已中断', color: 'grey', template: 'grey' },
  cancelled: { title: '已取消', color: 'grey', template: 'grey' },
  reconcile_required: { title: '需要核对', color: 'orange', template: 'orange' },
  legacy_unresolved: { title: '需要核对', color: 'orange', template: 'orange' }
} as const;

// 标题按显示宽度截（汉字算 2），约 22 个汉字：电脑上一行，手机上最多两行。
const clipTitleWidth = (text: string, limit = 44) => {
  let width = 0;
  let clipped = '';
  for (const char of text) {
    width += char.charCodeAt(0) <= 0xff ? 1 : 2;
    if (width > limit) return `${clipped.replace(/[\s，。、；：！？,.;:!?]+$/u, '')}…`;
    clipped += char;
  }
  return text;
};
// 卡片 Markdown 转成会话列表预览用的纯文本。
const plainCardText = (content: unknown) => typeof content === 'string'
  ? content.replace(/<[^>]*>/g, '').replace(/\*\*/g, '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
    .replace(/\s+/g, ' ').trim().slice(0, 100)
  : '';

const findCardElement = (elements: unknown, id: string): Record<string, unknown> | undefined => {
  if (!Array.isArray(elements)) return undefined;
  for (const element of elements as Array<Record<string, unknown>>) {
    if (!element || typeof element !== 'object') continue;
    if (element.element_id === id) return element;
    const nested = findCardElement(element.elements, id) ?? findCardElement(element.columns, id);
    if (nested) return nested;
  }
  return undefined;
};

// 仅从实际发出的卡片选公开字段。标题也可能是命令、路径或被截断的片段，不能作为解释依据。
export function publishedProgress(content: string): PublishedProgress {
  const elements = JSON.parse(content).body?.elements;
  const read = (id: string) => {
    const value = findCardElement(elements, id)?.content;
    if (typeof value !== 'string' || value.length > 400) return;
    const text = value.replace(/<\/?font[^>]*>|\*\*/g, '').trim();
    if (!text || text.length > 200 || redactTraceText(text) !== text
      || /[<>\x00-\x1f\x7f@\/`\\]|&(?:lt|gt);|\.\.\.|…|\[REDACTED\]|运行命令[：:]|\b(?:token|password|secret|authorization)\b/i.test(text)) return;
    return text;
  };
  const phase = read('current_title');
  // 详细模式仅复述卡片图标对应的工具类别，绝不转抄工具参数、输入和输出。
  const current = elements?.find((item: Record<string, unknown>) =>
    item.tag === 'interactive_container' && String(item.element_id).startsWith('trace_group_'));
  const records = findCardElement([current], 'current_records')?.elements ?? current?.elements;
  const tool = Array.isArray(records) ? [...records].reverse().find(item => String(item.element_id).startsWith('trace_tool_')) : undefined;
  const token = (tool?.header?.title ?? tool)?.icon?.token;
  const kind = (Object.keys(toolKindLabel) as TraceToolKind[]).find(key => token === toolIcon(key));
  const step = read('current_now') ?? (kind && `最近一步：${toolKindLabel[kind]}`);
  const summary = read('background_work');
  const details = findCardElement(elements, 'background_work_details')?.elements;
  const lines = Array.isArray(details) && typeof details[0]?.content === 'string' ? details[0].content.split('\n') : [];
  const published = lines.filter((line: string) =>
    /^- (?:子 Agent|后台命令|监控) · (?:运行中|失败|到期，停止待确认|已完成|已停止|已终止|状态待确认)$/.test(line));
  const background = summary && [summary, ...published].join('\n').length <= 200 ? [summary, ...published].join('\n') : summary;
  return { ...(phase ? { phase } : {}), ...(step ? { step } : {}), ...(background ? { background } : {}) };
}

// 结果卡的长文只露出开头约 500 字，其余收进折叠面板。只在段落边界（代码块外的空行）切，
// 表格内部没有空行，因此不会被切开。切出的两段拼起来与原文逐字相等——结果交付靠
// larkCardFinalOutputText 判断整份结论是否都在卡上，差一个字符就会改发附件。
// 长度都按卡上看得到的字数算：链接只算文字，网址不算。能收起的不到 400 字时不折叠。
const foldThreshold = 800;

const foldHeadTarget = 500;
const foldHeadMax = 1_200;
const foldMinRest = 400;
const visibleText = (text: string) => text.replace(/!?\[([^\]\n]*)\]\(\s*[^)\s]+(?:\s+"[^"\n]*")?\s*\)/g, '$1');
export const splitLongResult = (text: string): [string, string] | undefined => {
  if (visibleText(text).length <= foldThreshold) return undefined;
  let cut: number | undefined;
  let offset = 0;
  let visible = 0;
  let inFence = false;
  while (visible < foldHeadMax) {
    const newline = text.indexOf('\n', offset);
    if (newline < 0) break;
    const line = text.slice(offset, newline);
    visible += visibleText(line).length + 1;
    if (visible > foldHeadMax) break;
    offset = newline + 1;
    if (/^\s*(?:```|~~~)/.test(line)) inFence = !inFence;
    else if (!inFence && visible >= 150 && !line.trim()) {
      const nextNewline = text.indexOf('\n', offset);
      if (!/\S/.test(text.slice(offset, nextNewline < 0 ? undefined : nextNewline))) continue;
      cut = offset;
      if (visible >= foldHeadTarget) break;
    }
  }
  if (cut === undefined || visibleText(text.slice(cut)).length < foldMinRest) return undefined;
  return [text.slice(0, cut), text.slice(cut)];
};
// 在组装时折叠，裁剪器仍按原有扁平结构保留最新记录；标题计数对应裁剪后的内容。
const foldCurrentRecords = (group: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
  if (group?.tag !== 'interactive_container' || !Array.isArray(group.elements)) return group;
  const items = group.elements as Record<string, unknown>[];
  const tools = items.filter(el => String(el.element_id ?? '').startsWith('trace_tool_'));
  if (tools.length <= 1) return group;
  return {
    ...group,
    elements: [
      ...items.filter(el => !tools.includes(el)),
      collapsiblePanel('current_records', { tag: 'markdown', content: `执行记录（${tools.length} 条）`, text_size: 'notation' }, tools)
    ]
  };
};

const foldLongResult = (element: Record<string, unknown>, [head = '', rest]: string[], tableComponents: boolean): Array<Record<string, unknown>> => {
  const exposed = { ...element, content: head };
  const shown = tableComponents ? splitTableComponents(exposed) : [exposed];
  if (rest === undefined) return shown;
  const restChars = countCodePoints(visibleText(rest).trim());
  const approx = (restChars >= 1_000 ? Math.round(restChars / 100) * 100 : Math.max(10, Math.round(restChars / 10) * 10)).toLocaleString('en-US');
  return [
    ...shown,
    // 表格组件不能放进折叠面板，这一段里的表格保持 Markdown。
    collapsiblePanel('final_output_more', { tag: 'markdown', content: `<font color='grey'>其余内容 · 约 ${approx} 字</font>`, text_size: 'notation' },
      [{ ...element, element_id: 'final_output_rest', content: rest }])
  ];
};

/** 只改写正文里的文字：代码块和行内代码原样保留。 */
const mapResultProse = (text: string, map: (prose: string, wholeLine: boolean) => string) => {
  const fenced = codeFenceTracker();
  return text.split('\n').map(line => {
    if (fenced(line)) return line;
    let output = '', cursor = 0;
    for (const code of line.matchAll(/(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/g)) {
      output += map(line.slice(cursor, code.index), false) + code[0];
      cursor = code.index + code[0].length;
    }
    return output + map(line.slice(cursor), cursor === 0);
  }).join('\n');
};
const markdownImage = /!\[([^\]\n]*)\]\(\s*([^)\s]+)(?:\s+"[^"\n]*")?\s*\)/g;
const remoteImage = (target: string) => /^https?:\/\//i.test(target);

/** 正文里引用的、既不是网址也不是飞书图片编号的图片目标，去重后按出现顺序返回。 */
export const larkResultLocalImages = (text: string): string[] => {
  const targets = new Set<string>();
  if (text.includes('](')) mapResultProse(text, prose => {
    for (const [, , target] of prose.matchAll(markdownImage)) if (!target!.startsWith('img_') && !remoteImage(target!)) targets.add(target!);
    return prose;
  });
  return [...targets];
};

/**
 * 飞书卡片的 Markdown 图片只认上传后的 img_ key，目标是网址或本地路径时整张卡会被拒收（200570）。
 * 结果卡上把已上传的本地图片换成图片编号，其余图片语法改成普通链接（网址）或文字（其他）。
 * 飞书只在电脑上悬停时显示图片说明，所以单独成行的图片把说明另写在下面一行。
 * 指向本机路径的链接（目标以 / ~ file:// 开头，或没有协议且不是 http(s)）在手机上点不开，
 * 降级为行内代码文字；http(s) 与 mailto: 这类带协议的链接不变。
 * 代码块和行内代码里的原样保留。只改卡面：落库的结果元素和附件仍是原文。
 */
export const larkCardResultMarkdown = (text: string, imageKeys: Record<string, string> = {}) => {
  if (!text.includes('](')) return text;
  const localTarget = (target: string) => /^(?:[/~]|file:\/\/)/i.test(target) || (!/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith('//'));
  return mapResultProse(text, (prose, wholeLine) => prose
    .replace(markdownImage, (image, alt: string, target: string, offset: number) => {
      if (target.startsWith('img_')) return image;
      if (Object.hasOwn(imageKeys, target)) {
        const lead = prose.slice(0, offset);
        const alone = wholeLine && /^\s*(?:(?:[-*+]|\d+[.)])\s+)?$/.test(lead) && !prose.slice(offset + image.length).trim();
        return `![${alt}](${imageKeys[target]})${alone && alt ? `\n${' '.repeat(lead.length)}<font color='grey'>${alt}</font>` : ''}`;
      }
      return remoteImage(target) ? `[${alt || target}](${target})` : alt || target;
    })
    .replace(/(?<!!)\[([^\]\n]*)\]\(\s*([^)\s]+)(?:\s+"[^"\n]*")?\s*\)/g,
      (link, label: string, target: string) => localTarget(target) ? `\`${(label || target).replaceAll('`', "'")}\`` : link));
};

/** 结论里以「需要你：」开头的行：卡上单独渲染成醒目块，不留在正文里（代码块里的不算）。 */
export const larkCardNeedsYou = (text: string): { body: string; needs: string[] } => {
  if (!text.includes('需要你')) return { body: text, needs: [] };
  let inFence = false;
  const needs: string[] = [];
  const kept = text.split('\n').filter(line => {
    if (/^\s*(?:```|~~~)/.test(line)) { inFence = !inFence; return true; }
    if (inFence || !needsYouLine.test(line)) return true;
    needs.push(line.replace(/^\s*(?:[-*+]\s+)?/, '').trim());
    return false;
  });
  if (!needs.length) return { body: text, needs };
  const body = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  // 整段结论都是「需要你」行时保持原样：不能让结论正文变空。
  return body ? { body, needs } : { body: text, needs: [] };
};
type ResultPresentation = Pick<LarkCardInput, 'needsYouMentions' | 'resultImages' | 'plainResult'>;
/** 结论的卡面写法：开头一段和折叠段（短结论只有一段），以及拿出来单独显示的「需要你：」行。 */
const larkCardResultParts = (text: string, input: ResultPresentation) => {
  const { body, needs } = larkCardNeedsYou(renderNeedsYouMentions(larkCardResultMarkdown(text, input.plainResult ? undefined : input.resultImages?.keys), input.needsYouMentions));
  return { parts: limitMarkdownTables(splitLongResult(body) ?? [body]), needs };
};
/** 结果卡上结论正文实际展示的文字：卡面改写之后，再拿掉「需要你：」行、把超限的表格改成列表。 */
export const larkCardShownResult = (text: string, input: ResultPresentation = {}) => larkCardResultParts(text, input).parts.join('');

/** 正文之后的图片区：Agent 直接返回的图片，以及还有几张没显示（没传上去、退回了文字，或节选里没有）。 */
const resultImageElements = ({ resultImages: images, plainResult }: ResultPresentation, shown: string): Array<Record<string, unknown>> => {
  if (!images) return [];
  const agent = plainResult ? [] : images.agent;
  const missing = images.missing + images.agent.length - agent.length + [...new Set(Object.values(images.keys))].filter(key => !shown.includes(key)).length;
  return [
    ...(agent.length ? [{ tag: 'markdown', element_id: 'result_images', content: agent.map(key => `![Agent 返回的图片](${key})`).join('\n\n'), margin: '0px' }] : []),
    ...(missing ? [{ tag: 'markdown', element_id: 'result_images_note', content: `<font color='grey'>有 ${missing} 张图片没有显示在卡片上，可到 Web 工作台或会话的工作目录里查看。</font>`, text_size: 'notation', margin: '0px' }] : [])
  ];
};

/** 卡上实际展示的完整结论：开头一段（换成表格组件的按原 Markdown 算）加上折叠里的其余部分。认不出来源的表格按缺失处理。 */
export const larkCardFinalOutputText = (elements: Array<Record<string, unknown>>) => {
  const shown = elements.filter(element => /^final_(?:output(?:_\d+)?|table_\d+)$/.test(String(element.element_id ?? '')))
    .map(element => element.tag === 'table' ? tableComponentSource(element) : element.content);
  if (!shown.length || shown.some(text => typeof text !== 'string')) return undefined;
  const rest = findCardElement(elements, 'final_output_rest');
  return shown.join('') + (typeof rest?.content === 'string' ? rest.content : '');
};

/** 卡上用了上传的图片或表格组件：被平台拒收时还可以退回纯 Markdown 重发。 */
export const larkCardHasRichResult = (input: LarkCardInput, elements: Array<Record<string, unknown>>) => !input.plainResult
  && (Boolean(input.resultImages && (Object.keys(input.resultImages.keys).length || input.resultImages.agent.length))
    || elements.some(element => element.tag === 'table' && tableComponentSource(element) !== undefined));

const cardFieldLimits = {
  taskName: 160,
  agentName: 64,
  workspace: 160,
  taskId: 96,
  sessionId: 128,
  webBaseUrl: 512,
  imageKey: 256
} as const;

/** 本地保守预算，限制二次 JSON 序列化后的请求体，不是平台硬上限。 */
export const larkCardSafeLimits = { bytes: 24 * 1024, components: 180 } as const;
export const larkCardSnapshotLimits = { bytes: 16 * 1024, components: 120 } as const;
const cardBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
// 未知投递目标时预留收件人与幂等字段；发送时使用实际字段重新核对。
const defaultCardRequestFields = { receive_id: 'x'.repeat(1024), msg_type: 'interactive', reply_in_thread: true, uuid: 'x'.repeat(50) };
export const larkCardRequestBytes = (card: unknown, fields: Record<string, unknown> = defaultCardRequestFields) =>
  cardBytes({ ...fields, content: JSON.stringify(card) });
/**
 * 超预算时从一个执行分组里剥掉一段工具内容，剥到只剩第一段就停手。
 *
 * 绝不剥成空：一个点开什么都没有的折叠箭头比直接删掉整个阶段更糟——它承诺了内容却不给。
 * 已经只剩一段的面板不再重复剥，否则外层裁剪循环不会推进；此时循环会转去删整个阶段，
 * 并附上省略提示，读者至少知道有东西被拿掉了。
 *
 * 快照裁剪（boundLarkCardElements）和整卡裁剪（buildLarkCard）共用这一份判断，
 * 两处曾各有一份副本，行为一旦分叉就会出现「快照留着、整卡剥空」这种无法复现的差异。
 */
const stripFirstToolSection = (group: Record<string, unknown>): boolean => {
  const groupElements = Array.isArray(group.elements) ? group.elements as Array<Record<string, unknown>> : [];
  const toolIndex = groupElements.findIndex(element => {
    if (typeof element.element_id !== 'string' || !element.element_id.startsWith('trace_tool_')) return false;
    return (Array.isArray(element.elements) ? element.elements : []).length > 1;
  });
  if (toolIndex < 0) return false;
  const tool = groupElements[toolIndex] as Record<string, unknown>;
  tool.elements = [(tool.elements as Array<Record<string, unknown>>)[0]!];
  return true;
};

const hasCardControl = (value: unknown): boolean => Array.isArray(value) ? value.some(hasCardControl)
  : Boolean(value && typeof value === 'object' && (['button', 'form', 'select_static', 'multi_select_static', 'input'].includes(String((value as Record<string, unknown>).tag))
    || Object.values(value).some(hasCardControl)));

const isTraceGroup = (element: Record<string, unknown>) =>
  typeof element.element_id === 'string' && element.element_id.startsWith('trace_group_');

/** 省略提示的 id 与已省略分组数；legacyNoticeId 用来认出旧数据里另一种前缀的同一条提示。 */
type TraceOmission = { noticeId: string; legacyNoticeId?: string; omittedGroups: number };

const upsertOmissionNotice = (elements: Array<Record<string, unknown>>, omission: TraceOmission) => {
  const notice = {
    tag: 'markdown', element_id: omission.noticeId,
    content: `<font color='grey'>内容较长，已省略 ${omission.omittedGroups} 个较早执行分组。</font>`,
    text_size: 'x-small', margin: '4px 0px'
  };
  const index = elements.findIndex(element =>
    element.element_id === omission.noticeId || (omission.legacyNoticeId !== undefined && element.element_id === omission.legacyNoticeId));
  if (index >= 0) elements[index] = notice;
  else {
    const firstGroup = elements.findIndex(isTraceGroup);
    elements.splice(firstGroup < 0 ? elements.length : firstGroup, 0, notice);
  }
};

/**
 * 从最旧的 trace 分组裁掉一步，原地修改 mainElements；没有 trace 分组可裁时返回 false。
 * 快照裁剪和整卡裁剪共用，两处只有省略提示 id 和预算不同。
 */
const trimOldestTraceGroup = (mainElements: Array<Record<string, unknown>>, omission: TraceOmission): boolean => {
  const groupIndex = mainElements.findIndex(element => isTraceGroup(element) && !hasCardControl(element));
  if (groupIndex < 0) return false;
  const group = mainElements[groupIndex] as Record<string, unknown>;
  const groupElements = Array.isArray(group.elements) ? group.elements as Array<Record<string, unknown>> : [];
  const remainingGroups = mainElements.filter(isTraceGroup).length;
  // 优先从最旧分组中剥离工具输入输出，保留可扫描的分组结构；
  // 仅当分组已无内容可剥离时，才删除整个分组。
  if (stripFirstToolSection(group)) return true;
  // 只剩一个 trace 分组时，优先从分组内部移除最旧的子元素，保留最近的活动，避免整组被丢弃后用户什么都看不到。
  if (remainingGroups === 1 && groupElements.length > 1) {
    const hasTitle = ['current_title', 'current_head'].includes(String((groupElements[0] as Record<string, unknown>)?.element_id));
    group.elements = hasTitle && groupElements.length > 2 ? [groupElements[0], ...groupElements.slice(2)] : groupElements.slice(1);
    return true;
  }
  mainElements.splice(groupIndex, 1);
  omission.omittedGroups++;
  upsertOmissionNotice(mainElements, omission);
  return true;
};

export function boundLarkCardElements(elements: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const withinLimits = (value: unknown) => cardBytes(value) <= larkCardSnapshotLimits.bytes
    && countCardComponents(value) <= larkCardSnapshotLimits.components;
  const mainElements = [...elements];
  // 旧快照里的省略提示 id 是 dockmux_ 前缀，认不出来就会 upsert 成第二条。
  const omission: TraceOmission = { noticeId: 'dutydeck_snapshot_omission', legacyNoticeId: 'dockmux_snapshot_omission', omittedGroups: 0 };
  while (!withinLimits(mainElements)) {
    if (trimOldestTraceGroup(mainElements, omission)) continue;
    // 步骤总数和最后失败的步骤很小，照样带上；它们也不能被当成正文。
    const meta = mainElements.filter(element => ['trace_steps', 'trace_summary', 'failure_step'].includes(String(element.element_id)));
    const fallbackText = String((mainElements.find(element => element.element_id === 'final_output') as any)?.content
      ?? (mainElements.find(element => element.tag === 'markdown' && !meta.includes(element)) as any)?.content ?? '内容过长');
    return [
      ...mainElements.filter(element => ['task_report', 'credential_use', 'conclusion_refs'].includes(String(element.element_id))),
      ...meta,
      { tag: 'markdown', element_id: 'final_output', content: fallbackText.length > 4_000 ? `${takeCodePoints(fallbackText, 3_999)}…` : fallbackText, text_align: 'left', text_size: 'normal_v2', margin: '0px' },
      { tag: 'markdown', element_id: 'dutydeck_snapshot_omission', content: "<font color='grey'>卡片内容超过本地安全预算，过程记录已收起。</font>", text_size: 'x-small', margin: '8px 0px 0px 0px' }
    ];
  }
  return mainElements;
}

const withinCardLimits = (card: unknown, fields?: Record<string, unknown>) => larkCardRequestBytes(card, fields) <= larkCardSafeLimits.bytes && countCardComponents(card) <= larkCardSafeLimits.components;

export const larkLongTurnNoteId = 'long_turn_note';

export function buildLarkCard(input: LarkCardInput = {}, requestFields?: Record<string, unknown>) {
  const { cardBody, ...hostInput } = input;
  const base = buildDefaultLarkCard(cardBody ? { ...hostInput, elements: [] } : hostInput, requestFields);
  // Preserve custom body handling; the extra budget check only gates optional links.
  const card = cardBody ? { ...base, body: { direction: 'vertical', padding: '10px 12px', ...cardBody } } : base;
  const links = cardBody || input.cardKind ? cardLinkElements(input.cardLinks, input.sessionId) : [];
  if (!links.length) return card;
  const linked = { ...card, body: { ...card.body, elements: [...card.body.elements, ...links] } };
  return withinCardLimits(linked, requestFields) ? linked : card;
}

function buildDefaultLarkCard(input: LarkCardInput, requestFields?: Record<string, unknown>) {
  const withinLimits = (card: unknown) => withinCardLimits(card, requestFields);
  const compactAsk = input.adhdMode === true && input.readOnly === true && !input.cardKind;
  const state = input.state ?? 'running';
  const presentation = statePresentation[state];
  if (!presentation) throw new LarkServiceError('INVALID_CARD_STATE', `Unsupported Lark card state: ${String(state)}`, 400);
  const taskName = clipCardField((input.taskName?.trim() || 'Dutydeck').replace(/\s+/g, ' '), cardFieldLimits.taskName);
  const taskId = clipCardField(String(input.taskId ?? Date.now()).trim() || 'task', cardFieldLimits.taskId);
  const agentName = clipCardField((input.agentName?.trim() || 'Dutydeck').replace(/\s*[（(][^()（）]*[)）]\s*$/, '').trim() || 'Dutydeck', cardFieldLimits.agentName);
  const sessionId = input.sessionId?.trim() ? clipCardField(input.sessionId.trim(), cardFieldLimits.sessionId) : undefined;
  const webBaseUrl = input.webBaseUrl?.trim() ? clipCardField(input.webBaseUrl.trim(), cardFieldLimits.webBaseUrl) : undefined;
  const loadingImageKey = input.loadingImageKey?.trim() ? clipCardField(input.loadingImageKey.trim(), cardFieldLimits.imageKey) : undefined;
  const elapsedSeconds = Number(input.elapsedSeconds ?? 0);
  if (!Number.isFinite(elapsedSeconds) || elapsedSeconds < 0) throw new LarkServiceError('INVALID_ELAPSED_SECONDS', 'elapsedSeconds must be a non-negative number', 400);
  const content = input.markdown !== undefined ? String(input.markdown) : state === 'completed' ? '任务已完成。' : '';
  // 调用方显式传 statusLabel，是在说这张卡的状态不是本 state 的默认说法：workflow 的
  // 审批卡传「等待审批」、提问卡传「等待回答」、办结卡传「已处理」。下面两条
  // 「状态已经由别处表达了」的省略规则必须给它让路——省掉之后，一张停下来等人的卡上
  // 只剩一个表示「正在跑」的转圈图标，语义正好是反的。
  const explicitStatusLabel = Boolean(input.statusLabel?.trim());
  const liveTitle = explicitStatusLabel
    ? clipCardField(input.statusLabel!.trim(), 32)
    : state === 'running' ? '执行中' : state === 'completed' && input.cardKind === 'result' ? '运行完成' : presentation.title;
  // 操作按钮统一由 card-actions.ts 这一唯一事实源决定：渲染端与 coordinator 回调端
  // 共用同一张能力表，因此不可能出现「界面上有按钮但回调拒绝执行」的死按钮。
  //
  // capabilities 未注入时的默认值刻意保留 cancel/interrupt/retry：
  // buildLarkCard 是公开 API（routes.ts、对账补发都在用），默认全 false 会让这些
  // 既有卡片静默丢掉主操作——那是功能回退，不是安全收益。真正的死按钮风险由
  // coordinator 注入真实能力来消除（见 capabilitiesForTask）。
  // canRefresh 例外：它依赖 coordinator 的 requestUpdate 心跳句柄，进程内不存在
  // 等价物，未显式声明时必须为 false，否则点了必然失败。
  const baseCapabilities: LarkCardCapabilities = input.capabilities ?? {
    canCancelQueued: true,
    canInterrupt: true,
    canRetry: input.retryable !== false,
    canRefresh: false,
    // 没有 sessionId 时回退到任务中心根路径。Web 路由只认 /sessions/:id，
    // 裸 /sessions 会命中 not-found——那等于把「查看详情」指向一个死页面。
    ...(webBaseUrl ? { webUrl: sessionId ? `${webBaseUrl}/sessions/${encodeURIComponent(sessionId)}` : `${webBaseUrl}/` } : {})
  };
  const actionCapabilities: LarkCardCapabilities = input.detailLogin && sessionId && webBaseUrl
    ? { ...baseCapabilities, detailLogin: true, webUrl: baseCapabilities.webUrl ?? `${webBaseUrl}/sessions/${encodeURIComponent(sessionId)}` }
    : baseCapabilities;
  const actionContext: Parameters<typeof buildLarkCardActions>[0] = {
    state: (input.actionState ?? state) as Parameters<typeof buildLarkCardActions>[0]['state'],
    taskId,
    turn: Number(input.turn ?? 0),
    ...(input.readOnly ? { readOnly: true } : {}),
    ...(input.retryable !== undefined ? { retryable: input.retryable } : {}),
    capabilities: actionCapabilities
  };
  const actionButtons = buildLarkCardActions(actionContext);
  // 每个按钮一列、宽度随内容：按钮带图标，固定窄列会把文案挤折行。
  const actionButtonColumns = actionButtons.map(button => ({ tag: 'column', width: 'auto', vertical_align: 'center', elements: [button] }));
  const isProcessCard = input.cardKind === 'process';
  const isResultCard = input.cardKind === 'result';
  // 成功的过程卡总是收成一行回执；失败、中断、取消只有在确认会另发结果卡时才收，
  // 不然这张卡就是用户看到的唯一一张，不能把原因和按钮拿掉。
  const collapsedProcess = isProcessCard && (state === 'completed'
    || (input.resultFollows === true && (state === 'failed' || state === 'interrupted' || state === 'cancelled')));
  // 结果卡的续问行（继续 / 给我对外回复 / 再详细点 / 每天自动执行 / 使用这个验证命令）放在正文之后：
  // 读者看完结论才会接着问。流式排布，窄屏上按钮自动折行，不挤成一排。
  const followUpButtons = isResultCard && input.adhdMode !== true ? buildLarkCardFollowUpActions(actionContext) : [];
  const followUpRow = followUpButtons.length ? [{
    tag: 'column_set', element_id: 'result_follow_up_row', flex_mode: 'flow', horizontal_spacing: '4px', vertical_align: 'center', margin: '0px',
    columns: followUpButtons.map(button => ({ tag: 'column', width: 'auto', vertical_align: 'center', elements: [button] }))
  }] : [];
  // 品牌标并进卡片底部那一行的左侧文字末尾；底部没有这一行时才单独占一行。
  const brandText = "<font color='grey'>[dutydeck](https://github.com/ITcathyh/dutydeck)</font>";
  const brandBadge = {
    tag: 'markdown', element_id: 'dutydeck_brand',
    content: brandText,
    text_size: 'x-small', text_align: 'left', margin: '0px'
  };
  const withBrand = (text: string) => `${text}<font color='grey'> · </font>${brandText}`;

  let footerMention: string | undefined;
  let mentionElementIndex = -1;
  if (isResultCard && input.elements?.length) {
    mentionElementIndex = input.elements.findIndex(element => element?.element_id === 'group_mention');
    if (mentionElementIndex >= 0) {
      const el = input.elements[mentionElementIndex];
      if (typeof el?.content === 'string') {
        footerMention = el.content;
      }
    }
  }

  // 页脚承载这轮跑了多久，以及去哪看全貌。Agent 由标题栏的可选角标展示；工作区路径、
  // 任务号、权限标签对聊天里的读者没有可操作性，同样不占这一行。
  // 两者都没有时整行不渲染，不留空页脚。
  const footerColumns: any[] = [];
  // 已完成的卡不再渲染状态行（见下方 showStatusRow），耗时挪到页脚：它能说明这轮跑了
  // 多久，值得留下，但不值得占正文最上面一行去把结果往下推。
  // 调用方显式给了 statusLabel 时状态行会保留，耗时也就还在正文里，页脚不能再写一遍。
  // process 布局的耗时在底部那一行（task_meta）里，页脚不重复渲染耗时。
  const hasElapsed = !isProcessCard && state === 'completed' && elapsedSeconds > 0 && !explicitStatusLabel;
  const elapsedText = hasElapsed ? `用时 ${larkElapsedLabel(elapsedSeconds)}` : undefined;
  const parts: string[] = [];
  if (footerMention) parts.push(footerMention);
  if (elapsedText) parts.push(elapsedText);
  if (parts.length) {
    // 顺序固定为「用时 · @发起人 · 品牌标 · 查看详情」：先说这轮跑了多久，再点名该来看的人，
    // 最后是去哪看全貌。
    const columnContent = footerMention && elapsedText
      ? `<font color='grey'>${elapsedText} · </font>${footerMention}`
      : elapsedText
        ? `<font color='grey'>${elapsedText}</font>`
        : footerMention!;
    footerColumns.push({
      tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center',
      elements: [{
        tag: 'markdown', element_id: elapsedText ? 'task_elapsed' : 'group_mention',
        content: withBrand(columnContent),
        text_size: 'x-small', margin: '0px'
      }]
    });
  }
  // 详情链接是整卡唯一的 Web 出口（顶部不再重复渲染同一个链接按钮），
  // 因此这里必须自己校验协议，不能假设别处已经挡掉 javascript: 之类的目标。
  // 有会话时指向这个会话的只读分享页（detail-link.ts），没有会话时指向任务中心。
  const footerDetailUrl = safeLarkWebUrl(webBaseUrl ? sessionId ? larkSessionDetailUrl(webBaseUrl, sessionId) : `${webBaseUrl}/` : undefined);
  // Web 要求登录时「查看详情」换成回调按钮：链接要带一次性登录码，只能点击后私信给管理员；
  // 其余情况仍是直接打开 footerDetailUrl 的链接。
  const detailButton = footerDetailUrl ? buildLarkCardDetailButton(actionContext) : undefined;
  if (footerDetailUrl) {
    footerColumns.push({
      tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center',
      ...(detailButton ? { horizontal_align: 'right' } : {}),
      elements: [detailButton ?? {
        tag: 'markdown',
        content: `<font color='grey'>[查看详情](${footerDetailUrl})</font>`,
        text_size: 'x-small', text_align: 'right', margin: '0px'
      }]
    });
  }
  if (footerColumns.length && !parts.length) {
    footerColumns.unshift({ tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [brandBadge] });
  }
  const recordHint = footerDetailUrl ? '完整记录见「查看详情」。' : '';
  // 硬兜底卡没有页脚，指向「查看详情」时必须自带入口：回调按钮跟在提示后面，否则提示里带链接。
  const hardFallbackHint = detailButton ? recordHint : footerDetailUrl ? `完整记录见[查看详情](${footerDetailUrl})。` : '';
  const rawElements = (isResultCard && mentionElementIndex >= 0 && input.elements?.length)
    ? input.elements.filter((_, index) => index !== mentionElementIndex)
    : input.elements;
  const sourceMainElements: Array<Record<string, unknown>> = input.elements?.length
    ? JSON.parse(JSON.stringify(rawElements?.filter(element =>
      element.element_id !== larkLongTurnNoteId || (isProcessCard && state === 'running'))))
    : [{ tag: 'markdown', content, text_align: 'left', text_size: 'normal_v2', margin: '0px' }];
  // Old persisted snapshots can still contain a Web-only instruction. Present
  // only an access path that this exact card actually offers.
  for (const element of sourceMainElements) {
    if (!/(?:omission|rejected_delta)$/.test(String(element.element_id ?? '')) || typeof element.content !== 'string') continue;
    element.content = element.content.replace(/(?:；|，)?完整(?:记录|增量)(?:请在 Dutydeck Web 查看。|见 Dutydeck Web)/g, '')
      .replace('请在 Dutydeck Web 查看完整记录。', '') + (recordHint ? `\n${recordHint}` : '');
  }
  const hasPendingApproval = (elements: Array<Record<string, unknown>>) => elements.some(element =>
    typeof element.element_id === 'string' && element.element_id.startsWith('risk_alert_pending_')
  ) || input.awaitingHuman === true || input.awaitingAnswer === true;
  // 渲染器附带的元数据不按原位置渲染：步骤总数进底部那一行，最后失败的步骤只放在失败卡上。
  // 旧快照里的「执行中曾有 N 个步骤失败」在这里一并拿掉——对账、验收会用存下来的元素重绘，
  // 只在渲染器里不再生成是不够的。
  const metaIds = new Set(['trace_steps', 'trace_summary', 'failure_step', 'evidence']);
  const metaTextOf = (elements: Array<Record<string, unknown>>, id: string) => {
    const found = elements.find(element => element.element_id === id);
    return typeof found?.content === 'string' ? found.content : '';
  };
  const statusTagLabel = (waiting: boolean) => waiting && !explicitStatusLabel
    ? (input.awaitingAnswer ? '等待回答' : '等待审批')
    : liveTitle;
  // 过程卡与结果卡只有 5 个用户可见状态（lark/cards/status.ts），具体原因进副标题。
  const userStatusFor = (waiting: boolean) => larkUserStatus({
    state, waiting, awaitingAnswer: input.awaitingAnswer === true,
    ...(input.statusLabel?.trim() ? { label: input.statusLabel } : {}),
    ...(input.queuePosition ? { queuePosition: input.queuePosition } : {})
  });
  const stoppedText = larkStoppedAtLabel(input.stoppedAt);
  // 任务停在中间（卡住、受阻、待核对）时，从开始到现在的时长一直在涨，没有意义：改写停下的时刻。
  const headerSubtitle = (reason: string | undefined) => reason ? { subtitle: { tag: 'plain_text', content: clipCardField(reason, 96) } } : {};
  const agentTags = input.showAgentName === true ? [{ tag: 'text_tag', text: { tag: 'plain_text', content: agentName }, color: 'neutral' }] : [];
  const headerTags = (label: string, color: string) => [{ tag: 'text_tag', text: { tag: 'plain_text', content: label }, color }, ...agentTags];
  const grey = (text: string) => `<font color='grey'>${text}</font>`;
  const detailLink = footerDetailUrl && !detailButton ? grey(`[查看详情](${footerDetailUrl})`) : '';
  // 过程卡的底部一行：左边是耗时、步数、详情入口和品牌标，右边是操作按钮（详情是按钮时排在最后）。
  const actionRow = (parts: string[], detail?: Record<string, unknown>) => {
    const left = parts.filter(Boolean).join(grey(' · '));
    const buttonColumns = detail ? [...actionButtonColumns, { tag: 'column', width: 'auto', vertical_align: 'center', elements: [detail] }] : actionButtonColumns;
    return buttonColumns.length || left ? [{
      tag: 'column_set', element_id: 'task_action_row', flex_mode: 'none', horizontal_spacing: '4px', vertical_align: 'center', margin: '0px',
      columns: [
        { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [left ? { tag: 'markdown', element_id: 'task_meta', content: withBrand(left), text_size: 'notation', margin: '0px' } : brandBadge] },
        ...buttonColumns
      ]
    }] : [brandBadge];
  };
  let tableComponents = isResultCard && input.plainResult !== true;
  const arrange = (sourceElements: Array<Record<string, unknown>>) => {
    const waitingForApproval = state === 'running' && hasPendingApproval(sourceElements);
    const hasRecoveryNote = isResultCard && sourceElements.some(element => element.element_id === 'recovery_note');
    const mainElements = sourceElements.filter(element => !metaIds.has(String(element.element_id ?? ''))
      && !(hasRecoveryNote && element.element_id === 'result_missing'));
    const reportElements = isResultCard ? mainElements.filter(element => element.element_id === 'task_report') : [];
    const finalIds = new Set(['final_output', 'result_missing']);
    const finalElements = mainElements.filter(element => finalIds.has(String(element.element_id ?? '')));
    const traceElements = mainElements.filter(isTraceGroup);
    const omissionNotice = mainElements.find(element => element.element_id === 'trace_omission');
    const attentionElements = mainElements.filter(element => {
      const id = String(element.element_id ?? '');
      return id === larkLongTurnNoteId || id.startsWith('risk_alert_') || id.startsWith('execution_alert_') || String(element.content ?? '').includes('原运行卡片未能更新');
    });

    if (!isProcessCard) {
      const claimed = new Set([
        ...reportElements,
        ...finalElements,
        ...traceElements,
        ...attentionElements,
        ...(omissionNotice ? [omissionNotice] : [])
      ]);
      const otherElements = mainElements.filter(element => !claimed.has(element));
      // 终态卡片的 header 已经用色带表达了结果，body 再放一个同色 text_tag 就是同一件事
      // 说两遍，而且它是整卡最重的一块颜色，会压过下面真正要读的结论。终态改用一行灰字
      // （状态文字仍然保留，颜色不是唯一线索）；运行态保留彩色 tag——那时状态还会变，
      // 需要它把注意力拉过去。
      // 结果卡的状态已经在标题栏右侧的标签里，这一行只剩耗时。
      const liveState = state === 'running' || state === 'queued';
      const statusLabelText = statusTagLabel(waitingForApproval);
      // 「已完成」这一行在终态卡上没有读者：绿色色带已经说了一遍，结果就在它正下方，
      // 而它每出现一次就把结果往下推一行。撤掉之后结论坐在卡片第一行，耗时退到页脚。
      //
      // 其余终态仍然渲染：失败和取消要让读者据此决定是否重试，而那不是默认预期。
      // 「已用时 0s」不是信息：它要么是首帧、要么是这张卡根本不会再更新（审批卡、提问卡
      // 都由 workflow-interactions 一次性投递，没有心跳）。0 一律不写。
      const elapsedText = isResultCard && userStatusFor(waitingForApproval).stopped ? stoppedText ?? ''
        : elapsedSeconds > 0 ? `已用时 ${larkElapsedLabel(elapsedSeconds)}` : '';
      // 执行中的卡上，状态行右边就跟着一个转圈的 loading 图标，它本身已经说明任务在跑；
      // 再挂一个「执行中」标签，是同一件事的第三遍（还有一遍在聊天列表的 summary 里）。
      // 排队中和等待审批没有这个图标，状态必须由文字承担，标签保留。
      // 耗时还没攒够 1 秒时也保留：图标不能独自撑起一行没有任何文字的状态行。
      const spinnerSpeaks = state === 'running' && !waitingForApproval && !explicitStatusLabel && elapsedText !== '';
      const statusContent = isResultCard
        ? (elapsedText ? grey(elapsedText) : '')
        : liveState
          ? [spinnerSpeaks ? '' : `<text_tag color='${waitingForApproval ? 'orange' : presentation.color}'>${statusLabelText}</text_tag>`, elapsedText && grey(elapsedText)].filter(Boolean).join('　')
          : grey([statusLabelText, elapsedText].filter(Boolean).join('　'));
      // ADHD 提问终态的正文已经是一行状态，不再重复添加状态栏；结果卡仍保留原有耗时。
      const compactAnswer = input.adhdMode === true && input.readOnly === true && !input.cardKind && (!liveState || input.awaitingHuman === true);
      const showStatusRow = !compactAnswer && Boolean(statusContent) && (state !== 'completed' || explicitStatusLabel);
      const loadingIcon = loadingImageKey
        ? { tag: 'custom_icon', img_key: loadingImageKey, size: '20px 20px' }
        : { tag: 'standard_icon', token: 'loading_outlined', color: 'grey', size: '14px 14px' };
      const statusElement = statusContent ? {
        tag: 'div', element_id: 'task_status', width: 'auto', margin: '0px',
        text: { tag: 'lark_md', content: statusContent, text_size: 'small' },
        ...(state === 'running' && !waitingForApproval ? { icon: loadingIcon } : {})
      } : undefined;
      let traceSection: Record<string, unknown>[] = [];
      if (state === 'running') {
        const currentGroup = traceElements.find(el => el.tag === 'interactive_container') ?? traceElements.at(-1);
        const currentStage = foldCurrentRecords(currentGroup);
        const historyGroups = traceElements.filter(el => el !== currentGroup);
        // 历史阶段的位置本身就说明了它们是历史，不需要一行「此前阶段」再讲一遍。
        // 位置表达不了的只有「还有多少个更早阶段没展示」，那一行由 renderer 作为
        // trace_omission 产出，运行态与非运行态两种布局共用同一条。
        const historyItems: Record<string, unknown>[] = historyGroups.length ? [
          ...(omissionNotice ? [omissionNotice] : []),
          ...historyGroups
        ] : [];

        traceSection = [
          ...(currentStage ? [currentStage] : []),
          ...historyItems
        ];
      } else if (traceElements.length) {
        const recordsExpanded = traceElements.some(el => el.expanded === true);
        traceSection = [collapsiblePanel('trace_overview', { tag: 'markdown', content: '执行记录', text_size: 'notation' }, [
          ...(omissionNotice ? [omissionNotice] : []),
          ...traceElements
        ], { expanded: recordsExpanded, verticalSpacing: '2px', margin: '8px 0px 0px 0px' })];
      }
      const buttonRow = [{
        tag: 'column_set', element_id: 'task_action_row', flex_mode: 'none', horizontal_spacing: '4px', vertical_align: 'center', margin: '0px',
        columns: [
          { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: statusElement ? [statusElement] : [] },
          ...actionButtonColumns
        ]
      }];
      // 有按钮就必须有承载它们的那一行，耗时一并显示在左侧；没有按钮时这一行可以整行
      // 省掉——已完成的卡走的就是这条路。
      const taskHeader = actionButtons.length ? buttonRow : showStatusRow && statusElement ? [statusElement] : [];
      // 结果卡的长文只露出开头，其余收进折叠面板：群里一条消息不该占满好几屏。
      // 「需要你：」开头的行从正文里拿出来，单独放在结论下面的醒目块里。
      let needs: string[] = [];
      const shownFinal = isResultCard ? finalElements.flatMap(element => {
        if (element.element_id !== 'final_output' || typeof element.content !== 'string') return [element];
        const shown = larkCardResultParts(element.content, input);
        needs = shown.needs;
        return [...foldLongResult(element, shown.parts, tableComponents), ...resultImageElements(input, shown.parts.join(''))];
      }) : finalElements;
      const needsBlock = needs.length ? [{
        tag: 'interactive_container', element_id: 'need_you', behaviors: [], background_style: 'attention_bg', has_border: false,
        corner_radius: '8px', padding: '8px 10px 8px 10px', margin: '0px', direction: 'vertical', vertical_spacing: '2px',
        elements: needs.map(line => ({
          tag: 'markdown', text_size: 'normal', margin: '0px',
          content: `**需要你：** ${needsYouRequest(line)}`,
          icon: { tag: 'standard_icon', token: 'warning_outlined', color: 'orange' }
        }))
      }] : [];
      // 失败的结果卡带上最后没有恢复的失败步骤：过程卡收成一行之后，原因只在这里写。
      const failureBlock = isResultCard && state === 'failed' ? sourceElements.filter(element => element.element_id === 'failure_step') : [];
      return [
        ...reportElements,
        ...taskHeader,
        ...attentionElements,
        ...failureBlock,
        ...shownFinal,
        ...needsBlock,
        ...traceSection,
        ...otherElements,
        ...followUpRow
      ];
    }

    // Process 卡片布局。状态在标题栏标签里，耗时、步数和详情入口在底部一行，
    // 正文从第一行起就是阶段内容本身。阶段新的在上：当前阶段下面紧跟刚结束的那段。
    const omissionIds = new Set([
      'dutydeck_rejected_delta',
      'dockmux_rejected_delta',
      'dutydeck_snapshot_omission',
      'dockmux_snapshot_omission',
      'dutydeck_omission',
      'trace_omission',
      'dutydeck_fallback_omission',
      'dutydeck_hard_fallback_omission'
    ]);
    const omissionElements = mainElements.filter(element => omissionIds.has(String(element.element_id ?? '')));
    const processExternalClaimed = new Set([
      ...attentionElements,
      ...omissionElements,
      ...traceElements
    ]);
    const backgroundElements = mainElements.filter(element => element.element_id === 'background_work' || element.element_id === 'background_work_details');
    // 插话没有执行时要重发，收起的回执也不能把这句藏进折叠里。
    const unusedSteering = mainElements.filter(element => String(element.element_id ?? '').startsWith('steering_unused_'));
    const otherElements = mainElements.filter(element => !processExternalClaimed.has(element) && !backgroundElements.includes(element) && !(collapsedProcess && unusedSteering.includes(element)));
    const stepsText = metaTextOf(sourceElements, 'trace_steps');
    // 完成的回执收起时写「做了什么」（Agent 旁白）；没有旁白或不是完成态时仍是步骤计数。
    const summaryText = state === 'completed' ? metaTextOf(sourceElements, 'trace_summary') : '';
    const newestFirst = (items: Array<Record<string, unknown>>) => [...items].reverse();
    const elapsedText = elapsedSeconds > 0 ? larkElapsedLabel(elapsedSeconds) : '';
    // 终态卡可能是用运行中那一帧重绘的（终态更新被拒、对账补画）：那一帧的当前阶段还带着
    // 加载图标和「正在：…」，任务已经停了，这两样都得拿掉。
    const settled = (items: Array<Record<string, unknown>>) => items.map(item => {
      if (item.tag !== 'interactive_container') return item;
      const title = findCardElement([item], 'current_title');
      if (title) delete title.icon;
      const stage: Record<string, unknown> = { ...item, padding: '0px', elements: (item.elements as Array<Record<string, unknown>>).filter(el => el.element_id !== 'current_now') };
      delete stage.background_style;
      delete stage.corner_radius;
      return stage;
    });

    if (collapsedProcess) {
      // 结束后过程卡让位给结果：收成一行不带标题栏的回执（状态 · 用时 · 按类别的步骤计数），
      // 阶段记录收进这一行的折叠里。失败、中断时原因写在随后发的结果卡上，这里只说「原因见下条」，
      // 不再出现两张同状态的完整卡；那条的按钮（重试等）也只留在结果卡上。
      const receiptColor = state === 'completed' ? 'green' : state === 'failed' ? 'red' : 'grey';
      const receiptTitle = `<font color='${receiptColor}'>${userStatusFor(false).label}</font>${[
        elapsedSeconds > 0 ? larkElapsedLabel(elapsedSeconds) : '', summaryText || stepsText, state === 'completed' ? '' : '原因见下条'
      ].filter(Boolean).map(part => grey(` · ${part}`)).join('')}`;
      const receiptIcon = { tag: 'standard_icon', token: state === 'completed' ? 'done_outlined' : 'close_outlined', color: receiptColor };
      // 只有一个阶段时摊平：阶段标题作为普通一行，接着是它的内容，展开回执后不用再点开一层。
      const single = traceElements.length === 1 ? traceElements[0]! : undefined;
      const singleHeader = single?.header as Record<string, unknown> | undefined;
      const stages = single?.tag === 'collapsible_panel' && Array.isArray(single.elements) && single.elements.length
        ? [...(singleHeader?.title ? [singleHeader.title as Record<string, unknown>] : []), ...single.elements as Array<Record<string, unknown>>]
        : settled(newestFirst(traceElements));
      const listed: Array<Record<string, unknown>> = [
        // 收起行换成了旁白，完整的步骤计数放在展开后的第一行。
        ...(summaryText && stepsText && traceElements.length ? [{ tag: 'markdown', element_id: 'trace_counts', content: grey(stepsText), text_size: 'notation', margin: '0px' }] : []),
        ...stages,
        ...omissionElements,
        // 「结果见单独的结果消息」不在这里重复，也不在没有下一条时乱说。
        ...otherElements.filter(element => element.element_id !== 'trace_empty' && element.element_id !== 'launcher_recovery_note' && element.element_id !== 'agent_handoffs'),
        ...(detailButton ? [detailButton] : detailLink ? [{ tag: 'markdown', content: detailLink, text_size: 'notation', text_align: 'right', margin: '0px' }] : [])
      ];
      const receipt = traceElements.length
        ? collapsiblePanel('task_overview', { tag: 'markdown', content: receiptTitle, text_size: 'normal', icon: receiptIcon }, listed,
          { expanded: traceElements.some(el => el.expanded === true), padding: '0px' })
        : { tag: 'markdown', element_id: 'task_overview', content: receiptTitle, text_size: 'normal', margin: '0px', icon: receiptIcon };
      return [
        ...otherElements.filter(element => element.element_id === 'launcher_recovery_note'),
        receipt,
        ...unusedSteering,
        ...otherElements.filter(element => element.element_id === 'agent_handoffs'),
        ...backgroundElements.map(element => element.element_id === 'background_work' && typeof element.content === 'string'
          && !element.content.startsWith('截至 ') && !element.content.startsWith('最后已知状态')
          ? { ...element, content: `最后已知状态 · ${element.content}` } : element),
        ...(traceElements.length ? [] : listed),
        ...(state === 'completed' ? [...attentionElements, ...actionRow([])] : [brandBadge])
      ];
    }

    if (state === 'failed' || state === 'interrupted' || state === 'cancelled') {
      // 失败卡先放报错（它才是任务停下的原因），再放最后失败的步骤——那一步之后可能已经重试成功。
      // 没有失败步骤时不补一句「没有失败的步骤」：用运行中那一帧重绘的卡本来就不带这一块，
      // 那句话在那时是错的。
      const failure = state === 'failed' ? sourceElements.filter(element => element.element_id === 'failure_step') : [];
      return [
        ...attentionElements,
        ...failure,
        ...backgroundElements,
        ...settled(newestFirst(traceElements)),
        ...omissionElements,
        ...otherElements,
        ...actionRow([elapsedText && grey(`用时 ${elapsedText}`), detailLink], detailButton)
      ];
    }

    const currentGroup = traceElements.find(el => el.tag === 'interactive_container');
    const stage = foldCurrentRecords(currentGroup);
    // 当前阶段就是正文第一段，不再套一块底色（精简模式本来就没有）。
    const currentStage: Record<string, unknown> | undefined = stage && { ...stage, padding: '0px' };
    if (currentStage) {
      delete currentStage.background_style;
      delete currentStage.corner_radius;
    }
    // 当前阶段标题前的图标跟着卡片状态走：执行中用加载动图（没有动图时用标准加载图标），
    // 停下来等审批时换成橙色提示，不能让一个转圈图标说「还在跑」。
    const currentTitle = currentGroup ? findCardElement([currentGroup], 'current_title') : undefined;
    if (currentTitle) {
      currentTitle.icon = state === 'queued'
        ? { tag: 'standard_icon', token: 'time_outlined', color: 'grey' }
        : waitingForApproval
          ? { tag: 'standard_icon', token: 'warning_outlined', color: 'orange' }
          : loadingImageKey
            ? { tag: 'custom_icon', img_key: loadingImageKey, size: '16px 16px' }
            : { tag: 'standard_icon', token: 'loading_outlined', color: 'blue' };
    }
    const historyGroups = traceElements.filter(el => el !== currentGroup);
    // 待审批、报错这类要人处理的提示紧跟当前阶段，不排在历史阶段后面。
    return [
      ...(currentStage ? [currentStage] : []),
      ...attentionElements,
      ...backgroundElements,
      ...newestFirst(historyGroups),
      ...omissionElements,
      ...otherElements,
      ...(input.sideQuestionHelp && state === 'running' && !input.readOnly ? [
        collapsiblePanel('side_question', { tag: 'markdown', content: '问一句' }, [
          { tag: 'markdown', content: sideUsage, text_size: 'notation' }
        ], { expanded: false })
      ] : []),
      ...actionRow([
        userStatusFor(waitingForApproval).stopped ? (stoppedText ? grey(stoppedText) : '')
          : elapsedText && grey(`${state === 'queued' ? '排队等待' : '已运行'} ${elapsedText}`),
        stepsText && grey(stepsText), detailLink
      ], detailButton)
    ];
  };
  const assemble = (mainElements: Array<Record<string, unknown>>) => {
    const waitingForApproval = state === 'running' && hasPendingApproval(mainElements);
    const userStatus = userStatusFor(waitingForApproval);
    const statusLabel = isProcessCard || isResultCard ? userStatus.label : statusTagLabel(waitingForApproval);
    // 会话列表里的预览：执行中显示当前在做什么（旁白，没有旁白时是最新一步）；
    // 结果卡显示结论第一句，不点进卡片就知道结果，拿不到结论时退回「状态 · 任务名」。
    const progress = isProcessCard && state === 'running' && !waitingForApproval
      ? plainCardText(findCardElement(mainElements, 'current_title')?.content) : '';
    const conclusion = isResultCard ? larkConclusionHeadline(findCardElement(mainElements, 'final_output')?.content, 40) : undefined;
    const summaryTitle = input.adhdMode === true && input.taskId?.startsWith('confirmation_') ? `${statusLabel} · ${taskName}` : conclusion ?? (isProcessCard || isResultCard
      ? `${statusLabel} · ${progress || taskName}`
      : `${taskName} · ${statusLabel}`);
    // 标题只占一行：卡片回复在原消息下面，用户原话已经在引用里，标题只需要让人认出是哪件事。
    const headerTitle = isProcessCard || isResultCard ? clipTitleWidth(taskName || 'Dutydeck') : (taskName || 'Dutydeck');

    const baseCard = {
      schema: '2.0' as const,
      config: {
        update_multi: true,
        width_mode: 'default',
        // 独立的待处理交互卡不生成流式内容；过程和结果卡保留原来的协议。
        streaming_mode: state === 'running' && (isProcessCard || isResultCard || !(input.awaitingHuman || input.awaitingAnswer || input.readOnly)),
        // 语义色：绿=好 / 蓝=进行中 / 橙=要注意。执行中色会当状态文字用（`● 执行中`），
        // 所以必须在白底上可读。成功色只当圆点用（成功不再渲染文字后缀），按图形元素的 3:1 要求取值。
        // 步骤级的失败只是过程，用灰色；红色留给任务真的失败（failure_bg 与红色标题栏）。
        style: { color: {
          current_bg: { light_mode: 'rgba(240,245,253,1)', dark_mode: 'rgba(30,40,56,1)' },
          failure_bg: { light_mode: 'rgba(254,241,241,1)', dark_mode: 'rgba(64,32,32,1)' },
          attention_bg: { light_mode: 'rgba(255,246,232,1)', dark_mode: 'rgba(66,48,24,1)' },
          trace_success: { light_mode: 'rgba(46,161,33,1)', dark_mode: 'rgba(118,204,142,1)' },
          trace_running: { light_mode: 'rgba(36,91,219,1)', dark_mode: 'rgba(124,202,242,1)' }
        } },
        summary: { content: summaryTitle }
      },
      body: {
        direction: 'vertical' as const, vertical_spacing: '8px' as const, padding: '10px 12px 10px 12px' as const,
        elements: [
          ...(isProcessCard && input.scenarioRecall ? [{
            tag: 'markdown', element_id: 'scenario_recall', content: input.scenarioRecall.line, text_size: 'notation', margin: '0px'
          }] : []),
          ...arrange(mainElements.map(element => {
            if (!recordHint || !/(?:omission|rejected_delta)$/.test(String(element.element_id ?? '')) || typeof element.content !== 'string' || element.content.includes(recordHint)) return element;
            return { ...element, content: `${element.content}\n${recordHint}` };
          })),
          // 过程卡的详情入口和品牌标已经在底部那一行里。
          ...(isProcessCard || compactAsk ? [] : footerColumns.length ? [{
            tag: 'column_set', flex_mode: 'none', horizontal_spacing: '8px', margin: '6px 0px 0px 0px',
            columns: footerColumns
          }] : [brandBadge])
        ]
      }
    };
    // 结束后的过程卡是一行回执，不带标题栏：群里一个任务只留结果卡这一张「重」卡。
    if (collapsedProcess || compactAsk) return baseCard;
    return {
      ...baseCard,
      header: {
        title: { tag: 'plain_text', content: headerTitle },
        ...(isProcessCard || isResultCard ? headerSubtitle(userStatus.reason) : {}),
        // 任务卡的状态放在标题栏右侧：扫一眼就知道「在跑 / 等人 / 结束了没有」，正文里不再另起一行说。
        // 审批、提问这类通用卡片仍由正文状态行表达。
        ...(isProcessCard || isResultCard ? { text_tag_list: headerTags(statusLabel, userStatus.tagColor) } : agentTags.length ? { text_tag_list: agentTags } : {}),
        template: isProcessCard || isResultCard ? userStatus.template : waitingForApproval ? 'orange' : presentation.template,
        padding: '10px 12px 8px 12px'
      }
    };
  };
  const mainElements = [...sourceMainElements];
  const omission: TraceOmission = { noticeId: 'dutydeck_omission', omittedGroups: 0 };
  for (;;) {
    const card = assemble(mainElements);
    if (withinLimits(card)) return card;
    // 表格组件比同一份 Markdown 占得多：先退回 Markdown，再裁别的内容。
    if (tableComponents) { tableComponents = false; continue; }
    if (!trimOldestTraceGroup(mainElements, omission)) break;
  }
  const fallbackText = String((sourceMainElements.find(element => element.element_id === 'final_output') as Record<string, unknown> | undefined)?.content
    ?? (sourceMainElements.find(element => element.tag === 'markdown' && !metaIds.has(String(element.element_id ?? ''))) as Record<string, unknown> | undefined)?.content
    ?? content ?? '内容过长');
  // 步骤总数和最后失败的步骤都很小，兜底时照样带上：失败卡不能因为记录被收起就改口说「没有失败的步骤」。
  // The fallback omits the full prompt and may also omit the delivery link.
  const controls = sourceMainElements.filter(element => hasCardControl(element)
    && element.element_id !== 'schedule_transfer_approve'
    && !(element.element_id === 'schedule_request_toggle' && element.type === 'primary'));
  const fallbackCard = assemble([
    ...controls,
    ...sourceMainElements.filter(element => ['task_report', 'credential_use', 'conclusion_refs'].includes(String(element.element_id))),
    ...sourceMainElements.filter(element => metaIds.has(String(element.element_id ?? ''))),
    { tag: 'markdown', content: fallbackText.length > 4_000 ? `${takeCodePoints(fallbackText, 3_999)}…` : fallbackText, text_align: 'left', text_size: 'normal_v2', margin: '0px' },
    { tag: 'markdown', element_id: 'dutydeck_fallback_omission', content: "<font color='grey'>卡片内容超过本地安全预算，过程记录已收起。</font>", text_size: 'x-small', margin: '8px 0px 0px 0px' }
  ]);
  if (withinLimits(fallbackCard)) return fallbackCard;
  // All caller-controlled fields have already been bounded. This last constant-size shape is the
  // hard safety net for unexpected Card schema overhead or deeply nested third-party elements.
  const waitingForApproval = state === 'running' && hasPendingApproval(sourceMainElements);
  const hardFallbackOmission = { tag: 'markdown', element_id: 'dutydeck_hard_fallback_omission', content: `卡片内容超过本地安全预算，详细内容已收起。${hardFallbackHint}`, text_size: 'normal' };
  if (isProcessCard || isResultCard) {
    // 与正常布局同形：状态在标题栏标签里，完成的过程卡只留一行回执、不带标题栏。
    const userStatus = userStatusFor(waitingForApproval);
    const statusLabel = userStatus.label;
    const receiptOnly = collapsedProcess;
    const metaText = userStatus.stopped ? stoppedText
      : elapsedSeconds > 0 ? `${state === 'queued' ? '排队等待' : '用时'} ${larkElapsedLabel(elapsedSeconds)}` : undefined;
    const meta = !receiptOnly && metaText
      ? { tag: 'markdown', element_id: 'task_meta', content: withBrand(grey(metaText)), text_size: 'notation', margin: '0px' }
      : brandBadge;
    return {
      schema: '2.0',
      ...(receiptOnly ? {} : { header: {
        title: { tag: 'plain_text', content: clipTitleWidth(taskName || 'Dutydeck') },
        ...headerSubtitle(userStatus.reason),
        text_tag_list: headerTags(statusLabel, userStatus.tagColor),
        template: userStatus.template,
        padding: '10px 12px 8px 12px'
      } }),
      config: { update_multi: true, width_mode: 'default', streaming_mode: false, summary: { content: `${statusLabel} · ${taskName}` } },
      body: {
        direction: 'vertical', padding: '10px 12px',
        elements: [
          ...(isResultCard ? sourceMainElements.filter(element => element.element_id === 'task_report') : []),
          ...(receiptOnly ? [{ tag: 'markdown', element_id: 'task_overview', content: `<font color='${state === 'completed' ? 'green' : state === 'failed' ? 'red' : 'grey'}'>${statusLabel}</font>`, text_size: 'normal', margin: '0px', icon: { tag: 'standard_icon', token: state === 'completed' ? 'done_outlined' : 'close_outlined', color: state === 'completed' ? 'green' : state === 'failed' ? 'red' : 'grey' } }] : []),
          ...controls,
          hardFallbackOmission,
          ...(detailButton ? [detailButton] : []),
          meta
        ]
      }
    };
  }
  return {
    schema: '2.0',
    header: { title: { tag: 'plain_text', content: taskName }, ...(agentTags.length ? { text_tag_list: agentTags } : {}), template: presentation.template },
    config: { update_multi: true, width_mode: 'default', streaming_mode: false, summary: { content: `${taskName} · ${liveTitle}` } },
    body: {
      direction: 'vertical', padding: '10px 12px',
      elements: [
        { tag: 'markdown', content: `<text_tag color='${presentation.color}'>${liveTitle}</text_tag>${elapsedSeconds > 0 ? `　<font color='grey'>已用时 ${larkElapsedLabel(elapsedSeconds)}</font>` : ''}`, text_size: 'small' },
        ...controls,
        hardFallbackOmission,
        ...(detailButton ? [detailButton] : []),
        brandBadge
      ]
    }
  };
}

export function larkCardRequestBody(input: LarkCardInput, fields: Record<string, unknown>) {
  const card = buildLarkCard(input, fields);
  const output = input.elements?.find(element => element.element_id === 'final_output')?.content;
  // 配置中的 Agent 名称等字段可能比投递预检更长；最终正文不能在这里静默变成节选。
  const lostResult = input.cardKind === 'result' && !input.cardBody && typeof output === 'string'
    && larkCardFinalOutputText(card.body.elements) !== larkCardShownResult(output, input);
  const body = { ...fields, content: JSON.stringify(card) };
  // 兜底卡可能只保留按钮。原申请或改动正文丢失时，禁止发出仍可提交决定的卡。
  const lostDisclosure = input.elements?.some(element => typeof element.element_id === 'string' && /^(workflow_permission_details|workflow_diff_details)/.test(element.element_id)
    && !card.body.elements.some(rendered => JSON.stringify(rendered) === JSON.stringify(element)));
  if (lostDisclosure || cardBytes(body) > larkCardSafeLimits.bytes || countCardComponents(card) > larkCardSafeLimits.components || lostResult) throw new LarkServiceError('LARK_CARD_BUDGET_EXCEEDED', '卡片内容超过本地安全预算，请缩短内容或改用完整附件。', 400);
  return body;
}
