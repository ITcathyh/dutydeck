import { expect, it } from 'vitest';
import { TurnTokens } from './turn-token.js';

it('issues a short turn token and still verifies the full-length one a running turn already holds', () => {
  const tokens = new TurnTokens('synthetic-compatibility');
  const previous = 'efA2NjyZ2Hl_Q2EwthVprWXk9pLInq8t5_EXQewo6w0';
  const current = tokens.finalTurnToken('ses_A', 'task_B', 'attempt_C');
  expect(current).toMatch(/^efA2NjyZ2Hl_Q2EwthVpr[\w-]$/);
  for (const token of [current, previous]) {
    expect(() => tokens.assertFinalTurn('ses_A', 'task_B', 'attempt_C', token)).not.toThrow();
    expect(() => tokens.assertWorkbenchTurn('ses_A', 'task_B', 'attempt_C', token)).not.toThrow();
    expect(() => tokens.assertWorkbenchTurn('ses_A', 'task_B', 'attempt_D', token)).toThrow();
  }
});

it('keeps the --turn value distinct from CLI flags and accepts the original value after restart', () => {
  const tokens = new TurnTokens('synthetic-compatibility');
  const previous = '-oRwsY8fXcDKBOzlAHXGeA';
  const current = tokens.workbenchTurnToken('ses_A', 'task_B', 'attempt_210');
  expect(current).not.toMatch(/^-/);
  for (const token of [current, previous]) {
    expect(() => tokens.assertWorkbenchTurn('ses_A', 'task_B', 'attempt_210', token)).not.toThrow();
    expect(() => tokens.assertFinalTurn('ses_A', 'task_B', 'attempt_210', token)).not.toThrow();
    expect(() => tokens.assertFinalTurn('ses_A', 'task_B', 'attempt_211', token)).toThrow();
  }
});

it('tells the Agent that a miscopied token has not expired and must be copied again', () => {
  const tokens = new TurnTokens('synthetic-compatibility');
  const current = tokens.finalTurnToken('ses_A', 'task_B', 'attempt_C');
  for (const wrong of [`${current.slice(0, 5)}${current.slice(4)}`, current.slice(0, -2), previousOf(current), '', undefined]) {
    expect(() => tokens.assertWorkbenchTurn('ses_A', 'task_B', 'attempt_C', wrong)).toThrow(expect.objectContaining({ code: 'WORK_ITEM_TURN_EXPIRED', message: expect.stringContaining('逐字重新复制') }));
  }
});

function previousOf(token: string) { return `${token}${'A'.repeat(43 - token.length)}`; }
