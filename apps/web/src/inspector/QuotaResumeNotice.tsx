import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarClock } from 'lucide-react';
import { api, type Session, type Task } from '../api';
import { formatZhDateTime24h } from '../lib/format-time';
import { queryKeys, quotaResumeQuery } from '../queries';
import { Button } from '../ui/primitives';
import { toastStore } from '../ui/useToasts';

/** 额度用完的飞书任务已排期自动继续时，在执行记录末尾显示预计时间和取消入口。 */
export function QuotaResumeNotice({ session, tasks }: { session: Session; tasks: Task[] }) {
  const qc = useQueryClient();
  const latest = tasks.at(-1);
  const enabled = session.source === 'lark' && !session.archivedAt && latest?.status === 'failed';
  const resume = useQuery({ ...quotaResumeQuery(session.id), enabled });
  const refresh = () => void qc.invalidateQueries({ queryKey: queryKeys.quotaResume(session.id) });
  const cancel = useMutation({
    mutationFn: () => api.cancelQuotaResume(session.id),
    onSuccess: () => { toastStore.push({ kind: 'success', key: `quota-resume-${session.id}`, title: '已取消自动继续' }); refresh(); },
    onError: error => { toastStore.push({ kind: 'error', key: `quota-resume-${session.id}`, title: '没有取消成功', description: error.message }); refresh(); }
  });
  if (!enabled || !resume.data || resume.data.state === 'none') return null;
  return <section aria-label="已安排自动继续" className="my-3 rounded-md border border-info-border bg-info-soft p-3 text-caption">
    <h3 className="flex items-center gap-1.5 font-semibold text-info"><CalendarClock size={13}/>已安排自动继续</h3>
    <p className="mt-1 text-secondary">{resume.data.state === 'submitting' ? '正在原会话里接着做。' : `预计 ${formatZhDateTime24h(resume.data.dueAt!)} 前后，在原会话和飞书原话题里接着已有进度做。发送新消息也会取消。`}</p>
    {resume.data.state === 'waiting' && <div className="mt-2"><Button size="sm" variant="secondary" loading={cancel.isPending} onClick={() => cancel.mutate()}>取消自动继续</Button></div>}
  </section>;
}
