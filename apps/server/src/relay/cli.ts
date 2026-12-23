import { randomUUID } from 'node:crypto';
import { RelayCliError, RelayHttpClient, relayDiffSummary, relayMessageMaxLength, relayAskDefaultTimeoutMs, relayAskExitCodes, type RelayAskQuestion, type RelayClientOptions } from '@dutydeck/relay';

import { readScopedTextFile } from '../workspace/artifact-snapshots.js';
import { redactCredentialText, taskReportInputSchema } from '@dutydeck/shared';

export async function runSessionReport(input: { status: string; question?: string; summary?: string }, options: RelayClientOptions = {}) {
  const parsed = taskReportInputSchema.safeParse(input);
  if (!parsed.success) throw new RelayCliError(parsed.error.issues.map(issue => issue.message).join('；'), relayAskExitCodes.usage, 'TASK_REPORT_INVALID');
  return new RelayHttpClient(options).post('/sessions/self/report', parsed.data);
}

export interface RelaySessionCliOptions {
  timeout?: string;
  requestId?: string;
  json?: boolean;
  choices?: string;
  diffFile?: string;
  supersedes?: string;
  questionBody?: string;
  multiple?: boolean;
  /** 一次问多题（Claude 原生提问）；与 choices 互斥。 */
  questions?: RelayAskQuestion[];
}

/** 会话 id 由服务端从 token 反解；CLI 只需把 token 带上，路径里的 id 用占位符。 */
const sessionPath = (suffix: string) => `/sessions/self/${suffix}`;

/** ask 到期后服务端才回 expired；客户端多等这么久，免得和服务端同时到点被当成不可用。 */
const askResponseMarginMs = 30_000;

/**
 * `dutydeck session send` —— 非阻塞推送。
 * 成功后 stdout 打印一行 JSON（与其它 dutydeck 子命令一致）。
 */
export async function runSessionSend(text: string, options: RelayClientOptions = {}) {
  const client = new RelayHttpClient(options);
  return client.post(sessionPath('send'), { text });
}

export interface RelayAskResult {
  status: string;
  requestId?: string;
  continuation?: string;
  answer?: string;
  answers?: string[];
  askId?: string;
  reason?: string;
}

/**
 * `dutydeck session ask` —— 阻塞提问。
 *
 * 返回值交给 cli.ts 决定 stdout / 退出码：答案走 stdout 裸文本（便于
 * `answer=$(dutydeck session ask "...")`），提示信息走 stderr。
 */
export async function runSessionAsk(
  question: string,
  cliOptions: RelaySessionCliOptions = {},
  options: RelayClientOptions = {}
): Promise<RelayAskResult> {
  let choices: unknown;
  if (cliOptions.choices !== undefined) {
    try { choices = JSON.parse(cliOptions.choices); }
    catch { throw new RelayCliError('--choices 必须是有效的 JSON 选项数组。', relayAskExitCodes.usage, 'RELAY_INVALID_CHOICES'); }
  }
  if (cliOptions.multiple && cliOptions.choices === undefined) {
    throw new RelayCliError('--multiple 必须与 --choices 一起使用。', relayAskExitCodes.usage, 'RELAY_INVALID_CHOICES');
  }
  if (cliOptions.supersedes !== undefined && cliOptions.diffFile === undefined)
    throw new RelayCliError('--supersedes 需要 --diff-file。', relayAskExitCodes.usage, 'RELAY_INVALID_DIFF');
  let diff: string | undefined;
  if (cliOptions.diffFile !== undefined) {
    if (!Array.isArray(choices) || !choices.length) throw new RelayCliError('--diff-file 必须与 --choices 一起使用。', relayAskExitCodes.usage, 'RELAY_INVALID_CHOICES');
    try {
      diff = await readScopedTextFile(cliOptions.diffFile, relayMessageMaxLength * 4);
      relayDiffSummary(diff);
      if (redactCredentialText(diff) !== diff) throw new Error();
    } catch {
      throw new RelayCliError('--diff-file 需要当前目录下可分享的普通 UTF-8 统一差异文件，限 32000 字符，不支持链接、二进制或凭据。', relayAskExitCodes.usage, 'RELAY_INVALID_DIFF');
    }
  }
  let timeoutMs: number | undefined;
  if (cliOptions.timeout !== undefined) {
    const seconds = Number(cliOptions.timeout);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw new RelayCliError('--timeout 必须是正整数秒。', relayAskExitCodes.usage, 'RELAY_INVALID_TIMEOUT');
    }
    timeoutMs = Math.round(seconds * 1000);
  }
  const requestId = cliOptions.requestId ?? randomUUID();
  const client = new RelayHttpClient(options);
  const payload = await client.post(sessionPath('ask'), {
    requestId,
    question,
    ...(cliOptions.supersedes === undefined ? {} : { supersedes: cliOptions.supersedes }),
    ...(diff === undefined ? {} : { diff }),
    ...(cliOptions.questionBody === undefined ? {} : { questionBody: cliOptions.questionBody }),
    // RelayAskBroker owns choice shape, length, and duplicate-value validation.
    ...(cliOptions.choices === undefined ? {} : { choices }),
    ...(cliOptions.multiple ? { multiple: true } : {}),
    ...(cliOptions.questions ? { questions: cliOptions.questions } : {}),
    ...(timeoutMs === undefined ? {} : { timeoutMs })
  }, (timeoutMs ?? relayAskDefaultTimeoutMs) + askResponseMarginMs);
  return { ...payload, requestId } as unknown as RelayAskResult;
}

