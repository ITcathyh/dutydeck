import type { ApprovalRule } from '@dutydeck/shared';
import { linesOf } from '../../lib/lines';

/** 编辑中的确认规则。多行输入保留原文，保存时才拆成列表。 */
export type ApprovalRuleDraft = Omit<ApprovalRule, 'commands' | 'tools' | 'approvers' | 'timeoutMinutes'> & {
  commands: string;
  tools: string;
  /** 每行一位：open_id 后面可以空格加姓名。 */
  users: string;
  roles: ApprovalRule['approvers']['roles'];
  timeoutMinutes: string;
};

export const newApprovalRule = (): ApprovalRuleDraft => ({
  id: '', category: { id: '', name: '' }, commands: '', tools: '', users: '', roles: ['bot_admin'], allowSelfApproval: false, timeoutMinutes: '60', onTimeout: 'reject'
});

export const approvalRuleDraft = ({ approvers, ...rule }: ApprovalRule): ApprovalRuleDraft => ({
  ...rule,
  commands: rule.commands.join('\n'),
  tools: rule.tools.join('\n'),
  users: approvers.users.map(user => `${user.openId} ${user.name}`.trim()).join('\n'),
  roles: approvers.roles,
  timeoutMinutes: String(rule.timeoutMinutes)
});

export const approvalRuleFromDraft = ({ users, roles, ...draft }: ApprovalRuleDraft): ApprovalRule => ({
  ...draft,
  // 新规则与它的类别用同一个编号；已有规则保留原编号。
  id: draft.id || draft.category.id,
  commands: linesOf(draft.commands),
  tools: linesOf(draft.tools),
  approvers: { users: linesOf(users).map(line => { const [openId = '', ...name] = line.split(/\s+/); return { openId, name: name.join(' ') }; }), roles },
  timeoutMinutes: Number(draft.timeoutMinutes)
});
