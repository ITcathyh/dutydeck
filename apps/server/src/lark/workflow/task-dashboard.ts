import { safeLarkWebUrl } from '../../bots/card/card-actions.js';
import { deferredQuestionLabels, taskReportAttentionText, type TaskReport, isSupersededMatterSession, inboxKindLabels, type InboxItemKind } from '@dutydeck/shared';
import { countCardComponents, escapeCardInline, markdownElement } from '../../bots/card/card-elements.js';
import { buildLarkCard, larkCardRequestBytes, larkCardSafeLimits } from '../cards/layout.js';
import { structuredCardBudgetHeadroomBytes } from './ask-cards.js';
import { taskAnswerElements, type TaskAnswerField } from './task-answers.js';

export interface LarkTaskDashboardPendingApproval {
  /** 供已授权的 Agent 只读查询使用。 */
  commandSummary?: string;
  cardUrl?: string;
}

export interface LarkTaskDashboardEntry {
  /** sessionName：这一行所属会话的名称（/rename 设置）；按事项合并时跟在事项标题前面。 */
  matter?: { id: string; title?: string; sessionId: string; sessionName?: string; superseded?: boolean };
  sessionCount?: number;
  /** runtime 任务 id，仅为主控组装/排序使用，渲染层绝不输出到卡片。 */
  taskId: string;
  taskReport?: TaskReport;
  title: string;
  workspace: string;
  /** Agent 显示名；主控取不到名字时传 agentId，取不到任何信息时不传（行内与表头都不写 Agent）。 */
  agent?: string;
  status: string;
  detail?: string;
  blocked?: boolean;
  updatedAt: string;
  url?: string;
  feedback?: 'pending' | 'accepted' | 'needs_changes';
  /**
   * 行内取消/中断/重试的回调任务标识：飞书消息 id（主控 tasks Map 的键）。
   * 缺省时不渲染这三类按钮——没有它主控无法定位任务，只会是死按钮。
   */
  actionTaskId?: string;
  /** 当前轮次，原样写进回调 value（字符串形态），主控据此做 stale 校验。 */
  turn?: number;
  /** 待审批时引导回原请求。 */
  pendingApproval?: LarkTaskDashboardPendingApproval;
  /** 任务发起人 open_id，仅供主控判断他人操作的二次确认，渲染层不展示。 */
  ownerOpenId?: string;
  /** 显式不可重试（例如被 /new 作废）时，失败/中断行不出现重试。 */
  retryable?: boolean;
}

/**
 * 任务看板之外等人决定的对象（计划卡、工作项确认、PR 确认等）。这些对象的按钮绑在各自的原卡上，
 * 看板上只给计数和跳转：盲点批准一份看不到内容的计划或清单不安全。
 */
export interface LarkTaskDashboardDecision {
  kind: InboxItemKind;
  title: string;
  /** 所属会话的显示名，缺省时不写。 */
  session?: string;
  waitingMs?: number;
  requestId?: string;
  source?: string;
  linkLabel?: string;
  /** 回到原会话的链接；没有就写「请在原会话处理」。 */
  url?: string;
  /** 私聊「待我处理」里能直接作答的提问。审批类永远不带。 */
  answer?: TaskAnswerField;
}

export interface LarkTaskDashboardResult {
  elements: Array<Record<string, any>>;
  page: number;
  totalPages: number;
}

const PAGE_SIZE = 10;
const MAX_TITLE_CHARS = 120;
const MAX_WORKSPACE_CHARS = 120;
const MAX_AGENT_CHARS = 64;

const waitingStatuses = new Set(['waiting_for_permission', 'waiting_for_answer', 'awaiting_answer', 'answer_received', 'failed', 'interrupted', 'reconcile_required', 'legacy_unresolved']);
const runningStatuses = new Set(['queued', 'running', 'thinking', 'running_tool']);

const statusLabels: Record<string, string> = {
  ...deferredQuestionLabels,
  waiting_for_permission: '待审批',
  waiting_for_answer: '待回答',
  failed: '失败',
  reconcile_required: '需要核对',
  legacy_unresolved: '需要核对',
  interrupted: '已中断',
  queued: '排队中',
  running: '进行中',
  thinking: '进行中',
  running_tool: '进行中',
  completed: '已完成',
  succeeded: '已完成',
  success: '已完成',
  done: '已完成',
  cancelled: '已取消',
  canceled: '已取消'
};

