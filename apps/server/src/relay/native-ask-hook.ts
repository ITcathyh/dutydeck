import type { Readable } from 'node:stream';
import { RelayCliError, relayAskDefaultTimeoutMs, relayAskExitCodes, relayAskGroupText, type RelayAskQuestion, type RelayClientOptions } from '@dutydeck/relay';
import { runSessionAsk, type RelayAskResult } from './cli.js';

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const deny = (reason: string) => JSON.stringify({ hookSpecificOutput: {
  hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason,
} });

/** 一次发出全部题目的上限：在这以内，一张飞书卡放得下所有题的选项和输入框（见 lark/workflow/ask-group.test.ts）；超过就逐题问。 */
export const nativeAskGroupLimits = { bytes: 5 * 1024, choices: 20 };
const fitsOneCard = (questions: RelayAskQuestion[]) => questions.length > 1
  && Buffer.byteLength(JSON.stringify(questions)) <= nativeAskGroupLimits.bytes
  && questions.reduce((total, item) => total + item.choices.length, 0) <= nativeAskGroupLimits.choices;

/** 用户没有逐题选，只回了一段话：原文放在第一题，其余指向它，由 Agent 自己对应，不替用户补选。 */
const groupReply = (questions: RelayAskQuestion[], text: string): Array<[string, string]> => questions.map((item, index) => [item.question,
  index ? '用户没有单独回答这一题，见第一题里的统一回复。'
    : `用户没有逐题选择，而是对这 ${questions.length} 个问题统一回复：\n${text}\n\n（请按原文对应到各题；没有明确回答到的题不要代替用户选择，需要时再问一次。）`]);

/** Claude invokes this command with a structured AskUserQuestion payload on stdin.
 * Other tools and sessions without relay credentials retain their native behavior.
 * A managed question must not fall back to an unanswered terminal dialog on timeout.
 */
export async function runNativeAskHook(payload: unknown, options: RelayClientOptions = {}): Promise<string> {
  const env = options.env ?? process.env;
  if (!(env.dutydeck_relay_url ?? env.DUTYDECK_RELAY_URL)?.trim()
    || !(env.dutydeck_relay_token ?? env.DUTYDECK_RELAY_TOKEN)?.trim()) return '';
  if (!object(payload) || payload.hook_event_name !== 'PreToolUse' || payload.tool_name !== 'AskUserQuestion') return '';
  const input = payload.tool_input;
  const questions = object(input) && input.questions;
  if (!Array.isArray(questions) || !questions.length || questions.length > 4) {
    return deny('无法转换提问格式。请用本会话的 dutydeck session ask 重新向用户提问，不要代替用户选择。');
  }
  const parsed: RelayAskQuestion[] = [];
  for (const question of questions) {
    if (!object(question) || typeof question.question !== 'string' || !question.question.trim()
      || question.question.length > 20_000 || !Array.isArray(question.options)
      || question.options.length < 1 || question.options.length > 50) return deny('提问或选项无效，请用 session ask 重新提问。');
    const choices: Array<{ label: string; description?: string }> = [];
    for (const option of question.options) {
      if (!object(option) || typeof option.label !== 'string' || !option.label.trim() || option.label.length > 200) {
        return deny('选项文案无效，请用 session ask 重新提问。');
      }
      const description = typeof option.description === 'string' ? option.description.trim() : '';
      if (description.length > 1_000) return deny('选项说明格式错误：不能超过 1000 字符。请缩短说明后重新提问，不要重复提交原请求或代替用户选择。');
      choices.push({ label: option.label, ...(description ? { description } : {}) });
    }
    if (new Set(choices.map(choice => choice.label.trim())).size !== choices.length
      || parsed.some(previous => previous.question === question.question)) return deny('问题或选项重复，请拆开重新提问。');
    parsed.push({ question: question.question, choices, ...(question.multiSelect === true ? { multiple: true } : {}) });
  }
  const answers: Array<[string, string]> = [];
  const unanswered = (result: RelayAskResult) => {
    if (result.status === 'deferred') {
      const reason = `确认已登记（${result.askId}），等待用户点击后另起一轮；本轮停止，不执行依赖该确认的操作，也不继续后续问题。`;
      return JSON.stringify({ continue: false, stopReason: `deferred:${result.askId} ${reason}`,
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
    }
    return result.status === 'answered' && result.answer?.trim() ? undefined : deny(result.status === 'expired'
      ? '飞书提问已过期，尚未获得用户答案。请说明需要用户补充什么，或重新发起提问；不要自行选择。'
      : '提问已取消或会话已结束，尚未获得完整答案。请停止依赖该答案的操作。');
  };
  try {
    // 几道题放得进一张卡就一次问完，时限按题数累加（不超过本 hook 的总时限）；服务端不收（升级期间的旧服务、内容过长）时没有登记任何提问，改为逐题。
    const together = fitsOneCard(parsed) ? await runSessionAsk(relayAskGroupText(parsed), {
      questions: parsed, timeout: String(parsed.length * relayAskDefaultTimeoutMs / 1000)
    }, options).catch(error => {
      if (error instanceof RelayCliError && error.exitCode === relayAskExitCodes.usage) return undefined;
      throw error;
    }) : undefined;
    if (together) {
      const stopped = unanswered(together);
      if (stopped) return stopped;
      answers.push(...together.answers?.length === parsed.length
        ? parsed.map((item, index): [string, string] => [item.question, together.answers![index]!]) : groupReply(parsed, together.answer!));
    } else for (const question of parsed) {
      const result = await runSessionAsk(question.question, {
        choices: JSON.stringify(question.choices), multiple: question.multiple, questionBody: question.question,
      }, options);
      const stopped = unanswered(result);
      if (stopped) return stopped;
      answers.push([question.question, result.answer!]);
    }
    return JSON.stringify({ hookSpecificOutput: {
      hookEventName: 'PreToolUse', permissionDecision: 'allow',
      updatedInput: { ...input as Record<string, unknown>, answers: Object.fromEntries(answers) },
    } });
  } catch {
    // Never echo transport errors: they may contain local URLs or credentials.
    return deny('飞书提问通道暂不可用，未获得用户答案。请告知用户稍后重试，不要自行选择。');
  }
}

export async function readNativeAskPayload(input: Readable): Promise<unknown> {
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of input) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > 1024 * 1024) throw new Error('Native question payload is too large');
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
