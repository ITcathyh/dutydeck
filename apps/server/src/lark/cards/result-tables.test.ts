import { describe, expect, it, vi } from 'vitest';
import { buildLarkCard, larkCardFinalOutputText, larkCardRequestBody, larkCardRequestBytes, larkCardSafeLimits, larkCardShownResult } from './layout.js';
import { sendLarkResult } from '../delivery/result-delivery.js';

const table = (rows: number, name = '项') => [`| ${name} | 值 |`, '| --- | ---: |', ...Array.from({ length: rows }, (_, index) => `| ${name}${index + 1} | ${index + 1} |`)].join('\n');
const input = (content: string) => ({ state: 'completed' as const, cardKind: 'result' as const, taskId: 't1', taskName: '对比', readOnly: true,
  elements: [{ tag: 'markdown', element_id: 'final_output', content, text_align: 'left', text_size: 'normal_v2', margin: '0px' }] });
const body = (content: string): any[] => buildLarkCard(input(content)).body.elements;
const all = (value: any): any[] => Array.isArray(value) ? value.flatMap(all)
  : value && typeof value === 'object' ? [value, ...Object.values(value).flatMap(all)] : [];
const tables = (elements: any[]) => elements.filter(item => item.tag === 'table');
const markdownTables = (value: unknown) => all(value).filter(item => item.tag === 'markdown' && typeof item.content === 'string')
  .reduce((sum, item) => sum + (item.content.match(/^\|(?: ?:?-+:? ?\|)+$/gm)?.length ?? 0), 0);
const deliver = async (content: string) => {
  const service = { uploadFile: vi.fn(async (_input: any) => 'file_1'), sendFile: vi.fn(async (_input: any) => ({ messageId: 'om_file' })), send: vi.fn(async (_input: any) => ({ messageId: 'om_result' })) };
  const result = await sendLarkResult(service as any, { chatId: 'oc_1' }, { ...input(content), idempotencyKey: 'k1' }, { warn: vi.fn() });
  return { service, result, card: buildLarkCard(service.send.mock.calls[0]![0]) as any };
};