const groupLabels = ['待处理', '进行中', '最近结果'] as const;

type DashboardGroup = 0 | 1 | 2;

type IndexedEntry = {
  entry: LarkTaskDashboardEntry;
  index: number;
  group: DashboardGroup;
};

const compactText = (value: unknown, limit: number, fallback: string) => {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim() || fallback;
  const characters = Array.from(text);
  return characters.length <= limit ? text : `${characters.slice(0, Math.max(1, limit - 1)).join('')}…`;
};

const workspaceName = (value: unknown) => {
  const raw = String(value ?? '').trim();
  if (!raw) return '未指定工作区';
  if (/^[A-Za-z]:[\\/]*$/u.test(raw) || /^\/{1,2}$/u.test(raw)) return compactText(raw, MAX_WORKSPACE_CHARS, '未指定工作区');
  const withoutTrailingSeparators = raw.replace(/[\\/]+$/u, '');
  const segment = withoutTrailingSeparators.split(/[\\/]/u).filter(Boolean).at(-1);
  return compactText(segment || raw, MAX_WORKSPACE_CHARS, '未指定工作区');
};

/** Agent 显示名；缺省返回 undefined，调用方据此完全不渲染 Agent（不编造「未知 Agent」）。 */
const agentName = (value: unknown) => {
  const raw = String(value ?? '').trim();
  return raw ? compactText(raw, MAX_AGENT_CHARS, raw) : undefined;
};

const statusLabel = (status: unknown) => {
  const key = String(status ?? '').trim().toLowerCase();
  return statusLabels[key] ?? '状态待核对';
};

const groupForStatus = (status: unknown): DashboardGroup => {
  const key = String(status ?? '').trim().toLowerCase();
  return waitingStatuses.has(key) ? 0 : runningStatuses.has(key) ? 1 : 2;
};

const timestamp = (value: unknown) => {
  const text = String(value ?? '').trim();
  if (!text) return Number.NEGATIVE_INFINITY;
  if (/^-?\d+(?:\.\d+)?$/u.test(text)) {
    const numeric = Number(text);
    if (Number.isFinite(numeric)) return numeric;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
};

// 列表里读者只判断「新不新」，不核对时刻。相对时间同时省掉了「更新时间：」这个标签词：
// 「41 分钟前」自己就说明了它是时间。超过 30 天退回日期，那时相对值已经失去分辨力。
const relativeTime = (value: unknown, now: number) => {
  const at = timestamp(value);
  if (at === Number.NEGATIVE_INFINITY) return '时间未知';
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days <= 30) return `${days} 天前`;
  // Date 只接受 ±8.64e15；timestamp() 的数字串分支只挡了 Number.isFinite，
  // 超范围值会让下一行抛 RangeError，把整张任务列表变成一句 Invalid time value。
  if (Math.abs(at) > 8.64e15) return '时间未知';
  return new Date(at).toISOString().slice(0, 10);
};

// 行 Web 出口与进度卡共用同一份链接校验（card-actions.ts 的 safeLarkWebUrl），
// 不在本模块另写一套白名单。
const validAppLink = (value: unknown) => safeLarkWebUrl(typeof value === 'string' ? value : undefined);

const MAX_ACTION_TASK_ID_CHARS = 256;

/** 回调任务标识必须是非空飞书消息 id；缺了它主控的 tasks Map 无法定位任务，宁可不渲染。 */
const validActionTaskId = (value: unknown) => {
  const id = typeof value === 'string' ? value.trim() : '';
  return id && id.length <= MAX_ACTION_TASK_ID_CHARS ? id : undefined;
};

/** turn 与 card-actions.ts 同一口径：非负有限整数向下取整，脏数据视为「不带轮次」。 */
const validTurn = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;

/**
 * 取消/中断/重试的回调 value，与 card-actions.ts 的 callbackValue 完全同构
 * （{action,task_id,turn} 全字符串字段），主控 parseLarkCardActionValue 可直接解析。
 * 缺轮次时省略 turn，兼容主控的遗留卡片路径（按任务当前轮处理）。
 */
