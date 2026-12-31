import { pluginBindingsQuery, queryKeys } from '../queries';
import { useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PluginBinding, SavePluginBinding } from '@dutydeck/shared';
import { pluginBindingsApi, type PluginPackageView } from '../api';
import { GroupToolGrants } from './GroupToolGrants';
import { CredentialPolicyFields } from './CredentialPolicyFields';
import { ConfigurationSources } from './ConfigurationExplanationPanel';
import { Badge, Banner, Button, Card, Field, Input, Select, Spinner } from '../ui/primitives';

type BindingDraft = Omit<SavePluginBinding, 'skills'> & { skills: string[] | string };
const parseList = (text: string) => text.split(',').map(item => item.trim()).filter(Boolean);
const empty = (): SavePluginBinding => ({ plugin: '', botAppId: '', enabled: true, config: {}, secrets: {}, skills: [], expectedRevision: 0 });

type PluginStatus = 'ready' | 'attention';

function packageStatus(item: PluginPackageView, diagnostics: Array<{ plugin: string; message: string }>): PluginStatus {
  if (diagnostics.some(diagnostic => diagnostic.plugin === item.name)) return 'attention';
  const serviceStatus = item.service?.status.status.toLowerCase();
  if (serviceStatus && ['crashed', 'failed', 'error', 'unavailable', 'blocked'].includes(serviceStatus)) return 'attention';
  return 'ready';
}

function sourceLabel(source: PluginPackageView['source'], scope: string) {
  if (typeof source === 'string' && source) return source;
  if (source && typeof source === 'object') return [source.kind, source.spec].filter(Boolean).join(' · ');
  return scope;
}

function SummaryGroup({ label, children }: { label: string; children: ReactNode }) {
  return <div className="rounded-md bg-muted p-2"><div className="text-caption font-semibold text-primary">{label}</div><div className="mt-1 text-caption text-secondary">{children}</div></div>;
}

function PluginPackageSummary({ item, status, diagnostics }: { item: PluginPackageView; status: PluginStatus; diagnostics: Array<{ plugin: string; message: string }> }) {
  const permissions = item.permissions;
  const permissionItems = permissions ? [
    ...permissions.effects,
    ...permissions.network.map(value => `network:${value}`),
    ...permissions.filesystem.map(value => `fs:${value}`),
    ...permissions.secrets.map(value => `secret:${value}`)
  ] : [];
  const credentialNames = Object.entries(item.credentialProviders ?? {}).map(([id, provider]) => provider.displayName ? `${provider.displayName} (${id})` : id);
  const serviceStatus = item.service ? `${item.service.mode} · ${item.service.status.status}` : '未声明服务';
  const packageDiagnostics = diagnostics.filter(diagnostic => diagnostic.plugin === item.name);
  return <>
    <div className="flex flex-wrap items-center gap-2"><strong>{item.name}</strong><Badge tone={status === 'ready' ? 'accent' : 'warning'}>{status === 'ready' ? '正常' : '需注意'}</Badge></div>
    <div className="mt-3 grid gap-2 sm:grid-cols-2">
      <SummaryGroup label="来源">{sourceLabel(item.source, item.scope)}</SummaryGroup>
      <SummaryGroup label="版本 / API">{item.version ?? '未声明版本'} · API {item.apiVersion}</SummaryGroup>
      <SummaryGroup label="权限">{permissionItems.length ? permissionItems.join('、') : '无额外权限声明'}</SummaryGroup>
      <SummaryGroup label="凭据">{credentialNames.length ? credentialNames.join('、') : '未声明凭据提供方'}</SummaryGroup>
      <SummaryGroup label="技能">{item.requiredSkills.length ? item.requiredSkills.join('、') : '未声明必需技能'}</SummaryGroup>
      <SummaryGroup label="服务状态">{serviceStatus}</SummaryGroup>
    </div>
    {packageDiagnostics.length > 0 && <p className="mt-2 text-caption text-danger">{packageDiagnostics.map(diagnostic => diagnostic.message).join('；')}</p>}
    {item.legacyGlobal.length ? <p className="mt-2 text-caption text-secondary">兼容能力：{item.legacyGlobal.join('、')}</p> : null}
    {item.capabilities?.length ? <p className="text-caption text-secondary">能力：{item.capabilities.join('、')}</p> : null}
  </>;
}

