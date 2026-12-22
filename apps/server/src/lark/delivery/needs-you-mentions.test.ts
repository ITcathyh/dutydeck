import { expect, it, vi } from 'vitest';
import type { AgentEvent } from '@dutydeck/shared';
import type { StoredLarkConfig } from '../../bots/config.js';
import { buildLarkCard, larkCardRequestBody } from '../cards/layout.js';
import { renderLarkResultElements } from '../cards/renderer.js';
import { larkConclusionHeadline } from '../cards/status.js';
import { resolveNeedsYouMentions } from './needs-you-mentions.js';
import { replyPolishInput } from './reply-polish.js';
import { sendLarkResult } from './result-delivery.js';

const config = { appId: 'app', groupCardMention: true } as StoredLarkConfig;
const group = { chatId: 'oc_group', chatType: 'group', senderType: 'user' };
const elementsOf = (text: string) => renderLarkResultElements([
  { id: 'e1', sessionId: 's', sequence: 1, type: 'text', data: { text }, timestamp: '2026-01-01T00:00:00Z' } as AgentEvent]);
const cardOf = (text: string, needsYouMentions?: string[]): any =>
  larkCardRequestBody({ cardKind: 'result', state: 'completed', elements: elementsOf(text), ...(needsYouMentions ? { needsYouMentions } : {}) }, {});
const needOf = (body: any) => JSON.parse(body.content).body.elements.find((item: any) => item.element_id === 'need_you')?.elements.map((item: any) => item.content);
const members = (...pages: string[][]) => vi.fn(async ({ pageToken }: { pageToken?: string }) => {
  const page = Number(pageToken ?? 0);
  return { items: pages[page]!.map(id => ({ memberId: id, openId: id, memberType: 'user' as const, name: id })), hasMore: page + 1 < pages.length, pageToken: String(page + 1), securityLimited: false };
});
const resolve = (listChatMembers: any, text: string, event = group, settings = config) =>
  resolveNeedsYouMentions({ listChatMembers }, settings, event, text);

it.each([
  ['需要你：@小王(ou_owner) 确认删除', '**需要你：** <at id=ou_owner></at> 确认删除'],
  ['需要你：**@小王（ou_owner）**在本话题确认', '**需要你：** **<at id=ou_owner></at>**在本话题确认'],
  ['**需要你：**@小王(ou_owner) 确认删除', '**需要你：** <at id=ou_owner></at> 确认删除'],
  ['需要你：**小王**在本话题确认', '**需要你：** **小王**在本话题确认'],
  ['**需要你：确认删除**', '**需要你：** **确认删除**']
])('renders the named person and balanced bold: %s', (line, expected) => {
  expect(needOf(cardOf(`记录已保留。\n\n${line}`, ['ou_owner']))).toEqual([expected]);
  expect(larkConclusionHeadline(`${line}\n记录已保留。`)).toBe('记录已保留');
});

it('shows only the name when the person was not verified, and never renders raw at tags', () => {
  expect(needOf(cardOf('结论。\n需要你：@小王(ou_other) 确认', ['ou_owner']))).toEqual(['**需要你：** 小王 确认']);
  const raw = cardOf('结论。\n需要你：<at id=all></at> @所有人(all) 确认', ['ou_owner', 'all']);
  expect(raw.content).not.toContain('<at');
  // 点名只在「需要你」行生效，正文和代码块里的写法保持原样。
  expect(cardOf('联系 @小王(ou_owner)\n```\n需要你：@小王(ou_owner)\n```', ['ou_owner']).content).not.toContain('<at');
  // 整段结论只有这一行时留在正文里，同样要 @ 到人。
  expect(cardOf('需要你：@小王(ou_owner) 确认', ['ou_owner']).content).toContain('<at id=ou_owner></at>');
});

it('mentions only current group members, looking through every page', async () => {
  const list = members(['ou_a'], ['ou_owner']);
  expect(await resolve(list, '需要你：@小王(ou_owner) 和 @小李(ou_gone) 确认')).toEqual(['ou_owner']);
  expect(list).toHaveBeenCalledTimes(2);
  const many = Array.from({ length: 8 }, (_, index) => `ou_${index}`);
  expect(await resolve(members(many), `需要你：${many.map(id => `@某人(${id})`).join(' ')} 确认`)).toEqual(many.slice(0, 5));
});

it('skips the lookup when mentions are off or nobody is named, and survives lookup failure', async () => {
  const list = members(['ou_owner']);
  const text = '需要你：@小王(ou_owner) 确认';
  expect(await resolve(list, text, { ...group, chatType: 'p2p' })).toEqual([]);
  expect(await resolve(list, text, { ...group, senderType: 'app' })).toEqual([]);
  expect(await resolve(list, text, group, { ...config, groupCardMention: false })).toEqual([]);
  expect(await resolve(list, text, group, { ...config, notifyMentionAction: false })).toEqual([]);
  expect(await resolve(list, '需要你：确认')).toEqual([]);
  expect(list).not.toHaveBeenCalled();
  expect(await resolve(vi.fn(async () => { throw new Error('no permission'); }), text)).toEqual([]);
});

it('keeps the request and its mention on the card when the full text becomes an attachment', async () => {
  const text = `结论。\n${'完整结果'.repeat(8000)}\n\n需要你：@小王(ou_owner) 确认`;
  const service = { uploadFile: vi.fn(async (_input: any) => 'file'), sendFile: vi.fn(async () => ({ messageId: 'om_file' })), send: vi.fn(async (_input: any) => ({ messageId: 'om_card' })) };
  await sendLarkResult(service as any, { chatId: 'oc_group' }, { state: 'completed', elements: elementsOf(text), needsYouMentions: ['ou_owner'], idempotencyKey: 'key' }, { warn: vi.fn() });
  const card: any = buildLarkCard(service.send.mock.calls[0]![0]);
  expect(card.body.elements.find((item: any) => item.element_id === 'need_you').elements[0].content).toBe('**需要你：** <at id=ou_owner></at> 确认');
});

it('protects named people from the wording pass', () => {
  const input = replyPolishInput('需要你：@小王(ou_owner1) 确认');
  expect(input.prompt).not.toContain('ou_owner1');
  const token = /__DDP_[0-9a-f]+_0__/.exec(input.prompt)![0];
  expect(input.restore(JSON.stringify({ text: `需要你：${token} 请确认` }))).toBe('需要你：@小王(ou_owner1) 请确认');
  expect(input.restore(JSON.stringify({ text: '需要你：小王 请确认一下' }))).toBeUndefined();
});
