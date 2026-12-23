import { formatTime, larkMemoryErrorLabel, memoryErrorText } from '../../memory/labels.js';
import type { LarkMemoryEntry, LarkMemorySource, LarkMemoryState, LarkMemoryStatus } from '../../memory/model.js';

// ---------------------------------------------------------------------------
// 聊天命令回执（/memory 列表分页）
// ---------------------------------------------------------------------------

const maxListedContentChars = 200;
const ownOnlyNote = '现在确认不了本群是不是外部群，暂时只显示本群记下的内容。';

const clip = (text: string, limit: number) => {
  const flat = text.replace(/\s*\n\s*/g, ' ');
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
};

const sourceLabels: Record<LarkMemorySource, string> = {
  user: '用户',
  agent: 'Agent',
  extraction: '提取',
  consolidation: '整理'
};

const runKindLabels = { extraction: '提取', consolidation: '整理' } as const;

/** 接在「失败」后面的原因。 */
function describeMemoryError(error?: string) {
  if (!error) return '，原因未记录';
  // 非 RuntimeError 时 lastRun.error 是原始报错文本，可能带路径等细节，不往聊天里贴。
  if (!/^[A-Z][A-Z0-9_]*$/.test(error)) return '，运行异常（详见服务日志）';
  return ` \`${error}\`（${memoryErrorText(error) ?? '未知错误'}）`;
}

/**
 * /status 里的一行记忆状态：最近一次成功的提取或整理时间，以及各类后台任务最近一次失败的时间和原因。
 * 只有「该类任务最近一次运行失败」时才有失败记录（成功后清除），原因只在最近一次运行就是它时才知道。
 */
export function renderLarkMemoryStatusLine(status: LarkMemoryStatus): string {
  const updatedAt = [status.lastExtractionAt, status.lastConsolidationAt].filter((value): value is string => Boolean(value)).sort().at(-1);
  const failures = new Map<string, { at: string; reason: string }>();
  for (const [kind, at] of Object.entries(status.lastFailureAt ?? {})) if (at) failures.set(kind, { at, reason: '原因未记录' });
  const run = status.lastRun;
  if (run && !run.ok) failures.set(run.kind, { at: run.at, reason: larkMemoryErrorLabel(run.error) });
  const failureText = failures.size
    ? `最近失败：${[...failures].map(([kind, item]) => `${runKindLabels[kind as 'extraction' | 'consolidation']} ${formatTime(item.at)}（${item.reason}）`).join('、')}`
    : '最近无失败';
  return `**记忆**：上次更新 ${updatedAt ? formatTime(updatedAt) : '尚未更新'}；${failureText}`;
}

/** /memory 回执末尾的后台运行状态：上次运行及其结果、待提取轮次、上次提取与整理时间。 */
export function renderLarkMemoryStatus(status: LarkMemoryStatus): string {
  const run = status.lastRun;
  const outcome = !run ? '尚未运行'
    : `${runKindLabels[run.kind]} · ${formatTime(run.at)} · ${!run.ok ? `失败${describeMemoryError(run.error)}`
      : run.kind === 'extraction' ? `成功，新增 ${run.added} 条${run.rejected ? `，拒绝 ${run.rejected} 条` : ''}`
        : `成功，新增 ${run.added} 条、淘汰 ${run.retired} 条`}`;
  return [
    '**后台提取与整理**',
    `- 上次运行：${outcome}`,
    ...(status.running ? [`- 正在运行：${runKindLabels[status.running.kind]}（开始于 ${formatTime(status.running.startedAt)}）`] : []),
    `- 待提取 ${status.pendingTurns} 轮 · 上次成功提取 ${status.lastExtractionAt ? formatTime(status.lastExtractionAt) : '尚未提取'} · 上次整理 ${status.lastConsolidationAt ? formatTime(status.lastConsolidationAt) : '尚未整理'}`
  ].join('\n');
}

/**
 * /memory 的 markdown 正文：按主题分页。
 * 将主题 × 条目拉平成有序序列，按每页 ≤ 30 条且 ≤ 6 个主题切页；跨页主题在续页标题标注（续）。
 * ownOnly 时本群用群共享池、但还没确认是不是外部群，只列本群的条目。perGroup 时是本群独立池：标题说明各群互不可见。shared 时是群共享池：标题说明共享，来源不是 currentChatId 的条目标「其他群」；给了 status 时在页脚前附后台运行状态。
 */