function PluginSlotPreview({ slot }: { slot: { id: string; slot: string; title: string; description?: string; elements: Array<Record<string, unknown>> } }) {
  return <section className="mt-3 rounded border border-default p-3" aria-label={`${slot.title}（${slot.slot}）`}>
    <div className="font-medium">{slot.title}</div>
    {slot.description && <p className="text-caption text-secondary">{slot.description}</p>}
    <div className="mt-2 space-y-2">
      {slot.elements.map((element, index) => {
        const kind = typeof element.kind === 'string' ? element.kind : 'unknown';
        if (kind === 'text') return <p key={index} className="text-caption">{typeof element.label === 'string' && <strong>{element.label}： </strong>}{typeof element.text === 'string' ? element.text : ''}</p>;
        if (kind === 'status') return <p key={index} role="status" className="text-caption"><strong>{typeof element.label === 'string' ? element.label : '状态'}： </strong>{typeof element.value === 'string' ? element.value : ''}</p>;
        if (kind === 'table') {
          const columns = Array.isArray(element.columns) ? element.columns.filter((value): value is string => typeof value === 'string') : [];
          const rows = Array.isArray(element.rows) ? element.rows.filter((row): row is string[] => Array.isArray(row) && row.every(value => typeof value === 'string')) : [];
          return <table key={index} className="w-full text-caption"><thead><tr>{columns.map(column => <th key={column} className="px-2 py-1 text-left">{column}</th>)}</tr></thead><tbody>{rows.map((row, rowIndex) => <tr key={rowIndex}>{row.map((value, valueIndex) => <td key={valueIndex} className="border-t border-default px-2 py-1">{value}</td>)}</tr>)}</tbody></table>;
        }
        if (kind === 'action') {
          const target = element.target && typeof element.target === 'object' ? element.target as Record<string, unknown> : {};
          const targetText = target.kind === 'command' && typeof target.command === 'string' ? `命令：${target.command}` : target.kind === 'tool' && typeof target.tool === 'string' ? `工具：${target.tool}` : '目标未声明';
          return <div key={index} className="flex items-center gap-2"><Button type="button" disabled title="插件动作需要在任务上下文中执行">{typeof element.label === 'string' ? element.label : '插件动作'}</Button><span className="text-caption text-secondary">{targetText} · 受限预览</span></div>;
        }
        return null;
      })}
    </div>
  </section>;
}

