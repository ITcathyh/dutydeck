import { expect, it, vi } from 'vitest';
import { createRepositories } from '@dutydeck/storage';
import { credentialUseId, saveCredentialUse, type CredentialUse } from '../../plugins/credential-uses.js';
import { sendLarkResult } from '../delivery/result-delivery.js';
import { credentialUseCardElements } from './credential-use.js';
import { boundLarkCardElements, buildLarkCard } from './layout.js';

it('shows whose identity one turn used and keeps the line when the card is cut or moved to an attachment', async () => {
  const repos = createRepositories(':memory:', { newDatabaseAuthority: 'ledger_v1' });
  try {
    const use = (taskId: string, extra: Partial<CredentialUse>) => saveCredentialUse(repos.config, { id: credentialUseId(), provider: 'docs/api', displayName: '文档系统', identity: 'requester', access: 'write',
      appId: 'a', chatId: 'c', sessionId: 's', taskId, attemptId: 'x', result: 'succeeded', startedAt: new Date().toISOString(), ...extra });
    await use('t1', { requesterOpenId: 'ou_alice' }); await use('t1', { access: 'read' }); await use('t2', { identity: 'bot', access: 'read' }); await use('t3', { result: 'refused' });
    const line = await credentialUseCardElements(repos.config, 't1');
    expect(line).toEqual([{ tag: 'markdown', element_id: 'credential_use', content: '外部系统身份：文档系统用请求人本人（含写入）' }]);
    // 只算本轮，被拒绝的不算用过。
    expect(JSON.stringify(await credentialUseCardElements(repos.config, 't2'))).toContain('机器人账号（只读）');
    expect(await credentialUseCardElements(repos.config, 't3')).toEqual([]);
    expect(await credentialUseCardElements(repos.config, undefined)).toEqual([]);

    const output = { tag: 'markdown', element_id: 'final_output', content: '结论' };
    const oversized = [output, ...line, ...Array.from({ length: 1000 }, () => ({ tag: 'markdown', content: '说明'.repeat(100) }))];
    expect(JSON.stringify(boundLarkCardElements(oversized))).toContain('外部系统身份');
    expect(JSON.stringify(buildLarkCard({ state: 'completed', cardKind: 'result', elements: oversized }))).toContain('外部系统身份');
    const service = { uploadFile: vi.fn(async () => 'file'), replyFile: vi.fn(async () => ({ messageId: 'om_file' })), reply: vi.fn(async (_input: any) => ({ messageId: 'om_card' })), send: vi.fn(), sendFile: vi.fn() };
    await sendLarkResult(service as any, { chatId: 'oc_group', replyMessageId: 'om_question' }, { state: 'completed', taskId: 't1', readOnly: true, taskName: '长结果', elements: [{ ...output, content: '完整结果'.repeat(8000) }, ...line], idempotencyKey: 'key' },
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any);
    expect(service.replyFile).toHaveBeenCalled();
    expect(service.reply.mock.calls[0]![0].elements).toContainEqual(line[0]);
  } finally { repos.close(); }
});
