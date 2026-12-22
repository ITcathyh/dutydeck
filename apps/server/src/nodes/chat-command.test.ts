import { describe, expect, it } from 'vitest';
import { parseNodeCommand } from './chat-command.js';

const machines = [{ id: 'node-1', name: 'laptop' }, { id: 'node-2', name: 'laptop pro' }, { id: 'node-3', name: 'twin' }, { id: 'node-4', name: 'twin' }];
const parse = (text: string) => parseNodeCommand(text, machines);

describe('/node 命令', () => {
  it.each([
    ['', { kind: 'open' }],
    ['laptop', { kind: 'open', nodeId: 'node-1' }],
    ['laptop -- 修复测试', { kind: 'open', nodeId: 'node-1', prompt: '修复测试' }],
    ['laptop 修复测试', { kind: 'open', nodeId: 'node-1', prompt: '修复测试' }],
    ['laptop pro --wait -- 修复测试', { kind: 'open', nodeId: 'node-2', waitForNode: true, prompt: '修复测试' }],
    ['node-4 -- 修复测试', { kind: 'open', nodeId: 'node-4', prompt: '修复测试' }],
    ['laptop --cwd "/work/my app" --agent=codex -- 第一行\n--第二行', { kind: 'open', nodeId: 'node-1', cwd: '/work/my app', agent: 'codex', prompt: '第一行\n--第二行' }],
    ['-- laptopx 是什么', { kind: 'open', prompt: 'laptopx 是什么' }],
    ['修复测试', { kind: 'open', prompt: '修复测试' }],
    ['continue 再补一个测试', { kind: 'continue', prompt: '再补一个测试' }],
    ['continue --wait -- 再补一个测试', { kind: 'continue', prompt: '再补一个测试', waitForNode: true }]
  ])('解析 %j', (text, expected) => { expect(parse(text)).toEqual(expected); });

  it.each([
    ['labtop -- 修复测试', '没有找到机器「labtop」'],
    ['labtop --cwd app -- 修复测试', '没有找到机器「labtop」'],
    ['twin -- 修复测试', '有 2 台机器都叫「twin」'],
    ['laptop --force -- 修复测试', '不认识或没有写完整的参数「--force」'],
    ['laptop --cwd', '不认识或没有写完整的参数「--cwd」'],
    ['--cwd app -- 修复测试', '也要写明机器'],
    ['continue', '请写上要继续交代的内容']
  ])('拒绝 %j', (text, message) => { expect(parse(text)).toEqual({ kind: 'error', message: expect.stringContaining(message) }); });
});
