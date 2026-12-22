import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { botAdminAbilities, type AddBotAdminInput, type BotAdmin } from '@dutydeck/shared';
import { api, type LarkBotConfig, type ManagedGroup } from '../../../api';
import { errorMessage } from '../../../lib/errors';
import { botAdminsQuery, groupMembersQuery, queryKeys } from '../../../queries';
import { botDetailFields } from '../../../settings/settings-search';
import { ConfirmDialog } from '../../../ui/ConfirmDialog';
import { Badge, Banner, Button, Card, Field, IconButton, Input, Select } from '../../../ui/primitives';
import { toastStore } from '../../../ui/useToasts';

const adminName = (admin: BotAdmin) => admin.name ?? admin.openId ?? '未知成员';

/** 机器人管理员名单：添加和移除各自立即保存，不走页面底部的保存按钮。 */
export function BotAdminsSection({ activeBot, botGroups }: { activeBot: LarkBotConfig; botGroups: ManagedGroup[] }) {
  const { appId } = activeBot;
  const client = useQueryClient();
  const { data, error, isPending } = useQuery(botAdminsQuery(appId));
  const [user, setUser] = useState('');
  const [highRisk, setHighRisk] = useState(false);
  const [chatId, setChatId] = useState('');
  const [removing, setRemoving] = useState<BotAdmin>();
  const members = useQuery({ ...groupMembersQuery(appId, chatId), enabled: Boolean(chatId) });
  const settle = () => client.invalidateQueries({ queryKey: queryKeys.botAdmins(appId) });
  const add = useMutation({
    mutationFn: (input: AddBotAdminInput) => api.addBotAdmin(appId, input),
    onSuccess: ({ added, admin }, input) => {
      if (!input.expectedRevision) { setUser(''); setHighRisk(false); }
      toastStore.push({ kind: added || input.highRisk ? 'success' : 'info', title: added ? `已把${adminName(admin)}设为机器人管理员。` : input.highRisk ? `${adminName(admin)}可以批准高风险操作和记住工作区审批了。` : `${adminName(admin)}已经是机器人管理员。` });
    },
    onSettled: settle
  });
  const remove = useMutation({
    mutationFn: (admin: BotAdmin) => api.removeBotAdmin(appId, admin.principalId, admin.revision),
    onSuccess: (_result, admin) => { setRemoving(undefined); toastStore.push({ kind: 'success', title: `已移除${adminName(admin)}，立即生效。` }); },
    onSettled: settle
  });
  const admins = data?.admins ?? [];
  const known = new Map([...(activeBot.allowedUsers ?? []), ...(activeBot.highRiskAllowedUsers ?? []), ...(members.data?.members ?? [])].map(person => [person.openId, person.name || person.openId]));
  for (const admin of admins) if (admin.openId) known.delete(admin.openId);

  return (
    <Card padding="lg" className="space-y-4">
      <div id={botDetailFields.botAdmins.anchor} tabIndex={-1}>
        <h3 className="text-body font-semibold text-primary">{botDetailFields.botAdmins.label}</h3>
        <p className="mt-0.5 text-caption text-subtle">管理员可以在机器人所在、并且自己也在的群里{botAdminAbilities}。批准高风险操作和记住工作区审批要另外允许；机器人设置了高危名单时，被强制风控拦下的命令仍只由名单里的人批准。添加和移除立即生效。</p>
      </div>

      {error && <Banner tone="danger">{errorMessage(error)}</Banner>}
      {isPending && <p className="text-caption text-subtle">正在读取管理员名单…</p>}
      {data && !data.managed && <Banner tone="info">这个机器人还没有接入群管理，目前按成员白名单判断谁能执行管理操作。在群聊页同步群聊之后，可以在这里设置管理员。</Banner>}
      {data?.managed && <>
        {admins.length === 0
          ? <Banner tone="warning" title="还没有管理员">在飞书里没有人能以管理员身份{botAdminAbilities}，也没有人能记住工作区审批。</Banner>
          : <ul className="divide-y divide-subtle rounded-md border border-subtle bg-surface">
            {admins.map(admin => <li key={admin.principalId} className="flex items-center justify-between gap-2 p-3">
              <div className="min-w-0 flex-1">
                <strong className="block truncate text-caption font-semibold text-primary">{adminName(admin)}</strong>
                <div className="mt-0.5 flex flex-wrap gap-x-2 text-meta text-subtle">
                  {admin.openId && <span className="break-all font-mono">{admin.openId}</span>}
                  {admin.expiresAt && <span>有效期到 {new Date(admin.expiresAt).toLocaleString()}</span>}
                </div>
              </div>
              {admin.highRisk ? <Badge>可批准高风险操作</Badge>
                : admin.openId && <Button variant="secondary" size="sm" disabled={add.isPending} aria-label={`允许 ${adminName(admin)} 批准高风险操作`} onClick={() => add.mutate({ user: admin.openId!, highRisk: true, expectedRevision: admin.revision })}>允许批准高风险操作</Button>}
              <IconButton label={`移除管理员 ${adminName(admin)}`} onClick={() => { remove.reset(); setRemoving(admin); }}><Trash2 size={15} /></IconButton>
            </li>)}
          </ul>}

        <form className="space-y-3 border-t border-subtle pt-4" onSubmit={event => { event.preventDefault(); if (user.trim()) add.mutate({ user: user.trim(), highRisk }); }}>
          <div className="grid gap-3 md:grid-cols-2">
            <Field label="从哪个群里选" hint="不选群时，只列出成员白名单里的人。">
              <Select value={chatId} onChange={event => setChatId(event.target.value)}>
                <option value="">不选群</option>
                {botGroups.map(group => <option key={group.key} value={group.chatId}>{group.name}</option>)}
              </Select>
            </Field>
            <Field label="选择已知的人" {...(members.error && chatId ? { error: errorMessage(members.error) } : {})}>
              <Select value={known.has(user) ? user : ''} disabled={!known.size} onChange={event => setUser(event.target.value)}>
                <option value="">{chatId && members.isFetching ? '正在读取群成员…' : known.size ? '请选择' : '没有可选的人'}</option>
                {[...known].map(([openId, name]) => <option key={openId} value={openId}>{name}</option>)}
              </Select>
            </Field>
          </div>
          <Field label="open_id 或邮箱" hint="open_id 必须来自这个机器人的飞书应用；邮箱要写全。" {...(add.error ? { error: errorMessage(add.error) } : {})}>
            <Input value={user} placeholder="ou_… 或 name@example.com" onChange={event => { add.reset(); setUser(event.target.value); }} />
          </Field>
          <label className="flex items-start gap-2 text-caption"><input type="checkbox" className="mt-0.5" checked={highRisk} onChange={event => setHighRisk(event.target.checked)} />同时允许批准高风险操作和记住工作区审批。要收回时，先移除再重新添加。</label>
          <Button type="submit" size="sm" loading={add.isPending} disabled={!user.trim()}>添加管理员</Button>
        </form>
      </>}

      <ConfirmDialog
        open={Boolean(removing)}
        tone="danger"
        title={`移除管理员${removing ? ` ${adminName(removing)}` : ''}？`}
        description={admins.length === 1 ? `这是最后一名管理员。移除后立即生效，在飞书里没有人能以管理员身份${botAdminAbilities}。` : '移除后立即生效，这个人的下一次点击或命令就不再按管理员处理。单独给过的群授权不受影响。'}
        confirmLabel="确认移除"
        busy={remove.isPending}
        {...(remove.error ? { error: errorMessage(remove.error) } : {})}
        onCancel={() => setRemoving(undefined)}
        onConfirm={() => { if (removing) remove.mutate(removing); }}
      />
    </Card>
  );
}
