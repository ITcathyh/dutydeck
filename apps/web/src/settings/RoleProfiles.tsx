import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { toolCategories, toolCategoryLabels, type RoleProfile } from '@dutydeck/shared';
import { ApiError, roleProfilesApi, type RoleProfileRow } from '../api';
import { linesOf } from '../lib/lines';
import { queryKeys, roleProfileAgentsQuery, roleProfilesQuery } from '../queries';
import { Banner, Button, Card, Field, Input, Spinner, Textarea } from '../ui/primitives';

type Draft = { id: string; name: string; tools: RoleProfile['tools']; commands: string; writableDirs: string; namedTools: string; revision: number };
const draftOf = (row?: RoleProfileRow): Draft => ({
  id: row?.id ?? '', name: row?.name ?? '', revision: row?.revision ?? 0,
  tools: row?.tools ?? { read: true, edit: false, execute: false, network: false, subagent: false },
  commands: row?.commands.join('\n') ?? '', writableDirs: row?.writableDirs.join('\n') ?? '', namedTools: row?.namedTools.join('\n') ?? ''
});
const switches = Object.keys(draftOf().tools) as Array<keyof RoleProfile['tools']>;

function summary(row: RoleProfileRow) {
  const { tools } = row;
  const allowed = [
    tools.read && '读文件和搜索', tools.edit && row.writableDirs.length > 0 && `改 ${row.writableDirs.join('、')} 里的文件`,
    tools.execute && row.commands.length > 0 && `执行 ${row.commands.join('、')}`, tools.network && '联网', tools.subagent && '子 Agent',
    row.namedTools.length > 0 && `用 ${row.namedTools.join('、')}`
  ].filter(Boolean);
  return allowed.length ? `只允许：${allowed.join('；')}` : '什么都不允许';
}

