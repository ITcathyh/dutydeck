import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { colleagueInputModes, groupRuleFieldLabels, type ColleagueInputMode, type ConclusionSharing, type TeamMemoryMode, type GroupRuleField, type GroupRuleFieldStatus, type UpdateLarkGroupOptions } from '@dutydeck/shared';
import { api, type CollaborationScenario, type LarkBotConfig, type ManagedGroupBot } from '../../api';
import { errorMessage } from '../../lib/errors';
import { collaborationQuery, queryKeys } from '../../queries';
import { Badge, Banner, Card, Field, Select } from '../../ui/primitives';
import { toastStore } from '../../ui/useToasts';
import { colleagueInputLabels } from '../bots/sections/GroupRulesSection';

const externalText = { internal: '内部群', external: '外部群', unknown: '还没确认是不是外部群' } as const;
const sourceText = { group: '本群自己设的', rule: '来自规则', bot: '机器人默认' } as const;
const memorySourceText = { group: '本群自己设的', rule: '群名规则', bot: '机器人设置' } as const;
const fieldLabel = (field: GroupRuleField, scenarios: CollaborationScenario[]) => field.startsWith('scenario:')
  ? scenarios.find(item => `scenario:${item.id}` === field)?.title ?? field.slice('scenario:'.length)
  : groupRuleFieldLabels[field as keyof typeof groupRuleFieldLabels];

/** 任务执行中，发起人以外的人说的话怎么处理。与下面的外部群、规则一样立即生效。 */
function ColleagueInput({ status, disabled, onChoose }: { status: NonNullable<ManagedGroupBot['colleagueInput']>; disabled: boolean; onChoose(value: 'inherit' | ColleagueInputMode): void }) {
  return <Card padding="md">
    <Field label="任务执行中同事的话" hint="选「发起人采纳后」时，发起人和管理员以外的人在任务话题里说的话先列在建议卡上，发起人点「采纳」才送进任务。">
      <Select value={status.override ?? 'inherit'} disabled={disabled} onChange={event => onChoose(event.target.value as 'inherit' | ColleagueInputMode)}>
        <option value="inherit">跟随规则或机器人设置{status.override ? '' : `（现在是：${colleagueInputLabels[status.effective]}）`}</option>
        {colleagueInputModes.map(mode => <option key={mode} value={mode}>{colleagueInputLabels[mode]}</option>)}
      </Select>
    </Field>
  </Card>;
}