/** Queries never dispatch or publish another question. */
export async function runSessionAskResult(requestId: string, options: RelayClientOptions = {}) {
  return new RelayHttpClient(options).post(sessionPath('ask-result'), { requestId });
}
export async function runSessionAskWait(requestId: string, options: RelayClientOptions = {}): Promise<RelayAskResult> {
  const client = new RelayHttpClient(options);
  const record = await client.post(sessionPath('ask-result'), { requestId });
  const remaining = Math.max(0, Date.parse(String(record.expiresAt)) - Date.now());
  const result = await client.post(sessionPath('ask-wait'), { requestId }, remaining + askResponseMarginMs);
  return { ...result, requestId } as unknown as RelayAskResult;
}

/** 把 ask 结果映射成退出码 + 要打印的内容 */
export function askOutput(result: RelayAskResult, json = false) {
  if (json) {
    return { stdout: `${JSON.stringify(result)}\n`, stderr: '', exitCode: exitCodeFor(result) };
  }
  if (result.status === 'answered') {
    return { stdout: `${result.answer ?? ''}\n`, stderr: '', exitCode: relayAskExitCodes.answered };
  }
  if (result.status === 'deferred') {
    return { stdout: '', stderr: `${result.reason ?? '确认已登记，等待用户点击；本轮结束'}\n`, exitCode: relayAskExitCodes.unavailable };
  }
  if (result.status === 'expired') {
    return { stdout: '', stderr: '提问超时，用户未在期限内回答。\n', exitCode: relayAskExitCodes.timeout };
  }
  return {
    stdout: '',
    stderr: `${result.reason ?? '提问已取消'}。\n`,
    exitCode: relayAskExitCodes.unavailable
  };
}

function exitCodeFor(result: RelayAskResult) {
  if (result.status === 'answered') return relayAskExitCodes.answered;
  if (result.status === 'expired') return relayAskExitCodes.timeout;
  return relayAskExitCodes.unavailable;
}

/** Called only after the CLI has flushed deferred output. Stay inside the tool
 * until the host ends its original turn; returning would resume a shell chain. */
export async function acknowledgeDeferredAsk(askId: string, options: RelayClientOptions = {}, waitForInterrupt = true) {
  const client = new RelayHttpClient(options);
  try { await client.post(sessionPath('deferred-ack'), { askId }); }
  catch { /* The host's bounded fallback still ends this turn; never resume it. */ }
  if (waitForInterrupt) await new Promise<void>(() => { setInterval(() => {}, 60_000); });
}
