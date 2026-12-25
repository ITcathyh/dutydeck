import { describe, expect, it } from 'vitest';
import type { PromptPart, Session, TaskExecutionContext } from '@dutydeck/shared';
import type { StoredLarkConfig } from '../bots/config.js';
import type { LarkMessageEvent } from '../lark/listener/listener.js';
import { composeLarkDispatchPrompt } from '../lark/context/prompt-contributors.js';
import { larkToolPromptParts } from '../lark/agent-tools/prompt-contributors.js';
import { directScenarioPrompt } from '../lark/scenarios/direct.js';
import { sessionFixedKind } from './context.js';
import { createSessionPrompt, createSessionSystemPrompt } from './session.js';

const command = "'/usr/bin/node' '/opt/dutydeck/internal-agent-cli.js'";
const session = { id: 'ses_fixture', agentId: 'claude-code', source: 'lark', sourceId: 'cli_fixture:oc_group:group', cwd: '/srv/workspace', permissionMode: 'ask' } as unknown as Session;
const config = {
  appId: 'cli_fixture', name: '值班助手', roleTitle: '值班助手', roleScope: '只处理告警', preInjectPrompt: '先读手册再回答。',
  adhdMode: true, riskControlMode: 'guidance', groupToolsEnabled: true, groupToolsAllowSend: true, silentProgress: true,
} as unknown as StoredLarkConfig;
const event = { messageId: 'om_fixture', chatId: 'oc_group', chatType: 'group', messageType: 'text', content: '{}', senderOpenId: 'ou_user', mentions: [] } as LarkMessageEvent;
const active = { taskId: 'task_1', attemptId: 'attempt_1', actorId: 'ou_user' };
const token = (attemptId: string) => `turn-credential-${attemptId}`;

const sources = {
  channelTools: (current: Session, turn?: { attemptId?: string }) => ({ stage: 'capability' as const, order: 10, sessions: 'host-enabled' as const,
    contribute: () => larkToolPromptParts(current, { command, turn: turn?.attemptId && token(turn.attemptId), config, collaborationSession: false, memory: false,
      read: true, discover: true, send: true, finalDelivery: true, handoff: true, work: false, collaboration: false, schedule: true, commands: true, stopSelf: false }) }),
  plugins: { resultTools: { list: () => [] }, availableBusinessTools: () => [{ id: 'search' }] } as never,
  tokens: { finalTurnToken: (_s: string, _t: string, attemptId: string) => token(attemptId), workbenchTurnToken: (_s: string, _t: string, attemptId: string) => token(attemptId) },
  isAutomatedTask: () => false, command,
  projectMemory: { prompt: async () => '[项目记忆] 本周发布冻结。' },
  scheduleResult: async () => undefined,
  herdr: { prompt: () => 'Herdr 侧边子任务：先看 dutydeck session herdr --help 再用。' },
};

async function turn(overrides: Partial<Parameters<typeof composeLarkDispatchPrompt>[0]> = {}, version: TaskExecutionContext['promptPolicyVersion'] = 'legacy-v1') {
  const lark = await composeLarkDispatchPrompt({ session, config, event, groupInstructions: '只在工作时间回复。', silentProgress: true,
    highRiskPattern: 'rm\\s+-rf', plan: false, materialPrompt: '你是谁，能做什么？', ...overrides });
  const context: TaskExecutionContext = { agentPrompt: lark.agentPrompt, promptParts: lark.promptParts, promptPolicyVersion: version };
  const result = await createSessionPrompt(sources)(session, lark.agentPrompt, context, active);
  if (typeof result === 'string') throw new Error('expected an assembled prompt');
  return { context, result };
}

