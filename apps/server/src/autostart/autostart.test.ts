import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { SqliteDriverCheck, SqliteDriverCheckOptions } from '@dutydeck/storage';
import {
  AUTOSTART_LINUX_UNIT,
  AUTOSTART_MACOS_LABEL,
  AutostartError,
  autostartDisable,
  autostartEnable,
  autostartStatus,
  autostartUnitContent,
  mergeAutostartPath,
  type AutostartCommandOutput,
  type AutostartOptions
} from './autostart.js';
import { SHUTDOWN_DEADLINE_MS } from '../daemon/shutdown-phases.js';

/** 记录每一次外部命令调用，用于断言"enable 没有顺手启动服务"。 */
interface CommandLog {
  calls: string[];
  run: (command: string, args: readonly string[]) => Promise<AutostartCommandOutput>;
}

type Responder = (command: string, args: readonly string[]) => Partial<AutostartCommandOutput> | undefined;

function commandLog(responder: Responder = () => undefined): CommandLog {
  const calls: string[] = [];
  return {
    calls,
    run: async (command, args) => {
      calls.push([command, ...args].join(' '));
      const reply = responder(command, args) ?? {};
      // 注意用 in 判断而不是 `??`：status 显式为 null 表示"命令根本跑不起来"，
      // `reply.status ?? 0` 会把这个信号偷偷变成成功。
      return { status: 'status' in reply ? reply.status ?? null : 0, stdout: reply.stdout ?? '', stderr: reply.stderr ?? '' };
    }
  };
}

/** 断言 promise 以 AutostartError 拒绝，并把它取出来供后续断言。 */
async function rejection(promise: Promise<unknown>): Promise<AutostartError> {
  try {
    await promise;
  } catch (caught) {
    expect(caught).toBeInstanceOf(AutostartError);
    return caught as AutostartError;
  }
  throw new Error('期望调用抛出 AutostartError，但它成功返回了');
}

/** launchd：plist 未加载（`launchctl print` 非零），其他命令成功。 */
const macNotLoaded: Responder = (command, args) => (command === 'launchctl' && args[0] === 'print' ? { status: 1, stderr: 'Could not find service' } : undefined);
/** launchd：plist 已加载。 */
const macLoaded: Responder = (command, args) => (command === 'launchctl' && args[0] === 'print' ? { status: 0, stdout: 'service = {...}' } : undefined);

interface LinuxWorld {
  systemdAvailable?: boolean;
  isEnabled?: boolean;
  isActive?: boolean;
  linger?: boolean;
  /** `systemctl show` 报告的已加载定义：新模板（带托管声明）及其 ActiveState。不给就是旧 oneshot / 未加载。 */
  supervisedUnit?: { activeState: string };
}

function linuxResponder(world: LinuxWorld = {}): Responder {
  const { systemdAvailable = true, isEnabled = false, isActive = false, linger = true, supervisedUnit } = world;
  return (command, args) => {
    if (command === 'systemctl' && args[1] === 'show-environment') return systemdAvailable ? { status: 0 } : { status: 1, stderr: 'Failed to connect to bus' };
    if (command === 'systemctl' && args[1] === 'show') {
      return supervisedUnit
        ? { status: 0, stdout: `ActiveState=${supervisedUnit.activeState}\nEnvironment=PATH=/usr/bin DUTYDECK_SUPERVISOR=systemd DUTYDECK_SYSTEMD_UNIT=${AUTOSTART_LINUX_UNIT}\n` }
        : { status: 0, stdout: `ActiveState=${isActive ? 'active' : 'inactive'}\nEnvironment=PATH=/usr/bin\n` };
    }
    if (command === 'systemctl' && args[1] === 'is-enabled') return isEnabled ? { status: 0, stdout: 'enabled\n' } : { status: 1, stdout: 'disabled\n' };
    if (command === 'systemctl' && args[1] === 'is-active') return isActive ? { status: 0, stdout: 'active\n' } : { status: 3, stdout: 'inactive\n' };
    if (command === 'loginctl') return { status: 0, stdout: `Linger=${linger ? 'yes' : 'no'}\n` };
    return undefined;
  };
}

