import { renderGroupMention } from '../../bots/card-mentions.js';

/** 「需要你：」开头的行，含 `**需要你：**` 和标点被挪到粗体外的 `**需要你**：`。 */
export const needsYouLine = /^\s*(?:[-*+]\s+)?(?:\*\*)?需要你(?:\*\*)?[：:]/;

/**
 * 「需要你」行里点名要谁处理的写法：@姓名(open_id)，括号全角半角都认。
 * 粗体修复会把右括号挪到 `**` 外面，因此两者之间允许夹一组星号。
 */
const namedPerson = /@([^@()（）*\n]{1,60})[(（](ou_[A-Za-z0-9_-]+)(\*\*)?[)）]/g;

/** 逐行改写代码块之外的「需要你」行。 */
const mapNeedsYouLines = (text: string, rewrite: (line: string) => string) => {
  let inFence = false;
  return text.split('\n').map(line => {
    if (/^\s*(?:```|~~~)/.test(line)) inFence = !inFence;
    return !inFence && needsYouLine.test(line) ? rewrite(line) : line;
  }).join('\n');
};

/** 结论的「需要你」行点名的人，去重后按出现顺序返回；是否真的 @ 由调用方核对群成员后决定。 */
export const needsYouOpenIds = (text: string): string[] => {
  const ids = new Set<string>();
  mapNeedsYouLines(text, line => { for (const match of line.matchAll(namedPerson)) ids.add(match[2]!); return line; });
  return [...ids];
};

/** 名单内的人渲染成真正的 @，其余只留姓名，不把 open_id 露在卡上。 */
export const renderNeedsYouMentions = (text: string, allowed: readonly string[] = []) =>
  mapNeedsYouLines(text, line => line.replace(namedPerson, (_match, name: string, id: string, strong = '') =>
    `${(allowed.includes(id) && renderGroupMention(id)) || name.trim()}${strong}`));

/** 去掉「需要你：」标签，只留要做的事；标签和内容共用一对 `**` 时，把开头的星号补回给内容。 */
export const needsYouRequest = (line: string) => {
  const label = /^(\*\*)?需要你(\*\*)?[：:](\*\*)?\s*/.exec(line);
  if (!label) return line;
  const rest = line.slice(label[0].length);
  return Boolean(label[1]) === Boolean(label[2] ?? label[3]) ? rest : `**${rest}`;
};
