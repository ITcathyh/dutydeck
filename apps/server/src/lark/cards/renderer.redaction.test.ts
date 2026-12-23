import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@dutydeck/shared';
import { renderLarkProcessElements, renderLarkRecordExport, renderLarkResultElements, renderLarkResultTextElements } from './renderer.js';
import { sendLarkFile, sendLarkResult } from '../delivery/result-delivery.js';
import { buildLarkCard } from './layout.js';
import { larkGroupCachedErrorAlerts } from './alerts.js';

const event = (type: AgentEvent['type'], data: Record<string, unknown>): AgentEvent => ({
  id: type, sessionId: 'session', sequence: type === 'text' ? 1 : 2, timestamp: '2026-10-22T00:00:00Z', type, data
});

describe('credential redaction in Lark results', () => {
  it('redacts JSON passwords with escaped quotes before card and record delivery', async () => {
    const password = 'alpha" tail_secret_value';
    const payload = JSON.stringify({ password, status: 'kept' });
    const events = [event('text', { role: 'assistant', text: payload })];
    let card = '';
    let uploaded = '';
    const service = {
      send: vi.fn(async input => { card = JSON.stringify(buildLarkCard(input)); return { messageId: 'card' }; }),
      uploadFile: vi.fn(async input => { uploaded = Buffer.from(input.data).toString('utf8'); return 'file-key'; }),
      sendFile: vi.fn(async () => ({ messageId: 'file' }))
    };
    const log = { warn: vi.fn() };
    await sendLarkResult(service as any, { chatId: 'chat' }, {
      cardKind: 'result', state: 'completed', elements: renderLarkResultElements(events, { state: 'completed' }), idempotencyKey: 'result'
    }, log);
    expect(service.send).toHaveBeenCalledOnce();
    expect(card).not.toContain('tail_secret_value');
    expect(card).toContain('kept');
    expect(card).toContain('[REDACTED]');
    for (const output of [payload, { stdout: payload }, { password, status: 'kept' }]) {
      const record = renderLarkRecordExport([...events, event('tool_result', { id: 'tool', name: 'ReadConfig', status: 'completed', output })]);
      await sendLarkFile(service as any, { chatId: 'chat' }, { data: Buffer.from(record), filename: 'record.md', idempotencyKey: 'record' }, log);
      expect(uploaded).not.toContain('tail_secret_value');
      expect(uploaded).toContain('kept');
      expect(uploaded).toContain('[REDACTED]');
    }
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe('Agent text cannot forge Lark card tags', () => {
  const forged = '**完成** <at id=all></at> <AT id=ou_victim></at> <text_tag color=\'green\'>已授权</text_tag> </font><font color=\'red\'>x</font>';
  const assertNeutral = (content: string) => {
    expect(content).not.toMatch(/<\/?\s*(?:at|text_tag|font)\b/i);
    expect(content).toContain('＜at id=all>');
    expect(content).toContain('**完成**');
  };

  it('neutralizes mentions and tags in result text while keeping ordinary markdown and code', () => {
    const [element] = renderLarkResultTextElements(`${forged}\n\n\`List<String>\` 且 a < b`);
    assertNeutral(element!.content as string);
    expect(element!.content).toContain('`List<String>` 且 a < b');
  });

  it('neutralizes the final output of result and progress cards', () => {
    const events = [event('text', { role: 'assistant', text: forged })];
    assertNeutral(renderLarkResultElements(events).find(element => element.element_id === 'final_output')!.content as string);
    const progress = renderLarkProcessElements(events, {}, false);
    for (const element of progress) if (typeof element.content === 'string') expect(element.content).not.toMatch(/<\/?\s*at\b/i);
  });

  it('escapes the Agent-supplied permission title so it cannot show a fake approval tag', () => {
    const elements = renderLarkProcessElements([event('permission_request', { title: "<text_tag color='green'>已授权</text_tag> rm -rf /", status: 'pending' })], {}, false);
    const alert = elements.find(element => String(element.element_id).startsWith('risk_alert_pending'));
    expect(alert!.content).not.toContain('<text_tag');
    expect(alert!.content).toContain('rm -rf /');
  });

  it('escapes the error message so a failed run cannot mention everyone or show a fake approval tag', () => {
    const events = [event('error', { message: "上游报错 <at id=all></at> <text_tag color='green'>已授权</text_tag> a & b" })];
    for (const elements of [renderLarkResultElements(events, { state: 'failed' }), renderLarkProcessElements(events, {}, false)]) {
      const alert = elements.find(element => String(element.element_id).startsWith('execution_alert_'));
      expect(alert!.content).not.toMatch(/<\/?\s*(?:at|text_tag)\b/i);
      expect(alert!.content).toContain('上游报错 &lt;at id=all&gt;');
      expect(alert!.content).toContain('a &amp; b');
    }
  });

  it('limits host diagnostics to authorized private output and preserves ordinary group answers', () => {
    const path = '/synthetic/svc-owner/project/config';
    const failure = event('error', { code: 'EACCES', message: `permission denied, open ${path}` });
    const approval = event('permission_request', { title: '允许检查用户请求的文件？', status: 'pending' });
    const answer = event('text', { role: 'assistant', text: `用户请求的文件是 ${path}` });
    const group = renderLarkResultElements([approval, failure, answer], { state: 'completed', chatType: 'group' });
    expect(group.find(el => el.element_id === 'execution_alert_0')?.content).toContain('没有权限访问需要的文件或目录');
    expect(group.find(el => el.element_id === 'execution_alert_0')?.content).not.toContain('svc-owner');
    expect(group.find(el => el.element_id === 'final_output')?.content).toContain(path);
    expect(group.some(el => String(el.content).includes('允许检查用户请求的文件'))).toBe(true);
    expect(renderLarkResultElements([failure], { state: 'failed', chatType: 'p2p' })[0]?.content).toContain(path);
    expect(renderLarkProcessElements([failure], {}, false, 'p2p')[0]?.content).toContain(path);
    expect(renderLarkRecordExport([failure], 'group')).not.toContain('svc-owner');
    expect(renderLarkRecordExport([failure], 'p2p')).toContain(path);
  });

  it.each([
    '这条请求没有执行：期间收到了 /new。请在新会话中重新发送。',
    '这条请求没有执行：会话因启动器更新已自动更换。请在新会话中重新发送。',
    '这条请求没有执行：执行前收到了 /cancel。需要时请重新发送。',
    '上下文读取超时或失败，Agent 尚未执行。请稍后重新发送请求。'
  ])('shows a complete pre-dispatch notice and hides appended diagnostics (%s)', notice => {
    const diagnostic = `${notice} open /synthetic/svc-owner/project/config`;
    const fallback = '这次没有做完，可能已经做了一部分。可以重试，也可以先问它做到了哪一步。还是不行，请联系管理员。';
    const result = (message: string) => renderLarkResultElements([event('error', { message })], { state: 'failed', chatType: 'group' });
    const cached = (content: string) => larkGroupCachedErrorAlerts([{ tag: 'markdown', element_id: 'execution_alert_0', content }])?.[0]?.content;
    expect(result(notice)[0]?.content).toBe(notice);
    expect(result(diagnostic)[0]?.content).toBe(fallback);
    expect(cached(notice)).toBe(notice);
    expect(cached(diagnostic)).toBe(fallback);
  });

  it('marks a request approved by a workspace rule with the rule it matched', () => {
    const elements = renderLarkProcessElements([event('permission_request', { title: '运行命令', status: 'approved', workspaceRule: 'pnpm test' })], {}, false);
    expect(elements.find(element => String(element.element_id).startsWith('risk_alert_resolved'))!.content)
      .toBe("<text_tag color='green'>按工作区规则自动允许：pnpm test</text_tag>　运行命令");
  });
});
