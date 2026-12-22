import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import type { NativeSessionSummary } from '@dutydeck/shared';
import { api, isApiConflict, type Session } from '../api';
import { queryKeys } from '../queries';
import { formatLocalDateTime } from '../lib/format-time';
import { errorMessage } from '../lib/errors';
import { Banner, Button, Dialog, EmptyState, Field, IconButton, Select, Spinner } from '../ui/primitives';

const PAGE_SIZE = 30;
const MAX_LISTED = 200;

function statusText(item: NativeSessionSummary) {
  if (item.importedSessionId) return '已导入';
  if (!item.directoryExists) return '工作目录已不存在，恢复该目录后才能导入';
  if (item.terminal === 'running') return '原终端仍在使用，请先在那里退出，再刷新列表';
  return item.terminal === 'exited' ? '原终端已退出' : '无法确认原终端是否已退出';
}

export function ImportSessionModal({ onClose, onOpenSession }: { onClose(): void; onOpenSession(id: string): void }) {
  const qc = useQueryClient();
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [agentChoice, setAgentChoice] = useState<Record<string, string>>({});
  // 判断不了原终端是否退出的那一条，等用户勾选确认。
  const [confirming, setConfirming] = useState<string>();
  const [confirmed, setConfirmed] = useState(false);
  const list = useQuery({ queryKey: queryKeys.nativeSessions(limit), queryFn: () => api.nativeSessions(limit), retry: false, staleTime: 0, gcTime: 0, placeholderData: previous => previous });
  const run = useMutation({
    mutationFn: (item: NativeSessionSummary) => api.importNativeSession({ nativeSessionId: item.nativeSessionId, agentId: agentChoice[item.nativeSessionId] ?? item.agents[0]?.id,
      ...(confirming === item.nativeSessionId && confirmed ? { confirmExited: true } : {}) }),
    onSuccess: ({ session }) => {
      qc.setQueryData<Session[]>(queryKeys.sessions(), current => current && !current.some(item => item.id === session.id) ? [session, ...current] : current);
      void qc.invalidateQueries({ queryKey: queryKeys.sessions() });
      onOpenSession(session.id);
    },
    onError: (error, item) => {
      if (isApiConflict(error, ['NATIVE_SESSION_UNVERIFIED'])) askConfirmation(item);
      else void list.refetch();
    }
  });
  function askConfirmation(item: NativeSessionSummary) { setConfirming(item.nativeSessionId); setConfirmed(false); }
  function start(item: NativeSessionSummary) {
    if (item.terminal === 'unknown' && confirming !== item.nativeSessionId) { run.reset(); askConfirmation(item); return; }
    run.mutate(item);
  }

  return <Dialog open onClose={onClose} label="导入本机终端会话" size="md" closeOnEscape={!run.isPending} closeOnScrim={!run.isPending}>
    <Dialog.Header>
      <div>
        <h2 className="text-title font-semibold text-primary">导入本机终端会话</h2>
        <p className="mt-1 text-caption text-subtle">接着你在终端里用 Claude Code 或 Codex 开的会话继续。导入不会启动 Agent，发下一条消息时才开始；操作权限使用 Agent 当前的默认设置。</p>
      </div>
      <span className="ml-auto"><IconButton label="关闭" onClick={onClose} disabled={run.isPending}><X size={16}/></IconButton></span>
    </Dialog.Header>
    <Dialog.Body>
      <div className="space-y-3">
        {run.isError && <Banner tone={isApiConflict(run.error, ['NATIVE_SESSION_UNVERIFIED']) ? 'warning' : 'danger'}>{errorMessage(run.error, '导入失败')}</Banner>}
        {list.isPending ? <div className="grid place-items-center py-10"><Spinner label="正在查找终端会话…"/></div>
          : list.isError ? <Banner tone="danger" action={{ label: '重试', busy: list.isFetching, onClick: () => void list.refetch() }}>{errorMessage(list.error, '终端会话读取失败')}</Banner>
          : !list.data.supported ? <EmptyState title="没有能续接终端会话的 Agent" description="先在设置里添加终端模式的 Claude Code 或 Codex，再回来导入。"/>
          : !list.data.sessions.length ? <EmptyState title="没有找到可以导入的终端会话" description="这里只列出你自己在终端里开的 Claude Code 和 Codex 会话。"/>
          : <ul className="space-y-2">{list.data.sessions.map(item => {
            const title = item.title ?? '没有识别到首句任务';
            const asking = confirming === item.nativeSessionId && !item.importedSessionId;
            const blocked = !item.directoryExists || item.terminal === 'running';
            return <li key={`${item.client}:${item.nativeSessionId}`} aria-label={title} className="rounded-lg border border-default bg-surface p-3">
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <p className="line-clamp-2 text-body font-medium text-primary [overflow-wrap:anywhere]">{title}</p>
                  <p className="mt-1 text-caption text-subtle">{item.agents[0]?.name} · {formatLocalDateTime(item.lastActivityAt)}</p>
                  <p className="text-caption text-subtle [overflow-wrap:anywhere]">{item.cwd}</p>
                  <p className={`mt-1 text-caption ${!item.importedSessionId && (blocked || item.terminal === 'unknown') ? 'text-warning' : 'text-secondary'}`}>{statusText(item)}</p>
                </div>
                {item.importedSessionId
                  ? <Button size="sm" disabled={run.isPending} onClick={() => onOpenSession(item.importedSessionId!)}>打开</Button>
                  : <Button size="sm" variant={asking ? 'primary' : 'secondary'} loading={run.isPending && run.variables?.nativeSessionId === item.nativeSessionId}
                    disabled={blocked || run.isPending || asking && !confirmed} onClick={() => start(item)}>{asking ? '确认导入' : '导入'}</Button>}
              </div>
              {!item.importedSessionId && !blocked && item.agents.length > 1 && <div className="mt-2"><Field label="由哪个 Agent 续接">
                <Select value={agentChoice[item.nativeSessionId] ?? item.agents[0]!.id} disabled={run.isPending} onChange={event => { const { value } = event.target; setAgentChoice(current => ({ ...current, [item.nativeSessionId]: value })); }}>
                  {item.agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
                </Select>
              </Field></div>}
              {asking && !blocked && <label className="mt-2 flex items-start gap-2 rounded-lg border border-warning-border bg-warning-soft p-2.5 text-caption text-warning">
                <input type="checkbox" className="mt-0.5" checked={confirmed} disabled={run.isPending} onChange={event => setConfirmed(event.target.checked)}/>
                <span><strong className="block">我已经在原终端里退出了这个会话</strong>Dutydeck 判断不了原终端是否还开着。两边同时写同一个会话会弄乱对话记录，请先核对再导入。</span>
              </label>}
            </li>;
          })}</ul>}
        {Boolean(list.data?.skipped) && <p className="text-caption text-subtle">已跳过 {list.data!.skipped} 个损坏或无法识别的会话文件。</p>}
        {list.data?.hasMore && limit >= MAX_LISTED && <p className="text-caption text-subtle">这里最多列出最近 {MAX_LISTED} 个会话。</p>}
      </div>
    </Dialog.Body>
    <Dialog.Footer>
      {list.data?.hasMore && limit < MAX_LISTED && <Button variant="ghost" loading={list.isFetching} disabled={run.isPending} onClick={() => setLimit(MAX_LISTED)}>显示更早的会话</Button>}
      <Button loading={list.isFetching} disabled={run.isPending} onClick={() => { run.reset(); setConfirming(undefined); void list.refetch(); }}>刷新列表</Button>
    </Dialog.Footer>
  </Dialog>;
}
