import { expect, it } from 'vitest';
import { noToolsUnsupportedReason } from './cli-capabilities.js';

it('只有终端模式的 Claude 家族能关掉全部工具；自己带了会重新放出工具的参数时也不行', () => {
  const agent = (patch: object = {}) => ({ id: 'claude-code', name: '整理助手', protocol: 'pty-cli', ...patch });
  expect(noToolsUnsupportedReason(agent())).toBeUndefined();
  expect(noToolsUnsupportedReason(agent({ id: 'mine', adapterId: 'claude-code', args: ['--model', 'sonnet', '--dangerously-skip-permissions'] }))).toBeUndefined();
  for (const patch of [{ protocol: 'acp' }, { protocol: undefined }, { id: 'codex' }]) expect(noToolsUnsupportedReason(agent(patch)), JSON.stringify(patch)).toContain('没有关闭全部工具的启动方式');
  for (const args of [['--tools', 'Bash'], ['--mcp-config=/tmp/mcp.json'], ['--agents', '{}'], ['--plugin-dir', '/tmp']]) expect(noToolsUnsupportedReason(agent({ args })), args[0]).toContain('会重新打开工具');
});
