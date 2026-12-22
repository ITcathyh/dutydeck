import { describe, expect, it, vi } from 'vitest';
import { environmentFromCli } from './cli/environment.js';
import { createCliProgram } from './cli-program.js';

describe('Dutydeck CLI', () => {
  it('passes bot process identity to both server and daemon commands', async () => {
    const daemonStart = vi.fn();
    const program = createCliProgram('0.0.5', { daemonStart });
    await program.parseAsync(['node', 'dutydeck', 'start', '--bot-app-id', 'cli_a']);
    expect(daemonStart).toHaveBeenCalledWith(expect.objectContaining({ botAppId: 'cli_a' }));
    expect(environmentFromCli({ botAppId: 'cli_a' }, {})).toEqual({ DUTYDECK_BOT_APP_ID: 'cli_a' });
  });

  it('maps explicit Commander options to runtime environment variables', () => {
    const program = createCliProgram('0.0.5');
    program.parse(['node', 'dutydeck', '--host', '127.0.0.1', '--port', '4400', '--cwd', '/tmp/project', '--database', '/tmp/dock.db', '--idle-timeout-ms', '1000', '--cleanup-interval-ms', '500', '--lark-app-id', 'cli_test', '--lark-agent-name', 'My Agent']);
    expect(environmentFromCli(program.opts(), { DUTYDECK_PORT: '4310', KEEP_ME: 'yes' })).toMatchObject({
      DUTYDECK_HOST: '127.0.0.1',
      DUTYDECK_PORT: '4400',
      DUTYDECK_DEFAULT_CWD: '/tmp/project',
      DUTYDECK_DATABASE_URL: '/tmp/dock.db',
      DUTYDECK_DRIVER_IDLE_TIMEOUT_MS: '1000',
      DUTYDECK_CLEANUP_INTERVAL_MS: '500',
      LARK_APP_ID: 'cli_test',
      LARK_AGENT_NAME: 'My Agent',
      KEEP_ME: 'yes'
    });
  });

  it('does not overwrite environment values for omitted options', () => {
    const program = createCliProgram('0.0.5');
    program.parse(['node', 'dutydeck']);
    expect(environmentFromCli(program.opts(), { DUTYDECK_HOST: '10.0.0.1' })).toEqual({ DUTYDECK_HOST: '10.0.0.1' });
  });

  it('disables Lark listening for only the current process', () => {
    const program = createCliProgram('0.0.5');
    program.parse(['node', 'dutydeck', '--no-lark-listen']);
    expect(environmentFromCli(program.opts(), {})).toEqual({ DUTYDECK_DISABLE_LARK_LISTENER: 'true' });
  });

  it('supports a semantic local-only startup option without requiring a raw host address', () => {
    const program = createCliProgram('0.0.5');
    program.parse(['node', 'dutydeck', '--local-only']);
    expect(environmentFromCli(program.opts(), {})).toEqual({ DUTYDECK_LOCAL_ONLY: 'true' });
  });

  it('requires an explicit no-auth option and maps it independently from the listen host', () => {
    const defaults = createCliProgram('0.0.5');
    defaults.parse(['node', 'dutydeck', '--host', '0.0.0.0']);
    expect(environmentFromCli(defaults.opts(), {})).toEqual({ DUTYDECK_HOST: '0.0.0.0' });

    const disabled = createCliProgram('0.0.5');
    disabled.parse(['node', 'dutydeck', '--host', '0.0.0.0', '--no-auth']);
    expect(environmentFromCli(disabled.opts(), {})).toEqual({ DUTYDECK_HOST: '0.0.0.0', DUTYDECK_AUTH: 'false' });

    const enabled = createCliProgram('0.0.5');
    enabled.parse(['node', 'dutydeck', '--auth']);
    expect(environmentFromCli(enabled.opts(), { DUTYDECK_AUTH: 'false' })).toEqual({ DUTYDECK_AUTH: 'true' });
  });

  it('maps --unsafe-no-auth to disabled auth plus the explicit unsafe acknowledgement', () => {
    const unsafe = createCliProgram('0.0.5');
    unsafe.parse(['node', 'dutydeck', '--host', '10.0.0.8', '--unsafe-no-auth']);
    expect(environmentFromCli(unsafe.opts(), {})).toEqual({ DUTYDECK_HOST: '10.0.0.8', DUTYDECK_AUTH: 'false', DUTYDECK_UNSAFE_NO_AUTH: 'true' });

    const plain = createCliProgram('0.0.5');
    plain.parse(['node', 'dutydeck', '--host', '10.0.0.8', '--no-auth']);
    expect(environmentFromCli(plain.opts(), {})).not.toHaveProperty('DUTYDECK_UNSAFE_NO_AUTH');
  });

  it('routes auth password and share-key commands to their handlers', async () => {
    const authPasswordSet = vi.fn();
    const authShareKeyRotate = vi.fn();
    await createCliProgram('0.0.5', { authPasswordSet, authShareKeyRotate }).parseAsync(['node', 'dutydeck', 'auth', 'password', 'set']);
    await createCliProgram('0.0.5', { authPasswordSet, authShareKeyRotate }).parseAsync(['node', 'dutydeck', 'auth', 'password', 'set', '--generate']);
    await createCliProgram('0.0.5', { authPasswordSet, authShareKeyRotate }).parseAsync(['node', 'dutydeck', 'auth', 'share-key', 'rotate']);
    expect(authPasswordSet.mock.calls.map(([options]) => options)).toEqual([{}, { generate: true }]);
    expect(authShareKeyRotate).toHaveBeenCalledTimes(1);
  });

  it('passes an explicit --database to every auth command', async () => {
    const authToken = vi.fn(), authPasswordSet = vi.fn(), authShareKeyRotate = vi.fn();
    const run = (...args: string[]) => createCliProgram('0.0.5', { authToken, authPasswordSet, authShareKeyRotate }).parseAsync(['node', 'dutydeck', ...args]);
    await run('auth', 'token', '--rotate', '--database', '/tmp/target.db');
    await run('auth', 'password', 'set', '--database', '/tmp/target.db');
    await run('auth', 'share-key', 'rotate', '--database', '/tmp/target.db');
    await run('auth', 'token');
    expect(authToken.mock.calls.map(([options]) => options)).toEqual([{ rotate: true, database: '/tmp/target.db' }, {}]);
    expect(authPasswordSet).toHaveBeenCalledWith({ database: '/tmp/target.db' });
    expect(authShareKeyRotate).toHaveBeenCalledWith({ database: '/tmp/target.db' });
  });

  it('prints the installed version', () => {
    let output = '';
    const program = createCliProgram('0.0.5').exitOverride().configureOutput({ writeOut: value => { output += value; } });
    expect(() => program.parse(['node', 'dutydeck', '--version'])).toThrowError(expect.objectContaining({ code: 'commander.version', exitCode: 0 }));
    expect(output).toBe('0.0.5\n');
  });

  it('parses setup field flags so scripted callers never pipe answers at prompts', async () => {
    const setup = vi.fn();
    await createCliProgram('0.0.6', { setup }).parseAsync(['node', 'dutydeck', 'setup',
      '--cwd', '/tmp/project', '--port', '4400', '--local-only', '--lark-app-id', 'cli_wizard', '--force-login', '--yes']);
    expect(setup).toHaveBeenCalledWith(expect.objectContaining({
      cwd: '/tmp/project', port: '4400', localOnly: true, larkAppId: 'cli_wizard', forceLogin: true, yes: true
    }));
  });

  it('parses setup --json and --skip-lark independently of the interactive path', async () => {
    const setup = vi.fn();
    await createCliProgram('0.0.6', { setup }).parseAsync(['node', 'dutydeck', 'setup', '--json', '--skip-lark']);
    expect(setup).toHaveBeenCalledWith(expect.objectContaining({ json: true, skipLark: true }));
  });

  it('parses setup --agent, --lark-app-secret-fd and --listen; the secret is only ever a descriptor number', async () => {
    const setup = vi.fn();
    await createCliProgram('0.0.6', { setup }).parseAsync(['node', 'dutydeck', 'setup',
      '--lark-app-id', 'cli_wizard', '--agent', 'codex', '--lark-app-secret-fd', '0', '--listen', '--yes']);
    expect(setup).toHaveBeenCalledWith(expect.objectContaining({ larkAppId: 'cli_wizard', agent: 'codex', larkAppSecretFd: '0', listen: true, yes: true }));
  });

  it('defaults setup flags to undefined so the wizard can tell "unset" from "explicitly chosen"', async () => {
    const setup = vi.fn();
    await createCliProgram('0.0.6', { setup }).parseAsync(['node', 'dutydeck', 'setup']);
    const options = setup.mock.calls[0]![0]! as Record<string, unknown>;
    expect(options.cwd).toBeUndefined();
    expect(options.port).toBeUndefined();
    expect(options.yes).toBeUndefined();
    expect(options.json).toBeUndefined();
  });

  it('parses restart --force and --drain-timeout, defaulting the timeout to 900', async () => {
    const daemonRestart = vi.fn();
    await createCliProgram('0.0.6', { daemonRestart }).parseAsync(['node', 'dutydeck', 'restart']);
    expect(daemonRestart).toHaveBeenCalledWith(expect.objectContaining({ drainTimeout: '900' }));
    const forced = vi.fn();
    await createCliProgram('0.0.6', { daemonRestart: forced }).parseAsync(['node', 'dutydeck', 'daemon', 'restart', '--force', '--drain-timeout', '30']);
    expect(forced).toHaveBeenCalledWith(expect.objectContaining({ force: true, drainTimeout: '30' }));
    const unit = vi.fn();
    await createCliProgram('0.0.6', { daemonRestart: unit }).parseAsync(['node', 'dutydeck', 'restart', '--unit', 'dutydeck-tag.service']);
    expect(unit).toHaveBeenCalledWith(expect.objectContaining({ unit: 'dutydeck-tag.service' }));
  });

  it('passes an optional exact update version and keeps the default dist-tag flow unchanged', async () => {
    const update = vi.fn();
    await createCliProgram('0.0.6', { update }).parseAsync(['node', 'dutydeck', 'update', '1.2.3-beta.1']);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ version: '1.2.3-beta.1', distTag: undefined }));

    const latest = vi.fn();
    await createCliProgram('0.0.6', { update: latest }).parseAsync(['node', 'dutydeck', 'update']);
    expect(latest).toHaveBeenCalledWith(expect.objectContaining({ version: undefined, distTag: 'latest' }));
  });

  it('rejects an exact update version combined with --dist-tag before calling the handler', async () => {
    const update = vi.fn();
    const program = createCliProgram('0.0.6', { update }).exitOverride().configureOutput({ writeErr: () => {} });
    await expect(program.parseAsync(['node', 'dutydeck', 'update', '1.2.3', '--dist-tag', 'next'])).rejects.toThrow('mutually exclusive');
    expect(update).not.toHaveBeenCalled();
  });

  it('parses deploy prune options, taking --releases and --json from the parent deploy command too', async () => {
    const deployPrune = vi.fn(); const deploy = vi.fn();
    await createCliProgram('0.0.6', { deploy, deployPrune }).parseAsync(['node', 'dutydeck', 'deploy', 'prune', '--releases', '/r', '--keep', '3', '--dry-run', '--include-unmarked', '--json']);
    expect(deploy).not.toHaveBeenCalled();
    expect(deployPrune).toHaveBeenCalledWith(expect.objectContaining({ releases: '/r', keep: '3', dryRun: true, includeUnmarked: true, json: true }));
    const plain = vi.fn();
    await createCliProgram('0.0.6', { deployPrune: plain }).parseAsync(['node', 'dutydeck', 'deploy', 'prune']);
    expect(plain).toHaveBeenCalledWith({ dryRun: false, includeUnmarked: false, json: false });
  });

  it('parses deploy options, including --port that the root server options would otherwise capture', async () => {
    const deploy = vi.fn();
    await createCliProgram('0.0.6', { deploy }).parseAsync(['node', 'dutydeck', 'deploy', '--source', '/src', '--runtime', '/bot', '--port', '4311', '--no-restart', '--now', '--drain-timeout', '30']);
    expect(deploy).toHaveBeenCalledWith(expect.objectContaining({ source: '/src', runtime: '/bot', port: '4311', restart: false, now: true, drainTimeout: '30' }));
    const plain = vi.fn();
    await createCliProgram('0.0.6', { deploy: plain }).parseAsync(['node', 'dutydeck', 'deploy', '--print-unit']);
    expect(plain).toHaveBeenCalledWith(expect.objectContaining({ restart: true, printUnit: true }));
    expect(plain.mock.calls[0]![0].port).toBeUndefined();
  });

  it('parses doctor with an optional machine-readable flag', async () => {
    const doctor = vi.fn();
    await createCliProgram('0.0.6', { doctor }).parseAsync(['node', 'dutydeck', 'doctor']);
    expect(doctor).toHaveBeenCalledWith(expect.not.objectContaining({ json: true }));
    const asJson = vi.fn();
    await createCliProgram('0.0.6', { doctor: asJson }).parseAsync(['node', 'dutydeck', 'doctor', '--json']);
    expect(asJson).toHaveBeenCalledWith(expect.objectContaining({ json: true }));
  });

  it('passes root server flags to status, doctor and update instead of discarding them', async () => {
    for (const args of [['status'], ['daemon', 'status']]) {
      const daemonStatus = vi.fn();
      await createCliProgram('0.0.6', { daemonStatus }).parseAsync(['node', 'dutydeck', '--host', '127.0.0.1', '--local-only', '--port', '14400', ...args, '--json']);
      expect(daemonStatus).toHaveBeenCalledWith(expect.objectContaining({ host: '127.0.0.1', localOnly: true, port: '14400', json: true }));
    }

    const doctor = vi.fn();
    await createCliProgram('0.0.6', { doctor }).parseAsync(['node', 'dutydeck', '--host', '127.0.0.1', '--local-only', '--port', '14401', 'doctor', '--json']);
    expect(doctor).toHaveBeenCalledWith(expect.objectContaining({ host: '127.0.0.1', localOnly: true, port: '14401', json: true }));

    const update = vi.fn();
    await createCliProgram('0.0.6', { update }).parseAsync(['node', 'dutydeck', '--port', '14402', 'update', '1.2.3', '--force']);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ port: '14402', version: '1.2.3', force: true }));
  });

  it('routes logs with 50 lines by default and accepts an explicit count and unit', async () => {
    const logs = vi.fn();
    await createCliProgram('0.0.6', { logs }).parseAsync(['node', 'dutydeck', 'logs']);
    expect(logs).toHaveBeenLastCalledWith({ lines: 50 });
    await createCliProgram('0.0.6', { logs }).parseAsync(['node', 'dutydeck', 'logs', '-n', '12', '--unit', 'dutydeck-fixture.service']);
    expect(logs).toHaveBeenLastCalledWith({ lines: 12, unit: 'dutydeck-fixture.service' });
  });

  it.each(['0', '-1', '1.5', '1e2', 'not-a-number', '10001', '9007199254740992'])('rejects invalid logs line count %s before invoking the handler', async value => {
    const logs = vi.fn();
    const program = createCliProgram('0.0.6', { logs }).exitOverride().configureOutput({ writeErr: () => {} });
    await expect(program.parseAsync(['node', 'dutydeck', 'logs', '-n', value])).rejects.toThrow();
    expect(logs).not.toHaveBeenCalled();
  });

  it('does not offer follow mode for logs', async () => {
    const logs = vi.fn();
    const program = createCliProgram('0.0.6', { logs }).exitOverride().configureOutput({ writeErr: () => {} });
    await expect(program.parseAsync(['node', 'dutydeck', 'logs', '--follow'])).rejects.toThrow();
    expect(logs).not.toHaveBeenCalled();
  });

  it('parses the three autostart subcommands', async () => {
    const autostartEnable = vi.fn(); const autostartDisable = vi.fn(); const autostartStatus = vi.fn();
    await createCliProgram('0.0.6', { autostartEnable }).parseAsync(['node', 'dutydeck', 'autostart', 'enable']);
    await createCliProgram('0.0.6', { autostartDisable }).parseAsync(['node', 'dutydeck', 'autostart', 'disable']);
    await createCliProgram('0.0.6', { autostartStatus }).parseAsync(['node', 'dutydeck', 'autostart', 'status', '--json']);
    expect(autostartEnable).toHaveBeenCalledOnce();
    expect(autostartDisable).toHaveBeenCalledOnce();
    expect(autostartStatus).toHaveBeenCalledWith(expect.objectContaining({ json: true }));
  });

  it('rejects an unknown autostart subcommand instead of silently doing nothing', async () => {
    const autostartEnable = vi.fn();
    const program = createCliProgram('0.0.6', { autostartEnable }).exitOverride().configureOutput({ writeErr: () => {} });
    await expect(program.parseAsync(['node', 'dutydeck', 'autostart', 'toggle'])).rejects.toThrow();
    expect(autostartEnable).not.toHaveBeenCalled();
  });

  it('documents setup, doctor and autostart in the root help so a new user finds them first', () => {
    let output = '';
    const program = createCliProgram('0.0.6').exitOverride().configureOutput({ writeOut: value => { output += value; } });
    expect(() => program.parse(['node', 'dutydeck', '--help'])).toThrow();
    expect(output).toContain('setup');
    expect(output).toContain('doctor');
    expect(output).toContain('autostart');
    expect(output).toContain('$ dutydeck setup');
  });

  it('keeps setup help honest about non-interactive behaviour', () => {
    // 用 outputHelp 而非 helpInformation：后者不含 addHelpText('after') 的内容，
    // 而行为契约恰好写在那里。
    const program = createCliProgram('0.0.6');
    const setup = program.commands.find(command => command.name() === 'setup')!;
    let help = '';
    setup.configureOutput({ writeOut: value => { help += value; } });
    setup.outputHelp();
    // --json 是行为契约（不提问、不渲染二维码），帮助里必须写明，否则脚本调用方会踩坑。
    expect(help).toContain('--json');
    expect(help).toContain('绝不');
    expect(help).toContain('--yes');
    expect(help).toContain('--skip-lark');
    expect(help).toContain('幂等');
  });

  it('tells the user that autostart enable does not start the server now', () => {
    const program = createCliProgram('0.0.6');
    const autostart = program.commands.find(command => command.name() === 'autostart')!;
    const capture = (name: string) => {
      const command = autostart.commands.find(entry => entry.name() === name)!;
      let help = '';
      command.configureOutput({ writeOut: value => { help += value; } });
      command.outputHelp();
      return help;
    };
    // enable ≠ start、disable ≠ stop 必须写在帮助里，否则用户会以为服务已经起来/已经停了。
    expect(capture('enable')).toContain('dutydeck start');
    expect(capture('disable')).toContain('dutydeck stop');
  });

  it('parses database execution-status and upgrade-execution commands', async () => {
    const databaseExecutionStatus = vi.fn();
    const databaseUpgradeExecution = vi.fn();
    const program = createCliProgram('0.0.6', { databaseExecutionStatus, databaseUpgradeExecution });

    await program.parseAsync(['node', 'dutydeck', 'database', 'execution-status', '--database', '/tmp/target.db']);
    expect(databaseExecutionStatus).toHaveBeenCalledWith(expect.objectContaining({ database: '/tmp/target.db' }));

    await program.parseAsync(['node', 'dutydeck', 'database', 'upgrade-execution', '--database', '/tmp/target.db']);
    expect(databaseUpgradeExecution).toHaveBeenCalledWith(expect.objectContaining({ database: '/tmp/target.db' }));
  });

  it('requires and forwards an explicit legacy deployment scope for retirement', async () => {
    const databaseRetireLegacy = vi.fn();
    const program = createCliProgram('0.0.6', { databaseRetireLegacy });
    await program.parseAsync(['node', 'dutydeck', 'database', 'retire-legacy', '--database', '/tmp/target.db',
      '--hostname', 'host-a', '--uid', '1001', '--tmux-socket', '/tmp/tmux-1001/default', '--acpx-directory', '/tmp/acpx']);
    expect(databaseRetireLegacy).toHaveBeenCalledWith({ database: '/tmp/target.db', hostname: 'host-a', uid: 1001,
      tmuxSocket: '/tmp/tmux-1001/default', acpxDirectory: '/tmp/acpx' });

    const missingScope = createCliProgram('0.0.6', { databaseRetireLegacy });
    await expect(missingScope.parseAsync(['node', 'dutydeck', 'database', 'retire-legacy', '--database', '/tmp/target.db']))
      .rejects.toMatchObject({ code: 'LEGACY_RETIREMENT_HOST_REQUIRED' });
  });

  it('requires --database for database execution-status and upgrade-execution subcommands', async () => {
    const databaseExecutionStatus = vi.fn();
    const databaseUpgradeExecution = vi.fn();
    const program1 = createCliProgram('0.0.6', { databaseExecutionStatus }).exitOverride().configureOutput({ writeErr: () => {} });
    await expect(program1.parseAsync(['node', 'dutydeck', 'database', 'execution-status'])).rejects.toThrow();
    expect(databaseExecutionStatus).not.toHaveBeenCalled();

    const program2 = createCliProgram('0.0.6', { databaseUpgradeExecution }).exitOverride().configureOutput({ writeErr: () => {} });
    await expect(program2.parseAsync(['node', 'dutydeck', 'database', 'upgrade-execution'])).rejects.toThrow();
    expect(databaseUpgradeExecution).not.toHaveBeenCalled();
  });

  it.each(['workspace-groups', 'session'])('preserves local runtime options over globals for %s', async commandName => {
    const handler = vi.fn();
    const program = createCliProgram('0.0.6', { workspaceGroups: handler, sessionNames: handler });
    program.setOptionValue('json', true);
    program.commands.find(command => command.name() === commandName)!.commands.find(command => command.name() === 'list')!.setOptionValue('json', false);

    await program.parseAsync([
      'node', 'dutydeck', '--database', '/root/global.sqlite', commandName, 'list',
      '--database', '/root/local.sqlite', '--url', 'http://127.0.0.1:4310'
    ]);

    expect(handler).toHaveBeenCalledWith('list', {}, expect.objectContaining({ database: '/root/local.sqlite', url: 'http://127.0.0.1:4310', json: false }));
  });

  describe('workspace-groups commands parsing', () => {
    it('parses workspace-groups list with options and root database', async () => {
      const workspaceGroups = vi.fn();
      await createCliProgram('0.0.6', { workspaceGroups }).parseAsync([
        'node', 'dutydeck', '--database', '/root/db.sqlite', 'workspace-groups', 'list', '--url', 'http://127.0.0.1:4310', '--json'
      ]);
      expect(workspaceGroups).toHaveBeenCalledWith('list', {}, expect.objectContaining({
        database: '/root/db.sqlite',
        url: 'http://127.0.0.1:4310',
        json: true
      }));
    });

    it('parses workspace-groups create with name argument', async () => {
      const workspaceGroups = vi.fn();
      await createCliProgram('0.0.6', { workspaceGroups }).parseAsync([
        'node', 'dutydeck', 'workspace-groups', 'create', 'Group Alpha'
      ]);
      expect(workspaceGroups).toHaveBeenCalledWith('create', { name: 'Group Alpha' }, expect.any(Object));
    });

    it('parses workspace-groups rename with id and new name', async () => {
      const workspaceGroups = vi.fn();
      await createCliProgram('0.0.6', { workspaceGroups }).parseAsync([
        'node', 'dutydeck', 'workspace-groups', 'rename', 'group-123', 'Renamed Group'
      ]);
      expect(workspaceGroups).toHaveBeenCalledWith('rename', { groupId: 'group-123', name: 'Renamed Group' }, expect.any(Object));
    });

    it('parses workspace-groups delete with id', async () => {
      const workspaceGroups = vi.fn();
      await createCliProgram('0.0.6', { workspaceGroups }).parseAsync([
        'node', 'dutydeck', 'workspace-groups', 'delete', 'group-456'
      ]);
      expect(workspaceGroups).toHaveBeenCalledWith('delete', { groupId: 'group-456' }, expect.any(Object));
    });

    it('parses workspace-groups move with session-ids and repeatable directories', async () => {
      const workspaceGroups = vi.fn();
      await createCliProgram('0.0.6', { workspaceGroups }).parseAsync([
        'node', 'dutydeck', 'workspace-groups', 'move', 'group-789', 'session-1', 'session-2',
        '--directory', '/data00/repo1', '--directory', '/data00/repo2'
      ]);
      expect(workspaceGroups).toHaveBeenCalledWith('move', {
        groupId: 'group-789',
        sessionIds: ['session-1', 'session-2']
      }, expect.objectContaining({
        directory: ['/data00/repo1', '/data00/repo2']
      }));
    });

    it('parses workspace-groups reset with session-ids and repeatable directories', async () => {
      const workspaceGroups = vi.fn();
      await createCliProgram('0.0.6', { workspaceGroups }).parseAsync([
        'node', 'dutydeck', 'workspace-groups', 'reset', 'session-3',
        '--directory', '/data00/repo3'
      ]);
      expect(workspaceGroups).toHaveBeenCalledWith('reset', {
        sessionIds: ['session-3']
      }, expect.objectContaining({
        directory: ['/data00/repo3']
      }));
    });

    it('rejects unknown workspace-groups subcommand and does not silently succeed', async () => {
      const workspaceGroups = vi.fn();
      const program = createCliProgram('0.0.6', { workspaceGroups }).exitOverride().configureOutput({ writeErr: () => {} });
      await expect(program.parseAsync(['node', 'dutydeck', 'workspace-groups', 'nonexistent'])).rejects.toThrow();
      expect(workspaceGroups).not.toHaveBeenCalled();
    });
  });

  describe('session name commands parsing', () => {
    it('parses session list with options and root database', async () => {
      const sessionNames = vi.fn();
      await createCliProgram('0.0.6', { sessionNames }).parseAsync([
        'node', 'dutydeck', '--database', '/root/dock.sqlite', 'session', 'list', '--url', 'http://127.0.0.1:4310', '--json'
      ]);
      expect(sessionNames).toHaveBeenCalledWith('list', {}, expect.objectContaining({
        database: '/root/dock.sqlite',
        url: 'http://127.0.0.1:4310',
        json: true
      }));
    });

    it('parses session rename with session-id, name, and options', async () => {
      const sessionNames = vi.fn();
      await createCliProgram('0.0.6', { sessionNames }).parseAsync([
        'node', 'dutydeck', 'session', 'rename', 'ses_abc', 'My Session', '--json'
      ]);
      expect(sessionNames).toHaveBeenCalledWith('rename', {
        sessionId: 'ses_abc',
        name: 'My Session'
      }, expect.objectContaining({
        json: true
      }));
    });

    it('parses session import with and without a native id', async () => {
      const nativeSessions = vi.fn();
      const run = (...args: string[]) => createCliProgram('0.0.6', { nativeSessions }).parseAsync(['node', 'dutydeck', 'session', 'import', ...args]);
      await run('--limit', '5', '--json');
      await run('native-1', '--agent', 'codex', '--confirm-exited');
      expect(nativeSessions.mock.calls.map(([input]) => input)).toMatchObject([{ nativeSessionId: undefined, limit: '5', json: true }, { nativeSessionId: 'native-1', agentId: 'codex', confirmExited: true }]);
    });

    it('parses session reset-name with session-id', async () => {
      const sessionNames = vi.fn();
      await createCliProgram('0.0.6', { sessionNames }).parseAsync([
        'node', 'dutydeck', 'session', 'reset-name', 'ses_xyz'
      ]);
      expect(sessionNames).toHaveBeenCalledWith('reset-name', {
        sessionId: 'ses_xyz'
      }, expect.any(Object));
    });

    it('rejects rename without required arguments', async () => {
      const sessionNames = vi.fn();
      const program = createCliProgram('0.0.6', { sessionNames }).exitOverride().configureOutput({ writeErr: () => {} });
      await expect(program.parseAsync(['node', 'dutydeck', 'session', 'rename'])).rejects.toThrow();
      await expect(program.parseAsync(['node', 'dutydeck', 'session', 'rename', 'ses_abc'])).rejects.toThrow();
      expect(sessionNames).not.toHaveBeenCalled();
    });
  });
});

