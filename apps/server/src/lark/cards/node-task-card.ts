// 派给其他机器的任务卡：选机器、填表、进度、等待处理和结果都画在同一张卡上。
// 那台机器返回的文字都是不可信内容：先脱敏、缩短路径，再按纯文本或受限 Markdown 展示。按钮只带编号，做什么以记录为准。
import { larkFailureText } from './group-failure.js';
import { permissionDisplayText, type NodeAgent, type NodeSummary } from '@dutydeck/shared';
import { plainText } from '../../followup/checks.js';
import type { NodeChatNotice } from '../../nodes/chat-notices.js';
import { permissionScope, shownDirectory, shownText } from '../../nodes/chat-privacy.js';
import type { NodeChatAction, NodeChatTask, NodeChatView } from '../../nodes/chat-tasks.js';
import type { NodeWait } from '../../nodes/remote-session.js';
import { redactTraceText } from '../../platform/secret-redaction.js';
import { countCodePoints, markdownElement, takeCodePoints } from '../../bots/card/card-elements.js';
import type { LarkCardInput, LarkCardState } from '../api/types.js';
import { safeLarkWebUrl } from '../../bots/card/card-actions.js';
import { renderQuestionMarkdown } from './ask-markdown.js';
import { larkCardResultMarkdown } from './layout.js';
import { askChoiceText } from '../workflow/ask-cards.js';
import { agentMarkdownBody } from './trace-redact.js';

type Element = Record<string, any>;
const maxMachines = 20, maxChoices = 10, maxQuestion = 2_000;
const grey = (text: string) => `<font color='grey'>${text}</font>`;
const plain = (text: string) => ({ tag: 'plain_text', content: text });

const value = (task: NodeChatTask, action: NodeChatAction['action'], extra: Record<string, string> = {}) => ({ dutydeck_node: action, task: task.id, ...extra });
const button = (id: string, label: string, callback: Record<string, string>, type = 'default'): Element => ({
  tag: 'button', element_id: id, type, text: plain(label), behaviors: [{ type: 'callback', value: callback }] });
const row = (id: string, items: Element[]): Element => ({ tag: 'column_set', element_id: id, flex_mode: 'flow', horizontal_spacing: '8px', margin: '0px',
  columns: items.map(item => ({ tag: 'column', width: 'auto', elements: [item] })) });

/** 远端文字里的控制字符和双向排版符会让按钮显示成别的内容。 */
const safeLabel = (text: string, limit = 60) => plainText(redactTraceText(text).replace(/[\p{Cc}\p{Cf}]/gu, ' '), limit);
const remoteText = (text: string, task: NodeChatTask, limit: number) => plainText(shownText(redactTraceText(text), task), limit);

function machineElements(task: NodeChatTask, machines: NodeSummary[]): Element[] {
  if (!machines.length) return [markdownElement('node_empty', '还没有接入其他机器。管理员可以在主服务上运行 `dutydeck node invite` 签发口令，再到另一台机器上运行 `dutydeck node join`。')];
  const items = machines.slice(0, maxMachines).flatMap((machine, index): Element[] => {
    const usable = machine.info?.allow.includes('tasks');
    const directories = (machine.info?.directories ?? []).slice(0, 5).map(path => safeLabel(shownDirectory(path, task), 120)).join('、');
    return [markdownElement(`node_machine_${index}`, `**${safeLabel(machine.name, 80)}**　${machine.online ? "<font color='green'>在线</font>" : grey('离线')}${directories ? `\n目录：${directories}` : ''}${usable ? '' : `\n${grey('没有开放新建任务，只能在 Web 查看')}`}`),
      ...(usable ? [button(`node_pick_${index}`, machine.online ? '选这台' : '选这台（离线，等它上线）', value(task, 'pick', { node: machine.id }))] : [])];
  });
  return [...items, ...(machines.length > maxMachines ? [markdownElement('node_more', grey(`另有 ${machines.length - maxMachines} 台没有列出，可以用 /node <机器> 直接指定。`))] : []),
    row('node_draft_actions', [button('node_refresh', '刷新', value(task, 'machines')), button('node_cancel', '取消', value(task, 'cancel'), 'text')])];
}

/** 同名目录在群里只差上级路径，加序号区分。 */
function directoryLabels(task: NodeChatTask): string[] {
  const names = (task.options?.directories ?? []).map(path => safeLabel(shownDirectory(path, task), 90)), seen = new Map<string, number>();
  return names.map(name => {
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return count > 1 ? `${name}（${count}）` : name;
  });
}
const agentLabel = (agent: NodeAgent) => `${safeLabel(agent.name)}${agent.permissionMode === 'full-trust' ? '（完全信任，不逐项确认）' : ''}`;

