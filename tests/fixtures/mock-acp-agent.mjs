import { execFile } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });
const send = message => process.stdout.write(`${JSON.stringify(message)}\n`);
const sessions = new Set();
const imageFixture = process.env.mock_acp_image_fixture === '1';
let reportedCost = 0;
const pending = new Map();
const log = (method, extra = {}) => {
  if (process.env.mock_acp_call_log) appendFileSync(process.env.mock_acp_call_log, `${JSON.stringify({ method, pid: process.pid, ...extra })}\n`);
};
log('spawn');
// A prompt held open for `_session/steering`; settled by a steer or session/cancel.
let steerable;
const request = (method, params) => new Promise(resolve => { const id = `mock-request-${Date.now()}`; pending.set(id, resolve); send({ jsonrpc: '2.0', id, method, params }); });

rl.on('line', async line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const { id, method, params = {} } = message;
  if (method) log(method, method === 'session/prompt' ? { prompt: (params.prompt ?? []).map(p => p.text ?? '').join('') } : {});
  if (!method && pending.has(id)) { pending.get(id)(message.result); pending.delete(id); return; }
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion, agentCapabilities: { loadSession: true, promptCapabilities: { image: imageFixture, audio: false, embeddedContext: false } }, authMethods: [], agentInfo: { name: process.env.mock_acp_agent_name ?? 'Dutydeck Mock ACP', version: '1.0.0' }, ...(process.env.mock_acp_steering === '1' ? { _meta: { steering: { supported: true } } } : {}) } });
  }
  if (method === 'session/new') {
    const sessionId = `mock-${Date.now()}`; sessions.add(sessionId);
    if (process.env.mock_acp_compact === '1') send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: 'Native context compaction', input: null }] } } });
    const configOptions = process.env.MOCK_VENDOR_TOKEN
      ? [{ type: 'select', id: 'model', name: 'Model', category: 'model', currentValue: 'bridged-model', options: [{ value: 'bridged-model', name: 'Bridged Model' }] }]
      : undefined;
    return send({ jsonrpc: '2.0', id, result: { sessionId, ...(configOptions ? { configOptions } : {}) } });
  }
  if (method === 'session/load' || method === 'session/resume') {
    if (process.env.mock_acp_reject_unknown_load === '1' && !sessions.has(params.sessionId)) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Resource not found: ${params.sessionId}` } });
    sessions.add(params.sessionId);
    if (process.env.mock_acp_compact === '1') send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: 'Native context compaction', input: null }] } } });
    return send({ jsonrpc: '2.0', id, result: {} });
  }
  if (method === 'session/prompt') {
    const prompt = (params.prompt ?? []).map(p => p.text ?? '').join('');
    if (imageFixture) {
      const path = prompt.match(/已下载到本地：([^\n]+?)。/)?.[1];
      const bytes = path ? readFileSync(path) : undefined;
      const receipt = { path, size: bytes?.length, sha256: bytes && createHash('sha256').update(bytes).digest('hex'), blockTypes: params.prompt.map(block => block.type) };
      const content = { type: 'text', text: `attachment receipt: ${JSON.stringify(receipt)}` };
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content } } });
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }
    const herdrCommand = prompt.match(/herdr command: (.*)/);
    if (herdrCommand) {
      const args = JSON.parse(herdrCommand[1]);
      const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
      const output = await new Promise((resolve, reject) => execFile('/bin/sh', ['-c', `${process.env.dutydeck_herdr_command} ${args.map(quote).join(' ')}`], { timeout: 20000 }, (error, stdout) => error ? reject(error) : resolve(stdout)));
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: output || 'Herdr CLI completed with no stdout' } } } });
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }
    if (prompt.includes('report herdr environment')) {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^HERDR_/i.test(key) || key.startsWith('dutydeck_herdr_')));
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(env) } } } });
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }
    if (prompt.includes('report bridged environment')) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Bridged: ${process.env.MOCK_VENDOR_TOKEN ?? 'missing'}` } } } });
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }
    if (prompt.includes('large plain content fixture')) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Large start ' + '字'.repeat(100_000) + ' Large end' } } } });
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }
    if (prompt.includes('structured content fixture')) {
      const update = update => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update } });
      update({ sessionUpdate: 'tool_call', toolCallId: 'structured-tool', title: 'Create report', status: 'in_progress', content: [] });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'structured-tool', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Report body' } }, { type: 'content', content: { type: 'resource_link', uri: 'file:///work/report.html', name: 'Report', mimeType: 'text/html' } }] });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', mimeType: 'image/png', data: 'YWJj' } });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'resource', resource: { uri: 'file:///work/report.html', mimeType: 'text/html', text: '<h1>Report</h1>' } } });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'resource_link', uri: 'https://example.test/report', name: 'Report' } });
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }
    if (prompt.includes('crash')) process.exit(17);
    if (prompt.includes('wait for steering')) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'waiting for steering' } } } });
      const stopReason = await new Promise(resolve => { steerable = { sessionId: params.sessionId, decline: prompt.includes('decline'), resolve }; });
      steerable = undefined;
      return send({ jsonrpc: '2.0', id, result: { stopReason } });
    }
    if (prompt.includes('report usage') || prompt.includes('report tokens')) {
      // report usage 仿 claude-agent-acp：usage_update 带会话累计成本，PromptResponse.usage 是本轮 token；report tokens 仿 codex-acp，只有 token。
      if (prompt.includes('report usage')) {
        reportedCost += 0.25;
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'usage_update', used: 1200, size: 200000, cost: { amount: reportedCost, currency: 'USD' }, ...(prompt.includes('rate limits') ? { _meta: { '_claude/rateLimit': { rateLimitType: 'five_hour', utilization: 0.42, resetsAt: 1791000000, unifiedWindows: { five_hour: { utilization: 0.42, resetsAt: 1791000000 }, seven_day: { utilization: 0.75, resetsAt: 1791500000 }, ignored: { secret: 'private' } }, ignored: 'private' } } } : {}) } } });
      }
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'usage reported' } } } });
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 30, cachedWriteTokens: 5, totalTokens: 155 } } });
    }
    if (prompt.startsWith('native choices: ')) {
      const requests = JSON.parse(prompt.slice('native choices: '.length));
      for (const { options, ...fields } of requests) {
        const decision = await request('session/request_permission', { sessionId: params.sessionId,
          toolCall: { title: 'Controlled action', kind: 'execute', status: 'pending', toolCallId: 'reused-tool', content: [], locations: [], ...fields }, options });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(decision.outcome) } } } });
      }
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }
    if (prompt.startsWith('agent command permission: ')) {
      const decision = await request('session/request_permission', { sessionId: params.sessionId,
        toolCall: { title: 'Run agent command', kind: 'execute', status: 'pending', toolCallId: 'agent-command', rawInput: { command: prompt.slice('agent command permission: '.length) }, content: [], locations: [] },
        options: [{ kind: 'allow_once', name: 'Allow', optionId: 'allow' }, { kind: 'reject_once', name: 'Deny', optionId: 'deny' }] });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(decision.outcome) } } } });
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }
    if (prompt.includes('permission')) {
      const decision = await request('session/request_permission', { sessionId: params.sessionId, toolCall: { title: 'Edit a file', kind: 'edit', status: 'pending', toolCallId: 'permission-tool', content: [], locations: [{ path: 'config.json' }], ...(prompt.includes('permission guessed read') ? { title: 'Read and delete: config.json', kind: undefined } : {}), ...(prompt.includes('permission declared read') ? { title: 'Read config.json', kind: 'read' } : {}), ...(prompt.includes('permission details') ? { title: 'Run', kind: 'execute', locations: [], rawInput: { description: '运行项目测试', command: 'pnpm test --token=synthetic-cli-secret && echo synthetic-env-secret', cwd: '/work/project', path: '/work/project/config.ts', content: 'PRIVATE FILE CONTENT', nested: { arbitrary: 'DO NOT DISPLAY' } } } : {}) }, options: [{ kind: 'allow_once', name: 'Allow', optionId: 'allow' }, { kind: 'reject_once', name: 'Deny', optionId: 'deny' }] });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Permission: ${decision.outcome.outcome} ${JSON.stringify(decision.outcome)}` } } } });
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }
    if (prompt.includes('active longer than timeout')) {
      for (let index = 1; index <= 3; index++) {
        await new Promise(resolve => setTimeout(resolve, Number(process.env.mock_acp_heartbeat_ms ?? 1_100)));
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `heartbeat ${index}` } } } });
      }
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'long task completed' } } } });
      return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }
    const toolCallId = 'mock-tool-1';
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Considering the request' } } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId, title: 'Inspect workspace', kind: 'read', status: 'in_progress', rawInput: { path: '.' }, content: [], locations: [] } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', rawOutput: { files: [] }, content: [] } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Mock reply: ${prompt}` } } } });
    return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
  if (method === '_session/steering') {
    const text = (params.prompt ?? []).map(p => p.text ?? '').join('');
    // An agent that takes the request and never answers it, or drops the connection instead.
    if (text.includes('never answer')) return send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'steering unanswered' } } } });
    if (text.includes('drop connection')) process.exit(18);
    if (!steerable || steerable.sessionId !== params.sessionId || steerable.decline) return send({ jsonrpc: '2.0', id, result: params._meta?.steering?.idleBehavior === 'promptRequired' ? { outcome: 'promptRequired', reason: 'noRunningTurn' } : { outcome: 'startedNewTurn' } });
    send({ jsonrpc: '2.0', id, result: { outcome: 'injected' } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Steered: ${text}` } } } });
    return steerable.resolve('end_turn');
  }
  if (method === 'session/cancel') { steerable?.resolve('cancelled'); return; }
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported method ${method}` } });
});
