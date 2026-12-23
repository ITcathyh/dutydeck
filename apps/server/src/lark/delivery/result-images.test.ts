import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../../../tests/support/wait-for-defaults.js';
import { LarkServiceError } from '../api/client.js';
import { buildLarkCard, larkCardFinalOutputText, larkCardShownResult } from '../cards/layout.js';
import { artifactScratchDirectory } from './artifact-delivery.js';
import { readConfirmedLarkResult, sendLarkResult } from './result-delivery.js';
import { LarkResultImageUploads, resultImageLimits } from './result-images.js';

const png = (label = '') => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(label)]);
const config = { appId: 'cli_images', resultCardImages: true } as any;
const target = { chatId: 'oc_1' };
const log = { warn: vi.fn() };
let cwd: string;
let outside: string;
let values: Map<string, string>;
const store = () => ({ get: async (key: string) => values.get(key), set: async (key: string, value: string) => { values.set(key, value); },
  compareAndSet: async (key: string, expected: string | undefined, value: string) => { if (values.get(key) !== expected) return false; values.set(key, value); return true; } }) as any;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'dutydeck-result-images-')); outside = await mkdtemp(join(tmpdir(), 'dutydeck-result-outside-')); values = new Map();
  await writeFile(join(cwd, 'login.png'), png('login'));
});
afterEach(async () => { await Promise.all([cwd, outside].map(dir => rm(dir, { recursive: true, force: true }))); });

const fakeService = () => {
  let next = 0;
  return { uploadImage: vi.fn(async (input: any) => { await input.beforeSend?.(); return `img_v3_${++next}`; }), uploadFile: vi.fn(async (_input: any) => 'file_1'),
    sendFile: vi.fn(async (_input: any) => ({ messageId: 'om_file' })), send: vi.fn(async (_input: any) => ({ messageId: 'om_result' })) };
};
const setup = (options: { sessionMode?: string; taskMode?: string; riskPolicy?: any; boundary?: any; config?: any; limits?: Partial<typeof resultImageLimits>; privatePaths?: string[]; sessionId?: string } = {}) => {
  const service = fakeService();
  const sessionId = options.sessionId ?? 'ses_images';
  const uploads = new LarkResultImageUploads({ log, privatePaths: options.privatePaths ?? [], limits: { ...resultImageLimits, ...options.limits },
    runtime: { getSession: async () => ({ id: sessionId, cwd, permissionMode: options.sessionMode ?? 'full-trust' }) as any,
      getAcceptedTask: () => ({ input: { version: 2, executionOptions: { permissionMode: options.taskMode ?? 'full-trust' }, executionContext: { riskPolicy: options.riskPolicy } } }) as any },
    boundaryOf: async () => options.boundary });
  const images = (agent?: any[]) => uploads.forTask(service as any, { ...config, ...options.config }, sessionId, 'task_1', agent);
  const input = (content: string) => ({ state: 'completed' as const, taskId: 't1', taskName: '截图', readOnly: true, idempotencyKey: 'result_1',
    elements: [{ tag: 'markdown', element_id: 'final_output', content }] });
  const send = async (content: string, agent?: any[], beforeSend?: () => Promise<void>) =>
    sendLarkResult(service as any, target, input(content), log, store(), beforeSend, { images: await images(agent) });
  const card = () => buildLarkCard(service.send.mock.calls.at(-1)![0]) as any;
  return { service, uploads, images, input, send, card };
};
const text = (card: any) => JSON.stringify(card.body.elements);

