import { ListEnd, X } from 'lucide-react';
import type { Task } from '../../api';
import { Badge, Button, IconButton } from '../../ui/primitives';

export function QueuedTasks({ tasks, cancellingTaskId, steeringTaskId, injectingTaskId, blockingPermissionId, rejectingPermission, onCancel, onEdit, onSteer, onInject, onRejectPermission }: { tasks: Task[]; cancellingTaskId?: string; steeringTaskId?: string; injectingTaskId?: string; blockingPermissionId?: string; rejectingPermission?: boolean; onCancel(id: string): void; onEdit?(id: string): void; onSteer(id: string): void; onInject?(id: string): void; onRejectPermission?(permissionId: string): void }) {
  if (!tasks.length) return null;
  const frozen = Boolean(cancellingTaskId) || Boolean(steeringTaskId) || Boolean(injectingTaskId);
  // 当前一轮停在审批上时，排队的指令都要等它；这里给一个直接拒绝的入口，免得回到时间线里找那张审批卡。
  const blocked = Boolean(blockingPermissionId);
  return <div className="mx-4 overflow-hidden rounded-t-xl border border-b-0 border-queued-border bg-queued-soft shadow-card backdrop-blur">
    <div className="flex items-center gap-2 border-b border-queued-border px-3.5 py-2 text-caption font-semibold text-queued">
      <ListEnd size={13}/>
      <span>待执行指令</span>
      <Badge tone="queued" variant="outline">{tasks.length}</Badge>
      <span className="ml-auto text-caption font-normal text-queued">{blocked ? '被审批阻塞，当前审批处理后依次执行' : '当前任务完成后依次执行'}</span>
      {blocked && onRejectPermission && <Button size="md" variant="ghost" loading={rejectingPermission} onClick={() => onRejectPermission(blockingPermissionId!)}>拒绝这条审批</Button>}
    </div>
    <p className="px-3.5 pt-2 text-caption text-queued">打断会停止正在进行的操作，再执行所选指令；已有改动保留。</p>
    <div className="max-h-32 overflow-y-auto">{tasks.map((task, index) => <div key={task.id || `pending-${index}`} className="group flex flex-wrap items-center gap-2 px-3.5 py-1.5 text-caption text-secondary hover:bg-hover">
      <span className="min-w-0 basis-full truncate sm:flex-1 sm:basis-auto">{task.prompt}</span>
      <span className="shrink-0 text-caption text-subtle">{blocked ? '被审批阻塞' : '排队中'}</span>
      {onEdit && task.canEditQueued !== false && <Button size="md" variant="ghost" disabled={frozen || !task.id} onClick={() => onEdit(task.id)}>编辑</Button>}
      {/* 「立即插话」把这条送进正在执行的那一轮，不打断它；Agent 不支持时这条仍在排队。 */}
      {onInject && <Button size="md" variant="ghost" disabled={frozen} onClick={() => onInject(task.id)}>{injectingTaskId === task.id ? '正在插话' : '立即插话'}</Button>}
      {/* 「打断当前任务并执行」会掐掉正在跑的那一步，属于契约 §9 的主要交互：40px，不走 sm 豁免。 */}
      <Button size="md" variant="ghost" disabled={frozen} onClick={() => onSteer(task.id)}>{steeringTaskId === task.id ? '正在打断' : '打断当前任务并执行'}</Button>
      <IconButton label={`取消排队：${task.prompt}`} disabled={frozen} onClick={() => onCancel(task.id)}><X size={14}/></IconButton>
    </div>)}</div>
  </div>;
}
