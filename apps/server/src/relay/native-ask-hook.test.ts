import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { RelayAskBroker, type RelayAskChoice } from '@dutydeck/relay';
import { createRepositories } from '@dutydeck/storage';
import { createCliAdapter } from '@dutydeck/cli-adapters';
import { createRelayAskStore } from './ask-store.js';
import { readNativeAskPayload, runNativeAskHook } from './native-ask-hook.js';
import { targetGuard } from '../../../../tests/support/target-server.js';
import { lazyBundleForTest } from '../../../../tests/support/bundle-for-test.js';

const bundledCli = lazyBundleForTest('native-ask-hook', fileURLToPath(new URL('../cli.ts', import.meta.url)));
afterAll(() => bundledCli.cleanup());

const env = { dutydeck_relay_url: 'http://127.0.0.1/api/relay', dutydeck_relay_token: 'fixture-token' };
const payload = { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions: [
  { question: '要检查哪些项？', multiSelect: true, options: [
    { label: '代码', description: '检查实现' }, { label: '文档', description: '检查说明' },
  ] },
  { question: '下一步？', multiSelect: false, options: [{ label: '继续' }, { label: '暂停' }] },
] } };
const cleanup: Array<() => Promise<void>> = [];
const guards: Array<ReturnType<typeof targetGuard>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  for (const { strayRequests } of guards.splice(0)) expect(strayRequests).toEqual([]);
});