const taskActionValue = (action: 'cancel' | 'interrupt' | 'retry', taskId: string, turn: number | undefined) => ({
  action,
  task_id: taskId,
  ...(turn === undefined ? {} : { turn: String(turn) })
});

type RowPrimaryAction = {
  label: string;
  buttonType: 'default' | 'primary' | 'danger';
  value: Record<string, string>;
};

const primaryRowAction = (entry: LarkTaskDashboardEntry): RowPrimaryAction | undefined => {
  if (entry.pendingApproval) return undefined;
  const taskId = validActionTaskId(entry.actionTaskId);
  if (!taskId) return undefined;
  const turn = validTurn(entry.turn);
  const status = String(entry.status ?? '').trim().toLowerCase();
  if (status === 'queued') {
    return { label: '取消', buttonType: 'default', value: taskActionValue('cancel', taskId, turn) };
  }
  if (status === 'running' || status === 'thinking' || status === 'running_tool') {
    return { label: '中断', buttonType: 'default', value: taskActionValue('interrupt', taskId, turn) };
  }
  if ((status === 'failed' || status === 'interrupted' || status === 'cancelled') && entry.retryable !== false) {
    return { label: '重试', buttonType: 'primary', value: taskActionValue('retry', taskId, turn) };
  }
  return undefined;
};

const rowOverflow = (rowIndex: number, url: string | undefined) => url ? {
  tag: 'overflow', element_id: `row_more_${rowIndex}`,
  options: [{ text: { tag: 'plain_text', content: '返回原会话' }, value: 'open_chat', multi_url: { url } }]
} : undefined;

const taskRow = (item: IndexedEntry, rowIndex: number, now: number, sharedWorkspace?: string, sharedAgent?: string) => {
  const entry = item.entry;
  const title = compactText(entry.title, MAX_TITLE_CHARS, '未命名任务');
  const workspace = workspaceName(entry.workspace);
  const agent = agentName(entry.agent);
  const feedback = entry.feedback ? ` · 验收：${({ pending: '待验收', accepted: '已通过', needs_changes: '需要修改' })[entry.feedback]}` : '';
  // 「状态：」「工作区：」这类标签词占了每行前四个字，而「等待审批」「dutydeck」自己
  // 就说明了自己是什么。全部任务在同一个工作区时（单机常态）它更是逐行重复同一个词，
  // 这时提到表头写一次，行内只留真正逐行不同的东西。Agent 同一口径。
  const location = sharedWorkspace ? '' : ` · ${workspace}`;
  const executor = agent && !sharedAgent ? ` · ${agent}` : '';

  const url = validAppLink(entry.url);
  const approval = entry.pendingApproval;

  const reportText = taskReportAttentionText(entry.taskReport);
  const summary = `${title}${entry.sessionCount && entry.sessionCount > 1 ? ` · ${entry.sessionCount} 个会话` : ''}\n${approval ? '待审批' : reportText ? entry.taskReport!.status === 'waiting' ? '等你决定' : '受阻' : entry.blocked && entry.status === 'queued' ? '排队受阻' : statusLabel(entry.status)}${feedback} · ${relativeTime(entry.updatedAt, now)}${location}${executor}${reportText ? `\n${compactText(reportText, 160, '')}` : entry.detail ? `\n${entry.detail}` : ''}`;

  const primary = primaryRowAction(entry);
  const overflow = approval ? undefined : rowOverflow(rowIndex, url);
  const summaryElement = {
    tag: 'div',
    text: { tag: 'plain_text', content: summary, lines: 4 },
    width: 'auto',
    margin: '0px'
  };
  const hasTrailing = Boolean(primary || overflow || approval);
  const columns: Array<Record<string, any>> = [{
    tag: 'column', width: hasTrailing ? 'weighted' : 'auto', ...(hasTrailing ? { weight: 1 } : {}),
    vertical_align: 'center', elements: [summaryElement]
  }];
  if (primary) {
    columns.push({
      tag: 'column', width: 'auto', vertical_align: 'center', elements: [{
        tag: 'button',
        element_id: `row_act_${rowIndex}`,
        type: primary.buttonType,
        text: { tag: 'plain_text', content: primary.label },
        behaviors: [{ type: 'callback', value: primary.value }]
      }]
    });
  } else if (approval) {
    const cardUrl = validAppLink(approval.cardUrl);
    const hintUrl = cardUrl ?? url;
    columns.push({
      tag: 'column', width: 'auto', vertical_align: 'center', elements: [{
        tag: 'markdown',
        element_id: `row_hint_${rowIndex}`,
        content: hintUrl ? `[${cardUrl ? '回原审批' : '回原会话处理'}](${hintUrl})` : '请在原会话处理',
        text_size: 'notation'
      }]
    });
  }
  if (overflow) {
    columns.push({ tag: 'column', width: 'auto', vertical_align: 'center', elements: [overflow] });
  }
  return {
    tag: 'column_set',
    element_id: `task_row_${rowIndex}`,
    flex_mode: 'none',
    horizontal_spacing: '8px',
    vertical_align: 'center',
    margin: '4px 0px',
    columns
  };
};

