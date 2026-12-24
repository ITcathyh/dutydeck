# Dutydeck 开发与运维约束

## 代码入口

| 改动领域 | 入口与职责 |
|---|---|
| 服务与命令行 | `apps/server/src/cli-program.ts` 定义命令；`cli.ts` 处理调用；`service.ts` 组装服务，`compose/` 按领域接线；`cli/` 放不归属单个领域的命令实现（数据库、备份、设置、迁移等）；`daemon/` 管重启、部署和实例寻址；`doctor/` 管诊断与定时巡检 |
| 服务端领域 | `apps/server/src/` 下按领域分目录，路由、命令和实现放在一起：`tasks/` 管任务结果、恢复、计划与轮次差异；`work/` 管工作项和主控模式；`collaboration/` 管多 Agent 协作与委派；`followup/` 管待办巡检（来源、检查规则、提醒与写回）；`insight/` 管会话洞察分析；`ci/` 管代码托管 webhook 与合并请求；`nodes/` 管把其他机器接到主服务（隧道、身份、远端放行范围和派活）；`relay/` 管 Agent 回传、提问和权限钩子；`usage/` 管用量账本与 token 统计；`workspace/` 管工作区、群组、审批和产物快照；`models/` 管 Agent 模型发现与设置；`native-sessions/` 管本机终端会话的列出、导入与续接绑定 |
| 飞书与插件宿主 | `apps/server/src/lark/` 只放直接调用飞书的代码，按职责分子目录（如 `api/` 开放平台客户端、`listener/` 长连接与路由、`coordinator/` 把消息调度成任务、`cards/` 渲染卡片、`delivery/` 投递结果、`integration/` 把核心领域接到飞书）；其他模块需要飞书能力时由 `service.ts` 组装后经 `compose/` 注入。`bots/` 管机器人配置、卡片按钮协议和错误类型，`memory/` 管会话记忆，`team-memory/` 管团队记忆的收集、整理和引用，三者不依赖 `lark/`。`apps/server/src/plugins/` 管插件加载、绑定和工具 |
| Web 工作台 | `apps/web/src/` 按功能分目录（会话、时间线、飞书、设置等），通用 UI 在 `ui/`（原语在 `ui/primitives/`）；API 客户端按领域放在 `api/`，统一从 `api.ts` 导出，实时流在 `stream/sse.ts`、`stream/useSessionStream.ts` |
| 执行与恢复 | `packages/agent-runtime/`（包名 `@dutydeck/runtime`）管任务调度、执行账本、权限和恢复 |
| Agent 与终端 | `packages/acp-client/` 管 ACP/ACPX；`transports/` 管子进程与 PTY 驱动（JSONL/Pipe/Pty）和 Agent 探测；`cli-adapters/` 管 CLI 差异；`pty-driver/` 管终端驱动，其中 `src/terminal-snapshot.ts` 把终端输出渲染成快照；`session-backends/` 管 tmux/Herdr；`relay/` 是与 IM 无关的会话回传（send/ask） |
| 契约与持久化 | `packages/shared/` 管跨端类型与校验；`config/` 管环境配置与 Agent 发现；`storage/` 管 SQLite、仓储和迁移；`secret-provider/` 管密钥；`legacy-importer/` 支撑 `dutydeck migrate` 从旧 botmux 导入 |
| 插件交付 | `builtin-plugins/` 随包发布；`plugins/` 是需安装的仓库自带插件；`examples/plugins/` 是示例；`packages/plugin-sdk/` 是公开作者接口 |

项目是通用产品，不写公司或个人环境的定制逻辑；新增平台专用集成放插件。修改对外插件接口时保持 SDK 可独立安装，不引入 server 或私有 shared 包依赖。仓库公开托管，代码、测试夹具、文档和提交信息里不写内部域名与路径、真实凭据、账号或个人信息，示例一律用占位值。

## 工作目录与本地运行