describe('Dutydeck 开机自启', () => {
  let tmp: string;

  const HOME = '/home/tester';

  function options(platform: string, log: CommandLog, overrides: AutostartOptions = {}): AutostartOptions {
    return {
      platform,
      root: tmp,
      homeDir: HOME,
      execPath: '/usr/local/node/v22.12.0/bin/node',
      cliPath: '/usr/local/lib/node_modules/dutydeck/dist/cli.js',
      runCommand: log.run,
      username: 'tester',
      uid: 501,
      pathEnv: '/usr/local/bin:/usr/bin:/bin',
      // 合并 PATH 时不去查宿主机的真实目录。
      dirExists: () => true,
      // 默认让 SQLite 预检通过：不真的去执行这些假解释器路径。
      checkSqlite: ({ execPath = '' }) => ({ ok: true, execPath }),
      ...overrides
    };
  }

  const macPlist = () => join(tmp, HOME, 'Library', 'LaunchAgents', `${AUTOSTART_MACOS_LABEL}.plist`);
  const linuxUnit = () => join(tmp, HOME, '.config', 'systemd', 'user', AUTOSTART_LINUX_UNIT);

  /** 改动前的 oneshot 模板（基线 5bce4ff 的 renderUnit），按 options() 的参数渲染。 */
  function writeOneshotUnit(extra = ''): string {
    const start = '/usr/local/node/v22.12.0/bin/node /usr/local/lib/node_modules/dutydeck/dist/cli.js';
    const content = `[Unit]\nDescription=Dutydeck 本地会话服务器\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=oneshot\nRemainAfterExit=yes\nWorkingDirectory=${join(tmp, HOME)}\nEnvironment=PATH=/usr/local/bin:/usr/bin:/bin\n${extra}ExecStart=${start} start\nExecStop=${start} stop\n\n[Install]\nWantedBy=default.target\n`;
    mkdirSync(dirname(linuxUnit()), { recursive: true });
    writeFileSync(linuxUnit(), content, 'utf8');
    return content;
  }

  beforeEach(() => {
    // 取真实路径：unit 的 WorkingDirectory 写的是解析过符号链接的路径（macOS 的 /var 是链接）。
    tmp = realpathSync(mkdtempSync(join(tmpdir(), 'dutydeck-autostart-')));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  // ─── 改名遗留 ──────────────────────────────────────────────────────────────

  it('Linux: 提示还留着改名前的 dockmux.service', async () => {
    const legacy = join(tmp, HOME, '.config', 'systemd', 'user', 'dockmux.service');
    mkdirSync(dirname(legacy), { recursive: true });
    writeFileSync(legacy, '[Unit]\n');
    const result = await autostartStatus(options('linux', commandLog(linuxResponder())));
    expect(result.notices.some(notice => notice.includes('dockmux.service'))).toBe(true);
  });

  it('macOS: 提示还留着改名前的 com.dockmux.server.plist', async () => {
    const legacy = join(tmp, HOME, 'Library', 'LaunchAgents', 'com.dockmux.server.plist');
    mkdirSync(dirname(legacy), { recursive: true });
    writeFileSync(legacy, '<plist/>');
    const result = await autostartStatus(options('darwin', commandLog(macNotLoaded)));
    expect(result.notices.some(notice => notice.includes('com.dockmux.server.plist'))).toBe(true);
  });

  it('没有遗留引导项时不产生这条提示', async () => {
    const result = await autostartStatus(options('linux', commandLog(linuxResponder())));
    expect(result.notices.some(notice => notice.includes('dockmux'))).toBe(false);
  });

  // ─── macOS ────────────────────────────────────────────────────────────────

  it('macOS: enable 写入 LaunchAgent，路径落在注入的 root 下', async () => {
    const log = commandLog(macNotLoaded);
    const result = await autostartEnable(options('darwin', log));

    expect(result).toMatchObject({ action: 'enable', changed: true });
    expect(result.state).toMatchObject({ platform: 'darwin', supported: true, enabled: true, running: false, label: AUTOSTART_MACOS_LABEL, stale: false });
    expect(result.state.unitPath).toBe(macPlist());

    const plist = readFileSync(macPlist(), 'utf8');
    expect(plist).toContain(`<string>${AUTOSTART_MACOS_LABEL}</string>`);
    expect(plist).toContain('<string>/usr/local/node/v22.12.0/bin/node</string>');
    expect(plist).toContain('<string>/usr/local/lib/node_modules/dutydeck/dist/cli.js</string>');
    // 前台运行，launchd 的 job 进程就是服务进程：非零退出（崩溃）后重拉，正常停止不重拉。
    expect(plist).toContain('<string>start</string>\n        <string>--foreground</string>');
    expect(plist).toContain('<key>KeepAlive</key>\n    <dict>\n        <key>SuccessfulExit</key>\n        <false/>\n    </dict>');
    expect(plist).toContain('<key>ThrottleInterval</key>\n    <integer>30</integer>');
    expect(plist).toContain('<key>DUTYDECK_SUPERVISOR</key>\n        <string>launchd</string>');
    expect(plist).toContain('<string>/usr/local/bin:/usr/bin:/bin:/usr/local/node/v22.12.0/bin</string>');
    // 与 Linux unit 一样钉在 daemon 根目录，日志写守护日志。
    expect(plist).toContain(`<key>WorkingDirectory</key>\n    <string>${join(tmp, HOME)}</string>`);
    expect(plist).toContain(`<string>${join(tmp, HOME, '.dutydeck', 'daemon', 'dutydeck.log')}</string>`);
    // 日志目录必须提前建好，否则 launchd 会因为 StandardOutPath 不可写而起不来
    expect(existsSync(join(tmp, HOME, '.dutydeck', 'daemon'))).toBe(true);
  });

  it('macOS: 旧模板（后台 start、KeepAlive=false）的 plist 报漂移并提示升级', async () => {
    mkdirSync(dirname(macPlist()), { recursive: true });
    writeFileSync(macPlist(), '<plist><dict><key>KeepAlive</key><false/><string>start</string></dict></plist>\n');
    const result = await autostartStatus(options('darwin', commandLog(macNotLoaded)));
    expect(result.state.stale).toBe(true);
    expect(result.state.details?.some(detail => detail.includes('旧模板'))).toBe(true);
  });

  it('macOS: job 进程还在运行时 disable 拒绝，不 bootout、不删 plist', async () => {
    await autostartEnable(options('darwin', commandLog(macNotLoaded)));
    const running: Responder = (command, args) => (command === 'launchctl' && args[0] === 'print' ? { status: 0, stdout: 'gui/501/com.dutydeck.server = {\n\tstate = running\n\tpid = 4242\n}\n' } : undefined);
    const log = commandLog(running);
    const error = await rejection(autostartDisable(options('darwin', log)));
    expect(error.code).toBe('unit-active');
    expect(error.notices.join('\n')).toContain('dutydeck stop');
    expect(log.calls.some(call => call.includes('bootout') || call.includes('unload'))).toBe(false);
    expect(existsSync(macPlist())).toBe(true);
  });

  it('macOS: enable 只注册引导钩子，绝不 bootstrap / start 服务', async () => {
    const log = commandLog(macNotLoaded);
    const result = await autostartEnable(options('darwin', log));

    // 关键保证：一次 launchctl bootstrap / load / start / kickstart 都不许出现
    expect(log.calls.filter(call => /bootstrap|load|kickstart|\bstart\b/.test(call))).toEqual([]);
    expect(log.calls).toEqual([`launchctl print gui/501/${AUTOSTART_MACOS_LABEL}`]);
    expect(result.notices.some(notice => notice.includes('下次登录'))).toBe(true);
    expect(result.notices.some(notice => notice.includes('dutydeck start'))).toBe(true);
  });

  it('macOS: 重复 enable 内容一致时 changed 为 false 且不重写文件', async () => {
    const first = await autostartEnable(options('darwin', commandLog(macNotLoaded)));
    expect(first.changed).toBe(true);
    const written = readFileSync(macPlist(), 'utf8');

    const second = await autostartEnable(options('darwin', commandLog(macNotLoaded)));
    expect(second.changed).toBe(false);
    expect(second.notices[0]).toContain('已是最新');
    expect(readFileSync(macPlist(), 'utf8')).toBe(written);
  });

  it('macOS: node 路径漂移时重新渲染 plist', async () => {
    await autostartEnable(options('darwin', commandLog(macNotLoaded)));
    const stale = await autostartStatus(options('darwin', commandLog(macNotLoaded), { execPath: '/home/tester/.nvm/versions/node/v22.14.0/bin/node' }));
    expect(stale.state.stale).toBe(true);
    expect(stale.notices.some(notice => notice.includes('启动路径已变'))).toBe(true);

    const refreshed = await autostartEnable(options('darwin', commandLog(macNotLoaded), { execPath: '/home/tester/.nvm/versions/node/v22.14.0/bin/node' }));
    expect(refreshed.changed).toBe(true);
    expect(refreshed.state.stale).toBe(false);
    expect(readFileSync(macPlist(), 'utf8')).toContain('<string>/home/tester/.nvm/versions/node/v22.14.0/bin/node</string>');
  });

  it('macOS: 已注册但未加载时 status 区分 enabled 与 running', async () => {
    await autostartEnable(options('darwin', commandLog(macNotLoaded)));
    const result = await autostartStatus(options('darwin', commandLog(macNotLoaded)));

    expect(result.state).toMatchObject({ enabled: true, running: false, stale: false });
    expect(result.notices.some(notice => notice.includes('未在运行'))).toBe(true);
    expect(result.state.details?.some(detail => detail.includes('launchd 已加载: 否'))).toBe(true);
  });

  it('macOS: 已加载时 status 报告 running 为 true', async () => {
    await autostartEnable(options('darwin', commandLog(macLoaded)));
    const result = await autostartStatus(options('darwin', commandLog(macLoaded)));
    expect(result.state).toMatchObject({ enabled: true, running: true });
    expect(result.notices.some(notice => notice.includes('未在运行'))).toBe(false);
  });

  it('macOS: launchctl 无法执行时 running 保持 undefined 而不是伪造 false', async () => {
    const log = commandLog(() => ({ status: null, stderr: 'spawn launchctl ENOENT' }));
    const result = await autostartStatus(options('darwin', log));
    expect(result.state.running).toBeUndefined();
    expect(result.state.enabled).toBe(false);
  });

  it('macOS: 未注册时 status 提示先 enable', async () => {
    const result = await autostartStatus(options('darwin', commandLog(macNotLoaded)));
    expect(result).toMatchObject({ action: 'status', changed: false });
    expect(result.state).toMatchObject({ platform: 'darwin', supported: true, enabled: false, running: false });
    expect(result.state.stale).toBeUndefined();
    expect(result.notices.some(notice => notice.includes('autostart enable'))).toBe(true);
  });

  it('macOS: disable 删除 plist、bootout 已加载的 job，且不动运行中的守护进程', async () => {
    await autostartEnable(options('darwin', commandLog(macLoaded)));
    const log = commandLog(macLoaded);
    const result = await autostartDisable(options('darwin', log));

    expect(result).toMatchObject({ action: 'disable', changed: true });
    expect(result.state).toMatchObject({ enabled: false, running: false });
    expect(existsSync(macPlist())).toBe(false);
    expect(log.calls).toContain(`launchctl bootout gui/501/${AUTOSTART_MACOS_LABEL}`);
    // 绝不允许出现停服务的调用
    expect(log.calls.some(call => /\bstop\b|\bkill\b/.test(call))).toBe(false);
    expect(result.notices.some(notice => notice.includes('不受影响'))).toBe(true);
    expect(result.notices.some(notice => notice.includes('dutydeck stop'))).toBe(true);
  });

  it('macOS: 未注册时 disable 是无副作用的 changed=false', async () => {
    const log = commandLog(macNotLoaded);
    const result = await autostartDisable(options('darwin', log));
    expect(result.changed).toBe(false);
    expect(result.notices[0]).toContain('无需删除');
    expect(log.calls.some(call => call.includes('bootout'))).toBe(false);
  });

  // ─── Linux ────────────────────────────────────────────────────────────────

  it('Linux: enable 写入 user unit 并 enable（不带 --now）', async () => {
    const log = commandLog(linuxResponder());
    const result = await autostartEnable(options('linux', log));

    expect(result).toMatchObject({ action: 'enable', changed: true });
    expect(result.state).toMatchObject({ platform: 'linux', supported: true, enabled: true, running: false, label: AUTOSTART_LINUX_UNIT, lingerEnabled: true, stale: false });
    expect(result.state.unitPath).toBe(linuxUnit());

    const unit = readFileSync(linuxUnit(), 'utf8');
    // 前台运行、崩溃或被误杀后由 systemd 重拉；连续起不来时熔断
    expect(unit).toContain('Type=simple');
    expect(unit).not.toContain('Type=oneshot');
    expect(unit).not.toContain('RemainAfterExit');
    expect(unit).toContain('ExecStart=/usr/local/node/v22.12.0/bin/node /usr/local/lib/node_modules/dutydeck/dist/cli.js start --foreground\n');
    expect(unit).toContain('Restart=always');
    expect(unit).toMatch(/^RestartSec=\d+$/m);
    expect(unit).toMatch(/\[Unit\][^[]*StartLimitIntervalSec=\d+[^[]*StartLimitBurst=\d+/);
    // 没有 ExecStop：stop 由 dutydeck stop 调 systemctl，不能再经 ExecStop 绕回 CLI
    expect(unit).not.toContain('ExecStop');
    // 只信号主进程，daemon 拉起的 tmux server 不随 restart / 崩溃重拉一起被杀
    expect(unit).toContain('KillMode=process');
    // 托管声明：前台入口据此把 unit 记进 daemon 状态
    expect(unit).toContain('Environment=DUTYDECK_SUPERVISOR=systemd');
    expect(unit).toContain(`Environment=DUTYDECK_SYSTEMD_UNIT=${AUTOSTART_LINUX_UNIT}`);
    // 首次运行（没有 last-daemon-dir 指针）时 daemon 根目录就是 home；日志追加到 daemon 日志
    const daemonLog = join(tmp, HOME, '.dutydeck', 'daemon', 'dutydeck.log');
    expect(unit).toContain(`WorkingDirectory=${join(tmp, HOME)}\n`);
    expect(unit).toContain(`StandardOutput=append:${daemonLog}\n`);
    expect(unit).toContain(`StandardError=append:${daemonLog}\n`);
    expect(existsSync(dirname(daemonLog))).toBe(true);
    expect(unit).toContain('WantedBy=default.target');
    expect(unit).toContain('Environment=PATH=/usr/local/bin:/usr/bin:/bin:/usr/local/node/v22.12.0/bin\n');
  });

  it('Linux: HOME 是符号链接时 WorkingDirectory 写真实路径，与 daemon 记录的 process.cwd() 一致', async () => {
    const realHome = join(tmp, 'disk2', 'home', 'tester');
    const linkHome = join(tmp, 'home-link');
    mkdirSync(realHome, { recursive: true });
    symlinkSync(realHome, linkHome);

    await autostartEnable(options('linux', commandLog(linuxResponder()), { root: '/', homeDir: linkHome }));
    const unit = readFileSync(join(linkHome, '.config', 'systemd', 'user', AUTOSTART_LINUX_UNIT), 'utf8');
    expect(unit).toContain(`WorkingDirectory=${realHome}\n`);
    expect(unit).toContain(`StandardOutput=append:${join(realHome, '.dutydeck', 'daemon', 'dutydeck.log')}\n`);
    const status = await autostartStatus(options('linux', commandLog(linuxResponder({ isEnabled: true })), { root: '/', homeDir: linkHome }));
    expect(status.state.stale).toBe(false);
  });

  it('Linux: unit 钉在 last-daemon-dir 指针所指的 daemon 根目录，指针变了 status 报 stale', async () => {
    const projectRoot = join(tmp, 'projects', 'dutydeck');
    const daemonDir = join(projectRoot, '.dutydeck', 'daemon');
    mkdirSync(daemonDir, { recursive: true });
    const pointer = join(tmp, HOME, '.dutydeck', 'last-daemon-dir');
    mkdirSync(dirname(pointer), { recursive: true });
    writeFileSync(pointer, `${daemonDir}\n`);

    await autostartEnable(options('linux', commandLog(linuxResponder())));
    const unit = readFileSync(linuxUnit(), 'utf8');
    expect(unit).toContain(`WorkingDirectory=${projectRoot}\n`);
    expect(unit).toContain(`StandardOutput=append:${join(daemonDir, 'dutydeck.log')}\n`);

    const other = join(tmp, 'projects', 'other', '.dutydeck', 'daemon');
    mkdirSync(other, { recursive: true });
    writeFileSync(pointer, `${other}\n`);
    const status = await autostartStatus(options('linux', commandLog(linuxResponder({ isEnabled: true }))));
    expect(status.state.stale).toBe(true);
  });

  it('Linux: SQLite 预检用的是要写进 ExecStart 的解释器和入口脚本', async () => {
    const seen: SqliteDriverCheckOptions[] = [];
    await autostartEnable(options('linux', commandLog(linuxResponder()), {
      checkSqlite: checked => { seen.push(checked); return { ok: true, execPath: checked.execPath ?? '' }; }
    }));
    expect(seen).toEqual([{ execPath: '/usr/local/node/v22.12.0/bin/node', resolveFrom: '/usr/local/lib/node_modules/dutydeck/dist/cli.js' }]);
  });

  it('Linux: SQLite 预检失败时拒绝 enable，不写 unit、不 daemon-reload、不 enable', async () => {
    const failed: SqliteDriverCheck = { ok: false, execPath: '/usr/local/node-v26.5.0/bin/node', nodeVersion: 'v26.5.0', modules: '147', error: 'NODE_MODULE_VERSION 127 mismatch' };
    const log = commandLog(linuxResponder());
    const error = await rejection(autostartEnable(options('linux', log, { execPath: '/usr/local/node-v26.5.0/bin/node', checkSqlite: () => failed })));
    expect(error.code).toBe('sqlite-unavailable');
    expect(error.message).toContain('/usr/local/node-v26.5.0/bin/node');
    expect(error.message).toContain('v26.5.0');
    expect(error.message).toContain('process.versions.modules=147');
    expect(error.message).toContain('NODE_MODULE_VERSION 127 mismatch');
    expect(existsSync(linuxUnit())).toBe(false);
    expect(log.calls.some(call => /daemon-reload|--user enable/.test(call))).toBe(false);
  });

  it('Linux: enable 只注册不启动 —— 没有 --now、没有 systemctl start', async () => {
    const log = commandLog(linuxResponder());
    const result = await autostartEnable(options('linux', log));

    expect(log.calls).toContain(`systemctl --user enable ${AUTOSTART_LINUX_UNIT}`);
    expect(log.calls.some(call => call.includes('--now'))).toBe(false);
    expect(log.calls.some(call => /systemctl --user (start|restart|kickstart)/.test(call))).toBe(false);
    expect(log.calls).toContain('systemctl --user daemon-reload');
    expect(result.notices.some(notice => notice.includes('下次开机'))).toBe(true);
    expect(result.notices.some(notice => notice.includes('dutydeck start'))).toBe(true);
  });

  it('Linux: linger 未开启时给出带真实用户名的警告', async () => {
    const result = await autostartEnable(options('linux', commandLog(linuxResponder({ linger: false })), { username: 'example-user' }));
    const warning = result.notices.find(notice => notice.includes('linger'));
    expect(result.state.lingerEnabled).toBe(false);
    expect(warning).toBeDefined();
    expect(warning).toContain('loginctl enable-linger example-user');
    expect(warning).toContain('注销');
  });

  it('Linux: linger 已开启时不出现警告', async () => {
    const result = await autostartEnable(options('linux', commandLog(linuxResponder({ linger: true }))));
    expect(result.state.lingerEnabled).toBe(true);
    expect(result.notices.some(notice => notice.includes('enable-linger'))).toBe(false);
  });

  it('Linux: 重复 enable 内容一致且已注册时 changed 为 false', async () => {
    const first = await autostartEnable(options('linux', commandLog(linuxResponder())));
    expect(first.changed).toBe(true);
    const written = readFileSync(linuxUnit(), 'utf8');

    const log = commandLog(linuxResponder({ isEnabled: true }));
    const second = await autostartEnable(options('linux', log));
    expect(second.changed).toBe(false);
    expect(second.notices[0]).toContain('已是最新');
    expect(readFileSync(linuxUnit(), 'utf8')).toBe(written);
    // 内容没变就不该 daemon-reload
    expect(log.calls.some(call => call.includes('daemon-reload'))).toBe(false);
  });

  it('Linux: 内容一致但 systemd 里未 enable 时仍算作变更', async () => {
    await autostartEnable(options('linux', commandLog(linuxResponder())));
    const again = await autostartEnable(options('linux', commandLog(linuxResponder({ isEnabled: false }))));
    expect(again.changed).toBe(true);
  });

  it('Linux: cli 路径漂移时重写 unit 并 daemon-reload', async () => {
    await autostartEnable(options('linux', commandLog(linuxResponder())));
    const drifted: AutostartOptions = { cliPath: '/usr/local/lib/node_modules/dutydeck/dist/cli.js', execPath: '/opt/node24/bin/node' };

    const status = await autostartStatus(options('linux', commandLog(linuxResponder({ isEnabled: true })), drifted));
    expect(status.state.stale).toBe(true);
    expect(status.notices.some(notice => notice.includes('启动路径已变'))).toBe(true);

    const log = commandLog(linuxResponder({ isEnabled: true }));
    const refreshed = await autostartEnable(options('linux', log, drifted));
    expect(refreshed.changed).toBe(true);
    expect(refreshed.state.stale).toBe(false);
    expect(log.calls).toContain('systemctl --user daemon-reload');
    expect(readFileSync(linuxUnit(), 'utf8')).toContain('ExecStart=/opt/node24/bin/node ');
  });

  it('Linux: unit 存在但 systemd 未 enable 时 status 不谎报 enabled', async () => {
    mkdirSync(join(tmp, HOME, '.config', 'systemd', 'user'), { recursive: true });
    writeFileSync(linuxUnit(), autostartUnitContent(options('linux', commandLog(linuxResponder()))), 'utf8');

    const result = await autostartStatus(options('linux', commandLog(linuxResponder({ isEnabled: false }))));
    expect(result.state).toMatchObject({ enabled: false, running: false, stale: false });
    expect(result.state.details?.some(detail => detail.includes('未 enable'))).toBe(true);
  });

  it('Linux: 已 enable 但服务未 active 时把两者分开报告', async () => {
    await autostartEnable(options('linux', commandLog(linuxResponder())));
    const result = await autostartStatus(options('linux', commandLog(linuxResponder({ isEnabled: true, isActive: false }))));
    expect(result.state).toMatchObject({ enabled: true, running: false });
    expect(result.notices.some(notice => notice.includes('未在运行'))).toBe(true);
  });

  it('Linux: 服务 active 时 running 为 true 且不提示未运行', async () => {
    await autostartEnable(options('linux', commandLog(linuxResponder())));
    const result = await autostartStatus(options('linux', commandLog(linuxResponder({ isEnabled: true, isActive: true }))));
    expect(result.state).toMatchObject({ enabled: true, running: true });
    expect(result.notices.some(notice => notice.includes('未在运行'))).toBe(false);
  });

  it('Linux: user systemd 不可用时 enable 抛出中文错误并给出回退方案', async () => {
    const log = commandLog(linuxResponder({ systemdAvailable: false }));
    const error = await rejection(autostartEnable(options('linux', log)));
    expect(error.code).toBe('systemd-unavailable');
    expect(error.message).toContain('user systemd');
    expect(error.notices.join('\n')).toContain('/usr/local/lib/node_modules/dutydeck/dist/cli.js start');
    // 失败时不许留下半成品 unit
    expect(existsSync(linuxUnit())).toBe(false);
  });

  it('Linux: user systemd 不可用时 status 退化为按文件判断且如实说明', async () => {
    const result = await autostartStatus(options('linux', commandLog(linuxResponder({ systemdAvailable: false }))));
    expect(result.state).toMatchObject({ supported: true, enabled: false });
    expect(result.state.running).toBeUndefined();
    expect(result.state.lingerEnabled).toBeUndefined();
    expect(result.state.details?.some(detail => detail.includes('不可用'))).toBe(true);
  });

  it('Linux: systemctl enable 失败时抛 command-failed 并保留已写入的 unit', async () => {
    const log = commandLog((command, args) => {
      if (command === 'systemctl' && args[1] === 'enable') return { status: 1, stderr: 'Failed to enable unit: Permission denied\n' };
      return linuxResponder()(command, args);
    });
    const error = await rejection(autostartEnable(options('linux', log)));
    expect(error.code).toBe('command-failed');
    expect(error.message).toContain('Permission denied');
    expect(existsSync(linuxUnit())).toBe(true);
  });

  it('Linux: 旧 oneshot unit 运行中时 disable 取消注册且不带 --now，运行中的守护进程不受影响', async () => {
    writeOneshotUnit();
    const log = commandLog(linuxResponder({ isEnabled: true, isActive: true }));
    const result = await autostartDisable(options('linux', log));

    expect(result).toMatchObject({ action: 'disable', changed: true });
    expect(result.state).toMatchObject({ enabled: false, running: true });
    expect(existsSync(linuxUnit())).toBe(false);
    expect(log.calls).toContain(`systemctl --user disable ${AUTOSTART_LINUX_UNIT}`);
    expect(log.calls.some(call => call.includes('--now'))).toBe(false);
    expect(log.calls.some(call => /systemctl --user stop/.test(call))).toBe(false);
    expect(result.notices.some(notice => notice.includes('不受影响'))).toBe(true);
    expect(result.notices.some(notice => notice.includes('dutydeck stop'))).toBe(true);
    expect(result.notices.some(notice => notice.includes('仍是 active'))).toBe(true);
  });

  it.each(['active', 'activating', 'deactivating'])('Linux: 新模板 unit 处于 %s 时拒绝 disable：不取消注册、不删文件、不 daemon-reload', async activeState => {
    await autostartEnable(options('linux', commandLog(linuxResponder())));
    const before = readFileSync(linuxUnit(), 'utf8');
    const log = commandLog(linuxResponder({ isEnabled: true, isActive: activeState === 'active', supervisedUnit: { activeState } }));

    const error = await rejection(autostartDisable(options('linux', log)));

    expect(error.code).toBe('unit-active');
    expect(error.message).toContain(`ActiveState=${activeState}`);
    expect(error.message).toContain('tmux');
    expect(error.notices.join('\n')).toContain('先运行 dutydeck stop');
    expect(readFileSync(linuxUnit(), 'utf8')).toBe(before);
    expect(log.calls.some(call => / (disable|daemon-reload|stop) /.test(`${call} `))).toBe(false);
  });

  it.each(['inactive', 'failed'])('Linux: 新模板 unit 已是 %s 时照常 disable 并删除 unit 文件', async activeState => {
    await autostartEnable(options('linux', commandLog(linuxResponder())));
    const log = commandLog(linuxResponder({ isEnabled: true, supervisedUnit: { activeState } }));

    const result = await autostartDisable(options('linux', log));

    expect(result).toMatchObject({ action: 'disable', changed: true });
    expect(existsSync(linuxUnit())).toBe(false);
    expect(log.calls).toContain(`systemctl --user disable ${AUTOSTART_LINUX_UNIT}`);
    expect(log.calls).toContain('systemctl --user daemon-reload');
    expect(result.notices.some(notice => notice.includes('dutydeck start'))).toBe(true);
    expect(result.notices.some(notice => notice.includes('dutydeck stop'))).toBe(false);
  });

  it('Linux: 连不上 user systemd 时，磁盘上是新模板 unit 就拒绝 disable；旧 oneshot unit 照旧删除', async () => {
    await autostartEnable(options('linux', commandLog(linuxResponder())));
    const noBus = commandLog(linuxResponder({ systemdAvailable: false }));
    const error = await rejection(autostartDisable(options('linux', noBus)));
    expect(error.code).toBe('unit-active');
    expect(error.notices.join('\n')).toContain('XDG_RUNTIME_DIR');
    expect(existsSync(linuxUnit())).toBe(true);

    writeOneshotUnit();
    const result = await autostartDisable(options('linux', commandLog(linuxResponder({ systemdAvailable: false }))));
    expect(result.changed).toBe(true);
    expect(existsSync(linuxUnit())).toBe(false);
  });

  it('Linux: 已有 unit 里有模板不会写的指令时拒绝 enable 重写，只报键名不报值，提示移到 drop-in', async () => {
    const before = writeOneshotUnit('EnvironmentFile=/srv/dutydeck/.dutydeck/codex-agent.env\nEnvironment=DUTYDECK_AGENTS_JSON=secret-json-value\nNice=5\n');
    const log = commandLog(linuxResponder({ isEnabled: true, isActive: true }));

    const error = await rejection(autostartEnable(options('linux', log)));

    expect(error.code).toBe('unit-customized');
    expect(error.message).toContain('EnvironmentFile');
    expect(error.message).toContain('Environment（DUTYDECK_AGENTS_JSON）');
    expect(error.message).toContain('Nice');
    expect(error.message).not.toContain('secret-json-value');
    expect(error.message).not.toContain('codex-agent.env');
    expect(error.notices.join('\n')).toContain(`${AUTOSTART_LINUX_UNIT}.d`);
    expect(readFileSync(linuxUnit(), 'utf8')).toBe(before);
    expect(log.calls.some(call => / (daemon-reload|enable) /.test(`${call} `))).toBe(false);
  });

  it('Linux: 旧 oneshot unit 只含模板指令（配置已移到 drop-in）时照常改写成新模板，drop-in 不动', async () => {
    writeOneshotUnit();
    const dropIn = join(dirname(linuxUnit()), `${AUTOSTART_LINUX_UNIT}.d`, 'local.conf');
    mkdirSync(dirname(dropIn), { recursive: true });
    writeFileSync(dropIn, '[Service]\nEnvironmentFile=/srv/dutydeck/.dutydeck/codex-agent.env\n', 'utf8');
    const log = commandLog(linuxResponder({ isEnabled: true, isActive: true }));

    const result = await autostartEnable(options('linux', log));

    expect(result.changed).toBe(true);
    expect(readFileSync(linuxUnit(), 'utf8')).toBe(autostartUnitContent(options('linux', commandLog())));
    expect(readFileSync(dropIn, 'utf8')).toBe('[Service]\nEnvironmentFile=/srv/dutydeck/.dutydeck/codex-agent.env\n');
    expect(log.calls).toContain('systemctl --user daemon-reload');
  });

  it('Linux: 未注册时 disable 报告 changed=false', async () => {
    const result = await autostartDisable(options('linux', commandLog(linuxResponder({ isEnabled: false }))));
    expect(result.changed).toBe(false);
    expect(result.notices[0]).toContain('无需删除');
  });

  // ─── 不支持的平台 ─────────────────────────────────────────────────────────

  it('不支持的平台：status 不抛错，返回 supported=false 并点名平台', async () => {
    const result = await autostartStatus(options('win32', commandLog()));
    expect(result).toMatchObject({ action: 'status', changed: false });
    expect(result.state).toMatchObject({ platform: 'unsupported', supported: false, enabled: false });
    expect(result.state.unitPath).toBeUndefined();
    expect(result.notices.join('\n')).toContain('win32');
    expect(result.notices.join('\n')).toContain('不支持');
  });

  it('不支持的平台：enable / disable 抛出点名平台的中文错误，不静默跳过', async () => {
    for (const platform of ['win32', 'freebsd']) {
      for (const action of [autostartEnable, autostartDisable]) {
        const log = commandLog();
        const error = await rejection(action(options(platform, log)));
        expect(error.code).toBe('unsupported-platform');
        expect(error.message).toContain(platform);
        expect(error.message).toContain('不支持');
        expect(log.calls).toEqual([]);
      }
    }
  });

  it('不支持的平台：不会在磁盘留下任何文件', async () => {
    await autostartStatus(options('win32', commandLog()));
    await autostartEnable(options('win32', commandLog())).catch(() => undefined);
    expect(existsSync(join(tmp, HOME))).toBe(false);
  });

  // ─── 渲染细节 ─────────────────────────────────────────────────────────────

  it('plist 转义 XML 特殊字符，systemd 为含空格的路径加引号', async () => {
    const nasty = { execPath: '/opt/no de/bin/node', cliPath: '/opt/a&b/<cli>.js' };
    const plist = autostartUnitContent(options('darwin', commandLog(), nasty));
    expect(plist).toContain('<string>/opt/a&amp;b/&lt;cli&gt;.js</string>');
    expect(plist).not.toContain('<string>/opt/a&b/<cli>.js</string>');

    const unit = autostartUnitContent(options('linux', commandLog(), nasty));
    expect(unit).toContain('ExecStart="/opt/no de/bin/node" /opt/a&b/<cli>.js start');
    // Environment=PATH= 不加引号，带空格的 node 目录会被 systemd 拆开，所以不追加；plist 里照常追加。
    expect(/^Environment=PATH=(.*)$/m.exec(unit)?.[1]).not.toContain('no de');
    expect(plist).toContain(':/opt/no de/bin</string>');
  });

  it('autostartUnitContent 与实际写入磁盘的内容完全一致', async () => {
    await autostartEnable(options('darwin', commandLog(macNotLoaded)));
    expect(readFileSync(macPlist(), 'utf8')).toBe(autostartUnitContent(options('darwin', commandLog())));

    await autostartEnable(options('linux', commandLog(linuxResponder())));
    expect(readFileSync(linuxUnit(), 'utf8')).toBe(autostartUnitContent(options('linux', commandLog())));
  });

  // ─── PATH 不算漂移 ───────────────────────────────────────────────────────

  /** 磁盘上 unit / plist 里写的 PATH（plist 里未经 XML 反转义）。 */
  function writtenPath(platform: string): string | undefined {
    const content = readFileSync(platform === 'darwin' ? macPlist() : linuxUnit(), 'utf8');
    return platform === 'darwin' ? /<key>PATH<\/key>\s*<string>([^<]*)<\/string>/.exec(content)?.[1] : /^Environment=PATH=(.*)$/m.exec(content)?.[1];
  }

  it.each(['linux', 'darwin'])('%s: 当前 shell 的 PATH 里有 unit 没有的目录时不报漂移，只提示一行重跑 enable 会并进去', async platform => {
    const responder = platform === 'linux' ? linuxResponder({ isEnabled: true, isActive: true }) : macLoaded;
    const kind = platform === 'darwin' ? 'plist' : 'unit';
    await autostartEnable(options(platform, commandLog(responder)));
    const result = await autostartStatus(options(platform, commandLog(responder), { pathEnv: '/opt/other/bin:/usr/bin:/bin' }));
    expect(result.state.stale).toBe(false);
    expect(result.state.pathDiffers).toBe(true);
    expect(result.notices.some(notice => notice.includes('启动路径已变'))).toBe(false);
    const mentionsEnable = result.notices.filter(notice => notice.includes('autostart enable'));
    expect(mentionsEnable).toHaveLength(1);
    expect(mentionsEnable[0]).toContain(`${kind} 的 PATH 缺少当前 shell PATH 或 node 所在的目录`);
    expect(mentionsEnable[0]).toContain(`${kind} 里已有且仍存在的目录会保留`);
  });

  it('mergeAutostartPath: 调用者在前，磁盘上仍存在的目录追加在后，去重，两侧都丢掉 /tmp/arg0/，node 目录只补一次', () => {
    const exists = (dir: string) => dir !== '/gone/bin';
    expect(mergeAutostartPath('/b:/a:/b', '/a:/c:/gone/bin:/x/tmp/arg0/1:/n', '/n', exists)).toBe('/b:/a:/c:/n');
    expect(mergeAutostartPath('/x/tmp/arg0/2:/a::/a', undefined, '/n', exists)).toBe('/a:/n');
    expect(mergeAutostartPath('/n:/a', '/a:/n', '/n', exists)).toBe('/n:/a');
  });

  it.each(['linux', 'darwin'])('%s: 首次 enable 去掉重复项和 /tmp/arg0/ 临时目录，保持原顺序，末尾补上 node 所在目录', async platform => {
    const responder = platform === 'linux' ? linuxResponder() : macNotLoaded;
    const pathEnv = '/usr/local/bin:/home/tester/.codex/tmp/arg0/abc:/usr/bin:/usr/local/bin:/bin:/usr/bin';
    await autostartEnable(options(platform, commandLog(responder), { pathEnv }));
    expect(writtenPath(platform)).toBe('/usr/local/bin:/usr/bin:/bin:/usr/local/node/v22.12.0/bin');
  });

  it.each(['linux', 'darwin'])('%s: 用更窄的 PATH 重跑 enable 只增不减，已不存在的目录不带回，再跑一次不改动', async platform => {
    const responder = platform === 'linux' ? linuxResponder({ isEnabled: true }) : macNotLoaded;
    const removed = '/home/tester/.nvm/versions/node/v20.0.0/bin';
    const dirExists = (dir: string) => dir !== removed;
    const wide = `/home/tester/.local/bin:${removed}:/usr/local/bin:/usr/bin:/bin`;
    await autostartEnable(options(platform, commandLog(responder), { pathEnv: wide }));
    expect(writtenPath(platform)).toBe(`${wide}:/usr/local/node/v22.12.0/bin`);

    const narrow = (log: CommandLog) => options(platform, log, { pathEnv: '/usr/bin:/bin', dirExists });
    expect((await autostartEnable(narrow(commandLog(responder)))).changed).toBe(true);
    expect(writtenPath(platform)).toBe('/usr/bin:/bin:/home/tester/.local/bin:/usr/local/bin:/usr/local/node/v22.12.0/bin');

    const again = commandLog(responder);
    expect((await autostartEnable(narrow(again))).changed).toBe(false);
    expect(again.calls).not.toContain('systemctl --user daemon-reload');
    const status = await autostartStatus(narrow(commandLog(responder)));
    expect(status.state.stale).toBe(false);
    expect(status.state.pathDiffers).toBeUndefined();
  });

  it('node 换了目录、窄 PATH 里也没有它时，重跑 enable 写出的 PATH 仍能找到 node', async () => {
    const oldNodeDir = join(tmp, 'nvm', 'v20.0.0', 'bin');
    const newNodeDir = join(tmp, 'nvm', 'v22.12.0', 'bin');
    mkdirSync(newNodeDir, { recursive: true });
    writeFileSync(join(newNodeDir, 'node'), '');
    await autostartEnable(options('linux', commandLog(linuxResponder()), { execPath: join(oldNodeDir, 'node'), pathEnv: `${oldNodeDir}:/usr/bin:/bin`, dirExists: existsSync }));
    await autostartEnable(options('linux', commandLog(linuxResponder()), { execPath: join(newNodeDir, 'node'), pathEnv: '/usr/bin:/bin', dirExists: existsSync }));
    const dirs = writtenPath('linux')!.split(':');
    expect(dirs).not.toContain(oldNodeDir);
    expect(dirs).toContain(newNodeDir);
    expect(dirs.some(dir => existsSync(join(dir, 'node')))).toBe(true);
  });

  it('PATH 之外还有变化时照常报漂移', async () => {
    await autostartEnable(options('linux', commandLog(linuxResponder())));
    const result = await autostartStatus(options('linux', commandLog(linuxResponder()), { pathEnv: '/opt/other/bin', execPath: '/opt/node24/bin/node' }));
    expect(result.state.stale).toBe(true);
    expect(result.state.pathDiffers).toBeUndefined();
  });

  it('plist 里含 XML 转义字符的 PATH 也能识别为只有 PATH 不同', async () => {
    await autostartEnable(options('darwin', commandLog(macNotLoaded), { pathEnv: '/opt/a&b/bin:/usr/bin' }));
    const result = await autostartStatus(options('darwin', commandLog(macNotLoaded)));
    expect(result.state).toMatchObject({ stale: false, pathDiffers: true });
  });

  // ─── 发布目录（releases/current 软链） ──────────────────────────────────

  /** 建一个 `<releases>/<版本>/dist/cli.js` 加 `current -> <版本>` 的发布目录，返回真实入口与 current 入口。 */
  function releaseLayout() {
    const releases = join(tmp, 'releases');
    mkdirSync(join(releases, '20260101T000000Z-abc1234', 'dist'), { recursive: true });
    writeFileSync(join(releases, '20260101T000000Z-abc1234', 'dist', 'cli.js'), '');
    symlinkSync('20260101T000000Z-abc1234', join(releases, 'current'));
    return { real: join(releases, '20260101T000000Z-abc1234', 'dist', 'cli.js'), current: join(releases, 'current', 'dist', 'cli.js') };
  }

  it('经 current 软链运行时（入口被 realpath 成具体版本），enable 写 current 路径，status 不报漂移', async () => {
    const { real, current } = releaseLayout();
    // 按 deploy 要求，unit 写的是 current 路径；Node 对 ESM 主模块 realpath 后，cli.ts 传进来的是具体版本目录。
    await autostartEnable(options('linux', commandLog(linuxResponder()), { cliPath: current }));
    const status = await autostartStatus(options('linux', commandLog(linuxResponder()), { cliPath: real }));
    expect(autostartUnitContent(options('linux', commandLog(), { cliPath: real }))).toBe(readFileSync(linuxUnit(), 'utf8'));
    expect(status.state.stale).toBe(false);
    const before = readFileSync(linuxUnit(), 'utf8');
    await autostartEnable(options('linux', commandLog(linuxResponder()), { cliPath: real }));
    expect(readFileSync(linuxUnit(), 'utf8')).toBe(before);
    expect(readFileSync(linuxUnit(), 'utf8')).toContain(`ExecStart=/usr/local/node/v22.12.0/bin/node ${current} start --foreground`);
    expect(readFileSync(linuxUnit(), 'utf8')).not.toContain('20260101T000000Z-abc1234');
  });

  it('current 指向别的版本时不改写：被钉在旧版本的 unit 照样报漂移', async () => {
    const { real } = releaseLayout();
    const other = join(tmp, 'releases', '20251201T000000Z-def5678', 'dist');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'cli.js'), '');
    await autostartEnable(options('linux', commandLog(linuxResponder()), { cliPath: join(other, 'cli.js') }));
    expect(readFileSync(linuxUnit(), 'utf8')).toContain(join(other, 'cli.js'));
    expect((await autostartStatus(options('linux', commandLog(linuxResponder()), { cliPath: real }))).state.stale).toBe(true);
  });

  it('systemd 停止超时高于服务自己的强制退出上限：进程能带着阶段信息自己退出，而不是被 SIGKILL', () => {
    const unit = autostartUnitContent(options('linux', commandLog()));
    const timeoutStopSec = Number(/^TimeoutStopSec=(\d+)$/m.exec(unit)?.[1]);
    expect(timeoutStopSec * 1000).toBeGreaterThan(SHUTDOWN_DEADLINE_MS);
  });
});
