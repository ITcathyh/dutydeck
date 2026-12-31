import { useEffect, useRef, useState } from 'react';
import { keepPreviousData, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { teamMemoryCloseReasonLabels, teamMemoryKindLabels, teamMemoryKinds, teamMemorySpeaker, teamMemoryStatusLabels, teamMemoryStatuses, type TeamMemoryKind, type TeamMemoryOverview, type TeamMemoryStatus, type TeamMemoryView } from '@dutydeck/shared';
import { api, ApiError, isApiConflict, type LarkBotConfig, type TeamMemoryItemAction } from '../../../api';
import { errorMessage } from '../../../lib/errors';
import { formatZhDateTime24h } from '../../../lib/format-time';
import { queryKeys, teamMemoryItemQuery, teamMemoryListQuery, teamMemoryStatusQuery } from '../../../queries';
import { ConfirmDialog } from '../../../ui/ConfirmDialog';
import { Badge, Banner, Button, Card, EmptyState, Field, Input, Select, type BadgeTone } from '../../../ui/primitives';
import { toastStore } from '../../../ui/useToasts';

const pageSize = 20;
/** 待处理的一次取齐，才能把说法冲突的几条放在一起；服务端单次最多 200 条。 */
const attentionLimit = 200;
const statusTones: Record<TeamMemoryStatus, BadgeTone> = { active: 'success', pending: 'warning', disputed: 'danger', ended: 'neutral', removed: 'neutral' };
const doneText: Record<TeamMemoryItemAction, string> = { confirm: '已生效', reject: '不采用', end: '已结束', drop: '和它冲突的说法都不再使用', delete: '已删除' };

/** 团队记忆的条目和整理情况。操作立即生效，不经过页面底部的保存。 */
export function TeamMemorySection({ activeBot }: { activeBot: LarkBotConfig }) {
  const [toggled, setToggled] = useState<boolean>();
  const open = toggled ?? activeBot.teamMemoryEnabled === true;
  return (
    <Card padding="lg" className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="text-body font-semibold text-primary">团队记忆内容</h3>
          <p className="mt-0.5 text-caption text-subtle">从群聊里整理出的说法，同一机器人所有生效的群共用。这里的操作立即生效，不经过页面底部的保存。</p>
        </div>
        <Button variant="secondary" size="sm" aria-expanded={open} onClick={() => setToggled(!open)}>{open ? '收起' : '查看条目与整理情况'}</Button>
      </div>
      {open && <Contents appId={activeBot.appId} revision={activeBot.revision} />}
    </Card>
  );
}

function Contents({ appId, revision }: { appId: string; revision: number | undefined }) {
  // 立即整理之后盯到它跑完：through 是点按钮时已经整理到的时间，idle 是连续几次看到没在跑。
  const [watching, setWatching] = useState<{ through: number | undefined; idle: number }>();
  const status = useQuery({ ...teamMemoryStatusQuery(appId), refetchInterval: query => query.state.data?.running || watching ? 5_000 : false });
  const { data } = status;
  const client = useQueryClient();
  // 一批整理完或整轮结束时，条目跟着重新读。
  const progress = data && `${data.running}:${data.queue.lastRunAt ?? ''}`;
  const seen = useRef(progress);
  useEffect(() => {
    if (seen.current && seen.current !== progress) void client.invalidateQueries({ queryKey: queryKeys.teamMemoryList(appId) });
    seen.current = progress;
  }, [progress, appId, client]);
  useEffect(() => {
    if (!data) return;
    // 跑完会推进 organizedThrough；失败等重试或额度用完时不会推进，连续三次没在跑就不再盯。跑完之后新到的消息不算。
    setWatching(current => {
      if (!current || data.queue.organizedThrough !== current.through) return undefined;
      const idle = data.running ? 0 : current.idle + 1;
      return idle < 3 ? { ...current, idle } : undefined;
    });
  }, [status.dataUpdatedAt]);

  if (status.error instanceof ApiError && status.error.status === 403) return <Banner tone="warning">{status.error.message}</Banner>;
  return (<>
    {status.isError && <Banner tone="warning" action={{ label: '重试', onClick: () => void status.refetch() }}>读取整理情况失败：{errorMessage(status.error)}</Banner>}
    {status.isPending && <p className="text-caption text-subtle">读取整理情况…</p>}
    {data && <Organizing appId={appId} revision={revision} overview={data} onStarted={() => setWatching({ through: data.queue.organizedThrough, idle: 0 })} />}
    <Entries appId={appId} />
  </>);
}

function Organizing({ appId, revision, overview, onStarted }: { appId: string; revision: number | undefined; overview: TeamMemoryOverview; onStarted(): void }) {
  const client = useQueryClient();
  const { queue, organizer, running, nextRunAt, failures } = overview;
  const [days, setDays] = useState('7');
  const validDays = /^\d+$/.test(days) && Number(days) >= 1 && Number(days) <= 90;
  const settle = () => client.invalidateQueries({ queryKey: queryKeys.teamMemory(appId) });
  const organize = useMutation({
    mutationFn: () => api.organizeTeamMemory(appId),
    onSuccess: ({ pending }) => {
      if (pending) onStarted();
      toastStore.push({ kind: pending ? 'success' : 'info', key: `team-organize-${appId}`, title: pending ? `开始整理 ${pending} 条消息` : '现在没有要整理的消息' });
    },
    onError: error => toastStore.push({ kind: 'error', key: `team-organize-${appId}`, title: '没有开始整理', description: errorMessage(error) }),
    onSettled: settle
  });
  const preview = useMutation({ mutationFn: (input: { days: number; revision: number | undefined }) => api.backfillTeamMemory(appId, { days: input.days, dryRun: true }) });
  const write = useMutation({
    mutationFn: (count: number) => api.backfillTeamMemory(appId, { days: count, dryRun: false }),
    onSuccess: ({ total }) => {
      preview.reset();
      toastStore.push({ kind: 'success', key: `team-backfill-${appId}`, title: `已放进待整理 ${total} 条消息`, description: '点“立即整理”现在处理，否则等下一次定时整理。' });
    },
    onError: error => toastStore.push({ kind: 'error', key: `team-backfill-${appId}`, title: '回填失败', description: errorMessage(error) }),
    onSettled: settle
  });
  // 哪些群算数跟着机器人设置和群名规则走：看过数量之后保存过，就要重新看。
  const counted = preview.variables?.revision === revision ? preview.variables?.days : undefined;
  const found = counted === undefined ? undefined : preview.data;

  return (
    <section aria-label="整理情况" className="space-y-3 rounded-md border border-subtle bg-muted p-3 text-caption text-secondary">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <p>
            待整理 {queue.pending} 条消息
            {queue.unconfirmed > 0 && `，其中 ${queue.unconfirmed} 条所在的群还没确认是内部群`}
            {queue.failing > 0 && `，其中 ${queue.failing} 条整理失败过、在等重试`}
          </p>
          <p>上次整理：{queue.lastRunAt ? formatZhDateTime24h(queue.lastRunAt) : '还没有整理过'} · 下次整理：{formatZhDateTime24h(nextRunAt)}</p>
          {running && <p role="status">正在整理…</p>}
        </div>
        <Button variant="secondary" size="sm" disabled={!organizer.ready || running} loading={organize.isPending} onClick={() => organize.mutate()}>立即整理</Button>
      </div>
      {!organizer.ready && <p className="text-warning">整理用的 Agent 现在不能用，原因见上面的团队记忆设置。</p>}
      {queue.lastError && <p className="break-words text-warning">最近一次失败{queue.lastErrorAt ? `（${formatZhDateTime24h(queue.lastErrorAt)}）` : ''}：{queue.lastError}</p>}
      {failures.slice(0, 3).map(failure => <p key={failure.id} className="break-words text-warning">
        {formatZhDateTime24h(failure.at)}：{failure.messages} 条消息一直没整理成，已丢弃。原因：{failure.error}
      </p>)}
      <div className="space-y-2 border-t border-subtle pt-3">
        <div className="flex flex-wrap items-end gap-2">
          <div className="w-40">
            <Field label="回填最近几天（1–90）">
              <Input type="number" min={1} max={90} value={days} onChange={event => { setDays(event.target.value); preview.reset(); }} />
            </Field>
          </div>
          <Button variant="secondary" disabled={!validDays || write.isPending} loading={preview.isPending} onClick={() => preview.mutate({ days: Number(days), revision })}>先看数量</Button>
        </div>
        <p className="text-subtle">把机器人以前收到的群消息补进待整理。先看数量，确认后才写入。</p>
        {preview.isError && <p role="alert" className="text-danger">读取数量失败：{errorMessage(preview.error)}</p>}
        {found && <div role="status" className="space-y-2">
          {found.total === 0 ? <p>最近 {counted} 天没有可回填的消息。</p> : <>
            <p>最近 {counted} 天有 {found.total} 条消息可以回填，来自 {found.groups.length} 个群{found.groups.length > 0 && `：${found.groups.slice(0, 5).map(group => `${group.name ?? '未知群名'} ${group.messages} 条`).join('、')}${found.groups.length > 5 ? ' 等' : ''}`}</p>
            <Button variant="primary" size="sm" loading={write.isPending} onClick={() => write.mutate(counted!)}>确认回填 {found.total} 条</Button>
          </>}
        </div>}
      </div>
    </section>
  );
}

/** 按冲突关系分组，一组里的几条要放在一起对照。 */
function conflictGroups(items: TeamMemoryView[]): TeamMemoryView[][] {
  const left = new Map(items.filter(item => item.status === 'disputed').map(item => [item.number, item]));
  const groups: TeamMemoryView[][] = [];
  for (const first of left.values()) {
    left.delete(first.number);
    const group = [first];
    // group 在循环里增长，新加入的条目也会接着找它的冲突对象。
    for (const item of group) for (const number of item.conflicts) {
      const other = left.get(number);
      if (other) { left.delete(number); group.push(other); }
    }
    groups.push(group.sort((a, b) => a.number - b.number));
  }
  return groups;
}

function Entries({ appId }: { appId: string }) {
  const client = useQueryClient();
  const [status, setStatus] = useState<TeamMemoryStatus | ''>('');
  const [kind, setKind] = useState<TeamMemoryKind | ''>('');
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(0);
  const [removing, setRemoving] = useState<TeamMemoryView>();
  useEffect(() => {
    const timer = setTimeout(() => { if (text.trim() !== q) { setQ(text.trim()); setPage(0); } }, 300);
    return () => clearTimeout(timer);
  }, [text, q]);

  const attentionStatus = status === 'pending' || status === 'disputed';
  const attention = useQuery(teamMemoryListQuery(appId, { statuses: ['pending', 'disputed'], limit: attentionLimit }));
  const rest = useQuery({
    ...teamMemoryListQuery(appId, { statuses: status ? [status] : ['active', 'ended', 'removed'], ...(kind ? { kind } : {}), ...(q ? { q } : {}), limit: pageSize, offset: page * pageSize }),
    enabled: !attentionStatus,
    placeholderData: keepPreviousData
  });
  const total = rest.data?.total;
  useEffect(() => {
    if (total !== undefined && page > 0 && page * pageSize >= total) setPage(Math.max(0, Math.ceil(total / pageSize) - 1));
  }, [total, page]);

  const act = useMutation({
    mutationFn: async ({ item, action, group }: { item: TeamMemoryView; action: TeamMemoryItemAction; group?: TeamMemoryView[] | undefined }) => {
      // 选定或都不要会处理整组，而接口只核对提交的那一条：组里其他条变过也要让人先看到。
      if (group) {
        const latest = await Promise.all(group.map(seen => api.teamMemoryItem(appId, seen.number)));
        if (latest.some(({ item: now }, index) => now.revision !== group[index]!.revision)) throw new ApiError('', 'TEAM_MEMORY_CHANGED', 409);
      }
      return api.actTeamMemory(appId, item.number, action, item.revision);
    },
    onSuccess: (_, { item, action }) => toastStore.push({ kind: 'success', key: `team-item-${appId}`, title: `#${item.number} ${doneText[action]}` }),
    onError: (error, { item }) => toastStore.push(isApiConflict(error, ['TEAM_MEMORY_CHANGED'])
      ? { kind: 'warning', key: `team-item-${appId}`, title: `#${item.number} 或相关条目刚刚被改过`, description: '已重新读取最新内容，请核对后再操作。' }
      : { kind: 'error', key: `team-item-${appId}`, title: '没有改成', description: errorMessage(error) }),
    onSettled: () => { setRemoving(undefined); return client.invalidateQueries({ queryKey: queryKeys.teamMemory(appId) }); }
  });
  const needle = q.toLowerCase();
  const matches = (item: TeamMemoryView) => (!kind || item.kind === kind) && (!needle || item.content.toLowerCase().includes(needle) || `#${item.number}` === needle);
  const waiting = attention.data?.items ?? [];
  // 按编号搜的那条可能排在一次取齐的范围之外。
  const searched = Number(/^#(\d+)$/.exec(q)?.[1] ?? 0);
  const lookup = useQuery({ ...teamMemoryItemQuery(appId, searched), enabled: Boolean(searched && attention.data && !waiting.some(item => item.number === searched)) });
  const open = (item: TeamMemoryView) => item.status === 'pending' || item.status === 'disputed';
  const listed = lookup.data && open(lookup.data.item) && !waiting.some(item => item.number === searched) ? [...waiting, lookup.data.item] : waiting;
  const absent = (items: TeamMemoryView[]) => [...new Set(items.filter(item => item.status === 'disputed').flatMap(item => item.conflicts))]
    .filter(number => !items.some(item => item.number === number));
  const missing = absent(listed);
  const partners = useQueries({ queries: missing.map(number => teamMemoryItemQuery(appId, number)) });
  const pool = [...listed, ...partners.flatMap(result => result.data && open(result.data.item) ? [result.data.item] : [])];
  const conflicts = status === '' || status === 'disputed' ? conflictGroups(pool).filter(group => group.some(matches)) : [];
  const pending = status === '' || status === 'pending' ? pool.filter(item => item.status === 'pending' && matches(item)) : [];
  const others = attentionStatus ? [] : rest.data?.items ?? [];
  const counts = attention.data?.counts;
  const lookupFailed = lookup.isError && !(lookup.error instanceof ApiError && lookup.error.status === 404);
  const failed = attention.isError ? attention : !attentionStatus && rest.isError ? rest : lookupFailed ? lookup : undefined;
  const loading = attention.isPending || lookup.isLoading || !attentionStatus && rest.isPending;
  const empty = !conflicts.length && !pending.length && !others.length;
  const onAct = (item: TeamMemoryView, action: TeamMemoryItemAction) => action === 'delete'
    ? setRemoving(item)
    : act.mutate({ item, action, group: conflicts.find(group => group.includes(item)) });
  const filtered = Boolean(status || kind || q);
  const entry = (item: TeamMemoryView, expanded = false, incomplete = false) => <Entry key={item.number} item={item} expanded={expanded} incomplete={incomplete} disabled={act.isPending} onAct={action => onAct(item, action)} />;
  /** 冲突的一组；另一方没读全时只能看，不能选。 */
  const conflictBox = (group: TeamMemoryView[]) => {
    const unread = absent(group);
    const results = unread.map(number => partners[missing.indexOf(number)]);
    const error = results.find(result => result?.isError)?.error;
    const label = unread.map(number => `#${number}`).join('、');
    return <div key={group[0]!.number} role="group" aria-label={`说法冲突 ${group.map(item => `#${item.number}`).join(' ')}`} className="space-y-3 rounded-md border border-warning-border bg-warning-soft p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 flex-1 text-caption text-warning">
          这几条说法冲突。保留其中一条，其余的一起移除；也可以都不要。
          {group.some(item => !item.visible) && '其中有来源看不到的说法，这一组不会出现在每周确认卡上，只能在这里处理。'}
        </p>
        {!unread.length && <Button variant="secondary" size="sm" disabled={act.isPending} onClick={() => onAct(group[0]!, 'drop')}>都不要</Button>}
      </div>
      {unread.length > 0 && (results.some(result => result?.isFetching)
        ? <p role="status" className="text-caption text-secondary">正在读取冲突的另一方 {label}…</p>
        : <Banner tone="warning" action={{ label: '重试', onClick: () => void client.invalidateQueries({ queryKey: queryKeys.teamMemoryList(appId) }) }}>
          冲突的另一方 {label} 没有读到{error ? `：${errorMessage(error)}` : ''}。读到之前不能处理这一组。
        </Banner>)}
      <ul className="grid gap-3 sm:grid-cols-2">{group.map(item => entry(item, true, unread.length > 0))}</ul>
    </div>;
  };

  return (
    <section aria-label="条目" className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="状态">
          <Select value={status} onChange={event => { setStatus(event.target.value as TeamMemoryStatus | ''); setPage(0); }}>
            <option value="">全部状态</option>
            {teamMemoryStatuses.map(value => <option key={value} value={value}>{teamMemoryStatusLabels[value]}{counts ? `（${counts[value]}）` : ''}</option>)}
          </Select>
        </Field>
        <Field label="类型">
          <Select value={kind} onChange={event => { setKind(event.target.value as TeamMemoryKind | ''); setPage(0); }}>
            <option value="">全部类型</option>
            {teamMemoryKinds.map(value => <option key={value} value={value}>{teamMemoryKindLabels[value]}</option>)}
          </Select>
        </Field>
        <Field label="搜索">
          <Input type="search" maxLength={200} value={text} placeholder="正文关键词或 #编号" onChange={event => setText(event.target.value)} />
        </Field>
      </div>

      {failed && <Banner tone="warning" action={{ label: '重试', onClick: () => void failed.refetch() }}>读取条目失败：{errorMessage(failed.error)}</Banner>}
      {loading && <p className="text-caption text-subtle">读取条目…</p>}

      {(conflicts.length > 0 || pending.length > 0) && <div className="space-y-3">
        <h4 className="text-caption font-semibold text-primary">待处理</h4>
        {attention.data!.total > attentionLimit && <p className="text-caption text-warning">待处理的超过 {attentionLimit} 条，这里只列最新的 {attentionLimit} 条；更早的可以在搜索里填 #编号 找到。</p>}
        {conflicts.map(conflictBox)}
        {pending.length > 0 && <ul className="space-y-3">{pending.map(item => entry(item, true))}</ul>}
      </div>}

      {others.length > 0 && <ul className="space-y-3">{others.map(item => entry(item))}</ul>}
      {!attentionStatus && (total ?? 0) > pageSize && <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-subtle">
        <span>第 {page * pageSize + 1}–{Math.min((page + 1) * pageSize, total!)} 条，共 {total} 条</span>
        <div className="flex gap-2">
          <Button size="sm" disabled={page === 0 || rest.isFetching} onClick={() => setPage(page - 1)}>上一页</Button>
          <Button size="sm" disabled={(page + 1) * pageSize >= total! || rest.isFetching} onClick={() => setPage(page + 1)}>下一页</Button>
        </div>
      </div>}
      {!loading && !failed && empty && <EmptyState
        title={filtered ? '没有符合条件的条目' : '还没有条目'}
        {...(filtered ? {} : { description: '开启后机器人会每天整理一次群聊里的说法。想现在就看到，可以先回填历史消息，再点“立即整理”。' })}
      />}

      <ConfirmDialog
        open={Boolean(removing)}
        tone="danger"
        title={`删除 #${removing?.number}？`}
        description="这条记忆的正文和附带的原话会清空，不能恢复。近 7 天的原始群消息单独保留，在获准的内部群中仍可能被引用，已撤回的消息除外。只是不想再用的话，选“不采用”或“结束”。"
        confirmLabel="确认删除"
        busy={act.isPending}
        onCancel={() => setRemoving(undefined)}
        onConfirm={() => { if (removing) act.mutate({ item: removing, action: 'delete' }); }}
      />
    </section>
  );
}

function Entry({ item, expanded, incomplete, disabled, onAct }: { item: TeamMemoryView; expanded: boolean; incomplete: boolean; disabled: boolean; onAct(action: TeamMemoryItemAction): void }) {
  const live = item.status === 'active' || item.status === 'pending' || item.status === 'disputed';
  const speaker = teamMemorySpeaker(item.sources);
  const restorable = !live && Boolean(item.content) && item.sources.length > 0 && item.closeReason !== 'expired';
  const button = (action: TeamMemoryItemAction, label: string, variant: 'secondary' | 'ghost' | 'primary' = 'secondary') =>
    <Button variant={variant} size="sm" aria-label={`${label} #${item.number}`} disabled={disabled} onClick={() => onAct(action)}>{label}</Button>;
  return (
    <li aria-label={`条目 #${item.number}`} className="min-w-0 space-y-2 rounded-md border border-subtle bg-surface p-3">
      <div className="flex flex-wrap items-center gap-1.5 text-caption text-subtle">
        <strong className="font-semibold text-primary">#{item.number}</strong>
        <Badge>{teamMemoryKindLabels[item.kind]}</Badge>
        <Badge tone={statusTones[item.status]}>{teamMemoryStatusLabels[item.status]}</Badge>
        {item.outdated && <Badge tone="warning">可能过时</Badge>}
        {item.until && <span>有效到 {item.until}</span>}
        {item.untilText && <span className="break-all">期限：{item.untilText}</span>}
      </div>
      <p className="whitespace-pre-wrap break-words text-body text-primary [overflow-wrap:anywhere]">{item.content || '（正文已清空）'}</p>
      {speaker && <p className="text-caption text-subtle">{speaker.senderName ?? '未记录姓名'} 于 {formatZhDateTime24h(speaker.sentAt)} 说</p>}
      {item.status === 'pending' && item.replaces && <p className="text-caption text-secondary">确认后替换 #{item.replaces}。</p>}
      {!live && <p className="break-words text-caption text-subtle">
        {[item.closeReason && teamMemoryCloseReasonLabels[item.closeReason], item.replacedBy && `见 #${item.replacedBy}`, item.closedBy?.name, item.closedAt && formatZhDateTime24h(item.closedAt), item.closeNote].filter(Boolean).join(' · ')}
      </p>}
      {live && !item.visible && <p className="text-caption text-warning">能支持这条说法的原话都来自已关闭的群或外部群，现在不会被引用。</p>}
      {item.sources.length > 0 && <details open={expanded}>
        <summary className="cursor-pointer text-caption text-secondary">原话（{item.sources.length} 条）</summary>
        <ul className="mt-2 space-y-2">
          {item.sources.map(source => <li key={source.messageId} className="border-l-2 border-default pl-2.5 text-caption">
            <blockquote className="whitespace-pre-wrap break-words text-secondary [overflow-wrap:anywhere]">{source.quote}</blockquote>
            <p className="mt-0.5 break-words text-subtle">{source.chatName ?? '未知群名'} · {source.senderName ?? '未记录姓名'} · {formatZhDateTime24h(source.sentAt)}</p>
            {!source.visible && <p className="text-warning">来源群已关闭或是外部群</p>}
          </li>)}
        </ul>
      </details>}
      <div className="flex flex-wrap gap-2">
        {item.status === 'pending' && <>{button('confirm', '确认', 'primary')}{button('reject', '不采用')}</>}
        {item.status === 'disputed' && !incomplete && button('confirm', '保留这条', 'primary')}
        {item.status === 'active' && <>{button('end', '结束')}{button('reject', '不采用')}</>}
        {restorable && button('confirm', '恢复使用')}
        {item.closeReason !== 'deleted' && button('delete', '删除', 'ghost')}
      </div>
    </li>
  );
}
