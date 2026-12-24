import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, Plus, Search, Trash2 } from 'lucide-react';
import { colleagueInputModes, groupRuleStartsScenarios, maxGroupRules, participationLevelLabels, participationLevels, type ColleagueInputMode, type GroupRuleOverview, type GroupRulesOverview, type LarkGroupRule, type ParticipationLevel, type ScenarioParam } from '@dutydeck/shared';
import { api, type LarkBotConfig } from '../../../api';
import { errorMessage } from '../../../lib/errors';
import { requestId } from '../../../lib/request-id';
import { groupRulePreviewQuery, groupRulesQuery, queryKeys } from '../../../queries';
import { botDetailFields } from '../../../settings/settings-search';
import { Badge, Banner, Button, Card, Field, IconButton, Input, Select, Textarea, type BadgeTone } from '../../../ui/primitives';
import { toastStore } from '../../../ui/useToasts';
import type { BotDraft } from '../../draft-store';
import { paramText, paramValue } from '../../groups/GroupDutySettings';
import { groupRuleProblem } from '../bot-draft';

const confirmationBadges: Record<GroupRuleOverview['confirmation']['state'], { tone: BadgeTone; label: string } | undefined> = {
  not_required: undefined,
  confirmed: { tone: 'success', label: '场景包已确认' },
  waiting: { tone: 'warning', label: '等负责人确认' },
  send_failed: { tone: 'danger', label: '确认卡没发出去' },
  owner_lost: { tone: 'danger', label: '场景包已停用' }
};
/** 与群聊页的单群设置共用同一套说法。 */
export const colleagueInputLabels: Record<ColleagueInputMode, string> = { direct: '照常进入任务或排队', adopt: '发起人采纳后才进入任务' };
const groupNames = (names: string[], count: number) => names.length ? `：${names.slice(0, 5).join('、')}${count > Math.min(5, names.length) ? ' 等' : ''}` : '';

