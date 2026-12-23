import { describe, expect, it, vi } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import { LarkWorkflowInteractions } from './interactions.js';
import type { RelayAskQuestion } from '@dutydeck/relay';
import { nativeAskGroupLimits } from '../../relay/native-ask-hook.js';
import { buildLarkCard, larkCardRequestBytes, larkCardSafeLimits } from '../cards/layout.js';
import { countCardComponents } from '../../bots/card/card-elements.js';
import { askChoiceName, askChoiceText, groupAnswerForm, isRecommendedChoice, questionElement, structuredCardBudgetHeadroomBytes } from './ask-cards.js';
import type { LarkInteraction } from './types.js';
import { taskAnswerField } from './task-answers.js';

describe('选项的推荐标记', () => {
  it.each([
    ['方案 A（推荐）', '方案 A · 推荐'], ['Plan A (Recommended)', 'Plan A · 推荐'], ['Plan A（recommended）', 'Plan A · 推荐'], ['方案 A(推荐) ', '方案 A · 推荐'],
    ['推荐系统', '推荐系统'], ['方案 A（不推荐）', '方案 A（不推荐）'], ['（推荐）', '（推荐）']
  ])('%s 显示为 %s', (label, shown) => {
    expect(askChoiceText(label)).toBe(shown);
    expect(isRecommendedChoice(label)).toBe(shown.endsWith('· 推荐'));
    expect(askChoiceName(label)).not.toBe('');
  });
});

it('/tasks 列表一行只放一题：一次问多题的提问只给回原卡的入口', () => {
  const record = { id: 'ask', boot: 'boot', kind: 'ask', cardId: 'om_card', question: '两个问题' } as LarkInteraction;
  const questions = [{ question: '一', choices: [{ label: 'A' }] }, { question: '二', choices: [{ label: 'B' }] }];
  expect(taskAnswerField({ ...record, askPendingElements: [groupAnswerForm(record, questions, true)] })).toBeUndefined();
});

it('待确认的几题放不进一张卡时在登记之前退回，不留下发不出去的确认', async () => {
  const repos = createRepositories(':memory:'), reply = vi.fn();
  const workflow = new LarkWorkflowInteractions(repos.config, { getTasks: async () => [] } as any, { reply } as any, undefined, async () => true, { confirmationAvailable: async () => true });
  const context = { appId: 'app', sessionId: 'ses', taskId: 'task', turn: 1, event: { messageId: 'om', chatId: 'oc', chatType: 'group', messageType: 'text', content: '{}', mentions: [] } };
  try {
    await expect(workflow.defer(context, { sessionId: 'ses', question: '两个问题', choices: [], questions: [{ question: '长'.repeat(9_000), choices: [{ label: 'A' }] }, { question: '二', choices: [{ label: 'B' }] }] },
      { prompt: '原请求', cwd: '/work', scopeId: 'scope' })).rejects.toMatchObject({ code: 'LARK_CONFIRMATION_TOO_LARGE', statusCode: 400 });
    expect(await workflow.list('app')).toEqual([]);
    expect(reply).not.toHaveBeenCalled();
  } finally { workflow.close(); repos.close(); }
});

/** 提问 hook 不能依赖飞书代码，只按字数和选项数判断放不放得下；这里保证它放行的最大一组在卡片预算以内。 */
it.each(['短选项最多', '长说明'])('提问 hook 放行的最大一组题放得进一张带「其他」输入的卡（%s）', shape => {
  const build = (size: number): RelayAskQuestion[] => Array.from({ length: 4 }, (_, q) => ({
    question: shape === '长说明' ? `"题"${q}` : `"${'题'.repeat(size)}"${q}`, ...(q % 2 ? { multiple: true } : {}),
    choices: Array.from({ length: shape === '长说明' ? 2 : nativeAskGroupLimits.choices / 4 }, (_, c) => ({ label: `"选项"${c}（推荐）`, ...(shape === '长说明' ? { description: `"${'说'.repeat(size)}"` } : {}) }))
  }));
  let size = 1;
  while (Buffer.byteLength(JSON.stringify(build(size + 1))) <= nativeAskGroupLimits.bytes) size++;
  const record = { id: 'x'.repeat(24), boot: crypto.randomUUID() } as LarkInteraction;
  const card = buildLarkCard({ state: 'running', statusLabel: '待回答', awaitingHuman: true, readOnly: true, taskName: 'Agent 需要你的回答', permissionMode: 'ask', webBaseUrl: 'https://dutydeck.example.com' });
  card.body.elements.push(questionElement('ask', '有 4 个问题需要你回答'), { tag: 'markdown', content: '说明'.repeat(100) }, groupAnswerForm(record, build(size), true));
  expect(larkCardRequestBytes(card, { msg_type: 'interactive', reply_in_thread: true, uuid: 'x'.repeat(40) })).toBeLessThanOrEqual(larkCardSafeLimits.bytes - structuredCardBudgetHeadroomBytes);
  expect(countCardComponents(card)).toBeLessThanOrEqual(larkCardSafeLimits.components);
});