export function PluginBindingsPanel() {
  const queryClient = useQueryClient();
  const query = useQuery(pluginBindingsQuery());
  const [draft, setDraft] = useState<BindingDraft>(empty);
  const [statusFilter, setStatusFilter] = useState<'all' | PluginStatus>('all');
  const [copiedInstallCommand, setCopiedInstallCommand] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [target, setTarget] = useState<'bot' | 'group' | 'workspace'>('bot');
  const selected = query.data?.packages.find(item => item.name === draft.plugin);
  function submitBinding() {
    const submitted = draft;
    const submittedPackage = query.data?.packages.find(item => item.name === submitted.plugin);
    const config = { ...submitted.config };
    for (const [key, field] of Object.entries(submittedPackage?.configSchema ?? {})) {
      const value = config[key];
      if (typeof value !== 'string' || field.type === 'string') continue;
      if (!value) delete config[key];
      else if (field.type === 'number' || field.type === 'integer') config[key] = Number(value);
      else if (field.type === 'string_list') config[key] = parseList(value);
      else if (field.type === 'boolean') config[key] = value === 'true';
    }
    const input: SavePluginBinding = { ...submitted, config, skills: typeof submitted.skills === 'string' ? parseList(submitted.skills) : submitted.skills };
    save.mutate({ submitted, input });
  }
  const save = useMutation({
    mutationFn: ({ input }: { submitted: BindingDraft; input: SavePluginBinding }) => pluginBindingsApi.save(input),
    onSuccess: async ({ binding }, { submitted }) => {
      const sameTarget = (left: BindingDraft, right: BindingDraft) => left.plugin === right.plugin && left.botAppId === right.botAppId && left.chatId === right.chatId && left.workspaceRoot === right.workspaceRoot;
      if (draftRef.current === submitted) edit(binding);
      else setDraft(current => sameTarget(current, submitted) ? { ...current, expectedRevision: binding.revision } : current);
      await queryClient.invalidateQueries({ queryKey: queryKeys.pluginBindings() });
      setSaveSuccess(true);
    },
    onError: () => setSaveSuccess(false)
  });
  const preview = useMutation({ mutationFn: () => pluginBindingsApi.explain({ plugin: draft.plugin, botAppId: draft.botAppId, chatId: draft.chatId, cwd: draft.workspaceRoot }) });
  function edit(binding: PluginBinding) {
    setSaveSuccess(false);
    const { id: _id, revision, ...input } = binding;
    setDraft({ ...input, expectedRevision: revision });
    setTarget(binding.workspaceRoot ? 'workspace' : binding.chatId ? 'group' : 'bot');
    preview.reset();
  }
  if (query.isPending) return <Spinner />;
  if (query.error) return <Banner tone="danger">{query.error.message}</Banner>;
  const diagnostics = query.data?.diagnostics ?? [];
  const packages = query.data?.packages ?? [];
  const visiblePackages = packages.filter(item => statusFilter === 'all' || packageStatus(item, diagnostics) === statusFilter);
  const copyInstallCommand = async () => {
    const command = 'dutydeck plugin install ./my-plugin --yes';
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(command);
      setCopiedInstallCommand(true);
      window.setTimeout(() => setCopiedInstallCommand(false), 2000);
    } catch {
      setCopiedInstallCommand(false);
    }
  };
  return <div className="space-y-4">
    <h2 className="text-title font-semibold">插件与技能</h2>
    <p className="text-caption text-secondary">同一插件可供多个群或项目使用。群绑定优先于 Bot；Web 任务按原项目目录匹配。凭据只填写已有秘密引用，不填写密钥正文。</p>
    <Banner tone="info" role="alert"><strong>仅支持 CLI 安装，安装后回此处绑定。</strong><span className="ml-1">Web 设置不会自动安装插件。</span><div className="mt-2 flex flex-wrap items-center gap-2"><code className="rounded border border-default bg-surface px-2 py-1 text-caption">dutydeck plugin install ./my-plugin --yes</code><Button type="button" variant="secondary" onClick={copyInstallCommand}>{copiedInstallCommand ? '已复制安装命令' : '复制安装命令'}</Button></div></Banner>
    {!packages.length && <Banner tone="info">尚无已激活的插件。使用上面的 CLI 命令安装并激活插件后，回此处配置绑定。</Banner>}
    {packages.length > 0 && <Field label="已安装插件状态"><Select aria-label="插件状态筛选" value={statusFilter} onChange={event => setStatusFilter(event.target.value as typeof statusFilter)}><option value="all">全部状态（{packages.length}）</option><option value="ready">正常（{packages.filter(item => packageStatus(item, diagnostics) === 'ready').length}）</option><option value="attention">需注意（{packages.filter(item => packageStatus(item, diagnostics) === 'attention').length}）</option></Select></Field>}
    {packages.length > 0 && visiblePackages.length === 0 && <Banner tone="info">没有符合当前状态筛选的插件。</Banner>}
    {visiblePackages.map(item => <Card key={item.name} className="p-3"><PluginPackageSummary item={item} status={packageStatus(item, diagnostics)} diagnostics={diagnostics}/>{item.slots?.length ? <><p className="mt-3 text-caption text-secondary">Web 插槽（受限预览）：{item.slots.map(slot => `${slot.slot}:${slot.id}`).join('、')}</p>{item.slots.map(slot => <PluginSlotPreview key={`${slot.slot}:${slot.id}`} slot={slot}/>)}</> : null}</Card>)}
    {diagnostics.filter(item => !packages.some(pkg => pkg.name === item.plugin)).map((item, index) => <Banner key={index} tone="danger">{item.plugin}: {item.message}</Banner>)}
    <div className="flex flex-wrap gap-2">{query.data?.bindings.map(binding => <Button key={binding.id} onClick={() => edit(binding)}>{binding.plugin} · {binding.chatId ?? binding.botAppId ?? binding.workspaceRoot} · r{binding.revision}{binding.enabled ? '' : '（停用）'}</Button>)}<Button onClick={() => { setSaveSuccess(false); setDraft(empty()); setTarget('bot'); preview.reset(); }}>新建绑定</Button></div>
    <form className="space-y-3" onSubmit={event => { event.preventDefault(); submitBinding(); }}>
      <Field label="插件"><Select aria-label="插件" value={draft.plugin} onChange={event => { setSaveSuccess(false); setDraft({ ...empty(), plugin: event.target.value }); setTarget('bot'); }}><option value="">选择插件</option>{draft.plugin && !selected && <option value={draft.plugin}>{draft.plugin}（加载失败或未安装）</option>}{query.data?.packages.map(item => <option key={item.name} value={item.name}>{item.name}</option>)}</Select></Field>
      <Field label="绑定目标"><Select aria-label="绑定目标" value={target} onChange={event => { const next = event.target.value as typeof target; setTarget(next); setDraft({ ...draft, credentials: next === 'workspace' ? undefined : draft.credentials, botAppId: next === 'workspace' ? undefined : '', chatId: next === 'group' ? '' : undefined, workspaceRoot: next === 'workspace' ? '' : undefined, expectedRevision: 0 }); }}><option value="bot">Bot 默认</option><option value="group">指定群</option><option value="workspace">Web 项目目录</option></Select></Field>
      {target === 'workspace' ? <Field label="原项目绝对目录"><Input required aria-label="原项目绝对目录" value={draft.workspaceRoot ?? ''} onChange={event => setDraft({ ...draft, workspaceRoot: event.target.value, expectedRevision: 0 })}/></Field> : <Field label="Bot App ID"><Input required aria-label="Bot App ID" value={draft.botAppId ?? ''} onChange={event => setDraft({ ...draft, botAppId: event.target.value, expectedRevision: 0 })}/></Field>}
      {target === 'group' && <Field label="群 ID"><Input required aria-label="群 ID" value={draft.chatId ?? ''} onChange={event => setDraft({ ...draft, chatId: event.target.value, expectedRevision: 0 })}/></Field>}
      <label className="flex gap-2"><input type="checkbox" checked={draft.enabled} onChange={event => setDraft({ ...draft, enabled: event.target.checked })}/>启用此绑定</label>
      {Object.entries(selected?.configSchema ?? {}).map(([key, field]) => {
        const secret = field.type === 'secret';
        const value = secret ? draft.secrets[key] ?? '' : draft.config[key] ?? field.default ?? '';
        const update = (text: string) => {
          if (!secret) { setDraft({ ...draft, config: { ...draft.config, [key]: text } }); return; }
          const secrets = { ...draft.secrets };
          if (text) secrets[key] = text;
          else delete secrets[key];
          setDraft({ ...draft, secrets });
        };
        const choices = field.enum ?? (field.type === 'boolean' ? [true, false] : undefined);
        return <Field key={key} label={`${key}${field.required ? ' *' : ''}${secret ? '（秘密引用）' : ''}`} hint={field.description}>
          {choices ? <Select aria-label={key} value={String(value)} onChange={event => update(event.target.value)}><option value="">请选择</option>{choices.map(item => <option key={String(item)} value={String(item)}>{String(item)}</option>)}</Select> : <Input aria-label={key} required={field.required} value={Array.isArray(value) ? value.join(',') : String(value)} onChange={event => update(event.target.value)}/>}
        </Field>;
      })}
      {target !== 'workspace' && Object.entries(selected?.credentialProviders ?? {}).map(([id, provider]) => <CredentialPolicyFields key={id} provider={provider} value={draft.credentials?.[id]} onChange={policy => {
        const next = { ...draft.credentials };
        if (policy) next[id] = policy; else delete next[id];
        setDraft({ ...draft, credentials: Object.keys(next).length ? next : undefined });
      }}/>)}
      <Field label="额外必需技能（包名/技能名，以逗号分隔）"><Input aria-label="额外必需技能" value={String(draft.skills)} onChange={event => setDraft({ ...draft, skills: event.target.value })}/></Field>
      {save.error && <Banner tone="danger">{save.error.message}</Banner>}
      {saveSuccess && !save.error && <Banner tone="success" role="status">绑定已保存，下一次工具调用会按当前配置重新核对。</Banner>}
      <div className="flex gap-2"><Button type="submit" disabled={(!selected && draft.enabled) || save.isPending}>保存绑定</Button><Button type="button" disabled={!selected || preview.isPending} onClick={() => preview.mutate()}>解释已保存配置</Button></div>
    </form>
    {query.data.bindings.some(binding => binding.botAppId) && <GroupToolGrants {...query.data}/>}
    {preview.error && <Banner tone="danger">{preview.error.message}</Banner>}
    {preview.data && <ConfigurationSources explanation={{ sessionId: '', observedAt: '', tasks: [], sections: [{ phase: 'saved', title: '已保存插件配置来源', note: '查询时预览；每次工具调用重新解析并授权。完整会话与历史证据见任务详情的“配置来源”。配置和密钥正文不展示。', fields: (() => {
      const binding = preview.data.binding as { id: string; revision: number; config: Record<string, unknown>; secretKeys: string[] } | null;
      return binding ? [
        { key: 'binding', label: '选中的绑定', value: binding.id, status: 'recorded' as const, source: '原插件绑定解析器', revision: binding.revision },
        { key: 'config', label: '已解析配置字段', value: Object.keys(binding.config).join('、') || '无', status: 'recorded' as const, source: '原插件绑定解析器' },
        { key: 'secrets', label: '密钥字段', value: binding.secretKeys.join('、') || '无', status: 'recorded' as const, source: '秘密引用（正文不展示）' },
        { key: 'skills', label: '必需技能请求', value: ((preview.data.skills ?? []) as Array<{ ref: string }>).map(item => item.ref).join('、') || '无', status: 'recorded' as const, source: '绑定与插件声明（不等于已注入）' }
      ] : [{ key: 'binding', label: '选中的绑定', status: 'unset' as const, source: '原插件绑定解析器' }];
    })() }] }}/>}

  </div>;
}
