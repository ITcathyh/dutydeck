/** 私聊 /tasks「待我处理」里直接回答提问：从原提问卡取题型，拼成一张表单，提交时逐条走原卡的作答路径。 */
import { freeTextInputMaxLength } from '@dutydeck/shared';
import { escapeCardInline } from '../../bots/card/card-elements.js';
import type { LarkCardElement } from '../cards/renderer-errors.js';
import { readLarkRuntimeTask, type LarkQueries } from '../listener/runtime.js';
import { questionElement } from './ask-cards.js';
import type { LarkWorkflowInteractions } from './interactions.js';
import type { LarkInteraction } from './types.js';

/** 超过这些就只给「去原卡回答」：列表里一页要放好几题，读者也没法在里面读长文。 */
const maxQuestionChars = 600;
const maxChoices = 10;
const maxChoiceChars = 800;

type Option = { text: { tag: string; content: string }; value: string; description?: { tag: string; content: string } };

export interface TaskAnswerField {
  generation: string;
  question: string;
  control: { type: 'text' } | { type: 'single' | 'multiple'; options: Option[]; other: boolean };
}

/** 列表里能不能放这条：只有普通提问。审批、计划、验收、待答复确认和差异复核都只能回原卡。 */
export const isListAnswerable = (record: LarkInteraction) => record.kind === 'ask' && !record.durable && !record.diffDigest;

/** 题型以原提问卡实际画出来的控件为准：原卡没给控件（太长、已关闭结构化问答），列表里也不给。 */
export function taskAnswerField(record: LarkInteraction): TaskAnswerField | undefined {
  if (!isListAnswerable(record) || !record.cardId || [...record.question].length > maxQuestionChars) return undefined;
  const elements: any[] = record.askPendingElements ?? [];
  const form = elements.find(element => element.element_id === 'workflow_answer_form')?.elements as any[] | undefined;
  const field = (control: TaskAnswerField['control']) => ({ generation: record.boot, question: record.question, control });
  if (form?.some(element => element.element_id === 'workflow_answer_input')) return field({ type: 'text' });
  const select = form?.find(element => element.element_id === 'workflow_answer_select');
  const options: Option[] = select?.options ?? elements
    .filter(element => String(element.element_id).startsWith('workflow_answer_choice_') && element.tag === 'button')
    .map(button => {
      const index = String(button.element_id).slice('workflow_answer_choice_'.length);
      const description = elements.find(element => element.element_id === `workflow_answer_choice_description_${index}`)?.text;
      return { text: button.text, value: button.behaviors[0].value.answer, ...(description ? { description } : {}) };
    });
  if (!options.length || options.length > maxChoices
    || options.reduce((total, option) => total + option.text.content.length + (option.description?.content.length ?? 0), 0) > maxChoiceChars) return undefined;
  const other = select ? form!.some(element => element.element_id === 'workflow_answer_other')
    : elements.some(element => element.element_id === 'workflow_other_form');
  return field({ type: select ? 'multiple' : 'single', options, other });
}

/** 一题在表单里的元素。不设任何默认值：没动过的题提交时就是空的。 */
export function taskAnswerElements(requestId: string, field: TaskAnswerField): LarkCardElement[] {
  const { control } = field;
  const input = (name: string, placeholder: string, maxLength: number): LarkCardElement => ({
    tag: 'input', name, input_type: 'multiline_text', max_length: maxLength, placeholder: { tag: 'plain_text', content: placeholder } });
  if (control.type === 'text') return [questionElement('ask', field.question), input(`a_${requestId}`, '输入回答；不填就不提交', 1000)];
  const described = control.type === 'single' && control.options.some(option => option.description);
  return [
    questionElement('ask', field.question),
    ...(described ? [{ tag: 'div', text: { tag: 'plain_text',
      content: control.options.map(option => `${option.text.content}${option.description ? `：${option.description.content}` : ''}`).join('\n') } }] : []),
    { tag: control.type === 'multiple' ? 'multi_select_static' : 'select_static', name: `a_${requestId}`,
      placeholder: { tag: 'plain_text', content: control.type === 'multiple' ? '选择一个或多个；不选就不提交' : '选择一项；不选就不提交' },
      options: control.type === 'multiple' ? control.options : control.options.map(({ text, value }) => ({ text, value })) },
    ...(control.other ? [input(`o_${requestId}`, '其他（选填）：没有合适的选项时在这里写', freeTextInputMaxLength)] : [])
  ];
}

export interface TaskAnswerSubmission {
  id: string;
  generation: string;
  /** 提交时卡上的题号。 */
  number: number;
  values: string[];
  other: string;
}