it('parses explicit final and its current-turn capability', async () => {
  const groupSend = vi.fn();
  await createCliProgram('0.0.6', { groupSend }).parseAsync(['node', 'dutydeck', 'group', 'send', 'answer', '--final', '--turn', 'signed-turn']);
  expect(groupSend).toHaveBeenCalledWith('answer', expect.objectContaining({ final: true, turn: 'signed-turn' }));
});

it('parses history list/show and group team-search', async () => {
  const historyList = vi.fn(), historyShow = vi.fn(), groupTeamSearch = vi.fn();
  const program = () => createCliProgram('0.0.6', { historyList, historyShow, groupTeamSearch });
  await program().parseAsync(['node', 'dutydeck', 'history', 'list', '--since', '2026-09-20T00:00:00Z', '--until', '2026-09-25T00:00:00Z', '--query', '部署 方案', '--limit', '5']);
  await program().parseAsync(['node', 'dutydeck', 'history', 'show', 'task_1']);
  await program().parseAsync(['node', 'dutydeck', 'group', 'team-search', '部署 方案']);
  expect(historyList).toHaveBeenCalledWith(expect.objectContaining({ since: '2026-09-20T00:00:00Z', until: '2026-09-25T00:00:00Z', query: '部署 方案', limit: '5' }));
  expect(historyShow).toHaveBeenCalledWith('task_1');
  expect(groupTeamSearch).toHaveBeenCalledWith('部署 方案');
  await program().parseAsync(['node', 'dutydeck', 'history', 'list']);
  expect(historyList).toHaveBeenLastCalledWith(expect.objectContaining({ limit: '20' }));
});

