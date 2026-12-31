import type { Agent, RunSummary, Session } from '../api';
import { fallbackRunTitle } from '../sessions/run-summary';
import { workspaceName } from '../sessions/workspace-model';

export type TaskSearchField = 'goal' | 'summary' | 'workspace' | 'agent' | 'status';
export type TaskSearchMatch = { session: Session; score: number; fields: TaskSearchField[] };
type TaskSearchCandidates = Partial<Record<TaskSearchField, string[]>>;
export type TaskSearchInput = { sessions: Session[]; summaries: Record<string, RunSummary>; agents: Agent[]; query: string };

// 排序规则（打分只依赖文本，与当前时间无关，便于测试与预期一致）：
// 1. 字段优先级：任务目标 300 > 执行摘要 250 > 工作区 200 > Agent 100 > 状态 50。同一个词在多个字段命中时按最高权重字段计分，
//    字段间差值 100 大于字段内最高加成 90，因此高优先级字段永远排在低优先级字段之前。
// 2. 字段内：前缀命中 +60，再按命中位置越靠前加 (30 - index) 分，所以前缀优于中段、靠前优于靠后。
// 3. 多词查询取每个词的最高得分求和（同一次查询词数相同，可直接比较）。
// 4. 得分相同时按 updatedAt 倒序（缺失则用 createdAt），仍相同时按 id 升序，保证顺序稳定可预测。
const searchFields: TaskSearchField[] = ['goal', 'summary', 'workspace', 'agent', 'status'];
const fieldWeight: Record<TaskSearchField, number> = { goal: 400, summary: 300, workspace: 200, agent: 100, status: 0 };
const prefixBonus = 60;
const positionBonus = 30;

/** 归一化检索文本：NFKC（全角转半角）+ 大小写折叠 + 空白合并，中文不做分词。 */
export function normalizeSearchQuery(query: string): string {
  return query.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** 查询词：按空白切分成多个词，全部命中才算匹配（AND）；中文本身无空格，单词即整串子串。 */
export function taskSearchTerms(query: string): string[] {
  const normalized = normalizeSearchQuery(query);
  return normalized ? normalized.split(' ') : [];
}

function normalizedCandidates(values: Array<string | undefined>): string[] {
  const candidates: string[] = [];
  for (const value of values) {
    if (!value) continue;
    const normalized = normalizeSearchQuery(value);
    if (normalized && !candidates.includes(normalized)) candidates.push(normalized);
  }
  return candidates;
}

/** 一个任务在各字段上的候选检索串：工作区同时收录短名与完整 cwd，Agent 同时收录展示名与原始 id。 */
export function taskSearchCandidates(session: Session, summary?: RunSummary, agent?: Agent): TaskSearchCandidates {
  const cwd = session.cwd?.trim() ?? '';
  const sourceCwd = session.workspaceSourceCwd?.trim() || cwd;
  const workspaceValues = sourceCwd === cwd ? [workspaceName(cwd), cwd] : [workspaceName(sourceCwd), sourceCwd, workspaceName(cwd), cwd];
  const candidates: TaskSearchCandidates = {
    goal: normalizedCandidates([session.name, summary?.prompt, (session.name?.trim() || summary?.prompt?.trim()) ? undefined : fallbackRunTitle(session.source)]),
    workspace: normalizedCandidates(workspaceValues),
    agent: normalizedCandidates([agent?.name, session.agentId])
  };
  // 最终答复、提问与收尾报告是执行摘要，允许按结果中出现的具体文本检索。
  const summaryCandidates = normalizedCandidates([summary?.answerExcerpt, summary?.questionExcerpt, summary?.taskReport?.question, summary?.taskReport?.summary]);
  if (summaryCandidates.length) candidates.summary = summaryCandidates;
  const statusCandidates = normalizedCandidates([session.archivedAt ? '已归档 archived' : undefined]);
  if (statusCandidates.length) candidates.status = statusCandidates;
  return candidates;
}

function bestIndex(term: string, values: string[]): number {
  let best = -1;
  for (const value of values) {
    const index = value.indexOf(term);
    if (index < 0) continue;
    if (best < 0 || index < best) best = index;
  }
  return best;
}

function scoreSession(terms: string[], candidates: Record<TaskSearchField, string[]>): { score: number; fields: TaskSearchField[] } | undefined {
  const hitFields: Partial<Record<TaskSearchField, true>> = {};
  let score = 0;
  for (const term of terms) {
    let termScore = -1;
    for (const field of searchFields) {
      const index = bestIndex(term, candidates[field] ?? []);
      if (index < 0) continue;
      hitFields[field] = true;
      // 字段权重从高到低遍历，第一个命中的字段即该词的计分字段。
      if (termScore < 0) termScore = fieldWeight[field] + (index === 0 ? prefixBonus : 0) + Math.max(0, positionBonus - index);
    }
    if (termScore < 0) return; // 有词落空 → 整条不匹配（AND 语义）
    score += termScore;
  }
  return { score, fields: searchFields.filter(field => hitFields[field]) };
}

/**
 * 按任务目标 / 工作区 / Agent 做大小写无关的子串检索。
 * 空查询返回 []（由调用方决定「没有查询时展示什么」），结果不做任何条数截断，
 * 也不过滤归档任务：可见范围是调用方的展示决策。
 */
export function searchTasks({ sessions, summaries, agents, query }: TaskSearchInput): TaskSearchMatch[] {
  const terms = taskSearchTerms(query);
  if (!terms.length) return [];
  const agentById = new Map(agents.map(agent => [agent.id, agent]));
  const matches: TaskSearchMatch[] = [];
  for (const session of sessions) {
    const hit = scoreSession(terms, taskSearchCandidates(session, summaries[session.id], agentById.get(session.agentId)));
    if (hit) matches.push({ session, score: hit.score, fields: hit.fields });
  }
  return matches.sort((left, right) => right.score - left.score
    || (right.session.updatedAt || right.session.createdAt || '').localeCompare(left.session.updatedAt || left.session.createdAt || '')
    || left.session.id.localeCompare(right.session.id));
}
