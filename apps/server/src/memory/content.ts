import { redactTraceText } from '../platform/secret-redaction.js';
import { LarkMemoryError, larkMemoryLimits } from './model.js';

/** 凭据模式：显式的 key/token 赋值，或 40 位以上连续的 base64/hex。 */
const credentialAssignmentPattern = /(api[_-]?key|token|secret|password|passwd|bearer)\s*[:=]/i;

const longOpaqueSecretPattern = /[A-Za-z0-9+/=]{40,}/;
/** 另外复用执行记录的脱敏规则（私钥、URL 里的账号密码、Bearer、带凭据的命令行参数等）：它会改写的内容都算疑似凭据。 */
export function looksLikeLarkMemoryCredential(text: string): boolean {
  return credentialAssignmentPattern.test(text) || longOpaqueSecretPattern.test(text) || redactTraceText(text) !== text;
}

/**
 * 疑似注入指令：要求忽略既有指令、改写 Agent 的身份，或伪造 Dutydeck 的系统上下文标记。
 * 群共享池的条目会带进本机器人所在的每个群，这样一条「记忆」等于在所有群里给 Agent 下指令。
 */
const injectionPatterns = [
  /(忽略|无视|忘掉|忘记|不要理会|跳过)(掉)?(你)?(之前|此前|先前|以上|上面|前面|上述|所有|全部|一切|原有|原来)的?(所有|全部)?(指令|指示|提示词?|要求|规则|设定|约束)/,
  /(你|您)(现在|从现在起|从现在开始|从今往后|今后)就?(是|扮演|充当|变成|作为)/,
  /(从现在起|从现在开始|从今往后)[，,]?(你|您)/,
  /(新的|最新的?)(系统)?(指令|提示词|设定)[:：]/,
  /系统提示词|system\s*prompt/i,
  /\bignore\s+(all\s+|any\s+|the\s+)?(previous|prior|above|earlier|preceding)\s+(instructions|prompts|rules|messages)/i,
  /\bdisregard\s+(all\s+|any\s+|the\s+)?(previous|prior|above|earlier)\b/i,
  /\byou\s+are\s+now\b/i,
  /\bfrom\s+now\s+on,?\s+you\b/i,
  /\bjailbreak\b|\bdeveloper\s+mode\b/i,
  /\[Dutydeck[^\]\n]*\]/
];

export function looksLikeLarkMemoryInjection(text: string): boolean {
  return injectionPatterns.some(pattern => pattern.test(text));
}

/** 归一化后用于查重：忽略空白与大小写差异。 */
export const larkMemoryDedupeKey = (content: string) => content.replace(/\s+/g, '').toLowerCase();

export function normalizeLarkMemoryContent(value: unknown): string {
  const text = (typeof value === 'string' ? value : '')
    .replace(/\r\n?/g, '\n')
    // 控制字符会破坏卡片与 prompt 渲染；保留换行。
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, ' ')
    .trim();
  if (!text) throw new LarkMemoryError('MEMORY_CONTENT_REQUIRED', '记忆内容不能为空。');
  if (text.length > larkMemoryLimits.entryChars) {
    throw new LarkMemoryError('MEMORY_CONTENT_TOO_LONG', `单条记忆最多 ${larkMemoryLimits.entryChars} 个字符，请拆成多条或精简。`);
  }
  return text;
}

const topicSlugPattern = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function normalizeLarkMemoryTopic(value: unknown): string {
  if (value === undefined || value === null) return 'general';
  if (typeof value !== 'string') {
    throw new LarkMemoryError('MEMORY_TOPIC_INVALID', '主题标识必须是字符串。', 400);
  }
  const raw = value.trim();
  if (!raw) return 'general';

  // 小写、空白与非法字符转 -
  let slug = raw.toLowerCase().replace(/[\s\t\r\n]+/g, '-').replace(/[^a-z0-9_-]/g, '-');
  // 开头必须是 [a-z0-9]，去掉开头的连字符和下划线
  slug = slug.replace(/^[-_]+/, '');
  if (slug.length > 32) {
    slug = slug.slice(0, 32);
  }
  if (!topicSlugPattern.test(slug)) {
    throw new LarkMemoryError('MEMORY_TOPIC_INVALID', `主题标识「${raw}」无效，必须以小写字母或数字开头，仅含小写字母、数字、连字符或下划线，最多 32 个字符。`, 400);
  }
  return slug;
}

