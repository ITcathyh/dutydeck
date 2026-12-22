import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentConfig } from '@dutydeck/shared';
import { parseLarkNewSession, validateLarkLaunchOptions } from './new-session.js';
import { discoverAgentModels } from '../../models/agent-models.js';

vi.mock('../../models/agent-models.js', () => ({ discoverAgentModels: vi.fn() }));

const agent: AgentConfig = { id: 'codex', name: 'Codex', command: 'codex', args: [], protocol: 'pty-cli',
  permissionMode: 'ask', env: {}, timeout: 30, capabilities: { pause: false, resume: true }, builtin: true };
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

describe('/new first-turn options', () => {
  it('preserves legacy goals and a literal option-looking body', () => {
    expect(parseLarkNewSession('')).toEqual({ prompt: '' });
    expect(parseLarkNewSession('修复问题\n  保留缩进')).toEqual({ prompt: '修复问题\n  保留缩进' });
    expect(parseLarkNewSession('-- --model 是文档里的参数')).toEqual({ prompt: '--model 是文档里的参数' });
    expect(parseLarkNewSession('解释 --model foo')).toEqual({ prompt: '解释 --model foo' });
  });

  it('parses only the header and keeps task formatting untouched', () => {
    expect(parseLarkNewSession('--cwd "/tmp/a b" --model gateway/model[1m] --effort high -- 修复问题\n  --cwd 是正文')).toEqual({
      prompt: '修复问题\n  --cwd 是正文', launchOptions: { cwd: '/tmp/a b', model: 'gateway/model[1m]', reasoningEffort: 'high' }
    });
    expect(parseLarkNewSession("--cwd '/tmp/a b' -- 运行测试").launchOptions?.cwd).toBe('/tmp/a b');
  });

  it.each([
    '--cwd', '--cwd --model foo -- 任务', '--model "" -- 任务', '--effort high',
    '--cwd /tmp --cwd /other -- 任务', '--model foo --modle bar -- 任务',
    '--unknown foo -- 任务', '--model foo 任务', '--model foo --', '--cwd "not closed -- 任务'
  ])('rejects a malformed header before any lifecycle action: %s', input => {
    expect(() => parseLarkNewSession(input)).toThrow();
  });

  it('parses --handoff with an optional unquoted note and an optional task', () => {
    expect(parseLarkNewSession('--handoff')).toEqual({ prompt: '', handoff: { note: '' } });
    expect(parseLarkNewSession('--handoff 先补 登录重试 的测试')).toEqual({ prompt: '', handoff: { note: '先补 登录重试 的测试' } });
    expect(parseLarkNewSession('--handoff -- 修复问题')).toEqual({ prompt: '修复问题', handoff: { note: '' } });
    expect(parseLarkNewSession('--cwd "/tmp/a b" --model m --handoff 接着做 -- 修复问题\n  --cwd 是正文')).toEqual({
      prompt: '修复问题\n  --cwd 是正文', handoff: { note: '接着做' }, launchOptions: { cwd: '/tmp/a b', model: 'm' }
    });
    // Without --handoff the option header still needs a task, as before.
    expect(() => parseLarkNewSession('--cwd /tmp')).toThrow();
  });

  it.each(['--handoff --cwd /tmp -- 任务', '--handoff 备注 --', '--handoff --handoff'])('rejects a malformed handoff header: %s', input => {
    expect(() => parseLarkNewSession(input)).toThrow('首轮参数格式不正确');
  });

  it('parses --agent alongside the other first-turn options', () => {
    expect(parseLarkNewSession('--agent ccflash -- 修复问题')).toEqual({ prompt: '修复问题', launchOptions: { agentId: 'ccflash' } });
    expect(parseLarkNewSession('--agent claude-code --model opus -- 修复问题')).toEqual({
      prompt: '修复问题', launchOptions: { agentId: 'claude-code', model: 'opus' }
    });
    // 同一个 flag 出现两次仍然是格式错误，和既有字段同口径。
    expect(() => parseLarkNewSession('--agent a --agent b -- 任务')).toThrow();
    expect(() => parseLarkNewSession('--agent -- 任务')).toThrow();
  });

  it('rejects an agent id that could not name a real agent', async () => {
    await expect(validateLarkLaunchOptions({ agentId: 'has space' }, agent)).rejects.toThrow('Agent');
    await expect(validateLarkLaunchOptions({ agentId: '' }, agent)).rejects.toThrow();
    expect(await validateLarkLaunchOptions({ agentId: 'ccflash' }, { ...agent, id: 'ccflash' })).toEqual({ agentId: 'ccflash' });
  });

  it('accepts explicit worktree isolation and rejects unknown modes', () => {
    expect(parseLarkNewSession('--workspace worktree -- 修复问题')).toEqual({ prompt: '修复问题', launchOptions: { workspaceMode: 'worktree' } });
    expect(() => parseLarkNewSession('--workspace typo -- 修复问题')).toThrow();
  });

  it('validates a real directory without changing the caller options', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-new-'));
    directories.push(cwd);
    const options = { cwd, model: 'gateway/custom', reasoningEffort: 'high' };
    expect(await validateLarkLaunchOptions(options, agent)).toEqual(options);
    await writeFile(join(cwd, 'file'), 'fixture');
    await expect(validateLarkLaunchOptions({ cwd: join(cwd, 'file') }, agent)).rejects.toThrow('目录');
    await expect(validateLarkLaunchOptions({ cwd: join(cwd, 'missing') }, agent)).rejects.toThrow('目录');
    await expect(validateLarkLaunchOptions({ cwd: '../relative' }, agent)).rejects.toThrow('绝对路径');
  });

  it('rejects unsupported CLI fields and malformed model/effort tokens', async () => {
    await expect(validateLarkLaunchOptions({ model: 'x' }, { ...agent, id: 'dsh-tui' })).rejects.toThrow('模型');
    await expect(validateLarkLaunchOptions({ reasoningEffort: 'high' }, { ...agent, id: 'gemini' })).rejects.toThrow('推理强度');
    await expect(validateLarkLaunchOptions({ model: '--other-flag' }, agent)).rejects.toThrow('模型');
    await expect(validateLarkLaunchOptions({ reasoningEffort: 'hihg' }, agent)).rejects.toThrow('推理强度');
    await expect(validateLarkLaunchOptions({ model: 'x' }, { ...agent, protocol: 'jsonl' })).rejects.toThrow('协议');
  });

  it('validates custom Claude commands through their declared adapter', async () => {
    const custom = { ...agent, id: 'ccflash', name: 'CCFlash', adapterId: 'claude-code' };
    await expect(validateLarkLaunchOptions({ model: 'gateway/custom[1m]' }, custom)).resolves.toEqual({ model: 'gateway/custom[1m]' });
    await expect(validateLarkLaunchOptions({ reasoningEffort: 'high' }, custom)).rejects.toThrow('推理强度');
    await expect(validateLarkLaunchOptions({ model: '--other-flag' }, custom)).rejects.toThrow('模型');
    await expect(validateLarkLaunchOptions({ model: 'custom' }, { ...custom, adapterId: 'unknown' })).rejects.toThrow('模型');
    await expect(validateLarkLaunchOptions({ model: 'custom' }, { ...custom, adapterId: undefined })).rejects.toThrow('模型');
  });

  it('validates ACP choices against provider metadata for the effective model', async () => {
    const acpAgent = { ...agent, protocol: 'acp' as const, model: 'configured-model' };
    vi.mocked(discoverAgentModels).mockResolvedValue({ models: [{ id: 'selected-model', name: 'Selected' }], reasoningEfforts: [{ id: 'high', name: 'High' }], source: 'acp' });
    await expect(validateLarkLaunchOptions({ model: 'selected-model', reasoningEffort: 'high' }, acpAgent)).resolves.toEqual({ model: 'selected-model', reasoningEffort: 'high' });
    expect(discoverAgentModels).toHaveBeenLastCalledWith(acpAgent, 'selected-model');
    await expect(validateLarkLaunchOptions({ reasoningEffort: 'high' }, acpAgent)).resolves.toEqual({ reasoningEffort: 'high' });
    expect(discoverAgentModels).toHaveBeenLastCalledWith(acpAgent, 'configured-model');
    await expect(validateLarkLaunchOptions({ model: 'unknown' }, acpAgent)).rejects.toThrow('模型');
    await expect(validateLarkLaunchOptions({ reasoningEffort: 'xhigh' }, acpAgent)).rejects.toThrow('推理强度');
  });
});

