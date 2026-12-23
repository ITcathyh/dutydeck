import type { LarkInteraction } from './types.js';
import type { LarkCardElement } from '../cards/renderer-errors.js';
import { renderQuestionMarkdown } from '../cards/ask-markdown.js';
import { permissionRejectReasonMaxLength, permissionRejectReasonHint, freeTextInputMaxLength } from '@dutydeck/shared';
import type { RelayAskChoice, RelayAskQuestion } from '@dutydeck/relay';

const recommendedSuffix = /\s*(?:（\s*推荐\s*）|\(\s*推荐\s*\)|[（(]\s*recommended\s*[)）])\s*$/iu;
/** 选项名去掉 Agent 写在末尾的「（推荐）」「(Recommended)」；去掉后什么都不剩时保留原文。 */
export const askChoiceName = (label: string) => label.replace(recommendedSuffix, '').trim() || label;
export const isRecommendedChoice = (label: string) => askChoiceName(label) !== label && recommendedSuffix.test(label);
/** 卡上显示的选项名；提交给 Agent 的值仍是原文。 */
export const askChoiceText = (label: string) => isRecommendedChoice(label) ? `${askChoiceName(label)} · 推荐` : label;

/**
 * 询问（ask）问题正文保留 Markdown 网页链接，改用 markdown 元素；
 * 授权（permission）问题来自受控命令拼装，不需要任何 Markdown，继续用 plain_text。
 */
export const questionElement = (kind: LarkInteraction['kind'], question: string): LarkCardElement => {
  const content = kind === 'ask' ? question : question.slice(0, 6000);
  return kind !== 'permission'
    ? { tag: 'markdown', content: renderQuestionMarkdown(content) }
    : { tag: 'div', element_id: 'workflow_permission_details', text: { tag: 'plain_text', content } };
};

/** 审批卡顶部的意图摘要；升级前的记录没有，不渲染。 */
export const intentElements = (record: Pick<LarkInteraction, 'kind' | 'intent'>): LarkCardElement[] =>
  record.kind === 'permission' && record.intent ? [{ tag: 'div', text: { tag: 'plain_text', content: record.intent } }] : [];
export const button = (record: LarkInteraction, action: string, label: string): LarkCardElement => ({
  tag: 'button', element_id: `workflow_${action}`, text: { tag: 'plain_text', content: label }, type: action === 'approve' ? 'primary' : 'default',
  behaviors: [{ type: 'callback', value: { dutydeck_workflow: action, request_id: record.id, generation: record.boot } }]
});
/** 「拒绝并说明」：JSON 2.0 表单，input 提交值在 form_value.reason，回调与「拒绝」同一个动作。 */
export const rejectReasonForm = (record: LarkInteraction): LarkCardElement => ({
  tag: 'form', element_id: 'workflow_reject_form', name: `workflow_reject_${record.id}`,
  direction: 'vertical', vertical_spacing: '8px', margin: '0px',
  elements: [
    { tag: 'input', element_id: 'workflow_reject_input', name: 'reason',
      input_type: 'multiline_text', max_length: permissionRejectReasonMaxLength,
      placeholder: { tag: 'plain_text', content: `${permissionRejectReasonHint}留空等同于「拒绝」` } },
    { tag: 'button', element_id: 'workflow_reject_submit', type: 'default',
      text: { tag: 'plain_text', content: '拒绝并说明' }, form_action_type: 'submit',
      behaviors: [{ type: 'callback', value: { dutydeck_workflow: 'reject', request_id: record.id, generation: record.boot } }] }
  ]
});

/** 「其他」文字输入：选项之外的答案。表单字段名 other，与选项值 answer 分开，旧卡片没有这个字段。 */
const otherAnswerInput: LarkCardElement = {
  tag: 'input', element_id: 'workflow_answer_other', name: 'other', input_type: 'multiline_text', max_length: freeTextInputMaxLength,
  placeholder: { tag: 'plain_text', content: '其他（选填）：没有合适的选项时，在这里写下你的答案' }
};

/** 单选卡的「其他」表单：回调带 other:true，文字在 form_value.other；点选项按钮仍然直接提交。 */
export const otherAnswerForm = (record: LarkInteraction): LarkCardElement => ({
  tag: 'form', element_id: 'workflow_other_form', name: `workflow_ask_other_${record.id}`,
  direction: 'vertical', vertical_spacing: '8px', margin: '0px',
  elements: [
    otherAnswerInput,
    { tag: 'button', element_id: 'workflow_other_submit', type: 'default',
      text: { tag: 'plain_text', content: '提交其他答案' }, form_action_type: 'submit',
      behaviors: [{ type: 'callback', value: { dutydeck_workflow: 'answer', request_id: record.id, generation: record.boot, other: true } }] }
  ]
});

export const askChoiceLabels = (choices: RelayAskChoice[]) => choices.map((choice, index) =>
  `${index + 1}. ${askChoiceText(choice.label)}${choice.description ? `\n   ${choice.description}` : ''}`);

