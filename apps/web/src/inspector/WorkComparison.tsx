import type { WorkComparisonResult, WorkItem } from '@dutydeck/shared';
import type { Agent } from '../api';
import { turnDiffPath } from '../lib/app-route';
import { Badge, Button } from '../ui/primitives';

const outcomeLabels = { completed: '已完成', failed: '执行失败', unknown: '结果未知', not_started: '没有开始' } as const;
const verificationLabels: Record<WorkComparisonResult['verification'], string> = {
  running: '正在验证', passed: '验证通过', failed: '验证未通过', timed_out: '验证超时', unverified: '验证无法确认', unknown: '验证结果未知', not_configured: '没有验证命令', not_run: '没有验证'
};
const duration = (milliseconds: number | undefined) => milliseconds === undefined ? '未知'
  : milliseconds < 60_000 ? `${Math.max(1, Math.round(milliseconds / 1000))} 秒`
  : `${Math.floor(milliseconds / 60_000)} 分 ${Math.round(milliseconds % 60_000 / 1000)} 秒`;
const usageText = (usage: WorkComparisonResult['usage']) => usage
  ? `输入 ${usage.inputTokens.toLocaleString('en-US')} / 输出 ${usage.outputTokens.toLocaleString('en-US')} tokens${usage.costUsd === undefined ? '，费用未知' : `，约 $${usage.costUsd.toFixed(2)}`}`
  : '未知';

type Props = {
  item: WorkItem; agents: Agent[]; disabled: boolean;
  onConfirm(): void; onCancel(): void; onChoose(stepId: string, mode: 'branch' | 'apply'): void; onCleanup(): void;
};

/** 多份对比：确认前讲清会做什么，之后逐份对照验证、改动、耗时和用量，由人挑一份。 */
export function WorkComparisonSection({ item, agents, disabled, onConfirm, onCancel, onChoose, onCleanup }: Props) {
  const compare = item.compare!;
  const count = item.plan.steps.length;
  const agentName = (id?: string) => agents.find(agent => agent.id === id)?.name ?? id ?? '';
  const titleOf = (stepId: string) => item.plan.steps.find(step => step.id === stepId)?.title ?? stepId;
  return <section aria-label="多份对比" className="space-y-3">
    <div className="space-y-1 rounded-lg border border-default p-3 text-caption">
      <p className="font-semibold">{count} 份独立尝试，从同一个提交 {compare.baselineCommit.slice(0, 10)} 开始，各用独立的工作目录和会话。</p>
      <p>{compare.uncommittedFiles ? `源目录发起时有 ${compare.uncommittedFiles} 个未提交的文件，这些改动不会带入各份尝试。` : '发起时源目录没有未提交的改动。'}</p>
      <p className="break-all">{compare.verificationCommand ? `验证命令：${compare.verificationCommand}（在每份的独立目录里运行，新目录里没有被 Git 忽略的依赖）` : '没有验证命令：只能按改动大小推荐，不能确认哪份做对了。'}</p>
      <p className="text-subtle">用量大约是只做一次的 {count} 倍。同一仓库的任务逐个执行，总耗时约为各份之和。端口、数据库等外部资源各份共用。</p>
      {item.status === 'awaiting_confirmation' && <div className="flex gap-2 pt-2"><Button disabled={disabled} onClick={onCancel}>取消</Button><Button variant="primary" disabled={disabled} onClick={onConfirm}>开始对比</Button></div>}
    </div>
    <ul className="space-y-3" aria-label="尝试结果">
      {item.plan.steps.map((step, index) => {
        const result = compare.results[step.id];
        if (!result) return null;
        const selectable = result.outcome === 'completed' && Boolean(result.commit) && Boolean(result.summary?.files);
        return <li key={step.id} aria-label={`尝试 ${index + 1}`} className="space-y-1 rounded-lg border border-default p-3 text-caption">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-body font-semibold">尝试 {index + 1} · {agentName(step.agentId)}</h4>
            {compare.recommendation?.stepId === step.id && <Badge tone="success">推荐</Badge>}
            {compare.choice?.stepId === step.id && <Badge tone="info">已选定</Badge>}
          </div>
          <p>执行：{outcomeLabels[result.outcome]} · {verificationLabels[result.verification]}</p>
          <p className="break-all">{result.summary ? `改动：${result.summary.files} 个文件 +${result.summary.additions} −${result.summary.deletions}` : '改动：没有记录'}
            {!!result.files?.length && `（${result.files.slice(0, 8).join('、')}${result.files.length > 8 ? ' 等' : ''}）`}
            {result.diff && <> · <a className="text-link hover:underline" target="_blank" rel="noreferrer" href={turnDiffPath(result.diff.sessionId, result.diff.taskId)}>查看改动</a></>}</p>
          <p>耗时：{duration(result.durationMs)} · 用量：{usageText(result.usage)}</p>
          {result.tradeoffs && <p className="whitespace-pre-wrap">取舍说明：{result.tradeoffs}</p>}
          {result.note && <p className="whitespace-pre-wrap text-secondary">说明：{result.note}</p>}
          {item.status === 'waiting' && !compare.choice && selectable && <div className="flex flex-wrap gap-2 pt-1">
            <Button disabled={disabled} onClick={() => onChoose(step.id, 'branch')}>保留为分支</Button>
            <Button disabled={disabled} onClick={() => onChoose(step.id, 'apply')}>应用到源目录</Button>
          </div>}
        </li>;
      })}
    </ul>
    {compare.recommendation && <p className="text-body">{compare.recommendation.stepId ? `推荐「${titleOf(compare.recommendation.stepId)}」：` : ''}{compare.recommendation.reason}{compare.recommendation.stepId ? '。推荐只依据验证结果和改动大小，选哪份由你决定。' : ''}</p>}
    {item.status === 'waiting' && !compare.choice && <p className="text-caption text-subtle">应用前会核对源目录；和开始对比时不一致，或改动有冲突，就不改任何文件。</p>}
    {compare.cleanup && <ul className="space-y-1 text-caption" aria-label="清理结果">
      {compare.cleanup.map(entry => <li key={entry.stepId} className="break-all">{titleOf(entry.stepId)}：{entry.removed ? '已删除工作目录' : `保留（${entry.reason}）${entry.path ?? ''}`}</li>)}
    </ul>}
    {['completed', 'cancelled', 'failed'].includes(item.status) && <div className="space-y-1">
      <Button disabled={disabled} onClick={onCleanup}>清理未选中的工作目录</Button>
      <p className="text-caption text-subtle">没选中的工作目录默认保留。清理只删除没有任何未提交内容的目录，有改动的会保留并说明原因。</p>
    </div>}
  </section>;
}