function formElements(task: NodeChatTask, online: boolean): Element[] {
  const options = task.options!, labels = directoryLabels(task);
  const select = (name: string, placeholder: string, items: string[], initial: number): Element => ({ tag: 'select_static', element_id: `node_${name}`, name, placeholder: plain(placeholder), required: true,
    options: items.map((label, index) => ({ text: plain(label), value: String(index) })), ...(initial >= 0 ? { initial_option: String(initial) } : {}) });
  const directory = task.cwd ? options.directories.indexOf(task.cwd) : options.directories.length === 1 ? 0 : -1;
  const agent = task.agentId ? options.agents.findIndex(item => item.id === task.agentId) : options.agents.length === 1 ? 0 : -1;
  const submit = online ? '派过去' : '等它上线后开始';
  return [...(options.agents.length ? [{ tag: 'form', element_id: 'node_form', name: `node_form_${task.nodeId}`, direction: 'vertical', vertical_spacing: '8px', margin: '0px', elements: [
    markdownElement('node_directory_label', '在哪个目录里工作'), select('directory', '选择目录', labels, directory),
    markdownElement('node_agent_label', '交给哪个 Agent'), select('agent', '选择 Agent', options.agents.slice(0, 50).map(agentLabel), agent),
    ...(task.prompt ? [] : [{ tag: 'input', element_id: 'node_prompt', name: 'prompt', input_type: 'multiline_text', max_length: 1000, required: true, placeholder: plain('要交给那台机器的任务') }]),
    { tag: 'button', element_id: 'node_submit', name: 'node_submit', type: 'primary', text: plain(submit), form_action_type: 'submit', behaviors: [{ type: 'callback', value: value(task, 'submit', { node: task.nodeId!, form: String(task.formVersion ?? 0), ...(online ? {} : { wait: '1' }) }) }] }
  ] }] : [markdownElement('node_no_agent', '那台机器上没有可用的 Agent。')]),
  row('node_draft_actions', [button('node_back', '换一台机器', value(task, 'machines')), button('node_cancel', '取消', value(task, 'cancel'), 'text')])];
}

function waitElements(task: NodeChatTask, view: NodeChatView): Element[] {
  const allow = view.machines.find(item => item.id === task.nodeId)?.info?.allow ?? [];
  const wait = task.waits[0];
  if (!wait) return [];
  const more = task.waits.length > 1 ? [markdownElement('node_wait_more', grey(`处理完这项后，还有 ${task.waits.length - 1} 项在等。`))] : [];
  const link = '请打开会话处理。';
  if (wait.kind === 'unknown') return [markdownElement('node_wait', `**在等审批**\n那台机器没有给出具体内容，${link}`)];
  if (wait.kind === 'permission') return [...permissionElements(task, wait, allow.includes('approvals')), ...more];
  const notes = wait.choices.filter(choice => choice.description).map(choice => `${choice.label}：${choice.description}`);
  const question = shownText(redactTraceText([wait.question, ...notes].join('\n')), task), long = countCodePoints(question) > maxQuestion;
  const reason = !allow.includes('tasks') ? '那台机器没有开放回答提问（tasks），请到那台机器上处理。'
    : task.fullTrust && !allow.includes('approvals') ? '这是完全信任的会话，那台机器没有开放 approvals，请到那台机器上处理。'
    : long ? `问题较长，没有完整展示，${link}` : !wait.choices.length ? `这个问题要用文字回答，${link}`
    : wait.multiple ? `这个问题可以选多项，${link}` : wait.choices.length > maxChoices ? `选项较多，${link}` : undefined;
  return [markdownElement('node_wait', `**在等你回答**\n${renderQuestionMarkdown(takeCodePoints(question, maxQuestion))}${long ? '…' : ''}`),
    ...(reason ? [markdownElement('node_wait_reason', grey(reason))]
      : wait.choices.map((choice, index) => button(`node_choice_${index}`, safeLabel(shownText(askChoiceText(choice.label), task), 200), value(task, 'answer', { wait_id: wait.id, choice: String(index) })))), ...more];
}