- 主检出是部署源，不在里面切分支。多轮功能或修复用独立 worktree：`git worktree add ../dutydeck-<主题>-<日期> -b <type>/<主题>-<日期>`；不要把主检出的 `.env` 复制进去。其他 worktree 可能属于并行中的 Agent，不改动、不清理。
- 合入：在 worktree 提交后先 `git merge master` 带上最新主线并重跑验证。解决冲突时对照双方原改动逐处核对，git 自动合并的相邻代码也要看，合并丢逻辑在本仓库发生过。再到主检出（保持在 `master`）执行 `git merge <分支>`；要推送时 `git push origin master`。pre-push 钩子拒绝基于已改写旧历史的提交时，按它提示的 `rebase --onto` 迁移，不用 `--no-verify`。合入后删除自己的 worktree 和分支。
- Node 要满足根 `package.json` 的 `engines`，pnpm 用 `packageManager` 指定版本。新 worktree 执行 `pnpm install --frozen-lockfile`，再 `pnpm build:packages`。
- 本机仓库根 `.env` 指向线上 runtime，CLI 会读取实际 shell cwd 的 `.env`。`--cwd` 只改 Agent 默认目录；只覆盖数据库和端口仍不能隔离 daemon 管理命令，它们可能通过 `~/.dutydeck/last-daemon-dir` 找到已有实例。
- 手动调试用临时数据目录、空闲端口和前台根命令。以下从检出根执行，`14310` 先确认空闲；退出用该前台进程的 Ctrl-C，不用无目标的 `dutydeck stop/restart`：

```sh
dutydeck_scratch=$(mktemp -d)
DUTYDECK_DATABASE_URL="$dutydeck_scratch/dutydeck.db" \
DUTYDECK_DEFAULT_CWD="$dutydeck_scratch" \
DUTYDECK_DAEMON_DIR="$dutydeck_scratch/.dutydeck/daemon" \
pnpm exec tsx apps/server/src/cli.ts --local-only --port 14310 --no-lark-listen
```

- Web 热更新另起 `DUTYDECK_API_URL=http://127.0.0.1:14310 pnpm dev:web --port <空闲前端端口>`。Vite 默认代理到 `4310`，只换后端端口会把页面请求发到错误实例。
- 自动化复用 `tests/e2e/acceptance/harness.ts` 的临时数据库、动态端口、子进程私有 HOME 和独立 tmux socket；只清理本轮资源，不对宿主默认 tmux 执行 `kill-server`。

## 改动时保持的契约

- **依赖方向**：`apps/server/src/architecture-boundaries.test.ts` 拦截核心模块对 `lark/` 的新值导入，以及 `daemon/`、`doctor/` 对上层模块的新值导入。基线已清空，被拦时改依赖方向，不往基线里加。
- **设置同步**：Dashboard 可保存的服务端设置须有对应 CLI。修改设置项、范围或保存接口时，同步 `apps/server/src/cli/settings-cli.ts` 的命令、键表及 `settings-cli.test.ts`；新增机器人设置还要更新 `scripts/e2e-bot-settings.mts` 的显式矩阵。`satisfies` 检查键覆盖，不能替代枚举、清空语义和新面板的核对；浏览器本地偏好不属于服务端设置。
- **ACPX 持久化**：`session_options` 递归要求小写 `snake_case`；群工具用 `dutydeck_group_tools_url`、`dutydeck_group_tools_token`。供应商的大写环境变量经 `prepareAcpxAgentLaunch` 的 launcher 传递，不直接塞进持久化 `env`。修改此链路须用真实 `AcpxAdapter` 和持久化 session key 回归，参照 `packages/acp-client/src/acpx.test.ts`。
- **子进程环境**：复用 `packages/shared/runtime/child-environment.mjs` 清洗继承环境，再合并显式 Agent 配置与当前会话凭证；不要修改 daemon 的全局 `process.env` 来切账号或会话。改动同时检查 ACP、PTY 和恢复路径的 `child-environment.test.ts`。
- **任务与恢复**：沿用执行账本和原生回执区分未提交、执行中与结果未知。超时、断线或重启不能当作“没有执行”自动重发；改生命周期时覆盖停止、迟到回执和恢复后的轮次归属，不能仅凭终端出现文本判完成。入口在 `packages/agent-runtime/`，跨层回归在 `tests/`。
- **数据库升级**：结构变化同步 `packages/storage/src/schema.ts` 与 `migrations.ts`，追加迁移版本；测试已有数据升级、重复打开和外键完整性。只新增旧程序不使用的表或索引时，迁移可声明上一步的 `compatibleReaderVersion`，让部署失败时能自动切回支持该机制的旧代码；其余迁移仍是单向门。切回代码保留当前数据库。根 Vitest 设置了 `DUTYDECK_TEST_NO_SYNC`（关闭 SQLite 刷盘）和 `DUTYDECK_TEST_FRESH_SCHEMA_TEMPLATE`，后者让空库直接复制本进程首次真实迁移得到的结构；要观察迁移在空库上逐个执行的用例，先在用例里删掉这个变量。
- **打包入口**：新增共享包、子路径导出或运行时资源时，核对包 `exports/files` 和资源复制。入口只在各包 `package.json` 的 `exports` 里声明；源码测试通过不能证明发布产物可运行。进入打包映射的模块（含 `packages/shared/runtime/*.mjs`）不写顶层 `await`：它会让导入方变成异步初始化，落在循环导入里时 esbuild 生成非法代码，打包后的 CLI 无法启动；只复制、不被导入的启动脚本（如 `packages/acp-client/agents/*.mjs`）不受此限。
- 用户可见的行为、命令或配置变化，同一个改动里更新 `docs/zh/` 与 `docs/en/` 下同名的主题文档（`getting-started`、`cli`、`agents`、`lark`、`plugins`、`web-console`、`features`、`troubleshooting`、`upgrading`）；`README.md` / `README.en.md` 只放概览，功能卖点、上手步骤或支持的 Agent 变化时同步两份 README。`CLAUDE.md` 只引用本文件，项目执行规则集中维护在这里。

