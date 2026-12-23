import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../../../../tests/support/wait-for-defaults.js';
import { atBot, colleagueHarness, deliverableStatuses, externalGroup, externalGroups, internalGroup, message, type ColleagueHarness } from './colleague-input.test-helpers.js';
import { externalResultWithheldReason } from '../../bots/group-facts.js';
import { LarkServiceError } from '../../bots/errors.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

const internal = internalGroup, external = externalGroup;
/** 一个群在任务执行期间的外部状态：用例改 status，或让查询失败。 */
async function start(config = {}) {
  const { status, groupManager } = externalGroups();
  const h = await colleagueHarness({ groupManager, config: { webBaseUrl: 'https://dock.example.test', ...config } });
  cleanups.push(h.close);
  await h.say(message('om_a', '修改接口', 'ou_alice', atBot));
  await h.running('修改接口');
  await vi.waitFor(() => expect(h.prompts).toHaveLength(1));
  return { ...h, status };
}
const saved = async (h: ColleagueHarness) => { const extra = (await h.repos.channelMappings.get(`lark-card:${h.config.appId}`, 'om_a'))?.extra; return extra ? JSON.parse(extra) : {}; };
const results = (h: ColleagueHarness) => h.cards.filter(card => card.cardKind === 'result');
const privates = (h: ColleagueHarness) => h.service.callOpenApi.mock.calls.filter(([, init]) => init.method === 'POST').map(([, init]) => init.body);
const sentToGroup = (h: ColleagueHarness) => h.service.reply.mock.calls.length + h.service.send.mock.calls.length + h.service.replyText.mock.calls.length + h.service.replyFile.mock.calls.length;

describe('任务执行期间群变成不许响应的外部群', () => {
  it('结果不发进群，私信发起人一次并记为没有送达；对账和重启都不再补发', async () => {
    const h = await start();
    h.status.mockResolvedValue(external);
    const before = sentToGroup(h);
    await h.finish(0);
    await vi.waitFor(async () => expect(await saved(h)).toMatchObject({ state: 'completed', final_delivery_state: 'failed', final_delivery_error: externalResultWithheldReason }));
    expect(sentToGroup(h)).toBe(before);
    expect(privates(h)).toHaveLength(1);
    expect(privates(h)[0]).toMatchObject({ receive_id: 'ou_alice' });
    expect(privates(h)[0]!.content).toContain('结果没有发到群里');
    expect(privates(h)[0]!.content).toContain('https://dock.example.test/');
    expect(privates(h)[0]!.content).not.toContain('已处理。');
    // 过程卡收尾时也不带内容。
    const last = h.cards.filter(card => card.cardKind !== 'result').at(-1);
    expect(h.textOf(last)).not.toContain('已处理。');
    await h.coordinator().reconcile(h.config);
    await h.restart();
    await h.coordinator().reconcile(h.config);
    // 之后又放行了也不补发这一轮，发起人已经知道去哪里看。
    h.status.mockResolvedValue(internal);
    await h.coordinator().reconcile(h.config);
    expect(sentToGroup(h)).toBe(before);
    expect(privates(h)).toHaveLength(1);
  });

  it('服务停着时任务做完、群已变成外部群：重启后的对账同样不发，只私信一次', async () => {
    const h = await start();
    h.coordinator().stop();
    await h.finish(0);
    await vi.waitFor(async () => expect((await h.task('修改接口'))?.status).toBe('completed'));
    h.status.mockResolvedValue(external);
    const before = sentToGroup(h);
    await h.restart();
    await vi.waitFor(async () => { await h.coordinator().reconcile(h.config); expect(await saved(h)).toMatchObject({ final_delivery_state: 'failed' }); });
    await h.restart();
    expect(sentToGroup(h)).toBe(before);
    expect(privates(h)).toHaveLength(1);
  });

  it('准备好结果、发送之前那一刻才变成外部群：同样不发', async () => {
    const h = await start();
    const { workflows } = h.coordinator().parts.core;
    const result = workflows.result.bind(workflows);
    vi.spyOn(workflows, 'result').mockImplementation(async (...args) => { h.status.mockResolvedValue(external); return result(...args); });
    await h.finish(0);
    await vi.waitFor(async () => expect(await saved(h)).toMatchObject({ final_delivery_state: 'failed' }));
    expect(results(h)).toEqual([]);
    expect(privates(h)).toHaveLength(1);
  });

  it('私信被飞书明确拒绝：照样收口，不反复重试，也不改发进群里', async () => {
    const h = await start();
    h.status.mockResolvedValue(external);
    h.service.callOpenApi.mockRejectedValue(new LarkServiceError('LARK_OPENAPI_ERROR', 'no permission', 502, { upstreamHttpStatus: 400 }));
    await h.finish(0);
    await vi.waitFor(async () => expect(await saved(h)).toMatchObject({ final_delivery_state: 'failed' }));
    await h.coordinator().reconcile(h.config);
    expect(h.service.callOpenApi).toHaveBeenCalledTimes(1);
    expect(results(h)).toEqual([]);
  });

  it.each([
    ['身份未知', async () => ({ state: 'unknown', denied: false })],
    ['查询失败', async () => { throw new Error('platform down'); }],
    ['是外部群但管理员允许', async () => ({ state: 'external', denied: false })]
  ])('%s：结果照常发进群里，只发一次，不私信', async (_name, status) => {
    const h = await start();
    h.status.mockImplementation(status);
    await h.finish(0);
    await vi.waitFor(async () => expect(await saved(h)).toMatchObject({ final_delivery_state: 'delivered' }));
    await h.coordinator().reconcile(h.config);
    await h.restart();
    expect(results(h)).toHaveLength(1);
    expect(h.textOf(results(h)[0])).toContain('已处理。');
    expect(privates(h)).toEqual([]);
  });

  it('提问卡不发进群，私信发起人一次；放行后发回群里，照常回答', async () => {
    const h = await start({ structuredAskCards: true });
    h.status.mockResolvedValue(external);
    const before = sentToGroup(h);
    const outcome = h.broker.register({ sessionId: (await h.runtime.listSessions())[0]!.id, question: '密钥放在哪里？', timeoutMs: 60_000 });
    await vi.waitFor(() => expect(privates(h)).toHaveLength(1));
    expect(privates(h)[0]!.content).toContain('等你回答一个问题');
    expect(privates(h)[0]!.content).not.toContain('密钥放在哪里');
    await h.coordinator().reconcile(h.config);
    expect(sentToGroup(h)).toBe(before);
    expect(privates(h)).toHaveLength(1);
    h.status.mockResolvedValue(internal);
    const asked = async () => (await h.repos.config.list!(`lark.interaction.${h.config.appId}.`)).map(row => JSON.parse(row.value)).find(item => item.kind === 'ask');
    await vi.waitFor(async () => { await h.coordinator().reconcile(h.config); expect((await asked())?.cardId).toBeTruthy(); });
    await h.say(message('om_a2', '放在保险箱', 'ou_alice'));
    await expect(outcome).resolves.toMatchObject({ status: 'answered', answer: '放在保险箱' });
    expect(privates(h)).toHaveLength(1);
  });
});

