// `/work compare` 的参数解析和多份对比在工作项卡片上的那几段内容。
import { larkFailureText } from '../cards/group-failure.js';
import { RuntimeError, type WorkComparisonResult, type WorkItem } from '@dutydeck/shared';
import { neutralizeCardTags, textFence } from '../../bots/card/card-elements.js';
import { oneLine } from '../../platform/text.js';
import { larkTurnDiffUrl } from '../cards/detail-link.js';

export const larkCompareUsage = '用法：/work compare [--agents A,B,C | --times N] [--verify \'验证命令\'] -- <任务>（2～3 份）';

const usage = (message?: string) => new RuntimeError('WORK_ITEM_COMPARE_USAGE', message ? `${message}。${larkCompareUsage}` : larkCompareUsage, 400);

export function parseLarkCompareCommand(input: string, allowedAgents: string[], preferredAgentId?: string): { goal: string; agentIds: string[]; verificationCommand?: string } {
  let remaining = input.trim();
  let agents: string[] | undefined;
  let times: number | undefined;
  let verificationCommand: string | undefined;
  let goal: string | undefined;
  // 手机输入法常把直引号换成弯引号。
  const token = () => {
    const match = /^(?:"([^"]*)"|'([^']*)'|“([^”]*)”|‘([^’]*)’|([^\s"'“‘]+))(?=\s|$)/u.exec(remaining);
    if (!match) throw usage('引号没有配对');
    remaining = remaining.slice(match[0].length).trimStart();
    return match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5]!;
  };
  while (remaining && goal === undefined) {
    if (!remaining.startsWith('--')) { goal = remaining; break; }
    const flag = token();
    if (flag === '--') { goal = remaining; break; }
    if (!remaining) throw usage(`${flag} 缺少取值`);
    if (flag === '--agents' && !agents) agents = token().split(/[,，]/).map(value => value.trim()).filter(Boolean);
    else if (flag === '--times' && times === undefined) times = Number(token());
    else if (flag === '--verify' && verificationCommand === undefined) {
      verificationCommand = token().trim();
      if (!verificationCommand) throw usage('--verify 的命令是空的');
    } else throw usage(`无法识别或重复的选项 ${flag}`);
  }
  if (!goal?.trim()) throw new RuntimeError('WORK_ITEM_GOAL_REQUIRED', larkCompareUsage, 400);
  if (agents && times !== undefined) throw usage('--agents 和 --times 只能用一个');
  if (agents) {
    if (agents.length < 2 || agents.length > 3) throw usage('--agents 要写 2 或 3 个 Agent');
    const unknown = agents.find(id => !allowedAgents.includes(id));
    if (unknown) throw new RuntimeError('WORK_ITEM_AGENT_NOT_FOUND', `Agent「${unknown}」不存在或不可用`, 404);
  } else {
    const count = times ?? 2;
    if (!Number.isInteger(count) || count < 2 || count > 3) throw usage('--times 只能是 2 或 3');
    const agentId = preferredAgentId && allowedAgents.includes(preferredAgentId) ? preferredAgentId : allowedAgents[0];
    if (!agentId) throw new RuntimeError('WORK_ITEM_AGENT_NOT_FOUND', '当前没有可用的 Agent', 404);
    agents = Array<string>(count).fill(agentId);
  }
  return { goal: goal.trim(), agentIds: agents, ...(verificationCommand ? { verificationCommand } : {}) };
}

const verificationLabels: Record<WorkComparisonResult['verification'], string> = {
  running: '正在验证', passed: '通过', failed: '未通过', timed_out: '超时', unverified: '无法确认', unknown: '结果未知', not_configured: '没有验证命令', not_run: '没有运行'
};
const outcomeLabels = { completed: '已完成', failed: '执行失败', unknown: '结果未知', not_started: '没有开始' } as const;

export const formatComparisonDuration = (milliseconds: number | undefined) => milliseconds === undefined ? '未知'
  : milliseconds < 60_000 ? `${Math.max(1, Math.round(milliseconds / 1000))} 秒`
  : `${Math.floor(milliseconds / 60_000)} 分 ${Math.round(milliseconds % 60_000 / 1000)} 秒`;
export const formatComparisonUsage = (usage: WorkComparisonResult['usage']) => usage
  ? `输入 ${usage.inputTokens.toLocaleString('en-US')} / 输出 ${usage.outputTokens.toLocaleString('en-US')} tokens${usage.costUsd === undefined ? '，费用未知' : `，约 $${usage.costUsd.toFixed(2)}`}`
  : '未知';

type Action = (operation: string, label: string, extra?: Record<string, unknown>) => Record<string, unknown>;