function permissionElements(task: NodeChatTask, wait: Extract<NodeWait, { kind: 'permission' }>, allowed: boolean): Element[] {
  const scope = permissionScope(wait, task), { operation } = wait;
  const show = (text: string) => shownText(permissionDisplayText(text), task);
  const lines = [show(wait.title) || '执行一项受控操作', ...(operation?.kind ? [`操作：${show(operation.kind)}`] : []), ...(scope.cwd ? [`目录：${show(scope.cwd)}`] : []),
    ...(scope.resource ? [`资源：${show(scope.resource)}`] : []), ...(operation?.command ? [`命令（已脱敏）：${show(operation.command)}`] : [])];
  const reason = !allowed ? '那台机器没有允许主服务处理审批（approvals），这里不能批准或拒绝。请到那台机器上处理，或在那里用 dutydeck node permissions 开放。'
    : scope.outside ? '涉及已知目录之外的路径，群里不显示完整路径，所以不能在这里批准。请打开会话处理；也可以改在和机器人的私聊里派活。'
    : !scope.approvable ? '操作或范围没有完整展示，不能在这里批准。可以拒绝，或打开会话处理。' : undefined;
  return [markdownElement('node_wait', '**在等你批准一项操作**'), { tag: 'div', element_id: 'node_permission', text: plain(lines.join('\n')) },
    ...(reason ? [markdownElement('node_wait_reason', grey(reason))] : []),
    ...(allowed ? [row('node_permission_actions', [...(scope.approvable ? [button('node_approve', '批准这一次', value(task, 'approve', { wait_id: wait.id }), 'primary')] : []), button('node_reject', '拒绝', value(task, 'reject', { wait_id: wait.id }))])] : [])];
}

interface Status { state: LarkCardState; label: string; text: string; human?: boolean }
export function nodeTaskStatus({ task, online }: NodeChatView): Status {
  const offline = '机器离线，状态未知。任务可能还在执行，重新连上后按它的记录更新；不会改派，也不会重新执行。';
  switch (task.state) {
    case 'choosing': return { state: 'running', label: '等你选择', text: '', human: true };
    case 'queued': return { state: 'queued', label: '排队中', text: online ? '正在交给那台机器。' : '机器离线，任务还没有发出。它上线后自动开始，不会改派到别的机器。' };
    case 'delivering': return online ? { state: 'running', label: '正在确认', text: '已经发给那台机器，正在等它确认。' }
      : { state: 'reconcile_required', label: '状态未知', text: '已经发给那台机器，但没收到确认就断开了，不知道有没有开始。重新连上后按编号核对，不会重复执行。' };
    case 'failed': return { state: 'failed', label: '没有派成', text: '' };
    case 'cancelled': return { state: 'cancelled', label: '已取消', text: task.error ? '' : '任务没有发出。' };
    case 'unknown': return { state: 'reconcile_required', label: '结果未知', text: '' };
  }
  switch (task.taskStatus) {
    case 'completed': return { state: 'completed', label: '已完成', text: '' };
    case 'failed': return { state: 'failed', label: '执行失败', text: '' };
    case 'interrupted': return { state: 'interrupted', label: '已停止', text: '那台机器确认任务已经停止。' };
    case 'cancelled': return { state: 'cancelled', label: '已取消', text: '那台机器确认任务已经取消，没有执行。' };
  }
  if (!online) return { state: 'reconcile_required', label: '状态未知', text: offline };
  if (task.taskStatus === 'reconcile_required') return { state: 'reconcile_required', label: '需要核对', text: '那台机器不确定这一轮有没有执行完，请打开会话核对。' };
  if (task.stopRequested) return { state: 'running', label: '正在停止', text: '已请求停止，等那台机器确认。' };
  if (task.taskStatus === 'queued') return { state: 'queued', label: '排队中', text: '那台机器已经收下，前面还有任务在执行。' };
  if (task.waits.length) return { state: 'running', label: task.waits[0]!.kind === 'question' ? '等待回答' : '等待审批', text: '', human: true };
  return { state: 'running', label: '执行中', text: '' };
}

/** 提醒消息的正文。文本消息里的尖括号能拼出 @ 所有人，机器名和标题都要先清洗；详情留在卡片上。 */
export function nodeTaskNoticeText(task: NodeChatTask, { kind, approvals, questions }: NodeChatNotice): string {
  const waiting = [...(approvals ? [`${approvals} 项审批`] : []), ...(questions ? [`${questions} 个提问`] : [])].join('、');
  const [what, where] = {
    completed: ['已完成', '结果在任务卡上'], failed: ['执行失败', '原因在任务卡上'], unsent: ['没有派出去', '原因在任务卡上'],
    unknown: ['结果未知，需要核对', '请查看任务卡'], waiting: [`在等你处理 ${waiting}`, '请到任务卡上处理']
  }[kind];
  return `机器「${safeLabel(task.nodeName ?? '', 80)}」上的任务${what}：${remoteText(task.title, task, 60)}\n${where}。`;
}