describe('结果卡上的长表格', () => {
  it('5 行以内仍是 Markdown，6 行起换成每页 10 行、单元格换行的表格组件', () => {
    expect(tables(body(`结论\n\n${table(5)}`))).toEqual([]);
    const elements = body(`结论\n\n${table(6)}\n\n收尾说明`);
    const [component] = tables(elements);
    expect(component).toMatchObject({ tag: 'table', page_size: 10, row_height: 'auto' });
    expect(component.columns).toMatchObject([
      { display_name: '项', data_type: 'markdown', horizontal_align: 'left' }, { display_name: '值', data_type: 'markdown', horizontal_align: 'right' }]);
    expect(component.rows).toHaveLength(6);
    expect(Object.values(component.rows[5])).toEqual(['项6', '6']);
    expect(elements.filter(item => String(item.element_id).startsWith('final_')).map(item => item.tag)).toEqual(['markdown', 'table', 'markdown']);
    expect(new Set(all(elements).map(item => item.element_id).filter(Boolean)).size).toBe(all(elements).filter(item => item.element_id).length);
  });

  it('超过 10 行时行数据全部保留，整份结论仍算完整在卡上', () => {
    const content = `结论\n\n${table(23)}\n\n尾部`;
    const elements = body(content);
    expect(tables(elements)[0].rows).toHaveLength(23);
    expect(larkCardFinalOutputText(elements)).toBe(content);
    expect(() => larkCardRequestBody(input(content), {})).not.toThrow();
  });

  it('单元格里的管道符、行内代码和加粗按原样保留；表头去掉 Markdown 符号', () => {
    const rows = Array.from({ length: 6 }, (_, index) => `| \`a \\| b${index}\` | **重要** [链接](https://example.com/${index}) |`);
    const [component] = tables(body(['| `命令` | **说明** |', '|---|---|', ...rows].join('\n')));
    expect(component.columns.map((column: any) => column.display_name)).toEqual(['命令', '说明']);
    expect(Object.values(component.rows[0])).toEqual(['`a | b0`', '**重要** [链接](https://example.com/0)']);
  });

  it('列数对不齐、超过 50 列或缩进在列表里的表格保持 Markdown', () => {
    const uneven = `${table(6)}\n| 只有一格 |`;
    const wide = [Array.from({ length: 51 }, (_, i) => `| c${i} `).join('') + '|', '| --- '.repeat(51) + '|', ...Array.from({ length: 6 }, () => '| x '.repeat(51) + '|')].join('\n');
    const nested = `- 对比\n${table(6).split('\n').map(line => `  ${line}`).join('\n')}`;
    for (const content of [uneven, wide, nested]) {
      const elements = body(`结论\n\n${content}`);
      expect(tables(elements)).toEqual([]);
      expect(larkCardFinalOutputText(elements)).toBe(`结论\n\n${content}`);
    }
  });

  it('代码块里的表格原样留着', () => {
    const content = `示例\n\n\`\`\`\`md\n\`\`\`\n${table(8)}\n\`\`\`\n\`\`\`\``;
    expect(tables(body(content))).toEqual([]);
    expect(larkCardFinalOutputText(body(content))).toBe(content);
  });

  it('折叠部分的表格仍是面板里的 Markdown，表格组件只放在卡片根节点', () => {
    const content = [`开头${'。'.repeat(160)}`, table(7, '前'), '过渡说明'.repeat(120), table(8, '后'), '结尾'.repeat(150)].join('\n\n');
    const elements = body(content);
    const panel = elements.find(item => item.element_id === 'final_output_more');
    expect(panel).toBeDefined();
    expect(tables(elements)).toHaveLength(1);
    expect(all(panel).filter(item => item.tag === 'table')).toEqual([]);
    expect(markdownTables(panel)).toBe(1);
    expect(larkCardFinalOutputText(elements)).toBe(content);
  });

  it('多出的表格改成逐行列表，正文和前面的表格都留在卡上，不发附件', async () => {
    const content = ['六张对比表', ...Array.from({ length: 6 }, (_, index) => table(2, `第${index + 1}组`)), '结尾'].join('\n\n');
    const { service, result, card } = await deliver(content);
    expect(result.attachmentMessageId).toBeUndefined();
    expect(service.uploadFile).not.toHaveBeenCalled();
    expect(markdownTables(card.body.elements)).toBe(4);
    const text = JSON.stringify(card);
    expect(text).toContain('- **第5组1**；值：1');
    expect(text).toContain('- **第6组2**；值：2');
    expect(text).toContain('结尾');
    expect(result.elements.find(item => item.element_id === 'final_output')?.content).toBe(content);
  });

  it('表格组件和 Markdown 表格合计不超过 5 个', async () => {
    const content = [`开头${'。'.repeat(160)}`, table(7, '甲'), table(7, '乙'), table(2, '丙'), '过渡说明'.repeat(120), table(7, '丁'), table(2, '戊'), table(2, '己'), '结尾'.repeat(150)].join('\n\n');
    const { service, card } = await deliver(content);
    expect(service.uploadFile).not.toHaveBeenCalled();
    expect(all(card.body.elements).filter(item => item.tag === 'table').length + markdownTables(card.body.elements)).toBe(5);
    expect(JSON.stringify(card)).toContain('**己1**');
  });

  it('组件放不进预算时退回 Markdown 表格；Markdown 也放不下才走附件', async () => {
    const rows = (count: number) => ['| 甲 | 乙 | 丙 | 丁 | 戊 | 己 |', '|---|---|---|---|---|---|', ...Array.from({ length: count }, (_, i) => `| ${i} | b | c | d | e | f |`)].join('\n');
    const fits = await deliver(`结论\n\n${rows(320)}`);
    expect(fits.service.uploadFile).not.toHaveBeenCalled();
    expect(tables(fits.card.body.elements)).toEqual([]);
    expect(markdownTables(fits.card.body.elements)).toBe(1);
    expect(larkCardRequestBytes(fits.card)).toBeLessThanOrEqual(larkCardSafeLimits.bytes);
    const over = await deliver(`结论\n\n${rows(2_000)}`);
    expect(over.result.attachmentMessageId).toBe('om_file');
    expect(over.service.uploadFile.mock.calls[0]![0].data.toString()).toBe(`结论\n\n${rows(2_000)}`);
  });

  it('「需要你」行从正文拿走后，表格仍换成组件且完整性判断不变', () => {
    const content = `结论\n\n需要你：确认上线\n\n${table(9)}`;
    const elements = body(content);
    expect(tables(elements)).toHaveLength(1);
    expect(elements.find(item => item.element_id === 'need_you')).toBeDefined();
    expect(larkCardFinalOutputText(elements)).toBe(larkCardShownResult(content));
  });

  it('平台拒收带组件的卡时先换成 Markdown 重发，不直接变附件；重启后沿用这个结论', async () => {
    const { LarkServiceError } = await import('../api/client.js');
    const values = new Map<string, string>();
    const store = { get: async (key: string) => values.get(key), set: async (key: string, value: string) => { values.set(key, value); },
      compareAndSet: async (key: string, expected: string | undefined, value: string) => { if (values.get(key) !== expected) return false; values.set(key, value); return true; } };
    const send = vi.fn(async (_input: any) => ({ messageId: 'om_plain' }));
    send.mockRejectedValueOnce(new LarkServiceError('LARK_OPENAPI_ERROR', 'rejected', 502, { upstreamCode: 230099, upstreamHttpStatus: 400 }));
    const service = { send, uploadFile: vi.fn(), sendFile: vi.fn() };
    const content = `结论\n\n${table(9)}`;
    const run = () => sendLarkResult(service as any, { chatId: 'oc_1' }, { ...input(content), idempotencyKey: 'k_reject' }, { warn: vi.fn() }, store as any);
    const result = await run();
    expect(result).toMatchObject({ messageId: 'om_plain', plainResult: true });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![0].idempotencyKey).not.toBe(send.mock.calls[0]![0].idempotencyKey);
    expect(tables(buildLarkCard(send.mock.calls[1]![0]).body.elements as any[])).toEqual([]);
    expect(service.uploadFile).not.toHaveBeenCalled();
    expect(await run()).toMatchObject({ messageId: 'om_plain', plainResult: true });
    expect(send).toHaveBeenCalledTimes(2);
  });
});
