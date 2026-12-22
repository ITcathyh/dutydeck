import { useState } from 'react';
import type { CredentialOperationIdentity, CredentialPolicy } from '@dutydeck/shared';
import type { CredentialProviderView } from '../api';
import { Banner, Field, Input, Select } from '../ui/primitives';

const identities: Record<CredentialOperationIdentity, string> = { bot: '机器人账号', requester: '请求人本人', owner: '机器主人（下方预设范围，免确认）', delegate: '授权人（须本人确认，会到期）' };
const items = (text: string) => text.split(/[\s,，]+/).filter(Boolean);
/** 保留正在输入的空格和逗号，值随输入更新；外部换了绑定时改用新值。 */
function ListInput({ label, value, required, onChange }: { label: string; value: string[]; required?: boolean; onChange(value: string[]): void }) {
  const [text, setText] = useState(value.join(' '));
  return <Input aria-label={label} required={required} value={items(text).join(' ') === value.join(' ') ? text : value.join(' ')} onChange={event => { setText(event.target.value); onChange(items(event.target.value)); }}/>;
}
/** 默认只开放读取；写入和高危操作都要逐项选择。 */
const initial = (provider: CredentialProviderView): CredentialPolicy => ({ operations: Object.fromEntries(Object.entries(provider.operations ?? {}).filter(([, item]) => item.kind === 'read').map(([id]) => [id, 'bot'])) });

/** 一个外部系统的身份规则：每类操作固定用一种身份，机器主人的范围保存即生效。 */
export function CredentialPolicyFields({ provider, value, onChange }: { provider: CredentialProviderView; value?: CredentialPolicy; onChange(value: CredentialPolicy | undefined): void }) {
  const operations = Object.entries(provider.operations ?? {});
  if (!operations.length) return null;
  const owner = value?.owner;
  const setOwner = (patch: Partial<NonNullable<CredentialPolicy['owner']>>) => { if (value) onChange({ ...value, owner: { enabled: true, openId: '', resources: [], allowAutomated: false, ...owner, ...patch } }); };
  const setIdentity = (id: string, identity: string) => {
    if (!value) return;
    const next = { ...value.operations };
    if (identity) next[id] = identity as CredentialOperationIdentity; else delete next[id];
    const { owner: _owner, ...rest } = value;
    onChange({ ...rest, operations: next, ...(Object.values(next).includes('owner') ? { owner: owner ?? { enabled: true, openId: '', resources: [], allowAutomated: false } } : {}) });
  };
  return <fieldset className="space-y-3 rounded border border-default p-3" aria-label={`${provider.displayName}的身份规则`}>
    <legend className="px-1 font-medium">{provider.displayName}：用谁的身份</legend>
    <label className="flex gap-2"><input type="checkbox" checked={Boolean(value)} onChange={event => onChange(event.target.checked ? initial(provider) : undefined)}/>按操作指定身份，并由 Dutydeck 解析和执行命令</label>
    {value && <>
      <p className="text-caption text-secondary">没有选身份的操作一律拒绝。每类操作只用选定的身份，失败时不会换成别的。能给机器人账号开权限时，优先用机器人账号。</p>
      {operations.map(([id, item]) => <Field key={id} label={`${item.label}${item.kind === 'restricted' ? '（高危）' : ''}`}><Select aria-label={`${item.label}用谁的身份`} value={value.operations[id] ?? ''} onChange={event => setIdentity(id, event.target.value)}><option value="">不开放</option>{Object.entries(identities).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</Select></Field>)}
      {owner && <>
        <Banner tone="warning">保存后，能使用这个机器人的人都可以让它用机器主人的登录，对下面的资源执行上面选定的操作，不会再逐次确认。</Banner>
        <label className="flex gap-2"><input type="checkbox" checked={owner.enabled} onChange={event => setOwner({ enabled: event.target.checked })}/>启用机器主人代写</label>
        <Field label="机器主人的 open_id" hint="在这个机器人下的 open_id，用于审计、结果卡，以及登录失效时私信说明。"><Input aria-label="机器主人的 open_id" required value={owner.openId} onChange={event => setOwner({ openId: event.target.value.trim() })}/></Field>
        <Field label="可代写的资源" hint="逐个填写唯一标识，用空格分隔。不支持网址和通配符。"><ListInput label="可代写的资源" required value={owner.resources} onChange={resources => setOwner({ resources })}/></Field>
        <Field label="只允许这些群触发" hint="填群 ID，用空格分隔。留空表示沿用机器人现有的使用范围。"><ListInput label="只允许这些群触发" value={owner.chats ?? []} onChange={chats => setOwner({ chats: chats.length ? chats : undefined })}/></Field>
        <label className="flex gap-2"><input type="checkbox" checked={owner.allowAutomated} onChange={event => setOwner({ allowAutomated: event.target.checked })}/>允许定时任务和其他机器人触发</label>
      </>}
    </>}
  </fieldset>;
}
