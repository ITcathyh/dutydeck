import { useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { approverRoles, toolCategories, toolCategoryLabels, type ApproverRole } from '@dutydeck/shared';
import { roleProfileAgentsQuery, roleProfilesQuery } from '../../../queries';
import { botDetailFields } from '../../../settings/settings-search';
import type { LarkBotConfig } from '../../../api';
import type { BotDraft } from '../../draft-store';
import { newApprovalRule, type ApprovalRuleDraft } from '../approval-rule-draft';
import { Banner, Button, Card, Field, Input, Select, Textarea } from '../../../ui/primitives';

const roleLabels: Record<ApproverRole, string> = {
  bot_admin: '机器人管理员',
  group_operator: '能处理任务的群成员',
  group_high_risk: '有本群高危授权的成员'
};

/** 绑定权限档案、选择拦不住时怎么办，以及按操作类别指定确认人。随机器人配置一起保存。 */
export function BoundarySection({ currentDraft, updateCurrentDraft, activeBot, routingAgentIds }: {
  currentDraft: BotDraft;
  updateCurrentDraft: (patch: Partial<BotDraft>) => void;
  activeBot: LarkBotConfig;
  routingAgentIds: string[];
}) {
  const bounded = Boolean(currentDraft.roleProfileId || currentDraft.approvalRules.length);
  const profiles = useQuery(roleProfilesQuery());
  const report = useQuery({ ...roleProfileAgentsQuery(currentDraft.workspace.trim()), enabled: bounded });
  const weak = (report.data?.agents ?? []).filter(agent => routingAgentIds.includes(agent.agentId) && agent.enforceable.length < toolCategories.length);
  const patchRule = (index: number, patch: Partial<ApprovalRuleDraft>) =>
    updateCurrentDraft({ approvalRules: currentDraft.approvalRules.map((rule, i) => i === index ? { ...rule, ...patch } : rule) });
  const known = [...new Map([...(activeBot.allowedUsers ?? []), ...(activeBot.highRiskAllowedUsers ?? [])].map(user => [user.openId, user])).values()];
  const rows = profiles.data?.profiles ?? [];

  return <Card padding="lg" className="space-y-4">
    <div>
      <h3 className="text-body font-semibold text-primary">职责边界与确认人</h3>
      <p className="mt-0.5 text-caption text-subtle">
        权限档案限定这个机器人能用的工具、命令和可写目录，没写明的一律拦下。不选档案、也不加确认规则时，行为和以前一样。
      </p>
    </div>
    <div className="grid gap-4 sm:grid-cols-2">
      <Field htmlFor={botDetailFields.roleProfileId.anchor} label={botDetailFields.roleProfileId.label} hint={profiles.isError ? '读取权限档案失败；安装管理员登录后才能选择。' : '档案在「设置 → 飞书 Bot」里维护，可以多个机器人共用。'}>
        <Select value={currentDraft.roleProfileId} onChange={event => updateCurrentDraft({ roleProfileId: event.target.value })}>
          <option value="">不限制</option>
          {currentDraft.roleProfileId && !rows.some(row => row.id === currentDraft.roleProfileId) && <option value={currentDraft.roleProfileId}>{currentDraft.roleProfileId}{profiles.isSuccess ? '（已不存在）' : ''}</option>}
          {rows.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        </Select>
      </Field>
      <Field htmlFor={botDetailFields.roleProfileEnforcement.anchor} label={botDetailFields.roleProfileEnforcement.label} hint="有些 Agent 没有可靠的执行前拦截。">
        <Select value={currentDraft.roleProfileEnforcement} onChange={event => updateCurrentDraft({ roleProfileEnforcement: event.target.value as BotDraft['roleProfileEnforcement'] })}>
          <option value="strict">不启动，并说明原因</option>
          <option value="prompt">仍然启动，仅提示词约束</option>
        </Select>
      </Field>
    </div>
    {bounded && weak.length > 0 && <Banner tone="warning" title={currentDraft.roleProfileEnforcement === 'prompt' ? '下列 Agent 的部分限制只写在提示词里，可能被绕过' : '下列 Agent 拦不全，档案要求拦下的能力它做不到时不会启动'}>
      <ul>{weak.map(agent => <li key={agent.agentId}>{agent.name}：拦不住{toolCategories.filter(category => !agent.enforceable.includes(category)).map(category => toolCategoryLabels[category]).join('、')}。{agent.note}</li>)}</ul>
    </Banner>}

    <div id={botDetailFields.approvalRules.anchor} tabIndex={-1} className="space-y-3 border-t border-subtle pt-4">
      <div>
        <h4 className="text-body font-semibold text-primary">{botDetailFields.approvalRules.label}</h4>
        <p className="mt-0.5 text-caption text-subtle">命中的操作先不执行，机器人把确认卡私聊发给这里指定的人，批准后只放行这一次。没有命中任何规则的高危操作仍按「权限与风险控制」处理。</p>
      </div>
      {currentDraft.approvalRules.map((rule, index) => {
        const name = rule.category.name || `规则 ${index + 1}`;
        return <fieldset key={index} aria-label={name} className="space-y-3 rounded-md border border-subtle p-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="类别名称" hint="显示在确认卡上。"><Input value={rule.category.name} placeholder="例如：删除记录" onChange={event => patchRule(index, { category: { ...rule.category, name: event.target.value } })}/></Field>
            <Field label="类别编号" hint="小写字母、数字和连字符。插件按这个编号声明操作类别，外部系统的操作编号相同时也由这条规则管。"><Input className="font-mono" value={rule.category.id} placeholder="例如：delete-records" onChange={event => patchRule(index, { category: { ...rule.category, id: event.target.value } })}/></Field>
            <Field label="属于这一类的命令" hint="每行一条，写程序和子命令。"><Textarea rows={2} className="font-mono" value={rule.commands} placeholder="kubectl delete" onChange={event => patchRule(index, { commands: event.target.value })}/></Field>
            <Field label="属于这一类的工具" hint="每行一个 MCP 工具名或插件工具编号；插件已声明类别时不用写。"><Textarea rows={2} className="font-mono" value={rule.tools} placeholder="mcp__records__delete" onChange={event => patchRule(index, { tools: event.target.value })}/></Field>
          </div>
          <Field label="确认人" hint="每行一位：飞书 open_id，后面可以空格加姓名。"><Textarea rows={2} className="font-mono" value={rule.users} placeholder="ou_xxx 姓名" onChange={event => patchRule(index, { users: event.target.value })}/></Field>
          {known.some(user => !rule.users.includes(user.openId)) && <div className="flex flex-wrap gap-2">{known.filter(user => !rule.users.includes(user.openId)).map(user =>
            <Button key={user.openId} size="sm" variant="ghost" onClick={() => patchRule(index, { users: `${rule.users.trimEnd()}\n${user.openId} ${user.name}`.trim() })}>加上 {user.name || user.openId}</Button>)}</div>}
          <div className="flex flex-wrap gap-4 text-caption">{approverRoles.map(role => <label key={role} className="flex items-center gap-2">
            <input type="checkbox" checked={rule.roles.includes(role)} onChange={event => patchRule(index, { roles: event.target.checked ? [...rule.roles, role] : rule.roles.filter(item => item !== role) })}/>{roleLabels[role]}也能确认
          </label>)}
            <label className="flex items-center gap-2"><input type="checkbox" checked={rule.allowSelfApproval} onChange={event => patchRule(index, { allowSelfApproval: event.target.checked })}/>发起人或中途补充的人是确认人时，可以批准自己提出的操作</label>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="最多等多久（分钟）"><Input type="number" min={1} max={1440} value={rule.timeoutMinutes} onChange={event => patchRule(index, { timeoutMinutes: event.target.value })}/></Field>
            <Field label="到时间没人处理"><Select value={rule.onTimeout} onChange={event => patchRule(index, { onTimeout: event.target.value as ApprovalRuleDraft['onTimeout'] })}>
              <option value="reject">拒绝</option>
              <option value="approve">自动放行</option>
            </Select></Field>
          </div>
          <Button size="sm" variant="secondary" aria-label={`删除 ${name}`} onClick={() => updateCurrentDraft({ approvalRules: currentDraft.approvalRules.filter((_, i) => i !== index) })}>删除这条规则</Button>
        </fieldset>;
      })}
      <Button variant="secondary" icon={<Plus size={14}/>} onClick={() => updateCurrentDraft({ approvalRules: [...currentDraft.approvalRules, newApprovalRule()] })}>添加确认规则</Button>
    </div>
  </Card>;
}
