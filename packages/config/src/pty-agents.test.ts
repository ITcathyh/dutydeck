import { describe, expect, it, vi } from 'vitest';
import { agentProbeTarget, builtinAgents, loadConfig, type PtyAgentContribution } from './index.js';
import { toPublicAgent } from '@dutydeck/shared';
import { commandExists } from '@dutydeck/shared/execution';
import { PTY_AGENT_CONTRIBUTIONS } from '../../pty-driver/src/contributions.js';

// ACPX 发现固定返回 claude/codex 两个内置 agent，与真实环境解耦
vi.mock('@dutydeck/acp-client', () => ({
  listAcpxBuiltinAgents: vi.fn(() => [
    { id: 'claude', argv: ['/bin/claude-acp'] },
    { id: 'codex', argv: ['/bin/codex-acp'] }
  ])
}));

// 放行 node 本体（cliVersion 走真实 spawnSync，node --version 秒回，不会卡 timeout）
// 以及 ACPX mock 对应的两个 cli，否则 ACPX 内置 agent 会被 commandExists 过滤掉
vi.mock('@dutydeck/shared/execution', () => ({
  commandExists: vi.fn((command: string) => command === process.execPath || command === 'claude' || command === 'codex')
}));

const mockCommandExists = vi.mocked(commandExists);