/** resultLimit：回答最多展示多少字；整张卡放不下时由调用方减小重画。 */
export function nodeTaskCardInput(view: NodeChatView, webBaseUrl: string | undefined, resultLimit: number): LarkCardInput {
  const { task, online } = view, status = nodeTaskStatus(view);
  const machine = task.nodeName && safeLabel(task.nodeName, 80);
  const facts = [...(machine ? [`**机器**：${machine}`] : []), ...(task.state !== 'choosing' && task.cwd ? [`**目录**：${safeLabel(shownDirectory(task.cwd, task), 200)}`] : []), ...(task.state !== 'choosing' && task.agentName ? [`**Agent**：${safeLabel(task.agentName)}`] : [])];
  const elements: Element[] = [];
  const lead = [...(facts.length ? [facts.join('　')] : []), ...(task.title ? [`**${task.kind === 'continue' ? '继续交代' : '任务'}**：${remoteText(task.title, task, 200)}`] : [])];
  if (lead.length) elements.push(markdownElement('node_lead', lead.join('\n')));
  if (status.text) elements.push(markdownElement('node_status', status.text));
  if (task.error) elements.push(markdownElement('node_error', remoteText(larkFailureText(task.place.chatType, task.error, '那台机器没有做完这个任务，原因请打开会话查看，或联系管理员。'), task, 600)));
  if (task.note) elements.push(markdownElement('node_note', `<font color='orange'>${remoteText(larkFailureText(task.place.chatType, task.note, '刚才的操作没有完成，请稍后重试；还是不行，请联系管理员。'), task, 300)}</font>`));
  if (task.state === 'choosing') elements.push(...(task.options ? formElements(task, online) : machineElements(task, view.machines)));
  else if (status.human) elements.push(...waitElements(task, view));
  if (task.resultState === 'pending') elements.push(markdownElement('node_result', grey('回答还没有取回，取到后更新在这里。')));
  else if (task.resultState === 'missing') elements.push(markdownElement('node_result', grey('没有取到最终回答，请打开会话查看。')));
  else if (task.result) {
    const clipped = task.resultClipped || countCodePoints(task.result) > resultLimit;
    elements.push(markdownElement('node_result', agentMarkdownBody(larkCardResultMarkdown(clipped ? closeFence(takeCodePoints(task.result, resultLimit)) : task.result))));
    if (clipped) elements.push(markdownElement('node_result_more', grey('回答较长，这里只显示开头，完整内容请打开会话。')));
  }
  const url = safeLarkWebUrl(webBaseUrl && task.sessionId && task.state !== 'cancelled' ? `${webBaseUrl}/instances/${encodeURIComponent(task.nodeId!)}/sessions/${encodeURIComponent(task.sessionId)}` : undefined);
  const live = task.state === 'accepted' && (task.taskStatus === 'queued' || task.taskStatus === 'running');
  const actions = [...(url ? [{ tag: 'button', element_id: 'node_open', type: 'default', text: plain('打开会话'), behaviors: [{ type: 'open_url', default_url: url }] }] : []),
    ...(task.state === 'queued' ? [button('node_cancel', '取消', value(task, 'cancel'))] : live && online && !task.stopRequested ? [button('node_stop', '停止任务', value(task, 'stop'), 'danger')] : [])];
  if (actions.length) elements.push(row('node_actions', actions));
  if (task.state === 'accepted' && !live) elements.push(markdownElement('node_hint', grey('要接着交代，发送 /node continue <要求>；普通消息仍由本机处理。')));
  return { taskName: task.state === 'choosing' ? '派给其他机器' : `${machine} · ${remoteText(task.title, task, 60)}`, taskId: task.id, readOnly: true, retryable: false, state: status.state, statusLabel: status.label, ...(status.human ? { awaitingHuman: true } : {}), elements };
}

/** 截断处落在代码块里时补上结尾，后面的内容才不会被当成代码。 */
const closeFence = (text: string) => (text.match(/^\s*```/gmu)?.length ?? 0) % 2 ? `${text}\n\`\`\`` : `${text}…`;
