# CLI 与运维速查 <a id="cli-reference"></a>

> [← 返回 README](../../README.md) · [全部文档](../../README.md#docs) · [English](../en/cli.md)

收尾需要人查看时，Agent 可在本轮结束前用 `dutydeck session report --status waiting --question "一个具体问题"`，或 `--status blocked --summary "一句原因"`。它们会进入飞书 `/tasks` 和网页「待你处理」，结果卡首行显示问题或原因；原会话开始下一轮或通过已有操作处理后自动清除。`ready` 表示完成（默认无需报告），`dropped` 表示无需处理；需要固定选项并阻塞等待回答时继续用 `session ask --choices`。

普通 `session ask` 会生成 `requestId` 并先写到 stderr；stdout 仍只输出答案，`--json` 会附带身份。需要自行保存身份时使用 `--request-id`。同一会话中重复使用同一 ID，问题、完整正文、选项、差异、替换目标、超时及原任务和执行轮必须一致，否则拒绝；截止时间不会顺延。默认等 300 秒，持久普通提问最多 86400 秒。旧版无 ID 的 API 最多一小时，原生权限请求仍有自己的期限。

```bash
dutydeck session ask "继续检查吗？" --request-id check-1 --timeout 86400
# 网络断开或服务重启后，只读查看原问题和答案：
dutydeck session ask-result check-1 --json
# 原执行轮仍可继续时，重新等待同一问题，不重新发卡或提交任务：
dutydeck session ask-wait check-1
```

`ask` / `ask-wait` 退出码：0 表示答案已返回且原轮仍可继续，124 表示到期，2 表示用法错误，3 表示通道不可用、取消或原轮已结束/结果未知。`ask-result` 返回的 `continuation` 为 `available`、`ended` 或 `unknown`；查询成功仅表示读到了记录，不能据历史答案继续执行 shell 后续命令。当前会话凭证、权限和原任务/执行轮仍须有效；停止或归档的会话凭证不能用于查询。HTTP 断线和服务关闭保留持久问题，显式结束原轮、撤权或到期使它不能继续。答案先落盘，显示失败不丢答案，也不会重新开放抢答。

要请飞书用户看完改动再选择，在活跃的飞书执行轮中运行 `dutydeck session ask`，加 `--choices` 和 `--diff-file <文件>`。运行这条 CLI 的机器必须是 Linux。指定文件须在当前目录范围内，是可分享的普通 UTF-8 统一差异，最长 32000 字符。链接、二进制和识别出的凭据会被拒绝。打开卡片后如何答复见[飞书差异提问](lark.md#diff-questions)。

```bash
dutydeck session ask "采用这份改动吗？" --request-id review-v1 \
  --choices '[{"label":"采用","value":"accept"},{"label":"保留原样","value":"keep"}]' --diff-file change.diff
```

在 `review-v1` 仍待回答时，用同一飞书执行轮的凭证提交新版。指定新的请求编号，并用 `--supersedes` 指向旧编号。

```bash
dutydeck session ask "采用更新后的改动吗？" --request-id review-v2 --supersedes review-v1 \
  --choices '[{"label":"采用","value":"accept"},{"label":"保留原样","value":"keep"}]' --diff-file change-v2.diff
```

有效替换会先关闭旧提问，再投递新版。即使新版未能送达，旧卡也无法提交。若旧提问已处理、已过期或属于其他轮次，新版不会发布。

ADHD 飞书结构化确认仍沿用原来的 24 小时确认卡、点击后同会话新轮及 deferred 回执；它与普通提问返回原调用的语义不同。

## 1. 守护进程日常管理

```bash
# 启动后台守护进程
dutydeck start [--cwd /path] [--port 4310] [--host 0.0.0.0]

# 查看服务状态
dutydeck status

# 平滑重启（保留已验证可恢复的 tmux 任务，等待其余任务）
dutydeck restart

# 停止守护进程
dutydeck stop

# 更新全局 Dutydeck 包并自动重启（默认 latest）
dutydeck update
# 安装精确 semver；与 --dist-tag 互斥
dutydeck update 1.2.3
# 按 dist-tag 更新
dutydeck update --dist-tag next

# 一键诊断（端口、SQLite、Agent 可执行性与默认 Agent、飞书监听、守护进程是否以 root 运行、型号是否缺价格（机器人配置的非别名型号，以及近 30 天用量记录里没能计价的型号）、库文件空闲页等）
dutydeck doctor
```

没有 daemon 状态记录时，`dutydeck status` 与 `dutydeck doctor` 会在当前配置的主机、端口上短超时检查 `/health` 和 `/health/ready`，不跟随重定向。两个响应都必须成功、带 `x-dutydeck-product: dutydeck` 产品头（header 名大小写不敏感），并保持原有 JSON 结构：`/health` 为 `{"ok":true}`，`/health/ready` 为 `{"ok":true,"ready":<boolean>,"pending":<string[]>}`。只有这些都满足才报告「未登记前台服务」；旧版或其他服务只返回相同通用 JSON 而没有产品头，不会被识别，也不会消除端口冲突。`status --json` 仍只增加可选字段 `unregisteredForeground: { address, ready }`，原有 `running`、`processStatus`、`ready` 等字段保持原值。daemon 目录、原始记录与进程状态来自同一次实例快照，状态文件只读取一次。仅探测明文 HTTP 的 loopback 或本机网卡，远端 host 不发送请求。已登记、残留或不可验证记录不做这项探测。
根 server flags 会用于这次实例寻址：显式 `dutydeck --host 127.0.0.1 --port 14310 status`、`dutydeck --local-only --port 14310 doctor` 和 `dutydeck daemon status` 都读取已接受参数；显式 flag 覆盖进程环境，`--local-only` 优先选择 `127.0.0.1`。当前目录没有 `.env` 时，status/doctor 可补读已定位实例服务根的 `.env`；当前目录已有 `.env` 时不与服务根文件混拼。人类可读 status 识别前台后仍指向原启动终端。明确识别未登记前台时，`update` 会在任何 npm 调用前拒绝，默认实例的 `restart` 也不会另起 daemon 冒充重启；请在原启动终端按 Ctrl-C，再用原参数重跑原命令。`update --force` 只跳过任务等待，不越过这个拒绝。`restart --unit <unit>` 明确操作 systemd 实例，继续既有 unit restart 逻辑，不执行默认/当前目录实例的前台预检。

`dutydeck update [version]` 的版本参数只接受精确 semver，不接受 range、tag 或选项字符串；未传版本时仍按 `latest` 或显式 `--dist-tag` 解析。安装、版本核对或重启失败时保留原错误，并追加 `npm install --global @byted/dutydeck@<实际旧版本> && dutydeck restart` 作为手工回退步骤；它直接重装旧包，不依赖旧版 CLI 是否认识 `update [version]`。旧版本缺失或不是精确 semver 时会明确说明无法安全生成命令。不会自动回滚，也不会越过部署窗口。

`update` 在安装前排空正在执行的任务时，等待、状态无法核验、查询失败与超时提示都明确写「更新」；需要跳过等待时使用 `dutydeck update --force`，不是 `restart --force`。排水条件与提示文案和重启共用，但 **systemd 下 update 不启用 restart 的可恢复 tmux 保留路径**，这些任务须结束，或用 `--force` 越过等待；不会自动重发。`restart` / `deploy` 的原有进度、错误文案与保留策略不变，部署无法确认任务或超时时应重新执行原 `dutydeck deploy` 命令并加 `--force`。

### setup、首启与终端预检

向导按 Node 实际加载 .env 的规则保存引号和反斜杠。值包含换行或无法原样保存时，向导报错并保留原文件。

`dutydeck setup` 在检测到需要 tmux 的终端 Agent 时做一次私有 socket 预检；失败只在结果里增加一行警告，仍写入配置。预检读取 `dutydeck.terminal_backend` 时只读打开现有 SQLite，数据库不存在、`configs` 表或设置键缺失时沿用 tmux 默认值，不建库、不迁移，也不写控制表；设置值无效时提示读取失败且不执行 tmux 预检。`dutydeck doctor` 的 `terminal.backend` 检查会定位到命令缺失、版本执行失败、会话建退失败或清理失败，并给出安装或 `PATH` 修复提示；它不会自动安装 tmux，也不会连接或终止默认 tmux server。所有调用都使用 `-f /dev/null`，`XDG_CONFIG_HOME` 指向私有目录，测试会话只运行受控存活命令，不加载系统或用户 tmux 配置。纯 ACP 配置只显示终端后端说明，Herdr 配置不把 tmux 缺失当成故障。

机器人配置完成后，交互式 setup 会用默认 No 的专用问题询问是否验证飞书收发；拒绝则不监听也不发送。同意并启动临时监听后，终端显示一次性 UUID，请在飞书里私聊机器人发送这段验证码。只有在有界时间内收到包含本次 UUID 的用户私聊，机器人才回复该消息并携带同一 UUID。回复被飞书接受表示「入站通过、出站已发送」，仍需你在飞书确认收到；超时则入站未验证，且不发送任何消息。`--yes`、非交互和 `--json` 不进入该验证。此流程不改变机器人权限，也不持久化用户 open_id。

没有机器人配置的前台交互启动会在监听地址下显示 setup、doctor 和实际 Web 地址；每次满足条件都显示，不保存展示状态。`--json`、非 TTY 和 daemon 子进程不显示。CLI 不在 `PATH` 时会给出 pnpm/npm 通用修复入口。

服务启动失败或运行中崩溃时，会在数据库所在目录写一份 `last-abnormal-exit.json`（时间、类型、退出码、脱敏后的错误首行、版本和数据库路径）；数据库目录还不存在时不写，也不会写到 `last-daemon-dir` 指向的其他实例。顶层仍是最近一条 `fatal|startup` 异常，可选 `history` 只保留最近 10 条并按 runId+database 去重；`lifecycle`/`clean-exit` 保留当前代兼容展示，`lifecycleRuns`/`cleanExits` 则按 runId+database 去重、各保留最近 10 条，记录各代 PID、启动时间、unit/boot 和干净停止，避免同目录多库或重叠启动互相覆盖；迟到旧代只写自己的 `cleanExits`，不改当前单数展示，干净退出不覆盖最近异常。上一代没有干净标记且已不在运行时，下一代先记「原因待 journal 富集」；Linux systemd 下只在同一 unit、boot、PID 和启动时间都能对齐退出记录时补 SIGKILL，查询有界且不阻塞就绪，查不到或没有权限时保留基础记录。上一代仍在运行不会报历史崩溃；launchd 富集本轮不支持。`dutydeck doctor` 读到 7 天内、且属于同一个数据库的记录时，在「守护进程」一项后面接一句「X 小时前异常退出（…）」：当前实例已就绪且是之后启动的，写「已自动恢复」，否则提示去看 journalctl。这一项的级别不变，没有记录时输出和以前一样。

### doctor 暴露组合检查<a id="doctor-exposure"></a>

`lark.exposure` 在同一项里组合监听地址、显式 `local-only`、认证模式、socket 激活、机器人 `permissionMode` / `fullTrustConfirmed`、高危用户范围和 `riskControlMode`。监听与认证优先取运行中守护进程的记录；认证模式按实际语义显示为 `local`、`token` 或 `open`，不是只显示一个布尔值。`local-only` 保留本次 doctor 能看到的显式配置事实，不从解析后的 `127.0.0.1` 反推；另一个 shell 看不到 daemon 的启动参数时显示「未知」，不会误写成「关闭」。socket 激活只认当前进程的 `LISTEN_PID` / `LISTEN_FDS` 或 daemon 记录中的 systemd unit；即使 service 已停止，也会通过 `TriggeredBy` 找到关联 `.socket`，并核对 `ActiveState=active` 与 `SubState=listening`，查询失败或状态不完整时按未知处理。这些事实不能证明继承 fd 的实际地址时，该项降级为「实际监听地址未知」，不会拿 `.env` 的 host 猜成回环或通配地址。

机器人部分只把已开启监听、默认 Agent 已配置且执行模式已确认的条目算作可运行权限；旧记录仅写 `fullTrustConfirmed=true` 时仍按完全信任处理。高危名单先按运行时同一只读归一化路径清理无效用户和空白邮箱，再显示「全部 / 指定」及 ID、邮箱数量，不输出 openId、姓名、邮箱、App Secret 或访问令牌。单条机器人配置无效时只跳过该条并标明数量，其余有效机器人仍参与判定，危险 fail/warn 不会因此降级。`off` 不执行高危名单，即使填了名单也按广范围处理；`guidance` 只提醒，`enforced` 才是强制拦截。只有「非回环 `open` + 可运行的完全信任机器人 + 广范围高危用户 + 弱风控」同时成立时，本项才升级：`off` 为 fail，`guidance` 为 warn。强制风控、较窄的 guidance 名单、token/local，或机器人不是完全信任时，本项不新增告警；既有 `access.posture` 等检查不变。数据库不可读或整份机器人配置不可解析时降级为 skip，不重复报错。

命中危险组合时会给出 remedy 和可复制命令，例如 `dutydeck settings bot set <appId> permissionMode=ask fullTrustConfirmed=false`，或改用 `dutydeck setup --local-only`；保留完全信任时，先运行 `dutydeck settings bot install-hook <appId>`，再设置 `riskControlMode=enforced` 并配置 `highRiskAllowedUsers` / `highRiskAllowedEmails`。doctor 只报告，不自动修改 `.env`、unit 或机器人配置。结论只覆盖它能观测的监听地址，不假定反向代理、防火墙或端口转发后的其他访问路径已经安全或已经验证。

`restart` 先暂停领取新任务。已提交成功、恢复日志与原轮身份可验证的 `full-trust` tmux 任务继续在原 CLI 进程里运行，新服务接回同一轮，不重发输入；其余任务继续等待结束。ACP、普通 PTY、Herdr、提交中、缺少恢复日志或身份，以及待审批或高危权限门禁未授权的任务都不会跳过等待。systemd 只在当前 `KillMode=process` 时保留任务；其他值或读不到时全量等待。旧服务不支持恢复计数、排空失败或租约续期失败时也全量等待。`--drain-timeout` 控制等待上限，`--force` 保留原来的强制重启行为，当前 Agent 自己的会话仍自动排除。`deploy` 使用同一保留策略，ACP 等不可保留的任务仍等待结束。

Codex 的 `codex` 入口默认使用终端模式，`codex-cli` 入口继续兼容。已有 ACP 会话继续通过 ACP 续跑，新会话使用当前默认协议；机器人权限不会自动提升。Codex 等不支持飞书逐项审批的终端 Agent，在 `ask` / `approve-reads` 下新开飞书会话会被拒绝；需要逐项审批时，选择内置「Codex (ACP)」（`codex-acp`），或选择 Claude Code / Seed / Relay 等支持审批的终端 Agent。只有原本已获 `full-trust` 权限、且恢复证据完整的 tmux 任务能跨服务重启继续运行；首次提交尚无日志位置的任务仍会等待结束。接回后跑完的任务和普通任务一样，触发一次插件 `task.completed` hook、触发器结果回投和触发器运行状态更新；接回后被停止或结果仍未知的不触发。主轮结束后仍有原生后台任务时，安全重启和部署的排空也会等待它们结束；直接终止进程或 `--force` 不提供此保证。

**停服**：收到停止信号后依次关闭各模块，正常停完写一条「停服各阶段耗时」日志（`shutdownMs`，毫秒，如 `runtime`、`http`、`database`）。超过 12 秒仍没停完就强制退出（退出码 1），日志写明还没结束的阶段（含已运行时长）、没开始的阶段和已完成阶段的耗时；12 秒低于 unit 的 `TimeoutStopSec=15`，进程会在被 systemd 强杀之前自己带着这些信息退出。

**服务被强制结束**（如 `kill -9`、进程崩溃）：空闲会话的 tmux 终端会留着。重启后 Dutydeck 核对它还是原来的终端、没有在忙、输入框是空的，就接回来继续用，下一条消息直接执行；终端已经不在时会新开一个。目前只有 Claude 系 CLI 能从画面确认输入框是空的；其他 CLI 的终端、正忙的终端和输入框里有没发出的文字的终端都不会接回，后面的消息保持排队。被结束时有一轮结果未知的会话不会自动继续，仍要先确认那一轮的结果。

**并发启动**：服务进程在写状态文件之前先取得守护目录（`.dutydeck/daemon`）的排他锁并持有到退出。同一目录同时执行两次 `start` 时只有一个起来，另一个报已在运行；锁随进程退出（包括被强杀）释放，不需要手动清理。状态文件先写临时文件再改名，`status` 等命令不会读到写了一半的内容。

**守护日志轮转**：`.dutydeck/daemon/dutydeck.log` 超过 10MB 时，在新进程打开它之前轮转成 `.1`（最多保留 `.1`–`.3`）：detached 启动前，以及 `start` / `restart` / `restart --unit` / `deploy` 调用 `systemctl start` 或 `restart` 之前。旧进程停服期间的最后几行写进 `.1`。systemd 因崩溃自动重拉时不轮转，下一次 restart 或 deploy 时补上。

`GET /api/system/activity` 的 `runningTasks` 包含正在执行主轮的会话，以及主轮已结束但仍有原生后台任务的会话；同一会话只计一次。显式加 `?restart=true` 才检查恢复证据并返回 `restartBlockers` 和 `recoverableTasks`；未进入排空时不减去可恢复任务，`excludeSessionId` 同时适用于这三个计数。

### 只读日志（`logs`）<a id="logs"></a>

```bash
dutydeck logs
dutydeck logs -n 200
dutydeck logs --unit dutydeck.service -n 100
```

不带 `--unit` 时，命令读取当前 daemon 的 `.dutydeck/daemon/dutydeck.log`，最多读取文件末尾 256KiB，默认输出最后 50 行；`-n` 可指定 1–10000 行。带 `--unit` 时改为通过无 shell 的流式 `journalctl --user` 子进程读取这个 systemd 用户实例，stdout 同样只滚动保留末尾 256KiB。该模式先取原始最近 N 行，再过滤疑似秘密，所以可能少于 N 行。两种来源都只输出一次快照，不提供 follow。

如果默认日志文件尚不存在（ENOENT），命令会保留其完整路径并提示下一步：前台根命令启动的服务看启动终端，systemd 托管服务用 `journalctl --user -u <unit>` 查看对应 unit 的日志；也可以直接用 `dutydeck logs --unit <unit>`。其他读取错误不因这条提示改变。

普通行和错误行按原顺序保留，多行堆栈不会被压成一行。为避免把凭据带进终端记录，含 token、secret、password、credential、API key、Authorization、Bearer 等疑似秘密的整行不会输出；这不改变原始日志文件或 journal。unit 不存在或尚无日志、无法执行 `journalctl` 或行数无效时命令明确报错并返回非零退出码，不输出环境配置。

### 同机静态 peer 实例<a id="static-peers"></a>

主服务可以把同机其他 Dutydeck 实例登记为静态 peer。每个 peer 先用自己的数据库与端口以 `--local-only` 启动，再把它的地址写进**主服务**的 `.env`：

```bash
# 终端 1：peer A 一直保持前台运行；结束时在这个终端按 Ctrl-C
dutydeck --local-only --port 4311 --database /path/to/peer-a/dutydeck.db --no-lark-listen
# 终端 2：另开一个终端启动 peer B；结束时同样按 Ctrl-C
dutydeck --local-only --port 4312 --database /path/to/peer-b/dutydeck.db --no-lark-listen

# 主服务 .env：单行 JSON；id 用小写字母、数字和连字符
DUTYDECK_INSTANCES_JSON='[{"id":"peer-a","name":"Peer A","url":"http://127.0.0.1:4311"},{"id":"peer-b","name":"Peer B","url":"http://127.0.0.1:4312"}]'
```

地址必须使用 `http:` URL；peer 必须是本机 `--local-only` HTTP 服务，因为主服务转发时会去掉自己的 Cookie、Authorization、Origin 等请求头，不能把这套转发当成远程认证代理。主服务通过 `/api/instances/<id>/...` 转发到对应 peer 的 `/api/...`。`/api/instances` 只能核对已加载条目的 `id` / `name`，不返回 URL，不能用它证明新地址已生效；地址需核对主服务配置并通过已知代理请求验证。

这份列表只在主服务组装时读取一次。新增、删除 peer 或修改地址后，要重启主服务才会生效；peer 自己的地址变化也要同步改这里。peer 数据库路径不在这份 JSON 中，数据库变化不要求修改主服务实例列表。它是静态配置，不做动态发现，也不会因健康检查失败自动摘除实例；peer 暂时不可用时请求会报错，但配置仍保留。

### 接入其他机器（`node`）<a id="nodes"></a>

在几台机器上各自运行 Dutydeck 时，可以把它们接到一个主服务，在主服务的 Web 或命令行里统一查看，并选机器派活。由被接入的机器主动连到主服务，它不用开放任何端口。同一台机器上的多个实例仍用上面的静态 peer。

主服务要有其他机器能访问的 https 地址，例如放在反向代理后面；反向代理要允许 WebSocket。被接入的机器上要运行着 Dutydeck。

```bash
# 主服务上：签发一次性口令（10 分钟内有效，只能用一次）
dutydeck node invite --name laptop

# 要接入的机器上：按提示粘贴口令；--allow-dir 可以写多次
dutydeck node join https://dutydeck.example.com --allow-dir ~/code --allow tasks
# 脚本里从标准输入读口令，不要写进命令行参数
dutydeck node join https://dutydeck.example.com --allow-dir ~/code --code-fd 0 < code.txt

dutydeck node status                      # 这台机器有没有连上
dutydeck node permissions                 # 查看开放范围
dutydeck node permissions --allow ""      # 改成只读；--allow-dir 会整体替换目录列表
dutydeck node leave                       # 断开并删除本机凭据
```

**接入等于交出什么**。开放范围只由被接入的机器决定，保存在它本机，主服务改不了：

| 设置 | 主服务能做什么 |
|---|---|
| 只写 `--allow-dir`（默认） | 只读：查看这些目录里的会话，包括对话、工具输出、代码改动、用量和已保存的产物，以及这台机器的主机名、版本、Agent 列表和这些目录下的子目录名 |
| `--allow tasks` | 新建任务、继续和停止会话、回答 Agent 的提问。**Agent 会以你的系统用户身份在那台机器上执行命令** |
| `--allow tasks,approvals` | 另外可以批准权限请求、新建和继续完全信任的会话、清理工作目录。只开 `tasks` 时，权限请求要回到那台机器上处理 |
| `--allow terminal` | 打开会话终端、运行验证命令。终端可以直接输入，等于给出一个命令行 |

- 目录列表限制任务从哪里开始、哪些会话能被看到，**不是沙箱**：在允许目录里运行的 Agent 仍能读写你这个用户能访问的其他文件。开放 `tasks` 之前，请把主服务的管理员当成能在这台机器上执行命令的人。
- 目录按真实路径比较，指向列表之外的符号链接不算在内。列表之外的会话对主服务来说不存在。
- 设置、密钥、机器人、部署、分享链接、用量汇总和定时计划的管理都不对主服务开放，请在那台机器上操作。
- 主服务被攻破时，对方得到的就是上表里你开放的内容；不想承担就保持只读，或者只列出专用目录。

**凭据**。口令只用来换取接入凭据。凭据是这台机器自己生成的私钥，保存在数据库旁边、以数据库文件名开头的 `<数据库文件名>.node-link.json`（例如 `dutydeck.db.node-link.json`，权限 0600），不会发给主服务，也不在数据库备份里。双方每次连接都会互相核对身份。凭据绑定这台机器的数据库，复制到别的机器上不能使用。一台机器上有几个实例时用 `--database` 指明改哪一个；`join`、`permissions`、`leave` 同时写了 `--url` 时，会先核实那个地址上的服务用的就是这个数据库，核实不了就报错，不做任何改动。`--url` 或 `--database` 写成空的（例如脚本变量没有取到值）会直接报错，不会改用默认实例。

**明文连接**。主服务不在本机时地址必须是 `https://`。只有确认网络可信时才加 `--insecure-http`：能看到这段流量的人可以读到任务内容，也可能篡改。

在主服务上管理和派活，结果都是 JSON：

```bash
dutydeck node list                                   # 机器、在线状态、最近在线时间、版本、Agent、开放范围和派活记录
dutydeck node rename node-1a2b3c4d 书房电脑
dutydeck node dispatch node-1a2b3c4d --agent codex --cwd /home/me/code/app --prompt "修复失败的测试"
dutydeck node dispatch node-1a2b3c4d --agent codex --stdin --wait-online < goal.md
dutydeck node cancel <派活编号>                      # 只能取消还没发出的
dutydeck node revoke node-1a2b3c4d                   # 立即断开，凭据失效
```

- **机器离线时**默认不创建任务，并提示离线。加 `--wait-online` 才会排队，等它上线后自动开始；最多等 30 天，每台机器最多排 50 项。任务不会自动改派到别的机器。
- 等待满 30 天仍未发出的任务会在下次更新队列时释放名额，列表从此时起保留任务内容和失败原因 30 天。已发出但没收到回执的任务按原编号核对，过期仍查不到结果时请到原会话核对。
- **断线时**正在执行的任务显示「机器离线，状态未知」，不算失败，也不重新执行。那台机器上的任务照常继续，重新连上后主服务按它的记录更新状态。
- **工作区**默认直接使用所选目录。写了 `--workspace worktree` 就一定在独立工作目录里执行：目录不是 Git 仓库、仓库还没有提交，或所选子目录还没有提交时，任务不执行并说明原因，不会改用原目录。结果里的 `workspaceMode` 是实际用的方式。
- **派活编号**保证同一项任务最多执行一次。命令提示没有收到完整回应时，用提示里的 `--key` 重试，不会重复执行。完整的派活记录在任务结束后保留 30 天，之后只留编号、内容摘要和去向；再用旧编号提交，返回的仍是原来那项任务的结果。同一编号换了内容会被拒绝。
- **移除机器**不会停止它上面正在执行的任务，也不删除它的记录；已经发出、还没有结果的任务在主服务上显示「结果未知」。从那台机器上查不到这项任务时（例如会话已清理，或历史太长读不下来）也这样显示。
- **在飞书里派活**：机器人管理员可以在话题里用 `/node` 选机器派活、审批、停止和继续，见[飞书指南](lark.md#node-tasks)。被接入的机器不用升级。

## 2. 版本发布与部署 (`deploy`)

```bash
# 把构建好的检出目录发布为不可变版本：排空 → 切换 releases/current → 重启 → 健康检查；失败时按条件回滚
dutydeck deploy --source /path/to/checkout

# 先看会删什么、能释放多少空间，再清理旧版本和旧部署记录
dutydeck deploy prune --releases /path/to/releases --dry-run
dutydeck deploy prune --releases /path/to/releases
```

- **停机窗口**：新进程初始化完成即开始监听 HTTP，飞书长连接随后在后台并行建立。`deploy` 和 `restart` 在 `/health` 通过后还要等 `/health/ready` 报告就绪，即启动时的飞书长连接同步已有结果（已连上，或已失败并排了退避重连），才算重启完成、轮到下一个 unit；飞书平台故障导致连不上不会触发回滚。旧版本没有 `/health/ready` 时只看 `/health`。飞书「消息监听已连接」日志带 `connectMs`（毫秒）：`identity` 查询机器人身份并加载 SDK、`recovery` 恢复上个进程留下的入站记录、`reconcile` 卡片对账，以及 `total`。Web 断线后最长每 5 秒重试一次；Agent 调用群协作工具和回传命令（`dutydeck send`、`ask`、`report` 等）遇到连接被拒时最长等待 90 秒（不超过该次请求的期限），连接中途断开等可能已送达的请求不重试。配上下面的 [systemd socket 激活](#socket-activation) 后，重启期间的 HTTP 连接排队等待，不再被拒。开始监听后写一条「启动各阶段耗时」日志（`startupMs`，毫秒）：`boot` 进程与模块加载、`plugins`、`config`、`database` 打开库、`migrate` 迁移、`wiring`、`insight`、`integrations`、`relay`、`agentDefaults`、`agents` 登记 Agent、`sessions` 恢复会话与对账、`routes`、`listen`，以及 `total`。
- **生成 systemd 配置**：`dutydeck deploy --unit <unit> --releases "/path/with spaces/releases" --print-unit` 只输出改用 `releases/current/dist/cli.js` 的 unit，不写文件、不部署；生成的入口会正确引用含空格的路径，并保留 Node 路径与原服务参数。
- **部署窗口**：环境变量 `DUTYDECK_DEPLOY_WINDOW`（如 `10:00-11:00,16:00-17:00`）限制部署时段，窗口外加 `--now` 才部署。
- 发布目录包含已编译的 SQLite 驱动，并省去编译时使用的 `sqlite3.c`。如需重新编译驱动，请在源码检出目录中操作，再部署新的构建产物。
- **Web 静态资源**：构建时为 JS、CSS、HTML 等文本文件生成 `.br` 与 `.gz` 压缩副本；浏览器声明支持时直接返回压缩副本（带 `Content-Encoding` 与 `Vary: Accept-Encoding`），否则、或请求带 `Range` 时返回原文件。HEAD 请求检查文件可读性与大小，返回与 GET 相同的响应头，不读取文件正文。
- **失败与中断**：部署失败、中途出错或被 Ctrl-C / kill / ssh 断开打断时，都会写 `status: failed` 的部署记录（被信号打断的另记 `aborted_by`），先等已发出的排空续期请求结束，再让旧服务退出排空、恢复执行新任务，不再等租约到期，避免迟到的续期再次暂停服务；被打断后不再切换版本、重启或回滚。
- **并发部署与清理**：共用同一个实际发布根目录的操作互斥，包括不同 unit 的部署、`--no-restart` 和手动 `deploy prune`（含 `--dry-run`）。已有操作进行时，后来的命令会明确报忙并拒绝执行，待前一操作结束后重试；不同发布根目录可独立操作。
- **备份期间保持暂停接单**：排空后先备份数据库再切换版本，备份期间每 5 秒续一次排空。续期失败，或备份结束时又有任务在执行，部署不切换版本、不重启，旧服务继续运行，记为失败并写明原因；等任务结束后重新部署，确认可以中断任务时加 `--force`。
- **回滚**：健康检查不过时先停服务。多个 unit 共用同一个 `current` 时，以目标 unit 实际运行的版本为回滚目标；无法核实运行版本时拒绝切换。目标已停服时，历史上部署成功的版本只有在数据库 schema 与当前匹配才作为回滚候选。备份指纹核验通过后，schema 未变可自动切回。若新增迁移声明兼容，最低读版本在部署前 schema 和上一版构建的支持范围内，且当前库与上一版发布包在该范围内的迁移同号同名，可用当前数据库重启上一版。详见[升级说明](upgrading.md)。
- **缺地址或数据库时拒绝**：目标 unit 没记录可用的健康检查地址或数据库路径（例如被 `dutydeck stop` 停过）时，deploy 直接拒绝，不切换版本也不重启。先启动该 unit 让它记下地址，或用 `--runtime` 指向写有 `address`、`databasePath` 的 `deployment.json`。
- **自动清理**：每次部署成功后保留最新 5 个发布目录；部署记录按 unit 分别保留最新 5 个，每个 unit 只有最新 2 份记录留着数据库备份（含本次），同一发布根下依次部署多个 unit 时互不挤占。更早的记录只删备份文件、保留 `manifest.json`；`manifest.json` 里没记 unit 的旧记录不按份数删备份。deploy 建的记录超过 24 小时仍没有 `manifest.json`（部署进程被强制杀掉留下的），不占保留个数，直接删除。`current`、它的上一版和仍被运行中进程引用的版本永远保留；自动清理和手动 `deploy prune` 都会额外保留各 unit 最近一次成功部署的版本。清理失败只告警，不影响部署结果。
- **历史数据保留**：服务每小时分批清理一次数据库里的历史数据，只动已结束的任务，未结束、结果未知和旧版待退役会话的数据不动：终端模式超过 30 天的轮次只留最后一屏的内容；旧版本存的会话状态快照和工具调用镜像超过 30 天删除；群策略、群绑定、群信息和角色的修订记录每项只留最近 20 条。事件记录本身不删，Web 历史仍然完整连续。已有旧库的终端输出存在缺口时，网页仍可展开历史轮次、原始日志和执行追踪，显示剩余记录；读取未到达请求终点或分页异常仍会报错，可重试。清理不做 VACUUM，数据库文件不会变小，腾出的空间留给后续写入复用；要缩小文件，按下面的[停机 VACUUM](#vacuum)步骤操作。`dutydeck doctor` 在空闲页占库文件三成以上且不少于 64MB 时提示一次，不会自动执行。
- **手动清理** `deploy prune`：选项 `--releases/--runtime/--unit`、`--keep N`（默认 5）、`--dry-run`、`--include-unmarked`、`--json`。手工部署留下的记录（没有 `created_by: dutydeck deploy` 标记）默认不动，只有加 `--include-unmarked` 才会清，并且仍被进程引用或 1 小时内改过的会跳过。最近 1 小时内改过的 `.partial` 目录同样跳过（可能是正在进行的部署）。
- **单 Bot 独立进程**：`dutydeck start --foreground --database /path/to/bot.db --bot-app-id cli_xxx`。
- **拆分机器人数据**：`scripts/split-bot-runtimes.mts` 会把空闲终端状态、排队受阻和结果未知提醒、计划逾期提醒随所属会话迁入对应机器人的库；会话名称按完整会话 ID 分配。以前任务的结论只进所属机器人的库，拆分后照常能查到。模型设置引用本地密钥文件时，预检会列出配置键并阻止拆分。未知或无法确认归属的记录仍会阻止拆分。在已运行 `pnpm build:packages` 的检出目录中，用 `node scripts/split-bot-runtimes.mts --help` 查看参数。
- **systemd 服务与数据库解析**：对直接以 `node cli.js` 启动的 unit，管理命令（`restart`、`status`、`deploy` 等）按 ExecStart 显式参数 > unit 环境变量 > `WorkingDirectory/.env` 解析目标数据库和监听地址；相对工作目录以 `WorkingDirectory` 为基准。unit 环境变量包括 `Environment=` 和 `EnvironmentFile=`，后者按 systemd 的引号与注释规则解析，并按顺序覆盖前者。缺少 `.env` 可继续，不可读或关键配置无效时拒绝操作；`EnvironmentFile=` 只有带 `-` 前缀且文件不存在时跳过，其他读不到的文件、相对路径或通配路径，以及无法解析的 `Environment=` 项，都会拒绝操作；数据库未配置时回落到 `<cwd>/.dutydeck/dutydeck.db`。部署备份和 schema 回滚检查使用同一实际数据库。`start --foreground` 仍读取守护状态，`deploy --runtime` 显式元数据继续优先。
- 同时指定 `--runtime` 和 `--unit` 时，运行记录里的服务名、实际工作目录或未被 `--port` 覆盖的端口与目标服务冲突，部署会在排空前停止。通过软链接清理发布目录时，也会保留实际目录下各服务仍引用的版本。

### systemd socket 激活（重启不拒绝连接）<a id="socket-activation"></a>

服务重启时，旧进程关闭端口到新进程开始监听之间有一段空档，这段时间的 Web 请求和 Agent 回传会被拒绝。给 unit 配一个同名的 `.socket` 后，端口由 systemd 持有，重启期间的连接在内核里排队，等新进程接手。服务启动时识别 systemd 传入的监听 socket（`LISTEN_FDS`）并直接使用；没有传入时照旧自己绑定端口。

```ini
# ~/.config/systemd/user/<unit>.socket：地址与端口必须和服务的 --host/--port 一致，只写一行 ListenStream=
[Socket]
ListenStream=127.0.0.1:4310
FreeBind=true

[Install]
WantedBy=sockets.target
```

```ini
# ~/.config/systemd/user/<unit>.service.d/socket-activation.conf
[Unit]
Requires=<unit>.socket
After=<unit>.socket
```

写好后执行 `systemctl --user daemon-reload && systemctl --user enable <unit>.socket`，再用 `dutydeck restart --unit <unit>` 切换：systemd 停掉旧进程、拉起 `.socket`，再把它交给新进程。切换前先部署包含本功能的版本，旧版本会忽略传入的 socket、自己再绑同一端口而启动失败。启用后：

- `restart`、`deploy` 只重启服务，不动 `.socket`；`dutydeck stop` 和部署回滚时的停服会连同 `.socket` 一起停，否则下一个连接会把服务重新拉起；`dutydeck start` 连同 `.socket` 一起启动。
- systemd 传入多个 socket，或实际地址、端口与配置的 `--host` / `--port` 不一致时，服务拒绝启动（`0.0.0.0` 与双栈 `::` 通配地址视为等价）。仅本机访问的配置即使在校验后退出前，也会按真实连接地址拒绝非回环请求，不能靠伪装 Host 绕过。
- 传入的 socket 只由服务进程持有，不会被 tmux、Agent 等子进程继承。
- 回退：`systemctl --user disable --now <unit>.socket`，删掉 `.socket` 文件和上面的 drop-in，`daemon-reload` 后 `systemctl --user start <unit>`，服务恢复自己绑端口。

要让已验证可恢复的 tmux 任务跨重启保留，unit 还需要 `KillMode=process`（`dutydeck autostart` 生成的 unit 已包含）；其他取值会在停服时把 unit cgroup 里的 tmux 和 Agent 一起杀掉，重启只能等所有任务结束。

### 停机 VACUUM <a id="vacuum"></a>

VACUUM 会重写整个库文件，期间独占数据库，必须先停服。在部署窗口里按下面的顺序做，命令都在 daemon 根目录（unit 的 `WorkingDirectory`）里执行：

1. 确认网页上没有正在执行的任务。`dutydeck stop` 不等任务结束。
2. `dutydeck stop`，再用 `dutydeck status` 确认已停止。受 systemd 托管时它会调用 `systemctl --user stop`，unit 不会被重拉。
3. 备份：`dutydeck backup create --database <库文件> --data-dir <库所在目录> --output <数据目录之外的新目录>`。
4. 确认磁盘剩余空间不小于库文件大小，VACUUM 需要临时写一份完整副本。
5. 执行 VACUUM。本机没有 `sqlite3` 时用发布目录自带的驱动：

   ```bash
   node -e "const D=require(process.argv[1]); const db=new D(process.argv[2]); db.pragma('wal_checkpoint(TRUNCATE)'); db.exec('VACUUM'); db.close()" \
     "$PWD/.dutydeck/releases/current/node_modules/better-sqlite3" "$PWD/.dutydeck/dutydeck.db"
   ```

   有 `sqlite3` 时等价于 `sqlite3 .dutydeck/dutydeck.db 'PRAGMA wal_checkpoint(TRUNCATE); VACUUM;'`。
6. `dutydeck start` 启动，`dutydeck doctor` 里的空闲页提示消失。出问题时停服，用第 3 步的备份按「离线备份与隔离恢复」恢复到新目录核对。

### 离线备份与隔离恢复

`--database` 放在 `backup` 前或 `backup create` 后都使用指定路径，备份不会迁移旧版状态目录。

```bash
dutydeck backup create --database /path/to/runtime/dutydeck.db --data-dir /path/to/runtime --output /path/to/backups/snapshot-1
dutydeck backup inspect --archive /path/to/backups/snapshot-1
dutydeck backup restore --archive /path/to/backups/snapshot-1 --target /path/to/restored-runtime
```

三条命令均输出 JSON，必须显式提供路径，不从 `.env` 或 daemon 记录猜测源实例。源数据库须直接位于数据目录中且已升级到当前 schema；有活跃使用者时拒绝备份。输出和恢复目标目录必须不存在、父目录必须存在；备份放在源数据目录之外，恢复不覆盖已有目录。

启动报 `DATABASE_SCHEMA_TOO_NEW` 时，错误会给出数据库版本和程序支持版本，并打印带实际路径的只读检查命令：

```bash
dutydeck database execution-status --database /path/to/runtime/dutydeck.db
```

该命令只读，不迁移、不降级，也不要求先能正常打开服务；`--database` 必须显式提供。应换用支持该 schema 的 Dutydeck，或在停止所有写入方后，用确认过时间的备份恢复到另一个新目录核对：`dutydeck backup restore --archive <备份目录> --target <新的恢复目录>`。**使用备份会丢备份后的全部写入；切回旧代码不是数据库回滚。**

备份包含 SQLite 主数据、插件非秘密配置 / 绑定 / 锁文件、引用的不可变插件包，以及冻结数据库引用的产物快照。持有数据库和插件写锁期间复制，并检查组件哈希、快照大小、schema、SQLite 完整性和外键；缺少引用的产物快照或内容不一致会失败。清单列出缺失及排除项。备份目录为 0700、文件为 0600；完整数据库可能含仍可用于源实例的认证令牌、分享签名密钥及敏感正文；归档没有额外加密，不是无密钥备份。

只排除外部凭据文件（如 `.env`、secret-provider 文件及私钥文件），数据库内的凭据完整保留。原生 CLI 会话、外部工作目录 / worktree、外部服务和插件运行数据等不默认打包；缺失、旧式可变或包含符号链接的不可变插件整包不复制，列为缺失依赖。预检与恢复均报告 `status: quarantined`，不代表完整可运行的实例。恢复副本保留任务的未知结果与提交事实，禁止启动服务和附加运行时，不自动重放任务；本命令不补凭据或解除隔离，后续启用须单独核对依赖并授权。

## 3. 开机自启 (`autostart`)

```bash
dutydeck autostart enable   # 注册开机自启（Linux systemd --user / macOS launchd）
dutydeck autostart status   # 查看自启状态
dutydeck autostart disable  # 关闭自启
```

- Linux unit 与 macOS LaunchAgent 都前台运行 `dutydeck start --foreground`，工作目录是 daemon 根目录，输出追加到 `.dutydeck/daemon/dutydeck.log`。服务崩溃或非零退出后，systemd 按 `Restart=always` 重拉；launchd 按 `KeepAlive.SuccessfulExit=false` 重拉，间隔至少 30 秒，`dutydeck stop` 的正常退出不重拉，已有实例在跑时也不会反复重拉。macOS 上以前注册过的 LaunchAgent 是后台模式，崩溃后没人拉起，`autostart status` 会报漂移，重跑 `dutydeck autostart enable` 后重新登录生效。受 launchd 托管时，`dutydeck restart` 照常排空、等任务结束，再执行 `launchctl kickstart -k gui/<uid>/com.dutydeck.server`：launchd 先停旧进程再按 plist 拉起新的，新进程仍受它看护；命令行上的服务参数传不过去，要写进根目录 `.env`。job 没加载（比如自启已关闭）时照旧由 CLI 起后台进程。
- 守护进程还在运行时，`autostart disable` 拒绝执行（macOS 移除 job 会连带停掉它），先 `dutydeck stop`。
- PATH 是合并而不是覆盖：重跑 `enable` 时，写进 unit / plist 的 PATH 是当前 shell 的 PATH（保持原顺序）加上原 PATH 里多出来、且目录仍存在的项；重复项只保留第一次出现的位置，含 `/tmp/arg0/` 的 Agent 会话临时目录两边都丢掉，node 所在目录不在其中时追加到末尾。首次 `enable` 同样会去重、去掉 `/tmp/arg0/` 项、补上 node 目录，其余保持当前 shell 的顺序。漂移判断不比较 PATH：当前 shell 的 PATH 里有 unit / plist 没有的目录时，`autostart status` 和 `doctor` 只提示一行，重跑 enable 会把它们并进去。
- 合并只增不减，用更窄的 PATH 重跑 `enable` 不会让它变窄。要收窄，直接编辑 unit 里的 `Environment=PATH=`（Linux，改完运行 `systemctl --user daemon-reload` 再 `dutydeck restart`）或 plist 里的 `PATH`（macOS，重新登录后生效）；也可以先 `dutydeck stop`、`dutydeck autostart disable`（Linux 上会删除 unit 文件），再在想要的 shell 里运行 `dutydeck autostart enable`。之后在更宽的 shell 里重跑 `enable`，多出来的目录会再并进去。
- 通过 `<releases>/current` 软链运行时，`enable` 和 `status` 都按 `current` 路径比较和写入，不会把 unit 钉在当时的具体版本上；`current` 已指向别的版本、unit 却还写着旧版本路径时，照常报漂移。

## 4. 命令行管理配置 (`dutydeck settings`)

Web 控制台里的机器人设置、群聊策略和用量上限，都可以用命令行改，方便脚本化和让 Agent 自己管理配置：

用 `dutydeck --database <数据库路径> secret migrate-lark --dry-run` 列出待迁移机器人的 appId。迁移前先停用此数据库的服务，或先部署支持读取飞书密钥引用的新版。去掉 `--dry-run` 后，命令逐个把 App Secret 写入数据库旁的 `secrets/` 目录，读回一致才从 `lark.bots` 移除明文。中断后可重跑，已完成的机器人会跳过。新建或重新保存某个机器人时，该机器人的 App Secret 仍写入 JSON，可再次执行迁移。

已迁移的密钥文件读不到时，用 `dutydeck setup` 为原 appId 补回 App Secret。机器人原有的白名单、提示词、风控和监听设置都会保留。

绑定国际 Lark 应用时，用 `dutydeck settings bot add <app-id> brand=lark --app-secret-fd 0`。未通过 `LARK_OPEN_API_BASE_URL` 覆盖服务地址时，`brand=lark` 向国际 Lark 域校验凭据，省略品牌默认走飞书。`brand`、App Secret 和成员名单走同一校验步骤，与默认 Agent、权限或监听等设置分开提交。开启了飞书任务派发通道（`LARK_TASK_AGENT_ENABLED`）时，每轮拉取任务前，以及任务交给消息处理时，都会检查机器人当前保存的发起人名单（`allowedUsers` / `allowedEmails`）和监听开关。两项名单都清空或关闭监听后不再接单；交接时发现通道已关闭的在途任务退回待派，重新开放后可继续处理且不会重复派发。已经通过交接检查的任务不撤回；补上名单后不用重启即可接单。普通私聊里名单为空仍表示对所有人开放。

`ou_` 身份按应用隔离。更换应用时，管理员和高危审批人名单即使省略也会用目标应用校验；确定无效会拒绝保存，原配置和修订号不变。允许机器人名单须在目标应用重新按姓名解析，或显式清空。Web 和 CLI 的所有保存步骤遵守相同身份边界；临时网络或联系人权限不足仍按“无法判定”处理，不当作确定无效。

| 控制台模块 | CLI 命令 |
|---|---|
| 机器人设置 | `dutydeck settings bot list / show / set / add / remove / install-hook`；[机器人管理员](lark.md#bot-admins) `bot admin list / add / remove` |
| 群聊协作策略 | `dutydeck settings group list / show / set / members / sync`；群名规则 `group rules / rule-preview / rule-confirm` |
| 待办巡检 | `dutydeck settings followup show / set / preview <群 ID>` |
| 只读查询[团队记忆](lark.md#team-memory) | `dutydeck team-memory search <query> --app <app-id> [--limit <n>]` |
| [团队记忆](lark.md#team-memory)条目 | `dutydeck team-memory status / list / show / confirm / reject / drop / end / delete / organize / backfill --app <App ID>` |
| 实验草稿 Bot 与 SecretRef 引用 | `dutydeck settings channel-bot list / show / set` |
| 实验草稿群绑定策略 | `dutydeck settings group-binding list / show / add / set` |
| 月度用量上限 | `dutydeck settings usage show / set-cap / remove-cap` |
| 按工作区允许的命令（只能查看与撤销） | `dutydeck settings approval-rules list [--app <机器人>] [--workspace <目录>] / remove <规则 ID>` |
| 权限档案 | `dutydeck settings role-profiles list / set / remove / bind-group / agents` |
| 主终端后端 | `dutydeck settings terminal-backend [tmux\|herdr]` |
| 工作区分组 | `dutydeck workspace-groups` |
| 只读配置来源 | `dutydeck settings explain --session <session-id>` |

**在本机只读查询团队记忆。** 在 Dutydeck 会话外运行的本机程序可以用安装管理员的凭据执行 `dutydeck team-memory search "网关 压测" --app cli_xxx`。关键词共 1 到 200 个字，多个词用空格分隔。`--limit` 取 1 到 20，默认 8，互相冲突的说法算一组。会话内请用 `dutydeck agent team-memory search`。

成功时输出一行 JSON，包含 `ok`、`query`、`items` 和使用提醒 `note`。每条结果只有编号 `number`、类型 `kind`、状态 `status` 和带出处的正文 `text`。查询会排除已关闭的群和外部群的来源，不返回原话、`chat_id` 或 `open_id`。没有命中时 `items` 为空数组，机器人未开启团队记忆时命令报错并以非零状态退出。Dutydeck 不知道程序会把结果发到哪里，调用方必须保证结果只在内部使用。

```bash
dutydeck settings bot show cli_xxx                           # 查看机器人全部配置
dutydeck settings bot set cli_xxx adhdMode=true              # 开启 ADHD 友好模式
dutydeck settings bot set cli_xxx notifyQuietHours=22:00-08:00
dutydeck settings bot set cli_xxx groupReplyMode=auto        # 清除群回复模式覆盖，恢复默认自动路由
dutydeck settings bot install-hook cli_xxx --prepare fallbackAgentId=codex-acp workspace=/path/to/workspace  # 按未保存配置准备 Hook
dutydeck settings group set oc_xxx participation=selective   # 设置群聊按需参与
dutydeck settings usage set-cap 50 --app cli_xxx             # 设置月度用量上限（美元）
dutydeck settings usage set-cap --app cli_xxx --user ou_xxx --tasks 100 --tokens 5000000  # 限制某个人的次数和 token
dutydeck settings approval-rules list --workspace .          # 查看本目录的工作区审批规则（按真实路径比较）
dutydeck settings approval-rules remove war_xxx              # 撤销一条规则，下一条同类命令恢复弹卡
dutydeck settings role-profiles set reviewer name=评审 tools=read,execute 'commands=git log,git diff'  # 新建或修改权限档案，没写的保持不变
dutydeck settings role-profiles bind-group oc_xxx reviewer --app cli_xxx   # 在一个群里再收紧；档案编号写 none 解除
dutydeck settings role-profiles agents --workspace .         # 查看各 Agent 能在执行前拦下什么
dutydeck settings group preview oc_xxx alarm --params '{"levels":["P0"]}' --limit 100
dutydeck settings group set oc_xxx 'scenarios={"alarm":{"enabled":true,"params":{"levels":["P0","P1"]}}}'  # 改告警初筛的级别
dutydeck settings bot set cli_xxx externalGroupAccess=allow   # 允许在所有外部群响应（默认 deny）
dutydeck settings group set oc_xxx externalAccess=allow       # 只放开这一个外部群；inherit 恢复机器人设置
dutydeck settings group set oc_xxx colleagueInput=adopt       # 本群里同事的话由任务发起人采纳后才进入任务；inherit 恢复规则或机器人设置
dutydeck settings group set oc_xxx shareConclusions=allow     # 向其他群只共享结论；messages 再加上近期消息，deny 不共享，inherit 跟随群名规则
dutydeck settings group set oc_xxx teamMemory=off            # 这个群不参与团队记忆；on 单独打开，inherit 跟随群名规则和机器人
dutydeck settings group rule-preview cli_xxx '值班-*'          # 看一个群名匹配现在会命中哪些群
dutydeck settings bot set cli_xxx 'groupRules=[{"id":"duty","name":"值班群","match":"值班-*","participation":"selective","instructions":"先给结论"}]'
dutydeck settings group rules cli_xxx                         # 规则、负责人确认进度、每条规则正在管哪些群
dutydeck settings followup show oc_xxx                        # 待办巡检的设置、状态、最近一次结果和可选来源
dutydeck settings followup set oc_xxx responsible=ou_xxx weekday=1 time=10:00 staleDays=14  # 新建或修改；新建后先私信负责人预览
dutydeck settings followup preview oc_xxx                     # 重新发一次预览；已经开始的会拒绝
```

强制风控下更换工作区、默认 Agent、兜底或分流 Agent 时，先在机器人设置点「配置拦截 Hook」，再保存。Hook 检查和安装使用当前草稿的工作区及所有候选 Agent；安装只写 Hook 文件，不保存其他草稿，也不降低现有强制风控。CLI 的 `install-hook --prepare [key=value...]` 同样只准备文件，支持 `workspace`、`defaultAgentId`、`fallbackAgentId` 和 `defaultAgentWeights`；准备后再用 `bot set` 保存。省略 `--prepare` 且不传草稿参数时，沿用安装并保存高危正则/提醒模式的行为，已开启强制风控的机器人保持强制模式。保存失败会保留草稿，只有版本冲突才提示并发修改。

保存接口对私聊模式、群回复模式、群记忆范围、Claude 自带记忆和应用品牌使用严格枚举校验；非法值返回 `400 INVALID_LARK_CONFIG`，不会清除已保存值。`groupReplyMode=null` 仍用于清除覆盖，CLI 用 `groupReplyMode=auto`。

群里的场景包用 `scenarios={"<包 id>":{"enabled":true|false,"params":{...}}}` 改，`params` 只写要改的键，`{"<包 id>":null}` 删掉这个包的绑定；`group show` 列出本群可用的包、参数和当前绑定。`direct` 模式的包（如告警初筛）要先在群里点确认卡开启过一次，之后才能用命令行或 Web 改。旧的 `alarm=<JSON>`（平铺的告警订阅）作为弃用别名保留一个版本，会转成 `scenarios.alarm`，输出里带弃用提示。

`groupRules` 整份替换，按数组顺序取第一条命中的，`null` 清空。每条的键：`id`（字母、数字、`-`、`_`，保存后不要改）、`name`、`match`、`enabled`、`owner`（`{"openId":"ou_...","name":"..."}`）、`participation`（`mention` / `topic` / `selective` / `eager`）、`instructions`、`maxProactivePerHour`、`maxDecisionsPerHour`、`colleagueInput`（`direct` / `adopt`）、`shareConclusions`（`deny` / `allow` / `messages`，见[查以前的结论](lark.md#past-conclusions)）、`teamMemory`（`on` / `off`，见[团队记忆](lark.md#team-memory)）、`scenarios`（`{"<包 id>":{"enabled":true,"params":{...}}}`）；写名单、权限或其他键会被拒绝。开了场景包必须写 `owner`，保存后机器人私聊对方发确认卡，没收到或过期时用 `group rule-confirm <App ID> <规则 id>` 重发。

单个群用 `group set <群 ID> 'ruleChoices={"<项>":"own|rule|auto"}'` 决定一项用不用规则：`own` 不用规则，`rule` 总是用规则，`auto` 恢复默认（本群设过就用本群的，没设过用规则）。项有 `participation`、`instructions`、`maxProactivePerHour`、`maxDecisionsPerHour`、`colleagueInput`、`shareConclusions`、`teamMemory` 和 `scenario:<包 id>`。`group show` 的 `groupStatus` 写明是不是外部群、命中哪条规则、每一项的值来自本群、规则还是机器人。规则怎么生效见[群名规则与外部群](lark.md#group-rules)。

`group preview <群 ID> <场景包 ID>` 用最近的群消息预演场景。省略 `--params` 时沿用已保存的参数和默认值，传入时只需写要覆盖的键。有多个机器人时用 `--app <App ID>` 指定，`--limit` 默认 50，最多 200。输出包含条数和逐条原因，场景设置及运行额度不变。读不到历史时输出权限提示。

实验页「群配置与权限」里的 Bot 用 `channel-bot` 管理，参数是 `list` 返回的内部 `id`，不是飞书 App ID：

```bash
dutydeck settings channel-bot list
dutydeck settings channel-bot show <id>
dutydeck settings channel-bot set <id> credentialRef=<secret-ref-id> --expected-revision 3
dutydeck settings channel-bot set <id> credentialRef=null
```

可改 `externalAppId`、`displayName`、`brand=feishu|lark`、`credentialRef` 和 `state=staged|disabled`。省略的键保持原值，`credentialRef=null` 清除引用；不传 `--expected-revision` 时使用刚读取的版本，版本冲突会拒绝保存。命令只改草稿元数据，监听仍停用；已接入运行时的机器人继续用 `settings bot` 管理。支持同样的 `--instance`、`--url` 和 `--database` 目标选项，不返回凭据值。

现用机器人首次同步群聊时建立关联。之后用 `settings bot` 保存名称、品牌或默认策略时，群管理会在同一事务更新原记录。关闭群工具发送权限后，已有会话的下一次发送也会被拒绝。

实验页「群配置与权限」中的群绑定策略草稿使用 `group-binding` 管理，沿用与 `channel-bot` 相同的草稿寻址、运行保护与版本并发控制（CAS）：

```bash
dutydeck settings group-binding list [--bot <内部 channel-bot id>]
dutydeck settings group-binding show <binding-id>
dutydeck settings group-binding add <binding-id> --bot <内部 channel-bot id> --chat <外部群 chat-id> [key=value...]
dutydeck settings group-binding set <binding-id> <key=value...> [--expected-revision N]
```

`add` 创建处于暂存状态的离线草稿绑定（初始 `state=staged`，`add` 时不接受 `state` 键），必须指定内部 Channel Bot ID（`--bot`）与外部群 ID（`--chat`），不会覆盖已有绑定。策略覆盖字段对齐 GroupBinding API 与界面，包括 `routingOverride`、`groupToolsOverride`、`rolePolicyOverride`、`reviewReasons`、`oncall` 等覆盖项；`set` 可修改这些字段，并支持设置 `state=staged|disabled|needs_review|archived`（不支持 `active`）。更新时省略的键保持原值；不传 `--expected-revision` 时默认使用刚读取的版本，版本冲突时拒绝保存。这些命令仅操作离线的实验草稿绑定，不代表已激活运行时群策略，也不包含自动迁移应用；运行中的机器人群配置继续使用 `dutydeck settings group` 管理。

示例：
```bash
# 新建离线策略草稿（开启值班）
dutydeck settings group-binding add draft-group --bot draft-bot --chat oc_example oncall=true

# 使用 CAS 乐观锁更新路由覆盖与群工具权限
dutydeck settings group-binding set draft-group 'routingOverride={"groupReplyMode":{"mode":"set","value":"chat-topic"},"mentionPolicy":{"mode":"set","value":"topic"}}' 'groupToolsOverride={"read":"deny","discover":"deny","send":"deny"}' --expected-revision 1
```

机器人自动欢迎默认开启。设置 `welcomeEnabled=false` 可关闭入群和首次私聊欢迎；保存后立即生效，不改变用户消息处理。需要群里只在被 @ 时回复时，同时使用 `mentionPolicy=always` 和 `defaultGroupParticipation=off`。

```bash
dutydeck settings bot set cli_xxx welcomeEnabled=false
```

飞书事件可按应用注册多个 HTTP 处理器，按数组顺序依次调用。当前支持卡片点击 `card.action.trigger` 和消息接收 `im.message.receive_v1`：

```bash
dutydeck settings bot set cli_xxx 'eventHandlers=[{"id":"observer","eventTypes":["card.action.trigger"],"url":"https://receiver.example/events","token":"<观察服务令牌>"},{"id":"buttons","eventTypes":["card.action.trigger"],"owner":"sample-service","legacyActions":["ack"],"url":"http://127.0.0.1:14432/events","token":"<接收服务令牌>"}]'
dutydeck settings bot set cli_xxx 'eventHandlers=[{"id":"messages","eventTypes":["im.message.receive_v1"],"url":"https://receiver.example/messages","token":"<接收服务令牌>"}]'
dutydeck settings bot set cli_xxx eventHandlers=null  # 关闭；[] 也可清空
```

每项包含唯一且稳定的 `id`（1–64 位字母、数字、点、下划线或连字符）、非空 `eventTypes`、`url` 和 `token`。卡片处理器可加 `owner`，匹配 `action.value.owner`；`legacyActions` 只匹配没有 owner 的旧卡片，不能包含 Dutydeck 内置动作。没有这两个筛选字段时，匹配全部非内置卡片。消息处理器收到应用订阅接入的全部消息事件，包括尚未经过聊天白名单或群权限检查的消息；接收服务自行授权业务动作。包含消息事件的处理器不能配置卡片筛选字段；处理两类事件且不筛选时可在同一项列出两个事件类型。

Dutydeck 发出 `POST`，带 `Authorization: Bearer <token>` 和 `Content-Type: application/json`：

```json
{"version":1,"app_id":"<连接配置中的 App ID>","handler_id":"buttons","event_type":"card.action.trigger","event":{"event_id":"<平台事件 ID>","operator":{},"context":{},"action":{}}}
```

`event` 是完整的 SDK 事件，保留 event_id、operator、context、action、token 以及消息内容等原字段；示例仅展示部分字段。卡片回调会先统一平铺或 `{event,header}` 包装、对象或 JSON 字符串的 action value，以及无显式 value 时的 behavior value；表单结果统一放在 `action.value.form_value`。操作者和群/消息身份只取事件字段，不取 value 中的同名内容。顶层 `app_id` 来自可信连接配置，`handler_id` 来自注册项。接收服务返回 HTTP 200 或 202，JSON 必须包含同一 `event_id` 和 `decision`：

```json
{"event_id":"<同一事件 ID>","decision":"continue"}
{"event_id":"<同一事件 ID>","decision":"stop","toast":{"type":"success","content":"已受理。"}}
```

`continue` 才会调用下一个匹配项，全部继续后进入原有内置处理和权限检查；`stop` 立即停止，消息也不会触发欢迎卡。202 只表示传播决定已经确定，不代表业务已完成。`toast` 可选，类型只允许 `success`、`info`、`warning`、`error`，content 必须是非空字符串；只有卡片 stop 的 toast 会回给用户。接收服务执行业务副作用时须在回执前持久受理，并以 `app_id + handler_id + event_id` 去重，重复事件返回原传播决定。

整个外部处理链共用 2 秒预算，包含所有请求和回执正文读取。错误、超时、重定向或无效回执都会停止后续处理；卡片显示失败或结果待确认，消息回调抛出失败交给 SDK。没有后台重试或新增持久队列；平台再次投递时接收服务仍须幂等。内置 `task_id`、`taskId`、`dutydeck_*` 和兼容的 `dockmux_workflow` 卡片完全跳过外部处理器，保留原有去重与鉴权；启用卡片处理器时，owner 与内置标记混合或没有匹配接收项的外部 owner 会被拒绝。只注册消息处理器时卡片维持原处理。

注册数组整体替换，省略 `eventHandlers` 的保存保留原数组；公开 API 和 CLI 不返回 token。编辑、排序时，相同 id 省略 token 会沿用原令牌；新增 id 或修改 URL 时必须显式提供 token。URL 只允许 HTTPS 或本机 HTTP（`127.0.0.1`、`localhost`、`[::1]`），禁止 URL 用户信息、fragment 和重定向。存储的注册项无效时，公开配置显示不含密钥的 `eventHandlersError`，该机器人不能启动监听；原始配置保留，必须明确替换合法数组或提交 null 才能修改该机器人。

旧 `cardActionForwarding` 配置仍由同一事件链内部兼容：请求保持 `{"version":1,"app_id":"<可信 App ID>","event":<完整 SDK 事件>}`，接收端落库后返回 `202 {"status":"accepted","event_id":"<同一事件 ID>"}`，重复返回 `200 {"status":"duplicate","event_id":"<同一事件 ID>"}`，两种回执均停止传播。旧配置与非空 `eventHandlers` 不能同时启用。接收端增加 `decision:"stop"` 后，可用一次保存原子迁移：

```bash
dutydeck settings bot set cli_xxx cardActionForwarding=null 'eventHandlers=[{"id":"buttons","eventTypes":["card.action.trigger"],"owner":"sample-service","legacyActions":["ack"],"url":"http://127.0.0.1:14432/events","token":"<原接收服务令牌>"}]'
```

旧客户端忽略增加的 decision 字段；旧配置损坏时仍显示 `cardActionForwardingError`，需明确修复或清除旧字段。

### 机器人设置键

`dutydeck settings bot set <app-id> key=value ...` 能改的全部键如下，`dutydeck settings bot show` 显示当前值。省略的键保持原值；布尔值写 `true` / `false`，名单可写逗号分隔或 JSON 数组。默认值指已保存的配置里没有这个键时服务端按什么处理。

| 键 | 作用 | 默认值 |
|---|---|---|
| `eventHandlers` | 飞书事件的外部 HTTP 处理器（卡片点击、消息接收），按数组顺序调用，见上文；`null` 或 `[]` 关闭 | 无 |
| `cardLinks` | 进度卡和结果卡底部的附加链接，最多 2 项，详见「给外部程序用的命令」；`cardLinks=` 清空 | `[]` |
| `cardActionForwarding` | 旧版卡片回调转发，仍兼容；不能与非空 `eventHandlers` 同时启用 | 无 |
| `welcomeEnabled` | 入群和首次私聊时发欢迎 | `true` |
| `workspace` | 新会话的默认工作目录，须是绝对路径 | 无 |
| `workspaceAliases` | `/new --cwd <别名>` 的别名表，JSON 对象 `{"别名":"/绝对路径"}` | 无 |
| `webBaseUrl` | 控制台地址，卡片「查看详情」等 Web 入口从它生成 | 新建时沿用已有机器人的地址 |
| `webMobileReachable` | 手机能否打开 `webBaseUrl`；`false` 时不保存地址，卡片不显示「查看详情」 | `true` |
| `displayName` | 自定义展示名，只用于展示 | 无 |
| `brand` | `feishu` / `lark`，决定开放平台域名；与 App Secret、成员名单同一步提交 | `feishu` |
| `defaultAgentId` | 默认 Agent；Agent 设置步骤必填 | 无 |
| `fallbackAgentId` | 兜底 Agent：主 Agent 起不来、限流或额度耗尽且本轮还没有输出时，自动切换一次；须与默认 Agent 不同，留空关闭 | 无 |
| `fallbackModel` | 兜底 Agent 切换时用的模型 | 兜底 Agent 的默认模型 |
| `defaultAgentWeights` | 新会话按权重在多个 Agent 间分流，JSON 数组；`[]` 关闭 | 不分流 |
| `defaultModel` | 默认模型 | Agent 自身的默认模型 |
| `defaultReasoningEffort` | 默认推理强度 | Agent 自身的默认值 |
| `permissionMode` | 飞书任务的确认方式：`ask` 逐项确认、`approve-reads` 只读操作自动放行、`full-trust` 完全信任 | 已存配置缺这个键时按 `approve-reads` 处理（`fullTrustConfirmed=true` 的按 `full-trust`）；Web 新建表单在选 Agent 前预填 `full-trust`；新建时不传则按默认 Agent 决定，能在飞书逐项审批的为 `ask`，否则为 `full-trust` |
| `fullTrustConfirmed` | 确认飞书任务以完全信任无人值守运行；`full-trust` 下改 Agent 或开监听前必须为 `true` | `false` |
| `roleTitle` | 角色名称，用于展示和提示词 | 无 |
| `roleScope` | 负责范围，用于展示和提示词 | 无 |
| `preInjectPrompt` | 机器人级预置指令，随每轮飞书任务交给 Agent | 空 |
| `verificationCommand` | 平台验证命令，在会话工作目录执行；未设置时结果卡不提验证、不给「运行验证」按钮 | 无 |
| `listening` | 是否连接飞书、接收消息 | `false` |
| `mentionPolicy` | 群里的唤醒方式：`always` / `topic` / `never` / `ambient` | 新建机器人为 `topic`；已存配置缺这个键时按 `always` |
| `defaultGroupParticipation` | 群里不 @ 时的默认参与模式：`off` / `observe` / `selective` / `eager` | `off` |
| `externalGroupAccess` | 外部群（有其他租户成员的群）里是否响应：`deny` / `allow`；单个群可另设 | `deny` |
| `groupRules` | 群名规则（JSON 数组），按群名给一批群套用接话方式、群指令、每小时上限、同事的话怎么处理、向其他群共享的内容和场景包 | 空 |
| `colleagueInput` | 任务执行中，发起人和管理员以外的人在同一话题里说的话：`direct` 照常排队或进入任务，`adopt` 先列为建议，[发起人采纳后才进入任务](lark.md#colleague-input)；群名规则和群设置可以覆盖 | `direct` |
| `p2pMode` | 私聊路由：`chat` 整段私聊一个会话，`thread` 每条顶层私聊一个话题 | `chat` |
| `groupReplyMode` | 普通群回复模式：`chat` / `shared` / `new-topic` / `chat-topic`；`auto` 清除覆盖 | 自动路由 |
| `idleCompactEnabled` | 会话空闲后自动压缩上下文 | `true`（Web 新建表单的默认值里没有这一项，由服务端补上） |
| `idleCompactHours` | 空闲多少小时后压缩，至少 1 | `24` |
| `groupToolsEnabled` | 允许 Agent 使用群工具；Leader 模式需要开启 | `false` |
| `groupToolsAllowSend` | 群工具可以发消息；要先开 `groupToolsEnabled` | `false` |
| `memoryEnabled` | 会话记忆；`false` 时不注入记忆，相关命令和工具不可用 | `defaultGroupParticipation` 为 `selective` / `eager` 时开启，否则关闭 |
| `memoryAutoExtract` | 后台自动提取和整理记忆；`false` 时只能用 `/memory consolidate` 手动触发 | `true` |
| `groupMemoryScope` | 群聊记忆范围：`shared` 各群共用一个池，`per-group` 每群一个池；切换不迁移数据。外部群固定用本群的池；暂时确认不了是内部群的只看得到本群记下的 | `shared` |
| `claudeAutoMemory` | 群聊里 Claude 自带的 auto memory：`inherit` 沿用 Claude 自己的设置，`off` 在开着会话记忆的机器人的群聊 Claude 家族会话里关闭（见 [features.md](features.md)） | `inherit` |
| `memoryAgentId` | 跑记忆提取和整理的 Agent | 沿用 `defaultAgentId` |
| `memoryModel` | 跑记忆提取和整理的模型 | 沿用 `defaultModel` |
| `teamMemoryEnabled` | [团队记忆](lark.md#team-memory)：机器人所在的内部群（含以后新建的）里，成员说的话每天被整理成条目，并能在同一机器人其他生效的群里被引用 | `false` |
| `teamMemoryAgentId` | 整理团队记忆的 Agent，必须能关掉全部工具（目前是终端模式的 Claude Code 类） | 沿用 `memoryAgentId`，再回落 `defaultAgentId` |
| `teamMemoryModel` | 整理团队记忆的模型 | 沿用 `memoryModel`，再回落 `defaultModel` |
| `busyTriage` | 忙时先判断：执行中问进度由宿主直接回复，补充当前任务会尝试插话；关闭时照常排队 | `false` |
| `steerOwnMessages` | 执行中自己再发的话直接送进当前任务：任务发起人再发的普通文字不经过模型判断，直接送进当前这一轮；送不进去时照常排队 | `false` |
| `reactionTriggerEmoji` | 飞书触发表情类型，例如 `THUMBSUP`。留空关闭，不可使用机器人回执表情。 | 未设置 |
| `botLoopGuard` | 机器人互聊门禁，防止机器人之间来回对话 | `false` |
| `decisionAgentId` | 群里判断要不要接话的 Agent | 沿用 `memoryAgentId`，再回落 `defaultAgentId` |
| `decisionModel` | 群里判断要不要接话的模型 | 同上，沿用对应模型 |
| `responseAgentId` | 群里直接回复用的 Agent | 沿用 `memoryAgentId`，再回落 `defaultAgentId` |
| `responseModel` | 群里直接回复用的模型 | 同上，沿用对应模型 |
| `replyPolishEnabled` | 最终答复文字优化；开启前需选择 ACP 优化 Agent | `false` |
| `replyPolishAgentId` | 文字优化 Agent；独立于任务 Agent，空串清除 | 未配置 |
| `replyPolishModel` | 文字优化模型；空串或更换优化 Agent 后使用该 Agent 默认模型 | 未配置 |
| `replyPolishTimeoutMs` | 文字优化等待时间（毫秒），正整数；`null` 恢复默认，关闭优化时保留 | `60000` |
| `executionMode` | `single` 或 `layered`（Leader 模式：接待 + Leader + Worker；需开群工具，见[Leader 模式](lark.md#leader-mode)） | `single` |
| `leaderAgentId` | Leader 模式的 Leader Agent | 无 |
| `workerAgentIds` | Leader 模式的 Worker Agent，1 到 8 个 | 无 |
| `leaderSkill` | Leader 指引：技能名、`插件名/技能名`，或 `SKILL.md`（或其所在目录）的绝对路径。以 `/` 或 `~/` 开头按绝对路径读，其余依次按插件引用、相对工作目录的路径、技能名匹配（重名报错）；绝对路径不要求在技能目录里，只带 `SKILL.md`，同目录引用文件由 Leader 按需自己读；技能目录会跳过指向目录外的软链接，放在别处的指引请填绝对路径。`leaderSkill=` 清空，改回内置规则 | 空（内置规则） |
| `structuredAskCards` | 提问用结构化卡片；`false` 时改用文字选项和引用回复 | `true` |
| `groupCardMention` | 群里的卡片 @ 发起人：结果卡卡尾、审批和提问卡卡首 | `true` |
| `pushIntervalMs` | 进度卡刷新间隔，500–20000 毫秒 | `1000` |
| `traceLimit` | 过程卡最多保留的记录条数；`null` 恢复默认 | `50` |
| `hideTraceOnComplete` | 任务完成后收起过程卡的记录；精简过程卡开启时对过程卡不生效 | `true`（Web 新建表单的默认值里没有这一项，由服务端补上） |
| `compactTrace` | 精简过程卡，各阶段只显示一行 | `true` |
| `resultCardImages` | 结果卡上传并显示结论引用的本地图片；只在完全信任的轮次生效，见[附件读取与结果投递](lark.md#result-images) | `true` |
| `showAgentName` | 卡片标题栏显示 Agent 简称 | `false` |
| `completionReactionOnly` | 完成时只对触发消息贴表情，不发结果卡；可被群设置覆盖 | `false` |
| `silentProgress` | 中间进展完全静默，只保留最终结果；可被群设置覆盖 | `false` |
| `adhdMode` | ADHD 友好输出，每轮飞书任务附加对应的输出要求 | `false` |
| `quotaAutoResume` | 任务因额度用完或限流中断时，不等发起人点按钮，直接排期到恢复后在原会话接着做；会自动消耗额度 | `false` |
| `voiceTranscription` | 语音消息用飞书语音识别转成文字后当普通请求处理；需要本机 `ffmpeg` 和 `speech_to_text:speech` 权限，见[语音消息转文字](lark.md#voice) | `false` |
| `urgentEnabled` | 审批或提问卡长时间无人处理时发飞书应用内加急，收件人手机上会出现强提醒 | `false` |
| `urgentThresholdMs` | 卡片发出多久仍无人处理才加急，至少 60000；`null` 恢复默认 | 10 分钟 |
| `urgentMaxPerHourPerChat` | 每个群每小时最多加急几次；`null` 恢复默认 | `3` |
| `notifyMentionAction` | 「需要你操作」一档 @ 发起人；要先开 `groupCardMention` | `true` |
| `notifyMentionDone` | 「完成」一档 @ 发起人；要先开 `groupCardMention` | `true` |
| `notifyQuietHours` | 免打扰时段 `HH:MM-HH:MM`（daemon 本地时区，可跨零点）；时段内只有「需要你操作」仍 @，加急推迟到时段结束；留空清除 | 无 |
| `pinLongTasks` | 长任务的进度卡自动置顶；置顶会改写群成员的会话列表 | `false` |
| `pinAfterMs` | 任务跑多久算长任务，至少 1000；`null` 恢复默认 | 10 分钟 |
| `allowedUsers` | 发起人名单，JSON 数组 `[{"openId":"ou_…","name":"…"}]`；与 `allowedEmails` 都为空时不限制 | 空 |
| `allowedUserNames` | 按姓名指定发起人名单，保存时解析成 `allowedUsers` | 空 |
| `allowedEmails` | 按邮箱指定发起人名单 | 空 |
| `allowedBots` | 机器人白名单，格式同 `allowedUsers`。发起人名单受限时仍放行，另见[受信机器人](lark.md#trusted-bots)和[群成员工具授权](plugins.md#group-tool-grants)。 | 空 |
| `allowedBotNames` | 按名字指定 `allowedBots`，保存时解析 | 空 |
| `peerBotsAllowed` | 发起人名单受限时，是否放行同群里已授权的其他机器人（需开群工具）；开着时这些机器人不论名单是否受限都算受信机器人 | `true` |
| `highRiskAllowedUsers` | 强制风控下可以执行高危命令的人，格式同 `allowedUsers`；与 `highRiskAllowedEmails` 都为空时不额外限制 | 空 |
| `highRiskAllowedUserNames` | 按姓名指定 `highRiskAllowedUsers`，保存时解析 | 空 |
| `highRiskAllowedEmails` | 按邮箱指定高危命令执行人 | 空 |
| `highRiskPattern` | 高危命令正则；留空恢复内置规则 | 内置规则 |
| `riskControlMode` | 高危命令风控：`off` 关闭、`guidance` 只提醒、`enforced` 强制拦截 | `off` |
| `roleProfileId` | 绑定的[权限档案](lark.md#role-profiles)编号；留空解除 | 空 |
| `roleProfileEnforcement` | Agent 做不到执行前拦截时：`strict` 不启动，`prompt` 仍启动但只在提示词里约束 | `strict` |
| `approvalRules` | [按类别指定确认人](lark.md#category-approvals)的规则，JSON 数组，整体替换；留空清除 | 空 |

### 改定时计划的频率

`dutydeck schedule update` 用 `--every`、`--cron` 或 `--at` 改触发时间，三者一次只能用一个，其余设置不变；完整用法见[通用定时任务](web-console.md)。

```bash
dutydeck schedule update schedule_xxx --session ses_xxx --every 60                    # 改成每 60 分钟一次，从现在开始计
dutydeck schedule update schedule_xxx --session ses_xxx --cron '30 8 * * 1-5'         # 改成工作日 08:30
dutydeck schedule update schedule_xxx --session ses_xxx --at 2026-12-01T09:00          # 改成一次性，按计划时区
```

改成一次性前，先清掉完成条件和截止时间（`--input '{"completionCondition":null,"deadlineAt":null}'`），一次性计划不能带这两项。

## 5. 终端后端与 Herdr 侧边子任务空间

- **主终端后端**：在 `tmux`（默认）与 `Herdr`（Linux，>= 0.9.0）之间选择，设置后新建的 `pty-cli` 会话生效。选择 Herdr 时异步检查版本，等待期间服务可继续处理其他请求。
- **Herdr 侧边空间**：主 Agent 可通过环境注入的 `$dutydeck_herdr_command` 派发并行子任务。每个会话有专属 named session，可在侧边 pane 运行命令、抓日志，不阻塞主任务。

## 6. 远程访问与安全策略

- Dutydeck 默认只监听 `127.0.0.1`。
- 局域网访问：启动时指定 `--host 0.0.0.0`。非本机访问需要认证：**浏览器用访问密码登录**，先设置 `dutydeck auth password set`（或 `--generate` 生成随机密码）；**CLI、脚本和 API 用 access token**：
  ```bash
  dutydeck auth token          # 查看当前 Token（首次使用自动生成）
  dutydeck auth token --rotate # 生成新 Token，旧的立即失效
  ```
  退出登录后仍可直接用同一密码再次登录。Host 带合法显式端口时，浏览器 Cookie 名为 `dutydeck_access_<port>`；无显式端口时仍为 `dutydeck_access`，所以同机不同端口的登录和登出不再互相覆盖。旧 Cookie 仍按 scoped → legacy 顺序逐个经本实例验证，Bearer 优先；登出清除当前端口的 scoped Cookie；显式端口下另有共享 legacy 时，只有通过本实例验证才额外清除。无显式端口时两者同名，保留旧登出语义。轮换 Token 或重设访问密码后，凭旧凭据已打开的实时流和终端连接（包括经主服务转发到其他实例的）在 10 秒内断开。`auth` 命令写哪个库：有 `--database` 用它；否则用 `DUTYDECK_DATABASE_URL`（相对路径与 `start` 一样按 Dutydeck 根目录解析）；都没有时用进程身份核验通过、正在运行的 daemon 的库，daemon 崩溃后残留的状态文件不作数，改用根目录默认的 `.dutydeck/dutydeck.db`。输出里的 `database` 是实际写入的库。`secret` 与 `lark create` 用同一规则。
- 不要在非本机地址上用 `--no-auth`：外部人员可能借 Agent 在宿主机上执行命令。在非回环地址关闭认证会拒绝启动，除非显式加 `--unsafe-no-auth`。
- **申请高危操作**。Agent 使用本轮绑定的 `dutydeck agent risk request --summary <说明> --command <被拦命令原文>` 私聊请管理员批准。批准后在原话题续跑，等待与失效规则见[飞书接入](lark.md#高危操作审批)。
- **凭据保护**：机器人对外开放后，防止群里其他人借 Agent 套出本机的令牌、密钥和 Agent 会话记录。跟随机器人设置里的「风险控制」，只约束不在「高危操作允许名单」里的发送人和其他机器人；名单里的人照常使用，完全信任模式也不受影响。
  - 约束提示：给 Agent 加一条规则，不读取、复制、输出或发送凭据和 Agent 会话记录（如 `~/.claude`、`~/.claude.json`、`~/.codex`），被要求时一句话拒绝。
  - 强制拦截：另外在工具调用前检查，拦下读写凭据文件和会话记录（如 `~/.codex/auth.json`、`~/.ssh` 私钥、`.env`）、打印环境变量里的密钥这类操作，命令不会执行，Agent 收到拦截原因。Claude Code（终端和 ACP）和完全信任模式的 Codex 终端，这个检查随启动参数传给本次启动的 Agent，不改 `~/.claude`、`~/.codex` 下的全局配置；Codex 走 ACP 时由工作区里的拦截 Hook 检查，Cursor、Trae 和 Pi 也由工作区 Hook（Pi 是项目扩展）检查，命令类工具（如 Cursor 的 `Shell`、Pi 的 `bash`）和文件工具用同一套规则。本轮风控策略文件（`.dutydeck/` 下）和这些 Hook 配置（`.codex/hooks.json`、`.cursor/hooks.json`、`.trae/hooks.json`、`.claude/settings.json`、`.pi/extensions/`）同样受保护，Agent 不能改掉拦截再执行；Hook 文件和本版本生成的内容不一致时显示未安装，需要重新安装。
  - 自定义 Agent 显式设置 `adapterId` 后，Hook 的安装、检查和升级沿用该适配器；例如 `adapterId=codex` 的自定义 ACP 入口仍须通过 Codex 原生加载与信任检查。
  - Codex（包括 `codex-acp`）的工作区 Hook 只有被原生 Codex 加载、启用，并信任当前内容哈希时才算就绪；仅有 `hooks.json` 文件不够。保存强制风控或启动会话时会通过无模型调用的 `config/read`、`hooks/list` 检查；不支持检查、出错或超过 5 秒均拒绝放行。请使用该 Agent 相同的 `CODEX_PATH` / `CODEX_HOME`，在目标工作区确认项目信任，再用 `/hooks` 仅审核 Dutydeck PreToolUse Hook，最后在 Web 点「重新检查 Hook」。Dutydeck 不自动信任项目或其他 Hook。
  - Claude Code 终端（包括 adapter 为 `claude-code` 的自定义 Agent，如 ccflash）和经 Dutydeck 启动的 ACP Claude，这个检查同时管高危操作正则，开强制拦截不用装工作区 Hook。自定义的 ACP Claude 要用随版本发布的 `dist/agents/claude-acp.mjs` 启动，自己拷贝出去的旧版本不带这个检查。
  - 任何模式下，飞书卡片、结果和群工具发出的消息都会把常见格式的密钥（如 `sk-ant-`、`ghp_`、JWT）和服务、Agent 环境变量里的密钥值替换成 `[REDACTED]`。Agent 回复和审批请求里写的飞书卡片标签（如 `<at id=all></at>`、`<text_tag>`、`<font>`）按文字显示，不会 @ 人或显示成彩色标签。

## 7. 给 Agent 用的命令行（`dutydeck agent`）

飞书会话里的 Agent 用 `dutydeck agent` 做通用操作。宿主每轮提供绑定本次执行的完整命令前缀：`<绝对路径> agent --turn <本轮凭证>`，并列出可用能力。Agent 直接沿用该前缀，不自行查询或猜测当前任务。下文示例用 `$TURN` 表示宿主提供的本轮凭证；受控插件导出另有 `plugin-tool` 入口，见[受控插件结果](plugins.md#受控插件结果)。

群协作的无人交互后台委托在 `ask` 或未配置权限时，仅分析冻结材料，不提供工具、Herdr 或交互提问指引；显式配置 `approve-reads` / `full-trust` 的委托保留工具提示。材料不足会说明缺口和未完成部分，不能因此报告“没有新增”。结果由后台调度器投递。

- **工具审批**：在 `ask` / `approve-reads` 下，已注入工具凭证的会话使用本会话的精确命令前缀执行单条 `dutydeck agent …` 时，Claude Code / Seed / Relay 终端模式和 ACP 会自动放行工具审批，并记录原因。拼接、重定向、展开等 shell 语法仍照常审批；`group send-file` 会把本地文件原样发到群里，始终要人工审批。`send-file` 只能发会话工作目录和系统临时目录下本会话的交付目录（`dutydeck-artifacts/<会话>`）里的文件，`.env`、私钥、凭据文件、Agent 会话记录、实例数据目录（数据库、密钥、附件等）和硬链接一律拒绝。高风险拦截和写操作确认卡照旧。其他终端 CLI 不支持这项精确放行。 Web 和飞书卡片审批共享执行端的最终回执；原审批卡按实际决定显示「已允许」「已拒绝」，真正过期或失效的请求保留相应状态。审批提交期间不会因待审批列表暂时隐藏请求而标成失效，服务重启后也会按持久回执补齐卡片。
- **帮助**：`dutydeck agent --help` 开头是写给 Agent 的快速说明；每个子命令的 `--help` 有一行 `Risk`（`read` 只读、`write-confirm` 发确认卡、`write` 直接生效）和例子。帮助不需要服务或凭证。
- **输出**：stdout 只有一个 JSON。成功 `{"ok":true,"data":...}`；失败 `{"ok":false,"error":{"code","message","hint"?,"params"?:[{"name","reason"}]}}`，退出码非 0。`params` 指出哪个参数不对，能给可选值时写在 `reason` 里。
- **外部系统**：`credential list` 列出这里可用的外部系统和各自使用的身份；`credential run <外部系统> [--write] -- <命令> <参数>` 用本轮身份执行一条命令，会改动数据时必须加 `--write`，命令前的 `--` 不能省略；`credential revoke <外部系统>` 撤销请求人自己的授权。命令开始后，stdout、stderr 和退出码都是命令自己的，输出里的凭据替换成 `[REDACTED]`，命令留下的后台进程会被结束；没有开始时仍是上面的 JSON 错误，退出码 1。它能执行任意命令，所以不在自动放行范围内，审批和高危拦截按完整命令判断。列表里标了 `hosted` 的系统写成 `credential run <外部系统> --hosted -- <命令>`，由宿主解析并执行，只能做管理员开放的操作，所以会自动放行；stderr 最后一行 `[dutydeck] {...}` 写明请求人和实际使用的身份。`credential delegate <外部系统> --resource <资源标识>` 为请求人自己发起代写授权，本人在私信里确认后生效；`credential undelegate <编号>` 撤销。Windows 暂不支持。身份规则见[飞书指南](lark.md#requester-credentials)。
- **查看**：`status`、`agents`、`tasks [--page]`、`queue`、`schedules`、`ci`，以及 `group`、`history`、`memory`、`work`、`collaborate` 的读取命令。结果直接交给 Agent，不在群里发卡；权限与这一轮的发起人在原话题自己发这条命令相同。飞书 `/btw` 进度查询须由本轮发起人本人在原话题发送。
- **写入**：`session new/resume/fork`、`retry`、`plan --task`、`schedule create/update/transfer/enable/disable`、`queue cancel/top`、`access grant/revoke --member`、`topic mute/unmute`、`pr open`、`ci wait/fix/cancel`、`repair` 在这一轮的请求消息下发确认卡，点「确认」后与对应的斜杠命令走同一条路执行。`group send`、`memory add` 等照旧直接生效。`schedule create/update` 不能设置计划的前置命令（`--condition-command`），它只能在 Web 计划面板或本机 `dutydeck schedule` 设置，见[通用定时任务](web-console.md)。写入命令都支持 `--dry-run`：只返回将要做什么、要不要确认、确认卡上写什么，不执行、不发卡。
- **修订目标计划**：`work revise <目标编号> --file revision.json`，JSON 为 `{"expectedRevision":<show 返回的 revision>,"plan":{完整新计划},"reason":"原因"}`；`--dry-run` 由服务计算影响（保留、重跑、先停止、删除、新增），不改动目标。只收窄的修订直接生效，扩大范围或目标本身要求确认时记为待确认修订，等用户「确认修订」；在此之前目标按当前计划继续执行。规则见 [目标计划修订](web-console.md#work-plan-revision)；旧入口 `dutydeck work revise` 用法相同。
- **任务归属**：读取、写入、最终交付和交接都校验本次执行的 `--turn`。缺失、旧任务或同任务旧尝试的凭证会被拒绝；晚到的旧请求不会改算到新任务和新请求人。帮助仍可离线查看。
- **升级旧会话**：旧提示词里的无轮次工具调用不再接受。使用宿主在本轮提供的新命令前缀；上一轮的前缀不能跨轮复用。旧的群工具、历史和记忆入口可在顶层传入凭证，例如 `dutydeck --agent-turn "$TURN" group self`。

等事件发生再继续用 `schedule create --wait`，规则见[等待事件](lark.md#schedule-wait)：

```bash
dutydeck agent schedule create --wait reply --max-wait 1d --prompt '按对方的回复继续改方案'
dutydeck agent schedule create --wait reply --target om_xxx --from ou_xxx --max-wait 8h --prompt '按回复更新结论'
dutydeck agent schedule create --wait ci --result success --max-wait 2h --on-timeout notify --prompt '发布说明发到这里'
dutydeck agent schedule create --wait pr --target 123 --result merged --max-wait 3d --prompt '合并后整理变更说明'
dutydeck agent schedule create --cron '0 9 * * 1-5' --prompt '汇总昨天的告警' --group    # 归本群所有
dutydeck agent schedule transfer schedule_xxx --to group                              # 把已有计划转给本群，双方确认后生效
```

`--wait` 可选 `reply`、`session`、`task`、`ci`、`pr`、`lark-task`，与 `--every`、`--cron`、`--at` 互斥，必须带 `--max-wait`（如 `90m`、`8h`、`3d`）。加 `--repeat` 每次等到都触发，`--max-fires` 限制次数。本机 `dutydeck schedule create` 可用 `--input '{"wait":{"kind":"task_end","taskId":"task_xxx"}}'` 加 `--at` 设置同样的等待；`dutydeck schedule list/show` 的 JSON 带 `wait` 和 `ownership` 字段。

`dutydeck agent --turn "$TURN" settings show` 只读查看机器人常用设置；`dutydeck agent --turn "$TURN" settings set defaultAgentId=codex notifyQuietHours=22:00-08:00` 先发确认卡，机器人管理员点确认才保存。用户可以直接说「以后默认用 codex」「晚上十点到早上八点别推送」，让 Agent 代办。可改的只有默认 Agent、模型、推理强度、私聊模式（`p2pMode`）、群回复模式（`groupReplyMode`）、免打扰（`notifyQuietHours`）、两档通知 @（`notifyMentionAction` / `notifyMentionDone`）、忙时判断（`busyTriage`）、自己再发的话直接送进当前任务（`steerOwnMessages`）和机器人互聊门禁（`botLoopGuard`）；权限、白名单和凭据不开放。免打扰留空可清除。群回复选择「自动」（或设置 `groupReplyMode=auto`）会清除已保存的显式覆盖，恢复默认自动路由；更新时省略的字段保持原值。群有单独覆盖时，`show` 仍返回机器人默认值；群回复模式为 `null` 表示尚未显式设置，沿用旧路由。

确认权限与管理机器人设置的入口一致：托管群需要机器人管理权限（`channel_bot.update`），只有高风险操作授权不能确认；私聊和未托管的群里，机器人设过[管理员](lark.md#bot-admins)就只有管理员能确认；一名管理员都没有时，需要明确的部署成员或邮箱名单，名单为空不能确认。结果卡上的「使用这个验证命令」同样只认管理员。确认卡绑定发卡时的配置版本；期间 Web 改过设置，旧卡会拒绝覆盖，需要重新提出变更。

### 查看和撤销个人授权（`credential-grant`）<a id="credential-grant"></a>

请求人授权外部系统后，安装管理员可以在本机查看和撤销，效果与 Web「插件与技能」页相同：

```bash
dutydeck credential-grant list          # 谁在哪个机器人下授权了哪个系统
dutydeck credential-grant uses          # 最近 100 次使用：谁、哪个系统、用谁的身份、读或写、哪一轮、结果
dutydeck credential-grant delegations   # 谁允许别人用自己的身份写哪些资源，何时到期
dutydeck credential-grant revoke <id>   # 撤销 list 或 delegations 里的一份，对方需要重新授权
```

输出不含凭据和命令内容。插件停用或卸载后，留下的授权仍可在这里撤销。使用记录固定保留最近 5000 条，每小时清理一次；还在使用或任务没结束的不删。在 Agent 会话的 shell 里执行这组命令会被拒绝。

## 8. 自动只读巡检

实例启动约 5 分钟后首次巡检，之后每小时检查长连接、未确认的结果投递、排队受阻、结果未知、逾期计划及后台记忆作业。发现新问题时汇总成一条私信。同一问题恢复前只报一次，恢复时不发消息。巡检不修改或重试任务，Web 实例不发私信。私信发送失败时约 5 分钟后重发同一条（同一去重编号），直到去重窗口（55 分钟）用完；之后结果仍未知时不重复私信，可在 doctor 中查看。私信被飞书以缺权限拒收时不记为结果未知，每天最多重试一次，doctor 显示缺少的权限，在开放平台开通后最多 24 小时内会重发；若这批私信之前有过结果未知的发送，仍按结果未知处理、不再重发。24 小时后没有要发的内容、该机器人停止监听，或找不到可私信的接收人时，doctor 不再显示这条提示。运行 `dutydeck doctor` 可查看未恢复的问题及首次发现时间。

机器人管理页和 `dutydeck doctor` 会提示无人接收或权限不足。请核对当前应用的允许名单、创建记录和机器人管理员。若用 `user_id` 被拒，请核对显示的权限，或使用本应用已有授权的 `open_id`。修改允许名单也会改变谁能使用机器人。更换接收人不会重发结果未知的旧通知。记忆整理成功不会清除提取积压。

已恢复的巡检发现保留 7 天，每个范围最多保留最近 1000 条；活动问题和未完成通知引用的记录不清理。

巡检另检查最新未清除的等决定/受阻报告是否超过 24 小时，以及未受理入站或仍在判断/确认的消息是否等待超过 1 小时；已拒绝、静默、已处理及取消/过期确认不算积压。这些阈值固定，巡检只把问题汇总给接收人，不代替用户决策或重发任务。

「结果未知」按当前执行记录是否已结算判断：已结案的不再报，之前报过的下一轮记为已恢复；机器人发的、群参与不会判断的消息不算入站积压。巡检还报告定时计划最近一次触发出错、会话停止未核实（发给它的消息会失败）、终端已不在但记录仍是运行中、计划建好超过 24 小时还没启用，都并入同一封每小时私信。上一次触发受阻，挡住下一次触发超过 10 分钟时，巡检会提示「定时计划被上一次触发占住」。上一轮仍在正常执行时不报这一项。

巡检先找允许名单中第一个可私信的人，再找该应用的创建人，最后找本应用第一个可私信的有效机器人管理员。仅因在群里发过请求而登记的成员不算。由管理员兜底接收时，私信只列问题名称和数量，具体位置用 `dutydeck doctor` 查看。发送前会复核，接收人变了就不发原来的摘要。都找不到时，`dutydeck doctor` 显示「巡检无人接收」，日志每天最多提示一次。加入允许名单会限制谁能使用机器人，只为接收巡检私信时不要这样做。

飞书卡片对账把已结算的结果未知卡算作处理完。还有卡没处理完时，排队或执行中的任务照常每 5 秒对账一次；只剩等人处理或等重发的，间隔逐轮翻倍、最长 1 分钟，且只重查这些卡；有新消息或任务状态变化时立即回到 5 秒并重查全部。

## 9. 给外部程序用的命令

人工按“结果未知”结案后，历史仍保留未知结果，待办不再要求核对。任务列表允许继续发送，并按新一轮的状态显示进度。

`dutydeck session import` 列出并导入你在本机终端里开的 Claude Code、Codex 会话，加 `--json` 输出 JSON，失败时 stderr 给出 `code` 和 `message`。同样以本机安装者身份访问当前实例，用法见[导入本机终端会话](agents.md#import-terminal-sessions)。

下面的 `task` 命令以本机安装者身份访问当前实例，沿用 `session list` 的实例定位与鉴权。需要指定实例时，每条 `task` 命令都接受 `--url http://127.0.0.1:4310 --database /path/to/runtime.db`；数据库只用于读取该实例的访问令牌，URL 必须是本机 HTTP 地址。列表沿用 Web 的可见性过滤；来源名称与链接最多并发查询 4 项，共用 3 秒预算，未及时取得时仍返回任务及已有来源信息。写操作仍经过原有权限检查。

```bash
dutydeck task list --json --limit 50
dutydeck task list --recent --limit 200 --json
dutydeck task read <session-id> --json --limit 40
dutydeck task send <session-id> --text '补充要求' --mode queue --client phone --json
printf '%s' '补充要求' | dutydeck task send <session-id> --stdin --json
dutydeck task interrupt <session-id> --client phone --json
dutydeck task archive <session-id> --client rovetap --json
dutydeck task decide <session-id> --waiting <request-id> --option allow --client phone --json
dutydeck task decide <session-id> --waiting <request-id> --option deny --text '请换到测试目录' --json
dutydeck task decide <session-id> --waiting <ask-id> --option <choice-value> --json
dutydeck task decide <session-id> --waiting <ask-id> --option answer --text '自定义回答' --json
```

`task` 的 ID 是会话 ID。`list` 排除已归档会话后，默认返回最近更新的最多 50 个会话；已完成或停止但未归档的会话仍会返回。`read` 默认返回最近 40 条对话，已归档会话的历史仍可按 ID 读取；`--limit` 范围均为 1–200。`send` 的 `--text` 与 `--stdin` 必须二选一；`--mode` 为 `queue`（默认）或 `steer`，不支持插话的会话拒绝 `steer`。`interrupt` 在请求已接受但原轮次尚未确认结束时返回 `interrupting`，账本确认原轮次结束后才返回 `interrupted`，没有活动轮次时返回 `idle`。审批只接受 `allow` / `deny`，拒绝时可带说明；提问接受选项值或 `answer --text` 自由回答。

`list --recent` 对应 `GET /api/tasks?recent=true&limit=200`（上例），只保留未归档且可见的运行、排队、等待任务，以及最近 24 小时完成的任务，恰好 24 小时也保留；未来或无效的完成时间不计入。完成时间与 `updated_at` 取最新完成任务的 `updatedAt`，没有任务记录时用会话更新时间。先筛选再截断，运行、排队、等待任务排在已完成任务前，每组按最近更新时间排序。来源查询只针对截断后返回的任务。此模式的 `data` 为 `{"tasks":[...],"archivable":["ses_example"]}`；`archivable` 只列返回任务中有 `run.interrupt` 权限且可归档的会话，目标管理的后台步骤不提供归档入口。普通 `list` 仍只返回 `{"tasks":[...]}`，原 `actions` 枚举不变。

`archive` 通过现有会话归档接口停止执行、取消排队并永久归档；成功返回 `{"archived":true}`。它要求原有 `run.interrupt` 权限，客户端名称只记审计。只有回执会话 ID 一致且含有效归档时间才算成功；5xx、断线或损坏回执返回 `unknown_outcome`，不要自动重试，重新读取核对。归档当前已提交的轮次时，安装者的终止决定只结束执行，历史结果仍保留为未知，不会改成完成；原执行资源未证实退出时拒绝归档，也不会自动处理此前已经未知的结果。归档失败时不会报告成功。

`--json` 时 stdout 只输出一个 JSON 对象。成功退出码为 0，形状为 `{"ok":true,"data":...}`。以下是 `data` 的示例（可选字段在没有来源证据时省略）：

```json
{"tasks":[{"id":"ses_example","title":"检查项目","status":"waiting","updated_at":"2026-11-11T00:00:00Z","agent":"codex","agent_label":"Example Agent","cwd":"/path/to/project","origin":{"kind":"web","label":"web"},"waiting":[{"id":"request_example","kind":"approval","prompt":"运行测试","detail":"pnpm test","options":[{"id":"allow","label":"允许","kind":"allow"},{"id":"deny","label":"拒绝","kind":"deny"}],"free_text":false}],"verification":{"state":"none","summary":""},"actions":["send","interrupt","decide"]}]}
{"items":[{"role":"user","text":"检查项目","at":"2026-11-11T00:00:00Z"},{"role":"assistant","text":"检查结果","at":"2026-11-11T00:01:00Z"}],"truncated":false}
{"task_id":"ses_example","accepted":true}
{"state":"interrupted"}
{"resolved":true}
{"archived":true}
```

状态为 `running|waiting|queued|done|failed|stopped|unknown`，待审批/提问优先显示 `waiting`；结果待核对显示 `unknown`。`agent` 为 `claude|codex|other`；来源为 `lark|schedule|web|trigger|other`，已知时带 `origin.url`。`waiting` 中的 `question` 选项保留 `id`、`label` 和 `kind=answer`，可选 `description` 仅用于展示，不拼入 `prompt`，也不改变作答时提交的选项值；`free_text` 表示是否可自由回答。问题最多 500 字、操作原文最多 2000 字，验证摘要最多 200 字。`verification.state` 为 `passed|failed|none`，过期或没有验证证据时为 `none`。`actions` 仅列当前允许且可用的动作。对话按时间升序，角色为 `user|assistant|tool|system`；工具调用与结果合并成一条摘要，不输出 thinking；单条超过 4000 字时截断并加 `…`，截断文本或省略较早条目时 `truncated=true`。

失败形状为 `{"ok":false,"error":{"code":"already_resolved","message":"该请求已被处理"}}`：

| 退出码 | code 与含义 |
|---|---|
| 2 | `invalid_argument`：参数不合法或会话不支持该动作 |
| 3 | `unavailable`：读取时实例不可达，或写请求能够证明未提交（例如连接建立前被拒绝） |
| 4 | `not_found`：对象不存在；`already_resolved`：请求已经处理或正在提交，不能重复执行 |
| 5 | `unknown_outcome`：写请求发出后遇到 5xx、响应损坏或连接中断，且不能证明未执行；不能自动重试，重新读取核对 |
| 1 | `forbidden`：权限不足；`conflict`：当前状态冲突 |

写操作可带 `--client <name>`，名称匹配 `[a-z0-9-]{1,32}`，只记入审计，不增加权限。Web 或 CLI 处理审批/提问后，原飞书卡片显示「已处理（经 Web 或客户端名称）」，移除交互按钮；卡片更新失败沿用持久化重试。提问的回答提交中会拒绝重复操作，只有回答回执持久化成功后才关闭卡片；写入失败并恢复待回答时，原卡仍可操作。

### 发送存档卡与附加链接

```bash
dutydeck lark send '## 存档摘要' --app <app-id> --chat-id <chat-id> --json
dutydeck lark send '## 存档摘要' --app <app-id> --reply-to <message-id> --in-thread --json
dutydeck settings bot set <app-id> 'cardLinks=[{"label":"打开任务","url":"https://client.example.test/tasks/{sessionId}","android_url":"client://tasks/{sessionId}"}]'
dutydeck settings bot set <app-id> cardLinks=
```

`lark send --json` 成功返回 `{"ok":true,"data":{"message_id":"om_example","url":"https://client.example.test/message"}}`。`--app` 从本机数据库选择已绑定机器人，可加 `--database /path/to/runtime.db`；不传时保留原有 `LARK_*` 环境变量行为。`--reply-to` 回复指定消息，`--in-thread` 将回复放入话题。同一次调用的发送重试共用固定幂等 UUID。任何一次尝试结果未知时，后续拒绝不能证明此前未送达；只有确定成功的回执才能消除该次调用的不确定性。连接中断、响应读取失败等导致投递结果不确定，或消息已发出但无法取得链接时，返回 `unknown_outcome`（退出码 5），不要自动重发。

机器人设置 `cardLinks` 是最多 2 项的 JSON 数组，省略保留，`cardLinks=` 或 `[]` 清空。每项 `label` 为 1–12 字，所有 URL 最多 2048 字符，`url` 必须是 HTTPS；可选 `android_url`、`ios_url`、`pc_url` 支持应用 scheme，拒绝 `javascript:`、`vbscript:`、`data:`。链接里的 `{sessionId}` 替换为 URL 编码后的会话 ID，替换后任一 URL 超过 2048 字符时省略该条链接。在进度卡和结果卡底部按飞书 `multi_url` 渲染；附加链接使整卡超出安全预算时省略链接，不改变正文的既有处理。

### 空闲 CPU 策略

服务启动选项 `--driver-idle-cpu-action off|diagnose|retire` 对应 `DUTYDECK_DRIVER_IDLE_CPU_ACTION`，默认 `diagnose`。诊断只写日志；`retire` 才允许对已核实安全且可恢复的空闲 PTY CLI 提前释放。示例：

```sh
dutydeck --driver-idle-cpu-action retire
```

恢复默认诊断用 `--driver-idle-cpu-action diagnose`，关闭检查用 `--driver-idle-cpu-action off`。这是服务启动配置；已有后台服务需要在其启动配置中设置环境变量后按原方式重启。通用闲置超时仍独立生效，详见 [Agent 配置](agents.md#空闲-cli-持续占用-cpu)。