describe('--cwd 工作目录别名', () => {
  it('别名先查表再走既有绝对路径校验；别名表为空时行为完全不变', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'dutydeck-alias-'));
    directories.push(cwd);
    expect(await validateLarkLaunchOptions({ cwd: '项目' }, agent, { 项目: cwd })).toEqual({ cwd });
    // 别名指向的目录同样要真实存在，不因为是别名就跳过校验。
    await expect(validateLarkLaunchOptions({ cwd: '坏的' }, agent, { 坏的: join(cwd, 'missing') })).rejects.toThrow('目录');
    // 未命中的别名仍按绝对路径校验，报错文案会列出可用别名。
    await expect(validateLarkLaunchOptions({ cwd: '别的' }, agent, { 项目: cwd })).rejects.toThrow('项目');
    // 别名表为空：错误文案与既有一致，不提别名。
    await expect(validateLarkLaunchOptions({ cwd: '项目' }, agent, {})).rejects.toThrow('--cwd 必须是服务器上的绝对路径。');
    await expect(validateLarkLaunchOptions({ cwd: '项目' }, agent)).rejects.toThrow('--cwd 必须是服务器上的绝对路径。');
    // 绝对路径永远直通，别名表不会遮蔽它。
    expect(await validateLarkLaunchOptions({ cwd }, agent, { [cwd]: '/not/used' })).toEqual({ cwd });
    // 原型链上的键不是别名：查表命中 Object.prototype.constructor 会把函数当路径，必须仍走中文提示。
    for (const inherited of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      await expect(validateLarkLaunchOptions({ cwd: inherited }, agent, { 项目: cwd })).rejects.toThrow('项目');
    }
  });
});