describe('结果卡显示本地图片', () => {
  it('相对路径和绝对路径都上传并显示在原位置，说明文字保留；同一文件只传一次，落库仍是原文', async () => {
    const h = setup();
    const content = `改好了\n\n![登录页](./login.png)\n\n对照 ![再看一次](${join(cwd, 'login.png')}) 即可`;
    const result = await h.send(content);
    expect(h.service.uploadImage).toHaveBeenCalledOnce();
    expect(Buffer.from(h.service.uploadImage.mock.calls[0]![0].data)).toEqual(png('login'));
    const elements = h.card().body.elements;
    const shown = larkCardFinalOutputText(elements)!;
    expect(shown).toContain('![登录页](img_v3_1)\n');
    expect(shown.match(/登录页/g)).toHaveLength(2);
    expect(shown).toContain('对照 ![再看一次](img_v3_1) 即可');
    expect(shown).toBe(larkCardShownResult(content, h.service.send.mock.calls[0]![0]));
    expect(h.service.uploadFile).not.toHaveBeenCalled();
    expect(result.elements[0]!.content).toBe(content);
    expect(result.resultImages).toEqual({ keys: { './login.png': 'img_v3_1', [join(cwd, 'login.png')]: 'img_v3_1' }, agent: [], missing: 0 });
    expect(text(h.card())).not.toContain('没有显示');
  });

  it('百分号编码、file:// 和会话临时交付目录里的图片也能显示', async () => {
    const sessionId = `ses_images_${process.pid}`;
    const scratch = (await artifactScratchDirectory(sessionId))!;
    await mkdir(scratch, { recursive: true });
    try {
      await writeFile(join(scratch, 'out.png'), png('scratch')); await writeFile(join(cwd, 'a b.png'), png('space'));
      const h = setup({ sessionId });
      const result = await h.send(`![甲](${join(scratch, 'out.png')}) ![乙](a%20b.png) ![丙](file://${join(cwd, 'login.png')})`);
      expect(result.resultImages).toMatchObject({ missing: 0 });
      expect(h.service.uploadImage).toHaveBeenCalledTimes(3);
    } finally { await rm(scratch, { recursive: true, force: true }); }
  });

  it('范围外、凭据、符号链接、硬链接、非图片、实例私有目录和不存在的文件都不上传，如实说明', async () => {
    await writeFile(join(outside, 'secret.png'), png('secret'));
    await symlink(join(outside, 'secret.png'), join(cwd, 'linked.png'));
    await writeFile(join(cwd, 'source.png'), png('hard')); await link(join(cwd, 'source.png'), join(cwd, 'hard.png'));
    await mkdir(join(cwd, '.ssh')); await writeFile(join(cwd, '.ssh', 'id_rsa'), png('key'));
    await writeFile(join(cwd, 'fake.png'), 'token=not-an-image');
    await mkdir(join(cwd, 'data')); await writeFile(join(cwd, 'data', 'state.png'), png('state'));
    const h = setup({ privatePaths: [join(cwd, 'data')] });
    const targets = [join(outside, 'secret.png'), '../x.png', 'linked.png', 'hard.png', '.ssh/id_rsa', 'fake.png', 'data/state.png', 'missing.png'];
    const result = await h.send(targets.map((path, index) => `![图${index}](${path})`).join('\n\n'));
    expect(h.service.uploadImage).not.toHaveBeenCalled();
    expect(result.resultImages).toEqual({ keys: {}, agent: [], missing: targets.length });
    expect(text(h.card())).toContain(`有 ${targets.length} 张图片没有显示`);
    expect(text(h.card())).toContain('图3');
    expect(h.service.uploadFile).not.toHaveBeenCalled();
  });

  it('超过张数和总大小的不上传，前面的照常显示', async () => {
    for (let index = 0; index < 4; index++) await writeFile(join(cwd, `${index}.png`), png(String(index).repeat(100)));
    const content = Array.from({ length: 4 }, (_, index) => `![图${index}](${index}.png)`).join('\n\n');
    const count = setup({ limits: { count: 2 } });
    expect((await count.send(content)).resultImages).toMatchObject({ keys: { '0.png': 'img_v3_1', '1.png': 'img_v3_2' }, missing: 2 });
    values.clear();
    const size = setup({ limits: { totalBytes: 250 } });
    expect((await size.send(content)).resultImages).toMatchObject({ missing: 2 });
    expect(size.service.uploadImage).toHaveBeenCalledTimes(2);
  });

  it('单张超过 10 MiB 不上传', async () => {
    await writeFile(join(cwd, 'big.png'), Buffer.concat([png(), Buffer.alloc(10 * 1024 * 1024)]));
    const h = setup();
    expect((await h.send('![大图](big.png)')).resultImages).toMatchObject({ missing: 1 });
    expect(h.service.uploadImage).not.toHaveBeenCalled();
  });

  it('上传失败或超过时限不影响正文投递', async () => {
    await writeFile(join(cwd, 'slow.png'), png('slow'));
    const h = setup({ limits: { timeoutMs: 200 } });
    h.service.uploadImage.mockImplementation(async (input: any) => {
      if (input.filename === 'slow.png') return new Promise<string>(() => {});
      throw new Error('upload failed');
    });
    const result = await h.send('正文在\n\n![甲](login.png)\n\n![乙](slow.png)');
    expect(result).toMatchObject({ messageId: 'om_result', resultImages: { keys: {}, missing: 2 } });
    expect(text(h.card())).toContain('正文在');
    expect(text(h.card())).toContain('有 2 张图片没有显示');
  });

  it('代码块、行内代码和网址图片不处理', async () => {
    const h = setup();
    const content = ['````md', '```', '![a](login.png)', '```', '````', '`![b](login.png)` 和 ``![c](login.png)``', '![网址](https://example.com/a.png)'].join('\n');
    const result = await h.send(content);
    expect(h.service.uploadImage).not.toHaveBeenCalled();
    expect(result.resultImages).toBeUndefined();
    expect(larkCardFinalOutputText(h.card().body.elements)).toBe(content.replace('![网址]', '[网址]'));
  });

  it('Agent 直接返回的图片显示在正文之后；没有字节或不是图片的计入没显示', async () => {
    const h = setup();
    const result = await h.send('正文', [{ data: png('agent').toString('base64') }, { data: Buffer.from('nope').toString('base64') }, {}]);
    expect(result.resultImages).toEqual({ keys: {}, agent: ['img_v3_1'], missing: 2 });
    const elements = h.card().body.elements;
    const final = elements.findIndex((item: any) => item.element_id === 'final_output');
    expect(elements[final + 1].content).toContain('(img_v3_1)');
    expect(text(h.card())).toContain('有 2 张图片没有显示');
  });

  it('重试复用已上传的图片编号；重启后读回执也认得这份结果', async () => {
    const h = setup();
    h.service.send.mockRejectedValueOnce(new Error('network'));
    await expect(h.send('![登录页](login.png)')).rejects.toThrow('network');
    await writeFile(join(cwd, 'login.png'), png('changed'));
    const again = await h.send('![登录页](login.png)');
    expect(h.service.uploadImage).toHaveBeenCalledOnce();
    expect(h.service.send.mock.calls.map(([input]) => input.idempotencyKey)).toEqual(['result_1', 'result_1']);
    expect(h.service.send.mock.calls[1]![0].resultImages).toEqual(h.service.send.mock.calls[0]![0].resultImages);
    // 补发时会话已经改成需要审批：已经传过的编号照样沿用，不会变成另一份内容。
    const restarted = await sendLarkResult(h.service as any, target, h.input('![登录页](login.png)'), log, store());
    expect(restarted).toMatchObject({ messageId: 'om_result', resultImages: again.resultImages });
    expect(await readConfirmedLarkResult(h.service as any, target, h.input('![登录页](login.png)'), log, store())).toMatchObject({ messageId: 'om_result' });
    expect(h.service.send).toHaveBeenCalledTimes(2);
  });

  it('飞书拒收带图片的卡时退回文字重发一次，不变成附件；回执能找回', async () => {
    const h = setup();
    h.service.send.mockRejectedValueOnce(new LarkServiceError('LARK_OPENAPI_ERROR', 'rejected', 502, { upstreamCode: 230099, upstreamHttpStatus: 400 }));
    const result = await h.send('已完成\n\n![登录页](login.png)');
    expect(result).toMatchObject({ messageId: 'om_result', plainResult: true });
    expect(h.service.send).toHaveBeenCalledTimes(2);
    expect(h.service.uploadFile).not.toHaveBeenCalled();
    expect(text(h.card())).not.toContain('img_v3_1');
    expect(text(h.card())).toContain('登录页');
    expect(text(h.card())).toContain('有 1 张图片没有显示');
    expect(await readConfirmedLarkResult(h.service as any, target, h.input('已完成\n\n![登录页](login.png)'), log, store())).toMatchObject({ messageId: 'om_result' });
    // 文字版也被拒收，才走节选加附件。
    values.clear(); h.service.send.mockClear();
    const rejected = () => { throw new LarkServiceError('LARK_OPENAPI_ERROR', 'rejected', 502, { upstreamCode: 230099, upstreamHttpStatus: 400 }); };
    h.service.send.mockImplementationOnce(rejected).mockImplementationOnce(rejected);
    expect(await h.send('已完成\n\n![登录页](login.png)')).toMatchObject({ attachmentMessageId: 'om_file' });
    expect(h.service.send).toHaveBeenCalledTimes(3);
  });

  it('群已不许响应或轮次已失效时不上传，拦截原因照常抛出', async () => {
    const h = setup();
    const denied = new LarkServiceError('LARK_WRITE_OBSOLETE', 'obsolete', 409);
    await expect(h.send('![登录页](login.png)', undefined, async () => { throw denied; })).rejects.toBe(denied);
    expect(h.service.uploadImage).not.toHaveBeenCalled();
    expect(h.service.send).not.toHaveBeenCalled();
    let calls = 0;
    await expect(h.send('![登录页](login.png)', undefined, async () => { if (++calls > 1) throw denied; })).rejects.toBe(denied);
    expect(h.service.send).not.toHaveBeenCalled();
    expect([...values.keys()].filter(key => key.startsWith('lark.delivery.') && key.endsWith('.images'))).toEqual([]);
  });
});