/** 确认前：份数、各用哪个 Agent、起点、验证命令和用量预期。 */
export function comparisonPreviewElements(item: WorkItem, agentLabel: (agentId?: string) => string): Array<Record<string, unknown>> {
  const compare = item.compare!;
  const count = item.plan.steps.length;
  return [
    { tag: 'markdown', content: [
      `**多份对比：${count} 份独立尝试，确认后才开始**`,
      ...item.plan.steps.map((step, index) => `- 尝试 ${index + 1}：${neutralizeCardTags(agentLabel(step.agentId))}`),
      `起点：提交 \`${compare.baselineCommit.slice(0, 10)}\`。每份用独立的工作目录和会话，互相看不到过程和结果。`,
      compare.uncommittedFiles ? `源目录有 ${compare.uncommittedFiles} 个未提交的文件，**这些改动不会带入各份尝试**。需要带入请先取消，提交后重新发起。` : '发起时源目录没有未提交的改动。',
      `用量：大约是只做一次的 ${count} 倍。同一个仓库里的任务逐个执行，总耗时约为各份之和，期间这个目录里的其它任务会排队。`,
      '端口、数据库等外部资源各份共用，冲突不会被自动隔离。'
    ].join('\n') },
    { tag: 'markdown', content: compare.verificationCommand
      ? `全部结束后在每份的独立目录里逐个运行同一条验证命令（新目录里没有被 Git 忽略的依赖，需要时把安装步骤写进命令）：\n${textFence(neutralizeCardTags(compare.verificationCommand))}`
      : '没有验证命令：只能按改动大小推荐，不能确认哪份做对了。要验证请取消后用 `--verify \'命令\'` 重新发起。' }
  ];
}

/** 执行中和出结果之后：每份一段，之后是推荐、选择按钮和清理结果。 */
export function comparisonResultElements(item: WorkItem, agentLabel: (agentId?: string) => string, action: Action, webBaseUrl?: string, privateChat = false): Array<Record<string, unknown>> {
  const compare = item.compare!;
  const elements: Array<Record<string, unknown>> = [];
  const recommendation = compare.recommendation;
  item.plan.steps.forEach((definition, index) => {
    const result = compare.results[definition.id];
    if (!result) return;
    const files = result.files?.slice(0, 8).map(path => neutralizeCardTags(oneLine(path, 80))).join('、');
    const link = result.diff && webBaseUrl ? ` · [查看改动](${larkTurnDiffUrl(webBaseUrl, result.diff.sessionId, result.diff.taskId)})` : '';
    elements.push({ tag: 'markdown', content: [
      `**尝试 ${index + 1} · ${neutralizeCardTags(agentLabel(definition.agentId))}${recommendation?.stepId === definition.id ? '（推荐）' : ''}**`,
      `执行：${outcomeLabels[result.outcome]} · 验证：${verificationLabels[result.verification]}`,
      result.summary ? `改动：${result.summary.files} 个文件 +${result.summary.additions} −${result.summary.deletions}${files ? `：${files}${(result.files?.length ?? 0) > 8 ? ' 等' : ''}` : ''}${link}` : '改动：没有记录',
      `耗时：${formatComparisonDuration(result.durationMs)} · 用量：${formatComparisonUsage(result.usage)}`,
      ...result.tradeoffs ? [`取舍说明：${neutralizeCardTags(result.tradeoffs)}`] : [],
      ...result.note ? [`说明：${neutralizeCardTags(oneLine(larkFailureText(privateChat ? 'p2p' : 'group', result.note, '这一项没有核对完，原因请联系管理员在 Web 上查看。'), 300))}`] : []
    ].join('\n') });
  });
  if (recommendation) elements.push({ tag: 'markdown', content: recommendation.stepId
    ? `推荐尝试 ${item.plan.steps.findIndex(step => step.id === recommendation.stepId) + 1}：${recommendation.reason}。推荐只依据验证结果和改动大小，选哪份由你决定。`
    : recommendation.reason });
  if (item.status === 'waiting' && !compare.choice) {
    item.plan.steps.forEach((definition, index) => {
      const result = compare.results[definition.id];
      if (result?.outcome !== 'completed' || !result.commit || !result.summary?.files) return;
      elements.push(
        action('choose', `尝试 ${index + 1}：保留为分支`, { step_id: definition.id, mode: 'branch' }),
        action('choose', `尝试 ${index + 1}：应用到源目录`, { step_id: definition.id, mode: 'apply' }));
    });
    elements.push({ tag: 'markdown', content: `文字命令：\`/work choose ${item.id} 编号 branch\` 或 \`apply\`。应用前会核对源目录，和开始时不一致或有冲突就不改任何文件。` });
  }
  if (compare.cleanup) elements.push({ tag: 'markdown', content: ['**清理结果**', ...compare.cleanup.map(entry =>
    `- ${item.plan.steps.find(step => step.id === entry.stepId)?.title ?? entry.stepId}：${entry.removed ? '已删除工作目录' : `保留（${neutralizeCardTags(oneLine(larkFailureText(privateChat ? 'p2p' : 'group', entry.reason ?? '', '没能删除，请联系管理员'), 200))}）${privateChat ? `\`${neutralizeCardTags(entry.path ?? '')}\`` : ''}`}`)].join('\n') });
  if (['completed', 'cancelled', 'failed'].includes(item.status)) elements.push(
    { tag: 'markdown', content: '没选中的工作目录默认保留。点清理只删除没有任何未提交内容的目录，有改动的会保留并说明原因。' },
    action('cleanup', '清理未选中的工作目录'));
  return elements;
}
