# 飞书多维表格插件（lark-base）

让 Dutydeck 使用一张飞书多维表格：作为[待办巡检](../../docs/zh/lark.md#followup-patrol)的来源，也让 Agent 在群里读取、新增和修改记录。插件不认识任何具体的表，用哪张表、哪些字段都由配置给出。

## 准备 lark-cli

插件通过开源的 [`@larksuite/cli`](https://github.com/larksuite/cli)（1.0.98 或更新的 1.x 版本）访问飞书，直接使用它在本机的登录，不复制也不保存。以运行 Dutydeck 的系统用户准备两份配置：

| 身份 | 用途 | 准备方法 |
|---|---|---|
| 机器人应用 `bot` | 读取表格；换算人员编号 | 用**接入 Dutydeck 的同一个飞书应用**建一份单独的配置：`LARKSUITE_CLI_CONFIG_DIR=/absolute/path/bot-lark-cli lark-cli config init` |
| 机器主人 `owner` | 机器人应用没有编辑权时，用主人的飞书身份写入 | `lark-cli auth login`，按提示在浏览器里登录 |

需要的权限：

- 读取：`base:record:read`、`base:field:read`。写入另加 `base:record:create`、`base:record:update`。
- 人员换算：两边都要 `contact:contact.base:readonly`，机器人应用的通讯录范围要包含待办负责人。
- 对表格本身：`bot` 至少能查看，`owner` 能编辑。

## 安装和绑定

```bash
dutydeck plugin install ./plugins/lark-base
dutydeck settings plugin-binding set lark-base --app <appId> --chat <chatId> enabled=true \
  'config={
    "base_token":"<地址里 /base/ 后面那一段>", "table_id":"<tbl...>",
    "title_field":"事项", "status_field":"状态",
    "open_values":["待处理","进行中"], "done_values":["已完成"], "cancelled_values":["不做"],
    "owner_field":"负责人", "due_field":"截止日期", "priority_field":"优先级", "priorities":["P0","P1","P2"],
    "description_field":"说明", "updated_field":"更新时间", "closed_field":"完成时间",
    "table_url":"https://example.feishu.cn/base/<base token>",
    "read_as":"bot", "bot_config_dir":"/absolute/path/bot-lark-cli"
  }' \
  'credentials={"base":{
    "operations":{"read":"bot","create":"owner","update":"owner"},
    "owner":{"openId":"<机器主人在这个机器人下的 open_id>","resources":["<base token>/<tbl...>"]}
  }}'
```

也可以在 Web「插件与技能」的绑定表单里填，多个取值用逗号分隔。`credentials` 决定写入用谁的身份，规则见[按操作指定身份](../../docs/zh/plugins.md#credential-owner-preset)。不写 `credentials` 时，巡检只提醒，不能写回。

接着让巡检使用它：

```bash
dutydeck settings followup set <chatId> --app <appId> source=lark-base/todos responsible=<open_id>
dutydeck settings followup preview <chatId> --app <appId>
```

## 配置项

字段可以写名字，也可以写 `fld` 开头的字段 ID；写 ID 时，字段改名后仍有效。

| 配置 | 必填 | 说明 |
|---|---|---|
| `base_token`、`table_id` | 是 | 待办所在的表。放在知识库里的表格，要填表格自己的 token，不是知识库节点的 |
| `title_field` | 是 | 标题，文本 |
| `status_field` | 是 | 状态，单选或文本 |
| `open_values`、`done_values` | 是 | 未完成、已完成的全部取值，写入时用第一个 |
| `cancelled_values` | 否 | 不做了的取值；不填就不能在卡片上标记不做 |
| `owner_field` | 否 | 负责人，人员 |
| `due_field` | 否 | 预计完成日，日期 |
| `priority_field`、`priorities` | 否 | 优先级字段和从高到低的全部取值，要填就一起填 |
| `description_field` | 写入时必填 | 说明，文本。操作记录和提出人追加在后面，不覆盖原内容 |
| `updated_field` | 否 | 更新时间。不填就不能判断很久没更新。普通日期字段会在写入时一起更新 |
| `closed_field` | 否 | 关闭时间，日期。标记完成时写入，重新打开时清空 |
| `url_field`、`table_url` | 否 | 链接取自字段；没有时用表格地址拼出记录地址 |
| `requester_field` | 否 | 提出人，人员。填不填，提出人都会写进说明 |
| `signal_table_id`、`signal_group_field`、`signal_time_field` | 否 | 反复出现的信号：在这张表里按分组字段计数。可以和待办是同一张表。不填就没有信号 |
| `signal_base_token`、`signal_title_field` | 否 | 信号表在另一份多维表格里时填 token；给人看的标题字段 |
| `signal_keys_field` | 填了 `signal_table_id` 时必填 | 待办表里记录对应信号的字段，文本或多选，内容和信号的分组值一致，文本里多个用逗号或换行分隔。从巡检卡片立项时自动填写；用多选时，选项要先在表格里建好，否则不会新增。这类信号立过项没有，只看这一列。两张信号表共用一列时，同样的分组值会当成同一类；要分开就各用一列 |
| `read_as` | 否 | 巡检读取用 `bot`（默认）还是 `owner` |
| `bot_config_dir`、`bot_profile` | 见说明 | 机器人应用的 lark-cli 配置目录或 profile。`read_as` 为 `bot` 时至少填一个。不填时人员字段只有名字，也不能写入 |
| `owner_config_dir`、`owner_profile` | 否 | 机器主人的 lark-cli 配置目录或 profile，不填用默认的 |
| `cli_path` | 否 | lark-cli 的绝对路径。服务的 PATH 里找不到时填 |

状态里出现没有配置的取值时，这次巡检作废并指出是哪个值，不会猜它算不算完成。状态为空按未完成处理。

巡检里对不上飞书账号的负责人，在「人员对应」里按预览列出的编号填写，那是读取身份看到的 open_id。表格里的人员都有编号，按名字填不起作用。

## Agent 怎么用

Agent 运行 `credential run lark-base/base --hosted -- base help` 查看全部写法，例如：

```text
base list --filter '{"logic":"and","conditions":[["状态","intersects",["进行中"]]]}'
base create --data '{"事项":"补监控","状态":["待处理"],"截止日期":"2026-03-24 10:00"}'
base update --record <rec...> --data '{"状态":["已完成"]}'
```

- 只能用配置里的待办表和信号表，信号表只能读取。
- 删除记录（`delete`）和修改字段（`schema`）默认拒绝。确实要开放时，在 `credentials` 的 `operations` 里单独写明。建表、改视图和改权限没有对应的命令。
- `base check` 用读取记录的身份执行，配置了信号表时也会读它；读取用主人身份时，两张表都要写进 `owner.resources`。
- 不会给单选、多选新增选项，因为那等于修改表结构。
- 人员编号一律用这个机器人看到的 open_id，插件负责换算。

## 写入有没有成功

| 情况 | 结果 |
|---|---|
| 飞书明确拒绝：无权限、限流、参数不对、并发冲突；登录失效；核对时发现记录刚被改过 | 确定没有写入，退出码 1 |
| 超时、连接中断、飞书内部错误、输出不完整，或部分字段没有写进去 | 结果未知，退出码 124。先到表格里核对 |

巡检卡片会显示没有写入的原因，或者哪些字段没有写上。认领（包括「认领并立项」）时负责人对不上表格里的人员，或没有配置 `owner_field`，按没有写入处理，也不会新增记录。写入前确认不了说明字段现在的内容时同样不写。

读取遇到限流和网络错误会退避重试，最多三次。写入从不自动重试。

## 检查配置

不经过机器人，在本机直接检查登录、字段对应和读取，只读。`identity` 写要检查的身份，只检查这一种：巡检用 `read_as` 的身份读取，写入用主人时再用 `owner` 检查一次。负责人能不能对应到飞书账号要用机器人应用才查得到，所以只在 `bot` 检查时核对，用 `owner` 检查时结果里会注明没有核对。

```bash
LARK_BASE_CONTEXT='{"identity":"bot","config":{…同上面的 config…}}' node plugins/lark-base/base-cli.mjs check
```

## 限制

- 多维表格没有带条件的写入。插件先核对记录有没有变，再在写入前最后一步重读说明，把操作记录接在最新内容后面。重读和写入之间仍有不到几秒的空隙，这期间别人对说明的修改会被覆盖。Agent 用 `base update` 写说明字段时是整列替换，不追加。
- 说明字段里已有的富文本格式，在追加时可能变成普通文本。
- 一条待办有多个负责人时，只取第一个。
- 待办表最多读 20,000 行，巡检一次最多处理 5,000 条；超过时标为没读全，不判断「反复出现却没有待办」，也不从卡片新增待办。近期信号超过 50,000 条时不统计。
- 不支持写关联、附件、公式等字段，也不支持按人员筛选。
- 不是沙箱：Agent 和 Dutydeck 用同一个系统用户运行时，仍可能绕过插件直接使用本机的 lark-cli，见[边界](../../docs/zh/plugins.md#credential-boundary)。
