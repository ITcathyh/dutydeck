import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '@dutydeck/shared';
import { isLarkRetryFutile, larkGroupCachedErrorAlerts, larkGroupErrorReason } from './alerts.js';
import { renderLarkResultElements } from './renderer.js';

const failure = (data: Record<string, unknown>): AgentEvent[] => [{ id: 'e', sessionId: 's', sequence: 1, timestamp: '2026-12-23T00:00:00Z', type: 'error', data }];
const shown = (data: Record<string, unknown>, chatType: string) =>
  String(renderLarkResultElements(failure(data), { state: 'failed', chatType }).find(item => item.element_id === 'execution_alert_0')?.content);

describe('失败原因', () => {
  // 前六条是近 60 天真实出现过的原文。
  it.each([
    ['终端核对没过', { message: 'Claude 硬换行前的尾随空白无法在最终输入视图中完整核对；本条消息没有写入。' }, '这条消息没有送进 Agent，没有执行，可以直接重试。'],
    ['输入框里有草稿', { message: 'Claude 当前输入框不是空白，可能有人工草稿、/compact 或 slash 菜单；本条消息没有写入，请处理后重发。' }, '这条消息没有送进 Agent，没有执行。Agent 的输入框里还有别的内容，可以稍后重试；还是不行，发送 /new 开一个新对话再发。'],
    ['Codex 没启动好', { message: 'Codex 启动尚未就绪，请打开终端检查启动状态后再发送任务。' }, 'Agent 没有启动成功，这条消息没有执行，可以直接重试；还是不行，请联系管理员。'],
    ['找不到原来的对话', { message: 'The current Claude session has no verified resumable conversation; refusing to resume an older context' }, '找不到原来的对话，这条消息没有执行。发送 /new 开一个新对话，再发一次；之前聊过的内容不会带过去。'],
    ['没有回复', { message: 'Claude 未产生模型回复，请重试此任务。', code: 'provider_no_model_reply' }, 'Agent 没有给出回复，前面的步骤可能已经做过。可以重试，也可以先问它做到了哪一步。'],
    ['等待超时', { message: 'The operation was aborted due to timeout' }, '等待超时，这次没有做完，可能已经做了一部分。可以重试，也可以先问它做到了哪一步。'],
    ['模型服务重试后仍超时', { code: 'native_task_failed', message: 'stream disconnected before completion: the upstream did not respond in time (timeout) and the upstream attempt budget is exhausted' }, '模型服务响应超时，重试次数已用完。前面的步骤可能已经执行，请先核对进度，再决定是否重试。'],
    ['停在确认页', { message: 'Claude 启动停在“信任目录”确认框，请在终端里选择后再发送任务。' }, 'Agent 启动时停在一个需要人工确认的页面，这条消息没有执行。请联系管理员处理后再重试。'],
    ['消息太长', { message: '这条消息太长，终端输入框放不下，没有写入。请拆成几条，或把内容作为文件发送。' }, '这条消息太长，没有送进 Agent，没有执行。请拆成几条，或把内容存成文件再发。'],
    ['正在压缩', { message: '上下文压缩还没结束，或无法确认终端已恢复，本条消息没有写入。请稍后重发；一直这样请发 /new 开新会话。' }, 'Agent 还在整理前面的对话，这条消息没有执行。请稍后重试；一直这样，发送 /new 开一个新对话再发。'],
    ['安全检查没接好', { message: '当前终端没有完整的凭据守卫接线。请重开会话后再发，本轮消息尚未写入。' }, '这个对话的安全检查没有准备好，这条消息没有执行。发送 /new 开一个新对话，再发一次。'],
    ['取消没成功', { message: '取消排队任务失败：TASK_NOT_QUEUED' }, '没能取消这条排队的消息，它可能已经开始执行。发送 /status 可以查看现在的状态。'],
    ['中断没成功', { message: '中断任务失败：DRIVER_STOP_UNVERIFIED' }, '没能停下这次任务，它可能还在执行。请稍后再点一次「中断」；还是不行，请联系管理员。'],
    ['工具调用写坏了', { message: 'API Error: 400 The tool call history in this request could not be encoded for this model. Check the function names and JSON arguments of earlier assistant tool calls.', code: 'CLI_PROGRAM_STATUS_ERROR' }, '模型写坏了一次工具调用，原来的对话接不下去了。这次没有做完，可能已经做了一部分。可以重试，会自动开一个新对话；之前聊过的内容不会带过去。']
  ])('%s：群聊和私聊都说清有没有执行、下一步做什么', (_name, data, expected) => {
    expect(shown(data, 'group')).toBe(expected);
    expect(shown(data, 'p2p')).toBe(expected);
    expect(expected).not.toMatch(/终端|Web|[A-Z]{3,}_/);
  });

  it.each([
    [{ message: '任意驱动原文 /srv/secret', code: 'PROMPT_NOT_WRITTEN' }, '没有执行，可以直接重试'],
    [{ message: 'spawn failed at /srv/secret', code: 'START_FAILED' }, 'Agent 没有启动成功，这条消息没有执行'],
    [{ message: 'API Error: Request rejected (429) · upstream account capacity at /srv/secret', code: 'CLI_PROGRAM_STATUS_ERROR' }, '额度用完了，或者请求太频繁'],
    [{ message: 'API Error: 401 Invalid authentication /srv/secret', code: 'CLI_PROGRAM_STATUS_ERROR' }, '登录失效'],
    [{ message: 'API Error: 503 /srv/secret', code: 'CLI_PROGRAM_STATUS_ERROR' }, '模型服务暂时不可用'],
    [{ message: 'provider failed /srv/secret', code: 'ACP_PROVIDER_TERMINAL_ERROR', detailCode: 'usage_limit_exceeded' }, '额度用完了，或者请求太频繁'],
    [{ message: 'provider failed /srv/secret', code: 'ACP_PROVIDER_TERMINAL_ERROR', detailCode: 'auth_required' }, '登录失效'],
    [{ message: '连续 10 分钟无进展 /srv/secret', code: 'AGENT_IDLE_TIMEOUT', timeoutMinutes: 10 }, '10 分钟没有任何输出，已停止。前面的步骤可能已经做过'],
    [{ message: 'Claude response exceeded the output token maximum at /srv/secret', code: 'claude_api_max_output_tokens' }, '回答太长，没有写完，内容不完整。回复「继续」可以接着写。'],
    [{ message: 'something new at /srv/secret' }, '这次没有做完，可能已经做了一部分']
  ])('群里按错误类别给固定文案，不透传原文 %j', (data, expected) => {
    const text = shown(data, 'group');
    expect(text).toContain(expected);
    expect(text).not.toMatch(/secret|Web|[A-Z]{3,}_|API/);
  });

  it('旧卡重写时不会把已经写好的说明再改成兜底文案', () => {
    for (const data of [{ code: 'PROMPT_NOT_WRITTEN' }, { code: 'claude_api_max_output_tokens' }, { code: 'AGENT_IDLE_TIMEOUT', timeoutMinutes: 10 }, { code: 'START_FAILED' }, { code: 'EACCES' }, {}]) {
      const content = larkGroupErrorReason(data);
      expect(larkGroupCachedErrorAlerts([{ tag: 'markdown', element_id: 'execution_alert_0', content }])?.[0]?.content).toBe(content);
    }
  });
});

describe('重试按钮', () => {
  it.each([
    [{ message: 'Claude 硬换行前的尾随空白无法在最终输入视图中完整核对；本条消息没有写入。' }, false],
    [{ message: 'Codex 启动尚未就绪，请打开终端检查启动状态后再发送任务。' }, false],
    [{ message: 'Claude 未产生模型回复，请重试此任务。', code: 'provider_no_model_reply' }, false],
    [{ message: 'The current Claude session has no verified resumable conversation; refusing to resume an older context' }, true],
    [{ message: '这条消息太长，终端输入框放不下，没有写入。请拆成几条，或把内容作为文件发送。' }, true],
    [{ message: '回答超过长度上限，没有写完。', code: 'claude_api_max_output_tokens' }, true],
    [{ message: 'API Error: 400 The tool call history in this request could not be encoded for this model. Check the function names and JSON arguments of earlier assistant tool calls.', code: 'CLI_PROGRAM_STATUS_ERROR' }, false]
  ])('文案说可以重试就给按钮，说要换对话或改消息就不给 %j', (data, futile) => {
    expect(isLarkRetryFutile(failure(data))).toBe(futile);
    expect(larkGroupErrorReason(data).includes('重试')).toBe(!futile);
  });
});