const MAX_DECISION_ROWS = 5;

const waitingText = (ms: number) => {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return '不到 1 分钟';
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} 小时` : `${Math.floor(hours / 24)} 天`;
};

const decisionElements = (decisions: LarkTaskDashboardDecision[]): Array<Record<string, any>> => {
  if (!decisions.length) return [];
  const counts = new Map<InboxItemKind, number>();
  for (const decision of decisions) counts.set(decision.kind, (counts.get(decision.kind) ?? 0) + 1);
  const elements = [markdownElement('task_dashboard_decisions_header',
    `**等你决定**（${decisions.length}）\n${[...counts].map(([kind, count]) => `${inboxKindLabels[kind]} ${count}`).join(' · ')}`)];
  decisions.slice(0, MAX_DECISION_ROWS).forEach((decision, index) => {
    const url = validAppLink(decision.url);
    elements.push(markdownElement(`task_dashboard_decision_${index}`, [
      `${inboxKindLabels[decision.kind]} · ${escapeCardInline(compactText(decision.title, MAX_TITLE_CHARS, '未命名'))}`,
      [decision.session && escapeCardInline(compactText(decision.session, MAX_TITLE_CHARS, '')), decision.waitingMs === undefined ? undefined : `已等待 ${waitingText(decision.waitingMs)}`, url ? `[去处理](${url})` : '请在原会话处理'].filter(Boolean).join(' · ')
    ].join('\n')));
  });
  if (decisions.length > MAX_DECISION_ROWS) elements.push(markdownElement('task_dashboard_decisions_more', `另有 ${decisions.length - MAX_DECISION_ROWS} 项，请在 Web 总览的「待你决定」查看。`));
  return elements;
};

const validPage = (page: number) => Number.isFinite(page) && Number.isInteger(page) && page >= 1 ? page : 1;

export type LarkTaskDashboardView = 'all' | 'pending';

const dashboardButton = (label: string, value: Record<string, string | number>, type = 'default') => ({
  tag: 'button', type, text: { tag: 'plain_text', content: label }, behaviors: [{ type: 'callback', value }]
});

const navigation = (page: number, totalPages: number, view?: LarkTaskDashboardView) => ({
  tag: 'column_set', element_id: 'task_dashboard_navigation', flex_mode: 'none',
  columns: [
    ...(page > 1 ? [{ label: '上一页', page: page - 1 }] : []),
    { label: '刷新', page },
    ...(page < totalPages ? [{ label: '下一页', page: page + 1 }] : [])
  ].map(item => ({
    tag: 'column', width: 'auto', elements: [
      dashboardButton(item.label, { dutydeck_task_dashboard: 'page', page: item.page, ...(view ? { view } : {}) })
    ]
  }))
});

function viewTabs(view: LarkTaskDashboardView) {
  return {
    tag: 'column_set', element_id: 'task_dashboard_tabs', flex_mode: 'none',
    columns: (['all', 'pending'] as const).map(item => ({
      tag: 'column', width: 'auto', elements: [
        dashboardButton(item === 'all' ? '全部' : '待我处理', { dutydeck_task_dashboard: 'page', view: item, page: 1 }, item === view ? 'primary' : 'default')
      ]
    }))
  };
}

const fitsOneCard = (elements: Array<Record<string, any>>) => {
  const card = buildLarkCard({ state: 'completed', readOnly: true, taskName: '任务导航' });
  card.body.elements.push(...elements);
  return larkCardRequestBytes(card) <= larkCardSafeLimits.bytes - structuredCardBudgetHeadroomBytes
    && countCardComponents(card) <= larkCardSafeLimits.components;
};

export function buildPendingLarkTaskDashboard(
  decisions: LarkTaskDashboardDecision[], page: number, { partial, undelivered, openRequest, results }: {
    partial?: boolean; undelivered?: boolean; openRequest?: string;
    /** 上一次批量作答逐条的结果。 */
    results?: string;
  }
): LarkTaskDashboardResult {
  const openIndex = openRequest === undefined ? -1 : decisions.findIndex(decision => decision.requestId === openRequest);
  const locateButton = (decision: LarkTaskDashboardDecision, currentPage: number, label: string) => dashboardButton(label, {
    dutydeck_task_dashboard: 'open', view: 'pending', page: currentPage, request_id: decision.requestId!
  });
  const render = (pageDecisions: LarkTaskDashboardDecision[], currentPage: number, totalPages: number) => {
    const elements: Array<Record<string, any>> = [
      viewTabs('pending'),
      ...(results ? [markdownElement('task_dashboard_results', results)] : []),
      markdownElement('task_dashboard_pending', decisions.length
        ? `**待我处理** · 第 ${currentPage}/${totalPages} 页 · 已找到 ${decisions.length} 项`
        : partial || undelivered ? '**待我处理**' : '暂无待你处理的请求。'),
      ...(partial ? [markdownElement('task_dashboard_partial', '部分来源暂不可读，请稍后刷新。')] : []),
      ...(undelivered ? [markdownElement('task_dashboard_undelivered', '部分请求尚未完整送达，暂不能作答。')] : [])
    ];
    const summaryOf = (decision: LarkTaskDashboardDecision, number?: number) => {
      const url = validAppLink(decision.url);
      const opened = openRequest !== undefined && openRequest === decision.requestId;
      return [
        `${number ? `**${number}.** ` : ''}${inboxKindLabels[decision.kind]} · ${escapeCardInline(compactText(decision.title, MAX_TITLE_CHARS, '未命名任务'))}`,
        [decision.source && escapeCardInline(compactText(decision.source, MAX_TITLE_CHARS, '')),
          decision.waitingMs === undefined ? undefined : `已等待 ${waitingText(decision.waitingMs)}`].filter(Boolean).join(' · '),
        opened ? url && decision.linkLabel ? `[${decision.linkLabel}](${url})` : '原请求位置暂不可用，请在原会话处理。' : undefined
      ].filter(Boolean).join('\n');
    };
    const answerable = pageDecisions.filter(decision => decision.answer && decision.requestId);
    if (answerable.length) {
      elements.push({
        tag: 'form', element_id: 'task_answer_form', name: 'task_answer_form', direction: 'vertical', vertical_spacing: '8px', margin: '0px',
        elements: [
          ...answerable.flatMap((decision, index) => [
            { tag: 'markdown', content: summaryOf(decision, index + 1) },
            ...taskAnswerElements(decision.requestId!, decision.answer!)
          ]),
          { tag: 'button', type: 'primary', text: { tag: 'plain_text', content: '提交已填写的回答' }, form_action_type: 'submit',
            behaviors: [{ type: 'callback', value: { dutydeck_task_dashboard: 'answer', view: 'pending', page: currentPage,
              items: answerable.map((decision, index) => ({ id: decision.requestId!, generation: decision.answer!.generation, number: index + 1 })) } }] }
        ]
      }, markdownElement('task_answer_notice', '只提交填了内容的题，没填的原样保留。翻页、刷新、切换标签或点定位按钮会清掉已填但还没提交的内容，请先提交。'), {
        tag: 'column_set', element_id: 'task_answer_locate', flex_mode: 'flow',
        columns: answerable.flatMap((decision, index) => openRequest === decision.requestId ? []
          : [{ tag: 'column', width: 'auto', elements: [locateButton(decision, currentPage, `定位第 ${index + 1} 条原请求`)] }])
      });
    }
    pageDecisions.filter(decision => !answerable.includes(decision)).forEach((decision, index) => {
      elements.push(markdownElement(`task_dashboard_decision_${index}`, [summaryOf(decision),
        decision.kind === 'question' ? '这条请到原卡回答。' : undefined].filter(Boolean).join('\n')));
      if (openRequest !== decision.requestId && decision.requestId) elements.push(locateButton(decision, currentPage, '定位原请求'));
    });
    if (openRequest && openIndex < 0) {
      elements.push(markdownElement('task_dashboard_unavailable', '该请求已处理、过期或当前不可查看。'));
    }
    elements.push(navigation(currentPage, totalPages, 'pending'));
    return elements;
  };
  // 每页最多 5 项；带表单的题比一行摘要大得多，装不下就另起一页，单独一页也装不下的改为去原卡回答。
  const pages: LarkTaskDashboardDecision[][] = [[]];
  for (const decision of decisions) {
    let current = pages.at(-1)!;
    if (current.length === MAX_DECISION_ROWS || current.length && !fitsOneCard(render([...current, decision], 999, 999))) pages.push(current = []);
    current.push(decision.answer && !current.length && !fitsOneCard(render([decision], 999, 999)) ? { ...decision, answer: undefined } : decision);
  }
  const totalPages = pages.length;
  const currentPage = openIndex < 0 ? Math.min(totalPages, validPage(page))
    : pages.findIndex(rows => rows.some(decision => decision.requestId === openRequest)) + 1;
  return { elements: render(pages[currentPage - 1]!, currentPage, totalPages), page: currentPage, totalPages };
}

export function groupLarkTasksByMatter(entries: LarkTaskDashboardEntry[]): LarkTaskDashboardEntry[] {
  const groups = new Map<string, LarkTaskDashboardEntry[]>();
  for (const entry of entries) {
    const key = entry.matter?.id ?? `task:${entry.taskId}`;
    const group = groups.get(key);
    if (group) group.push(entry); else groups.set(key, [entry]);
  }
  const priority = (entry: LarkTaskDashboardEntry) => entry.matter?.superseded && isSupersededMatterSession({ id: entry.matter.sessionId, state: entry.status }, [entry.matter.sessionId], entry.status, entry.taskReport) && !entry.blocked && !entry.pendingApproval ? 9 : taskReportAttentionText(entry.taskReport) || entry.pendingApproval || entry.blocked || entry.feedback === 'pending' || entry.feedback === 'needs_changes' ? 0 : groupForStatus(entry.status);
  return [...groups.values()].flatMap(group => {
    const count = new Set(group.map(entry => entry.matter?.sessionId)).size;
    if (!group[0]?.matter || count <= 1) return group;
    const [entry] = [...group].sort((a, b) => priority(a) - priority(b) || Number(Boolean(taskReportAttentionText(b.taskReport))) - Number(Boolean(taskReportAttentionText(a.taskReport))) || timestamp(b.updatedAt) - timestamp(a.updatedAt));
    // 私聊中的群任务没有事项标题。合并时沿用代表行的标题，避免从同事项的其他会话带回正文。
    const { title: matterTitle, sessionName } = entry!.matter!;
    const title = matterTitle === undefined || group.some(item => item.matter?.title === undefined)
      ? entry!.title
      : sessionName ? `${sessionName} · ${matterTitle}` : matterTitle;
    return [{ ...entry!, title, sessionCount: count }];
  });
}

const orderEntries = (input: LarkTaskDashboardEntry[]) => {
  const entries = groupLarkTasksByMatter(input);
  const indexed = entries.map((entry, index): IndexedEntry => ({ entry, index, group: taskReportAttentionText(entry.taskReport) || entry.pendingApproval || entry.blocked || entry.feedback === 'pending' || entry.feedback === 'needs_changes' ? 0 : groupForStatus(entry.status) }));
  return ([0, 1, 2] as DashboardGroup[]).flatMap(group => indexed
    .filter(item => item.group === group)
    .sort((left, right) => timestamp(right.entry.updatedAt) - timestamp(left.entry.updatedAt)));
};

/** 与卡片同一套排序和分页，给 dutydeck agent tasks 返回数据用。 */
export function pageLarkTaskDashboard(entries: LarkTaskDashboardEntry[], page = 1) {
  const ordered = orderEntries(entries);
  const totalPages = Math.max(1, Math.ceil(ordered.length / PAGE_SIZE));
  const currentPage = Math.min(totalPages, validPage(page));
  return { page: currentPage, totalPages, entries: ordered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE).map(item => item.entry) };
}

export function buildLarkTaskDashboard(
  entries: LarkTaskDashboardEntry[],
  page = 1,
  now = Date.now(),
  _currentChatId?: string,
  decisions: LarkTaskDashboardDecision[] = [],
  privateChat = false
): LarkTaskDashboardResult {
  const ordered = orderEntries(entries);
  const totalPages = Math.max(1, Math.ceil(ordered.length / PAGE_SIZE));
  const currentPage = Math.min(totalPages, validPage(page));

  const tabs = privateChat ? [viewTabs('all')] : [];
  if (!ordered.length && !decisions.length) {
    return {
      elements: [...tabs, markdownElement('task_dashboard_empty', '暂无可查看的任务，可发送目标开始工作。'), navigation(1, 1)],
      page: 1,
      totalPages: 1
    };
  }
  // 等你决定的对象只在第一页列出，翻页时不重复占位。
  const decisionBlock = currentPage === 1 ? decisionElements(decisions) : [];
  if (!ordered.length) {
    return { elements: [...tabs, ...decisionBlock, markdownElement('task_dashboard_empty', '暂无可查看的任务，可发送目标开始工作。'), navigation(1, 1)], page: 1, totalPages: 1 };
  }

  const pageEntries = ordered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);
  // 全部任务同在一个工作区时，工作区名从每一行提到表头。
  const workspaces = new Set(ordered.map(item => workspaceName(item.entry.workspace)));
  const sharedWorkspace = workspaces.size === 1 ? [...workspaces][0] : undefined;
  // Agent 同一口径；任一行缺 Agent 信息就不提到表头，避免表头替缺失的行做担保。
  const agents = ordered.map(item => agentName(item.entry.agent));
  const sharedAgent = agents.every(Boolean) && new Set(agents).size === 1 ? agents[0] : undefined;
  // 不写「任务导航」标题：卡片 header 已经是这四个字（coordinator.ts 的 workflowReply
  // 用 taskName: '任务导航' 发出这张卡），正文再写一遍就是紧挨着的两行同名标题。
  const elements: Array<Record<string, any>> = [...tabs, markdownElement(
    'task_dashboard_header',
    [`第 ${currentPage}/${totalPages} 页，共 ${ordered.length} 项。`,
      sharedWorkspace && `工作区：${escapeCardInline(sharedWorkspace)}`,
      sharedAgent && `Agent：${escapeCardInline(sharedAgent)}`]
      .filter(Boolean).join(' · ')
  ), ...decisionBlock];
  const waitingAnswers = privateChat ? 0 : ordered.filter(item => item.entry.status === 'waiting_for_answer').length;
  if (waitingAnswers) elements.push(markdownElement('task_dashboard_answer_hint',
    `有 ${waitingAnswers} 项在等回答。群里的列表大家都能看到，这里不能作答：从任务右侧菜单返回原会话，或私聊机器人发送 \`/tasks\`，在「待我处理」里回答自己发起的提问。`));
  let lastGroup: DashboardGroup | undefined;
  pageEntries.forEach((item, index) => {
    if (item.group !== lastGroup) {
      lastGroup = item.group;
      const groupCount = ordered.filter(candidate => candidate.group === item.group).length;
      elements.push(markdownElement(`task_dashboard_group_${item.group}`, `**${groupLabels[item.group]}**（${groupCount}）`));
    }
    elements.push(taskRow(item, (currentPage - 1) * PAGE_SIZE + index, now, sharedWorkspace, sharedAgent));
  });

  const nextPage = currentPage < totalPages ? currentPage + 1 : 1;
  elements.push(navigation(currentPage, totalPages));
  elements.push(markdownElement(
    'task_dashboard_footer',
    totalPages > 1 ? `发送 \`/tasks ${nextPage}\` 查看${currentPage < totalPages ? '下一页' : '第 1 页'}。` : '发送 `/tasks` 刷新任务列表。'
  ));
  return { elements, page: currentPage, totalPages };
}
