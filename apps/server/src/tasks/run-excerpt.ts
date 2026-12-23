import { excerptText, meaningfulLine, redactCredentialText, type RunSummaryRecord } from '@dutydeck/shared';
import { redactTraceText } from '../platform/secret-redaction.js';

type PendingAsk = { sessionId: string; question: string; createdAt: string };

/** 把存储层的原始行换成可返回的摘录；先按服务端已知凭据脱敏，再去标记和截断。 */
export function publicRunSummaries(records: RunSummaryRecord[], asks: PendingAsk[] = []) {
  const oldest = new Map<string, PendingAsk>();
  for (const ask of asks) {
    const current = oldest.get(ask.sessionId);
    if (!current || ask.createdAt < current.createdAt) oldest.set(ask.sessionId, ask);
  }
  const excerpt = (line: string | undefined) => line ? excerptText(redactTraceText(line)) || undefined : undefined;
  return records.map(({ answerLine, questionLine, ...summary }) => {
    const ask = oldest.get(summary.sessionId);
    // 提问可能是多行私钥之类，整段脱敏后再取行。
    const question = excerpt(ask ? meaningfulLine(redactCredentialText(ask.question)) : questionLine);
    const answer = excerpt(answerLine);
    return { ...summary, ...(answer ? { answerExcerpt: answer } : {}), ...(question ? { questionExcerpt: question } : {}) };
  });
}
