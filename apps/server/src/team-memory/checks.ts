// 模型输出的确定性检查。模型只负责提议，进不进库由这里和仓储决定。
import { errorMessage, RuntimeError, teamMemoryKinds, type TeamMemoryKind, type TeamMemoryOperation } from '@dutydeck/shared';
import { looksLikeLarkMemoryCredential, looksLikeLarkMemoryInjection } from '../memory/content.js';

export const contentLimit = 300;
const untilTextLimit = 80;

const invalid = (message: string) => new RuntimeError('TEAM_MEMORY_OUTPUT_INVALID', message, 422);
const isJson = (text: string) => { try { JSON.parse(text); return true; } catch { return false; } };
/** 整段就是一个 JSON 时直接用（正文里可能带代码块标记）；否则取最后一个 json 代码块，再不行取大括号之间的。 */
function parseObject(text: string): Record<string, unknown> {
  const whole = text.trim(), fenced = isJson(whole) ? whole : [...text.matchAll(/```(?:json)?\s*\n?([\s\S]*?)```/gi)].at(-1)?.[1];
  const raw = fenced ?? text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  try {
    const value = JSON.parse(raw) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch (error) { throw invalid(`整理用的 Agent 没有返回合法的 JSON：${errorMessage(error).slice(0, 120)}`); }
  throw invalid('整理用的 Agent 返回的 JSON 顶层不是对象。');
}

const questionEnd = /(?:[?？]|吗|么|呢)[\s~～。.!！]*$/u;
const questionWords = /^(?:请问|问下|问一下|是不是|有没有|能不能|可不可以|为什么|为啥|怎么|咋|谁|哪|什么|多少|多久)/u;
/** 「谁都可以」「什么格式都能」说的是全部，不是在问。 */
const universal = /^(?:谁|哪|什么|多少|多久)[^，,\s]{0,3}[都也]/u;
/** 整条都是在问：每一句都以疑问结尾或以疑问词开头。 */
export function isQuestion(text: string): boolean {
  const sentences = text.replace(/@\S+/gu, ' ').split(/(?<=[。！!？?\n；;])/u).map(sentence => sentence.trim()).filter(sentence => /[\p{L}\p{N}]/u.test(sentence));
  return sentences.length > 0 && sentences.every(sentence => questionEnd.test(sentence) || questionWords.test(sentence) && !universal.test(sentence));
}
/** 谁负责什么从服务树、值班表查，不从聊天里记。 */
const ownership = /(?:负责人|对接人|接口人|值班人|\bowner\b)\s*(?:是|为|改为|改成|换成|[:：])/iu;

export function validDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
}

export interface CheckContext { today: string; /** 本批消息编号到原文。 */ messages: ReadonlyMap<string, string>; /** 这次交给模型的已有条目。 */ targets: ReadonlyMap<number, TeamMemoryKind> }
export interface CheckedOperations { accepted: TeamMemoryOperation[]; /** 只记原因，不记内容：被拒的可能正是凭据。 */ rejected: string[] }

/** 顶层格式不对抛错，由调用方重试；单条不合格只丢这一条。 */
export function parseOperations(text: string, context: CheckContext): CheckedOperations {
  const { items } = parseObject(text);
  if (!Array.isArray(items)) throw invalid('整理用的 Agent 返回的 JSON 缺少 items。');
  const result: CheckedOperations = { accepted: [], rejected: [] };
  for (const item of items) {
    const checked = checkOperation(item, context);
    if (typeof checked === 'string') result.rejected.push(checked); else result.accepted.push(checked);
  }
  return result;
}

function checkOperation(value: unknown, { today, messages, targets }: CheckContext): TeamMemoryOperation | string {
  if (!value || typeof value !== 'object') return '格式不对';
  const { op, target, kind, content, until, untilText, sources } = value as Record<string, unknown>;
  if (typeof op !== 'string' || !['new', 'same', 'replace', 'conflict', 'end'].includes(op)) return 'op 不对';
  if (!Array.isArray(sources) || !sources.length || sources.some(id => typeof id !== 'string' || !messages.has(id))) return '来源编号不在本批里';
  const ids = [...new Set(sources as string[])];
  if (ids.every(id => isQuestion(messages.get(id)!))) return '来源全是提问';
  const needsTarget = op !== 'new';
  if (needsTarget && (typeof target !== 'number' || !targets.has(target))) return '引用的已有条目不在给出的范围里';
  const base = { op: op as TeamMemoryOperation['op'], ...(needsTarget ? { target: target as number } : {}), sources: ids };
  if (op === 'end' && targets.get(target as number) !== 'change') return '只有临时变化能由群里的话结束';
  if (op === 'same' || op === 'end') return base;

  if (typeof kind !== 'string' || !(teamMemoryKinds as readonly string[]).includes(kind)) return '类型不对';
  const body = typeof content === 'string' ? content.replace(/\s+/gu, ' ').trim() : '';
  if (!body || body.length > contentLimit) return body ? '正文太长' : '没有正文';
  const condition = typeof untilText === 'string' ? untilText.replace(/\s+/gu, ' ').trim().slice(0, untilTextLimit) : '';
  if ([body, condition].some(looksLikeLarkMemoryCredential)) return '疑似凭据';
  if ([body, condition].some(looksLikeLarkMemoryInjection)) return '疑似注入指令';
  if (ownership.test(body)) return '负责人不从聊天里记';
  // 只有变化有期限；事实和约定带了日期也不按它结束。
  if (kind !== 'change') return { ...base, kind: kind as TeamMemoryKind, content: body };
  if (until !== undefined && !validDate(until)) return '截止日期不对';
  if (!until && !condition) return '变化没有截止日期或截止条件';
  if (until && until < today) return '变化已经过期';
  return { ...base, kind, content: body, ...(until ? { until } : {}), ...(condition ? { untilText: condition } : {}) };
}

/** 复核没有明确说保留的都不要；同一条给了两种结论也不要。 */
export function parseVerdicts(text: string, count: number): boolean[] {
  const { verdicts } = parseObject(text);
  if (!Array.isArray(verdicts)) throw invalid('复核用的 Agent 返回的 JSON 缺少 verdicts。');
  return Array.from({ length: count }, (_, index) => {
    const found = verdicts.filter(item => item && typeof item === 'object' && item.index === index);
    return found.length > 0 && found.every(item => item.keep === true);
  });
}
