import { clipExcerpt, plainExcerptValue, redactedExcerptLine, type RunSummaryRecord } from '@dutydeck/shared';
import { knownSecretValues, redactTraceText } from '../platform/secret-redaction.js';

type PendingAsk = { sessionId: string; question: string; createdAt: string };

/** 正文行已经去过标记，凭据原值若含有像标记的字符，要按处理后的样子再找一次。 */
function redactKnown(line: string): string {
  let text = redactTraceText(line);
  for (const secret of knownSecretValues()) {
    const plain = plainExcerptValue(secret);
    if (plain !== secret && plain) text = text.split(plain).join('[REDACTED]');
  }
  return text;
}

/** 把存储层挑出的正文行换成可返回的摘录；先按服务端已知凭据脱敏，再截断。 */
export function publicRunSummaries(records: RunSummaryRecord[], asks: PendingAsk[] = []) {
  const oldest = new Map<string, PendingAsk>();
  for (const ask of asks) {
    const current = oldest.get(ask.sessionId);
    if (!current || ask.createdAt < current.createdAt) oldest.set(ask.sessionId, ask);
  }
  const excerpt = (line: string | undefined) => line ? clipExcerpt(redactKnown(line)) || undefined : undefined;
  return records.map(({ answerLine, questionLine, ...summary }) => {
    const ask = oldest.get(summary.sessionId);
    // 内存里的提问是原文：先按原值抹掉已知凭据（去标记可能改变它的样子），再走和落库提问一样的处理。
    const question = excerpt(ask ? redactedExcerptLine(knownSecretValues().reduce((text, secret) => text.split(secret).join('[REDACTED]'), ask.question)) : questionLine);
    const answer = excerpt(answerLine);
    return { ...summary, ...(answer ? { answerExcerpt: answer } : {}), ...(question ? { questionExcerpt: question } : {}) };
  });
}