describe('和 group send-file 同一口径：要审批的场合不自动上传', () => {
  const profile = (namedTools: string[]) => ({ id: 'p', name: 'P', tools: { read: true, edit: false, execute: false, network: false, subagent: false }, namedTools, commands: [], writableDirs: [] });
  const rule = (patch: any) => ({ id: 'r', category: { id: 'c', name: '发文件' }, commands: [], tools: [], ...patch });
  it.each([
    ['会话是 ask', { sessionMode: 'ask' }], ['会话是 approve-reads', { sessionMode: 'approve-reads' }],
    ['计划轮按 deny-all 执行', { taskMode: 'deny-all' }], ['任务按 ask 执行', { taskMode: 'ask' }], ['开关关闭', { config: { resultCardImages: false } }],
    ['高危规则命中发文件', { riskPolicy: { enabled: true, authorized: false, pattern: 'send-file' } }],
    ['高危规则无法判断', { riskPolicy: { enabled: true, authorized: false, pattern: '(' } }],
    ['权限档案没放行发文件', { boundary: { profiles: [profile([])], rules: [], mode: 'strict' } }],
    ['类别规则要求确认', { boundary: { profiles: [], rules: [rule({ commands: ['dutydeck agent group send-file'] })], mode: 'strict' } }]
  ] as const)('%s：不上传，保持文字，不加说明', async (_name, options) => {
    const h = setup(options as any);
    expect(await h.images()).toBeUndefined();
    const result = await h.send('![登录页](login.png)');
    expect(h.service.uploadImage).not.toHaveBeenCalled();
    expect(result.resultImages).toBeUndefined();
    expect(larkCardFinalOutputText(h.card().body.elements)).toBe('登录页');
    expect(text(h.card())).not.toContain('没有显示');
  });

  it.each([
    ['高危规则未命中', { riskPolicy: { enabled: true, authorized: false, pattern: '\\brm\\b' } }],
    ['发起人有高危权限', { riskPolicy: { enabled: true, authorized: true, pattern: 'send-file' } }],
    ['权限档案放行了发文件', { boundary: { profiles: [profile(['dutydeck:group.*'])], rules: [rule({ commands: ['rm'] })], mode: 'strict' } }]
  ] as const)('%s：照常上传', async (_name, options) => {
    const h = setup(options as any);
    expect((await h.send('![登录页](login.png)')).resultImages).toMatchObject({ missing: 0 });
  });
});
