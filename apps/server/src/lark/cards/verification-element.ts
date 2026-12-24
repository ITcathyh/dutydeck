import { larkFailureText } from './group-failure.js';
import type { VerificationStatus, VerificationResponse } from '@dutydeck/shared';
import { type LarkAutoVerificationNote, maxLarkVerificationRepairRounds } from '../coordinator/auto-verification.js';
import type { LarkCardElement } from './renderer-errors.js';
import { truncateTrace } from './trace-redact.js';

/** 结果卡上验证状态行的 element_id。结果重发与卡片 PATCH 都靠它定位并整行替换。 */
export const LARK_VERIFICATION_ELEMENT_ID = 'verification_status';

/** 记录自身的结论用词。这里刻意不叫「通过/未通过」：过期的记录同样会用到它们。 */
const verificationOutcomeLabels: Record<VerificationStatus, string> = {
  running: '执行中', passed: '通过', failed: '失败', timed_out: '超时', interrupted: '中断', unverified: '结论未确认'
};

const verificationStaleReasons: Record<NonNullable<VerificationResponse['staleReason']>, string> = {
  code_changed: '验证之后代码已变化',
  changed_during_run: '验证期间代码发生变化',
  current_fingerprint_unavailable: '无法确认当前代码版本',
  record_fingerprint_missing: '记录缺少代码指纹'
};

const verificationTime = (value: string | undefined): string => {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? `${new Date(parsed).toISOString().replace('T', ' ').slice(0, 16)} UTC` : '时间未记录';
};

/** 自动验证进展接在结论后面的说明；执行中由状态标签自己说明。 */
const autoVerificationNotes: Record<LarkAutoVerificationNote['phase'], (note: LarkAutoVerificationNote) => string> = {
  running: () => '',
  interrupted: () => '',
  skipped: () => '本轮改了代码，但当前工作目录还有任务未结束，或上轮执行结果需要核对，自动验证已跳过。',
  repairing: note => `已把失败输出发回 Agent 返修（第 ${note.round}/${maxLarkVerificationRepairRounds} 轮），修好后会重新验证。`,
  exhausted: () => `已自动返修 ${maxLarkVerificationRepairRounds} 轮仍未通过，需要人工处理。`,
  infrastructure: () => '这是验证工具本身的问题，没有发回 Agent 返修。'
};

/**
 * 结果卡的验证状态行。
 *
 * 这条信息在飞书侧此前一个字都没有，而「说做完了其实没做完」正是最常见的失望来源：
 * 验证命令在目标目录真实执行并留下退出码、有限输出、时间与代码指纹，Agent 自述
 * 测试通过不会产生任何验证记录，两者必须在卡上分得开。标题栏的「运行完成」只说这一轮
 * 跑完了，验证状态单独写在这一行：验证通过 / 验证未通过 / 未验证 / 验证已过期。
 *
 * 三条硬规则：
 * 1. 没配验证命令 → 调用方只在本轮改了代码时渲染，明说未验证，不给运行按钮，不暗示不存在的能力；
 *    带了候选命令时只提议保存，同卡渲染「使用这个验证命令」按钮；
 * 2. 记录 stale（代码已变／验证期间变／指纹缺失）→ 必须显示为已过期，绝不能显示成通过；
 * 3. 通过要给出足以自行核对的信息：退出码、代码指纹前若干位、验证时间。
 */
export function renderLarkVerificationElement(input: {
  command?: string;
  latest?: VerificationResponse;
  /** 这张卡上是否同时渲染了「运行验证」按钮；false 时不写「可点按钮」的指引。 */
  canRun?: boolean;
  /** 没配验证命令时按基准推断出的候选命令；这张卡上同时渲染「使用这个验证命令」按钮。 */
  suggestion?: string;
  /** 本轮结束后自动验证的进展；coordinator 只在它对应的正是 latest 这条记录时传入。 */
  auto?: LarkAutoVerificationNote;
  chatType?: string;
}): LarkCardElement | undefined {
  const command = input.command?.trim();
  const suggestion = input.suggestion?.trim();
  let content: string;
  // 群里只放写好的中文说明，原始报错留给私聊和 Web。
  const failure = (error: string | undefined, lead: string) => {
    const text = error && larkFailureText(input.chatType, error, '');
    return text ? lead + truncateTrace(text, 200) : '';
  };
  if (!command) {
    if (!suggestion) content = "<text_tag color='grey'>未验证</text_tag>　本轮改了代码，但机器人未配置验证命令，改动没有自动检查过。";
    else content = `<text_tag color='grey'>未验证</text_tag>　这个机器人还没有配置验证命令。按基准分支上的项目文件推断可以用 \`${truncateTrace(suggestion, 120)}\`，点「使用这个验证命令」保存后，改了代码会自动验证。`;
  } else {
    // 命令与 error 都会被原样印在群里，一律走 truncateTrace（内含 redactTraceValue 脱敏）。
    const label = `\`${truncateTrace(command, 120)}\``;
    const run = input.canRun ? '可点「运行验证」执行。' : '';
    const record = input.latest;
    const auto = input.auto;
    const autoNote = auto ? autoVerificationNotes[auto.phase](auto) : '';
    if (auto?.phase === 'running' || record?.status === 'running') {
      content = `<text_tag color='blue'>验证执行中</text_tag>　${auto?.phase === 'running' ? '本轮改了代码，' : ''}正在执行 ${label}，结论以完成后的记录为准。`;
    } else if (auto?.phase === 'interrupted') {
      content = `<text_tag color='orange'>验证被中断</text_tag>　${label} 还没执行完就被服务重启或会话停止打断，这次没有结论。${run}`;
    } else if (!record && auto?.phase === 'infrastructure') {
      content = `<text_tag color='red'>验证未通过</text_tag>　${label} 没能执行${failure(auto.error, '：')}。${autoNote}${run}`;
    } else if (!record) {
      content = `<text_tag color='grey'>未验证</text_tag>　平台没有执行过 ${label}；Agent 自述测试通过不产生验证记录。${autoNote}${run}`;
    } else {
      const outcome = verificationOutcomeLabels[record.status] ?? '结论未知';
      const exit = record.exitCode === undefined ? '无退出码' : `退出码 ${record.exitCode}`;
      const time = verificationTime(record.completedAt ?? record.startedAt);
      if (record.stale) {
        const reason = record.staleReason ? verificationStaleReasons[record.staleReason] : '无法确认当前代码版本';
        content = `<text_tag color='orange'>验证已过期</text_tag>　${label} 上次${outcome}（${exit}，${time}），但${reason}，不能用来判断当前代码。${autoNote}${run}`;
      } else if (record.status === 'passed') {
        const fingerprint = record.afterFingerprint ? `代码指纹 ${record.afterFingerprint.slice(0, 12)}` : '代码指纹缺失';
        content = `<text_tag color='green'>验证通过</text_tag>　${label} ${exit}　${fingerprint}　${time}`;
      } else {
        content = `<text_tag color='red'>验证未通过</text_tag>　${label} ${outcome}　${exit}　${time}${failure(record.error, '　')}${autoNote ? `　${autoNote}` : ''}${run ? `　${run}` : ''}`;
      }
    }
  }
  return {
    tag: 'markdown', element_id: LARK_VERIFICATION_ELEMENT_ID, content: `**平台验证**　${content}`,
    text_size: 'notation', margin: '4px 0px 0px 0px',
    icon: { tag: 'standard_icon', token: 'info_outlined', color: 'grey' }
  };
}