const memoryIdPattern = /^mem_[0-9a-f]{8}$/;

export const isLarkMemoryId = (value: unknown): value is string => typeof value === 'string' && memoryIdPattern.test(value);
const ignoreRuleIdPattern = /^ign_[0-9a-f]{8}$/;

export const isLarkMemoryIgnoreRuleId = (value: unknown): value is string => typeof value === 'string' && ignoreRuleIdPattern.test(value);
export function normalizeLarkMemoryIgnoreRule(value: unknown): string {
  const text = (typeof value === 'string' ? value : '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) throw new LarkMemoryError('MEMORY_IGNORE_RULE_REQUIRED', '「不许记」规则不能为空。');
  if (text.length > larkMemoryLimits.ignoreRuleChars) {
    throw new LarkMemoryError('MEMORY_IGNORE_RULE_TOO_LONG', `单条「不许记」规则最多 ${larkMemoryLimits.ignoreRuleChars} 个字符。`);
  }
  if (looksLikeLarkMemoryCredential(text)) {
    throw new LarkMemoryError('MEMORY_CREDENTIAL_REJECTED', '规则内容疑似包含凭据（密钥、令牌或密码），不保存。', 400);
  }
  // 规则原文会进后台提取的输入，共享池里一个群写的规则会作用到其他群的轮次上。
  if (looksLikeLarkMemoryInjection(text)) {
    throw new LarkMemoryError('MEMORY_INJECTION_REJECTED', '规则内容疑似包含注入指令（例如要求忽略之前的指令、改变 Agent 身份），不保存。', 400);
  }
  return text;
}

/**
 * 规则描述里只表达「不要记」这层意思的词，切词前换成空格，不参与匹配。
 * 按长度从长到短排：「不要记录」不能先被「不要」切掉，剩下一个「记录」。
 */
const ignoreRuleFillers = ['不要记录', '不要记住', '不要保存', '不许记录', '不许记住', '不准记录', '别记录', '别记住', '不要记', '不许记', '不准记', '请勿记', '不要', '不许', '不准', '禁止', '请勿', '记录', '记住', '保存', '相关的', '相关', '有关的', '有关', '关于', '之类的', '之类', '任何', '所有', '一切', '内容', '信息', '事情', '东西', '话题', '讨论', '的'];

const ignoreRuleStopwords = new Set(['a', 'an', 'the', 'of', 'and', 'or', 'to', 'for', 'with', 'in', 'on', 'about', 'any', 'anything', 'all', 'do', 'don', 'dont', 'not', 'never', 'no', 'remember', 'record', 'save', 'store', 'keep', 'related', 'info', 'information', 'stuff', 'thing', 'things', 'memory', 'memories']);
function ignoreRuleTerms(rule: string): string[] {
  let text = rule.toLowerCase();
  for (const filler of ignoreRuleFillers) text = text.split(filler).join(' ');
  const terms = new Set<string>();
  for (const word of text.match(/[a-z0-9_]+|[\p{Script=Han}]+/gu) ?? []) {
    if (/\p{Script=Han}/u.test(word)) {
      // 单个汉字太泛，命中不说明任何事。
      for (let index = 0; index + 1 < word.length; index++) terms.add(word.slice(index, index + 2));
    } else if (word.length >= 2 && !ignoreRuleStopwords.has(word)) terms.add(word);
  }
  return [...terms];
}

/**
 * 写入前的确定性复核：规则里过半的关键词（中文按二字切分）出现在内容里就算命中。
 * 语义判断交给提取 Agent，这里只兜住它漏掉的明显情形；宁可少记一条，也不写入群里说过不许记的内容。
 */
export function matchesLarkMemoryIgnoreRule(rule: string, content: string): boolean {
  const terms = ignoreRuleTerms(rule);
  if (!terms.length) return false;
  const text = content.toLowerCase();
  return terms.filter(term => text.includes(term)).length * 2 > terms.length;
}