it('parses group messages with since, until, and query options', async () => {
  const groupMessages = vi.fn();
  await createCliProgram('0.0.6', { groupMessages }).parseAsync([
    'node', 'dutydeck', 'group', 'messages',
    '--limit', '10',
    '--since', '2026-09-25T10:00:00Z',
    '--until', '2026-09-25T12:00:00Z',
    '--query', 'urgent bug'
  ]);
  expect(groupMessages).toHaveBeenCalledWith(expect.objectContaining({
    limit: '10',
    since: '2026-09-25T10:00:00Z',
    until: '2026-09-25T12:00:00Z',
    query: 'urgent bug'
  }));
});

it('parses history verbatim ranges and continuation cursor', async () => {
  const historyShow = vi.fn();
  await createCliProgram('0.0.6', { historyShow }).parseAsync(['node', 'dutydeck', 'history', 'show', 'task_1', '--field', 'request', '--offset', '0', '--length', '5']);
  expect(historyShow).toHaveBeenCalledWith('task_1', { field: 'request', offset: '0', length: '5' });
  await createCliProgram('0.0.6', { historyShow }).parseAsync(['node', 'dutydeck', 'history', 'show', 'task_1', '--cursor', 'next']);
  expect(historyShow).toHaveBeenLastCalledWith('task_1', { cursor: 'next' });
});