/** 本群是不是外部群、命中哪条群名规则、每一项的值取自哪里。这里的选择立即生效，不经过页面底部的保存。 */
export function GroupScopeCard({ entry, chatId, botConfig }: { entry: ManagedGroupBot; chatId: string; botConfig: LarkBotConfig | undefined }) {
  const queryClient = useQueryClient();
  const { appId, external, conclusions, teamMemory } = entry;
  const overview = useQuery(collaborationQuery(appId, chatId));
  const update = useMutation({
    mutationFn: (body: UpdateLarkGroupOptions) => api.updateGroupOptions(appId, chatId, body),
    onSuccess: () => toastStore.push({ kind: 'success', key: `scope-${appId}-${chatId}`, title: '本群设置已更新' }),
    onError: error => toastStore.push({ kind: 'error', key: `scope-${appId}-${chatId}`, title: '没有改成', description: errorMessage(error) }),
    onSettled: () => Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.managementGroups() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.collaboration(appId, chatId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.teamMemory(appId) })
    ])
  });
  const rule = overview.data?.groupStatus?.rule ?? entry.rule;
  // 旧服务端不返回这几项；内部群又没有规则时没有需要说明的。
  const colleagueInput = overview.data?.groupStatus?.colleagueInput ?? entry.colleagueInput;
  const colleague = colleagueInput && <ColleagueInput status={colleagueInput} disabled={update.isPending} onChoose={value => update.mutate({ colleagueInput: value })} />;
  if (!external || external.state === 'internal' && !external.override && !rule && !conclusions && !teamMemory) return colleague ?? null;
  const scenarios = overview.data?.scenarios ?? [];
  const choose = (field: GroupRuleField, choice: string) => update.mutate({ ruleChoices: { [field]: choice as 'auto' | 'own' | 'rule' } });
  const shown = (rule?.fields ?? []).filter(item => item.field !== 'shareConclusions' && item.field !== 'teamMemory' && (item.inRule || item.source === 'group'));
  const fromRule = conclusions?.source === 'rule';
  // 旧的“用不用规则”选择会盖过下拉框里的值：单独列出来，改选任意一项都会清掉它。
  const memoryChoice = teamMemory && (teamMemory.override
    ? teamMemory.source === 'rule' && '按群名规则（本群选过）'
    : rule?.fields.find(item => item.field === 'teamMemory')?.choice === 'own' && '不用群名规则（本群选过）');
  return (<>
    {colleague}
    <Card padding="md" className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-body font-semibold text-primary">外部群、内容共享与群名规则</h3>
        <Badge tone={external.state === 'internal' ? 'neutral' : 'warning'}>{externalText[external.state]}</Badge>
        {external.denied && <Badge tone="danger">机器人在本群不响应</Badge>}
      </div>
      {external.state === 'unknown' && <Banner tone="warning">还没读到本群是不是外部群，暂按内部群处理，其他租户的人发消息会被拒绝，群名规则也暂不套用。请确认飞书应用有「获取群组信息」权限，再同步一次群聊。</Banner>}
      {(external.state !== 'internal' || external.override) && <Field label="作为外部群时" hint="只在本群有其他租户的成员时起作用。">
        <Select value={external.override ?? 'inherit'} disabled={update.isPending} onChange={event => update.mutate({ externalAccess: event.target.value as 'inherit' | 'deny' | 'allow' })}>
          <option value="inherit">跟随机器人设置（{botConfig?.externalGroupAccess === 'allow' ? '允许响应' : '不响应'}）</option>
          <option value="allow">允许在本群响应</option>
          <option value="deny">在本群不响应</option>
        </Select>
      </Field>}
      {conclusions && <Field label="向其他群共享本群内容" hint={external.state === 'internal'
        ? '只共享结论：同一个机器人在其他群里能查到本群已完成任务的结论、日期和群名，原话题链接只在本群里、或本群成员和机器人私聊时给。加上近期消息：其他群还能搜到本群最近的聊天原文和跟进事项。关闭后立即查不到。'
        : '外部群和还没确认的群不会共享任何内容，这里的设置在确认为内部群后才起作用。'}>
        <Select value={conclusions.override ?? 'inherit'} disabled={update.isPending} onChange={event => update.mutate({ shareConclusions: event.target.value as 'inherit' | ConclusionSharing })}>
          <option value="inherit">{fromRule ? '跟随群名规则' : '跟随群名规则，没有规则时不共享'}{!conclusions.override && `（现在${conclusions.messages ? '共享结论和近期消息' : conclusions.shared ? '只共享结论' : '不共享'}）`}</option>
          <option value="deny">不共享</option>
          <option value="allow">只共享结论</option>
          <option value="messages">共享结论和近期消息</option>
        </Select>
      </Field>}
      {teamMemory && <Field label="团队记忆" hint={`开启后，本群成员说的内容会被整理，并能在同一机器人其他生效的群里被引用（写明说话人和日期）。${external.state === 'internal'
        ? `现在${teamMemory.on ? '开启' : '关闭'}，取值来自${memorySourceText[teamMemory.source]}。`
        : external.state === 'external'
          ? '本群是外部群，不会收集，也读不到。'
          : '本群还没确认是不是外部群：团队记忆开着时，消息先存下来等核实，确认是内部群后才整理，一直确认不了的会丢弃。'}`}>
        <Select value={memoryChoice ? 'choice' : teamMemory.override ?? 'inherit'} disabled={update.isPending} onChange={event => update.mutate({ teamMemory: event.target.value as 'inherit' | TeamMemoryMode })}>
          {memoryChoice && <option value="choice" disabled>{memoryChoice}</option>}
          <option value="inherit">跟随规则或机器人设置</option>
          <option value="on">开</option>
          <option value="off">关</option>
        </Select>
      </Field>}
      {rule && <div className="space-y-2">
        <p className="text-caption text-secondary">{rule.rule ? <>命中群名规则「<strong>{rule.rule.name}</strong>」。</> : `没有套用群名规则。${rule.reason ?? ''}`}</p>
        {rule.rule && shown.length > 0 && <ul className="divide-y divide-subtle rounded-md border border-subtle">
          {shown.map(item => <RuleField key={item.field} item={item} label={fieldLabel(item.field, scenarios)} disabled={update.isPending} onChoose={choice => choose(item.field, choice)} />)}
        </ul>}
      </div>}
    </Card>
  </>);
}

function RuleField({ item, label, disabled, onChoose }: { item: GroupRuleFieldStatus; label: string; disabled: boolean; onChoose(choice: string): void }) {
  return <li className="flex flex-wrap items-center justify-between gap-2 p-2.5 text-caption">
    <div className="min-w-0 flex-1">
      <span className="font-medium text-primary">{label}</span>
      <span className="ml-2 text-subtle">{item.note ? '规则已给出，还没生效' : sourceText[item.source]}</span>
      {item.note && <p className="mt-0.5 text-warning">{item.note}</p>}
    </div>
    {item.inRule && <Select aria-label={`${label}用不用规则`} className="w-auto" value={item.choice ?? 'auto'} disabled={disabled} onChange={event => onChoose(event.target.value)}>
      <option value="auto">本群没设过就用规则</option>
      <option value="rule">总是用规则</option>
      <option value="own">不用规则</option>
    </Select>}
  </li>;
}
