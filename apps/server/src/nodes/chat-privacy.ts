import { posix } from 'node:path';
import type { NodeChatTask } from './chat-tasks.js';
import type { NodeWait } from './remote-session.js';

type Scoped = Pick<NodeChatTask, 'place' | 'cwd' | 'directories'>;
const last = (path: string) => path.split('/').filter(Boolean).at(-1) ?? path;
const known = (task: Scoped) => [...new Set([...task.cwd ? [task.cwd] : [], ...task.directories ?? []])].map(path => posix.normalize(path).replace(/\/$/, '')).filter(path => path.length > 1).sort((left, right) => right.length - left.length);
const isPrivate = (task: Scoped) => task.place.chatType === 'p2p';

/** 目录在卡片上的写法：私聊给完整路径，群里只给最后一级。 */
export const shownDirectory = (path: string, task: Scoped) => isPrivate(task) ? path : last(path);

/** 群里显示那台机器返回的文字时，把已知目录的完整路径换成最后一级。命令和正文里的其他内容保持原样。 */
export function shownText(text: string, task: Scoped): string {
  if (isPrivate(task)) return text;
  return known(task).reduce((shown, path) => shown.split(path).join(`…/${last(path)}`), text);
}

/** 审批里的目录和文件：群里写成相对已知目录的路径；在已知目录之外的不展示完整路径，也就不能在群里批准。 */
export function permissionScope(wait: Extract<NodeWait, { kind: 'permission' }>, task: Scoped) {
  let outside = false;
  const shown = (path: string | undefined) => {
    if (!path || isPrivate(task) || !path.startsWith('/')) return path;
    const normal = posix.normalize(path), base = known(task).find(item => normal === item || normal.startsWith(`${item}/`));
    if (base) return `…/${last(base)}${normal.slice(base.length)}`;
    outside = true;
    return `…/${last(path)}`;
  };
  const cwd = shown(wait.operation?.cwd), resource = shown(wait.operation?.resource);
  return { cwd, resource, outside, approvable: wait.approvable && !outside };
}