export const askFullText = (question: string, labels: string[]) => [question, ...(labels.length ? ['可选项：', ...labels] : [])].join('\n\n');
export const askFullTextNotice = '以下是节选；完整问题和全部选项已提供为本话题的全文附件，请阅读后回答。';
/** 单选：每个选项一个回调按钮，点按即提交，回调 value 复用 dutydeck_workflow 命名空间。 */
export const singleChoiceElements = (record: LarkInteraction, choices: RelayAskChoice[]): LarkCardElement[] =>
  choices.flatMap((choice, index): LarkCardElement[] => [
    {
      tag: 'button', element_id: `workflow_answer_choice_${index}`, type: record.adhdMode === true && choices.length === 1 || isRecommendedChoice(choice.label) ? 'primary' : 'default',
      text: { tag: 'plain_text', content: askChoiceText(choice.label) },
      behaviors: [{ type: 'callback', value: {
        dutydeck_workflow: 'answer', request_id: record.id, generation: record.boot,
        answer: choice.value ?? choice.label
      } }]
    },
    ...(choice.description ? [{ tag: 'div', element_id: `workflow_answer_choice_description_${index}`,
      text: { tag: 'plain_text', content: choice.description } }] : [])
  ]);

/**
 * 多选：JSON 2.0 原生表单（form + multi_select_static + form_action_type:'submit' 按钮）。
 * 提交时按钮 value 仍走 dutydeck_workflow，所选值由平台放在 event.action.form_value.answer（string[]）。
 */
export const multipleChoiceForm = (record: LarkInteraction, choices: RelayAskChoice[], withOther = false): LarkCardElement => ({
  tag: 'form', element_id: 'workflow_answer_form', name: `workflow_ask_${record.id}`,
  direction: 'vertical', vertical_spacing: '8px', margin: '0px',
  elements: [
    { tag: 'multi_select_static', element_id: 'workflow_answer_select', name: 'answer', behaviors: [],
      placeholder: { tag: 'plain_text', content: '选择一个或多个选项' },
      options: choices.map(choice => ({
        text: { tag: 'plain_text', content: askChoiceText(choice.label) }, value: choice.value ?? choice.label,
        ...(choice.description ? { description: { tag: 'plain_text', content: choice.description } } : {})
      })) },
    ...(withOther ? [otherAnswerInput] : []),
    { tag: 'button', element_id: 'workflow_answer_submit', type: 'primary',
      text: { tag: 'plain_text', content: '提交选择' }, form_action_type: 'submit',
      behaviors: [{ type: 'callback', value: { dutydeck_workflow: 'answer', request_id: record.id, generation: record.boot, multiple: true } }] }
  ]
});

/**
 * 一次问多题：一张表单列出全部题目，填完一次提交。第 i 题的选项在 form_value.a_i，「其他」文字在 form_value.o_i。
 * 单选下拉在手机上不显示选项说明，有说明时另列在题目下面。
 */
export const groupAnswerForm = (record: LarkInteraction, questions: RelayAskQuestion[], withOther: boolean): LarkCardElement => ({
  tag: 'form', element_id: 'workflow_group_form', name: `workflow_ask_${record.id}`,
  direction: 'vertical', vertical_spacing: '8px', margin: '0px',
  elements: [
    ...questions.flatMap((item, index): LarkCardElement[] => [
      questionElement('ask', `**${index + 1}.** ${item.question}`),
      ...(!item.multiple && item.choices.some(choice => choice.description) ? [{ tag: 'div', text: { tag: 'plain_text',
        content: item.choices.map(choice => `${askChoiceText(choice.label)}${choice.description ? `：${choice.description}` : ''}`).join('\n') } }] : []),
      { tag: item.multiple ? 'multi_select_static' : 'select_static', element_id: `workflow_group_select_${index}`, name: `a_${index}`, behaviors: [],
        placeholder: { tag: 'plain_text', content: item.multiple ? '选择一个或多个选项' : '选择一项' },
        options: item.choices.map(choice => ({ text: { tag: 'plain_text', content: askChoiceText(choice.label) }, value: choice.value ?? choice.label,
          ...(item.multiple && choice.description ? { description: { tag: 'plain_text', content: choice.description } } : {}) })) },
      ...(withOther ? [{ ...otherAnswerInput, element_id: `workflow_group_other_${index}`, name: `o_${index}` }] : [])
    ]),
    { tag: 'button', element_id: 'workflow_group_submit', type: 'primary',
      text: { tag: 'plain_text', content: '提交全部回答' }, form_action_type: 'submit',
      behaviors: [{ type: 'callback', value: { dutydeck_workflow: 'answer', request_id: record.id, generation: record.boot, group: true } }] }
  ]
});

/** 自由文本：JSON 2.0 原生 input（multiline，平台上限 max_length 1000）+ 提交按钮。 */
export const freeTextForm = (record: LarkInteraction): LarkCardElement => ({
  tag: 'form', element_id: 'workflow_answer_form', name: `workflow_ask_${record.id}`,
  direction: 'vertical', vertical_spacing: '8px', margin: '0px',
  elements: [
    { tag: 'input', element_id: 'workflow_answer_input', name: 'answer',
      input_type: 'multiline_text', max_length: 1000,
      placeholder: { tag: 'plain_text', content: '输入回答后点提交' } },
    { tag: 'button', element_id: 'workflow_answer_submit', type: 'primary',
      text: { tag: 'plain_text', content: '提交回答' }, form_action_type: 'submit',
      behaviors: [{ type: 'callback', value: { dutydeck_workflow: 'answer', request_id: record.id, generation: record.boot } }] }
  ]
});

/** 给 reply 时才注入的 header/agentName 等固定开销留 1KB 余量，按 24KB/180 做真整卡试算。 */
export const structuredCardBudgetHeadroomBytes = 1024;
