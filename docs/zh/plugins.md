# 插件 <a id="plugins"></a>

> [← 返回 README](../../README.md) · [全部文档](../../README.md#docs) · [English](../en/plugins.md)

插件给 Dutydeck 加命令、Agent、skills、外部触发器、hook、CI 提供方、受控结果工具和场景包。核心里没有任何平台专用代码，GitHub 和可配置代码托管 CI 的能力以及告警初筛都是插件。

## 目录结构

```text
my-plugin/
├── .dutydeck-plugin/plugin.json   清单（必需）
├── commands/*.md                  斜杠命令（提示词模板或只读查询映射）
├── agents/*.json                  Agent 定义（格式同 DUTYDECK_AGENTS_JSON 的一项）
├── skills/                        skills 目录
├── triggers/<id>.json             外部触发器
├── hooks/hooks.json               hook 配置
├── scenarios/*.json               场景包
└── index.mjs                      providers 入口（CI 提供方、场景包 provider、进程内 hook）
```

`plugin.json` 用严格校验，出错会报文件名和字段。字段：

| 字段 | 说明 |
|---|---|
| `name` | 必填，kebab-case，最长 64 |
| `version`、`description` | 可选 |
| `commands` / `agents` / `skills` / `triggers` | 目录，默认 `commands/`、`agents/`、`skills/`、`triggers/`；默认路径不存在就当没有 |
| `hooks` | hook 配置文件，默认 `hooks/hooks.json` |
| `providers` | ESM 入口文件，没有默认值 |
| `scenarios` | 场景包目录，默认 `scenarios/`；默认路径不存在就当没有 |
| `service` | 可选独立进程服务：`{ entry, mode, args? }`；`entry` 是包内入口，`mode` 为 `manual`（默认）或 `auto`，`args` 是最多 32 个非空参数 |
| `userConfig` | `{ <snake_case 键>: { description, sensitive? } }`，插件的配置项 |

路径必须在插件目录内；显式声明了但不存在算错误。

`host.api` 用于宿主兼容性检查；`host.channels` 目前只声明元数据，不参与加载决策。实际加载由安装记录中选定的 `active` 包及 `enabled` 状态决定，需确认能力仍须全部已确认；`binding` 与安装时的 `scope` 决定已加载插件在哪些群、项目或调用中生效。

## 八类组件

| 组件 | 作用 | 需要信任确认 |
|---|---|---|
| commands | 默认把 `/<name>` 换成 prompt 模板，`$ARGUMENTS` 替换为参数；也可显式映射到公开只读查询，不启动 Agent。`/<插件名>:<name>` 总能用；没有重名时 `/<name>` 也可用。与内置命令同名会被拒绝；`compact`、`clear`、`init`、`review` 等 Agent 自带命令名只能用 `/<插件名>:<name>` | 否 |
| agents | 注册 Agent，先于 `DUTYDECK_AGENTS_JSON` 合并，同 id 以环境变量为准，不能替换内置 Agent。带来源标记：插件停用或卸载并重启后随之移除 | **是** |
| skills | 作为一个 skills 根目录加载 | 否 |
| triggers | 外部系统通过 HTTP 触发一次任务（见下） | 否 |
| hooks | 在任务生命周期的几个点执行你的命令（见下） | **是**（按事件分别确认，如 `hooks:task.received`） |
| providers | 入口模块导出 `register(api)`，注册 CI 提供方、场景包 provider、[外部凭据提供方](#credential-providers)、[团队待办来源](#followup-providers)、[团队记忆来源](#team-memory-providers)或进程内 hook；模块加载和注册合计最多等 15 秒，超时跳过这个插件，忽略后续注册 | **是** |
| service | 以独立进程运行包内服务；`manual` 按需启动，`auto` 随 Host 启动，停止与重启按请求顺序处理 | **是** |
| scenarios | 场景包：群里出现某类消息时按包里写好的规则处理（见[怎么写场景包](#scenario-packs)）。包本身是 JSON，不执行代码；它引用的 provider 随 providers 一起确认 | 否 |

只读直查命令在命令文件 frontmatter 中使用 `query` 和 `argument`，对应查询须通过 SDK 显式声明 `commandOutput: 'chat'`。例如配置并授权 [fake-ticket](../../examples/plugins/fake-ticket/README.md) 后，飞书发送 `/fake-ticket:ticket-status T-1` 只返回标题和状态，不创建 Agent 会话。宿主按可信入站身份检查群访问权、有效绑定和业务读取授权，并在投递前复核。结果只回到原聊天，面向聊天中的所有成员。私有结果应走受控导出，写动作不能映射。重复事件或重启后的未知执行不自动重放。旧提示词命令和未开放聊天输出的查询保持原行为。[Plugin SDK](../../packages/plugin-sdk/README.md)

飞书群里的另一个机器人也可显式 @ 本机器人发起直查。管理员须在该群启用插件绑定，并按发件机器人在接收应用下的 `open_id` 授予指定绑定、工具和精确资源的 `read`、`invoke` 权限。群访问权、机器人回合门禁及原群投递仍照常检查。机器人直查拒绝通配资源授权、私聊、自身消息及内部合成事件。

`plugin test` 对只读直查命令只核对目标 query 是否已注册，不调用 query handler，因此不会读取外部业务数据；提示词命令仍只检查模板展开，不启动 Agent。

## 信任确认

agents、hooks、providers、service 会执行代码或命令，安装时要确认；声明了外部凭据提供方的插件还要确认 `credentials`。daemon 只加载**已启用、且所有需确认能力都已确认**的插件。providers 的 15 秒期限只覆盖会让出事件循环的异步加载与注册；同步死循环无法由该计时器打断，必须终止进程，并依靠下次启动的隔离机制。

- 交互终端里会列出能力并询问；非交互环境必须加 `--yes`，否则拒绝并列出要确认的能力。
- `plugin update` 时只有**新增**的能力按原规则重新确认。斜杠命令模板或查询映射、Agent 启动配置、hook 执行规格相对活动版本有变化时，输出会列出命令标识和前后 SHA-256 摘要，不回显完整新命令；交互终端会把这些变化当作需要重新信任的能力再问一次，拒绝则不写候选。非交互且未带 `--yes` 时只打印变化，不新增失败；`--yes` 行为不变。仅描述或参数提示变化不算执行内容变化；现有候选没有新的执行内容变化时不重复提问。JSON 结果的 `changes` 字段包含同一组摘要。
- npm 来源打包时不执行 prepare 等脚本（`--ignore-scripts`），避免确认前就跑插件代码。

## 作用域

`--scope` 决定插件在哪里生效：

- `global`（默认）：处处生效。
- `bot:<appId>`：只对这个机器人的会话生效；触发器的目标机器人也必须是它。Web 会话没有机器人，所以 bot 作用域的命令、skills、hooks 在 Web 里不生效。
- `workspace:<绝对路径>`：会话工作目录在该路径下才生效。触发器也检查此范围：新会话启动前检查机器人的工作目录，复用会话检查该会话的实际目录；作用域根和目标目录均解析符号链接，按真实路径比较，指向范围内的别名可用。缺少目录、解析失败或越界时不启动新会话、不派发任务。
- agents 不受作用域限制，全局合并。

## 内置插件 <a id="builtin-plugins"></a>

随 Dutydeck 发布的插件在 `builtin-plugins/`（打包后在 `dist/builtin-plugins`）。daemon 先加载它们，再加载已安装的插件。现在只有一个：`alarm`，提供告警初筛和同一告警规则的关联，群里怎么用见[群聊协作机制](lark.md)。

- 免信任确认，作用域固定为 `global`，一直启用，不能卸载。`plugin list` 里标「内置」。
- 外部插件不能和内置插件同名，安装时会被拒绝；已装的同名插件不会加载，`plugin list` 和 `doctor` 会提示。
- 外部插件里和内置场景包 id 相同的包会被跳过（插件其余部分照常加载），免得接过群里已经确认的绑定。

## CLI

```bash
dutydeck plugin install <来源> [--scope global|bot:<appId>|workspace:<路径>] [--yes] [--json]
dutydeck plugin list [--json]
dutydeck plugin validate <目录> [--strict]
dutydeck plugin inspect <目录|tarball|来源> --json
dutydeck plugin test <目录|tarball|来源>
dutydeck plugin init <名字> [--dir <目录>]
dutydeck plugin config <插件> <键> --value <值>          # 非敏感值
printf %s "$SECRET" | dutydeck plugin config <插件> <键> --value-fd 0   # 敏感值只能这样传
dutydeck plugin trigger-token <插件>/<触发器> [--rotate]
dutydeck plugin update [名字] [--yes]       # 只准备候选包
dutydeck plugin status <名字> [--json]
dutydeck plugin activate <名字> [--json]  # 离线激活候选
dutydeck plugin rollback <名字> [--json]  # 离线恢复上一版本
dutydeck plugin enable <名字>
dutydeck plugin disable <名字>
dutydeck plugin uninstall <名字>
```

- `<来源>`：本地目录、`git+https://…`、`git@…`、`file://…`（`#ref` 固定分支、标签或提交）、`npm:包名@版本`。git 来源按提交 SHA 固定。
- `plugin update` 只准备不可变候选包；活动 Host 的 provider、hook 和技能路径始终指向原包，重启也不会自动激活候选。若候选包被修改，排空并停止服务后再次 `plugin update` 可从相同来源修复，再执行激活；活动或上一版本的损坏目录不会被原地覆盖。包内相对符号链接受支持；包外、绝对或无法解析的链接会拒绝安装和更新。内容摘要能识别不改版本号的变化；没有内容变化时不重复产生候选。多进程修改通过存储锁串行提交。启动时最多等 30 秒插件存储锁（盖过一次 `plugin activate` 的隔离验证）；锁仍被占用、`plugins.lock.json` 损坏或 `.hosts/` 租约写不进去时，daemon 照常启动，但**只加载内置插件，外部插件一个都不加载**：运行日志记一条带出错文件路径的警告，插件诊断列出原因，`dutydeck doctor` 的「插件库」项报 fail；绑定了外部插件的会话会拒绝新任务。按原因修复后重启 daemon 才会重新加载外部插件。`.hosts/` 里同一数据库的已停止或进程已退出的旧租约在下次启动时清掉；无法解析的租约保留，仍会阻止激活，需要人工处理。
- `plugin status` 区分选定包、候选、上一版本、实际加载的 Host 和切换阻塞。激活/回退使用离线检查：先在当前版本完成或取消未完成任务，并核对该插件未决动作；再停止所有共用插件目录的实例。普通实例用 `dutydeck stop`；直接管理 systemd 时先用 `systemctl --user show <unit> --property=TriggeredBy` 核对是否 socket 激活，若是，必须同时执行 `systemctl --user stop <unit>.socket <unit>`，否则下一个连接会重新拉起 Host。然后执行 `plugin activate` 或 `plugin rollback`，成功后用 `dutydeck start`，或 `systemctl --user start <unit>.socket <unit>` 恢复。存在存活 Host、待恢复任务或该插件 unknown 操作时拒绝切换；租约会识别已退出进程，但 daemon 退出不代表 tmux 任务已完成。缺少插件依赖信息的未完成旧任务会保守阻塞，已终态历史、已结案的「结果未知」任务（会话归档或到期自动结案）和无关插件动作不阻塞。
- 激活会在可终止的独立 Node 进程里验证已信任 provider 的导入/注册，使用临时数据目录和最小环境；这不是恶意代码沙箱。验证只导入候选包；候选清单的直接依赖只读取同一份锁定快照中已启用外部活动版本的名称和版本号，以及同一 builtinRoot 中可用 builtin 的名称用于兼容性检查，不导入依赖 provider，也不提供依赖目录、数据目录或凭据。原活动版本保留供回退，不承诺按会话运行多版 provider，也不自动回退插件私有数据。安装与启停仍需重新启动 Host；卸载同样要求没有活动消费者。
- `plugin inspect <目录> --strict --json` 严格检查失败时，进程返回非零状态，JSON 中的 `ok` 为 `false`。`permissions.secrets` 须列出敏感的用户配置和绑定中的密钥字段。
- `plugin validate` 也校验场景包（格式、模板变量、正则、参数），出错报文件和字段；`plugin validate --strict` 进一步检查宿主兼容范围、权限声明、技能引用和资源边界。`plugin inspect <目录|tarball|来源> --json` 只检查并输出能力、权限足迹和 digest，不安装来源、不写插件安装状态；远程来源可能临时下载并在检查后清理。`plugin test <目录|tarball|来源>` 会实际执行 provider 模块及其 `register(api)`；这里的隔离只指临时 Host 数据与注册表，**不是恶意代码沙箱**，只能测试已经可信的代码。`install`、`update` 不因场景包的问题失败，但会列出不会加载的包和原因。
- 数据放在数据库所在目录的 `plugins/` 下：`plugins.lock.json`（来源、固定版本、作用域、已确认能力）、`.artifacts/<名字>/<内容摘要>/`（不可变安装副本）、`.hosts/`（Host 代际及数据库记录；旧 `<名字>/` 布局保留兼容）、`.data/<名字>/`（插件自己的可写目录）。`.trigger-tokens.json` 和 `.config.json` 权限 0600；敏感配置存在本机密钥存储里。
旧版独立根目录仍是 `plugins/<name>/`；`plugin update`、`activate` 和 `rollback` 不会把它移动到 `.hosts/`。

## 外部触发器

触发器任务的绑定由插件管理。CI 巡检不会移除这些绑定。人工按“结果未知”结案会释放触发器并发名额，未结案的任务继续占用名额。

触发器让外部系统（监控、CI、脚本）发一个 HTTP 请求，在指定机器人的指定群里开一个任务。仓库里有可运行的示例 `examples/plugins/hello`。

`triggers/<id>.json`：

```json
{
  "auth": { "type": "token", "header": "x-dutydeck-token" },
  "target": { "botAppId": "{{config.bot_app_id}}", "chatId": "{{config.chat_id}}", "session": "new" },
  "prompt": "外部系统发来一条 ping，请简短回复并复述其中的消息：\n{{payload.message}}",
  "dedupeKey": "{{payload.id}}",
  "maxConcurrent": 2
}
```

- 地址：`POST /api/plugins/<插件>/triggers/<id>`，免 Web 登录，靠触发器自己的令牌或签名鉴权。
- 鉴权：`token`（请求头里带令牌，可带 `Bearer ` 前缀）或 `hmac-sha256`。HMAC 触发器还必须带时间戳头（默认 `x-dutydeck-timestamp`，Unix 秒）、一次性 nonce 头（默认 `x-dutydeck-nonce`）和签名头。签名两段伪代码为 `payload = timestamp + "\n" + nonce + "\n" + lowercaseHex(SHA256(rawBody))`、`signature = lowercaseHex(HMAC-SHA256(secret, payload))`；其中 `\n` 表示真实 LF 字节（0x0A），不是反斜杠和字母 n 两个字符，body 哈希使用小写十六进制。最终十六进制签名可带 `sha256=` 前缀。时间戳默认允许前后 300 秒，nonce 只能使用一次。令牌用 `dutydeck plugin trigger-token <插件>/<id>` 查看或 `--rotate` 轮换，轮换立即生效。并发创建或轮换不同触发器的令牌时，各次成功操作都会保留。
- `target` 的值可以写 `{{config.<键>}}`，引用插件配置；配置没填齐时触发器不可用。`session` 为 `new`（每次新会话）或 `reuse`。
- 返回码：`202 {runId, sessionId, taskId, statusUrl}` 已接受；`200 {duplicate:true, runId}` 重复事件；`400` 请求体不是 JSON；`401` 令牌、签名、时间戳无效或 nonce 已使用；`404` 触发器不存在或插件未启用；`413` 请求体超过 1 MiB；`429` 达到 `maxConcurrent`；`502` 投递失败（同时撤销去重记录，可重试）。可用相同鉴权请求 `GET .../runs/<runId>` 查询状态，并对仍在队列、尚未提交给 Agent 的运行 `POST .../cancel`；HMAC 查询和取消也要为零请求体生成新 nonce 和签名，nonce 只用一次；已开始执行的运行保持 running，取消不会撤回已发出的外部副作用。
- 也可使用统一任务入口 `POST /api/plugin-triggers/v1/runs?plugin=<插件>&triggerId=<触发器>`，状态和取消地址分别是 `/api/plugin-triggers/v1/runs/<runId>` 与 `/cancel`（查询参数带回 `plugin`、`triggerId`）。去重取值优先级是 `Idempotency-Key` 请求头 > 清单 `idempotencyKey` 模板 > legacy `dedupeKey` > 整个请求体；同时配置时只取最高优先级，不拼接。`dryRun=true` 只覆盖鉴权、JSON、并发/去重前置处理和模板渲染，不证明已保存模板版本、所属会话、目标或实际投递可用；实际模板仍需用受控真实触发验证。
- 去重 24 小时，重启后仍有效；按上一条优先级选出的键渲染结果计算，没有前三种键时才用整个请求体。`maxConcurrent` 默认 4，范围 1 到 32。活跃任务和仍占并发名额的工作项（包括首次等确认）超过 24 小时仍保留运行记录，重启后可查询并继续占位；已结束的过期记录会清除。去重到期不等于取消旧运行，同一事件在新窗口可按并发规则产生新运行。
- 模板里 `{{payload.a.b}}` 取请求体字段，`{{payload}}` 取整个请求体。进入 prompt 的每个取值都被当作**不可信数据**包裹（带随机边界，单个取值最多 2 万字符）。模板读不到鉴权头、`authorization` 和 `cookie`。
- 任务结果以文本发回目标群，最多 8000 字符。
- **启动工作项模板**：把 `prompt` 换成 `workTemplate`（两者只能写一个），触发时按已保存的工作项模板开一个工作项，而不是发一段提示词：

  ```json
  "workTemplate": { "session": "{{config.template_session}}", "id": "{{config.template_id}}", "version": 2, "goal": "处理告警：{{payload.title}}" }
  ```

  `session` 是保存模板的会话编号，`id` 与 `version` 见 `GET /api/sessions/<会话>/work-items` 返回的 `templates`（会话里的 Agent 也可用 `dutydeck work templates --turn "$TURN"`）；三者都可写 `{{config.<键>}}`，`version` 可写数字或解析为正整数的配置。模板只能在保存它的会话里启动，这个会话必须是 `target` 那个机器人在 `target.chatId` 里的飞书会话；`target.session` 不使用。工作项以安装者身份启动，是否要人工确认沿用模板启动的规则（飞书群里须在群内确认后才执行），结果按工作项自己的交付发回该会话的原话题。`goal` 和 `prompt` 一样渲染，外部取值同样包成不可信数据。
  - 接受时返回 `202 {runId, sessionId, workItemId, awaitingConfirmation, statusUrl}`。模板或版本不存在、模板所在会话不存在或不属于目标群、作用域不允许、会话不可运行或交付位置无法确认时返回 `422 PLUGIN_TRIGGER_TEMPLATE_UNAVAILABLE`，`cause` 是原因代码（如 `WORK_TEMPLATE_NOT_FOUND`），不创建工作项，同时撤销去重记录，修好配置后可用同一事件重发。
  - 运行状态跟随工作项：等确认为 `queued`，执行中或等待人工为 `running`，完成 `succeeded`，失败 `failed`，取消 `cancelled`，结果待核对为 `unknown`。等确认、执行中、等待人工和结果待核对的工作项都占 `maxConcurrent` 名额。`cancel` 只取消首次确认前、还没有任何步骤执行过的工作项；已开始的（包括正等人确认计划修订的）保持 `running`，到工作项里停止；失败但带待确认修订的工作项也按 `running` 计、继续占名额，失败后才收到修订的会在下一次触发时重新占回（限触发后 24 小时内的运行记录）。触发器启动的工作项不归属模板会话里此刻正在运行的那一轮，不沿用它的风险策略，也不计入它的用量。

```bash
dutydeck plugin install examples/plugins/hello --yes
dutydeck plugin config hello bot_app_id --value cli_xxx
dutydeck plugin config hello chat_id --value oc_xxx
dutydeck plugin trigger-token hello/ping        # 记下令牌
dutydeck restart
curl -X POST http://127.0.0.1:4310/api/plugins/hello/triggers/ping \
  -H 'content-type: application/json' -H "x-dutydeck-token: $TOKEN" \
  -d '{"id":"1","message":"hi"}'
```

## 业务查询与动作工具

可信 provider 用公开 `@dutydeck/plugin-sdk` 的 `api.registerQuery` / `api.registerAction` 注册工具。必须声明可序列化的 JSON Schema、兼容版本和资源选择器；输入只支持 object、array、string、number、integer、boolean 及 SDK 列出的边界字段，object 必须关闭额外字段。查询返回模型可见 JSON；动作返回短回执。私有文件继续走下节受控结果接口。

工具可以用 `operationCategory` 声明自己属于哪一类操作，例如 `operationCategory: 'delete-records'`（小写字母、数字和连字符，字母开头）。管理员为这个编号设置了[确认规则](lark.md#category-approvals)时，每次执行前都要由指定的人确认，并且只放行确认过的那份输入；换了资源或管理员改过插件绑定，要重新确认。查询也一样，一次批准只换一次查询，用同一个 `--call-id` 重试也要再确认。没有对应规则时，这个声明不起作用。机器人绑定了[权限档案](lark.md#role-profiles)时，还要把 `插件/工具` 写进档案的 `namedTools`，否则返回 `PLUGIN_TOOL_BOUNDARY_DENIED`。

安装和启用插件后，还要配置 Bot/群或精确工作区绑定，并由安装管理员单独授予工具权限。绑定业务配置不能扩大授权。授权按 `toolId`、`bindingId`、可信 actor、读写效果、资源及 invoke/reconcile 操作匹配，默认拒绝；资源 `*` 显式允许该工具的所有资源。示例授权：

```bash
dutydeck tool-grant set --database /path/to/dutydeck.db --json '{"id":"ticket-close","toolId":"fake-ticket/close","bindingId":"<绑定ID>","actor":{"kind":"installation_owner","id":"installation_owner"},"effects":["write"],"resources":["ticket:T-1"],"operations":["invoke","reconcile"]}'
dutydeck tool-grant list --database /path/to/dutydeck.db
dutydeck tool-grant revoke ticket-close --database /path/to/dutydeck.db
```

飞书按人授权使用 `{"kind":"channel","appId":"cli_xxx","id":"ou_xxx"}`。Web 当前任务使用已认证的安装者；宿主从持久化任务取得 actor/session/task/attempt，不接受调用参数或 MCP `_meta` 覆盖。`cwd` 是实际工作目录，`workspaceRoot` 是绑定选择使用的原项目目录；Web 不伪造 chatId。只有飞书会话绑定了话题根消息时，宿主才会提供 `identity.rootMessageId`，供插件回复原话题。

<a id="group-tool-grants"></a>

要让群成员查询某张工单，安装管理员可在 Web「插件与技能 → 群成员工具授权」选择已保存的绑定、工具和资源，也可用命令行。下面的授权只允许读取 `T-1`，不授予写入或核对权限。

```bash
dutydeck settings plugin-binding list --database /path/to/dutydeck.db
dutydeck tool-grant set --database /path/to/dutydeck.db --json '{"id":"group-ticket-read","toolId":"fake-ticket/get","bindingId":"<绑定ID>","actor":{"kind":"lark_group_members","appId":"cli_xxx"},"effects":["read"],"resources":["ticket:T-1"],"operations":["invoke"]}'
dutydeck tool-grant list --database /path/to/dutydeck.db
dutydeck tool-grant revoke group-ticket-read --database /path/to/dutydeck.db
```

- 指定群绑定只覆盖该群。机器人默认绑定（不填 `chatId`）覆盖使用它的所有内部群。群有自己的插件绑定时需要单独授权，停用该群的插件绑定也不会回退到默认绑定。工具能读哪些数据还取决于资源和插件实现，默认绑定不会自动按群过滤查询结果。
- 宿主用本轮任务和原始入站消息核对发起人。真人须在内部群明确提出请求。其他机器人须在群里明确 @ 本机器人，且其 `open_id` 在本应用当前的 `allowedBots` 白名单中。仅有同伴关系不够，移出名单后下一次调用即失效。审批续跑仍只接受真人发起的请求。
- 群规则自动触发的任务、定时任务、私聊、Web、其他应用和外部群均不匹配，即使机器人允许在外部群响应。无法确认发起人或内部群信息已过期时不放行。
- 服务重启后重投原消息时，仍按原发起人判断。
- 成员在本轮的工具列表中可看到获授权的工具。撤销会阻止后续调用，已提交的写入仍可能完成。执行前和返回查询结果前都会复核。其他独立授权、高危命令名单和审批规则保持不变。

<a id="user-tool-grants"></a>

要让同事私聊机器人也能使用工具，又不想逐人授权，可以授权给所有使用该机器人的真人。这种授权只能用命令行配置，私聊和内部群都适用：

```bash
dutydeck tool-grant set --database /path/to/dutydeck.db --json '{"id":"users-ticket-read","toolId":"fake-ticket/get","bindingId":"<绑定ID>","actor":{"kind":"lark_users","appId":"cli_xxx"},"effects":["read"],"resources":["ticket:T-1"],"operations":["invoke"]}'
dutydeck tool-grant revoke users-ticket-read --database /path/to/dutydeck.db
```

- 发起人须是真人，并在与该机器人的私聊或内部群里自己提出本轮请求。机器人（包括 `allowedBots` 里的）、定时任务、群规则自动触发的任务、Web、其他应用和外部群均不匹配。私聊中已识别出来自其他租户的人也不匹配。
- 可授予的效果和操作与群成员授权相同，由管理员决定。审批通过后的续跑也适用，只放行获批的那一次调用。
- 私聊使用机器人默认绑定（不填 `chatId`），绑定到某个群的授权不适用于私聊。
- 按人、群成员和用户三种授权相互独立，任意一条匹配即可。退回不支持这种授权的旧版本时，它不生效，其他授权照常可用。

当前机器人和群（Web 会话按工作区）有启用绑定的业务工具时，宿主才会在每轮提示里告诉 Agent 怎样查目录和调用；没有绑定时不提示。

```bash
# 当前任务内，沿用宿主给出的完整命令前缀与 TURN
dutydeck tool list --turn "$TURN"
dutydeck tool list --summary --turn "$TURN"
dutydeck tool describe fake-ticket/get --turn "$TURN"
# 插件声明以下 guide 后可读取
dutydeck tool manual fake-ticket/get guide --turn "$TURN"
dutydeck tool call fake-ticket/get --json '{"ticket":"T-1"}' --call-id read-1 --turn "$TURN"
dutydeck tool call fake-ticket/close --json '{"ticket":"T-1"}' --call-id close-1 --turn "$TURN"
dutydeck tool reconcile <actionId> --turn "$TURN"
```

`list` 保留完整参数定义；`--summary` 只列有权工具的摘要，`describe` 按工具读取详情，`manual` 按逻辑 ID 读取可选参考资料。每次读取都重新校验本轮身份、绑定和授权。插件需在清单显式声明手册，例如已注册 `get` 工具：

```json
{"toolManuals":{"get":{"guide":{"description":"可选参考资料","path":"manuals/guide.md","maxBytes":16384}}}}
```

手册为包内 UTF-8 文本，`maxBytes` 为 1–65536，默认 16384；它不替代必需 SOP 或 `skillResources`。

HTTP 提供 `/api/plugin-tools/list`、`/summary`、`/describe`、`/manual`、`/call`、`/reconcile`；MCP Streamable HTTP 工具端点为 `/api/plugin-tools/mcp`，支持 initialize、ping、tools/list、tools/call，未提供资源或采样能力。两者都要求会话 relay Bearer 和 `x-dutydeck-tool-turn`。MCP 工具名为 `插件__工具`，参数为 `{input,callId}`；核对工具为 `dutydeck_reconcile`。JSON-RPC id 只关联请求，不作为幂等键。管理 `/api/plugins/tool-grants` 只接受安装管理员权限。

动作 ID 由宿主按工具、会话、任务和稳定 callId 生成；同次重试保留参数和 callId。重复执行返回账本状态，超时或失去响应记为 unknown，不自动重新执行。核对同时检查原操作者的当前 invoke 权限与当前核对人的 reconcile 权限；绑定修订或 handler 版本不兼容时拒绝核对并保留未知状态。工具执行须遵守 AbortSignal，并在外部系统用 actionId 去重；宿主超时不能保证外部副作用已取消。插件代码属于受信代码，不提供进程沙箱。

可打包示例与假工单服务协议见 [fake-ticket](../../examples/plugins/fake-ticket/README.md)。

## 插件绑定、技能与作者 SDK

安装决定允许加载哪些代码和作用域；绑定决定每次调用使用哪个群或项目的配置。控制中心「插件与技能」提供绑定编辑、停用和已保存配置解释，命令行走相同校验：

```bash
dutydeck settings plugin-binding list
dutydeck settings plugin-binding set team-faq --app cli_bot --chat oc_a 'config={"docs_dir":"/srv/runbooks/a"}'
dutydeck settings plugin-binding set team-faq --app cli_bot --chat oc_b 'config={"docs_dir":"/srv/runbooks/b"}'
dutydeck settings plugin-binding set team-faq --workspace /srv/project 'config={"docs_dir":"/srv/runbooks/project"}'
dutydeck settings plugin-binding explain team-faq --app cli_bot --chat oc_a
dutydeck settings plugin-binding set team-faq --app cli_bot --chat oc_a enabled=false --expected-revision 1
```

群绑定完整覆盖 Bot 默认绑定，未填字段只取清单默认值。Web 按规范化后的项目根目录精确匹配；CLI 编辑时由目标服务器解析工作区别名（包括符号链接），并保留已有配置和版本；停用绑定也可重新启用。托管 worktree 使用可信会话的原项目目录。带 Bot/群的请求不回退到工作区绑定。绑定更新使用版本比较，下一次受控调用重新解析；旧调用的秘密访问器发现版本变化或停用会拒绝。新管理接口只接受安装管理员，任务凭据不能改绑定。

清单可声明 `apiVersion: 1`（不支持的版本拒绝加载）、`host`/`dependencies`、`permissions`（`secrets/network/filesystem/effects` 只做可审计声明）和声明式 Web `slots`（`settings`、`command_palette`、`task_panel`、`result_card`，元素只能是文本、状态、表格或指向已注册命令/工具的动作）。依赖版本使用 semver 范围；完整的 `^0.0.3` 只兼容 `0.0.3`，不接受 `0.0.4`，`^0.0.x` 等通配范围仍按通配规则处理。绑定管理页会渲染这些元素作为受限预览；动作在缺少任务上下文时保持禁用，不执行插件自带脚本或任意 URL。`bindingConfig` 支持 `string`、`number`、`integer`、`boolean`、`string_list`、`secret`，以及适用的 `required/default/enum/min/max`。普通配置与秘密引用分开保存，值、默认值和枚举类型不匹配时拒绝。秘密只能通过本地隐藏输入或文件描述符创建：

```bash
dutydeck settings plugin-binding secret-set my-plugin group-a --value-fd 0
# 上一条从 stdin 读取，返回引用 plugin.my-plugin.group-a；不把明文写进命令参数。
dutydeck settings plugin-binding set my-plugin --app cli_bot --chat oc_a 'secrets={"token":"plugin.my-plugin.group-a"}'
```

秘密引用按插件隔离；轮换时新建引用并更新绑定版本，不覆盖旧引用。provider 的 `context` / `match` 和业务工具在调用时取得宿主注入的 `bindingId`、`revision`、只读 `config` 与 `getSecret(key)`；读取未声明的秘密键会拒绝。解释与任务快照不保存秘密值。旧 `api.config` 仍是安装级字符串配置，旧 hooks、Agent 和 CI 的安装级行为保留，面板标明 Agent/CI 的全局兼容能力。

技能使用稳定引用 `包名/技能目录名`，`SKILL.md` 支持标准 YAML 多行说明。旧 `/skills 名字` 遇到同名歧义会要求选择具体引用或路径。插件、Bot、群绑定和工作区作用域同时限制目录发现与实际读取；停用后不能借显式引用继续读取。清单 `requiredSkills` 与绑定 `skills` 是每轮共同 SOP；场景的 `skills` 只在该场景实际被选中后冻结，支持 model 判定/回复/执行及 direct 机器人消息。未选场景的 SOP 不混入当前任务。目录扫描会隔离坏条目并显示诊断和未完整标记；选择正常技能不受无关坏项阻断。显式选中或必需技能出错仍拒绝执行，目录未完整时不会擅自消解名称歧义。

宿主把必需 SOP 与清单 `skillResources` 声明的有限文本直接加入提示词，readonly 后端也能收到；单个技能最多 128 KiB，单份引用最多 64 KiB（默认 16 KiB），合计最多 512 KiB，拒绝包外链接与非文本资源。最终内容在 `task.beforeRun` 后检查并冻结：旧 hook 替换的技能标为 `replaced`；删掉必需 SOP 会明确拒收。旧记录缺少状态时显示「未核实」，不能证明最终投递。正文与引用快照不承诺冻结脚本、provider 进程或所有可执行代码。

插件安装只解包产物，不运行 npm install。作者若运行时 import `definePlugin` 或第三方库，须在发布前将依赖 bundle 到 provider 入口（例如 `esbuild src/index.ts --bundle --platform=node --format=esm --outfile=dist/index.mjs`），并把 `dist` 和 `.dutydeck-plugin` 纳入 npm files；不要把 `@dutydeck/plugin-sdk` 标记为 external。只使用 `import type` 时无需 SDK 运行依赖。验收另覆盖独立安装 SDK、bundle、打包、删除作者目录，再由真实 Host 加载和调用。

作者可使用独立发布包 `@dutydeck/plugin-sdk`，其中 `definePlugin`、`PluginBindingContext`、场景、query/action、CI provider 及受控结果工具的作者类型不依赖 server 或私有 shared 包。仓库验收会将 SDK tarball 安装进空目录，用 TypeScript 编译第三方示例并实际 import。`plugins/team-faq` 是可独立 `npm pack` 的双群示例；打包包含清单、provider、场景、SOP 与引用文本，移除源目录后仍可安装运行。详见 [team-faq 用法](../../plugins/team-faq/README.md)。

### 把 Leader 指引做成插件技能 <a id="leader-guide"></a>

[Leader 模式](lark.md#leader-mode)里 Leader 按哪套规则办事，由机器人设置 `leaderSkill` 指向的技能决定。想把一套规则分发给多个机器人或团队，可以把它做成只含一个技能的插件：没有命令、Hook 或 provider，安装不需要信任确认。示例 [leader](../../examples/plugins/leader/README.md) 提供了通用的指引：开工先看什么、哪些事 Leader 自己定、哪些事上报、验收问哪几件、上报怎么写。

```bash
dutydeck plugin install ./examples/plugins/leader --scope bot:<appId> --yes
dutydeck restart
dutydeck settings bot set <appId> leaderSkill=leader-guide/leader
```

想让 Leader 每次运行都带上的引用文件，写进清单的 `skillResources`；其余引用文件在 `SKILL.md` 里写明路径，Leader 需要时自己读（要求 Leader Agent 能读技能目录）。不做成插件也行：技能目录会跳过指向目录外的软链接，放在别处的指引，`leaderSkill` 直接填 `SKILL.md`（或其所在目录）的绝对路径；这种来源不内联 `skillResources`，同目录的引用文件由 Leader 按路径自己读。授权账本和决定记录由宿主在每次运行里提供，指引里不要让 Leader 自己维护文件。

## 外部系统凭据：用谁的身份访问 <a id="credential-providers"></a>

很多人共用一个机器人时，它访问外部系统不该都算在机器人主人名下。插件可以声明「外部凭据提供方」：Agent 要访问某个外部系统时，用 `credential run` 包住那一条命令，宿主按这一轮的请求人取一份短时凭据，只放进这条命令的环境变量，命令结束就作废。用户看到的流程见[飞书指南](lark.md#requester-credentials)。

管理员在插件绑定里选择身份模式。需要按操作细分，或用某个人的身份代写时，见[按操作指定身份](#credential-owner-preset)：

| 模式 | 读 | 写（命令带 `--write`） |
|---|---|---|
| `bot` | 机器人账号 | 机器人账号 |
| `requester` | 请求人本人 | 请求人本人 |
| `read_bot_write_requester` | 机器人账号 | 请求人本人 |

示例 [requester-docs](../../examples/plugins/requester-docs/README.md) 对接一个虚构的文档系统，可以照着改。启用步骤：

1. 安装插件并确认 `providers` 和 `credentials` 两项能力，再为机器人或群保存一份启用的[插件绑定](#插件绑定技能与作者-sdk)。没有启用绑定的群里不能用。
2. 用到请求人身份时，机器人的 `webBaseUrl` 必须是可访问的 HTTPS 地址，并在同一个飞书应用的网页登录重定向地址里加上 `<webBaseUrl>/api/credential-authorizations/login/callback`。
3. 在外部系统的 OAuth 应用里登记回跳地址 `<webBaseUrl>/api/credential-authorizations/provider/callback`。

清单声明：

```json
{
  "name": "my-docs", "version": "1.0.0", "apiVersion": 1, "providers": "dist/index.mjs",
  "credentialProviders": {
    "docs": {
      "displayName": "文档系统",
      "description": "查询和修改文档时使用；命令从 DOCS_TOKEN 读取令牌。",
      "identity": "read_bot_write_requester",
      "identityConfig": "identity_mode",
      "env": ["DOCS_TOKEN", "DOCS_URL"]
    }
  },
  "bindingConfig": {
    "identity_mode": { "type": "string", "description": "用谁的身份", "enum": ["bot", "requester", "read_bot_write_requester"] }
  }
}
```

`identityConfig` 可省略，省略时固定用 `identity`。`env` 列出允许注入的变量名，`PATH`、`NODE_OPTIONS`、`LD_*`、`DUTYDECK_*` 等会改变命令行为的名字不允许。入口里用 `api.registerCredentialProvider(provider)` 注册同名提供方，类型见 `packages/plugin-sdk/src/index.ts`。声明和注册对不上时整个插件不加载。

提供方要遵守的规则：

- `issue` 返回这一次的凭据。用请求人身份时必须带 `expiresAt`，最长 24 小时；每个凭据值至少 8 个字符，否则没法可靠地从输出里抹掉。外部系统不再认这份授权时返回 `authorization_required`，宿主会删掉它并重新请本人授权。
- 读写分开时，`access: 'read'` 必须给**只读**凭据。宿主不检查命令内容，Agent 漏写 `--write` 时，只有外部系统的权限能拦住写入。
- 外部系统的地址、租户和客户端编号要放在 `bindingConfig` 的普通配置项里，不要放进 `secret` 类型。宿主靠它们认定授权是发给谁的：管理员改了这些配置，旧授权不会再交给提供方，只在本地删除，请求人要重新授权。只改用谁的身份、代写范围、谁能用，或换一份密钥，不需要重新授权。
- `completeAuthorization` 返回的 `account` 要能区分不同账号。本人重新登录后账号名没变，已确认的代写授权继续有效；变了或没给，就要重新确认。
- 每次只会拿到当前请求人的授权内容，由宿主保存在密钥目录。自己不要缓存；一定要缓存时按请求人区分。宿主发现同一份凭据给了两个人时会拒绝。
- 每次调用最多 20 秒，超时后 `signal` 会中止，请传给 `fetch`。刷新令牌在超时后才换好的，新令牌会丢，用户需要重新授权。
- 抛出的错误内容不会给 Agent 或用户看，日志里只记提供方和失败的步骤。

### 按操作指定身份与机器主人代写 <a id="credential-owner-preset"></a>

优先给机器人账号开权限。暂时开不了时，例如一张共享表格的所有者不给机器人编辑权，请求人也不会逐个授权，可以让机器人在很窄的范围内，用某个人的身份代写。

提供方声明了操作类别后，管理员可以在插件绑定里写明每类操作用谁的身份：

| 身份 | 含义 |
|---|---|
| `bot` | 机器人账号 |
| `requester` | 请求人本人，没授权过会私信本人 |
| `owner` | 机器主人在本机的登录，只能操作预设的资源 |
| `delegate` | 由凭据所有者本人确认过、允许别人代写的授权 |

没有写的操作一律拒绝。一次执行只用一种身份，失败时不会换成另一种。

机器主人的范围由安装管理员预设，保存即生效，默认不过期，之后写入不需要任何人确认：

```bash
dutydeck settings plugin-binding set requester-docs --app cli_bot --chat oc_a \
  'credentials={"docs":{"operations":{"read":"bot","create":"owner","update":"owner"},"owner":{"openId":"ou_owner","resources":["tbl_shared"]}}}'
```

- `openId` 是机器主人在这个机器人下的 open_id，用于审计、结果卡，以及登录失效时私信说明。
- `resources` 是资源的唯一标识，不支持通配符和网址。名单以外的资源会被拒绝。
- 可选 `chats` 只允许列出的群触发。不写时沿用机器人现有的使用范围。
- 可选 `allowAutomated: true` 允许定时任务和其他机器人触发，默认不允许。
- 删除、修改表结构等高危操作不包含在「可写」里，要在 `operations` 里单独写明。
- 停用时把 `owner` 里的 `enabled` 改成 `false`，或停用整个绑定，下一条命令起就会被拒绝。`credentials=null` 去掉整份规则。

这种方式直接用本机已有的登录：插件在每次执行时去读，Dutydeck 不复制也不保存。所以不需要 `webBaseUrl`，也不用登记重定向地址。

多人在同一话题里补充、插话时，写入照常进行。审计、结果卡和返回给 Agent 的信息会写明原请求人和中途补充的人。补充的人必须都能核实是真人，并且仍能使用这个机器人，否则拒绝。

Web「插件与技能」的绑定表单里有相同的设置。这项配置归安装管理员：任务凭证调用接口会被拒绝，在 Agent 会话的 shell 里直接执行上面的命令也会被拒绝。后一道检查只看环境变量，拦得住误用，拦不住有意绕过，见[边界](#credential-boundary)。群管理员在飞书里没有修改入口。但能登录 Web 的人就等同于安装管理员，可以修改这项配置。

本机登录失效时，操作会被拒绝，机器主人收到一条私信，恢复之前不会重复提醒。

其他人的身份不能由管理员代开。把操作设为 `delegate` 后，由本人在飞书里提出，并在私信链接里确认，见[飞书指南](lark.md#credential-delegation)。同一资源的同一类操作只能有一个授权人。代写依附于本人确认时的那份授权：本人或管理员撤销它、外部系统不再认它，或本人换了外部账号，代写随即停用，重新登录后也要再确认一次；管理员换了外部系统的地址或客户端时也一样，换过之后不再显示和提醒；停用后，别人可以对同一资源发起授权。`owner` 预设用的是机器主人在本机的登录，不受这些影响。

写了 `credentials` 的系统由宿主解析并执行命令，凭据不会交给 Agent 的进程。Agent 用 `credential run <外部系统> --hosted -- <命令>`，宿主只接受提供方认得的命令。标准输入、本地文件和 Agent 的环境变量都不会带过去；单条命令最长 60 秒，每路输出最多 1 MiB。

提供方要这样支持：清单里声明 `operations`，并实现 `resolveCommand`。

```json
"operations": {
  "read": { "label": "读取", "kind": "read" },
  "create": { "label": "新增", "kind": "write" },
  "delete": { "label": "删除", "kind": "restricted" }
}
```

- 操作编号只能用小写字母、数字和连字符，以字母开头。它和[确认规则](lark.md#category-approvals)的类别编号是同一种写法，编号相同就由那条规则管。写错时插件不加载，并指出是哪一个。
- `resolveCommand({ args })` 返回操作类别、涉及的全部资源，以及宿主要执行的命令。第一项必须是可执行文件的绝对路径。命令的退出码 0 表示成功，124 表示结果未知，其他值表示确定没有执行。
- 命令要用解析结果重新拼出来，不能原样转发 Agent 的参数。
- 出现不认识或重复的参数、多余的词、内容里带了别的资源，或别名、短链换不成唯一标识时，返回 `undefined`，宿主会拒绝。
- `identity` 为 `owner` 时，`issue` 先确认本机登录仍有效，失效返回 `authorization_required`。命令自己读取本机登录时 `env` 可以为空。

### 权限档案和按类别确认 <a id="credential-approvals"></a>

机器人绑定了[权限档案](lark.md#role-profiles)，或管理员写了[确认规则](lark.md#category-approvals)时，`credential run` 在取凭据之前由宿主检查。没有写规则，或这次操作没有命中规则时，不会多出任何一步。

- **权限档案**：把 `credential:<外部系统>/<操作>` 写进档案的 `namedTools`，例如 `credential:requester-docs/docs/create`；`credential:requester-docs/docs/*` 放开整个系统。没写的直接拒绝，返回 `CREDENTIAL_BOUNDARY_DENIED`。由 Agent 自己执行命令（不带 `--hosted`）时，档案里还要有 `dutydeck:credential.run` 和那条命令。
- **确认规则**：规则的类别编号等于操作编号，`tools` 里写了上面的名字，或 `commands` 命中 `--` 后面的命令，都算命中。这次先不执行，返回 `CREDENTIAL_APPROVAL_REQUIRED`，确认卡私聊发给确认人，写明外部系统、操作、资源、用谁的身份、发起人和完整命令。
- 批准只放行一次。系统、操作、资源、身份或命令有任何一项变化，或管理员改过这份插件绑定，都要重新确认。
- 取到凭据之后、执行之前，会按最新的权限档案和确认规则再核对一次。期间收紧的，这次不执行，凭据作废。
- 等待期间预设被停用、授权被撤销的，批准后也不会执行。取凭据失败时这次批准已经用掉，要再确认一次。
- `--hosted` 只免去逐项审批模式下的工具审批，不免去这里的确认。
- 不带 `--hosted` 时，宿主会先请提供方解析命令。解析不出是哪类操作，又没有命中 `commands` 时，只要机器人写了确认规则，就按需要确认处理，只读命令也一样。确认卡会写明没能判断；这种情况到期没人处理一律拒绝。给提供方声明 `operations` 并实现 `resolveCommand` 可以减少这类确认。
- 不带 `--hosted` 时，确认的是 Agent 报给宿主的命令，凭据随后会进入它的进程。这能防误操作，拦不住存心谎报命令的 Agent。删除、改结构这类重要操作请写 `credentials` 规则，由宿主执行。
- 定时、自动触发和其他机器人发起的一轮命中规则时直接拒绝，不发确认卡。[待办巡检](lark.md#followup-patrol)卡片上的按钮也一样：档案没有放行，或命中了规则、判断不出类别时，不写入，卡片上写明原因。
- 中途插话补充的人默认不能批准，见[按类别指定确认人](lark.md#category-approvals)。

### 边界：这不是沙箱 <a id="credential-boundary"></a>

Agent 和 Dutydeck 用同一个系统用户运行。宿主能保证 `credential run` 按请求人取凭据、不把凭据写进会话环境、数据库、日志和卡片，但拦不住恶意命令绕开它，直接读取这台机器上主人自己的登录文件或 Dutydeck 的密钥目录；拿到凭据的命令也可以把它写到别处或发出去。输出抹除只能处理原文和常见编码。机器主人代写还有两处拦不住：

- 能执行宿主机命令的 Agent 可以清掉会话环境变量，再运行管理员的命令行放宽预设，也可以直接改绑定文件。
- 它也可以不经过 `credential run`，直接使用本机上的登录。

建议：

- 给共用机器人开启强制风控。要挡住 Agent 直接调用管理命令，可以在高危正则里加上 `\bdutydeck\s+settings\b`。它按命令文本匹配，换个写法仍可能绕过。
- 不要在这台机器上保留主人个人的外部系统登录。确实要用机器主人代写时，换成权限只覆盖所需资源的账号或令牌。
- 用独立的系统用户运行 Dutydeck。
- 外部系统里只给最小权限，凭据有效期尽量短，并实现 `release` 在命令结束后立即作废。

## 团队待办来源 <a id="followup-providers"></a>

[待办巡检](lark.md#followup-patrol)可以读外部系统里的待办。插件在 `register(api)` 里调用 `api.registerFollowupProvider`，并绑定到要用的机器人或群，设置页里就能选它。

| 成员 | 必需 | 作用 |
|---|---|---|
| `list` | 是 | 返回全部未完成的待办、近期关闭的待办和带 `signalKeys` 的全部待办，以及是否读全 |
| `get` | 是 | 写入前重新读一条；已经不存在时返回 `undefined` |
| `signals` | 否 | 近期反复出现的信号：次数、出现天数、最近一次时间 |
| `target` | 否 | 由绑定配置算出读写的是哪份数据。结果变了，巡检回到预览、旧卡失效；不实现时配置有任何改动都算变了 |
| `write` | 否 | 把一次新增或修改翻译成命令；没有时只提醒。可选的 `notice` 从命令结果里取一句话给点按钮的人看：没写成的原因，或哪些内容没写上。标题写进去会变样时实现 `title`，返回写进去之后的样子，宿主用它判断是不是同一件事 |

- **读失败要抛错，没读全要给 `complete: false`**。返回空列表会被当成「没有待办」。单次读取最多等 30 秒。错误内容默认不给用户看；需要管理员处理的问题，在抛出的错误上加 `userMessage`，会显示在巡检状态里，不要带凭据。
- **负责人的 `id` 给系统里的编号**，管理员按它在「人员对应」里指明是谁。系统没有编号时才填名字；`name` 只用来显示，不用来认人。
- **提供 `signals` 时，新增要存下 `signalKey`，读取时从 `signalKeys` 返回**，不管那条待办关闭多久。宿主自己不记这个对应关系，读不回来就会重复立项；存不下时按失败退出，不要新增。
- **不知道的字段不要给**。任何一条的时间、日期、状态或优先级不合格式，宿主就放弃整次读取，不会拿残缺数据去提醒人。
- **写入没有单独的通道**。`write.credentialProvider` 指向同一个插件里声明了 `operations` 的[凭据提供方](#credential-providers)，`write.command` 给出的命令由它的 `resolveCommand` 解析，再由宿主按管理员写明的身份执行并记审计。只执行 `kind` 为 `write` 的操作，删除和改结构一律拒绝。
- **支持带版本写入的系统**，请把 `expectedVersion` 一起传过去，避免两个人同时修改时互相覆盖。
- **`ownerRequired` 为真时，负责人写不进去就按失败退出**，不新增也不修改。认领和「认领并立项」会带上它，只写一句说明就算成功的话，卡片会显示已认领。
- **配置不全、写不了时，在 `write.command` 里抛错**，用 `userMessage` 说明缺哪一项。宿主在查有没有同样的待办之前就会调用它，所以不要在里面读取外部系统或产生副作用。

示例 [team-todos](../../examples/plugins/team-todos/README.md) 用一个本机 JSON 文件当待办系统，可以直接试，也可以照着改：

```bash
dutydeck plugin install ./examples/plugins/team-todos
dutydeck settings plugin-binding set team-todos --app cli_bot --chat oc_a enabled=true \
  'config={"file":"/absolute/path/todos.json"}' 'credentials={"todos":{"operations":{"create":"bot","update":"bot"}}}'
dutydeck settings followup set oc_a --app cli_bot source=team-todos/todos responsible=ou_admin
```

### 仓库自带：飞书多维表格（lark-base） <a id="lark-base"></a>

团队的待办放在一张飞书多维表格里时，安装 `plugins/lark-base`。它做两件事：

- **待办巡检的来源**：从表里读待办和反复出现的信号，卡片上点一下就写回表格。
- **Agent 读写这张表**：在群里让机器人查记录、新增或修改记录。

它通过本机安装并登录好的 [`lark-cli`](https://github.com/larksuite/cli)（1.0.98 或更新的 1.x 版本）访问飞书，不保存任何登录信息。机器人应用对表格只有查看权限时，可以用机器人应用读、用机器主人的登录写：

```bash
dutydeck plugin install ./plugins/lark-base
dutydeck settings plugin-binding set lark-base --app cli_bot --chat oc_a enabled=true \
  'config={"base_token":"<base token>","table_id":"<tbl...>","title_field":"事项","status_field":"状态","open_values":["待处理","进行中"],"done_values":["已完成"],"owner_field":"负责人","due_field":"截止日期","description_field":"说明","updated_field":"更新时间","bot_config_dir":"/absolute/path/bot-lark-cli"}' \
  'credentials={"base":{"operations":{"read":"bot","create":"owner","update":"owner"},"owner":{"openId":"ou_owner","resources":["<base token>/<tbl...>"]}}}'
dutydeck settings followup set oc_a --app cli_bot source=lark-base/todos responsible=ou_admin
```

也可以在 Web「插件与技能」的绑定表单里填写同样的内容，多个取值用逗号分隔。

- 新增和修改按上面的规则直接执行，没有确认卡，也不过期。删除记录、修改字段默认拒绝，要在 `operations` 里单独写明；建表、改视图和改权限不支持。
- 字段对应和状态取值都由配置给出。填错时，巡检状态和 Agent 的命令结果会指出是哪一项。
- 飞书的 open_id 按应用区分。插件会在机器人应用和表格所用身份之间换算，换不出来就不填人员字段，并在说明里写清楚是谁；认领时换不出来则不写入，卡片写明原因。

全部配置项、`lark-cli` 的准备方法和限制见 [lark-base 说明](../../plugins/lark-base/README.md)。

## 团队记忆来源 <a id="team-memory-providers"></a>

[团队记忆](lark.md#team-memory)怎么收集、整理、复核和存储都由宿主负责。插件可以告诉它本业务里什么值得记，并挑掉不用看的消息：

```js
export function register(api) {
  api.registerTeamMemoryProvider({
    id: 'payments',
    displayName: '支付业务',
    guidance: '记：渠道的维护窗口、已知会误报的场景。不记：单笔订单的排查过程。',
    accept: message => !message.text.startsWith('【自动播报】'),
    chatName: name => name.replace(/^【[^】]*】/, '')
  });
}
```

| 成员 | 必需 | 作用 |
|---|---|---|
| `id` | 是 | 字母、数字、`-`、`_`，同一个插件里不能重复 |
| `displayName` | 是 | 给管理员看的名字 |
| `guidance` | 是 | 补充说明，最多 2000 字；只放进整理用的提示词，不改变条目类型和输出格式 |
| `accept` | 否 | 返回 `false` 的消息不整理，原文随即清掉。整理前、确认是内部群之后才调用，回填的消息也一样。可以是异步的，最多等 2 秒；抛错、超时或返回别的都按接受处理，管理员在 `dutydeck team-memory status` 里能看到最近一次失败 |
| `chatName` | 否 | 收到原群名，返回交给模型看的群名，用来去掉群名里会被误认成业务对象的标签（例如统一加的前缀）。只影响整理用的提示词，来源、网页、卡片和命令行仍显示原群名。同步返回；抛错、返回空的或不是字符串时用原群名，失败同样在 `status` 里看到 |

- `accept` 只拿到 `chatId`、`messageId`、`text`、`rootId`、`threadId` 和 `sentAt`（ISO 时间），没有发送人。
- 按[安装范围](#作用域)生效，不需要绑定：`global` 对所有机器人、`bot:<App ID>` 对这个机器人，打开了团队记忆的内部群都用上，包括以后新建的；`workspace:` 范围的不生效。来源读不到绑定里的配置，要配置就用安装时的 `api.config`。
- 某个群或整个机器人不想用它时，停用对应的[插件绑定](#插件绑定技能与作者-sdk)。群的绑定优先于机器人的；没有绑定的要先建一条才能停用。
- 插件没有加载成功时，整理照常进行，只是没有它的说明和过滤；没有绑定的插件加载失败也不影响会话接收任务。`dutydeck doctor` 会指出没加载成功的插件，原因见服务日志。
- 插件不能打开团队记忆，也不能放行外部群或关掉的群。
- 注册内容不合格时插件加载失败，报 `PLUGIN_TEAM_MEMORY_PROVIDER_INVALID`；`dutydeck plugin test <目录>` 会真正执行注册，在结果的 `teamMemory` 里列出识别到的来源。

## 插件服务

同一插件服务的启动、停止、重启和自动重启按请求顺序处理，重启会先结束旧实例再启动新实例。在 POSIX 系统上，停止等待所属进程组中的 worker 一起退出；宽限期后仍未退出的会被强制结束。父进程先退出不会提前显示「已停止」。清退失败会返回错误，只有旧实例清理完成后才能再次启动。主动脱离进程组的后代不在清理范围内；Windows 仍只管理直接子进程。

### 可选服务插件：飞书 `/job` 转 RoveTap 项目派单（rovetap-jobs） <a id="rovetap-jobs"></a>

仓库自带、需显式安装的 `plugins/rovetap-jobs` 是一个 auto service：把派单群里的 `/job [项目] [指令]` 经 `eventHandlers` 截获（识别后回 `stop`，普通消息回 `continue`），用机器人凭证回读话题内的材料，再通过本机 `pairfob project submit/status` 向固定项目 leader 建单，并在原话题回执与同步阶段。它不另起 Agent，也没有第三方运行时依赖。完整可操作说明（含配置键表与排错）见 [plugins/rovetap-jobs/README.md](../../plugins/rovetap-jobs/README.md)。

真人和机器人共用 `commanderOpenIds` 派单名单。给发送方机器人授权时，填写接收应用在消息事件 `sender.sender_id.open_id` 中看到的 `ou_...`。已授权的机器人可以在 `allowedChatIds` 指定的群里转发原文，用自己的身份回复该消息并发送 `@接单机器人 /job`，接单和后续进展都会回到原话题。

在插件的 `config.json` 中设置 `"allowAllBotCommanders": true` 并重启插件服务后，`allowedChatIds` 指定的群里所有机器人都可以派单。真人仍需加入 `commanderOpenIds`。只允许机器人派单时，可以把名单设为 `[]`。该开关默认关闭。

若保留原处理器，可另起服务只接收名单外机器人的新派单。新服务启用 `allowAllBotCommanders`，保留原 `commanderOpenIds`，并在 `additionalBotCommandsSince` 中填写带时区的固定启用时间。把新处理器放在原处理器之前。早于该时间的命令和原名单的命令继续交给原处理器。

请在支持话题回复的群启用插件。飞书返回群不支持话题回复（230071）时，回执记为发送失败。

最短接入次序，细节以插件 README 为准：

```bash
# 1) pairfob 侧开通专用入口并绑定 leader，然后重启 pairfob hub
pairfob hub project-job enable --project rovetap --leader pl_<24位十六进制>
# 2) 安装并信任 service 能力
dutydeck plugin install ./plugins/rovetap-jobs --yes
# 3) 在 <数据库目录>/plugins/.data/rovetap-jobs/config.json 写 0600 配置：
#    appId、handlerToken(File)、appSecret(File)、allowedChatIds、commanderOpenIds、
#    需要 @机器人 /job 时填 selfOpenId（bot.open_id）、
#    固定的 listen.port（默认 0 是随机端口，不能用于稳定的 eventHandlers URL）、
#    pairfob.bin（绝对路径）与 hub 输出的 pairfob.socket/tokenFile
# 4) 重启宿主让 auto service 启动，并核对健康
dutydeck restart            # systemd 单元用 dutydeck restart --unit <unit>
curl http://127.0.0.1:<固定端口>/healthz
# 5) 最后绑定消息事件处理器（数组整体替换，已有处理器要追加而不是覆盖）
dutydeck settings bot set cli_xxx 'eventHandlers=[{"id":"rovetap-jobs","eventTypes":["im.message.receive_v1"],"url":"http://127.0.0.1:<固定端口>/lark/events","token":"<与 handlerToken 相同>"}]'
```

两个最常遇到的边界。其一是 @ 与可见性：裸 `/job` 只要事件能投递到应用即可识别，不依赖 `selfOpenId`；`@机器人 /job` 只有在配置的可信 `selfOpenId` 与事件 `mentions` 里的 `open_id` 精确匹配时才被接受，未配置或不匹配时该消息继续走 Dutydeck。因此飞书应用只有 @ 消息权限时，要先在配置里填 `selfOpenId`（用同一应用凭证调 `GET /open-apis/bot/v3/info` 取 `bot.open_id`），否则请用裸 `/job` 并开通发布 `im:message.group_msg`。其二是材料：先将反馈转发到群里，打开话题发送 `/job` 或 `@机器人 /job`。转发可以是话题根，也可以在普通标题下转入合并转发；普通单条转发未必有平台转发标识。多个来源时，原指挥官在同一话题按回执发送 `/job 选 #<短码>`，插件核验后用原指令和所选材料派给 leader。选择提示保留 24 小时，超时后可重新引用材料再发 `/job`。归属、时间或完整性无法证明时按回执提示处理。重复投递和重启沿用持久状态；提交结果未知时先核对，不重复提交。指令与材料各有 4000 Unicode 码点上限，`limits.maxInstructionChars` 与 `limits.maxMaterialChars` 都只能调小。配置侧 `listen.host` 只允许本机回环地址；缺少读取材料用的 `appSecret`、`pairfob.bin` 或 pairfob 项目 token 文件等必需项时，服务启动即失败并在 stderr 指出对应的配置键或路径，不会收下 `/job` 后永远没有回执。

提交前连接项目失败时，插件退避后使用已保存的原指令和材料重试。提交结果未知时，插件按原来源键查询结果。

飞书接单回执提供任务号和标题片段，后续进展继续回原话题。在已连接总机的 RoveTap 桌面端，从「项目」进入对应项目下的「项目 leader」。新版桌面看板优先在「搜索任务」输入回执中的完整任务号，可区分标题相同的裸 `/job`。旧版和手机可按标题片段查找。同名时，可打开详情，在「派单原文」中对照引用原文和接单时间。可选的 `webBaseUrl` 只在已有总机连接的 RoveTap 环境中打开项目详情。普通飞书内置浏览器没有这条连接时会停在连接页。

## 受控插件结果

可信 `providers` 插件可通过 `api.registerResultTool({ name, description, inputSchema, execute })` 注册导出工具：`inputSchema.parse(input)` 校验参数，`execute(input, { invocationId, requester, signal })` 返回 `Promise<{ files: Array<{ name: string, data: Uint8Array }> }>`。工具返回文件名与字节，不提供文件路径、接收人或模型可见正文。宿主保存字节并发固定查看回执，模型只收到 `deliveryId`、`status`、`fileCount`；`delivered` 仅表示通知送达，不表示下载成功或整轮任务完成。

可选示例 [private-export](../../examples/plugins/private-export/README.md) 使用真实清单 `.dutydeck-plugin/plugin.json`，其 `providers` 指向 `providers.mjs`。从源码检出目录安装，私有数据源 `<source_url>/<reportId>` 返回报告字节：

```bash
dutydeck plugin install ./examples/plugins/private-export
# 从 stdin 提供私有数据源 URL，不把报告正文放进 Agent 参数
dutydeck plugin config private-export source_url --value-fd 0
dutydeck restart
```

设置机器人的既有 `webBaseUrl` 为与机器人共享数据库的 HTTPS Web 地址，例如 `dutydeck settings bot set cli_xxx webBaseUrl=https://dutydeck.example`。在**同一个飞书/Lark 应用**启用网页登录，将 `<webBaseUrl>/api/plugin-results/oauth/callback` 加入 OAuth redirect allowlist。回调来自已保存配置，不使用请求 Host；没有新增设置键或面板。配置步骤参见[飞书官方网页登录流程](https://open.feishu.cn/solutions/detail/qrcode?lang=zh-CN)；用户 `open_id` [按应用隔离](https://open.feishu.cn/document/platform-overveiw/basic-concepts/user-identity-introduction/introduction)。

Agent 必须处在可信真人发起的飞书当前任务中，使用本轮提示词提供的 turn（下例 `$TURN` 表示该值）：

```bash
dutydeck plugin-tool list --turn "$TURN"
dutydeck plugin-tool call private-export/export-report --json '{"reportId":"weekly"}' --call-id weekly-export-1 --turn "$TURN"
```

同一次调用重试保持 call ID 和参数不变；缺少或过期 turn、同 ID 不同参数会被拒绝。定时或自动任务、机器人来源、Web 安装管理员及无法证明真人身份的请求不能导出。

打开回执链接后，原请求者须在原机器人应用中以飞书账号登录；独立浏览器会话有效 30 分钟。安装管理员 token、普通 Web 登录、share token 和 Agent capability 不提供下载权限，转发链接也不授权其他人。每次下载复验原任务与原 actor 的当前权限；确认撤权、取消或中断时拒绝并删除结果字节。任务状态待核对时保持 pending，等待核对或过期，不重新执行未知调用。

固定限制：每调用最多 8 文件、每文件 10 MiB、每调用 32 MiB；每请求者未过期结果 128 MiB、全局 1 GiB；每请求者同时执行 1 次、全局 4 次；执行超时 60 秒，迟到输出丢弃。结果 24 小时后立即不可访问，清理回收字节，保留小型幂等记录；过期调用不自动重跑。文件始终作为 `application/octet-stream` 附件下载，不内联 HTML/SVG。

通知沿用原任务位置、相同 provider UUID 和持久确认回执。未确认发送仅在首次发送起一小时内重试，超出后显示 unknown 并停止重发；通知失败不重新执行插件。OAuth 只取本应用登录身份，不请求 `offline_access` 或业务资源 scope；access token 仅在后端短暂用于 `user_info`，不保存或刷新。

此保证覆盖宿主受控 API 数据流。插件是同进程可信 JS，无法阻止恶意可信插件自行打印秘密或同一 OS UID 进程读取宿主文件。独立数据库的实例必须使用保存该结果的 Web 地址，不做跨实例代理。真实飞书 OAuth/redirect 配置与生产联通性在本次隔离验证中为 **unverified**，需部署者另行配置和验证。

## Hook 协议

`hooks/hooks.json` 按事件列出命令：

```json
{
  "task.received": [
    { "command": ["node", "hooks/log-event.mjs"], "timeout": 5000 }
  ]
}
```

- `command`：字符串走 `/bin/sh -c`，数组直接执行；工作目录是插件根目录。`timeout` 必填，100 到 600000 毫秒。`onFailure` 为 `ignore`（默认）或 `block`。`matcher` 是可选正则（匹配对象见下表），安装时会检查不会灾难性回溯。
- **输入**：stdin 收到一份 JSON：`{ event, plugin, eventId?, bindingRevision?, actor?, botAppId?, chatId?, sessionId?, taskId?, attemptId?, cwd?, payload }`。`eventId`、`actor` 和 `bindingRevision` 由宿主生成，插件不能覆盖；任务和工具入口能提供的 session/task/attempt 身份也在顶层传递。
- **环境变量**：只继承 `PATH`、`HOME`、临时目录、locale、时区等基础变量，另加 `DUTYDECK_PLUGIN_NAME`、`DUTYDECK_PLUGIN_ROOT`、`DUTYDECK_PLUGIN_DATA`、非敏感的 `DUTYDECK_PLUGIN_CONFIG_<KEY>` 和 `DUTYDECK_HOOK_EVENT`；秘密只能经 binding accessor 读取。
- **输出**：exit 0 放行，stdout 可以是 JSON：`decision`（`allow` / `deny` / `ask`）、`reason`、`additionalContext`、`updatedPrompt`。exit 2 阻断，stderr 作为原因。其他非零退出码或超时是非阻断错误；`onFailure: block` 时改为阻断。POSIX 超时会杀掉 owned process group 并立即返回；Windows 只终止直接子进程，不保证清理后代。UTF-8 解码后的 stdout 最多 65,536 个 JavaScript UTF-16 码元，stderr 最多 8,192 个码元；这不是 UTF-8 字节上限，stdout 超出按“没有输出”处理。
- **顺序**：按插件名排序，再按声明顺序。`deny` 立即生效并结束；其余按 `ask` 优于 `allow` 合并。
- **进程内 hook**：`api.registerHookHandler(event, handler, { timeout?, matcher? })` 注册的 handler 收到 `(input, { signal })`，超时（默认 10 秒）后宿主不再等结果并 abort `signal`；handler 应把它传给自己发起的请求，及时停下后台工作。

| 事件 | 触发点 | payload | `matcher` 匹配 | 哪些输出生效 |
|---|---|---|---|---|
| `task.received` | 任务进入（Web、飞书、自动化、触发器都经过） | source, namespace, key, prompt, mode, actor | 会话 source | `deny` 拒收任务（403 `PLUGIN_HOOK_DENIED`） |
| `task.beforeRun` | 任务开始前，skills 处理之后、prompt 冻结之前 | source, prompt, skills | 会话 source | `deny` 拒收；`additionalContext` 追加；`updatedPrompt` 替换 |
| `tool.beforeCall` | 业务工具授权通过、实际调用前 | tool, input, resource, actor | 工具名 | `deny` 阻断；身份由宿主盖章 |
| `permission.request` | 审批发出之前 | 完整的权限请求 | 请求标题 | `allow` / `deny` 直接代为决定、不再出人工审批；其他结果，或代为决定的审批记录写入失败时，照常走人工审批 |
| `task.completed` | 任务结算后，异步 | status, prompt, source；顶层带 taskId | status | 无 |
| `verification.completed` | 验证跑完后，异步 | 验证结果，加 source | status | 无 |
| `notify` | CI 通知和触发器结果发出之前 | `ci_notice`（title, text, failed）或 `trigger_result`（taskId, status, text） | kind | `deny` 时不发 |
| `delivery.completed` | 业务工具调用完成后（成功、失败、未知或被 gate 拒绝） | tool, status, actionId（如有） | kind | 仅异步观察 |

群协作的判定、回复生成、记忆整理和文字优化这四类后台会话也经过 `task.received` 和 `task.beforeRun`，输入带所属机器人的 `botAppId`，`bot:<appId>` 作用域的 hook 对它们生效；记忆整理会话不带 `chatId`。对这四类会话，`task.beforeRun` 只认 `deny`，`additionalContext` 和 `updatedPrompt` 会被忽略并记一条警告日志；`permission.request` 也只认 `deny`，`allow` 会被忽略并记警告日志，审批照常走原流程（不论插件作用域）。这四类会话结算时的 `task.completed`（以及适用时的 `verification.completed`）同样带 `botAppId`，bot 作用域的 hook 也会收到，可以用 payload 里的 `source`（`lark-decision`、`lark-response`、`lark-memory`、`lark-reply-polish`）区分。

目前 `notify` 只覆盖 CI 通知和触发器结果，飞书任务结果卡的推送不经过它。

## CI 提供方

核心里 `/ci`、自动续作、Web「等待 CI 完成」、定时任务条件、`POST /api/hooks/<提供方 id>` 都经 CI 提供方插件。**没装任何 CI 插件时**：飞书 `/ci` 回“未配置”并给出安装方法；Web 显示“未安装 CI 插件”；普通定时任务不受影响。安装任意插件不等于所有子命令可用：无 webhook 的 `/ci wait` 需要 `getPipelineStatus`，`/ci fix` 需要匹配 origin 的已配置 webhook，其他操作也按各自方法能力检查。

提供方在 `providers` 入口里调用 `api.registerCiProvider(provider)` 注册。接口（类型见 `packages/plugin-sdk/src/index.ts`）：

- `id`、`displayName`（必填，出现在卡片、提示词和 Web 上）、可选 `changeRequestLabel(n)`；
- `matchRepository(remoteUrl)`：远端地址归自己就返回仓库（`{owner, name, slug}`），否则返回 `undefined`；
- 可选 `getPipelineStatus(query)`（轮询等待）与 `getFailureLogs(repository, runId)`（补充失败日志）；缺少前者时不能轮询等待，缺少后者时没有补充失败日志，但 provider 仍可注册，其他能力按各自方法检查；
- 宿主给每次异步调用（构建状态、失败日志、PR 各方法、`webhook.verify` / `parse`）都设总时限，默认 25 秒；provider 可以用 `callTimeoutMs: { <方法名>: 毫秒 }` 按方法申请更长时间（例如要逐页读的评论），宿主夹到 1 秒和自己的上限之间：`getPipelineStatus` 最多 25 秒（CI 等待的轮询租约是 30 秒），其余最多 120 秒（PR 跟进每 2 分钟看一次）。超时只结束本次 provider 等待并记一条警告；串行 tick 中后续订阅及后续 tick 可能因此延迟，多个超时会累积。每个方法最后多一个参数 `{ signal }`，超时时 abort，请传给 `fetch` 等请求并停止后续分页，否则后续工作仍会被占用。`createPullRequest`、`postComment` 超时不代表没执行，宿主不会自动重试，报错里会提示先到平台核对；
- 可选 PR 方法，`/pr` 和 Web「开 PR」会实际用到：`createPullRequest`（开 PR）、`listReviewComments`（读评审意见）、`postComment`（回复），以及 `getPullRequest(repository, number)`，返回 `{ state: 'open' | 'closed' | 'merged', headSha?, headBranch?, baseBranch?, headRepository?, title?, url? }`，用来发现 PR 已合并或关闭。同时给出 `headBranch` 和 `headRepository` 的插件才支持 `/pr follow` 认领已有 PR；`headRepository` 与工作区仓库不一致时按来自 fork 拒绝认领，没给时无法排除 fork，也拒绝认领。没实现 `getPullRequest` 的插件只能靠 webhook 的 pull_request 事件发现合并或关闭；两者都没有时，跟进会一直轮询，直到达到轮次上限或有人手动停止。`listReviewComments` 返回的每条 `CiReviewComment` 带 `trusted`、`isBot`、`authorAssociation`：**不给 `trusted: true` 的评论不会被自动处理**，只会发“需要你决定”卡片。github 插件的判定是 `author_association` 为 OWNER、MEMBER、COLLABORATOR 之一且不是 Bot 账号。`postComment` 返回的 `id` 要和 `listReviewComments` 里同一条评论的 `id` 写法一致，否则会把自己的回复当成新评论；
- 可选 `webhook: { verify(req), parse(req) }`：`verify` 可返回 `signedAt`，`parse` 返回事件的 `occurredAt` 也使用同一时间单位，二者都是 **Unix epoch 毫秒，不是秒**；宿主用 `signedAt` 做 5 分钟重放窗口。合法但不处理的事件让 `parse` 返回 `undefined`，宿主返回 202 ignored；只有请求体无效才抛 `statusCode: 400`。事件里 `timeIsAdvisory: true` 表示 `occurredAt` 只用于排序，不做重放窗口检查。缺哪个可选方法，对应能力就不可用。

CI webhook 校验通过后，宿主先在同一数据库事务内保存规范化事件与当时匹配的订阅 ID，提交后才返回 `accepted`。处理途中退出时，重启只补尚未接纳的订阅；已保存的修复或续作任务沿现有任务账本恢复，不重放整条事件，也不把后建订阅加进旧事件。恢复会重查提供方、订阅、会话及任务授权；取消或失效的目标不会执行。订阅的待处理流水线队列满时，事件仍保留待接纳，后续维护轮次继续处理。

同一事件 ID 在去重保留期内改换内容会返回冲突。待接纳事件不会因去重 TTL 到期被删除；已接纳完成的记录过期后可以清理，因此去重保证不跨越记录清理。插件 trigger 的纯去重记录保持原语义，`/pr` 跟进仍是尽力通知，不承诺这两条链路具备同样的持久恢复保证。

仓库自带两个 CI 插件（从源码检出目录安装；npm 发布包里不带它们）：

| 插件 | 提供 | 配置项 |
|---|---|---|
| `plugins/github` | GitHub Actions 构建状态与失败日志（取失败 job 和步骤，日志末尾 3000 字符）；PR 创建、状态读取、评论读写（供 `/pr` 和 Web「开 PR」使用）；可选 webhook `POST /api/hooks/github`（`X-Hub-Signature-256`） | `github.token`（私有仓库读取及创建 PR、发表评论等写操作需要；公开仓库的构建、PR 状态和评论读取可先匿名）、`github.webhook_secret`（可选，填了才启用 webhook） |
| `plugins/codebase` | 可配置代码托管主机的流水线和 MR webhook `POST /api/hooks/codebase`；也是 CI webhook 插件示例 | `codebase.host`（可选，默认 `git.example.com`）、`codebase.webhook_secret`（可选，敏感值） |

```bash
dutydeck plugin install ./plugins/github --yes
printf %s "$TOKEN"  | dutydeck plugin config github token --value-fd 0
printf %s "$SECRET" | dutydeck plugin config github webhook_secret --value-fd 0
dutydeck restart
```

代码托管 CI 示例插件：

```bash
dutydeck plugin install ./plugins/codebase --yes
dutydeck plugin config codebase host --value git.example.com
printf %s "$SECRET" | dutydeck plugin config codebase webhook_secret --value-fd 0
dutydeck restart
```

创建 PR、发表评论等写操作需要 `github.token`，令牌要有 pull requests 读写权限；读取私有仓库的 Actions、PR 状态或评论也需要相应权限。公开仓库的构建、PR 状态和评论读取可先匿名，受限或私有资源仍需令牌。推送本身不用这个令牌，用本机 git 凭据。签名、令牌、`X-Dutydeck-Event-Id` 等细节见各插件目录下的 `README.md`。GitHub 没配 webhook 时用轮询等构建；配了之后，不带 workflow 参数的 `/ci wait` 和 `/ci fix` 改为等 GitHub 推送，显式 `/ci wait <workflow>` 仍走轮询。

相关变化：

- 定时任务里“CI 出现新的失败构建时执行”的条件名是 `ci_new_failure`；旧的 `github_new_failure` 仍可读、仍可传入。
- `GET /api/sessions/:id/automation/ci-providers` 返回已加载的 CI 提供方列表。
- 飞书 `/ci` 由 CI provider 提供；不带 workflow 参数的 `/ci wait` 才优先使用匹配的 webhook，显式 `/ci wait <workflow>` 始终走轮询并要求 `getPipelineStatus`。`/ci fix` 需要匹配 origin 的已配置 webhook；仅支持轮询的 provider 不能让这两个操作都可用。
- `/pr` 只要有实现了 `createPullRequest` 的 CI 插件就可用。webhook 型插件的 pull_request 合并或关闭事件会让 PR 跟进立即停止，pipeline 事件会立即触发一次检查。

## 怎么写场景包 <a id="scenario-packs"></a>

场景包让机器人在群里遇到某类消息时按写好的规则处理，例如来源机器人发告警就起初筛任务。一个包是插件 `scenarios/` 目录下的一个 JSON 文件，格式和每个字段的限制以 `packages/shared/src/scenarios.ts` 的 schema 为准。例子：`builtin-plugins/alarm`（`direct` 模式，带关联 provider）和 `plugins/team-faq`（`model` 模式，带上下文 provider）。

包里写的是：参数（群里开启时确认、Web 上可改，类型有 `integer`、`string_list`、`bot_list`）、触发条件、执行指令、群里开关的说法和确认卡文案、`/status` 的一行、「为什么没回」的说明、Web 上的说明。包 id 是 kebab-case，最长 32。

包的 `version` 用 semver。大版本不变时，群里已有的绑定照常生效，包新增的参数按包里的默认值算；大版本变了，已有绑定要在群里重新确认，升级前发出的开启确认卡也失效，要重新说一次。

**三种模式**

- `direct`：只由机器人消息触发。命中后不调判定模型，按去重和每小时上限决定起不起任务，起任务时以群里确认过的人的名义走和 @ 机器人相同的路径。下面这些是强制契约，包里省略了只会得到默认值，不会变成不限：
  - 只处理 `trigger.sourceBotsParam` 指定的那个参数里列出的来源机器人（`bot_list`，`role: "source"`），排除本机器人自己；包里别的 `role: "source"` 参数只让这些机器人不算群里会接话的机器人，不触发；
  - 必须有确认人：开启只能在群里点确认卡完成，Web 只能改已确认过的绑定。所以包里必须写开关短语 `phrases`（`enable`、`disable` 都不能为空），没写的包校验不通过；
  - `trigger.filter.keywordsAnyParam` 指向一个 `string_list` 参数，正文不含其中任一关键字的消息记为级别不符、不起任务；参数为空时不过滤。`trigger.filter` 只用于 `direct`，`model` 包写了校验不通过，`model` 用 `trigger.match` 选消息；
  - 去重：`dedupe` 用核心的 `source_text_v1`（来源加正文，去掉链接、数字、长十六进制串和空白后比较，时间、数值、实例号变了仍算同一条）或包自己的 provider；去重窗口参数 1–168 小时，每小时上限参数 1–30；
  - 多机器人群里只由接话人处理；每条消息的结论（起了、级别不符、重复、超上限、不是接话人、缺确认人、出错弃权）都记一条，「为什么没回」能查到。
- `model`：由真人消息触发，只在 `按需` 和 `积极` 档生效，@ 机器人或回复机器人的消息不走包。命中后交给参与判定模型，包提供判定指引和上下文：
  - 判定时，指引写在判定 prompt 里，包的上下文（provider 的 `context`）作为不可信材料附上，最多 `decisionChars` 字；判定为接时，回复或任务用同一份上下文（最多 `maxChars` 字）和 `execution.instruction`，不会再调一次 provider。
  - 命中的包算这个机器人的负责范围：没配负责范围、也不是接话人时，按需档也能接这类消息。反过来，命中的消息也按范围判断：积极档「默认都接」、单真人群「默认接」对它不再直接生效，角色负责范围和场景分别判断，任一成立就接。场景弃权不会撤销角色范围或明确叫本机器人的接话资格；仅依赖团队答疑场景时，命中关键字但 runbook 没覆盖的问题仍不接。指引只说明什么时候该接，不能放宽核心规则。
  - 多个 `model` 包命中同一条消息时，按包 id 排序只用第一个。
  - 判定后、发出回复或起任务前，会再查一次本群这个包是否仍开着，关了就不发。
  - 群里开启不需要确认人，可以直接在 Web 或 `scenarios=` 里开；群里的开关说法会发一张确认卡，卡上没有参数要填。
- `topic`：同事在群里说起来源机器人发的通知时，判断要不要替他们补一句以前的情况。例如上周值班的人查过原因，这周换了人。只回一句话，不起任务：
  - 只看和 `trigger.sourceBotsParam` 列出的机器人（必填，`bot_list`，`role: "source"`）发的通知有关的话：在通知的话题里说的、在主聊天里引用通知说的都算；在主聊天里直接说的，按最近 50 条消息里离得最近的那条通知判断（有卡片时取最近的卡片），是不是真在说它由模型看上下文决定。和群的接话方式无关：群里设为「只在 @ 时」也生效，开了也不会让机器人接别的话。@ 本机器人的消息、它已接手的话题和静音的话题不走这里；多机器人群里只由接话人做。
  - 同一个话题（或主聊天）安静 45 秒后才判断，期间有人说话就重新计时；判断途中又有人说话，这一次作废。每条通知每个包最多回一次；话题里问的回在话题里，主聊天里问的在主聊天引用回复。
  - 判断依据有三种：包的 `context` provider 给的材料（`message.rootText` 是那条通知的正文，含链接）、最近 7 天的群原话、[团队记忆](lark.md#team-memory)里的条目。本群的话都会看；其他群的话要和当前的讨论提到同一个服务、接口或队列名。群原话按团队记忆的规则读取，没开团队记忆的群和外部群都不参与，这时只用 provider 的材料。一条材料都没有就不调模型。
  - `decision.guidance` 说明这类通知有什么背景、什么值得补，`execution.instruction` 说明怎么写。核心的规则始终在前：说话的人已经知道、事情已经了结就不说，每句话都要有出处。模型还要标出引用的内容和大家说的是不是同一件事，只是可能有关的不发，原本要说的话写在判定记录的原因里。引用的那条有链接时附在后面。
  - 占用本群的每小时判定上限和主动发言上限。群里暂停主动发言时照样判断，要说的话只留在判定记录里，可以先看效果再放开。判定记录只存材料的标题和消息编号，不存原话。
  - 不能写 `skills`、`correlation`、`dedupe`、`quota`、`trigger.filter`、`topicOwnership` 和 `execution.intro`。开启方式同 `model`。

包里可以写 `topicOwnership: { "sourceTopics": "neutral" }`（目前 `alarm` 用）：多机器人群里，来源机器人发的消息开出的话题不算别的机器人的话题；只有读到别的机器人已在话题里发过言、或者话题读不完、读取失败时才让路。这不保证只有一个机器人接。

**provider 与信任**

包可以引用插件在 `register(api)` 里用 `api.registerScenarioProvider(provider)` 注册的 provider：`match`（补充匹配或给去重键）、`correlationKey`（关联上一轮用的键）、`context`（`model`、`topic` 模式的上下文）。provider 是插件代码，安装时随 `providers` 一起确认。每次调用都有截止时间（`match` 500 毫秒，一轮关联合计 1 秒，`context` 默认 5 秒、最多 15 秒），超时的结果丢弃。引用的 provider 没注册时整个包跳过。

**正则**

触发和群里开关说法里的正则只允许 `i`、`m`、`s`、`u` 标志（取全部匹配由宿主加 `g`），源码最长 1000 字符。正则在宿主的隔离线程里执行，单次 200 毫秒，输入最多取前 4000 字符。`validate` 对可能灾难性回溯的写法只给提示，安全靠隔离执行和超时。

**模板变量**

文案里可以写 `{变量}` 和一层条件 `{变量?有值时:为空时}`。每个位置能用的变量是固定的，写了别的变量校验不通过：

| 位置 | 可用变量 |
|---|---|
| `execution.instruction`、`execution.intro` | `{source}`（来源机器人名字，`model`、`topic` 模式的 instruction 不能用变量） |
| `correlation.prompt` | `{date}` |
| `correlation.cardLine` | `{date}`、`{headline}`、`{url}` |
| `confirm.enableSummary`、`disableSummary`、`enabledResult` | `{summary}` 和各参数 |
| `status.summary` | 各参数 |
| `explain.*` | `{time}`、`{reason}`、`{snippet}` |
| `web.description` | `{requesterId}` 和各参数 |

标题、名词、判定指引、参数说明、`reasons` 等是字面文字，不能写变量。消息正文和模型输出不会插进任何指令位置：来源消息原文和上一轮结论都作为不可信材料跟在指令后面，来源机器人的名字插进模板前会去掉换行和括号类字符。

**出错时**

包的 JSON 校验不过时跳过这个包，插件其余部分照常加载，`plugin list` 和 `doctor` 会列出原因；引用的 provider 没注册、包 id 冲突时也跳过这个包，原因写在 daemon 日志里。运行时正则或 provider 出错、超时，这条消息这个包弃权：`direct` 记一条弃权记录，不起任务；`model` 的上下文 provider 超时、出错、返回格式不对，或者一条材料都没有而 `missing` 不为空时，这条消息按没有这个包重新判定，判定记录里记下原因，`/status` 计入「取材料失败」，「为什么没回」会说明。同一条消息命中多个 `direct` 包时，按包 id 排序只处理第一个。

# 升级说明：CI 环境变量迁移到插件

以前用环境变量配 CI 的部署，**升级后这些变量不再生效**：`DUTYDECK_GITHUB_TOKEN`、`GH_TOKEN`、`GITHUB_TOKEN`、`DUTYDECK_CODEBASE_WEBHOOK_SECRET`。升级后要：

1. `dutydeck plugin install ./plugins/github --yes`（或 `./plugins/codebase`）；
2. 用 `dutydeck plugin config …` 填回令牌、代码托管主机或 webhook 密钥（对应 `github.token`、`github.webhook_secret`、`codebase.host`、`codebase.webhook_secret`；敏感值用 `--value-fd 0`）；
3. `dutydeck restart`。

不这样做的话：旧的等待订阅和 `github_new_failure` 定时条件不再生效，Web 显示“未安装 CI 插件”，`/api/hooks/codebase` 返回 404（现在由 codebase 插件提供，需要装插件）。旧订阅数据仍可读，缺 provider 字段的旧订阅按 GitHub 处理。不做自动迁移。

## 安全说明

- 只装可信来源的插件。agents、hooks、providers、service 会在你的机器上执行命令，安装时的确认不是形式。
- **providers 代码和 daemon 同进程、同信任级别**，没有沙箱。它在 `register(api)` 里留下的定时器、连接或回调如果抛出未处理的异常或拒绝，整个 daemon 会按 Node 默认行为退出（受 systemd 托管时会被重新拉起，但重启时只有满足条件的任务能保住）。崩溃日志 `Fatal …` 之后会多一行指出错误栈里出现的插件名，这些外部插件同时被**隔离**：下次启动整包不加载；daemon 在加载某个插件的 providers 时卡死后被杀或重启，下次启动也会隔离它。被隔离的插件在插件诊断、`dutydeck plugin status/list` 和 `dutydeck doctor`（fail）里标出；修复或确认后运行 `dutydeck plugin enable <名字>` 解除隔离再重启（`activate`、`rollback`、`uninstall` 也会清除）。内置插件不隔离。hook 子进程和插件服务是独立进程，崩溃不会带倒 daemon。
- hook 子进程只继承基础环境变量；插件秘密通过 binding accessor 提供，不进入 hook 环境。
- **触发器地址只走 HTTPS 或内网。** HMAC 请求带短时有效的时间戳和一次性 nonce；token 请求仍依赖传输层保护。外部材料会被包成不可信数据，但这不能消除提示词注入风险。触发出来的会话沿用机器人的权限模式；不要把外部触发器指向 `full-trust` 机器人。
- git 来源用提交 SHA 固定；`plugin update` 新增能力会重新确认。
- 触发出来的会话若机器人是 `ask` 模式，审批卡可能只在 Web 上出现，飞书侧不一定有（未验证）。
