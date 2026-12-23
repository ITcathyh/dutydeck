/**
 * 多份对比用到的 git 操作与取舍规则。调度、状态和权限在 work-items.ts；这里不读写工作项记录。
 *
 * 每份尝试的改动在验证前固定成一个提交，挂在 refs/dutydeck/compare/ 下（不是分支，不改它的工作目录）。
 * 对比页、保留分支和应用到源目录用的都是这个提交。
 */
import { spawn } from 'node:child_process';
import { runSafeGit, safeGitConfigFor, safeGitEnvironment } from '@dutydeck/shared/safe-git';
import { RuntimeError, type WorkComparisonResult, type WorkPlan } from '@dutydeck/shared';
import { readTurnDiff, snapshotWorkingTree } from '../tasks/turn-diff.js';

const SNAPSHOT_TIMEOUT_MS = 30_000;
const TRADEOFF_LIMIT = 600;
const FILE_LIST_LIMIT = 50;

const identity = { GIT_AUTHOR_NAME: 'Dutydeck', GIT_AUTHOR_EMAIL: 'dutydeck@localhost', GIT_COMMITTER_NAME: 'Dutydeck', GIT_COMMITTER_EMAIL: 'dutydeck@localhost' };
const limits = { timeout: SNAPSHOT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 };
async function git(location: string[], args: string[], env: Record<string, string> = {}): Promise<string> {
  return (await runSafeGit(location, args, { env: safeGitEnvironment(process.env, env), ...limits })).stdout;
}
/** 分支名和目录名本身可以以空白（如全角空格）结尾，只去掉 Git 在末尾加的换行。 */
const withoutNewline = (output: string) => output.replace(/\n$/, '');
const topLevel = async (cwd: string) => withoutNewline(await git(['-C', cwd], ['rev-parse', '--show-toplevel']));
const head = async (cwd: string) => (await git(['-C', cwd], ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();

/** HEAD 指向的分支引用，逐字节比较，所以按单字节解码；游离状态为空串。 */
const headRef = async (cwd: string) => {
  const { stdout } = await runSafeGit(['-C', cwd], ['symbolic-ref', '--quiet', 'HEAD'], { env: safeGitEnvironment(process.env), ...limits, encoding: 'buffer' })
    .catch(error => { if (error.code === 1) return { stdout: Buffer.alloc(0) }; throw error; });
  return withoutNewline(stdout.toString('latin1'));
};

export function comparisonPlan(agentIds: string[]): WorkPlan {
  return {
    title: `多份对比（${agentIds.length} 份）`,
    outputStepId: 'attempt_1',
    steps: agentIds.map((agentId, index) => ({
      id: `attempt_${index + 1}`, title: `尝试 ${index + 1} · ${agentId}`, kind: 'agent' as const, agentId, dependsOn: [], workspaceMode: 'worktree' as const,
      instruction: '独立完成目标要求的代码改动。这是同一任务的几份独立尝试之一：只在当前工作目录里改，不要查找或参考其它尝试的目录、分支和结果。'
        + '完成后在回复末尾单独写一节「取舍说明」：选了什么做法、放弃了什么做法、还有哪些风险和没验证的地方。'
    }))
  };
}

/** 发起时的起点；源目录必须在一个有提交的 git 仓库里。 */
export async function readCompareBaseline(cwd: string): Promise<{ baselineCommit: string; uncommittedFiles: number; ref: string }> {
  try {
    const top = await topLevel(cwd);
    const baselineCommit = await head(top);
    const config = await safeGitConfigFor(['-C', top], { env: safeGitEnvironment(process.env) });
    const { stdout } = await runSafeGit(['-C', top], [...config, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--', '.', ':(exclude,glob)**/.dutydeck/**'], { env: safeGitEnvironment(process.env), timeout: SNAPSHOT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
    return { baselineCommit, uncommittedFiles: stdout.split('\0').filter(Boolean).length, ref: await headRef(top) };
  } catch {
    throw new RuntimeError('COMPARE_REQUIRES_GIT', '多份对比需要当前目录在一个已经有提交的 Git 仓库里', 409);
  }
}

export interface CompareSourceState { ref: string; head: string; tree?: string }
/** 源目录的当前状态（分支 + 提交 + 含未提交内容的快照树）。拿不到快照时没有 tree，之后不能应用。 */
export async function readSourceState(cwd: string): Promise<CompareSourceState> {
  const snapshot = await snapshotWorkingTree(cwd, SNAPSHOT_TIMEOUT_MS);
  return { ref: await headRef(cwd), head: await head(cwd), ...(snapshot ? { tree: snapshot.tree } : {}) };
}

export interface CapturedAttempt {
  gitDir: string; baselineTree: string; tree: string; commit: string;
  summary: NonNullable<WorkComparisonResult['summary']>; files: string[];
}
/** 把尝试的工作目录固定成一个提交。失败（不是仓库、未跟踪文件超限、超时）时抛出原因。 */
export async function captureAttempt(cwd: string, baselineCommit: string, ref: string): Promise<CapturedAttempt> {
  let skipped: string | undefined;
  const snapshot = await snapshotWorkingTree(cwd, SNAPSHOT_TIMEOUT_MS, { onSkip: skip => { skipped = skip.message; } });
  if (!snapshot) throw new Error(skipped ?? '读不到工作目录的 Git 快照');
  const at = ['--git-dir', snapshot.gitDir];
  const baselineTree = (await git(at, ['rev-parse', '--verify', `${baselineCommit}^{tree}`])).trim();
  const commit = (await git(at, ['commit-tree', snapshot.tree, '-p', baselineCommit, '-m', `dutydeck compare ${ref}`], identity)).trim();
  await git(at, ['update-ref', ref, commit]);
  const diff = await readTurnDiff(snapshot.gitDir, baselineTree, snapshot.tree);
  return { gitDir: snapshot.gitDir, baselineTree, tree: snapshot.tree, commit, summary: diff.summary, files: diff.files.map(file => file.path).slice(0, FILE_LIST_LIMIT) };
}

export const compareRef = (workId: string, stepId: string) => `refs/dutydeck/compare/${workId}/${stepId}`;
export const compareBranch = (workId: string, stepId: string) => `dutydeck/compare/${workId.slice(0, 17)}-${stepId.replace('attempt_', '')}`;

/** 只新建分支；同名分支指向别处时拒绝，不移动它。 */
export async function createCompareBranch(sourceCwd: string, branch: string, commit: string): Promise<void> {
  const existing = await git(['-C', sourceCwd], ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).then(value => value.trim(), () => undefined);
  if (existing === commit) return;
  if (existing) throw new RuntimeError('COMPARE_BRANCH_EXISTS', `分支 ${branch} 已经存在且内容不同，请先改名或删除它`, 409);
  await git(['-C', sourceCwd], ['update-ref', `refs/heads/${branch}`, commit, '']);
}

/** 把尝试相对起点的改动应用到源目录的工作区（不暂存、不提交）。源目录和开始时不一致，或补丁套不上，都原样不动。 */
export async function applyCompareChange(sourceCwd: string, baseline: { commit: string; ref: string | undefined }, commit: string, expected: CompareSourceState | undefined): Promise<void> {
  if (!expected?.tree) throw new RuntimeError('COMPARE_SOURCE_UNKNOWN', '开始对比时没能记录源目录的状态，不能确认它是否变过；请改用保留分支', 409);
  const current = await readSourceState(sourceCwd);
  // 确认前源目录已经切了分支或有新提交时，确认时记录的状态和现在一致，但和发起时的起点不一致，同样不应用。
  const change = current.ref !== baseline.ref || current.ref !== expected.ref ? '当前分支变了'
    : current.head !== baseline.commit || current.head !== expected.head ? '当前提交变了'
    : current.tree !== expected.tree ? '文件内容变了' : undefined;
  if (change) {
    throw new RuntimeError('COMPARE_SOURCE_CHANGED', `源目录在对比开始后发生了变化（${change}），没有应用任何改动；请改用保留分支，再自行合并`, 409);
  }
  const top = await topLevel(sourceCwd);
  // 补丁按原始字节传递：非 UTF-8 的文本文件经过解码再编码会被改坏。
  const { stdout: patch } = await runSafeGit(['-C', top], ['diff', '--binary', '--full-index', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', baseline.commit, commit],
    { env: safeGitEnvironment(process.env), ...limits, encoding: 'buffer' });
  const config = await safeGitConfigFor(['-C', top], { env: safeGitEnvironment(process.env) });
  await new Promise<void>((resolve, reject) => {
    const child = spawn('git', ['-C', top, ...config, 'apply', '--whitespace=nowarn'], { env: safeGitEnvironment(process.env), stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), SNAPSHOT_TIMEOUT_MS);
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2_000); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      // git apply 整个补丁要么全部套上要么一个文件也不改。
      if (code === 0) resolve();
      else reject(new RuntimeError('COMPARE_APPLY_CONFLICT', `改动和源目录冲突，没有应用任何内容：${stderr.trim() || `git apply 退出码 ${code}`}`, 409));
    });
    child.stdin.on('error', () => { /* 结果由退出码给出 */ });
    child.stdin.end(patch);
  });
}

/** 清理过尝试的工作目录之后，删掉对应的固定引用和会话分支（分支只删已并入当前提交的）。 */
export async function dropCompareRefs(sourceCwd: string, ref: string, branch?: string): Promise<void> {
  await git(['-C', sourceCwd], ['update-ref', '-d', ref]).catch(() => {});
  if (branch) await git(['-C', sourceCwd], ['branch', '-d', branch]).catch(() => {});
}

export function extractTradeoffs(output: string): string {
  const text = output.trim();
  const marker = text.lastIndexOf('取舍说明');
  const body = marker >= 0 ? text.slice(marker + 4).replace(/^[\s:：*#】」]+/, '').trim() : '';
  if (body) return body.length > TRADEOFF_LIMIT ? `${body.slice(0, TRADEOFF_LIMIT)}…` : body;
  return `（Agent 没有单独写取舍说明，以下是回复末尾）${text.length > 300 ? '…' : ''}${text.slice(-300)}`;
}

export const selectableResult = (result: WorkComparisonResult | undefined) => Boolean(result && result.outcome === 'completed' && result.commit && result.summary?.files);

/** 先看验证是否通过，再看改动大小。没有任何模型打分参与。 */
export function recommendComparison(entries: Array<[string, WorkComparisonResult]>, verified: boolean): { stepId?: string; reason: string } {
  const selectable = entries.filter(([, result]) => selectableResult(result));
  if (!selectable.length) return { reason: '没有可以选用的尝试（失败、结果未知或没有任何改动）' };
  const candidates = verified ? selectable.filter(([, result]) => result.verification === 'passed') : selectable;
  if (!candidates.length) return { reason: '没有尝试通过验证，不给推荐；仍可以按改动内容自己挑' };
  const size = (result: WorkComparisonResult) => result.summary!.additions + result.summary!.deletions;
  const [stepId] = [...candidates].sort(([, left], [, right]) => size(left) - size(right) || left.summary!.files - right.summary!.files)[0]!;
  return { stepId, reason: !verified ? '没有验证命令，只按改动最小来推荐，是否正确没有验证过'
    : candidates.length > 1 ? '通过验证的尝试里改动最小' : '只有它通过了验证' };
}
