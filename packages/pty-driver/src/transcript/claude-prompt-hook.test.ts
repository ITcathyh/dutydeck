import { expect, it } from 'vitest';
import { ClaudePromptHooks } from './claude-prompt-hook.js';

const user = (text: string) => ({ type: 'user', message: { role: 'user', content: text }, uuid: 'u1' });
const attachment = (...content: string[]) => ({ type: 'attachment', attachment: { type: 'hook_additional_context', hookEvent: 'UserPromptSubmit', hookName: 'UserPromptSubmit', content } });
const assistant = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '好' }] } };
// Claude Code 2.1.295 writes only this much; later versions add promptSubmitEnding and promptHookNotice.
const blocked = { type: 'system', subtype: 'informational', preventContinuation: true, level: 'warning', content: 'UserPromptSubmit operation blocked by hook:\n[node prompt-context.mjs 1]: failed; blocking because onFailure is "block"\nNo stderr output' };

function watch(context: string[], prompt = '查一下') {
  const hooks = new ClaudePromptHooks();
  const controller = new AbortController();
  let outcome: unknown;
  void hooks.wait({ prompt, context }, controller.signal).then(value => { outcome = value; }, error => { outcome = error; });
  return { controller, async see(...entries: unknown[]) { for (const entry of entries) hooks.observe(entry, false); await Promise.resolve(); await Promise.resolve(); return outcome; }, hooks };
}

it('confirms delivery only after the prompt and every exact part were recorded', async () => {
  const { see } = watch(['一', '二']);
  expect(await see(attachment('二'), user('查一下 '))).toBeUndefined();
  expect(await see(attachment('一'))).toEqual({ state: 'delivered' });
});

it('reports missing when Claude answers without a part, or got only a preview of it', async () => {
  const { see } = watch(['完整的长材料']);
  expect(await see(user('查一下'), attachment('Output too large. Preview: 完整'))).toBeUndefined();
  expect(await see({ type: 'api-request', querySource: 'generate_session_title' })).toBeUndefined();
  expect(await see(assistant)).toEqual({ state: 'missing' });
});

it('reports a prompt stopped by a hook', async () => {
  expect(await watch(['一']).see(blocked)).toMatchObject({ state: 'blocked', reason: expect.stringContaining('prompt-context.mjs') });
  expect(await watch(['一']).see({ ...blocked, promptSubmitEnding: { promptKept: true } })).toBeUndefined();
  // The notice can only be about a prompt that was not recorded yet.
  expect(await watch(['一']).see(user('查一下'), blocked)).toBeUndefined();
});

it('ignores other prompts, sub-agents and history', async () => {
  const { see, hooks } = watch(['一']);
  expect(await see(user('别的消息'), assistant, { ...user('查一下'), isSidechain: true })).toBeUndefined();
  hooks.observe(user('查一下'), true); hooks.observe(attachment('一'), true);
  expect(await see(assistant)).toBeUndefined();
});

it('rejects when the submission is cancelled', async () => {
  const { controller, see } = watch(['一']);
  controller.abort(new Error('stopped'));
  expect(await see()).toMatchObject({ message: 'stopped' });
});