describe('native Claude questions over the session relay', () => {
  // refuse=true：服务端不收多题（升级期间的旧服务、内容过长），改为逐题。
  it.each([false, true])('executes the generated native hook as a real subprocess and returns exact answers to Claude (one by one: %s)', async refuse => {
    const received: any[] = [];
    const storedAskIds: string[] = [];
    const repositories = createRepositories(':memory:');
    const broker = new RelayAskBroker({ publish: async (_session, event) => {
      if (event.kind !== 'ask') return;
      if (event.questions) await broker.answer(event.askId!, '逐题回答', { answers: ['代码、文档', '稍后再继续'] });
      else await broker.answer(event.askId!, event.multiple ? '代码、文档' : '稍后再继续');
    } }, createRelayAskStore(repositories.config));
    const guard = targetGuard(request => request.method === 'POST' && request.url === '/api/relay/sessions/self/ask');
    guards.push(guard);
    const server = createServer(async (request, response) => {
      if (!guard.accept(request, response)) return;
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      let body: any;
      try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { request.socket.destroy(); return; }
      if (body.questions && refuse) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { code: 'RELAY_INVALID_ASK', message: '不支持' } }));
        return;
      }
      received.push({ url: request.url, token: request.headers.authorization, ...body });
      const result = await broker.register({ sessionId: 'ses_native', question: body.question, questionBody: body.questionBody,
        choices: body.choices as RelayAskChoice[], multiple: body.multiple, questions: body.questions });
      storedAskIds.push(result.askId);
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(result));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(async () => { await broker.close(); await broker.flush(); repositories.close(); await new Promise<void>(resolve => server.close(() => resolve())); });
    const port = (server.address() as { port: number }).port;
    const hookEnv = { ...env, dutydeck_relay_url: `http://127.0.0.1:${port}/api/relay`,
      dutydeck_relay_command: `'${process.execPath}' '${await bundledCli.path()}'` };
    const args = createCliAdapter('claude-code').buildArgs({ sessionId: 'ses_native', env: hookEnv });
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]!);
    const hook = settings.hooks.PreToolUse[0];
    expect(hook.matcher).toBe('^AskUserQuestion$');
    expect(hook.hooks[0].command).not.toContain('fixture-token');
    const result = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      const child = execFile('/bin/sh', ['-c', hook.hooks[0].command], {
        cwd: fileURLToPath(new URL('../../../../', import.meta.url)),
        env: { ...process.env, ...hookEnv }, timeout: 12_000,
      }, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }));
      child.stdin!.end(JSON.stringify(payload));
    });
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: {
      hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: {
        ...payload.tool_input, answers: { '要检查哪些项？': '代码、文档', '下一步？': '稍后再继续' },
      },
    } });
    if (!refuse) {
      expect(received).toEqual([{ url: '/api/relay/sessions/self/ask', token: 'Bearer fixture-token', requestId: expect.any(String), timeoutMs: 600_000,
        question: '请一起回答下面 2 个问题：\n\n1. 要检查哪些项？（可多选）\n   - 代码：检查实现\n   - 文档：检查说明\n\n2. 下一步？\n   - 继续\n   - 暂停',
        questions: [{ question: '要检查哪些项？', choices: [{ label: '代码', description: '检查实现' }, { label: '文档', description: '检查说明' }], multiple: true },
          { question: '下一步？', choices: [{ label: '继续' }, { label: '暂停' }] }] }]);
      expect(broker.listPending()).toHaveLength(0);
      return;
    }
    expect(received).toEqual([
      { url: '/api/relay/sessions/self/ask', token: 'Bearer fixture-token', requestId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/), question: '要检查哪些项？', questionBody: '要检查哪些项？',
        choices: [{ label: '代码', description: '检查实现' }, { label: '文档', description: '检查说明' }], multiple: true },
      { url: '/api/relay/sessions/self/ask', token: 'Bearer fixture-token', requestId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/), question: '下一步？', questionBody: '下一步？',
        choices: [{ label: '继续' }, { label: '暂停' }] },
    ]);
    expect(received[0].requestId).not.toBe(received[1].requestId);
    expect(storedAskIds.map(id => broker.get(id))).toMatchObject([
      { status: 'answered', question: '要检查哪些项？',
        choices: [{ label: '代码', description: '检查实现' }, { label: '文档', description: '检查说明' }] },
      { status: 'answered', question: '下一步？', choices: [{ label: '继续' }, { label: '暂停' }] }
    ]);
    expect(broker.get(storedAskIds[0]!)!.question).not.toContain('检查实现');
    expect(broker.listPending()).toHaveLength(0);
  });

  it('keeps a free-text reply to several questions whole and tells the Agent not to fill the gaps', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ status: 'answered', answer: '先看代码，其他你定' })));
    const { answers } = JSON.parse(await runNativeAskHook(payload, { env, fetcher })).hookSpecificOutput.updatedInput;
    expect(Object.keys(answers)).toEqual(['要检查哪些项？', '下一步？']);
    expect(answers['要检查哪些项？']).toContain('对这 2 个问题统一回复：\n先看代码，其他你定');
    expect(answers['要检查哪些项？']).toContain('不要代替用户选择');
    expect(answers['下一步？']).toContain('见第一题里的统一回复');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('asks one by one when the questions cannot fit one card', async () => {
    const long = { ...payload, tool_input: { questions: [{ ...payload.tool_input.questions[0]!, question: '背景'.repeat(2_000) }, payload.tool_input.questions[1]!] } };
    const fetcher = vi.fn(async (_url: any, _init?: any) => new Response(JSON.stringify({ status: 'answered', answer: '继续' })));
    await runNativeAskHook(long, { env, fetcher });
    expect(fetcher.mock.calls.map(([, init]) => JSON.parse(init.body).questions)).toEqual([undefined, undefined]);
  });

  it.each(['expired', 'cancelled'])('does not approve an unanswered native question: %s', async status => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ status }), { status: 200 }));
    const result = JSON.parse(await runNativeAskHook(payload, { env, fetcher }));
    expect(result.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(result.hookSpecificOutput.updatedInput).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('ignores other tool permissions and standalone sessions without sending anything', async () => {
    const fetcher = vi.fn();
    expect(await runNativeAskHook({ ...payload, tool_name: 'Bash' }, { env, fetcher })).toBe('');
    expect(await runNativeAskHook({ ...payload, hook_event_name: 'PermissionRequest' }, { env, fetcher })).toBe('');
    expect(await runNativeAskHook(payload, { env: {}, fetcher })).toBe('');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rejects ambiguous inputs before sending and does not leak transport details', async () => {
    const fetcher = vi.fn(async () => { throw new Error('fixture-secret'); });
    const result = await runNativeAskHook(payload, { env, fetcher });
    expect(result).not.toContain('fixture-secret');
    expect(JSON.parse(result).hookSpecificOutput.permissionDecision).toBe('deny');
    fetcher.mockClear();
    expect(JSON.parse(await runNativeAskHook({ ...payload, tool_input: { questions: [payload.tool_input.questions[0], payload.tool_input.questions[0]] } }, { env, fetcher }))
      .hookSpecificOutput.permissionDecision).toBe('deny');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('accepts a 1000-character description and rejects 1001 as a correctable format error before sending', async () => {
    const base = payload.tool_input.questions[1]!;
    const withDescription = (description: string) => ({ ...payload, tool_input: {
      questions: [{ ...base, options: [{ label: '继续', description }] }]
    } });
    const fetcher = vi.fn(async (_url: any, _init?: any) => new Response(JSON.stringify({ status: 'answered', answer: '继续' }), { status: 200 }));
    const description = '说'.repeat(1_000);
    const accepted = JSON.parse(await runNativeAskHook(withDescription(description), { env, fetcher }));
    expect(accepted.hookSpecificOutput.permissionDecision).toBe('allow');
    expect(fetcher).toHaveBeenCalledOnce();
    const request = JSON.parse(fetcher.mock.calls[0]![1].body);
    expect(request.questionBody).toBe('下一步？');
    expect(request.choices).toEqual([{ label: '继续', description }]);

    fetcher.mockClear();
    const rejected = JSON.parse(await runNativeAskHook(withDescription('说'.repeat(1_001)), { env, fetcher }));
    expect(rejected.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(rejected.hookSpecificOutput.permissionDecisionReason).toContain('1000');
    expect(rejected.hookSpecificOutput.permissionDecisionReason).toContain('缩短');
    expect(rejected.hookSpecificOutput.permissionDecisionReason).toContain('不要重复提交原请求');
    expect(rejected.hookSpecificOutput.permissionDecisionReason).not.toContain('稍后重试');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('bounds stdin and preserves questions with a prototype-like title', async () => {
    await expect(readNativeAskPayload(Readable.from([Buffer.alloc(1024 * 1024 + 1)]))).rejects.toThrow('too large');
    const native = { ...payload, tool_input: { questions: [{ ...payload.tool_input.questions[0], question: '__proto__' }] } };
    expect(await readNativeAskPayload(Readable.from([JSON.stringify(native)]))).toEqual(native);
    const result = JSON.parse(await runNativeAskHook(native, { env,
      fetcher: async () => new Response(JSON.stringify({ status: 'answered', answer: '代码' })) }));
    expect(Object.keys(result.hookSpecificOutput.updatedInput.answers)).toEqual(['__proto__']);
    expect(result.hookSpecificOutput.updatedInput.answers.__proto__).toBe('代码');
  });
});