/** 可复用的权限档案：在这里维护，机器人和群各自选用。 */
export function RoleProfiles() {
  const client = useQueryClient();
  const query = useQuery(roleProfilesQuery());
  const [draft, setDraft] = useState<Draft>();
  const refresh = () => client.invalidateQueries({ queryKey: queryKeys.roleProfiles() });
  const save = useMutation({
    mutationFn: ({ revision, commands, writableDirs, namedTools, ...rest }: Draft) =>
      roleProfilesApi.save({ ...rest, commands: linesOf(commands), writableDirs: linesOf(writableDirs), namedTools: linesOf(namedTools) }, revision),
    onSuccess: () => { setDraft(undefined); return refresh(); }
  });
  const remove = useMutation({ mutationFn: roleProfilesApi.remove, onSettled: refresh });
  const [showAgents, setShowAgents] = useState(false);
  const agents = useQuery({ ...roleProfileAgentsQuery(), enabled: showAgents });
  const patch = (next: Partial<Draft>) => setDraft(current => current && { ...current, ...next });
  const edit = (row?: RoleProfileRow) => { save.reset(); setDraft(draftOf(row)); };
  const rows = query.data?.profiles ?? [];
  const forbidden = query.error instanceof ApiError && query.error.status === 403;

  return <Card padding="md" className="mt-4">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 flex-1">
        <h4 className="text-body font-semibold text-primary">权限档案</h4>
        <p className="mt-1 text-caption text-secondary">写明一类机器人能用哪些工具、命令和可写目录，没写的一律在执行前拦下。同一份档案可以给多个机器人用；改动对正在运行的会话立即生效。Agent 仍以同一个系统用户运行，这不是沙箱。</p>
      </div>
      {query.isSuccess && <Button variant="secondary" icon={<Plus size={14}/>} onClick={() => edit()}>新建档案</Button>}
    </div>
    {query.isLoading ? <Spinner/> : query.isError
      ? <div className="mt-3"><Banner tone={forbidden ? 'warning' : 'danger'} action={{ label: '重试', onClick: () => void query.refetch() }}>{forbidden ? '安装管理员登录后才能查看和修改权限档案。' : '读取权限档案失败'}</Banner></div>
      : rows.length === 0 ? <p className="mt-3 text-caption text-subtle">还没有权限档案，所有机器人都不受限制。</p>
      : <ul aria-label="权限档案" className="mt-3 divide-y divide-subtle rounded-md border border-subtle">{rows.map(row => {
        const used = [...(row.usage.bots.length ? [`机器人 ${row.usage.bots.map(bot => bot.name).join('、')}`] : []), ...(row.usage.groups.length ? [`${row.usage.groups.length} 个群`] : [])];
        return <li key={row.id} className="flex flex-wrap items-center gap-3 px-3 py-2">
          <div className="min-w-0 flex-1">
            <p className="text-body text-primary">{row.name} <code className="text-caption text-subtle">{row.id}</code></p>
            <p className="break-words text-caption text-secondary">{summary(row)}</p>
            <p className="text-caption text-subtle">{used.length ? `正在使用：${used.join('，')}` : '还没有机器人或群使用'}</p>
          </div>
          <Button variant="secondary" aria-label={`编辑 ${row.name}`} onClick={() => edit(row)}>编辑</Button>
          <Button variant="secondary" aria-label={`删除 ${row.name}`} title={used.length ? '先解除绑定才能删除' : undefined} disabled={used.length > 0 || remove.isPending} loading={remove.isPending && remove.variables?.id === row.id} onClick={() => remove.mutate(row)}>删除</Button>
        </li>;
      })}</ul>}
    {remove.error && <div className="mt-2"><Banner tone="danger">{remove.error.message}</Banner></div>}

    {draft && <form aria-label={draft.revision ? `编辑 ${draft.name}` : '新建权限档案'} className="mt-4 space-y-3 rounded-md border border-default p-3" onSubmit={event => { event.preventDefault(); save.mutate(draft); }}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="档案名称" hint="拦下操作时会显示。"><Input value={draft.name} onChange={event => patch({ name: event.target.value })}/></Field>
        <Field label="档案编号" hint="小写字母、数字和连字符，建好后不能改。"><Input className="font-mono" value={draft.id} disabled={draft.revision > 0} onChange={event => patch({ id: event.target.value })}/></Field>
      </div>
      <fieldset className="flex flex-wrap gap-4 text-caption"><legend className="mb-1.5 font-medium text-secondary">允许的能力</legend>{switches.map(key =>
        <label key={key} className="flex items-center gap-2"><input type="checkbox" checked={draft.tools[key]} onChange={event => patch({ tools: { ...draft.tools, [key]: event.target.checked } })}/>{toolCategoryLabels[key]}</label>)}</fieldset>
      {draft.tools.execute && <Field label="允许的命令" hint="每行一条，写程序和子命令，例如 git log。解释器和能再执行别的命令的程序不能加入。"><Textarea rows={3} className="font-mono" value={draft.commands} onChange={event => patch({ commands: event.target.value })}/></Field>}
      {draft.tools.edit && <Field label="可写目录" hint="每行一个，绝对路径或相对工作目录的路径；写 . 表示整个工作目录。"><Textarea rows={2} className="font-mono" value={draft.writableDirs} onChange={event => patch({ writableDirs: event.target.value })}/></Field>}
      <Field label="允许的 MCP、插件工具和外部系统" hint="每行一个工具名，结尾写 * 表示同一前缀；会改东西的 dutydeck 命令写成 dutydeck:命令；外部系统写成 credential:外部系统/操作。"><Textarea rows={2} className="font-mono" value={draft.namedTools} onChange={event => patch({ namedTools: event.target.value })}/></Field>
      {save.error && <Banner tone="danger">{save.error.message}</Banner>}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={() => setDraft(undefined)}>取消</Button>
        <Button type="submit" variant="primary" loading={save.isPending} disabled={!draft.name.trim() || !draft.id.trim()}>保存档案</Button>
      </div>
    </form>}

    <details className="mt-3 text-caption" onToggle={event => setShowAgents(event.currentTarget.open)}>
      <summary className="cursor-pointer text-secondary">各 Agent 能在执行前拦下什么</summary>
      {agents.isLoading ? <Spinner/> : agents.isError ? <Banner tone="danger">{agents.error.message}</Banner>
        : <ul className="mt-2 space-y-1">{agents.data?.agents.map(agent => <li key={agent.agentId}><strong className="text-primary">{agent.name}</strong>：{agent.enforceable.length === toolCategories.length ? '全部' : agent.enforceable.map(category => toolCategoryLabels[category]).join('、') || '都拦不住'}。<span className="text-subtle">{agent.note}</span></li>)}</ul>}
    </details>
  </Card>;
}
