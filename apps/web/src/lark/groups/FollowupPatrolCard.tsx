import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { followupCheckLabels, followupChecks, followupPatrolSettingsSchema, type FollowupPatrolSettings, type FollowupPatrolSettingsInput, type FollowupPatrolView } from '@dutydeck/shared';
import { api, type GroupMember } from '../../api';
import { errorMessage } from '../../lib/errors';
import { followupPatrolQuery, groupMembersQuery, queryKeys } from '../../queries';
import { Badge, Banner, Button, Card, Field, IconButton, Input, Select, type BadgeTone } from '../../ui/primitives';
import { toastStore } from '../../ui/useToasts';

const stateBadges: Record<FollowupPatrolView['state'], { tone: BadgeTone; label: string }> = {
  none: { tone: 'neutral', label: '没有开启' }, off: { tone: 'neutral', label: '已关闭' }, preview: { tone: 'accent', label: '预览中' }, live: { tone: 'success', label: '已开始' }, paused: { tone: 'warning', label: '已暂停' }
};
const weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const thresholds = [
  ['staleDays', '多少天没更新算停滞'], ['ignoreLimit', '私信几次没回应后不再单独提醒'], ['signalWindowDays', '看最近多少天的反复问题'], ['signalCount', '出现多少次算反复'], ['signalDays', '至少分布在几天里']
] as const;
type Threshold = typeof thresholds[number][0];
/** 数字按输入框里的文字保存，清空时不会变成 0。 */
type Draft = Omit<FollowupPatrolSettings, 'responsible' | Threshold> & { responsible?: FollowupPatrolSettings['responsible'] } & Record<Threshold, string>;
const eachThreshold = <T,>(value: (key: Threshold) => T) => Object.fromEntries(thresholds.map(([key]) => [key, value(key)])) as Record<Threshold, T>;
const toDraft = (settings: FollowupPatrolSettings | undefined): Draft => {
  const { responsible: _placeholder, ...defaults } = followupPatrolSettingsSchema.parse({ responsible: { openId: 'ou_placeholder' } });
  const value = settings ?? defaults;
  return { ...value, ...eachThreshold(key => String(value[key])) };
};
const toSettings = (draft: Draft) => ({ ...draft, ...eachThreshold(key => draft[key].trim() ? Number(draft[key]) : NaN) });