## 验证

代码改动均须通过 `pnpm typecheck` 和受影响测试的 `pnpm exec vitest run <测试路径>`。从仓库根运行，Node 与 Web/jsdom 由根配置分流；需要限定时用 `--project=node` 或 `--project=web`。node project 由 `tests/setup/node-env.ts` 在每个测试文件前清掉服务实例变量（`child-environment.mjs` 的 `inheritedServiceKeys`、`DUTYDECK_DATABASE_URL`、`DUTYDECK_SUPERVISOR`、`DUTYDECK_SYSTEMD_UNIT` 和 `DUTYDECK_DAEMON_RESTART_*`），需要这些变量的用例要显式设置。`pnpm typecheck` 按项目引用顺序更新包的声明，并增量检查包、server 和 Web。包与 server 排除 `*.test.ts`，Web 只排除 `src/api/route-contract.test.ts`；Vitest 运行时不做类型检查。全量测试并行执行、机器负载高，涉及时间的断言要留足余量或改用假时钟，不能只调到在本机刚好通过。未设置 `CI` 时根 `vitest.config.ts` 把 worker 数限制为可用核数的四分之一（至少 1、至多 16），需要别的并发时在命令行加 `--maxWorkers`；web project 另用最多 3 个线程与 node 同时跑。测试要反复起 TypeScript 入口的子进程（CLI、fixture）时，用 `tests/support/bundle-for-test.ts` 先打包一次再用 `node` 启动，不要每次 `--import tsx`：后者每次冷启动要 1～3 秒，负载高时是超时的主要来源。跑真实 ACPX 轮次的测试文件导入 `tests/support/short-acpx-reply-drain.ts`，否则每轮多等 1 秒。测试里的本地 HTTP 桩按目标路径过滤后再计数或断言，并行测试会复用刚释放的端口打进无关请求；请求体解析失败时断开该连接并返回，不抛成未处理 rejection。把失败归为既有问题要有依据：在 master 的 detached worktree 复跑同一测试，或对照更早的全量日志。