it('requires an explicit backup database and forwards isolated backup destinations', async () => {
  const backup = vi.fn();
  const program = () => createCliProgram('0.0.8', { backup });
  expect(program().commands.find(command => command.name() === 'backup')!.description()).toContain('full database may contain authentication tokens, signing keys and private content');
  await program().parseAsync(['node', 'dutydeck', 'backup', 'create', '--database', '/tmp/source.db', '--data-dir', '/tmp/data', '--output', '/tmp/archive']);
  expect(backup).toHaveBeenCalledWith('create', { database: '/tmp/source.db', dataDir: '/tmp/data', output: '/tmp/archive' });
  await expect(program().parseAsync(['node', 'dutydeck', 'backup', 'create', '--data-dir', '/tmp/data', '--output', '/tmp/archive'])).rejects.toThrow('--database option is required');
  await program().parseAsync(['node', 'dutydeck', 'backup', 'inspect', '--archive', '/tmp/archive']);
  expect(backup).toHaveBeenLastCalledWith('inspect', { archive: '/tmp/archive' });
  await program().parseAsync(['node', 'dutydeck', 'backup', 'restore', '--archive', '/tmp/archive', '--target', '/tmp/new']);
  expect(backup).toHaveBeenLastCalledWith('restore', { archive: '/tmp/archive', target: '/tmp/new' });
});

it.each(['off', 'diagnose', 'retire'] as const)('maps idle CPU action %s to the service environment', action => {
  const program = createCliProgram('0.0.5');
  program.parse(['node', 'dutydeck', '--driver-idle-cpu-action', action]);
  expect(environmentFromCli(program.opts(), {})).toEqual({ DUTYDECK_DRIVER_IDLE_CPU_ACTION: action });
});
it('rejects unknown idle CPU actions', () => {
  const program = createCliProgram('0.0.5').exitOverride();
  expect(() => program.parse(['node', 'dutydeck', '--driver-idle-cpu-action', 'kill'])).toThrow();
});