/** 外部群是否响应，和按群名批量套用的规则。与页面其他设置共用一份草稿和底部的保存按钮。 */
export function GroupRulesSection({ activeBot, currentDraft, updateCurrentDraft }: {
  activeBot: LarkBotConfig;
  currentDraft: BotDraft;
  updateCurrentDraft: (patch: Partial<BotDraft>) => void;
}) {
  const rules = currentDraft.groupRules;
  const [openId, setOpenId] = useState<string>();
  const overview = useQuery({ ...groupRulesQuery(activeBot.appId), enabled: rules.length > 0 || Boolean(activeBot.groupRules?.length) });
  const setRules = (groupRules: LarkGroupRule[]) => updateCurrentDraft({ groupRules });
  const updateRule = (id: string, patch: Partial<LarkGroupRule>) => setRules(rules.map(rule => rule.id === id ? { ...rule, ...patch } : rule));
  const move = (index: number, offset: number) => {
    const next = [...rules];
    [next[index], next[index + offset]] = [next[index + offset]!, next[index]!];
    setRules(next);
  };
  const add = () => {
    const id = `rule-${requestId().slice(0, 8)}`;
    setRules([...rules, { id, name: '', match: '', enabled: true }]);
    setOpenId(id);
  };

  return (
    <Card padding="lg" className="space-y-4">
      <div>
        <h3 className="text-body font-semibold text-primary">外部群与群名规则</h3>
        <p className="mt-0.5 text-caption text-subtle">决定机器人在有其他租户成员的群里是否响应，以及按群名给一批群套用同样的设置。</p>
      </div>

      <Field htmlFor={botDetailFields.externalGroupAccess.anchor} label={botDetailFields.externalGroupAccess.label}
        hint="不响应时，外部群里的 @、续聊、按钮、表情、定时任务和委托都不执行；有人 @ 时每天最多说明一次。单个群可以在群聊页另行允许或关闭。">
        <Select value={currentDraft.externalGroupAccess} onChange={event => updateCurrentDraft({ externalGroupAccess: event.target.value as BotDraft['externalGroupAccess'] })}>
          <option value="deny">不响应（默认）</option>
          <option value="allow">允许响应</option>
        </Select>
      </Field>

      <Field htmlFor={botDetailFields.colleagueInput.anchor} label={botDetailFields.colleagueInput.label}
        hint="选「发起人采纳后」时，任务正在执行期间，发起人和管理员以外的人在同一话题里说的话先列在一张建议卡上，发起人点「采纳」才送进任务。单个群可以在群聊页另行设置，也可以由群名规则给出。">
        <Select value={currentDraft.colleagueInput} onChange={event => updateCurrentDraft({ colleagueInput: event.target.value as ColleagueInputMode })}>
          {colleagueInputModes.map(mode => <option key={mode} value={mode}>{colleagueInputLabels[mode]}{mode === 'direct' ? '（默认）' : ''}</option>)}
        </Select>
      </Field>

      <div id={botDetailFields.groupRules.anchor} tabIndex={-1} className="space-y-3 border-t border-subtle pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h4 className="text-body font-semibold text-primary">群名规则</h4>
            <p className="mt-0.5 text-caption text-subtle">从上往下只取第一条命中的。每一项按「本群自己设的、规则、机器人默认」的顺序取值；外部群不套规则，规则也不会让任何人多出权限。</p>
          </div>
          <Button variant="secondary" size="sm" disabled={rules.length >= maxGroupRules} onClick={add}><Plus size={13} className="mr-1" />添加规则</Button>
        </div>
        {activeBot.groupRulesError && <Banner tone="danger">{activeBot.groupRulesError}</Banner>}
        {overview.isError && <Banner tone="warning" action={{ label: '重试', onClick: () => void overview.refetch() }}>读取规则的生效情况失败：{errorMessage(overview.error)}</Banner>}
        {!rules.length && !activeBot.groupRulesError && <p className="rounded-md bg-muted p-4 text-center text-caption text-subtle">还没有规则。例如把「值班-*」的群都设成按需接话。</p>}
        <ol className="space-y-3">
          {rules.map((rule, index) => {
            const saved = activeBot.groupRules?.find(item => item.id === rule.id);
            const unchanged = JSON.stringify(saved) === JSON.stringify(rule);
            const status = unchanged ? overview.data?.rules.find(item => item.id === rule.id) : undefined;
            const badge = status && confirmationBadges[status.confirmation.state];
            const open = openId === rule.id;
            return (
              <li key={rule.id} className="space-y-3 rounded-md border border-subtle p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <strong className="truncate text-body font-semibold text-primary">{index + 1}. {rule.name || '未命名规则'}</strong>
                      {rule.match && <code className="text-caption text-secondary">{rule.match}</code>}
                      {!rule.enabled && <Badge>已停用</Badge>}
                      {!unchanged && <Badge tone="warning">未保存</Badge>}
                      {badge && <Badge tone={badge.tone}>{badge.label}</Badge>}
                    </div>
                    {status && <p className="mt-1 text-caption text-subtle">正在管 {status.matched.count} 个群{groupNames(status.matched.names, status.matched.count)}</p>}
                  </div>
                  <div className="flex items-center">
                    <IconButton label={`上移规则 ${index + 1}`} disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp size={15} /></IconButton>
                    <IconButton label={`下移规则 ${index + 1}`} disabled={index === rules.length - 1} onClick={() => move(index, 1)}><ArrowDown size={15} /></IconButton>
                    <IconButton label={`删除规则 ${index + 1}`} tone="danger" onClick={() => setRules(rules.filter(item => item.id !== rule.id))}><Trash2 size={15} /></IconButton>
                    <Button variant="ghost" size="sm" aria-expanded={open} onClick={() => setOpenId(open ? undefined : rule.id)}>{open ? '收起' : '编辑'}</Button>
                  </div>
                </div>
                {status && ['waiting', 'send_failed', 'owner_lost'].includes(status.confirmation.state)
                  && <Confirmation appId={activeBot.appId} ruleId={rule.id} confirmation={status.confirmation} />}
                {open && <RuleEditor appId={activeBot.appId} rule={rule} scenarios={overview.data?.scenarios ?? []} members={activeBot.allowedUsers} onChange={patch => updateRule(rule.id, patch)} />}
              </li>
            );
          })}
        </ol>
      </div>
    </Card>
  );
}

function Confirmation({ appId, ruleId, confirmation }: { appId: string; ruleId: string; confirmation: GroupRuleOverview['confirmation'] }) {
  const queryClient = useQueryClient();
  const resend = useMutation({
    mutationFn: () => api.resendGroupRuleConfirmation(appId, ruleId),
    onSuccess: result => toastStore.push(result.confirmation.state === 'send_failed'
      ? { kind: 'error', key: `rule-confirm-${ruleId}`, title: '确认卡没发出去', description: result.confirmation.message }
      : { kind: 'success', key: `rule-confirm-${ruleId}`, title: '确认卡已发给负责人' }),
    onError: error => toastStore.push({ kind: 'error', key: `rule-confirm-${ruleId}`, title: '确认卡没发出去', description: errorMessage(error) }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.groupRules(appId) })
  });
  return <Banner tone={confirmation.state === 'waiting' ? 'warning' : 'danger'}
    {...(confirmation.state === 'owner_lost' ? {} : { action: { label: '重发确认卡', busy: resend.isPending, onClick: () => resend.mutate() } })}>{confirmation.message}</Banner>;
}

