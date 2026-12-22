import { describe, expect, it, vi } from 'vitest';
import { createLarkCardService } from './client.js';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const service = (answer: () => Response) => {
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => url.includes('tenant_access_token')
    ? json({ code: 0, tenant_access_token: 't-token', expire: 7200 }) : answer());
  return { fetcher, lark: createLarkCardService({ LARK_APP_ID: 'cli_speech', LARK_APP_SECRET: 'secret', LARK_API_RETRY_MAX_ATTEMPTS: '0' }, fetcher as never) };
};

describe('recognizeSpeech', () => {
  it('按飞书识别接口提交 base64 的 16k PCM', async () => {
    const { fetcher, lark } = service(() => json({ code: 0, data: { recognition_text: ' 帮我看下 ' } }));
    await expect(lark.recognizeSpeech(new Uint8Array([1, 2, 3]))).resolves.toBe('帮我看下');
    const [url, init] = fetcher.mock.calls.at(-1)!;
    expect(url).toContain('/open-apis/speech_to_text/v1/speech/file_recognize');
    expect(JSON.parse(String(init!.body))).toEqual({ speech: { speech: 'AQID' }, config: { file_id: expect.stringMatching(/^\w{16}$/), format: 'pcm', engine_type: '16k_auto' } });
  });

  it('接口报错时带上飞书错误码，响应缺字段时报错', async () => {
    await expect(service(() => json({ code: 99991672, msg: 'no scope' }, 400)).lark.recognizeSpeech(new Uint8Array(1)))
      .rejects.toMatchObject({ details: { upstreamCode: 99991672 } });
    await expect(service(() => json({ code: 0, data: {} })).lark.recognizeSpeech(new Uint8Array(1))).rejects.toMatchObject({ code: 'INVALID_LARK_RESPONSE' });
  });
});
