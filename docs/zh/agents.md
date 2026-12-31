# Agent 配置与权限姿态 <a id="agent-config"></a>

> [← 返回 README](../../README.md) · [全部文档](../../README.md#docs) · [English](../en/agents.md)

Dutydeck 默认优先用终端适配器运行本机已安装的 CLI Agent，新会话的终端后端默认是 `tmux`；同一入口同时支持终端与 ACP 时优先终端。没有可用终端适配器或其命令不可用时，仍按原规则发现 ACP（Agent Client Protocol）入口。已配置的 Herdr 后端、已有会话的协议和权限保持不变；`DUTYDECK_AGENTS_JSON` 显式指定的协议、命令和权限优先。启动时读取 CLI 版本的每组参数最多等待 1.5 秒，超时会强制结束直接探测进程并继续回退，即使该 CLI 忽略 SIGTERM 也不会让配置加载一直等待。

内置 CodeM（`codem`）终端适配器使用显式 `--session` / `--resume` 会话标识，不使用“最近会话”猜测；需要本机已安装 `codem` 命令，权限为 `full-trust` 时追加 `--yolo`。

内置 Kimi（`kimi`）终端适配器在权限为 `full-trust` 时，新建和恢复会话启动前都会在后台异步读一次 `kimi --help`（用与启动 Kimi 相同的清洗后环境，最多等 3 秒；每个命令每个进程只读一次）：帮助里列出 `--auto`（Never Ask）就传 `--auto`，否则（含读取失败或超时）传 `--yolo`。Kimi Code 里 `--yolo` 只放行普通工具调用，高危操作仍会停下等人确认；同样叫 `kimi` 的 Python 版 kimi-cli 没有 `--auto`，在那里 `--yolo` 就是全部放行。

内置 Codex 的 `codex`、`codex-cli` 终端入口及「Codex (ACP)」（`codex-acp`）在发现探测和启动执行进程时，优先遵循显式设置的 `CODEX_PATH`，支持指向 `PATH` 之外的可执行程序；未显式设置时使用 Dutydeck 进程 `PATH` 中的 Codex，沿用用户的登录和配置；升级用户安装的 Codex 后，新启动的进程自动使用新版本。找不到用户安装或显式指定路径的 Codex 时会报错，不使用 ACP 适配器缓存中的版本。

Codex 终端 Agent 会从 `CODEX_HOME/config.toml` 读取 `[profiles.<name>]` 配置，并在 Web 新建任务时提供 profile 选择；选择结果只作用于新会话，未选择时沿用 Agent 默认 profile。profile 名称不会写入 Agent 的环境变量。

本机安装 `traex` 后，Dutydeck 同时提供终端入口 `traex` 和「TRAE (ACP)」（`traex-acp`）。后者通过 `traex acp serve` 连接，需要支持该命令的 Traex 版本；可用于独立的文字优化 Agent，模型以该 Agent 实际返回的列表为准。两个入口沿用本机 Traex 的登录配置，选择 ACP 不会改变已有终端会话。Traex 原生策略可能自动放行工作区内的操作，因此普通 `ask` 会话不保证每个动作都触发 Dutydeck 审批。

直接通过 `traex acp serve` 或 `traecli acp serve` 启动的 `deny-all` 会话还会启用原生只读沙箱，并禁用执行工具及其嵌套调用入口；带 `--yolo` 等跳过沙箱参数的配置会被拒绝。这些限制只作用于该子进程，不改全局配置；其他自定义包装命令的参数保持原样。

普通 relay 提问支持用稳定 `requestId` 跨断线和服务重启查询、续等。`session ask` 将 ID 写到 stderr，可用 `--request-id` 自行指定；`session ask-result <id> --json` 只读历史，`session ask-wait <id>` 只等待原问题，不重发 prompt 或创建新轮。问题、选项、原 task/attempt 和截止时间冻结，最多 24 小时；旧无 ID 请求和原生权限的有限期限不变。只有原轮仍可继续且当前权限有效，wait 才返回答案及退出码 0；原轮已结束、被替换或结果未知时返回 3，历史答案仍不构成执行授权。历史查询会检查当前结果读取权限，续等和答题会重新核验群成员、邮箱白名单及过期的权限事实；权限查询临时失败不会永久取消问题，恢复后可用同一 ID 续等。查询可能刷新权限缓存，但不改变问题、答案或任务执行。ADHD 的结构化确认仍是点击后新轮继续，不能与普通等待互换。命令与退出码见 [CLI 文档](cli.md)。

### Claude 凭据与计划守卫的失败阻断

Dutydeck 自己生成的 Claude 凭据守卫（终端与内置 ACP）和计划守卫（终端）在官方 Claude Code **2.1.295 或更高版本**上带 `onFailure: "block"`：守卫超时或未被脚本内显式拒绝覆盖的执行失败也阻断工具调用。会话 ID 为空时，凭据守卫由 shell 直接放行，不启动 Node；对正常的单组件会话 ID 和已绝对规范化的策略根，策略路径逐级检查，只有之前的祖先均可读、可进入且第一处失败可证明为 `ENOENT` 时才由 shell 快放。含 slash、`..` 等异常会话 ID、超过保守长度的 ID 或路径、异常 policyRoot 和不可证明的 cwd 状态都进入 Node fail closed，不把 `test` 的其他错误当成文件不存在。`EACCES`、`ENOTDIR`、祖先不可读或不可进入、悬空或不可解析的符号链接及其他不确定状态同样进入 Node；Node 只对合法会话 ID 读取时的 `ENOENT` 放行，其他读取或 JSON 解析失败按拒绝处理，不缓存“无策略”结果。计划阶段已启用但守卫脚本缺失同样按拒绝处理。Ask relay、PermissionRequest 和用户自己的 hooks 不增加这个字段。

启动前探测使用与 Agent 相同的清洗后子进程环境，最多 3 秒并按可执行文件身份缓存；内置 ACP launcher 独立探测同一个实际 Claude 可执行文件。旧版、探测失败和 Seed / Relay / Genius 等未验证分支不写这个字段，凭据策略生效或 deny-all 的轮次也照常提交，守卫超时维持原来的放行行为，显式拒绝和脚本崩溃仍由 `|| exit 2` 拦截。每次真正拉起或重拉终端 Claude（包括恢复会话）时，Dutydeck 记录本次实际设置里的守卫 marker、精确 matcher、command type、`onFailure: "block"` 和当时的探测结果；受保护轮次不再探测磁盘 CLI。服务重启后的接管只接受这份真实启动写入的 valid launch record：先 `lstat`，只接受 regular file；missing、malformed、字段不合法、不可读、symlink 和 dangling symlink 都拒绝，不能用历史 JSON settings snapshot 回退，也不从 `/proc` argv 收养。有效 record 继续恢复，旧版或探测失败的有效 record 只按真实守卫接线核对，不因缺少新版字段单独拒绝；需要新记录时请重开会话。磁盘 CLI 后续升降级不改变已运行进程的判定，新启动仍要求 `onFailure: "block"`。`dutydeck doctor` 的默认 Agent 可用性检查会对识别出的旧版官方 Claude Code 给出升级提醒。

## 1. 自定义 Agent (`DUTYDECK_AGENTS_JSON`)

用环境变量 `DUTYDECK_AGENTS_JSON` 注册自定义 Agent。

### 示例：接入 Claude Code（经代理网关）
```json
[
  {
    "id": "ccflash",
    "name": "CCFlash (Claude Code)",
    "protocol": "pty-cli",
    "adapterId": "claude-code",
    "command": "claude",
    "args": ["--settings", "/home/username/.claude/ccflash.settings.json"],
    "model": "claude-sonnet-5-5",
    "permissionMode": "ask"
  }
]
```

配套的 `ccflash.settings.json`：
```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:8320",
    "ANTHROPIC_AUTH_TOKEN": "your-proxy-token"
  }
}
```

只有确认网关部署的真实窗口较小时才修正窗口。自 Claude Code 2.1.323 起，未识别 alias 可能按 1M 处理，不要给所有网关统一设置 200K。以下片段可按各自前提并入上面的 Agent 对象。

未识别、不以 `claude-` 开头、且模型 ID 任意位置都不含 `[1m]` 标记（不区分大小写）的 200K alias，可以单独使用 `CLAUDE_CODE_MAX_CONTEXT_TOKENS`：

```json
{"model":"gateway-alias-200k","env":{"CLAUDE_CODE_MAX_CONTEXT_TOKENS":"200000"}}
```

当前 Claude Code 已能识别模型、但这个网关部署实际只接受 200K 时，改用自动压缩窗口；这不表示该模型的官方窗口就是 200K：

```json
{"model":"claude-sonnet-5-5","env":{"CLAUDE_CODE_AUTO_COMPACT_WINDOW":"200000"}}
```

两例的 `env` 都配置在 Agent 范围，而不是只对片段中写出的 `model` 生效：第一例的覆盖会影响这个 Agent 选用的每个符合上述条件的模型 ID。自动压缩要求只属于第二例；第二例必须保持自动压缩启用，已通过 `DISABLE_AUTO_COMPACT=1` 等设置禁用自动压缩时，这个窗口变量不会重新启用或代替自动压缩。

适用范围见官方 [model-config](https://code.claude.com/docs/en/model-config#correct-the-window-for-a-gateway-or-custom-model-id)。对任何以 `claude-` 开头的自定义或未识别 ID，必须先查官方 `CLAUDE_CODE_MAX_CONTEXT_TOKENS` 适用表，不能套用第一例；其中 `claude-sonnet-latest` 在未识别且模型 ID 任意位置不含 `[1m]`（不区分大小写）时，单独使用该变量要求 Claude Code 2.1.324 或更高版本。`[1m]` 有专门规则，模型 ID 任意位置含有该标记（不区分大小写）时不能套用第一例；不建议用 `DISABLE_COMPACT` 解决窗口不一致。修改 `DUTYDECK_AGENTS_JSON` 后，先按部署方式重启对应的 Dutydeck 实例加载新配置，再新起 Claude 终端进程；只新起终端而不重启实例仍会使用旧配置，已经运行的进程也不会因此改变。重启后新起的终端会应用环境变化，但已有 Dutydeck 会话仍保留其保存的模型；如果模型也要变更，请用目标模型新建 Dutydeck 会话，或在支持切换的现有会话里显式切换模型。

> **最佳实践**：
> - 用 `--settings` 指定独立配置文件，避免多任务并发时改动全局 `~/.claude/settings.json`。
> - `command` 必须是二进制的绝对路径或 `PATH` 里的可执行程序，不能用 shell alias。
> - `command` 找不到的 Agent **不会被登记**。`dutydeck doctor` 会报 fail 并点名这个 Agent 和命令，daemon 启动日志也会告警。
> - 默认的 tmux 后端下，Agent 配置里的 `env.PATH`（包括空串）会原样作为 Agent 进程的 `PATH`，`command` 只写命令名时也在这个 `PATH` 里查找；是否登记仍按 Dutydeck 服务自己的 `PATH` 判断。自定义 `PATH` 时要包含 `command` 所在目录，或把 `command` 写成绝对路径，否则 Agent 能登记却启动失败。
> - Agent 进程不继承 Dutydeck 自己的服务配置：大写 `DUTYDECK_*` 变量（如 `DUTYDECK_AGENTS_JSON`、`DUTYDECK_DATABASE_URL`、`DUTYDECK_INSTANCES_JSON`）和飞书应用密钥都会被去掉，只保留 `DUTYDECK_DAEMON_DIR`、`DUTYDECK_BOT_APP_ID`，让 Agent 里执行的 `dutydeck` 命令仍指向所在实例。服务环境里的通用供应商变量（如 `OPENAI_API_KEY`）照常继承；要给各 Agent 分开账号，写在各自的 `env` 里，它始终生效。
> - ACP 会话把会话记录和启动环境放在会话工作目录的 `.dutydeck/` 下。Dutydeck 按仅本人可读创建（目录 `0700`、会话文件 `0600`，已有的在下次使用时收紧），并写入内容为 `*` 的 `.dutydeck/.gitignore`，在该工作区执行 `git add -A` 不会带上会话凭据。
> - 内置 ACP Claude 启动器不读取工作区的 `.env`、`.env.local`。用户 `~/.claude/settings.json` 和项目 `.claude/settings.json`、`settings.local.json` 里的 `env` 照常生效，但项目文件里改变进程加载方式或实际执行程序的变量（`NODE_OPTIONS`、`NODE_PATH`、`PATH`、`SHELL`、`BASH_ENV`、`ENV`、`LD_*`、`DYLD_*`、`*_EXECUTABLE`、`CLAUDE_CONFIG_DIR`、`DUTYDECK_*`）不取；这类值写在服务环境或 Agent 的 `env` 里。
> - `DUTYDECK_AGENTS_JSON` 写错（JSON 语法或字段）时，报错会点名这个变量。

### 示例：接入标准 ACP Agent
```json
[
  {
    "id": "custom-acp",
    "name": "My Custom ACP",
    "protocol": "acp",
    "command": "/usr/local/bin/my-acp-agent",
    "args": ["serve"],
    "permissionMode": "ask"
  }
]
```

`timeout` 以秒为单位，默认 `600`，必须能精确换算为 1–2147483647 的整数毫秒（即 `0.001`–`2147483.647` 秒）。ACP Agent 一轮超时后如果一直不回应取消，从超时起过了 `timeout` 与 60 秒中较长的一段，系统会结束这个会话卡住的 Agent 进程（包括经 `npx`、shell 等包装启动的实际 Agent 进程），不影响其他会话。Agent 卡住时用户显式停止会话，等取消最多 10 秒，之后同样结束 Agent 进程，停止不会一直挂着。上一轮仍记为结果未知、不重发，按原规则等人确认；在此之前确认不了，因为 Agent 还没停下。期间发出、正在等的消息不会发给 Agent，会话里说明原因并提示直接重发。之后的消息会自动拉起新的 Agent 进程，按原会话记录接回；接不上时按现有的会话恢复规则处理。模型目录的备用 CLI 探测使用该 Agent 实际配置的直接 CLI 可执行路径、清洗后的 `env` 和 `cwd`，只透传已支持的全局选项（带值选项须分开参数和值）。其他启动参数、等号形式或包装命令不执行备用探测，保留配置中的默认模型，不替换成宿主命令。中断 ACP 轮次后，原轮尚未返回的权限策略或正则检查只按已取消处理，不会在新轮次登记旧审批，也不会阻挡新轮次的空闲超时；原生 RPC 的取消结果不变。

### 终端任务状态与恢复

恢复时找不到工作目录，会话会回到恢复前的状态。目录恢复后再执行恢复。会话恢复、重启或空闲回收后再停止，正在执行的任务按提交和回执记录结算。Codex 报告本轮结束后，后续记录不会再改写本轮结果。

手动中断 ACP 任务后，若 10 秒内仍未收到取消确认，Dutydeck 会结束卡住的 Agent 进程，保留未知结果。

Codex 终端模式在每次发送前核对空输入框，粘贴后再次核对仍是本次内容才按回车。判断依据是屏幕上那一行确实是空输入框，底栏出现没见过的文字只记日志，不再当成没启动好；目录信任页、hooks 审核页、登录页、升级提示、菜单、加载中和未发送的草稿仍会拦下。启动 30 秒还没就绪、屏幕是空白、加载中或认不出时，自动重启一次终端再试（只在这条消息一个字都还没写进去、也没有人在终端里操作过时才重启）；仍不行就报「启动尚未就绪（最后屏幕：X），这条消息没有执行」，并写明该做什么。TraeX 用同一套判断。遇到弹窗、残留草稿或输入框未就绪时，若提示「未写入」，可在终端处理后重试。若提示「提交结果未知」，终端保留现场，请先打开终端核对，再决定是否重发。任务是否完成仍以执行回执为准。

Claude Code 终端会话优先使用 OSC 7501 状态信号判断忙碌、等待审批和完成；信号不可用时自动回退到屏幕识别，后续有效信号可重新接管；与本轮输入绑定、且写在最新忙态信号之后的原生终态（包括守护进程重启接回的轮次），或真实审批已裁决时，可解除丢失信号留下的忙态。

终端里的 Claude Code 支持把消息送进正在执行的这一轮（`/steer`、排队卡上的「插进当前这一轮」和 Web 插话）。Dutydeck 以 Claude 会话记录里的接收记录确认送达，不看屏幕文字。如果这一轮恰好在送达时结束，Claude 接着处理这条消息产生的回复和用量仍算在当前任务里；有人直接在终端里手打、之后单独执行的一轮不算。消息已进入 Claude 的队列、但到这一轮结束都没有执行时，过程卡和 Web 时间线会写明是哪一条，请重发，Dutydeck 不自动重发。服务重启后认不出终端里新开始的那条输入是不是插话时，任务按结果未知收尾。输入框里有别人没发出的草稿、Claude 自己的队列里还有没处理的消息、正在显示确认对话框或正在压缩上下文时不会写入，消息留在 Dutydeck 的队列。写入后找不到接收记录时，结果标为未知，不会自动重发。其他终端 Agent 暂不支持，消息照常排队。
Claude family 在 tmux、Herdr 和裸 PTY 上统一使用 keyed 输入：每个逻辑行按不超过 96 个 UTF-8 字节切块，不切断 Unicode 码位。写到路径或斜杠命令时，只要首段和后一个字符能放进同一块，就一起键入，避免 Claude 在路径写到一半时显示命令补全。普通长多行中的硬换行以“反斜杠 + Enter”构成 soft-newline，只有末尾显式 `submitInput()` 才是本轮最终 Enter，不使用整段括号粘贴触发 paste-burst 折叠。最终 Enter 必须看到本次 Dutydeck 写入的完整草稿，普通空格、tab 和硬换行都是正文；任意 prefix/suffix、空串或 `[Pasted text #N]` 外形都不能授权提交。首个业务字节之前的人工草稿、slash 菜单、权限/信任页或读屏失败属于 not-written，处理后可重试；写到一半核对不上、而最后一次 Enter 确定还没发出时，官方 Claude Code 会话会先核实输入框里只有本条消息的内容、转录里没有多出用户输入，再按一次 Ctrl-C 清空并自动重写一次；第二次仍写不完整就清空并按未写入失败，可以直接重发。草稿里有别人键入的字、画面显示 Claude 正在执行、清空后看不到空输入框，或最后的 Enter 已经发出时，都不清空、不重发，仍为 unknown。
官方 Claude Code 2.1.201 及以上的终端会话，启动进程时（新建、续接、分叉都算）把会话内固定不变的说明写进会话私有目录的文件（权限 0600），用 `--append-system-prompt-file` 交给 Claude 作为系统提示：首轮路由说明、机器人身份、角色、群长期指令、预注入 Prompt、飞书结果说明、ADHD 模式、命令与工具目录及规则、收尾报告和 Herdr 说明。普通飞书消息新建会话时，包括 `/new` 后的第一条消息，等首个任务登记后再启动 Claude，首次启动就能带上固定说明。其他入口如果已经启动了进程、对话仍为空且缺少固定说明，首轮提交前会带上说明重新启动一次，日志记「启动时的系统提示缺少本轮固定说明，首轮提交前重新启动进程」。之后每轮只键入内容变了的固定说明和每轮内容：带本轮凭证的命令行、按发送人变化的安全策略、记忆、群上下文、项目记忆、定时结果、交付方式和用户请求；会话指纹仍随首轮键入。会话中途改了设置，改过的那块会在下一轮照常键入并以消息为准。带 `--system-prompt-snapshot` 的版本续接或分叉时追加 `--system-prompt-snapshot off`，否则 Claude 会沿用对话首轮记下的旧系统提示。Seed、Relay、其他 Agent、探测不到版本的 Claude，以及服务重启后接管的、启动时没有记录这些说明的旧进程，都照旧把全部内容键入。
官方 Claude Code 2.1.295 及以上的终端会话，每轮只键入用户请求（前面固定有一行 `[用户请求]`）和首轮的会话指纹。其余每轮内容（凭证命令行、安全策略、记忆、群上下文、引用、附件说明、插件附加的内容等）写进会话私有目录的一次性文件（权限 0600，10 分钟过期），由启动时挂上的 `UserPromptSubmit` 钩子在 Claude 收到这条消息时作为附加上下文交给模型。钩子按正文摘要取材料：在终端里手打的消息、Claude 自己发起的轮次和其他会话都拿不到。材料按每段不超过 9,000 字符切开，最多 8 段，避开 Claude 对单个钩子 10,000 字符的限制；群消息和引用保留原来的不可信标记；每段开头写明来源，并说明群消息、引用、记忆、自动化结果和插件附加的内容是他人写下的资料，切在资料中间时下一段会再注明。Dutydeck 会在 Claude 的会话记录里核对每段材料都已附上：钩子出错或超时时 Claude 不执行这条消息，Dutydeck 清空输入框后改为全部键入重发一次，这个进程之后也都全部键入；如果发现 Claude 缺材料、或带着别的消息的材料就开始执行，会请求中断并按结果未知处理。最后一次 Enter 发出后服务恰好退出而终端保留时，材料也留着，Claude 照常取用；服务重启后接回这一轮，用同样的标准核对材料，90 秒内看不到 Claude 收到消息也按结果未知处理。没取走的材料在后一条带材料的消息送达、终端结束或过期后重启时清理。你自己配置的 `UserPromptSubmit` 钩子拦下消息时按未写入失败，不自动重发。低于 2.1.295、设置里关掉了钩子（如 `disableAllHooks`）、材料超过 8 段，以及升级前启动的旧进程，都照旧全部键入。
每次写入都记一条 info 日志「终端提示词已写入」：键入字节数 `bytes`、行数、写入次数、总耗时 `durationMs`，其中等待 `waitMs`、核对输入框 `checkMs`、写入 `writeMs`，以及钩子材料的字节数 `contextBytes` 和段数 `contextParts`，清空后重写过的带 `retyped`；不含正文。任务时间线的提示词组装记录列出走了系统提示的块（类型、摘要、字符数）和钩子材料的段数、字符数、摘要。
Claude 自身可能先做 NFC，因此终端正文与原生回执的码点数量和 UTF-8 字节数可能变化；Dutydeck 存储的原始任务正文不变，这条 Claude 专属 sanitizer/NFC 路径也不在其他 Agent 上运行，NFD 文件名、哈希和精确码点匹配不能承诺逐字不变。共享 `wrapUntrusted` 的伪造边界 visible-space 变化会影响所有保存/派发调用方，包括其他调用它的 Agent；它只对“原文不是 marker、经 Claude 清理后才重建”的伪造 `UNTRUSTED_DATA` 边界插入可见空格。Dutydeck 自己原有 marker 和伪造边界之外的普通正文不被这条规则改写；未调用 `wrapUntrusted` 的 Agent 和正文不额外处理。该字符串保护不宣称模型一定会服从或已经遭到利用。

Claude 家族终端沿用机器人的 `idleCompactEnabled` / `idleCompactHours` 设置：会话达到空闲阈值后，下一条消息先以维护输入执行原生 `/compact`，再提交这条消息。维护输入不创建业务轮次，也不产生业务 `completed`。写入前、转写追平后和最终按键前都会检查空输入框、后台工作、权限 Hook、待回答问题与人工等待；业务提交和另一次压缩不能同时取得终端所有权。

主动压缩成功必须同时看到本次 `/compact` 的原生输入回执、同一原生会话的手动压缩边界，以及输入 `promptId` 和边界 UUID 都对得上的压缩摘要；旧记录、自动压缩、其他会话或后续业务轮次都不能顶替。已实测 Claude Code 2.1.220 的记录格式。明确失败（包括上下文不足）和未实测的非 Claude CLI 会继续原业务消息，非 Claude CLI 不会写入 `/compact`。取消只中断维护等待，原业务消息不写入；超时最多等 5 分钟，先中断压缩，确认输入框恢复后按失败继续原业务消息。若维护已经发出而终端恢复无法证明，原消息按“未提交”失败，不能把它当作普通的“结果未知”自动重发。之后每次发送或再次压缩都会重新确认当前终端，确认恢复后该次操作正常继续；仍无法确认时本次不写入，可稍后重发，持续如此可发 `/new` 开新会话。
严格提交捕获通常要求明确的反显硬件光标、光标后仅有终端 padding 且 ANSI/plain 文本一致。唯一例外是精确原生 `/compact` 菜单会隐藏硬件光标：严格捕获返回空时，另一次新鲜普通 tmux capture 必须完整匹配精确底部 palette，或 Claude 2.1.295 的对齐 `/compact` + `/autocompact` 菜单与下方自有 `/compact` composer，writer 与最终 Enter 才接受该证据。普通 `/compact` composer、普通业务草稿、Herdr 和其他 Agent 不使用这个窄例外，也没有 alternate-screen 授权通道。
compact 与 Dutydeck raw terminal write 互斥。即使在 `/compact` 写入前，与在途 raw write 冲突也可能保留维护 unknown；必须等旧写结算、看到该写之后的新 output revision 并连续静止 500ms，不能用旧 idle 解除。极端反复超时或取消导致 compact 证据容量耗尽时需要 `/new` 开新会话，不会自动重发或丢弃旧证据。

终端模式（`pty-cli`）CLI 空闲时自行退出后，下一条任务会先确认旧进程已退出并退役，再按既有原生会话恢复规则重建终端；无法确认安全恢复时，该任务会以“未提交”失败。已提交但结果未知的任务仍需核对，不自动重发。

Unix PTY 在退出关闭读端前最多补读 1 MiB 尾部数据，保留 UTF-8 解码、暂停/恢复和先输出后退出的顺序；直接终端与 pane 中继使用同一实现。CLI 打印最后几行后立即退出时，轮次和待确认输入回执会立即取消，Driver 还会等终端渲染队列排空，再保存最后一张有变化的 `raw_terminal` 快照，然后清理退出接线；任务错误收尾、显式停止与服务关闭会让驱动排空和事件落库共用一段有界等待，把这份尾部写入原 task/attempt 后再撤销对应生命周期，不把尾帧交给后续任务；服务关闭期间仍拒绝新任务。无法在有界等待内完成时，停止会报错，迟到事件仍按原代数隔离；旧后端退出不能写入替换后端的状态。此退出路径已在 Linux / Node 22 验证，macOS 尚未验证，Windows 沿用原实现。

Claude Code 日志已显示支持整轮结束标记（`turn_duration`）时，分块回答会等该标记再结束，保留同轮后续文本、Stop hook 收尾和晚到错误；没有该标记的旧格式保留兼容收尾。调用 Skill 工具产生的工具上下文不会被误判为新的用户输入，Skill 调用结束后的最终答案和任务完成事件正常交付。

Claude Code 在 Linux 上提供可核验的原生 PID 状态时，Dutydeck 会跟随同一已验证进程在 `/clear`、`/resume` 或 `/branch` 后切换采集来源，并持久保存新的恢复身份；新文件中的已有历史不重复投递。执行中的轮次遇到来源切换会进入“结果未知”，需走既有人工核对入口，不自动重发。空文件或只有元数据的新文件不作为冷恢复目标，也不会因此退回切换前的旧上下文。缺少进程出生标识等字段的旧版 CLI，以及 macOS，继续使用既有 marker 归属路径，不承诺跟随原生切换。

Linux 上，原生 PID 状态缺失或暂时无法核验时仍按既有 marker 采集；这类情况或最新会话身份尚未确认写入数据库时，自动空闲清理和正常服务关闭会保留原终端。只有能完整核实为原会话进程、已确认空闲且为 `full-trust`，并且没有未决任务、权限等待或后台任务的 tmux 终端可自动重新接管；其余保持阻塞，等待人工确认。

自动空闲清理关闭终端后，最多等 10 秒确认原进程都已退出（Claude 终端外层的状态转发进程会随 Claude 一起退出）。仍没能确认时，服务日志记一条告警，发给这个会话的消息直接报“停止受阻”（`DRIVER_STOP_UNVERIFIED`），不会排进队列不动；后台 45 秒后复核，每次复核先核实上次停止留下的退出证明，核实不了才再停一次终端，之后间隔加倍、最长 30 分钟一次，确认退出后自动恢复，不用重启或手动回收；复核不会取消排队中的消息、不会中止正在跑的验证，复核期间新消息同样报“停止受阻”；第一次复核仍未通过时在会话里提醒一次（飞书会话发到原话题）。驱动报告进程退出根本无法核实时（例如看不到进程表），不再自动复核，只提醒一次请管理员核对，期间新消息照常排队，等恢复流程解除后执行。原生会话一直确认不了的终端（比如卡在启动确认框），闲置超过释放阈值再加 18 小时后照常回收并记一条告警；原生记录留在磁盘上，回收只结束进程。服务启动时，某个会话保存的工作目录不在了（比如 worktree 被删），只跳过这个会话并在日志和会话里记下原因，其他会话照常恢复。

终端 Agent 正在跑构建、测试或 git、不停起短命子进程时，停止、删除和空闲回收照样能结束它的 tmux 会话，并把这期间出现的子进程一起纳入退出确认；启动或接回时没取到终端身份的，停止时会补取。停止本身失败（没能结束终端）时，会话的“停止受阻”原因写明失败原因，再次停止会重试。tmux 的 socket 文件被删（例如 /tmp 定期清理）而 Agent 进程还在时，不再误判 Agent 已退出。Agent 子进程不再继承 Dutydeck 所在 tmux pane 的 `TMUX`、`TMUX_PANE`（在 Agent 配置的 `env` 里显式写的保留），Agent 里的 tmux 命令不会打到你自己的 pane。停止时用的 tmux 与启动时相同，都是服务 `PATH` 里找到的 `tmux`，不再固定为 `/usr/bin/tmux`；退出确认依赖 Linux 的 `/proc`，其他系统上停止 tmux 会话会受阻，原因为 `LEGACY_TMUX_PLATFORM_UNSUPPORTED`。退出确认里记下的进程在 tmux 会话结束后还活着（例如 `nohup` / `setsid` 起的后台任务，或忽略挂断信号的进程）时，停止会在确认原会话已不存在后，依次给它们发 SIGTERM 和 SIGKILL，间隔约 2 秒；没记下的进程一概不发信号，发完仍不退出的，停止照旧记为退出未确认。Linux 下，只有完整原身份重新核验一致时，Z/X 状态的进程表项才按已经退出处理；停止最终报错前还会再完整核验一次，替换会话或身份不明仍然受阻。

会话的 Agent 被空闲回收或服务重启后，下一条消息会重新拉起 Agent；新建会话时第一次拉起也一样。这次拉起失败时，这条消息报失败并带出原因，Dutydeck 随即确认启动到一半的进程已经退出：确认了，下一条消息照常重新拉起；确认不了，按上面同样的规则后台复核，期间新消息直接报“停止受阻”并说明后台会自动恢复，不会静默排队。拉起过程中用户显式停止或重启会话时，进程由那次停止处理，不排这个复核。

在 Web 会话里切换模型或思考强度时，会先对照 Agent 公布的可选值（与飞书 `/model`、`/effort` 同一份列表）；值不在列表里直接报错，配置没有改动。Agent 在调用前明确拒绝某个值时，会话照常可用；只有切换结果说不准（比如 Agent 已收到请求但没有确认）时，会话才记为配置未知并拒绝新消息，报错里写明用 `dutydeck recovery restore-configuration` 恢复。

Codex 在同一原生会话切换日志文件时，会校验会话归属、读完旧文件的完整记录，再接续新文件；复制的历史不会重复投递，其他会话的文件不会被接入。

Codex 和 TraeX 恢复原生会话时，只使用能确认属于当前会话的记录；继承的上下文不足以证明归属时会拒绝恢复，避免续接其他会话。全局 history 超过有界读取窗口时，窗口内某原生会话的第一条可见记录不算它的首次提交；必须还有符合目录与归属规则的 rollout 等可靠证据，证据不足就拒绝选择，不能用兄弟会话后来引用的 marker 覆盖正确 rollout。Codex 会话空闲释放后，下一轮会恢复已验证的原生上下文。

Codex 和 TraeX 终端任务按当前原生轮次的成功、失败或取消事件结算，部分回答不抵消随后出现的失败；取消记为中断。Codex 和 TraeX 恢复中的轮次即使尚无正文输出，只要确认了对应输入和失败或取消终态，也会按该终态结束。TraeX 可读取含大型模型目录的会话元数据，正常接收最终回答并结束任务；恢复会先读完同一会话的旧日志段，再读取新段；新版 canonical 记录保留过程、输入回执和最终回答，并去除镜像重复。

TraeX 用完整终端画面区分忙碌与就绪，兼容独立一行的快捷键页脚；正文或草稿里的状态引用不作为活动页脚。Codex 支持 `›` / `»` 输入提示、仅显示模型与每周剩余额度的状态栏，以及带推理档、`fast` 和路径的 GPT 状态栏，信任和更新菜单不视为输入就绪。Cursor 普通输入只发一次 Enter，保留多行输入和普通任务排队；不附带空输入的第二次控制动作。Claude Code、Seed、Relay 的空输入框可被识别为空闲，以便继续处理待确认任务的恢复操作；支持空输入框与权限模式栏之间最多两行自定义 `statusLine`，恢复会话后也能提交首条消息。
TraeX 在粘贴前发现未就绪 composer、原生追问或读屏失败时，提示词尚未写入，终端处理后可以重试。粘贴后、最终 Enter 前发现目录信任、hooks review、Question、其他编号菜单、外来草稿或未知控制行时，Dutydeck 不按 Enter，但已粘贴内容结果未知；先检查该会话终端和执行记录，不要直接重发。
TraeX 最终 Enter 前会把本次完整草稿按确定的终端显示形态逐行核对：实测 0.213.1-alpha.1 将每个 tab 显示为一个空格，其他字符和语义空白仍须精确一致，不会裁剪终端草稿或接受 prefix/suffix。提交后，TraeX 原生用户记录会删除开头连续的空格/tab；Dutydeck 的 TraeX 专属回执仅在同一原生会话与水线内接受这一规范化，且剩余正文必须非空并逐字一致。因此模型不保证看到逐字保留的原前缀，其他正文不变。

Codex 当前父轮明确启动的直接子任务若报告额度耗尽或请求限流，Web 和飞书进度记录会显示固定诊断，不展示上游错误原文。父任务继续；Dutydeck 不因该诊断自动重试或切换账号。这是有界的尽力观察，恢复前已启动的子任务不会补报；TraeX 尚未启用此诊断。

Claude 的后台 Agent、Bash 和 Monitor 按原生任务 ID 单独计数。主轮已有明确回答、且 CLI 没有继续等待子任务时可以完成，后台任务继续运行；旧版 pending 计数和明确的 Waiting 画面仍等待合并结果。晚到通知保留原输入归属，不成为下一轮回答。重启会重建后台状态，非持久 Monitor 按 CLI 期限到期；`/clear` 后旧日志仅用于核对已知后台任务的停止通知。Claude 在已知项目 memory 目录成功执行 Write/Edit 后，最终结果保留同轮正文和后记；普通业务文件或 Bash 命令不触发此规则。
后台通知无法唯一归属、正文或记录证据有歧义时，任务继续保持运行中，Dutydeck 不猜测完成；旧版缺 tool-use-id 的通知只在 task 已知且候选唯一时兼容。

Codex 明确报告模型容量已满、且本次没有业务工具或权限调用时，最多自动续跑两次，分别等待 30 秒和 90 秒，每次单独记录执行 attempt。停止或新输入取消尚未提交的续跑；每次提交重新检查原请求者的当前权限，重启保留等待时间和取消状态。提交或完成结果未知时不自动重放；429、额度、鉴权和普通服务端错误不属于模型容量错误，额度和限流的处理见 [lark.md](lark.md) 的「额度恢复后自动继续」。多步骤工作会等待这条已核验的自动重试链，成功后继续下游步骤；人工另行重跑的结果不会被自动认领。

Codex 显示可识别的模型迁移菜单时，Dutydeck 只选 “Use existing model”，再等待输入框；选中行或菜单不明确时留给人工处理。终端采集 socket 支持较长或非 ASCII 的临时目录路径。

Kiro 3.x 未验证：Kiro 3.0.0 发布说明称 Kiro CLI 已改为单个独立的 `kiro-cli` 二进制（[CLI changelog](https://kiro.dev/changelog/cli/)），没有说明是否仍提供 `kiro-cli-chat`。内置 Kiro ACP 只在找到 `kiro-cli-chat` 时登记，终端模式（`kiro-cli chat`）不受影响。

不要在 Dutydeck 里打开 Claude 的 `CLAUDE_CODE_RETRY_WATCHDOG`：它等额度重置时没有输出、进程 CPU 也不活跃，会被终端任务的空闲超时（Agent 的 `timeout`，默认 600 秒）当作卡死结束。

Claude Code 2.1.234 起，用 claude.ai 订阅登录时撞到额度上限，默认会在原会话等到额度重置，再自己继续被打断的那一轮（设置项 `autoContinueAtUsageLimit`；走网关或 API key 时没有这个行为）。Dutydeck 不改这个设置；你在飞书结果卡上点「额度恢复后自动继续」后，Dutydeck 会先结束这个空闲的 Claude 进程（会话和上下文保留），到时只由 Dutydeck 续一次，不会各做一遍。撞额度的那一轮照常按失败结束；报错带重置时间时，提示建议重置后在原话题回复「继续」，不要重发原消息，飞书结果卡上也不给「重试」按钮。回复「继续」是让它接着已有进度做，而不是按原请求重来；没有续跑时（走网关、续跑被取消），「继续」也能接着做。Claude 自己续跑的输出目前只在 Web 会话页显示为后台任务结果，飞书话题里看不到；它不算进任何一轮。想让结果回到原话题，用结果卡上的「额度恢复后自动继续」。例外是续跑进行中你又发了消息：Claude 会把这条消息插进正在续跑的那一轮，这一轮的结果里可能带着续跑的回答。不想自动续跑，在你自己的 `~/.claude/settings.json` 里写 `"autoContinueAtUsageLimit": false`。机器人配了兜底 Agent 时，因 Claude 限流或额度耗尽切换到兜底，会先停掉原 Claude 会话，免得它在额度重置后把同一请求再做一遍；原会话没能确认停止，或等它停下期间话题里来了新消息、有人取消，都不切换，结果卡上会注明；原会话已停时这张卡不再提示回复「继续」，也没有「重试」按钮，需要时重新发送原消息。

Claude Code / Seed / Relay / Genius 的终端默认带 `CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND=1`：Claude 2.1.319 起会把 MCP 服务以 task 方式运行的工具调用转到后台，结果不再归本轮；设了这个变量，MCP 工具结果留在本轮里，长时间的 MCP 调用会一直占着这一轮。要恢复转后台，在 Agent env 里设 `CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND=0`；`~/.claude/settings.json` 的 `env` 里的同名值也优先于这个默认值。旧版 Claude 不认这个变量；已经在跑的终端要重新拉起才会带上。

机器人把 `claudeAutoMemory` 设为 `off` 后，它的群聊会话里新拉起的 Claude 进程带 `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`（Claude Code / Seed / Relay / Genius 终端和内置的 ACP Claude；范围见 [features.md](features.md)）。它和上面的默认值在同一层：Agent env、`~/.claude/settings.json` 或项目 `.claude/settings.json` 的 `env` 里显式设了同名变量时以用户的值为准（`0` / `false` 会强制打开 auto memory）。Claude 设置里的 `autoMemoryEnabled: true` 压不过这个变量，要在某个 Agent 上保留 auto memory，请把机器人设置改回 `inherit`。开关只有这一个设置，不要靠给 Agent 加大写 env 来切换：ACP Agent 原本没有大写 env 时，加上后启动方式会从直接启动改为 launcher，该 Agent 已有的持久化 ACP 会话恢复时会报身份冲突。切换设置不会重建已有会话：终端和 ACP（受控与本地会话都一样）都在下次拉起 Claude 进程时生效并续接原会话，已经在跑的进程不受影响。

不要在 Agent env 或 `~/.claude/settings.json` 的 `env` 里打开 `CLAUDE_CODE_RESUME_INTERRUPTED_TURN`：Claude 恢复会话时会自己重跑被中断的那一轮，绕过 Dutydeck「结果未知不自动重发」。

`CLAUDE_CODE_MAX_OUTPUT_TOKENS` 限制 Claude Code 大多数请求的单次输出 token 上限。当前官方[环境变量参考](https://code.claude.com/docs/en/env-vars)写明：已识别模型的默认值与上限随模型而异，设置值超过模型上限时 Claude Code 会把它压到该上限；对 Claude Code 无法识别的模型 ID，默认是 32000、上限是 128000。这些数值随版本和模型变化，下面的 `64000` 只是占位示例，配置前以所用版本的官方文档为准。不同版本对「`max_tokens` 撞限后是否自动重试」的行为也有变化：2.1.329 曾移除 2.1.326 引入的撞限自动重试（同条说明建议网关模型输出更小时改用本变量），2.1.330 已回退这一移除；如果依赖撞限后的自动续跑，以所用版本的 [CHANGELOG](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md) 为准，不要按某个旧版本的行为预设。终端会话里，Claude 自动续写几次后仍撞上限时，这一轮按失败结算，并提示内容不完整、可以回复「继续」接着写。

在 Dutydeck 里，这个变量要配在 Agent 对象的 `env` 中，随 `DUTYDECK_AGENTS_JSON` 的 Agent 配置分发；只在 Dutydeck 服务进程的 shell 环境（daemon 或 systemd 的环境配置）里设置，不会传到终端 Agent。终端（PTY）路径启动 Agent 时使用清洗后的子进程环境：清洗会删除服务继承环境里所有 `ANTHROPIC_*` 与 `CLAUDE_*` 变量，然后再合并该 Agent 配置的 `env`。于是服务进程继承的 `CLAUDE_CODE_MAX_OUTPUT_TOKENS` 会被剥掉，写在 Agent `env` 里的值才存活并传给 Claude。把下面的对象作为 `DUTYDECK_AGENTS_JSON` 数组中的一个 Claude Agent，或把其中的 `env` 并入已有的 Claude Agent 对象：

```json
{"id":"claude-code","name":"Claude Code","command":"claude","env":{"CLAUDE_CODE_MAX_OUTPUT_TOKENS":"64000"}}
```

示例中的 `64000` 是占位值，按所用模型或网关实际接受的输出上限填写。修改 `DUTYDECK_AGENTS_JSON` 后，按本节前面的说明重启对应的 Dutydeck 实例并新起 Claude 进程才会加载，已经运行的进程不受影响。Claude 自身的 `~/.claude/settings.json` 与项目 `.claude/settings.json` 的 `env` 也由 Claude 读取（见上文最佳实践），但 Agent `env` 能随 Agent 配置分发、按 Agent 分别设置，是 Dutydeck 下的推荐位置。ACP 路径不做这套 `CLAUDE_*`/`ANTHROPIC_*` 剥离，服务进程继承的同名变量在 ACP 下可能直接生效；仍统一推荐配在 Agent `env`，保证 PTY 与 ACP 两条路径行为一致。这与前面 `CLAUDE_CODE_MAX_CONTEXT_TOKENS` 窗口变量的片段配法，以及「要给各 Agent 分开账号，写在各自的 `env` 里，它始终生效」是同一条规则。

### 导入本机终端会话 <a id="import-terminal-sessions"></a>

你在自己的终端里用 Claude Code 或 Codex 开过的会话，可以导入 Dutydeck 继续。入口有两个：Web「创建新任务」弹窗左下角的「导入终端会话」，或命令行：

```bash
dutydeck session import                                # 列出最近的 30 个会话，--limit 最多 200
dutydeck session import <原生会话编号>                   # 导入
dutydeck session import <原生会话编号> --agent <agent-id> # 有多个可用 Agent 时指定由谁续接
dutydeck session import <原生会话编号> --confirm-exited   # 判断不了原终端是否退出时，确认你已经退出
```

- **列表**：每项显示 Agent、工作目录、最后活动时间、截断后的首句任务和原终端状态。Dutydeck 自己启动的会话、子 Agent 和非交互运行（如 `claude -p`、`codex exec`）的记录不列出；损坏或无法识别的文件跳过并给出数量。只读取会话文件，不改写、不移动。
- **导入后**：新建一个绑定原会话和原工作目录的 Dutydeck 会话，用首句任务命名。导入不会启动 Agent，也不消耗额度；你发下一条消息时，Agent 才带着原来的上下文启动。操作权限用该 Agent 当前的默认设置，不沿用原终端会话跳过权限的设置。同一个原会话重复导入，得到的是同一个 Dutydeck 会话；归档后可以再次导入。
- **历史**：Web 会话页顶部的「导入前的对话」展示最近的对话文字，最多 40 条，更早的内容在原终端会话里。原会话的记录文件被换成别的会话时，不展示内容并说明原因；记录里夹着别的会话的内容时，略过那部分并提示。这些内容不算新一轮的输出，不计入用量和完成状态。
- Codex 导入支持带下划线后缀的记录文件。不同轮次的重复内容分别保留，同一轮的长回答只显示一次。普通 HTML 标签会保留，标签名带下划线或连字符的输入按终端系统消息过滤。
- **先退出原终端**：两边同时写同一个会话会弄乱对话记录。原终端还在使用时拒绝导入，Dutydeck 不会替你结束它。判断不了时要求你确认已退出，常见于 macOS、容器内、多台机器共用主目录、同目录下开着另一个对不上编号的同类终端，以及 Codex 后台服务仍打开着会话文件。每次启动 Agent 前都会重新核对这次要续接的会话（在 Dutydeck 的终端里切换过会话时，核对的是切换后的那个），它又在别的终端里打开时，发消息和恢复会话都会失败并说明原因；Dutydeck 自己的终端还在时，恢复会直接接回它。导入之后不要再从原终端继续这个会话，Dutydeck 拦不住终端那一侧。
- **谁能用**：只有本机所有者，分享链接的访客、飞书成员都不行，Agent 会话里执行这条命令也会被拒绝。
- **不支持**：原工作目录已不存在的会话不能导入，恢复目录后再试；只支持终端模式（`pty-cli`）的 Claude Code 与 Codex Agent，数据目录按 Agent 的 `CLAUDE_CONFIG_DIR` / `CODEX_HOME` 查找。

### 先出计划时的 Git 命令 <a id="plan-git"></a>

先出计划阶段的 Git 读取须用 `env GIT_ALLOW_PROTOCOL= git` 禁用全部传输协议，并显式禁用分页器、可选写锁、文件监视器、默认签名展示和自定义默认格式；差异读取还须关闭外部 diff 与文本转换。普通 `git status`、`git diff` 等未按下例调用的命令会被拦截，请使用：

```sh
env GIT_ALLOW_PROTOCOL= git --no-pager --no-optional-locks -c core.fsmonitor=false -c log.showSignature=false -c format.pretty=medium status --short
env GIT_ALLOW_PROTOCOL= git --no-pager --no-optional-locks -c core.fsmonitor=false -c log.showSignature=false -c format.pretty=medium diff --no-ext-diff --no-textconv -- file.txt
```

历史读取也用同一前缀，例如后接 `log --no-ext-diff --no-textconv --oneline`。只能读取本地已有对象；部分克隆缺少对象时命令会失败，不会联网补取，应明确说明哪些内容无法核对。会联系远端的 `remote show`、显式转换器、签名验证和任意配置覆盖不放行；需要执行的操作写进计划，批准后再做。计划守卫不是通用进程沙箱。

### 终端模式 Agent 与飞书审批

- Claude Code / Seed / Relay 的终端模式支持飞书审批，`ask` 和 `approve-reads` 都可用，靠 PermissionRequest hook 实现。
- 其它终端模式 CLI 只能用 `full-trust`。已有 `ask` / `approve-reads` 机器人切换默认 Agent 时，保存会拒绝不支持审批的 Agent，保留原 Agent 与权限；不会自动提升权限。历史不兼容配置在会话启动时仍会报错，两条修法是：`dutydeck settings bot set <appId> permissionMode=full-trust fullTrustConfirmed=true`，或换成 ACP / Claude 终端模式 Agent。
- 飞书会话里的 Claude 终端模式固定用 `default` 权限模式启动，本机 `~/.claude` 里设的 `auto` 等默认模式不生效。注意下面[已知限制](troubleshooting.md#known-limits)里的 allow 规则。
- Web 发起的 Claude 终端会话选 `ask` 或 `approve-reads` 时不改 Claude 的权限模式，沿用本机 Claude 的默认模式：默认是 `auto` 时，写文件和执行命令可能不经审批直接执行。需要审批时出现的是终端里的原生确认，不走 Dutydeck 审批卡；要逐项确认，在终端里按 Shift+Tab 切到需确认的模式，或把本机 Claude 的默认权限模式改掉。

---

## 2. 权限模式 (Permission Posture)

机器人（飞书）可用 `ask`、`approve-reads`、`full-trust`。`deny-all` 不能用于飞书机器人，只能用在 Agent 配置 / Web 会话上。

| 权限模式 | 行为 | 适用 |
|---|---|---|
| `ask` | 写文件、执行命令等特权操作挂起，在飞书 / Web 推送审批。**新建机器人的默认值**，前提是所选 Agent 支持飞书审批（见上） | 日常开发 |
| `approve-reads` | 自动放行读取和搜索，写操作和命令执行需审批；访问网络不算读操作。支持 ACP 和 Claude 终端模式 | 代码审查、问题排查 |
| `deny-all` | 自动拒绝一切特权操作。不能用于飞书机器人 | 只读探索 |
| `full-trust` | 跳过所有确认，直接放行 | 隔离沙箱或无人值守流水线。所选 Agent 不支持飞书审批时，机器人只能用它，并需要确认 |

Codex ACP 的非完全信任会话在每轮原生请求（包括恢复后）使用 `untrusted` 审批策略、用户审查和只读沙箱，写入或提权命令先交给 Dutydeck 审批；不会使用 Codex ACP 的自动审查。Codex 原生策略仍可直接放行其判定安全的读取，因此不保证每个只读动作都产生审批请求；`approve-reads` 也会放行执行端明确声明的读取和搜索。`full-trust` 明确使用原生完全访问策略。上述设置只作用于该子进程，不修改全局 Codex 配置。

Codex ACP 通过独立管道转发原生输出，读取长文档等大结果时会等待下游读取。主 Agent 退出后，正常 stdout/stderr 目的地背压没有 5 秒截断期限：已读尾部会等目的地恢复并完整写完，再按原有退出码或信号语义收尾，持久 ACP 会话身份不变。只有遗留源描述符或自有进程组退出无法证明时才有界失败；诊断分别给出 `sourcesClosed`、`destinationFlushed`、`groupExited`，正常目的地背压不算遗留源。此时 launcher 保留会话工作区 `.dutydeck/launchers/` 下的 report，内部协议追加一行 `dutydeck_cleanup_unknown {"sourcesClosed":...,"destinationFlushed":...,"groupExited":...}` 并使用内部退出码 120；adapter 同时核验精确标记与退出码才把对应进程树纳入后续收养和停止，证明退出后才删除 report。普通 exit 1 或没有精确 report 标记的普通裸 exit 120 不属于 cleanup-unknown；这些内部标记不是新增任务结果枚举、设置、CLI、数据库字段或外部 launcher 协议。

默认值按入口略有不同：`lark create` 默认 `ask`，所选 Agent 不支持审批时必须加 `--full-trust`；Web 向导里，所选 Agent 支持审批则默认 `ask`，否则默认 `full-trust`。

飞书邮箱准入与身份查询遇到已确认的账号无效、跨应用或不可见错误时，同一客户端最多缓存失败 60 秒，修复权限后可能需等待这段时间再试。机器人配置刷新或凭据更换会清除缓存；成功身份、限流、服务端错误、网络错误和超时不缓存，撤销权限仍会在后续查询时检查。

### 各 Agent 能拦下什么 <a id="role-enforcement"></a>

绑定[权限档案](lark.md#role-profiles)或[确认规则](lark.md#category-approvals)后，能不能真正拦住取决于 Agent 有没有执行前检查：

| Agent | 能在执行前拦下 | 条件 |
|---|---|---|
| Claude Code，以及 `adapterId` 为 `claude-code` 的自定义 Agent；经 Dutydeck 启动的 ACP Claude | 全部工具 | 无，检查随启动参数带上 |
| Codex 终端 | 执行命令、改文件、MCP 工具 | 完全信任模式；看图、联网搜索和子 Agent 拦不到 |
| Codex ACP，以及其他权限模式的 Codex 终端 | 执行命令、改文件、MCP 工具 | 工作目录装好拦截 Hook，并在 Codex 里信任它 |
| Cursor、Trae、Pi 和其他 Agent | 无 | 没有办法确认检查已经生效，按拦不住处理 |

档案总是要求拦下执行命令、改文件和按名单放行的工具；读文件、联网和子 Agent 只在档案没有放开时才要求。所以 Codex 要在严格模式下使用，档案须放开 `read`、`network` 和 `subagent`。用 `dutydeck settings role-profiles agents --workspace <目录>` 查看本机每个 Agent 的实际情况。

Codex 一行依据它公开的 Hook 行为，没有逐个版本实测。升级 Codex 后，先用一条应被拦下的命令确认拦截仍然生效。

### 按工作区记住的审批 <a id="workspace-approval-rules"></a>

飞书审批卡上的「本工作区允许此类命令」把命令存成工作区规则（SQLite 表 `workspace_approval_rules`，记录机器人、创建人和创建时间），服务重启后仍生效。这张表随数据库 schema 升级加入；升级后旧版程序会拒绝打开这个数据库，回滚只能恢复部署前的数据库备份。不使用模型判断，只做确定性的命令文字匹配：

- **生效范围**：只作用于飞书来源、非 `full-trust` 会话里由飞书用户亲自发起的轮次，且只在本来会弹审批卡的请求上生效。Web、定时、自动化和 CI/PR 触发的轮次照常弹卡；Web 审批卡没有这个按钮。
- **机器人与工作区**：规则只对建规则的那个机器人生效，不跨机器人共享。工作区是这条命令的执行目录（Agent 报告、审批卡「目录」一行显示的那个目录）的真实路径（realpath）；之后的命令也按它自己的执行目录匹配，必须与规则的工作区是同一个目录，子目录、上级目录和别的目录都不算。Agent 没报执行目录、报的是相对路径或目录不存在时，不出现按钮，也不按规则放行。Git worktree 与主检出是不同的工作区，规则不互通。家目录和文件系统根 `/` 不能建规则，执行目录是这两处时不出现按钮。
- **哪些命令能建规则**：只认执行端交来的字符串原文命令；被脱敏、截断的，数组形式的（如 Codex 的命令数组）都不给按钮。只有下面这些命令能建规则，规则就是左边的命令词，其余命令（包括 `pnpm install`、`npm init`、`npm config`、`git stash`、`git branch`、`pnpm exec`、各种 shell 与解释器）一律不能：

  | 规则 | 后面还能带的参数 |
  |---|---|
  | `git status`、`git diff`、`git log`、`git show` | 只读的展示选项（如 `--short`、`--stat`、`--name-only`、`--cached`、`--oneline`、`-<数字>`）和路径/版本；`--output`、`--ext-diff`、`--textconv`、`--no-index` 等不行 |
  | `pnpm test`、`npm test`、`yarn test`、`pnpm run <脚本>`、`npm run <脚本>` | 不带任何选项，只能带位置参数（如测试文件） |
  | `cargo test`、`cargo build`、`cargo check` | `--release`、`--workspace`、`-p`、`--features`、`--locked` 等；`--config`、`--manifest-path`、`--target-dir`、`--` 不行 |
  | `go test`、`go build`、`go vet` | `-v`、`-race`、`-count=<数字>`、`-run=<名字>` 等；包只能写 `.`、`./...` 这类相对路径；`-exec`、`-o`、`-ldflags` 等不行 |
  | `make <目标>` | 不带任何参数 |
  | `pytest` | `-q`、`-v`、`-x`、`-s`、`-k`、`--lf`、`--ff` 和测试路径；`-p`、`-c`、`--basetemp` 等不行 |

  位置参数不能以 `-` 开头、不能含 `=`、不能是绝对路径、不能含 `..` 路径段。`pnpm lint` 这类脚本简写不收（脚本不存在时 pnpm 会改为执行同名程序），用 `pnpm run lint`。
- **怎样算覆盖**：命令的每一段都按上表重新判断，判断出的规则在库里才算覆盖：`pnpm test` 覆盖 `pnpm test src/a.test.ts`，不覆盖 `pnpm test --filter x` 和 `pnpm testx`；库里已有、但不在上表里的旧规则不生效。命令里出现环境变量赋值前缀、`$(`、反引号、`<(`、任何重定向、管道、单个 `&`、换行、heredoc、引号、括号或花括号时一律弹卡；复合命令只按 `&&` 和 `;` 拆，每段都要被规则覆盖，例如 `pnpm test && curl x` 照常弹卡。
- **优先级**：插件 `permission.request` hook 的允许或拒绝、Agent 自身的拒绝规则先于本规则。每次匹配前都重跑高危正则，命中的命令永远弹卡；自动允许前还会检查发起人此刻仍有高危执行权限。规则不会放宽未授权发送人的高危拦截。
- **谁能建**：规则对整个机器人生效，所以按机器人级身份判断，不看卡片所在群的群级角色。接入群管理的机器人只认机器人级管理员（不限定群的 admin 角色）；未接入群管理的机器人只认非空访问白名单里的人。点的人还要能批准这条请求。
- 升级前保存的旧工作区规则仍可查看和撤销。要恢复自动批准，请在收到新的完整审批后重新选择「本工作区允许此类命令」。
- **记录**：自动允许的审批记录写明命中的规则；进度卡上的标注写明来源是工作区规则还是「本会话允许」。
- **风险**：规则只看命令文字，不看命令实际执行什么。允许 `pnpm test` 后，Agent 改了 package.json 里的脚本（或 Makefile、conftest.py、`.cargo/config.toml`、`.git/config` 这类仓库内配置），就能借这条命令执行任意代码。只给你信得过其脚本内容的仓库建规则。
- **查看与撤销**：Web「设置 → Agent → 按工作区允许的命令」或 `dutydeck settings approval-rules list [--app <机器人>] [--workspace <目录>] / remove <规则 ID>`（安装管理员）。撤销立即生效，不留缓存。

---

## 3. 核心环境变量一览

| 环境变量 | 默认值 | 作用 |
|---|---|---|
| `DUTYDECK_HOST` | `127.0.0.1` | 监听 IP（局域网访问设为 `0.0.0.0`） |
| `DUTYDECK_PORT` | `4310` | Web 与 API 端口 |
| `DUTYDECK_AUTH` | `true` | 非本机访问是否要求认证（填 `false` 关闭；在非回环地址关闭认证会拒绝启动，除非加 `--unsafe-no-auth`） |
| `DUTYDECK_DEFAULT_CWD` | 启动路径 | 默认工作区绝对路径 |
| `DUTYDECK_DATABASE_URL` | `<cwd>/.dutydeck/dutydeck.db` | SQLite 数据库文件路径 |
| `DUTYDECK_AGENTS_JSON` | `[]` | 自定义 Agent 注册列表 |
| `DUTYDECK_CLEANUP_INTERVAL_MS` | `300000` | 周期清理间隔，整数毫秒，范围 1–2147483647 |
| `DUTYDECK_DRIVER_IDLE_CPU_ACTION` | `diagnose` | 空闲 CLI 持续占用 CPU 的处理方式：`off` 关闭此检查，`diagnose` 仅记录诊断，`retire` 在证明安全后提前释放进程 |
| `DUTYDECK_DRIVER_IDLE_TIMEOUT_MS` | `21600000` | 空闲终端释放阈值，非负毫秒；`0` 禁用，不受周期定时器的 32 位上限限制；仍有原生后台任务的会话不释放 |
| `DUTYDECK_USAGE_PRICING_JSON` | 内置价格表 | 整表覆盖用量估算的单价 |
| `DUTYDECK_USAGE_PRICING_EXTRA_JSON` | 不设 | 在价格表上按型号叠加单价，格式 `{"version"?: "...", "models": [{"match": "...", "inputPerMTok": ..., "cachedInputPerMTok": ..., "outputPerMTok": ...}]}`，条目可带可选的 `provider`；基础表里型号名和 `provider` 都相同（不分大小写）的条目被替换，其他 provider 的同名条目保留，同一型号和 `provider` 不能重复写，不允许 `default`。设置后这些型号的花费开始计入月度上限，已设上限的实例可能比以前更早被拦；写错时服务起不来，`dutydeck doctor` 会报 `usage.pricing` 失败并点名变量 |
| `DUTYDECK_DEPLOY_WINDOW` | 不限 | `dutydeck deploy` 允许的时段，如 `10:00-11:00,16:00-17:00`（Asia/Shanghai） |
| `LARK_APP_ID` | - | 仅 `dutydeck lark send` 等命令行发卡片的备用来源 |
| `LARK_APP_SECRET` | - | 同上。机器人用 `dutydeck setup` 配置，Secret 存在机器人配置里，不需要它 |

CI 相关的令牌和 webhook 密钥**不再是环境变量**，见[插件](plugins.md)。

### 空闲 CLI 持续占用 CPU

默认 `diagnose` 只记录异常候选，不提前结束进程。要启用提前释放，在启动服务时传 `--driver-idle-cpu-action retire`，或设置 `DUTYDECK_DRIVER_IDLE_CPU_ACTION=retire`；改成 `off` 可关闭这项检查。原有默认 6 小时闲置回收独立生效，`--idle-timeout-ms 0` 只关闭该通用回收。

提前释放仅支持 Linux 上能核实进程出生身份和原生会话恢复记录的 PTY CLI。当前检查覆盖 Claude 家族适配器的无子进程实例（例如 `seed`、`relay`）；Codex 目前缺少完整的空闲状态与当前原生会话证据，会跳过提前释放。标准 `claude-code` 的 tmux 中继包装以及其他仍有子进程的实例也会跳过。保守默认要求空闲至少 10 分钟，至少 3 个有效采样窗口、累计至少 5 分钟持续占用单核 50% 以上；使用维护循环的采样间隔，因此实际等待可能更久；相邻有效采样超过 10 分钟时重新积累证据。新输入、排队或结果未知任务、审批、Ask、原生后台工作，以及任何额外存活子进程都会阻止回收。采样不完整或恢复证据不足也会跳过，包括未知 ACP 和插件驱动。

回收只结束原进程，下一次对话恢复原生会话。退出未核实时仍阻止启动替代任务，并按已有停止复核流程处理。这些阈值是产品默认值，不代表线上发生率或已测量的 CPU 节省。