/** 本群的待办巡检：开关、来源、时间和阈值。单独保存，不经过页面底部的保存。 */
export function FollowupPatrolCard({ appId, chatId }: { appId: string; chatId: string }) {
  const queryClient = useQueryClient(), key = queryKeys.followupPatrol(appId, chatId);
  const query = useQuery(followupPatrolQuery(appId, chatId)), patrol = query.data?.patrol;
  const [draft, setDraft] = useState<Draft>(), [revision, setRevision] = useState(0);
  const toast = (kind: 'success' | 'error', title: string, description?: string) => toastStore.push({ kind, key: `followup-${appId}-${chatId}`, title, ...(description ? { description } : {}) });
  const save = useMutation({
    mutationFn: (settings: FollowupPatrolSettingsInput) => api.saveFollowupPatrol(appId, chatId, { expectedRevision: revision, settings }),
    onSuccess: data => { queryClient.setQueryData(key, data); setDraft(undefined); toast('success', '巡检设置已保存', data.patrol.message); }
  });
  const preview = useMutation({
    mutationFn: () => api.previewFollowupPatrol(appId, chatId),
    onSuccess: data => { queryClient.setQueryData(key, data); toast('success', '正在重新生成预览', '稍后会私信给负责人。'); },
    onError: error => toast('error', '没有重新预览', errorMessage(error))
  });
  const edit = () => { setDraft(toDraft(patrol?.settings)); setRevision(patrol?.revision ?? 0); save.reset(); };
  return <Card padding="md" className="space-y-4">
    <div className="flex flex-wrap items-center gap-2">
      <h3 className="text-body font-semibold text-primary">待办巡检</h3>
      {patrol && <Badge tone={stateBadges[patrol.state].tone}>{stateBadges[patrol.state].label}</Badge>}
      {patrol && !draft && <div className="ml-auto flex gap-2">
        {(patrol.state === 'preview' || patrol.state === 'paused') && <Button variant="secondary" size="sm" loading={preview.isPending} onClick={() => preview.mutate()}>重新预览</Button>}
        <Button variant="secondary" size="sm" onClick={edit}>{patrol.settings ? '修改' : '开启'}</Button>
      </div>}
    </div>
    <p className="text-caption text-secondary">每周检查一次待办，把很久没更新、信息不全和反复出现的事汇总到本群，个人事项私信给负责人。没有变化就不发。</p>
    {query.isError && <p role="status" className="text-caption text-danger">没能读取巡检设置：{errorMessage(query.error)}</p>}
    {patrol && patrol.state !== 'none' && !draft && <div className="space-y-1 text-caption text-secondary">
      {patrol.state === 'paused' ? <Banner tone="warning">{patrol.message}</Banner> : <p>{patrol.message}</p>}
      {patrol.lastRun && patrol.state !== 'paused' && <p>最近一次（{new Date(patrol.lastRun.at).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' })}）：{patrol.lastRun.message}</p>}
    </div>}
    {draft && patrol && <PatrolForm appId={appId} chatId={chatId} draft={draft} patrol={patrol} error={save.isError ? errorMessage(save.error) : undefined} saving={save.isPending} onChange={patch => setDraft({ ...draft, ...patch })} onCancel={() => setDraft(undefined)} onSave={settings => save.mutate(settings)} />}
  </Card>;
}

function PatrolForm({ appId, chatId, draft, patrol, error, saving, onChange, onCancel, onSave }: {
  appId: string; chatId: string; draft: Draft; patrol: FollowupPatrolView; error: string | undefined; saving: boolean;
  onChange(patch: Partial<Draft>): void; onCancel(): void; onSave(settings: FollowupPatrolSettingsInput): void;
}) {
  const membersQuery = useQuery(groupMembersQuery(appId, chatId)), members = membersQuery.data?.members ?? [];
  const [problem, setProblem] = useState<string>();
  const source = patrol.sources.find(item => item.id === draft.source);
  const submit = () => {
    if (!draft.responsible) return setProblem('请选择负责人。');
    const parsed = followupPatrolSettingsSchema.safeParse(toSettings(draft));
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!, label = thresholds.find(([key]) => key === issue.path[0])?.[1];
      return setProblem(label ? `「${label}」要填合理范围内的整数，且出现天数不能多于查看的天数。` : issue.path[0] === 'checks' ? '至少选一项检查。' : issue.message);
    }
    setProblem(undefined); onSave(parsed.data);
  };
  return <div className="space-y-4">
    <label className="flex items-center gap-2 text-body"><input type="checkbox" checked={draft.enabled} onChange={event => onChange({ enabled: event.target.checked })} />开启巡检</label>
    <div className="grid gap-4 md:grid-cols-2">
      <Field label="待办来源" {...(source?.note ? { hint: source.note } : source ? {} : { error: '原来的来源现在不可用，请重新选择，或在插件页启用它。' })}>
        <Select value={draft.source} onChange={event => onChange({ source: event.target.value })}>
          {!source && <option value={draft.source}>{draft.source}（不可用）</option>}
          {patrol.sources.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </Select>
      </Field>
      <Field label="负责人" required hint="先收到预览，由本人在飞书里点「开始发到群里」；巡检出问题时也通知这个人。" {...(membersQuery.isError ? { error: `没能读取群成员：${errorMessage(membersQuery.error)}` } : {})}>
        <MemberSelect members={members} value={draft.responsible?.openId} name={draft.responsible?.name} onChange={member => onChange({ responsible: { openId: member.openId, ...(member.name ? { name: member.name } : {}) } })} />
      </Field>
      <Field label="每周几汇总"><Select value={draft.weekday} onChange={event => onChange({ weekday: Number(event.target.value) })}>{weekdays.map((label, index) => <option key={label} value={index + 1}>{label}</option>)}</Select></Field>
      <Field label="几点" hint="按服务所在机器的时区。"><Input type="time" value={draft.time} onChange={event => onChange({ time: event.target.value })} /></Field>
    </div>
    <fieldset className="space-y-1.5">
      <legend className="text-caption font-medium text-secondary">检查哪些</legend>
      {followupChecks.map(check => <label key={check} className="flex items-center gap-2 text-caption"><input type="checkbox" checked={draft.checks.includes(check)} onChange={event => onChange({ checks: followupChecks.filter(item => item === check ? event.target.checked : draft.checks.includes(item)) })} />{followupCheckLabels[check]}</label>)}
      {source && !source.signals && <p className="text-caption text-subtle">这个来源不提供反复出现的信号，「反复出现」和「关闭后又出现」不起作用。</p>}
    </fieldset>
    <div className="grid gap-4 md:grid-cols-3">{thresholds.map(([key, label]) => <Field key={key} label={label}><Input type="number" min={1} value={draft[key]} onChange={event => onChange({ [key]: event.target.value })} /></Field>)}</div>
    {draft.source !== 'local' && <OwnerMap owners={draft.owners} members={members} onChange={owners => onChange({ owners })} />}
    {(problem ?? error) && <p role="alert" className="text-caption text-danger">{problem ?? error}</p>}
    <p className="text-caption text-subtle">新建，或改了来源、负责人、检查项、人员对应之后，会先回到预览，由负责人重新点开始。只改时间和数字立即生效。</p>
    <div className="flex gap-2"><Button size="sm" loading={saving} onClick={submit}>保存巡检</Button><Button variant="secondary" size="sm" disabled={saving} onClick={onCancel}>取消</Button></div>
  </div>;
}

function MemberSelect({ members, value, name, label, onChange }: { members: GroupMember[]; value: string | undefined; name?: string | undefined; label?: string; onChange(member: { openId: string; name?: string }): void }) {
  return <Select value={value ?? ''} {...(label ? { 'aria-label': label } : {})} onChange={event => onChange(members.find(member => member.openId === event.target.value) ?? { openId: event.target.value })}>
    {!value && <option value="" disabled>选择群成员</option>}
    {value && !members.some(member => member.openId === value) && <option value={value}>{name ?? value}</option>}
    {members.map(member => <option key={member.openId} value={member.openId}>{member.name || member.openId}</option>)}
  </Select>;
}

function OwnerMap({ owners, members, onChange }: { owners: Record<string, string>; members: GroupMember[]; onChange(owners: Record<string, string>): void }) {
  const [name, setName] = useState(''), [openId, setOpenId] = useState<string>();
  const add = () => { onChange({ ...owners, [name.trim()]: openId! }); setName(''); setOpenId(undefined); };
  return <div className="space-y-2">
    <p className="text-caption font-medium text-secondary">人员对应</p>
    <p className="text-caption text-subtle">来源里的负责人对不上飞书账号时，在这里指明是谁。要填来源里的编号，预览和群汇总会列出对不上的编号；来源没有编号时才填名字。对不上的事项只列在汇总里，不会私信。</p>
    {Object.entries(owners).map(([key, value]) => <div key={key} className="flex items-center gap-2 text-caption"><span className="min-w-0 flex-1 truncate">{key} → {members.find(member => member.openId === value)?.name ?? value}</span>
      <IconButton label={`删除 ${key} 的对应`} onClick={() => onChange(Object.fromEntries(Object.entries(owners).filter(([item]) => item !== key)))}><Trash2 size={14} /></IconButton></div>)}
    <div className="flex flex-wrap items-center gap-2">
      <Input className="min-w-0 flex-1" aria-label="来源里的编号" placeholder="来源里的编号" value={name} onChange={event => setName(event.target.value)} />
      <div className="min-w-0 flex-1"><MemberSelect label="对应的群成员" members={members} value={openId} onChange={member => setOpenId(member.openId)} /></div>
      <Button variant="secondary" size="sm" disabled={!name.trim() || !openId} onClick={add}>添加</Button>
    </div>
  </div>;
}