describe('builtinAgents PTY contributions', () => {
  it('returns only ACPX agents when no PTY contributions are given', () => {
    const agents = builtinAgents('/tmp/dutydeck-pty-test');
    expect(agents.map(agent => agent.id)).toEqual(['claude', 'codex', 'codex-acp']);
    expect(agents.every(agent => agent.protocol === 'acp')).toBe(true);
  });

  it('includes PTY contributions whose command exists with pty-cli protocol and defaults', () => {
    const contribution: PtyAgentContribution = { id: 'gemini', name: 'Gemini', command: process.execPath };
    const agents = builtinAgents('/tmp/dutydeck-pty-test', [contribution]);
    const gemini = agents.find(agent => agent.id === 'gemini');
    expect(gemini).toBeDefined();
    expect(gemini?.protocol).toBe('pty-cli');
    expect(gemini?.args).toEqual([]);
    expect(gemini?.builtin).toBe(true);
    expect(gemini?.permissionMode).toBe('ask');
    expect(gemini?.version).toBeTruthy();
    expect(gemini?.cwd).toBe('/tmp/dutydeck-pty-test');
  });

  it('propagates the contribution\'s declared capabilities instead of hardcoding resume:true', () => {
    // gemini 每次都是全新会话，没有 resume——贡献方显式声明后必须原样传播，
    // 否则 UI/runtime 会把它当成可恢复会话。
    const contribution: PtyAgentContribution = {
      id: 'gemini', name: 'Gemini', command: process.execPath,
      capabilities: { pause: false, resume: false },
    };
    const agents = builtinAgents('/tmp/dutydeck-pty-caps', [contribution]);
    expect(agents.find(agent => agent.id === 'gemini')?.capabilities).toEqual({ pause: false, resume: false });
  });

  it('falls back to the conservative default when a contribution omits capabilities', () => {
    const contribution: PtyAgentContribution = { id: 'nocaps', name: 'NoCaps', command: process.execPath };
    const agents = builtinAgents('/tmp/dutydeck-pty-caps', [contribution]);
    expect(agents.find(agent => agent.id === 'nocaps')?.capabilities).toEqual({ pause: false, resume: true });
  });

  it('filters out PTY contributions whose command does not exist', () => {    const contribution: PtyAgentContribution = { id: 'ghost', name: 'Ghost', command: '/bin/ghost-cli-that-does-not-exist' };
    const agents = builtinAgents('/tmp/dutydeck-pty-test', [contribution]);
    expect(agents.some(agent => agent.id === 'ghost')).toBe(false);
  });

  it('prefers an installed PTY contribution with the same id over ACPX', () => {
    const contribution: PtyAgentContribution = { id: 'claude', name: 'Claude PTY', command: process.execPath };
    const agents = builtinAgents('/tmp/dutydeck-pty-test', [contribution]);
    const claude = agents.find(agent => agent.id === 'claude');
    expect(claude?.protocol).toBe('pty-cli');
    expect(agents.map(agent => agent.id)).toEqual(['claude', 'codex', 'codex-acp']);
  });

  it('defaults Codex to terminal mode and keeps the codex-cli entry', () => {
    const contributions = PTY_AGENT_CONTRIBUTIONS.filter(agent => ['codex', 'codex-cli'].includes(agent.id));
    const agents = builtinAgents('/tmp/dutydeck-pty-test', contributions);
    expect(agents.find(agent => agent.id === 'codex')).toMatchObject({ protocol: 'pty-cli', command: 'codex', permissionMode: 'ask' });
    expect(agents.find(agent => agent.id === 'codex-cli')).toMatchObject({ protocol: 'pty-cli', adapterId: 'codex', command: 'codex', permissionMode: 'ask' });
    const acp = agents.find(agent => agent.id === 'codex-acp')!;
    expect(acp).toMatchObject({ name: 'Codex (ACP)', command: '/bin/codex-acp', args: [], protocol: 'acp', builtin: true });
    expect(toPublicAgent(acp)).toMatchObject({ remoteApproval: true });
    expect(agentProbeTarget(acp)).toEqual({ command: 'codex', execute: true });
  });

  it('lists terminal candidates first and retains ACP when the terminal executable is unavailable', () => {
    const agents = builtinAgents('/tmp/dutydeck-pty-test', [
      { id: 'claude', name: 'Unavailable terminal', command: '/missing/claude-terminal' },
      { id: 'terminal-only', name: 'Terminal', command: process.execPath }
    ]);
    expect(agents.map(agent => [agent.id, agent.protocol])).toEqual([
      ['terminal-only', 'pty-cli'], ['claude', 'acp'], ['codex', 'acp'], ['codex-acp', 'acp']
    ]);
  });

  it('binds the ACP Claude id to its terminal adapter', () => {
    const agents = builtinAgents('/tmp/dutydeck-pty-test', PTY_AGENT_CONTRIBUTIONS);
    expect(agents.find(agent => agent.id === 'claude')).toMatchObject({ protocol: 'pty-cli', adapterId: 'claude-code', command: 'claude' });
  });

  it.each(['codex', 'codex-acp'])('preserves an explicit ACP command, args and permissions over the builtin %s', id => {
    const explicit = { id, name: 'Custom Codex', protocol: 'acp', command: process.execPath, args: ['custom-acp.mjs'], permissionMode: 'approve-reads' };
    const config = loadConfig({ DUTYDECK_AGENTS_JSON: JSON.stringify([explicit]) }, PTY_AGENT_CONTRIBUTIONS);
    expect(config.agents.find(agent => agent.id === id)).toMatchObject({ ...explicit, builtin: false });
  });

  it('reserves the explicit Codex ACP id against plugin replacement', () => {
    const plugin = { id: 'codex-acp', name: 'Plugin replacement', command: process.execPath, protocol: 'acp' as const, args: [], env: {}, permissionMode: 'ask' as const, timeout: 600, capabilities: { pause: false, resume: true }, builtin: false };
    const config = loadConfig({}, PTY_AGENT_CONTRIBUTIONS, [plugin]);
    expect(config.agents.find(agent => agent.id === 'codex-acp')).toMatchObject({ builtin: true, command: '/bin/codex-acp', name: 'Codex (ACP)' });
  });

  it('probes each contribution command only once across repeated calls with the same arguments', () => {
    const contribution: PtyAgentContribution = { id: 'cache-probe', name: 'Cache Probe', command: process.execPath };
    mockCommandExists.mockClear();
    const first = builtinAgents('/tmp/dutydeck-pty-test', [contribution]);
    const second = builtinAgents('/tmp/dutydeck-pty-test', [contribution]);
    expect(first).toEqual(second);
    const probeCalls = mockCommandExists.mock.calls.filter(([command]) => command === contribution.command).length;
    expect(probeCalls).toBe(1);
  });

  it('does not cache a scan that missed a command, so the command is found once it is back', () => {
    const contribution: PtyAgentContribution = { id: 'swapping', name: 'Swapping', command: '/tmp/dutydeck-swapping-cli' };
    const original = mockCommandExists.getMockImplementation()!;
    let present = false;
    mockCommandExists.mockImplementation(command => command === contribution.command ? present : original(command));
    try {
      expect(builtinAgents('/tmp/dutydeck-pty-test', [contribution]).some(agent => agent.id === 'swapping')).toBe(false);
      present = true;
      expect(builtinAgents('/tmp/dutydeck-pty-test', [contribution]).find(agent => agent.id === 'swapping')).toMatchObject({ protocol: 'pty-cli', command: contribution.command });
    } finally { mockCommandExists.mockImplementation(original); }
  });

  it('keeps the commands it found cached while another contribution is missing', () => {
    const found: PtyAgentContribution = { id: 'partial-found', name: 'Found', command: process.execPath };
    const missing: PtyAgentContribution = { id: 'partial-missing', name: 'Missing', command: '/bin/partial-missing-cli' };
    mockCommandExists.mockClear();
    builtinAgents('/tmp/dutydeck-pty-test', [found, missing]);
    const agents = builtinAgents('/tmp/dutydeck-pty-test', [found, missing]);
    expect(agents.filter(agent => agent.protocol === 'pty-cli').map(agent => agent.id)).toEqual(['partial-found']);
    const calls = (command: string) => mockCommandExists.mock.calls.filter(([probed]) => probed === command).length;
    expect(calls(found.command)).toBe(1);
    expect(calls(missing.command)).toBe(2);
  });
});

describe('loadConfig PTY contribution passthrough', () => {
  it('includes ptyContributions in the assembled config agents', () => {
    const contribution: PtyAgentContribution = { id: 'gemini', name: 'Gemini', command: process.execPath };
    const config = loadConfig({ DUTYDECK_DEFAULT_CWD: '/tmp/dutydeck-pty-test' }, [contribution]);
    const gemini = config.agents.find(agent => agent.id === 'gemini');
    expect(gemini?.protocol).toBe('pty-cli');
    expect(gemini?.cwd).toBe('/tmp/dutydeck-pty-test');
    expect(config.agents.some(agent => agent.id === 'claude' && agent.protocol === 'acp')).toBe(true);
  });

  it('stays pty-free when called without contributions', () => {
    const config = loadConfig({ DUTYDECK_DEFAULT_CWD: '/tmp/dutydeck-pty-test' });
    expect(config.agents.every(agent => agent.protocol === 'acp')).toBe(true);
  });
});
