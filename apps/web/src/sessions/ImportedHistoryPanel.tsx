import { useQuery } from '@tanstack/react-query';
import { isImportedSessionId } from '@dutydeck/shared';
import { api } from '../api';
import { queryKeys } from '../queries';

/** 导入前在原终端里的对话，只供查看，与 Dutydeck 里的轮次分开。 */
export function ImportedHistoryPanel({ sessionId }: { sessionId: string }) {
  const history = useQuery({ queryKey: queryKeys.importedHistory(sessionId), queryFn: () => api.importedHistory(sessionId), enabled: isImportedSessionId(sessionId), retry: false, staleTime: Infinity });
  if (!history.data) return null;
  const { client, messages, complete, mismatch, mixed } = history.data;
  const agent = client === 'claude' ? 'Claude Code' : 'Codex';
  return <div className="ui-thread shrink-0 pt-2"><details className="rounded-lg border border-default bg-muted px-3 py-2">
    <summary className="cursor-pointer text-caption font-semibold text-secondary">{messages.length ? `导入前的对话（最近 ${messages.length} 条）` : '导入前的对话'}</summary>
    <div className="mt-2 max-h-80 space-y-3 overflow-y-auto">
      {mismatch ? <p className="text-caption text-subtle">原会话的记录文件已换成别的会话，为避免串看，这里不展示。</p>
        : (!complete || !messages.length) && <p className="text-caption text-subtle">更早的内容在原终端会话里。</p>}
      {mixed && <p className="text-caption text-subtle">这份记录里夹着别的会话的内容，已略过。</p>}
      {messages.map((message, index) => <div key={index}>
        <p className="text-caption font-medium text-subtle">{message.role === 'user' ? '你' : agent}</p>
        <p className="whitespace-pre-wrap text-body text-primary [overflow-wrap:anywhere]">{message.text}</p>
      </div>)}
    </div>
  </details></div>;
}