/** 从提交按钮 value 和表单值里取出填了内容的题；没填的不返回。 */
export function filledTaskAnswers(items: unknown, formValue: unknown): TaskAnswerSubmission[] | undefined {
  if (!Array.isArray(items) || !items.length) return undefined;
  const form = (formValue && typeof formValue === 'object' ? formValue : {}) as Record<string, unknown>;
  const submissions: TaskAnswerSubmission[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const { id, generation, number } = (item ?? {}) as Record<string, unknown>;
    if (typeof id !== 'string' || typeof generation !== 'string' || typeof number !== 'number' || seen.has(id)) return undefined;
    seen.add(id);
    const raw = form[`a_${id}`];
    const values = (Array.isArray(raw) ? raw : [raw]).filter((value): value is string => typeof value === 'string' && value.trim() !== '');
    const other = typeof form[`o_${id}`] === 'string' ? (form[`o_${id}`] as string).trim() : '';
    if (values.length || other) submissions.push({ id, generation, number, values, other });
  }
  return submissions;
}

export interface TaskAnswerDependencies {
  workflows: LarkWorkflowInteractions;
  runtime: Pick<LarkQueries, 'getTask' | 'getTasks'>;
  appId: string;
  actorId: string;
}

async function failureReason({ workflows, runtime, appId, actorId }: TaskAnswerDependencies, id: string, error: unknown) {
  const record = await workflows.get(appId, id);
  if (!record) return '这个提问已经失效。';
  if (record.state === 'answered' || record.state === 'resolving') {
    return (record.handledBy ?? record.actorId) === actorId ? '你已经回答过了。' : '已经被回答。';
  }
  if (record.timedOutAt || record.expiresAt && Date.parse(record.expiresAt) <= Date.now()) return '提问已过期。';
  // 仍可作答的持久提问重启后沿用旧 boot，只有已收口的才按重启说明。
  if (record.state !== 'pending' && record.boot !== workflows.boot) return '服务重启过，原任务不再等这个回答。请发送 /status 查看任务状态。';
  if ((await readLarkRuntimeTask(runtime, record.sessionId, record.taskId))?.status !== 'running') return '任务已经结束。';
  const message = error instanceof Error ? error.message : String(error);
  return (error as { code?: string }).code === 'LARK_INTERACTION_DENIED' ? `没有权限：${message}` : message;
}

/** 逐条提交，一条失败不影响其他。返回写回卡片的结果说明。 */
export async function submitTaskAnswers(dependencies: TaskAnswerDependencies, submissions: TaskAnswerSubmission[]) {
  const { workflows, appId, actorId } = dependencies;
  const lines: string[] = [];
  let delivered = 0;
  for (const item of submissions) {
    const label = `第 ${item.number} 条`;
    let title = '';
    try {
      const record = await workflows.get(appId, item.id);
      if (!record) { lines.push(`${label}：没有提交。这个提问已经失效。`); continue; }
      // 原卡允许管理员代答别人的提问；列表只列本人的，提交也只认本人的。
      if (record.event.senderOpenId !== actorId) { lines.push(`${label}：没有提交。没有权限，列表里只能回答自己发起的任务。`); continue; }
      if (!isListAnswerable(record)) { lines.push(`${label}：没有提交。审批和确认只能在原卡上处理。`); continue; }
      const excerpt = [...record.question.replace(/\s+/gu, ' ')];
      title = `「${escapeCardInline(excerpt.length > 30 ? `${excerpt.slice(0, 30).join('')}…` : excerpt.join(''))}」`;
      if (record.structured && !record.multiple && item.values.length && item.other) {
        lines.push(`${label}${title}：没有提交。既选了选项又填了其他答案，只能留一个。`);
        continue;
      }
      const answer = record.multiple ? { selected: item.values, ...(item.other ? { other: item.other } : {}) }
        : record.structured && item.other ? { other: item.other } : { answer: item.values[0] ?? '' };
      const receipt = await workflows.respond({ appId, chatId: record.event.chatId, actorId, requestId: item.id, action: 'answer',
        cardId: record.cardId, generation: item.generation, callback: true, ...answer });
      delivered++;
      lines.push(`${label}${title}：${receipt}`);
    } catch (error) {
      const reason = await failureReason(dependencies, item.id, error).catch(() => '提交结果没有读到，请到原卡核对。');
      // 已经没有权限时不再带问题原文。
      if (reason.startsWith('没有权限')) title = '';
      lines.push(`${label}${title}：没有提交。${escapeCardInline(reason)}`);
    }
  }
  return [`**本次提交**：成功 ${delivered} 条，未成功 ${submissions.length - delivered} 条。没填写的保持原样。`, ...lines].join('\n');
}