function RuleEditor({ appId, rule, scenarios, members, onChange }: {
  appId: string;
  rule: LarkGroupRule;
  scenarios: GroupRulesOverview['scenarios'];
  members: LarkBotConfig['allowedUsers'];
  onChange(patch: Partial<LarkGroupRule>): void;
}) {
  const starts = groupRuleStartsScenarios(rule);
  const limit = (key: 'maxProactivePerHour' | 'maxDecisionsPerHour', label: string, max: number) => (
    <Field label={`${label}（0–${max}）`}>
      <Input type="number" min={0} max={max} placeholder="不设置" value={rule[key] ?? ''}
        onChange={event => onChange({ [key]: event.target.value === '' ? undefined : Math.min(max, Math.max(0, Math.trunc(Number(event.target.value) || 0))) })} />
    </Field>
  );
  const setScenario = (id: string, patch: Partial<NonNullable<LarkGroupRule['scenarios']>[string]>) =>
    onChange({ scenarios: { ...rule.scenarios, [id]: { enabled: false, params: {}, ...rule.scenarios?.[id], ...patch } } });
  // 规则里开着、但插件已经卸载的包也要列出来，否则关不掉。
  const missing = Object.keys(rule.scenarios ?? {}).filter(id => rule.scenarios![id]!.enabled && !scenarios.some(pack => pack.id === id));
  return (
    <div className="space-y-4 border-t border-subtle pt-3">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="规则名称" required><Input maxLength={60} value={rule.name} placeholder="例如：值班群" onChange={event => onChange({ name: event.target.value })} /></Field>
        <Field label="群名匹配" required hint="整个群名都要对上，不分大小写；* 代表任意多个字。">
          <Input maxLength={200} value={rule.match} placeholder="例如：值班-*" onChange={event => onChange({ match: event.target.value })} />
        </Field>
      </div>
      <MatchPreview appId={appId} match={rule.match} />
      <label className="flex items-center gap-2 text-caption text-primary">
        <input type="checkbox" checked={rule.enabled} onChange={event => onChange({ enabled: event.target.checked })} />启用这条规则
      </label>
      <Field label="接话方式" hint="留空的项不由规则决定，沿用机器人默认。">
        <Select value={rule.participation ?? ''} onChange={event => onChange({ participation: (event.target.value || undefined) as ParticipationLevel | undefined })}>
          <option value="">不设置</option>
          {participationLevels.map(level => <option key={level} value={level}>{participationLevelLabels[level]}</option>)}
        </Select>
      </Field>
      <Field label="任务执行中同事的话">
        <Select value={rule.colleagueInput ?? ''} onChange={event => onChange({ colleagueInput: (event.target.value || undefined) as ColleagueInputMode | undefined })}>
          <option value="">不设置</option>
          {colleagueInputModes.map(mode => <option key={mode} value={mode}>{colleagueInputLabels[mode]}</option>)}
        </Select>
      </Field>
      <Field label="群指令" hint="进入这些群的判定与任务提示词，最多 8000 字。">
        <Textarea rows={3} maxLength={8000} value={rule.instructions ?? ''} placeholder="不设置" onChange={event => onChange({ instructions: event.target.value || undefined })} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        {limit('maxProactivePerHour', '每小时主动发言上限', 60)}
        {limit('maxDecisionsPerHour', '每小时判定上限', 500)}
      </div>
      <Field label="向其他群共享这些群的内容" hint="只共享结论：同一个机器人在其他群里能查到这些群已完成任务的结论、日期和群名。加上近期消息：还能搜到这些群最近的聊天原文和跟进事项。外部群不会共享；单个群可以在群聊页另设。">
        <Select value={rule.shareConclusions ?? ''} onChange={event => onChange({ shareConclusions: (event.target.value || undefined) as LarkGroupRule['shareConclusions'] })}>
          <option value="">不设置</option>
          <option value="deny">不共享</option>
          <option value="allow">只共享结论</option>
          <option value="messages">共享结论和近期消息</option>
        </Select>
      </Field>
      <Field label="团队记忆" hint="开启后，这些群里成员说的内容会被整理，并能在同一机器人其他生效的群里被引用。不设置时跟随机器人设置；单个群可以在群聊页另设。外部群不会收集。">
        <Select value={rule.teamMemory ?? ''} onChange={event => onChange({ teamMemory: (event.target.value || undefined) as LarkGroupRule['teamMemory'] })}>
          <option value="">不设置</option>
          <option value="on">开</option>
          <option value="off">关</option>
        </Select>
      </Field>
      {(scenarios.length > 0 || missing.length > 0) && <fieldset className="space-y-3 border-t border-subtle pt-3">
        <legend className="sr-only">场景包</legend>
        <p className="text-caption text-subtle">场景包会自动起任务，以负责人的名义执行。保存后机器人私聊负责人，对方点了确认才生效；匹配、场景或参数改动后要重新确认。</p>
        {scenarios.map(pack => {
          const current = rule.scenarios?.[pack.id];
          return <div key={pack.id} className="space-y-2">
            <label className="flex items-start gap-2">
              <input type="checkbox" className="mt-0.5" checked={current?.enabled ?? false} onChange={event => setScenario(pack.id, { enabled: event.target.checked })} />
              <span><span className="block text-caption font-semibold text-primary">{pack.title}</span><span className="block text-meta text-subtle">{pack.description}</span></span>
            </label>
            {current?.enabled && <div className="grid gap-3 pl-6 sm:grid-cols-2">
              {Object.entries(pack.params).map(([name, param]) => <ParamField key={name} param={param} value={current.params[name]} onChange={value => setScenario(pack.id, { params: { ...current.params, [name]: value } })} />)}
            </div>}
          </div>;
        })}
        {missing.map(id => <label key={id} className="flex items-center gap-2 text-caption text-warning">
          <input type="checkbox" checked onChange={() => setScenario(id, { enabled: false })} />场景包 {id} 已不可用，请取消勾选
        </label>)}
      </fieldset>}
      {(starts || rule.owner) && <OwnerField appId={appId} required={starts} owner={rule.owner} members={members} onChange={owner => onChange({ owner })} />}
      {groupRuleProblem(rule) && <p role="status" className="text-caption text-warning">{groupRuleProblem(rule)}</p>}
    </div>
  );
}

