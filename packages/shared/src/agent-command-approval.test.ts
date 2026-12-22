import { describe, expect, it } from 'vitest';
import { isAgentCommandAutoApproval } from './agent-command-approval.js';

const env = { dutydeck_group_tools_url: 'http://localhost/api/lark/agent-tools',
  dutydeck_group_tools_token: 'fixture-token', dutydeck_group_tools_command: 'dutydeck' };
const input = { permissionMode: 'ask' as const, kind: 'execute', env };

describe('session-scoped agent command auto-approval', () => {
  it.each([
    'dutydeck agent status',
    'dutydeck agent --turn immutable-attempt-token status',
    "dutydeck agent session new --agent codex --task '换 codex 重做：修复登录接口'",
    'dutydeck agent session new --agent codex --dry-run',
    'dutydeck agent session new --task "修复中文接口"',
    '  dutydeck agent status \t',
    'dutydeck\tagent\tstatus',
    "dutydeck agent status --task 'literal ; & | < > ( ) $ ` \\ * ? [ { ~ # text'",
    'dutydeck agent status --task "literal ; & | < > ( ) * ? [ { ~ # text"',
  ])('approves %s', command => expect(isAgentCommandAutoApproval({ ...input, command })).toBe(true));

  it.each(['/x/dutydeck', 'node /x/cli.js', "'/usr/bin/node' '/x/cli.js'"])(
    'matches the injected prefix %s exactly', prefix => {
      const scoped = { ...input, env: { ...env, dutydeck_group_tools_command: prefix } };
      expect(isAgentCommandAutoApproval({ ...scoped, command: `${prefix} agent status` })).toBe(true);
      expect(isAgentCommandAutoApproval({ ...scoped, command: `${prefix} agent --turn immutable-attempt-token status` })).toBe(true);
      expect(isAgentCommandAutoApproval({ ...scoped, command: 'dutydeck agent status' })).toBe(false);
    });

  it.each([
    'dutydeck agent status; rm -rf ~', 'dutydeck agent status && x',
    'dutydeck agent status | sh', 'dutydeck agent status $(whoami)',
    'dutydeck agent status `whoami`', 'dutydeck agent status > f',
    'dutydeck agent status\necho x', 'dutydeck agent status\r', '\ndutydeck agent status',
    'dutydeck agent status <<EOF\nx\nEOF', 'dutydeck agent status <<EOF',
    'FOO=1 dutydeck agent status', '/tmp/dutydeck agent status', './dutydeck agent status',
    'dutydeck-agent status', 'dutydeck settings set a=b', 'dutydeck agent', 'dutydeck agent ',
    'dutydeck agentx status', 'dutydeckagent status',
    'dutydeck agent status & x', 'dutydeck agent status < f', 'dutydeck agent status (x)',
    'dutydeck agent status $HOME', 'dutydeck agent status \\x', 'dutydeck agent status *',
    'dutydeck agent status ?', 'dutydeck agent status [a]', 'dutydeck agent status {a,b}',
    'dutydeck agent status ~', 'dutydeck agent status # comment',
    'dutydeck agent status "$(whoami)"', 'dutydeck agent status "`whoami`"',
    'dutydeck agent status "\\x"', "dutydeck agent status 'unfinished", 'dutydeck agent status "unfinished',
    'dutydeck agent status\0',
  ])('holds %s for normal approval', command => expect(isAgentCommandAutoApproval({ ...input, command })).toBe(false));

  it.each([
    { env: undefined }, { env: { ...env, dutydeck_group_tools_token: '' } },
    { env: { ...env, dutydeck_group_tools_command: '' } }, { env: { ...env, dutydeck_group_tools_url: '' } },
    { permissionMode: 'full-trust' as const }, { permissionMode: 'deny-all' as const },
    { kind: 'read' }, { kind: 'other' }, { command: ['dutydeck', 'agent', 'status'] },
  ])('keeps other capabilities and modes unchanged: %j', patch => {
    expect(isAgentCommandAutoApproval({ ...input, command: 'dutydeck agent status', ...patch })).toBe(false);
  });
  it.each([
    'dutydeck agent group send-file .env', 'dutydeck agent group send-file report.md --image',
    'dutydeck agent --turn immutable-attempt-token group send-file report.md', "dutydeck agent group 'send-file' report.md",
  ])('always asks a human before uploading local file bytes: %s', command => {
    expect(isAgentCommandAutoApproval({ ...input, command })).toBe(false);
    expect(isAgentCommandAutoApproval({ ...input, command, permissionMode: 'approve-reads' })).toBe(false);
  });
  it.each([
    'dutydeck agent --turn t credential run sample/docs -- rm -rf build', "dutydeck agent --turn t 'credential' \"run\" sample/docs --write -- deploy",
    'dutydeck agent credential run sample/docs --dry-run',
    // --hosted 只在固定位置有效，藏在别处可能被当成别的参数的值或命令自己的参数。
    'dutydeck agent --turn t credential run sample/docs -- rm --hosted --', 'dutydeck agent --turn t credential run sample/docs --write --hosted -- rm',
    'dutydeck agent --turn --hosted credential run sample/docs -- rm', 'dutydeck agent --turn t credential run --hosted -- rm', 'dutydeck agent --turn t credential run sample/docs --hosted',
    'dutydeck agent --turn t credential run --write --hosted -- rm', 'dutydeck agent --turn t credential run sample/docs --hosted -- docs; rm -rf build', 'dutydeck agent --turn t credential run sample/docs --hosted -- docs $(id)',
  ])('never lets a credential wrapper approve the command inside it: %s', command => {
    expect(isAgentCommandAutoApproval({ ...input, command })).toBe(false);
    expect(isAgentCommandAutoApproval({ ...input, command, permissionMode: 'approve-reads' })).toBe(false);
  });
  it('still approves listing and revoking the requester\'s own authorizations', () => {
    expect(isAgentCommandAutoApproval({ ...input, command: 'dutydeck agent --turn t credential list' })).toBe(true);
    expect(isAgentCommandAutoApproval({ ...input, command: 'dutydeck agent --turn t credential revoke sample/docs' })).toBe(true);
  });
  it('needs no human step for operations the daemon runs inside an administrator preset', () => {
    for (const permissionMode of ['ask', 'approve-reads'] as const) expect(isAgentCommandAutoApproval({ ...input, permissionMode, command: `dutydeck agent --turn t credential run sample/docs --hosted -- docs records create --table tbl_a --data '{"title":"x"}'` })).toBe(true);
  });
  it('still approves other group tools', () => {
    expect(isAgentCommandAutoApproval({ ...input, command: "dutydeck agent group send '报告见附件 send-file-report'" })).toBe(true);
  });
  it('also works in approve-reads', () => {
    expect(isAgentCommandAutoApproval({ ...input, command: 'dutydeck agent status', permissionMode: 'approve-reads' })).toBe(true);
  });
});