describe('任务执行期间群变成不许响应的外部群：其他主动发进群的内容', () => {
  const texts = (h: ColleagueHarness) => privates(h).map(body => body.content as string);

  it('还在排队的下一条请求不执行，也不在群里说明，私信发起人', async () => {
    const h = await start();
    await h.say(message('om_a2', '再补一份文档', 'ou_alice', atBot));
    await vi.waitFor(async () => expect((await h.inbox('om_a2'))?.state).toBeTruthy());
    h.status.mockResolvedValue(external);
    const before = sentToGroup(h);
    await h.finish(0);
    await vi.waitFor(() => expect(texts(h).length).toBeGreaterThan(0));
    await h.coordinator().reconcile(h.config);
    expect(sentToGroup(h)).toBe(before);
    expect(h.prompts).toHaveLength(1);
    expect(await h.inbox('om_a2')).toMatchObject({ state: 'failed' });
    expect(texts(h).filter(text => text.includes('没有执行'))).toHaveLength(1);
  });

  it('会话启动期间群变成外部群：不发执行过程卡，照常做完并私信发起人', async () => {
    const h = await start();
    const launch = h.runtime.start.bind(h.runtime);
    vi.spyOn(h.runtime, 'start').mockImplementation(async (...args) => { h.status.mockResolvedValue(external); return launch(...args); });
    const before = sentToGroup(h);
    await h.say(message('om_n', '另一件事', 'ou_alice', { ...atBot, threadId: 'omt_new', rootId: 'om_n' }));
    await h.finish(1);
    await vi.waitFor(() => expect(texts(h).filter(text => text.includes('另一件事') && text.includes('已经结束'))).toHaveLength(1));
    expect(sentToGroup(h)).toBe(before);
  });

  it('还有建议没处理时任务结束：不改建议卡、不发提醒，私信发起人一次；放行后补上建议卡', async () => {
    const h = await start({ colleagueInput: 'adopt' });
    await h.say(message('om_b', '把超时改成 5 秒', 'ou_bob'));
    await vi.waitFor(() => expect(h.suggestionCards()).toHaveLength(1));
    h.status.mockResolvedValue(external);
    const before = sentToGroup(h);
    await h.finish(0);
    await vi.waitFor(() => expect(texts(h).filter(text => text.includes('同事的建议没处理'))).toHaveLength(1));
    await h.coordinator().reconcile(h.config);
    expect(sentToGroup(h)).toBe(before);
    expect(h.suggestionCards()).toHaveLength(1);
    expect(texts(h).join()).not.toContain('把超时改成 5 秒');
    h.status.mockResolvedValue(internal);
    await vi.waitFor(async () => { await h.coordinator().reconcile(h.config); expect(h.textOf(h.suggestionCards().at(-1))).toContain('任务已经结束'); });
    expect(texts(h).filter(text => text.includes('同事的建议没处理'))).toHaveLength(1);
  });

  it.each(deliverableStatuses)('%s：建议没处理的提醒照常发进群里', async (_name, status) => {
    const h = await start({ colleagueInput: 'adopt' });
    await h.say(message('om_b', '把超时改成 5 秒', 'ou_bob'));
    h.status.mockImplementation(status);
    await h.finish(0);
    await vi.waitFor(() => expect(h.cards.filter(card => card.taskName === '还有建议没处理')).toHaveLength(1));
    expect(privates(h)).toEqual([]);
  });

  it('Agent 代发的命令：不在群里发回执，也不执行，告诉 Agent 原因；身份未知时照常执行', async () => {
    const h = await start();
    const task = (await h.task('修改接口'))!;
    const command = () => h.coordinator().agentCommand({ sessionId: task.sessionId, taskId: task.id, actorId: 'ou_alice', command: '/queue' });
    h.status.mockResolvedValue(external);
    const before = sentToGroup(h);
    await expect(command()).rejects.toMatchObject({ code: 'AGENT_COMMAND_REJECTED', message: expect.stringContaining('命令没有执行') });
    expect(sentToGroup(h)).toBe(before);
    h.status.mockResolvedValue({ state: 'unknown', denied: false });
    await expect(command()).resolves.toMatchObject({ executed: true });
    expect(sentToGroup(h)).toBe(before + 1);
  });
});
