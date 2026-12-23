# 已知限制与常见问题

> [← 返回 README](../../README.md) · [全部文档](../../README.md#docs) · [English](../en/troubleshooting.md)

## 已知限制 <a id="known-limits"></a>

- **飞书读历史失败。** 根据提示检查机器人是否仍在群里、原消息或话题是否可见，以及机器人凭据和连接是否可用。只有明确提示应用缺少权限时，才请管理员核对所列权限并用原有的 `/repair` 确认入口，之后重试原读取。原因待核对时先检查原会话的访问权限。暂时失败时稍后重试。
- **本机 `~/.claude/settings.json` 的 allow 规则会绕过飞书逐项审批。** 飞书里 `ask` / `approve-reads` 的 Claude 终端模式虽然固定用 `default` 权限模式启动，但本机 `permissions.allow` 里的规则仍然生效，命中的操作不会出飞书审批卡。需要严格逐项审批时，清理本机的 allow 规则。
- **ACP 侧预先放行时，`/plan` 的计划阶段拦不住写操作。** 计划阶段靠拒绝 Agent 发来的每个权限请求来拦写。Claude ACP 如果自己预先配了允许规则（如 settings 里的 allow 列表）或默认模式是 bypass，这些操作根本不会来问 Dutydeck。用 `/plan` 时，ACP 侧不要预先放行写操作。
- **凭据保护按规则匹配，不是隔离。** 换个写法（编码、拼接路径、写脚本再执行）可能绕过；完全信任模式下，不在允许名单里的人仍能让 Agent 以本机用户身份运行任意命令。对外开放的机器人用强制拦截，或者不给它完全信任。
- **高危命令正则按原始文本匹配，不是沙箱。** 引号、反斜杠、路径前缀或子 shell 改写（如 `"rm" -rf`、`\rm`、`/bin/rm`、`$(rm …)`、`git 'push'`）都可能绕过；`git -C . push` 这类中间夹了选项的写法同样匹配不到。它只缩小暴露面，口径和凭据保护一致。
- **按请求人取外部凭据也不是沙箱。** Agent 与 Dutydeck 用同一个系统用户运行，恶意命令仍可能读取主人留在本机的登录文件。见[边界与建议](plugins.md#credential-boundary)。
- **权限档案不是沙箱。** 它在执行前判断一次工具调用能不能开始，放行的程序仍以同一个系统用户运行，能做这个用户能做的一切。确认规则按命令文字识别类别，藏在脚本文件里或编码过的命令认不出来，要靠档案的默认拒绝挡住。见[权限档案](lark.md#role-profiles)。
- Cursor 终端会话只有原始屏幕输出时，即使回放中可见回答，也可能因缺少规范化最终正文而记为失败。
- 验证门禁目前只对飞书任务生效，且需要先配验证命令。
- 终端模式下，Traex 没有用量数据；Codex 有按轮 token 与估算金额，token 计入 token 上限，金额暂不计入。两者都不受美元上限约束，需要限制时用任务次数上限。
- 用量金额是估算，不含加价项（见“用量与成本”），不是账单。
- 触发器的普通 token 鉴权不带时间戳和 nonce，靠 HTTPS 或内网保护传输；HMAC 签名请求带时间戳和一次性 nonce。见“插件 → 安全说明”。
- Web 的“群与权限”等草稿页默认隐藏，见“实验功能”。

---

## 常见问题与排障 (FAQ) <a id="faq"></a>

**插话时看到 `Workspace is held by another session`？** 同一工作区的其他会话挡住了这次插话。排队消息仍在队列中，任务执行详情会列出挡住它的会话和原因。如果提示 `This session's workspace needs recovery`，请检查本会话的工作目录是否已移走或被替换。

### 启动报 `DATABASE_SCHEMA_TOO_NEW`，或备份提示版本不匹配？

错误中的两个版本分别是数据库实际 schema 和当前程序支持的上限。复制错误里带实际路径的完整命令检查，不要把 `--database` 换成别的实例：

```bash
dutydeck database execution-status --database /path/to/runtime/dutydeck.db
```

它只读，不修复或降级数据库。优先换用支持该 schema 的 Dutydeck。只有停止所有写入方并确认备份时间后，才考虑把备份恢复到独立新目录核对；恢复会丢备份后的写入，切回旧代码本身不会回滚数据库。

### Web 能打开，status / doctor 却说服务未运行或端口被其他进程占用？

直接运行根命令的前台服务，以及某些由外部托管的入口，可能没有 daemon 状态记录。新版 `status` 和 `doctor` 会在**当前配置的主机和端口**依次短超时请求 `/health` 与 `/health/ready`，不跟随重定向。两个响应都必须成功并带 `x-dutydeck-product: dutydeck`，同时保持原有 JSON 结构：`ok===true`，ready 端点还必须有布尔 `ready` 和字符串数组 `pending`。只有产品头与结构都符合时才显示未登记前台服务及地址，端口检查也不再把它当成其他进程；`ready=false` 只写新字段中的未就绪，不改写旧 daemon `ready`。

这项识别要求 Dutydeck 产品头，不是仅凭通用 JSON 的结构猜测，也不是身份认证。HTML、没有产品头的 `{ "ok": true }`、结构不符、连接拒绝或超时都保持原诊断；已有登记、残留或损坏状态记录时不探测。仅对明文 HTTP 的 loopback 或本机网卡发请求。临时端口启动后可直接复制 `dutydeck --port 14310 status` 或 `dutydeck --local-only --port 14310 doctor`，根 `--host` / `--port` / `--local-only` 会传给 status/doctor，不再回落默认 4310。未登记进程的飞书连接状态无法由 daemon 记录核验，请查看它的启动终端，不要再启动第二个实例。
明确识别未登记前台后，`dutydeck update` 会在任何 npm 调用前拒绝，默认实例的 `dutydeck restart` 也不会另起 daemon；`update --force` 不能越过这个拒绝。请在原启动终端按 Ctrl-C，再用原参数重跑原命令。`dutydeck restart --unit <unit>` 是显式 systemd 操作，不做这个默认/当前目录实例的前台预检。

### 服务被 SIGKILL 后，doctor 为什么说“原因待富集”？

SIGKILL 无法执行进程内退出处理，所以下一代先根据上一代缺少 `clean-exit` 标记写基础异常。Linux/systemd 下会异步查有界 journal，只有同一 unit、boot、PID 与启动时间精确对齐才补 `SIGKILL`；journal 不存在、无权限、超时或归属不唯一时保留基础记录，不阻塞服务就绪。干净停止和计划重启在干净标记写成功时不写异常；若该标记写失败，进程会向 stderr 输出明确警告且保持原退出码，下一代仍可能按缺少干净标记保守补记异常，请检查数据库目录和 `last-abnormal-exit.json` 的类型、权限与可写性。上一代 PID 仍存活也不报崩溃。文件只留最近 10 条；launchd 富集本轮不支持。

### Q1: 在飞书给机器人发消息，没有反应，也没贴 `👌`？
1. 运行 `dutydeck doctor`，看「飞书监听」一栏是否正常。
2. 到飞书开放平台检查应用是否开启了 **「机器人能力」**，事件订阅方式为 **长连接**（已订阅 `im.message.receive_v1`）。
3. 检查机器人是否在群里；群聊里消息是否 `@` 了机器人（按“话题内免 @”以上的强度时，在已认领的话题里可以不 @）。
   群里有其他租户的成员时，机器人默认不响应，也不贴表情，见[外部群](lark.md#group-rules)。
4. 默认 Agent 没装或登录过期也会表现为不回：`doctor` 会对默认 Agent 跑 `--version`，并点名找不到的命令。
5. 长连接断开后先由飞书 SDK 自己重连。重连卡住（例如代理接受连接却不回包）超过 10 分钟时，Dutydeck 会只重建这条长连接，进行中的会话不受影响；仍然卡住就按同样的间隔再重建。间隔用守护进程的环境变量 `DUTYDECK_LARK_RECONNECT_STALL_MS`（毫秒）调整，最小 60 秒，`0` 关闭。`doctor` 提示「Dutydeck 已在 … 重建长连接，仍未恢复」时，说明重建过但还没连上，优先检查到飞书开放平台的网络和代理。

### Q2: 提示 `Persisted key policy violation`？
- **原因**：ACPX 持久化键名必须是全小写 `snake_case`。
- **解决**：不要把大写环境变量名直接写进 ACPX session 配置；群聊工具的运行时变量用 `dutydeck_group_tools_url` 和 `dutydeck_group_tools_token`。

### Q3: 自定义 Agent 没出现在列表里，或提示找不到命令？
- **原因**：守护进程是非交互子进程，不读 `~/.bashrc`、`~/.zshrc` 里的 alias；`command` 找不到的 Agent 不会被登记。
- **解决**：`dutydeck doctor` 会点名没登记的 Agent 和它的命令。在 `DUTYDECK_AGENTS_JSON` 里把 `command` 改成可执行文件的绝对路径（如 `/usr/local/bin/claude`），再 `dutydeck restart`。

### Q4: 飞书里报“逐项确认”相关的错误，或会话启动失败？
- 所选 Agent 不支持飞书逐项审批时（只有 ACP 和 Claude Code / Seed / Relay 终端模式支持），机器人只能用 `full-trust`。修法二选一：
  - `dutydeck settings bot set <appId> permissionMode=full-trust fullTrustConfirmed=true`（Agent 会无人值守地执行命令和改文件）；
  - 换成 ACP 或 Claude 终端模式的 Agent。

### Q5: 能否在同一台机器上运行多个机器人？
- 可以。每个机器人有自己的默认工作区、Agent 和飞书应用凭据，服务不同的群组。

### 同机 peer 实例改了地址不生效，或暂时无法连接？

- 主服务的 `DUTYDECK_INSTANCES_JSON` 只在组装服务时读取一次。新增、删除 peer 或修改 `url` 后，要重启**主服务**；只重启 peer 不会让主服务重新读取这份 JSON。`/api/instances` 只能核对当前加载条目的 `id` / `name`，不返回 URL；请核对主服务配置，并用一个已知代理请求验证新地址，不能把该列表当作地址已加载的证明。peer 数据库路径不在这份 JSON 中，数据库变化不要求修改主服务实例列表。
- 每个 peer 都要用自己的数据库和端口，以 `--local-only` 启动，并使用 `http:` 地址，例如 `http://127.0.0.1:4311`。主服务会移除自己的登录与来源请求头再转发，因此不能把远程或需要另一套认证的地址当成这里的 peer。
- 这是静态列表，不做动态发现或健康摘除。peer 暂时不可用时代理请求会报错，但 `/api/instances` 中仍保留该条目；恢复 peer 或修正地址并重启主服务后再试，不要期待健康检查自动改写配置。

### 接入的其他机器显示离线，或接入、派活失败？<a id="nodes"></a>

先在那台机器上运行 `dutydeck node status`，它会给出当前状态和最近一次失败的原因。

- **一直离线**：确认那台机器上的 Dutydeck 在运行、能打开主服务的 https 地址，反向代理允许 WebSocket（路径 `/api/node-link/connect`）。断线后会自动重试，间隔最长约 1 分钟。
- **加入口令无效**：口令 10 分钟内有效、只能用一次，请在主服务上重新签发，并完整复制。
- **提示主服务身份不符**：回应的服务不是签发口令的那一个，或主服务换了数据库。核对地址；确认主服务确实重建过，再在那台机器上运行 `dutydeck node leave` 后重新接入。
- **提示凭据已用于另一份数据库**：`<数据库文件名>.node-link.json` 被复制到了别的机器，或那台机器换了数据库。每台机器都要单独接入：先 `leave`，在主服务上 `revoke` 旧记录，再用新口令加入。
- **提示没有允许主服务做某件事**：由那台机器决定。在那台机器上运行 `dutydeck node permissions --allow <能力>` 或 `--allow-dir <目录>` 调整；这两个选项都会整体替换原值。
- **提示版本太旧**：按提示升级对应的一侧，之后会自动连上。
- **显示「机器离线，状态未知」**：任务可能仍在那台机器上执行。不要为此重新派一次，等它重新连上，或到那台机器上查看。
- **提示凭据文件权限过宽**：按提示对 `<数据库文件名>.node-link.json` 执行 `chmod 600`。
- **提示凭据写不进去**（`NODE_CREDENTIAL_UNWRITABLE`）：口令还没有使用。确认数据库所在目录存在、当前用户能写，数据库文件名不要太长，再用同一个口令重试。
- **提示无法核实实例**（`NODE_INSTANCE_UNVERIFIED`）：`--url` 上的服务没有响应，或用的不是 `--database` 指定的数据库，凭据没有改动。核对这两个参数；服务没有运行时去掉 `--url`，只写 `--database`。

### Q6: Claude Code / CCFlash 已完成，飞书卡片却提示工具未返回结果？
- 旧版本可能把 CLI 日志中的历史请求快照当成本轮工具调用。升级后，这些快照不会进入执行记录或确认本轮指令已接收；真实工具缺少结果时仍会提示失败。

### Q7: Claude 终端会话报“Claude 启动尚未就绪（最后屏幕：X）”？
- Claude 启动 30 秒内既没出现空输入框，也没出现可识别的确认页。任务还没写入，按失败记录，处理后可以重发。括号里是最后一屏的类别：
  - **目录信任页未能核对**：屏幕停在目录信任页，但页上的目录和会话目录对不上、页面不完整，或者 `full-trust` 下已认出这一页、自动确认的按键却一直没生效。打开终端确认目录；如果页上的目录不是你预期的，检查会话或机器人配置的工作目录。
  - **空白**：终端里没有任何内容。检查 Claude 命令能否启动，再看守护进程日志（`journalctl --user -u <unit>`）。
  - **未识别**：屏幕上是 Dutydeck 不认识的提示。打开终端查看并处理当前提示。
- 目录很长、在信任页上从字符中间折成多行时，也能认出是当前目录：`ask` / `approve-reads` 下提示“Claude 正在确认此目录是否可信”，请在终端确认；`full-trust` 下自动选择信任该目录。目录含空格且恰好在空格处折行时可能认不出，超时后报“目录信任页未能核对”，在终端手动确认一次信任即可。

**终端在启动或重连之前被拒，还能用原会话吗？** 如果 Dutydeck 能在当次启动中确认没有取得终端，也没有其他相关资源，可以直接归档，或处理报错原因后在原会话重新发消息。如果终端可能已经在运行，请按停止核验提示处理。恢复会话时暂时判断不了终端是否还在（例如 tmux 没有及时响应），会话会标为失败并写明原因，那个终端不受影响，稍后再次恢复会重新核对。升级前已经被锁住的会话可用 `/new` 另开。升级到本版本后，若会话仍卡在「启动未确认留下的 pending 资源」停止块上，运维可先运行 `dutydeck recovery inspect <会话 ID>` 核对资源、运行 ID 与阻塞项，并确认对应的 tmux 会话确实不存在（服务在启动终端半路崩溃时 tmux 可能还在，这时终端可能已经启动，请先进入该 tmux 会话核对，再决定是否结束它），再编写决策文件运行 `dutydeck recovery retire-pty <会话 ID> --file <决策文件>` 受控收口；多实例或隔离机器人部署需追加 `--url http://127.0.0.1:<该实例端口> --database <该实例 dutydeck.db 路径>` 指定目标（`--url` 必须与 `--database` 一起给出，后者只读打开以取本地访问令牌），不带这两个参数时指向 `dutydeck status` 显示的默认实例。该命令对这种 pending 资源对同样强制 tmux 缺席证明，给不出证明（例如终端后端是 herdr）时不会清账。普通用户最简单的出口仍是在飞书发 `/new` 或新开话题。

### Q8: 报 tmux socket 被删、原终端仍在运行，无法启动会话？
- **原因**：Linux 上 `/tmp` 清理了 tmux socket 文件，但原 tmux server 和 pane 仍在；Dutydeck 会拒绝再启动一个同名 server，避免同一会话同时跑两个 CLI。
- **处理**：按 tmux 手册向原 server 进程发送 `SIGUSR1` 重建 socket，或结束原 tmux server 后重新发送消息。可把 `TMUX_TMPDIR` 指到不会被清理的目录，或让 `systemd-tmpfiles` 排除 tmux 目录。非 Linux 不做这项内核检查，行为保持原样。开启 `remain-on-exit` 时，Dutydeck 下次启动会回收自己留下且所有 pane 都已退出的死会话；仍有运行中 pane 的会话会保留。

### Q9: 同一台机器的不同端口登录或登出互相影响？
- 升级到带端口 Cookie 隔离的版本。Host 带合法显式端口时登录写入 `dutydeck_access_<port>`，无端口仍写 `dutydeck_access`；旧 Cookie 按本实例验证接受；显式端口下，共享 legacy 只有验证通过才额外清除，无端口同名 Cookie 保留旧登出语义。
- 回滚旧程序后，只持有新端口 Cookie 的浏览器需要重新登录。不要手工把其他实例的令牌复制到当前实例。

### Q10: 发送响应丢失后，怎样重试才不会重复执行？
- 排队或立即中断在服务端已接受、客户端未收到响应时，从同一草稿对未修改的提交点重试即可；服务端会按幂等键取回原任务。编辑内容、收到接受回执后有意再发，或选择「重新加入队尾」都会创建新任务。
- `steer` 不自动重试。其响应未知时先查看现有任务和执行记录，确认状态后再决定下一步，不要直接重发。

### Q11: 页面上已经有回答，为什么轮次仍被判为失败？
- 先区分最终正文和工具前的开场白。只有工具已经开始、随后出现最终正文时，正文后同一非空 id 的重复非终态 `tool_call` 才会被忽略；工具前的“我先看一下”不能充当最终答复。
- 正文后的 `tool_result`、`thinking`、无 id 或不同 id 的调用、终态调用仍表示后面还有实质活动，没有新的最终正文时轮次会失败。原始事件和输出 digest 不因这项判定改变。

### Q12: 主命令已经成功，验证或计划前置命令为什么曾报超时？清理错误又是什么意思？
- 旧行为会等所有管道关闭才停止主计时，后台后代持有 stdout/stderr 时可能同时出现退出码 0 和假超时。现在主 Shell 的 `exit` 就结算主进程；这种成功命令不再误报超时，以前被阻断的前置命令可能通过并触发一次计划。
- 主进程退出后仍要确认同组资源退出并有界排空管道。同组进程未退出或管道未排空会显示清理错误并阻断，不是主进程超时；检查命令是否留下后台进程或继承管道的后代。完全 `setsid` 脱离进程组且重定向管道的后代无法由当前执行器证明已经清理。
- 前置命令一旦通过，同一次触发只推进一次；崩溃恢复沿用原幂等键继续，不重跑这次已通过的命令。

### Q13: Claude 后台 Agent 续派后，完成通知和运行计数怎样对应？
- `resumedAgentId` / `revivedAgentId` 只有在通知时间严格晚于最近结束时间时才形成新代。旧代迟到通知仍归旧代，不会把新代标成完成；同代重复通知和转写重放不重复计数。
- 同时间戳、缺少时间或来源顺序无法核对时不会猜测复活。若使用的 Claude 版本不写这些字段，续派不会凭一条旧通知自动建立新代，也不会自动重发续派指令。

### Q14: 计划遇到 Agent 环境暂不可用，会换会话补跑或连续失败后停用吗？
- `AGENT_UNAVAILABLE` 单独归类：记录本次触发和同因连续提醒，计划保持启用，等待下一次正常日程；不换会话补跑，也不按这个连续计数停用。环境恢复并成功推进后计数清零。
- 已接受或结果未知的任务先对账，不重放。模型内容失败、权限拒绝、用户主动停止以及其他环境错误仍按各自的原有策略处理；持续报错时先运行 `dutydeck doctor` 检查 Agent 命令和可用性。

### Q15: 慢工作项的调度次数和耗时日志怎样理解？
- 上一轮 tick 仍在推进时，后续每秒回调直接跳过，不再叠加 wrapper，所以日志只记录真实推进次数和真实耗时；这不是吞吐提升承诺。
- 某次推进 rejection 后，后续正常 tick 仍可继续。直接调用同一个 tick 时仍共享原 Promise，持久状态和恢复语义不变。

### Q16: 宿主没有 UTF-8 locale 会怎样？
- Dutydeck 会强制其发起的 tmux 客户端使用 UTF-8（`-u`）；即使宿主没有 UTF-8 locale，也能正确识别终端会话，中文等非 ASCII 字符不会因此被显示为下划线。

### Q17: `doctor` 的 `lark.exposure` 报警或显示监听地址未知？
- **报警**：只有非回环无认证、可运行的完全信任机器人、广范围高危用户和弱风控同时出现时，这项才升级为 warn/fail。按报告选择：用 `dutydeck setup --local-only` 收口监听；设置访问密码并重新开启认证；或用报告给出的 `dutydeck settings bot set <appId> permissionMode=ask fullTrustConfirmed=false` 降低权限。保留完全信任时，先 `dutydeck settings bot install-hook <appId>`，再启用 `riskControlMode=enforced` 并缩小高危名单。`off` 下即使配置了高危名单也不会限制执行，`guidance` 也不是强制拦截。单条无效机器人配置只跳过该条并标明数量，其他有效机器人仍参与判定，不会把已有的危险 fail/warn 变成 skip；无效条目本身按「飞书配置」检查修复。
- **地址未知**：socket 激活的 `LISTEN_*` 或 unit `TriggeredBy` 只能证明激活关系，不能证明继承 fd 的实际地址。即使 service 已停止，doctor 也会通过 `TriggeredBy` 找到关联 `.socket`，再核对 `ActiveState=active` 与 `SubState=listening`；查询失败或状态不完整同样按未知处理。此时本项降级为 skip，不会把 `.env` 里的 host 当成实际监听；请核对 `.socket` 的 `ListenStream=` 与服务 `--host` / `--port`，再重跑 `dutydeck doctor`。反向代理、防火墙和端口转发不在这项观测范围内。

### Q18: Claude 守卫超时、读取失败或恢复后提示设置不完整？
- **守卫超时**：只有官方 Claude Code 2.1.295+ 会通过 `onFailure: "block"` 让守卫超时也阻断工具调用。旧版、版本探测失败和未验证分支的受保护轮次照常提交，超时维持原行为；显式拒绝和脚本崩溃仍由 `|| exit 2` 拦截。需要超时阻断时升级官方 Claude Code 并重开会话。
- **恢复后的设置不完整**：真正拉起 Claude 时会记录本次实际设置中的 marker、精确 matcher、command type、`onFailure: "block"` 和当时的能力探测结果。服务重启后的接管只接受这份真实启动写入的 valid launch record：先 `lstat`，只接受 regular file；missing、malformed、字段不合法、不可读、symlink 和 dangling symlink 都拒绝，历史 JSON settings snapshot 不能补救，也不从 `/proc` argv 收养。有效 record 继续恢复，旧版或探测失败的有效 record 只按真实守卫接线核对，不因缺少新版字段单独拒绝。受保护发送因记录缺失或无效而拒绝时，重开会话（飞书发 `/new`）生成完整设置和记录。
- **策略或脚本故障**：会话 ID 为空时由 shell 直接放行，不启动 Node；合法单组件 ID 和规范策略路径下，只有可证明的 `ENOENT` 缺策略才由 shell 快放。异常 ID、超长路径、权限或符号链接等不确定状态进入 Node fail closed，不再把任意 `test` 失败或任意缺策略路径都当成快放。策略未启用或没有未授权匹配时同样放行。文件存在后的读取错误、损坏 JSON、active 计划脚本缺失会拒绝操作。检查 `.dutydeck/security/sessions/` 的文件类型与 JSON、会话私有设置目录和机器负载。错误文本不会回显策略里的敏感值。

### Q19: 如何查看最近服务日志？为什么有些行没有显示？
- 普通 daemon 用 `dutydeck logs`，systemd 用户实例用 `dutydeck logs --unit <unit>`；默认请求最近 50 行，可用 `-n 200` 增加请求行数。带 `--unit` 时先取原始最近 N 行，再过滤疑似秘密，所以可能少于 N 行。命令只取一次快照，不会持续等待新日志。
- 普通行、错误行和多行堆栈都会保留。含疑似 token、密码、凭据或 Authorization 的整行会被过滤，所以原始日志里的这些行不会出现在命令输出中，原始日志不变。
- 如果普通 daemon 日志文件不存在（ENOENT），错误会给出完整路径：前台根命令启动的服务没有这份 daemon 日志，请看启动终端；systemd 托管服务请用 `journalctl --user -u <unit>` 或 `dutydeck logs --unit <unit>` 查看对应 unit 的日志。路径和其他读取错误保持不变。
- 如果提示找不到 `journalctl`，检查 systemd 是否已安装且命令在 PATH 中；提示 unit 不存在或尚无日志时先核对名称，名称正确则说明该 unit 当前没有匹配日志。普通 daemon 不依赖 `journalctl`，不带 `--unit` 即可读取当前 daemon 日志文件。
- 派发、发送或插话遇到 `OPERATION_REVOKED` 或 `DRIVER_STOP_UNVERIFIED` 时，按 `sessionId` 在服务日志中查找 `code` 和 `reason`。撤销原因里的 `code` 表示触发事件，`by` 表示触发组件或方法。同一进程对同一会话、错误码和原因只记一次。驱动、终端后端及停止复核的诊断日志还带 `component`、`location` 和 `error`。

### Q20: `doctor` 的 `terminal.backend` 检查失败？
- 先看失败阶段：找不到命令时装 tmux 或修正 `PATH`；`tmux -V` 失败时检查二进制是否可执行、是否与本机架构匹配；创建或核验私有会话失败时检查临时目录权限和 tmux server 日志。检查只使用独立临时 socket，所有调用带 `-f /dev/null`，`XDG_CONFIG_HOME` 指向私有目录，测试会话只运行受控命令，不读取系统或用户 tmux 配置，也不会连接或结束你的默认 tmux server、自动安装软件。
- setup 的同类预检只读获取 `dutydeck.terminal_backend`，不会为了读取设置而建库、迁移旧库或写控制表；数据库、`configs` 表或键不存在时沿用 tmux 默认值。即使后续工作目录校验失败或用户取消，旧库 schema 也保持不变。
- 只配置 ACP 或已经选择 Herdr 时，tmux 缺失不是致命故障；需要 tmux 的 `pty-cli` 终端 Agent 才依赖这项检查。

### Q21: setup 的飞书收发验证超时或失败？
- 专用确认默认 No。选择 Yes 后先等终端显示一次性 UUID，再在飞书里私聊机器人发送这段验证码；群消息、错误验证码和机器人消息都不算有效入站。
- 有界等待内收到有效私聊后，机器人会回复该消息并携带同一 UUID。「入站通过、出站已发送」只表示飞书接受了回复，仍需在飞书确认收到；回复失败或结果未知时入站仍已通过，但出站未验证。
- 超时表示未收到有效私聊，不会发送任何消息。`--yes`、非交互和 `--json` 不进入该验证。此流程不改变机器人权限，也不持久化用户 open_id。

### Q22: 空闲压缩后，原消息为什么失败或没有发出？
- **上下文不足等明确失败**：终端已经恢复可输入时，原业务消息会继续发送，不需要重发。其他未实测 CLI 会报告不支持主动压缩，也会继续原消息。
- **你中断了任务**：只取消压缩等待，原业务消息不写入；后续消息在终端恢复后照常提交。
- **压缩超过 5 分钟**：Dutydeck 先中断压缩；确认空输入框恢复后按失败处理并继续原业务消息。
- **终端已有 raw write 尚未结束**：自动 compact 会先建立维护栅栏并有界等待，期间新 raw write 不会写入；最终 Enter 前还会再查。维护未写入且没有冲突的超时按未提交处理；但与在途 raw write 冲突时，即使 `/compact` 尚未写入，也可能保留维护 unknown，旧写结算且恢复得到证明前后续输入仍被挡住。raw backend 返回只代表传输结束，必须看到该写之后的新 output revision 并连续静止 500ms，旧 idle 不能解除 unknown。停止、detach 和取消会中断等待，不会自动重发业务正文。
- **提示压缩结果或终端恢复未知**：维护命令可能已经发出，但 Dutydeck 无法证明终端能安全接收下一条输入，所以原消息按“未提交”失败，不会标成“结果未知”，也不会自动重发。后续每次输入都会重新确认终端，确认恢复后正常继续，无需先重建会话；仍无法确认时本次不写入，请稍后重发，持续如此可发 `/new` 开新会话。可打开该会话终端，确认压缩是否结束、是否停在权限或人工确认页；不要并发另开 Claude 接管同一原生会话。

### Q23: Claude 显示 `Removed … invisible character · review and press Enter to send`，任务为什么成了结果未知？
- 新版 Claude 会删掉粘贴里的不可见字符，并拦下第一次 Enter，等人检查。当前 Dutydeck 会在写入前按同一规则清理这些字符，合法 emoji 组合和文字组合序列保留；任务保存的原提示词不变。
- Claude 原生 keyed 输入可能先把 NFD 规范化为 NFC，终端正文与回执的码点和 UTF-8 字节数因此可能变化；Dutydeck 保存的原始任务正文不变，这条 Claude 专属 sanitizer/NFC 路径也不在其他 Agent 上运行，NFD 文件名、哈希或精确码点匹配不能承诺逐字不变。共享 `wrapUntrusted` 的伪造边界 visible-space 变化会影响所有保存/派发调用方，包括其他调用它的 Agent；它只处理“原文不是 marker、经 Claude 清理后才重建”的伪造边界。Dutydeck 自己原有 marker 和伪造边界之外的普通正文不被这条规则改写；未调用 `wrapUntrusted` 的 Agent 和正文不额外处理。
- 如果终端仍停在这条提示，说明输入已经写入但没有确认提交。Dutydeck 不会自动再按 Enter 或重发；打开该会话终端检查内容并人工决定是否按 Enter，不要把同一条消息再发一遍。

### Q24: 为什么 Claude 任务提示“当前输入框不是空白”或写入后结果未知？
- Claude family 的普通长多行输入使用 keyed 单次提交：每个逻辑行按不超过 96 个 UTF-8 字节切块，尽量把路径开头和后续分隔符写在同一块，硬换行以“反斜杠 + Enter”形成 soft-newline，只有最后的 `submitInput()` 是最终 Enter。soft-newline 不是提交，也不使用整段括号粘贴触发 paste-burst 折叠。
- Dutydeck 会等 Claude 屏幕静止后、首个业务字节写入前，再确认屏幕底部是完整的空输入框。普通 `❯`、原生 `Try "…"` 占位提示、底部权限栏和最多两行 statusLine 都可正常输入。上边线可以带会话标题。在 tmux 里，如果 Claude 显示单行灰色提问建议，且光标停在建议文字开头，Dutydeck 可以直接输入新消息。人工草稿、未提交的 `/compact`、slash 菜单或只有历史提示符的画面不算空框。此时任务没有写入，可在终端处理草稿后重发。
- Claude 更新后，底部权限栏可能暂时显示版本号、新功能数量等通知。在 tmux 中输入消息时，Dutydeck 会用同一画面里核实的光标位置和上下边框定位输入框，通知换了文案或暂时消失也能继续输入。没有可靠的光标位置时，只识别已知的底栏格式。提交前仍要核对完整草稿，遇到菜单或确认提示会停止输入。
- Claude Code 2.1.325 在 tmux 中可以使用终端原生光标。Dutydeck 按光标所在列核对输入框末尾，保留实际键入的空格。输入长行时会临时加宽终端，输入框换行重绘时会等待光标稳定再继续。如果首次输入中断时 Claude 尚未创建对话，核对处理后，后续请求可以用原会话 ID 启动终端。启动前会核对原工作目录、Claude 数据目录以及该会话的转录文件确实不存在。结果未知时，恢复卡分别显示提交回执和最近的 Agent 输出。只有用户请求或终端重绘时，卡片显示这一轮没有输出。
- 首个 chunk、软换行或 Enter 一旦已经尝试，之后输入框无法复核或出现外来变化就按结果未知处理，不会自动再按 Enter、清空草稿或重发。请打开终端核对实际内容。tmux 管理端读屏与写入不是原子操作，这项检查不能排除所有其他终端同时写入的竞态。

### Q25: ACP Agent 已退出，为什么报 `ACP_LAUNCHER_CLEANUP_UNKNOWN` 或清理超时？
- 正常下游慢读不是错误，也没有 5 秒截断期限。主 Agent 已退出时，stdout/stderr 尾部会等目的地恢复并完整交付，再按原退出码或信号语义结束；不要因暂停超过 5 秒就重发原任务。
- 只有遗留源描述符或自有进程组退出无法证明时才走有界失败。诊断里的 `sourcesClosed=false` 表示还有后代持有继承的 stdout/stderr；`destinationFlushed=false` 表示异常收尾时目的地尚有未写完数据；`groupExited=false` 表示进程组退出尚未得到证明，三者不再合并成一个 `drained=false`。
- 此时不要删除会话工作区 `.dutydeck/launchers/` 下的 report。内部协议只追加一行 `dutydeck_cleanup_unknown {"sourcesClosed":...,"destinationFlushed":...,"groupExited":...}` 和内部退出码 120；adapter 同时核验精确标记与退出码才把进程树加入待确认收养，普通 exit 1 或没有该精确 report 标记的普通裸 exit 120 都不是 cleanup-unknown。ACP adapter 用保留的 report 收养并停止仍存活的进程树，证明退出后才删除。请检查该 Agent 是否留下后台后代、继承管道或无法探测的进程组；即使 stderr 背压导致 launcher 诊断没有显示，adapter 也会用 `ACP_LAUNCHER_CLEANUP_UNKNOWN` 标识该路径。这些内部标记不是新增任务结果枚举、设置、CLI、数据库字段或外部 launcher 协议。

### Q26: Codex 已显示输入框，为什么仍报“启动尚未就绪”？
- Codex 0.169.0 把 `← for agents · ? for shortcuts` 和警告数量移到独立底栏，旧版 Dutydeck 会误判这块已就绪画面。升级到包含该底栏兼容修复的版本后，确认原任务因“启动尚未就绪”失败，再重新发送；这类失败发生在正文写入前。
- 当前版本识别该底栏时仍要求空输入框及已初始化的模型状态；权限菜单、未发送草稿和运行中画面仍会阻止写入。

### Q27: 机器人说已私信授权，但没收到，或者授权没有完成？

- 没收到私信：先给机器人发一条私聊消息，确认自己在应用的可用范围内，再让它重新执行。
- 提示没有配置可访问的 HTTPS Web 地址：管理员在机器人设置里填写 `webBaseUrl`。
- 飞书登录页报重定向地址错误：把 `<webBaseUrl>/api/credential-authorizations/login/callback` 加到该飞书应用的网页登录重定向地址。外部系统报同类错误时，登记 `<webBaseUrl>/api/credential-authorizations/provider/callback`。
- 提示链接已失效：链接 30 分钟过期、只能用一次，Dutydeck 重启后也会失效。回到原话题让机器人重新执行一次。
- 提示不是发起请求的人：浏览器登录的是另一个飞书账号，换成自己的账号再打开。
- **`CREDENTIAL_APPROVAL_REQUIRED`**：这类操作要指定的人确认，没有执行。等确认人在私聊卡片上处理，批准后会自动继续。**`CREDENTIAL_BOUNDARY_DENIED`**：权限档案没有放行这个外部系统或操作，由管理员调整档案。见[权限档案和按类别确认](plugins.md#credential-approvals)。

### Q28: 提示 Agent 做不到在执行前拦截，或绑定的权限档案不存在？
- **`ROLE_BOUNDARY_UNENFORCEABLE`**：机器人绑定了权限档案或确认规则，但这个 Agent 拦不住其中要求拦的工具，所以没有启动。换成 Claude Code，或按提示为 Codex 安装并信任拦截 Hook。也可以把「Agent 做不到拦截时」改成仍然启动，此时限制只写在提示词里。各 Agent 的情况见[各 Agent 能拦下什么](agents.md#role-enforcement)。
- **`ROLE_PROFILE_MISSING`**：绑定的档案找不到，任务停止执行，不会当作没有限制。在机器人设置或群聊管理里重新选择档案。
- **`ROLE_PROFILE_IN_USE`**：还有机器人或群在用这份档案，先解除绑定再删除。
- **`ROLE_PROFILE_CHANGED`、`ROLE_PROFILE_BINDING_CHANGED`**：你看到的档案或群绑定已被别人改过，没有保存或删除。刷新后按最新内容再操作。

### Q29: 给机器人发语音，提示没能处理？

先确认机器人设置里打开了「语音消息转文字」。没打开时语音只作为附件交给 Agent。打开后按机器人回复的原因处理：

- 没有安装 `ffmpeg`：在运行 Dutydeck 的电脑上安装，并确认守护进程的 `PATH` 能找到它（`systemd` 服务的 `PATH` 可能和终端不同）。`dutydeck doctor` 在开启该设置而当前终端找不到 `ffmpeg` 时会提示。
- 缺少语音识别权限：开通 `speech_to_text:speech` 并发布应用版本。
- 带飞书错误码的识别失败且反复出现：除权限外，确认租户不是飞书免费版。
- 超过 60 秒、没有听出内容、格式无法读取：重新录一条，或直接发文字。

群里的语音没有任何反应时，按 Q1 和[语音消息转文字](lark.md#voice)里的唤醒规则检查。

### Q30: 待办巡检到时间没有动静？ <a id="followup-patrol"></a>

先看「群聊管理」里待办巡检卡片的状态和最近一次结果，或运行 `dutydeck settings followup show <群 ID>`。

- 预览中：负责人还没在私信卡片上点「开始发到群里」。没收到私信时，先给机器人发一条私聊消息，再点「重新预览」。
- 没有变化：和上次相比没有新的事，不会重复发。
- 免打扰、暂停主动通知、外部群或用量用完：恢复后自动继续，不用重新设置。
- 来源读取失败：按提示检查插件是否启用、绑定是否完整、外部系统能否访问。这一次没有提醒任何人。
- 已暂停：负责人退群或失去权限，换一位负责人后保存。
