import { redactTraceText } from './secret-redaction.js';

/** 不能进群的内容：本机路径、会话与任务编号、像令牌的长串、错误码、整句英文报错，以及「……失败：英文原文」。 */
const unsafe = [
  /(?<![\w.:/-])(?:~|\.{1,2})?\/[\w.@+-]+\/[\w.@+-]*/, /~\/\S/, /\b[A-Za-z]:\\/,
  /\b(?:ses|run|task|attempt|turn|lease)_[\w-]{4,}/, /[\w+/=-]{32,}/,
  /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b|\bE[A-Z]{4,}\b/,
  /(?:[A-Za-z]{2,}[\s,:;'"-]+){3,}[A-Za-z]{2,}/,
  /(?:失败|出错|错误|不到|无法|不能|没能)[^\n：:]*[:：]\s*[A-Za-z][\w.-]*\s+[A-Za-z]/u
];

/** 群里看到的原因：我们自己写好的中文说明照用；带原始报错的一律换成 fallback。私聊不走这里。 */
export const groupSafeReason = (reason: string, fallback: string) =>
  /\p{Script=Han}/u.test(reason) && redactTraceText(reason) === reason && !unsafe.some(pattern => pattern.test(reason)) ? reason : fallback;

/** 一段说明里夹着的原始报错，以及它在群里换成的说法。always：命令输出这类内容，看着像中文说明也不进群。 */
export type RawReason = { text: string; group: string; always?: boolean };
export const groupSafeText = (text: string, raw: RawReason[] = []) =>
  raw.reduce((result, item) => item.text ? result.split(item.text).join(item.always ? item.group : groupSafeReason(item.text, item.group)) : result, text);
