import { useQuery } from '@tanstack/react-query';
import type { Session } from '../api';
import { currentInstance } from '../lib/instance';
import { sessionQuery } from '../queries';
import { Badge } from '../ui/primitives';

/** 会话受到的职责边界。只在提示词里约束时要醒目，让人知道拦截并不可靠。 */
export function RoleBoundaryBadge({ session }: { session: Session }) {
  const detail = useQuery({ ...sessionQuery(currentInstance() ?? null, session.id), enabled: Boolean(session.source) });
  const boundary = detail.data?.roleBoundary;
  if (!boundary) return null;
  const scope = [...boundary.profiles.map(name => `权限档案「${name}」`), ...(boundary.categories.length ? [`需确认的操作：${boundary.categories.join('、')}`] : [])].join('；');
  return boundary.mode === 'prompt'
    ? <span title={`${scope}。当前 Agent 做不到执行前拦截，这些限制只写在提示词里，可能被绕过。`}><Badge tone="warning">仅提示词约束</Badge></span>
    : <span title={scope}><Badge>受职责边界约束</Badge></span>;
}