export function renderLarkMemoryList(
  byTopic: Map<string, LarkMemoryEntry[]>,
  state: LarkMemoryState,
  options?: { page?: number; pageSize?: number; shared?: boolean; perGroup?: boolean; ownOnly?: boolean; currentChatId?: string; status?: LarkMemoryStatus }
): { text: string; page: number; totalPages: number } {
  let totalEntries = 0;
  for (const group of byTopic.values()) totalEntries += group.length;
  const statusBlock = options?.status ? [renderLarkMemoryStatus(options.status)] : [];
  if (totalEntries === 0) {
    return {
      text: [
        options?.ownOnly ? `**本群还没有保存的记忆。**\n\n${ownOnlyNote}` : options?.shared ? '**本机器人所在各群还没有共享的记忆。**' : options?.perGroup ? '**本群还没有保存的记忆（各群记忆互不可见）。**' : '**本聊天还没有保存的记忆。**',
        '发送 `/remember <内容>` 保存一条；Agent 也会在你要求“记住”时自动保存。',
        ...statusBlock
      ].join('\n\n'),
      page: 1,
      totalPages: 1
    };
  }

  const maxTopicsPerPage = options?.pageSize ?? 6;
  const maxEntriesPerPage = 30;

  interface PageBlock {
    topic: string;
    totalTopicEntries: number;
    entries: LarkMemoryEntry[];
    isContinued: boolean;
  }

  interface PageData {
    blocks: PageBlock[];
    entryCount: number;
  }

  const pages: PageData[] = [];
  let currentPage: PageData = { blocks: [], entryCount: 0 };

  for (const [topic, rawEntries] of byTopic.entries()) {
    if (!rawEntries.length) continue;
    const sortedEntries = [...rawEntries].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const totalTopicEntries = sortedEntries.length;
    let entryIndex = 0;

    while (entryIndex < totalTopicEntries) {
      const topicAlreadyOnPage = currentPage.blocks.some(b => b.topic === topic);
      if (
        currentPage.entryCount >= maxEntriesPerPage ||
        (!topicAlreadyOnPage && currentPage.blocks.length >= maxTopicsPerPage)
      ) {
        pages.push(currentPage);
        currentPage = { blocks: [], entryCount: 0 };
      }

      const spaceLeft = maxEntriesPerPage - currentPage.entryCount;
      const entriesLeft = totalTopicEntries - entryIndex;
      const take = Math.min(spaceLeft, entriesLeft);
      const slice = sortedEntries.slice(entryIndex, entryIndex + take);
      const isContinued = entryIndex > 0;

      currentPage.blocks.push({
        topic,
        totalTopicEntries,
        entries: slice,
        isContinued
      });
      currentPage.entryCount += take;
      entryIndex += take;
    }
  }

  if (currentPage.blocks.length > 0) {
    pages.push(currentPage);
  }

  const totalPages = Math.max(1, pages.length);
  const page = Math.max(1, Math.min(options?.page ?? 1, totalPages));
  const targetPage = pages[page - 1] ?? { blocks: [], entryCount: 0 };

  const lastConsolidation = state.lastConsolidationAt ? formatTime(state.lastConsolidationAt) : '尚未整理';

  const topicBlocks: string[] = [];
  for (const block of targetPage.blocks) {
    const lines = block.entries.map(e => {
      const src = sourceLabels[e.source] ?? e.source;
      const date = e.createdAt.slice(0, 10);
      const otherGroup = options?.shared && options.currentChatId && e.chatId && e.chatId !== options.currentChatId ? ' · 其他群' : '';
      return `- \`${e.id}\` · ${src} · ${date}${otherGroup} · ${clip(e.content, maxListedContentChars)}`;
    });
    const headerTitle = block.isContinued ? `${block.topic}（续）` : `${block.topic}（${block.totalTopicEntries} 条）`;
    topicBlocks.push(`**${headerTitle}**\n${lines.join('\n')}`);
  }

  const text = [
    options?.ownOnly
      ? `**本群记下的记忆，共 ${totalEntries} 条 · 上次整理 ${lastConsolidation}**\n\n${ownOnlyNote}`
      : options?.shared
        ? `**本机器人所在各群共享，共 ${totalEntries} 条记忆 · 上次整理 ${lastConsolidation}**`
        : options?.perGroup
          ? `**本群独立记忆（各群记忆互不可见），共 ${totalEntries} 条 · 上次整理 ${lastConsolidation}**`
          : `**本聊天共 ${totalEntries} 条记忆 · 上次整理 ${lastConsolidation}**`,
    '',
    topicBlocks.join('\n\n'),
    '',
    ...statusBlock.flatMap(block => [block, '']),
    `第 ${page}/${totalPages} 页；翻页 /memory <页码>；删除 /forget <编号>；新增 /remember <内容>`
  ].join('\n');

  return { text, page, totalPages };
}