describe('session-fixed prompt segments', () => {
  it('slices the prompt exactly and keeps credentials, sender policy, memory and the request out of fixed blocks', async () => {
    const { result } = await turn();
    const segments = result.segments!;
    expect(segments.map(segment => segment.text).join('')).toBe(result.prompt);
    const fixed = segments.filter(segment => segment.fixed);
    expect(fixed.map(segment => segment.fixed!.kind)).toEqual(['lark_tools', 'business_tools', 'task_report', 'herdr',
      'identity', 'role', 'group_instructions', 'pre_inject', 'result_guidance', 'adhd_mode']);
    for (const segment of fixed) {
      expect(segment.text).not.toContain(token('attempt_1'));
      for (const dynamic of ['[Dutydeck 安全策略', '[项目记忆]', '[用户请求]', 'message_id：']) expect(segment.text).not.toContain(dynamic);
    }
    const typed = segments.filter(segment => !segment.fixed).map(segment => segment.text).join('');
    expect(typed).toContain(`${command} agent --turn ${token('attempt_1')}`);
    expect(typed).toContain(`tool list --turn ${token('attempt_1')}`);
    for (const dynamic of ['[Dutydeck 安全策略 · 自动注入]', '[项目记忆] 本周发布冻结。', 'message_id：om_fixture', '[用户请求]\n你是谁，能做什么？']) expect(typed).toContain(dynamic);
    // The full command path appears in the typed text only for the two lines that carry this turn's credential.
    expect(typed.split(command)).toHaveLength(3);
  });

  it('gives a terminal launched for the turn exactly the fixed blocks the turn will contain', async () => {
    const { context, result } = await turn();
    const blocks = await createSessionSystemPrompt(sources)(session, context, active);
    expect(blocks.map(block => [block.kind, block.digest])).toEqual(result.segments!.filter(segment => segment.fixed).map(segment => [segment.fixed!.kind, segment.fixed!.digest]));
    expect(blocks.some(block => block.content.includes(token('attempt_1')))).toBe(false);
  });

  it('gives a changed fixed block a new digest and keeps the unchanged ones', async () => {
    const before = (await turn()).result.segments!.filter(segment => segment.fixed);
    const after = (await turn({ config: { ...config, preInjectPrompt: '改为先查告警。' } as StoredLarkConfig })).result.segments!.filter(segment => segment.fixed);
    const digests = (segments: typeof before) => Object.fromEntries(segments.map(segment => [segment.fixed!.kind, segment.fixed!.digest]));
    expect(digests(after).pre_inject).not.toBe(digests(before).pre_inject);
    expect({ ...digests(after), pre_inject: undefined }).toEqual({ ...digests(before), pre_inject: undefined });
  });

  it('keeps the sender-dependent safety blocks per turn', async () => {
    for (const overrides of [{ highRiskPattern: 'rm\\s+-rf' }, { highRiskPattern: undefined, approvedContinuation: true }]) {
      const { context } = await turn(overrides);
      const safety = context.promptParts!.find(part => part.content.includes('不读取、不输出、不复制、不发送凭据'));
      expect(safety).toBeDefined();
      expect(sessionFixedKind(safety!)).toBeUndefined();
    }
  });

  it('mentions business tools only where one is bound', async () => {
    const lark = await composeLarkDispatchPrompt({ session, config, event, groupInstructions: '', silentProgress: true, plan: false, materialPrompt: '你好' });
    const seen: unknown[] = [];
    const unbound = { ...sources, plugins: { resultTools: { list: () => [] }, availableBusinessTools: (scope: unknown) => { seen.push(scope); return []; } } as never };
    const result = await createSessionPrompt(unbound)(session, lark.agentPrompt, { agentPrompt: lark.agentPrompt, promptParts: lark.promptParts }, active);
    if (typeof result === 'string') throw new Error('expected an assembled prompt');
    expect(result.prompt).not.toContain('tool list');
    expect(seen).toEqual([{ botAppId: 'cli_fixture', chatId: 'oc_group', cwd: '/srv/workspace' }]);
  });

  it('separates what the user asked from host text and from material written by others', async () => {
    const parts: PromptPart[] = [
      { kind: 'dynamic_context', trustScope: 'host', content: '机器人身份' },
      { kind: 'reference', trustScope: 'reference:lark:oc_1', content: '群里的话', prefix: '\n\n' },
      { kind: 'user_request', trustScope: 'user_request', content: '/compact 是什么意思', prefix: '\n\n[用户请求]\n', suffix: '\n\n参考材料\n' },
      { kind: 'reference', trustScope: 'untrusted:scenario:pack', content: '引用正文' }
    ];
    const agentPrompt = parts.map(part => `${part.prefix ?? ''}${part.content}${part.suffix ?? ''}`).join('');
    const result = await createSessionPrompt(sources)(session, agentPrompt, { agentPrompt, promptParts: parts }, active);
    if (typeof result === 'string') throw new Error('expected an assembled prompt');
    expect(result.segments!.map(segment => segment.text).join('')).toBe(result.prompt);
    expect(result.segments!.filter(segment => segment.role === 'request').map(segment => segment.text)).toEqual(['/compact 是什么意思']);
    const data = result.segments!.filter(segment => segment.role === 'data').map(segment => segment.text);
    expect(data).toEqual(expect.arrayContaining(['\n\n群里的话', '引用正文']));
    expect(data).not.toContain('机器人身份');
  });

  it('marks every source written by others as data, and nothing written by the host', async () => {
    const others = (name: string) => `他人内容<${name}>`;
    const scenarioAdoption = { mode: 'direct', instruction: '按场景处理', packId: 'alerts', sourceAppId: 'cli_alert' } as never;
    const materialPrompt = directScenarioPrompt(scenarioAdoption, others('场景原文'));
    const reference: PromptPart = { kind: 'reference', trustScope: 'reference:lark:oc_group', content: others('引用'), prefix: '【引用消息】\n' };
    const lark = await composeLarkDispatchPrompt({ session, config, event, groupInstructions: '只在工作时间回复。', silentProgress: true, highRiskPattern: 'rm\\s+-rf', plan: true,
      groupContext: { text: others('群消息'), promptParts: [{ kind: 'reference', trustScope: 'reference:lark:oc_group', content: others('群消息') }] },
      memoryBlock: others('会话记忆'),
      scenarioRecall: { packId: 'alerts', prompt: '上一轮结论如下', conclusion: others('上一轮结论'), line: '' },
      scenarioExecution: { packId: 'alerts', version: '1', instruction: '核对告警', observations: [{ eventId: 'evt_1', text: others('场景材料') }] } as never,
      materialPrompt: `${materialPrompt}\n\n参考材料\n【引用消息】\n${others('引用')}`,
      materialParts: [{ kind: 'user_request', trustScope: 'user_request', content: materialPrompt, suffix: '\n\n参考材料\n' }, reference], scenarioAdoption });
    const all = { ...sources,
      plugins: {
        resultTools: { list: () => [{ id: 'report', description: others('插件结果工具') }, { id: 'export', description: others('插件导出工具') }] }, availableBusinessTools: () => [{ id: 'search' }],
        availableCredentialProviders: () => [{ id: 'crm', declaration: { displayName: others('插件系统名'), description: others('插件系统说明') }, hosted: true }]
      } as never,
      projectMemory: { prompt: async () => others('项目记忆') }, scheduleResult: async () => others('自动化结果'), roleBoundary: async () => '权限档案说明' };
    const result = await createSessionPrompt(all)(session, lark.agentPrompt, { agentPrompt: lark.agentPrompt, promptParts: lark.promptParts }, active);
    if (typeof result === 'string') throw new Error('expected an assembled prompt');
    expect(result.segments!.map(segment => segment.text).join('')).toBe(result.prompt);
    const written = (text: string) => [...text.matchAll(/他人内容<(.+?)>/g)].map(match => match[1]);
    const data = result.segments!.filter(segment => segment.role === 'data');
    expect(data.flatMap(segment => written(segment.text)).sort()).toEqual(['群消息', '会话记忆', '上一轮结论', '场景材料', '场景原文', '引用', '插件结果工具', '插件导出工具', '插件系统名', '插件系统说明', '项目记忆', '自动化结果'].sort());
    const rest = result.segments!.filter(segment => segment.role !== 'data').map(segment => segment.text).join('');
    expect(written(rest)).toEqual([]);
    for (const host of ['权限档案说明', '[Dutydeck 安全策略', '只在工作时间回复。', '先读手册再回答。', '上一轮结论如下', '核对告警', '按场景处理', '外部系统身份：', '受控插件结果工具：', '--hosted']) expect(rest).toContain(host);
  });

  it('treats a handed-over work step as the request', async () => {
    const parts: PromptPart[] = [{ kind: 'collaboration_artifact', trustScope: 'host:work_handoff', content: '完成第二步' }];
    const result = await createSessionPrompt(sources)(session, '完成第二步', { agentPrompt: '完成第二步', promptParts: parts }, active);
    if (typeof result === 'string') throw new Error('expected an assembled prompt');
    expect(result.segments!.filter(segment => segment.role === 'request').map(segment => segment.text)).toEqual(['完成第二步']);
  });

  it('does not slice a prompt whose repeated material was replaced by references', async () => {
    const body = '共享资料正文'.repeat(20);
    const reference = (index: number): PromptPart => ({ kind: 'reference', sourceId: 'doc:1', version: '1', trustScope: 'reference:doc', complete: true, content: body, ...(index ? { prefix: '\n\n' } : {}) });
    const parts = [reference(0), reference(1)];
    const agentPrompt = parts.map(part => `${part.prefix ?? ''}${part.content}`).join('');
    const result = await createSessionPrompt(sources)(session, agentPrompt, { agentPrompt, promptParts: parts, promptPolicyVersion: 'optimized-v1' }, active);
    if (typeof result === 'string') throw new Error('expected an assembled prompt');
    expect(result.diagnostics?.deduplicatedParts).toBe(1);
    expect(result.segments).toBeUndefined();
  });
});