/** 输入时保留原文：边输入边拆成列表会吃掉刚敲的逗号。 */
function ParamField({ param, value, onChange }: { param: ScenarioParam; value: unknown; onChange(value: unknown): void }) {
  const [text, setText] = useState(() => paramText(param, value));
  return <Field label={param.label} {...(param.hint ? { hint: param.hint } : {})}>
    <Input {...(param.type === 'integer' ? { type: 'number', min: param.min, max: param.max } : param.type === 'bot_list' ? { placeholder: 'cli_xxx' } : {})}
      value={text} onChange={event => { setText(event.target.value); onChange(paramValue(param, event.target.value, value)); }} />
  </Field>;
}

function MatchPreview({ appId, match }: { appId: string; match: string }) {
  const [settled, setSettled] = useState(match.trim());
  useEffect(() => { const timer = setTimeout(() => setSettled(match.trim()), 400); return () => clearTimeout(timer); }, [match]);
  const preview = useQuery({ ...groupRulePreviewQuery(appId, settled), enabled: Boolean(settled) });
  if (!settled) return null;
  if (preview.isError) return <p role="status" className="text-caption text-danger">预览失败：{errorMessage(preview.error)}</p>;
  if (!preview.data || settled !== match.trim()) return <p role="status" className="text-caption text-subtle">正在查看会命中哪些群…</p>;
  const { count, names, total, external, unknown } = preview.data;
  return <p role="status" className="text-caption text-secondary">
    现在会命中 {count} 个群{groupNames(names, count)}（已知 {total} 个群）。
    {external > 0 && `另有 ${external} 个外部群名字相符，不套规则。`}
    {unknown > 0 && `另有 ${unknown} 个群还没确认是不是外部群，确认前不套规则；可以到群聊页同步一次。`}
  </p>;
}

function OwnerField({ appId, required, owner, members, onChange }: { appId: string; required: boolean; owner: LarkGroupRule['owner']; members: LarkBotConfig['allowedUsers']; onChange(owner: LarkGroupRule['owner']): void }) {
  const [name, setName] = useState('');
  const find = useMutation({
    mutationFn: async (value: string) => members.find(member => member.name === value) ?? (await api.findGroupRuleOwner(appId, value)).owner,
    onSuccess: ({ openId, name: found }) => { onChange({ openId, ...(found ? { name: found } : {}) }); setName(''); }
  });
  return <div className="space-y-2">
    <Field label="负责人" required={required} hint={owner ? `当前负责人：${owner.name || owner.openId}` : '填飞书姓名后点查找；对方要和机器人在同一个群里。'} {...(find.isError ? { error: errorMessage(find.error) } : {})}>
      <Input value={name} list={`owners-${appId}`} placeholder={owner ? '换一位负责人' : '负责人姓名'} onChange={event => { setName(event.target.value); find.reset(); }} />
    </Field>
    <datalist id={`owners-${appId}`}>{members.map(member => <option key={member.openId} value={member.name} />)}</datalist>
    <Button variant="secondary" size="sm" disabled={!name.trim()} loading={find.isPending} onClick={() => find.mutate(name.trim())}><Search size={13} className="mr-1" />查找并设为负责人</Button>
  </div>;
}