| 额外影响范围 | 追加检查 |
|---|---|
| 会话生命周期、ACP/PTY、终端连接 | `pnpm build` 后 `pnpm smoke --port 0`；smoke 直接读构建产物，不自动构建 |
| Web 主流程、跨端状态流转 | `pnpm e2e`（core，已包含 smoke） |
| 飞书卡片、机器人接入与设置 | 对应 `apps/server/src/lark/`、`bots/` 测试，加 `pnpm e2e:full`（core + 合成飞书 extended）；普通 smoke 不覆盖飞书投递与回调 |
| 发布、launcher 或插件 SDK/资源 | `pnpm verify:package`（全部打包/安装验证，确认脱离源码目录后仍能使用）；新增打包验证脚本要挂进 `verify:package:run` |

`pnpm e2e`、`pnpm e2e:full`、`pnpm verify:package` 先跑 `pnpm build:if-changed`：构建输入（`apps/`、`packages/`、锁文件等，不含测试文件）与上次构建相同就复用，否则重新构建；`pnpm build` 每次都运行构建流程，其中包编译可复用增量缓存。要一次跑完所有检查用 `pnpm verify:all`（按需构建、全量测试、`e2e:full`、`verify:package`），不必再单独跑 smoke。E2E 按文件并行，默认 worker 数为 CPU 数的一半、最多 4 个，`DUTYDECK_E2E_WORKERS` 可覆盖；用例必须自带服务、数据库、HOME、tmux socket 和端口。

E2E 需要 `git`、`tmux` 和 Playwright Chromium；命令、场景及产物位置见 [tests/e2e/README.md](tests/e2e/README.md)。默认使用假 CLI/合成飞书，不能据此宣称真实模型、飞书发送或卡片点击已验证。纯文档改动核对命令、路径、全文一致性及 `git diff --check`，不要求跑无关产品测试。

## 运维

- **先定位实例**：`systemctl --user list-units 'dutydeck*' --all`；用 `systemctl --user show <unit> --property=WorkingDirectory,ExecStart,KillMode,LoadState` 核对目标，必要时查看 unit 配置中的数据库和端口。默认 `dutydeck.service` 可能已 mask；不假定只有一个实例或所有实例共享发布目录。不要输出整份 `.env` 或含密钥的环境配置。
- **诊断**：在核实目标目录与环境后用 `dutydeck status`、`dutydeck doctor`，日志看 `journalctl --user -u <unit>`。`status` 没有 `--unit`，不能靠这个参数选择实例。CLI 不在 PATH 时，用目标 unit `ExecStart` 中的 node 和 CLI 入口。
- **重启**：用 `dutydeck restart --unit <unit>`，不用 `systemctl --user restart`。仅当当前 `KillMode=process` 时，它才保留已验证可恢复、无权限等待或未授权高危门禁的 `full-trust` tmux 任务；其余任务等待结束，当前 Agent 自己那一轮自动排除。部署沿用同一保留策略，其余任务及原生后台任务仍等待结束。
- **socket 激活**：`systemctl --user show <unit> --property=TriggeredBy` 带 `.socket` 的 unit 由 systemd 持有端口，重启期间连接排队。只 `systemctl --user stop <unit>` 会被下一个连接重新拉起；停服用 `dutydeck stop` 或连同 `<unit>.socket` 一起停。配置与回退见 `docs/zh/cli.md` 的 socket 激活一节。
- **部署**：改动合入主检出并提交后，在主检出跑 `pnpm install --frozen-lockfile && pnpm build`，再 `dutydeck deploy --source <主检出> --unit <unit>`。按 unit 实际引用的 `<releases>/current` 分组，同组所有目标依次部署；只更新部分会让其余 unit 在下次重启时换版本，同一发布根的部署与清理不能并发。
- **部署验收**：每个 unit 都检查 `<releases>/../deployments/<时间>-<sha>/manifest.json` 的 `status=deployed`，并核对运行状态与启动日志；`staged` 只表示版本已准备。健康检查失败只在 schema 兼容时自动回滚代码，不恢复旧数据库快照。
- **需用户授权的操作**：`--force`（不等任务结束）、`deploy --now`（越过部署窗口）；修改 systemd unit、`.env`、机器人凭据或权限模式；删除或覆盖 `.dutydeck/` 下的数据库、发布目录和部署记录。清理旧版本先跑 `dutydeck deploy prune --unit <unit> --dry-run`，核对范围再执行；它也会删除旧部署记录中的数据库备份。
